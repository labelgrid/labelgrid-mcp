import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { type ApiResult, LabelGridClient } from '@labelgrid/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { financeTools } from '../../src/tools/finance.js';
import type { ToolContext, ToolDef } from '../../src/tools/types.js';

type Responder = (url: string, init: RequestInit) => Promise<Response>;

function harness(responder?: Responder, downloadDir: string = realpathSync(tmpdir())) {
  const fetchFn = vi.fn(
    responder ?? (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  );
  const client = new LabelGridClient({
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
    fetchFn: fetchFn as unknown as typeof fetch,
    version: 't',
  });
  const config: Config = {
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: false,
    toolsets: null,
    // Default the download allow-list root to the OS temp dir so the save-path
    // tests (which write under mkdtemp(tmpdir())) are inside it.
    downloadDir,
  };
  return { fetchFn, ctx: { client, config } as ToolContext };
}
function byName(name: string): ToolDef {
  const t = financeTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}
function lastUrl(fetchFn: ReturnType<typeof vi.fn>): string {
  return decodeURIComponent(String(fetchFn.mock.calls[fetchFn.mock.calls.length - 1][0]));
}
function isErr<T>(r: ApiResult<T>): r is { error: { code: string; message: string } } {
  return 'error' in r;
}
function data<T>(r: ApiResult<T>): T {
  if ('data' in r) return r.data;
  throw new Error(`expected data, got error: ${JSON.stringify(r.error)}`);
}

describe('finance toolset shape', () => {
  it('exports the two read-only finance tools', () => {
    expect(financeTools.map((t) => t.name)).toEqual(['query_financials', 'download_statement']);
    for (const t of financeTools) {
      expect(t.toolset).toBe('finance');
      expect(t.gate).toBe('read');
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });
});

describe('query_financials', () => {
  it('rejects an unknown view via zod', () => {
    const schema = z.object(byName('query_financials').inputShape);
    expect(schema.safeParse({ view: 'balance' }).success).toBe(false);
    expect(schema.safeParse({ view: 'statements' }).success).toBe(true);
  });

  it('view=statements → GET /statements with group_by and filter[...] params', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_financials').handler(
      {
        view: 'statements',
        group_by: 'release',
        filters: { label_id: 42, start_date: '2026-01-01' },
      },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/statements');
    expect(url).toContain('group_by=release');
    expect(url).toContain('filter[label_id]=42');
    expect(url).toContain('filter[start_date]=2026-01-01');
  });

  it('view=statements forwards page and per_page (and filters) into the query string', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_financials').handler(
      { view: 'statements', page: 2, per_page: 50, filters: { label_id: 42 } },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/statements');
    expect(url).toContain('page=2');
    expect(url).toContain('per_page=50');
    expect(url).toContain('filter[label_id]=42');
  });

  it('view=statement_detail → GET /statements/{invoiceNumber}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_financials').handler(
      { view: 'statement_detail', invoice_number: 'INV202601' },
      ctx,
    );
    expect(lastUrl(fetchFn)).toContain('/statements/INV202601');
  });

  it('view=statement_detail without invoice_number → INVALID_SELECTOR naming it, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('query_financials').handler({ view: 'statement_detail' }, ctx);
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('INVALID_SELECTOR');
      expect(r.error.message).toContain('invoice_number');
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('view=transactions → GET /transactions with pagination, sort and filters', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_financials').handler(
      { view: 'transactions', page: 1, per_page: 25, sort: '-date', filters: { release_id: 5 } },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/transactions');
    expect(url).toContain('per_page=25');
    expect(url).toContain('sort=-date');
    expect(url).toContain('filter[release_id]=5');
  });

  it('view=royalty_breakdown → GET /royalties/breakdown with group_by, cursor and filters', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_financials').handler(
      {
        view: 'royalty_breakdown',
        group_by: 'release,dsp',
        per_page: 100,
        cursor: 'abc',
        filters: { label_id: 42 },
      },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/royalties/breakdown');
    expect(url).toContain('group_by=release,dsp');
    expect(url).toContain('cursor=abc');
    expect(url).toContain('filter[label_id]=42');
  });

  it('says group_by is REQUIRED for royalty_breakdown in the description', () => {
    const desc = byName('query_financials').description;
    expect(desc).toContain('REQUIRED');
    expect(desc).toContain('track, dsp, release, territory, period');
  });

  it('projects concise by default: allowlisted fields + ids survive', async () => {
    const payload = {
      data: [{ id: 7, invoice_number: 'INV202601', gross_usd: '12.34', memo_blob: 'drop me' }],
    };
    const { ctx } = harness(async () => new Response(JSON.stringify(payload), { status: 200 }));
    const r = await byName('query_financials').handler({ view: 'statements' }, ctx);
    const d = data(r) as Record<string, unknown>;
    expect(d._projection).toBe('concise');
    expect(d.data).toEqual([{ id: 7, invoice_number: 'INV202601', gross_usd: '12.34' }]);
  });

  it("response_format='detailed' returns the verbatim response", async () => {
    const payload = { data: [{ id: 7, memo_blob: 'kept' }] };
    const { ctx } = harness(async () => new Response(JSON.stringify(payload), { status: 200 }));
    const r = await byName('query_financials').handler(
      { view: 'statements', response_format: 'detailed' },
      ctx,
    );
    expect(data(r)).toEqual(payload);
  });
});

describe('download_statement format=csv', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-fin-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const csvResponder: Responder = async () => new Response('a,b\n1,2\n', { status: 200 });

  it('selects the per-invoice CSV path when invoice_number is given', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    await byName('download_statement').handler({ format: 'csv', invoice_number: 'INV-9' }, ctx);
    expect(lastUrl(fetchFn)).toContain('/statements/INV-9/csv');
  });

  it('selects the export CSV path with date range when no invoice_number', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    await byName('download_statement').handler(
      { format: 'csv', start_date: '2026-01-01', end_date: '2026-01-31' },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/statements/export/csv');
    expect(url).toContain('start_date=2026-01-01');
    expect(url).toContain('end_date=2026-01-31');
  });

  /** The canonical (realpath-resolved parent) form of a save path. */
  function canonical(p: string): string {
    return join(realpathSync(dirname(p)), basename(p));
  }

  it('writes the CSV to an absolute save_to_path and reports the canonical bytes', async () => {
    const { ctx } = harness(csvResponder);
    const savePath = join(dir, 'out.csv');
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    expect(existsSync(savePath)).toBe(true);
    expect(readFileSync(savePath, 'utf8')).toBe('a,b\n1,2\n');
    const d = data(r) as { saved_to: string; bytes: number };
    // saved_to is the realpath-resolved canonical path (F3).
    expect(d.saved_to).toBe(canonical(savePath));
    expect(d.bytes).toBe(8);
    // No temp sibling is left behind.
    expect(readdirSync(dir).some((f) => f.includes('.partial-'))).toBe(false);
  });

  it('reports the canonical write path when the parent is a symlink (F3)', async () => {
    const realDir = mkdtempSync(join(dir, 'real-'));
    const linkDir = join(dir, 'via-link');
    symlinkSync(realDir, linkDir);
    // Allow-list the parent so the symlinked path is permitted.
    const { ctx } = harness(csvResponder, realpathSync(dir));
    const savePath = join(linkDir, 'out.csv');
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    const d = data(r) as { saved_to: string; bytes: number };
    // The file lands at (and is reported at) the resolved real directory, not the
    // caller-supplied symlinked path.
    expect(d.saved_to).toBe(join(realpathSync(realDir), 'out.csv'));
    expect(readFileSync(join(realDir, 'out.csv'), 'utf8')).toBe('a,b\n1,2\n');
  });

  it('leaves no file and no temp sibling when the download fails mid-stream (F2)', async () => {
    const failDir = mkdtempSync(join(dir, 'midfail-'));
    // A body that yields a chunk then errors mid-stream.
    const failingBody = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.error(new Error('connection reset mid-stream'));
        },
      });
    const { ctx } = harness(async () => new Response(failingBody(), { status: 200 }));
    const savePath = join(failDir, 'partial.csv');
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('WRITE_FAILED');
    // No file at the destination, and no temp sibling left behind.
    expect(existsSync(savePath)).toBe(false);
    expect(readdirSync(failDir)).toEqual([]);
  });

  it('rejects a relative save_to_path without any HTTP call', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: 'relative/out.csv' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a save_to_path whose parent directory does not exist', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: join(dir, 'nope', 'out.csv') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never overwrites an existing file — returns FILE_EXISTS on the second write', async () => {
    const { ctx } = harness(csvResponder);
    const savePath = join(dir, 'exists.csv');
    const first = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    expect(isErr(first)).toBe(false);
    const second = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    expect(isErr(second)).toBe(true);
    if (isErr(second)) expect(second.error.code).toBe('FILE_EXISTS');
    // The failed second write leaves no temp sibling behind.
    expect(readdirSync(dir).some((f) => f.startsWith(`${basename(savePath)}.partial-`))).toBe(
      false,
    );
  });

  it('returns inline CSV truncated at 100KB with a truncated marker', async () => {
    const big = `${'x'.repeat(200 * 1024)}`;
    const { ctx } = harness(async () => new Response(big, { status: 200 }));
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9' },
      ctx,
    );
    const d = data(r) as { content: string; truncated: boolean; bytes: number };
    expect(d.truncated).toBe(true);
    expect(d.content.length).toBe(100 * 1024);
    expect(d.bytes).toBe(200 * 1024);
  });

  it('a token across the inline CSV cut leaves no part of it', async () => {
    const secret = 'tok_secret_value_9f3a';
    const csv = `${'x'.repeat(100 * 1024 - 10)}${secret},tail\n`;
    const { ctx } = harness(async () => new Response(csv, { status: 200 }));
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-1' },
      { ...ctx, config: { ...ctx.config, token: secret } },
    );
    const d = data(r) as { content: string; truncated: boolean; bytes: number };
    expect(d.content).not.toContain('tok_secret');
    expect(d.truncated).toBe(true);
    expect(d.bytes).toBe(Buffer.byteLength(csv));
  });

  it('returns inline CSV untruncated when small', async () => {
    const { ctx } = harness(csvResponder);
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9' },
      ctx,
    );
    const d = data(r) as { content: string; truncated: boolean };
    expect(d.truncated).toBe(false);
    expect(d.content).toBe('a,b\n1,2\n');
  });

  it('passes through a 404 as a structured error', async () => {
    const { ctx } = harness(async () => new Response('{"message":"gone"}', { status: 404 }));
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-X' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('NOT_FOUND');
  });

  it('bounds the inline CSV read: an over-limit Content-Length is RESPONSE_TOO_LARGE', async () => {
    const { ctx } = harness(
      async () =>
        new Response('x', {
          status: 200,
          headers: { 'Content-Length': String(11 * 1024 * 1024) },
        }),
    );
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-BIG' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
      expect(r.error.message).toContain('save_to_path');
    }
  });

  it('cancels the response body on the too-large Content-Length path (F4)', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { ctx } = harness(
      async () =>
        new Response(body, {
          status: 200,
          headers: { 'Content-Length': String(11 * 1024 * 1024) },
        }),
    );
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-BIG' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
    expect(cancelled).toBe(true);
  });

  it('bounds the inline CSV read mid-stream when the body has no Content-Length', async () => {
    // A ~11MB chunked body (no Content-Length) is aborted mid-stream, never
    // fully buffered, and returns RESPONSE_TOO_LARGE.
    const chunk = new Uint8Array(6 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const { ctx } = harness(async () => new Response(body, { status: 200 }));
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-BIG2' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
  });
});

describe('download_statement format=invoice_pdf', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-inv-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('without invoice_number → INVALID_SELECTOR naming it, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', save_to_path: join(dir, 'x.pdf') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('INVALID_SELECTOR');
      expect(r.error.message).toContain('invoice_number');
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('without save_to_path → INVALID_SELECTOR naming it, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('INVALID_SELECTOR');
      expect(r.error.message).toContain('save_to_path');
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('writes the binary PDF to save_to_path', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const { fetchFn, ctx } = harness(async () => new Response(pdfBytes, { status: 200 }));
    const savePath = join(dir, 'invoice.pdf');
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: savePath },
      ctx,
    );
    expect(lastUrl(fetchFn)).toContain('/statements/INV-1/invoice');
    expect(existsSync(savePath)).toBe(true);
    expect(new Uint8Array(readFileSync(savePath))).toEqual(pdfBytes);
    const d = data(r) as { saved_to: string; bytes: number };
    expect(d.bytes).toBe(5);
  });

  it('streams a large PDF body to disk byte-identically', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 256;
    const { ctx } = harness(async () => new Response(big, { status: 200 }));
    const savePath = join(dir, 'big-invoice.pdf');
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    expect(readFileSync(savePath).equals(big)).toBe(true);
    const d = data(r) as { saved_to: string; bytes: number };
    expect(d.bytes).toBe(big.length);
  });

  it('allows a save_to_path inside the download directory', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const inside = mkdtempSync(join(dir, 'inside-'));
    const { ctx } = harness(async () => new Response(pdfBytes, { status: 200 }), realpathSync(dir));
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: join(inside, 'ok.pdf') },
      ctx,
    );
    expect(isErr(r)).toBe(false);
  });

  it('refuses a save_to_path outside the download directory (naming the env var)', async () => {
    const allowed = mkdtempSync(join(dir, 'allowed-'));
    const elsewhere = mkdtempSync(join(dir, 'elsewhere-'));
    const { fetchFn, ctx } = harness(
      async () => new Response('%PDF', { status: 200 }),
      realpathSync(allowed),
    );
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: join(elsewhere, 'x.pdf') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('DOWNLOAD_DIR_NOT_ALLOWED');
      expect(r.error.message).toContain('LABELGRID_DOWNLOAD_DIR');
    }
    // The refusal happens before any network call.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a symlinked-parent escape out of the download directory', async () => {
    const allowed = mkdtempSync(join(dir, 'root-'));
    const outside = mkdtempSync(join(dir, 'outside-'));
    // A symlink INSIDE the allowed root that points OUT of it must not let a
    // write escape: the parent is realpath-resolved before the prefix check.
    const escapeLink = join(allowed, 'escape');
    symlinkSync(outside, escapeLink);
    const { ctx } = harness(
      async () => new Response('%PDF', { status: 200 }),
      realpathSync(allowed),
    );
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: join(escapeLink, 'x.pdf') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('DOWNLOAD_DIR_NOT_ALLOWED');
  });

  it('never overwrites an existing PDF — returns FILE_EXISTS on the second write', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const { ctx } = harness(async () => new Response(pdfBytes, { status: 200 }));
    const savePath = join(dir, 'once.pdf');
    const first = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: savePath },
      ctx,
    );
    expect(isErr(first)).toBe(false);
    const second = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: savePath },
      ctx,
    );
    expect(isErr(second)).toBe(true);
    if (isErr(second)) expect(second.error.code).toBe('FILE_EXISTS');
  });
});

describe('download_statement format=artist_statement_pdf', () => {
  const ACCOUNT = '3f2c1a9e-7b4d-4c1e-9a8b-2d6e5f4a3b21';
  const MONTH = '2026-03';
  const QUARTER = 'Q12026';
  const PDF = Buffer.from('%PDF-1.7\n%test body\n%%EOF\n');
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-art-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const pdfResponse = (contentType = 'application/pdf') =>
    new Response(PDF, { status: 200, headers: { 'Content-Type': contentType } });
  const run = (args: Record<string, unknown>, ctx: ToolContext) =>
    byName('download_statement').handler({ format: 'artist_statement_pdf', ...args }, ctx);

  it('accepts the format in the schema', () => {
    const schema = z.object(byName('download_statement').inputShape);
    expect(
      schema.safeParse({
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: MONTH,
        save_to_path: '/tmp/x.pdf',
      }).success,
    ).toBe(true);
  });

  it('without account_id, period or save_to_path → INVALID_SELECTOR, no request', async () => {
    const full = { account_id: ACCOUNT, period: MONTH, save_to_path: join(dir, 'missing.pdf') };
    for (const drop of ['account_id', 'period', 'save_to_path'] as const) {
      const { fetchFn, ctx } = harness(async () => pdfResponse());
      const args: Record<string, unknown> = { ...full };
      delete args[drop];
      const r = await run(args, ctx);
      expect(isErr(r)).toBe(true);
      if (isErr(r)) {
        expect(r.error.code).toBe('INVALID_SELECTOR');
        expect(r.error.message).toContain(drop);
      }
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('a numeric account_id or a malformed period is refused, no request', async () => {
    const schema = z.object(byName('download_statement').inputShape);
    const zodAccount = schema.safeParse({ format: 'artist_statement_pdf', account_id: '42' });
    expect(zodAccount.success).toBe(false);
    if (!zodAccount.success) {
      expect(JSON.stringify(zodAccount.error.issues)).toContain('account_number');
    }
    expect(schema.safeParse({ format: 'artist_statement_pdf', period: '2026-13' }).success).toBe(
      false,
    );
    for (const bad of [
      { account_id: '42', period: MONTH },
      { account_id: ACCOUNT, period: '2026-13' },
      { account_id: ACCOUNT, period: 'q12026' },
    ]) {
      const { fetchFn, ctx } = harness(async () => pdfResponse());
      const r = await run({ ...bad, save_to_path: join(dir, 'bad.pdf') }, ctx);
      expect(isErr(r)).toBe(true);
      if (isErr(r)) expect(r.error.code).toBe('INVALID_SELECTOR');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('writes the PDF to save_to_path, for a month and a quarter and each PDF media type', async () => {
    const cases: [string, string][] = [
      [MONTH, 'application/pdf'],
      [QUARTER, 'application/pdf; charset=binary'],
      [MONTH, 'Application/PDF'],
    ];
    let n = 0;
    for (const [period, type] of cases) {
      const { fetchFn, ctx } = harness(async () => pdfResponse(type));
      const savePath = join(dir, `statement-${n++}.pdf`);
      const r = await run({ account_id: ACCOUNT, period, save_to_path: savePath }, ctx);
      const d = data(r) as { saved_to: string; bytes: number };
      expect(d.bytes).toBe(PDF.length);
      expect(readFileSync(savePath).equals(PDF)).toBe(true);
      expect(new URL(String(fetchFn.mock.calls[0][0])).pathname).toBe(
        `/api/public/artist-royalties/accounts/${ACCOUNT}/statements/${period}/pdf`,
      );
    }
  });

  it('refuses a save_to_path outside the download directory', async () => {
    const allowed = mkdtempSync(join(dir, 'allowed-'));
    const elsewhere = mkdtempSync(join(dir, 'elsewhere-'));
    const { fetchFn, ctx } = harness(async () => pdfResponse(), realpathSync(allowed));
    const r = await run(
      { account_id: ACCOUNT, period: MONTH, save_to_path: join(elsewhere, 'x.pdf') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('DOWNLOAD_DIR_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never overwrites an existing file', async () => {
    const { ctx } = harness(async () => pdfResponse());
    const savePath = join(dir, 'once-artist.pdf');
    const first = await run({ account_id: ACCOUNT, period: MONTH, save_to_path: savePath }, ctx);
    expect(isErr(first)).toBe(false);
    const second = await run({ account_id: ACCOUNT, period: MONTH, save_to_path: savePath }, ctx);
    expect(isErr(second)).toBe(true);
    if (isErr(second)) expect(second.error.code).toBe('FILE_EXISTS');
    expect(readFileSync(savePath).equals(PDF)).toBe(true);
  });

  it('leaves no file and no partial sibling, and returns a structured error, for each non-PDF answer', async () => {
    const failing = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(Buffer.from('%PDF-1.7\n')));
          controller.error(new Error('connection reset mid-stream'));
        },
      });
    const pdfHeaders = { 'Content-Type': 'application/pdf' };
    const answers: [string, () => Response][] = [
      ['a 204', () => new Response(null, { status: 204 })],
      [
        'a 200 with no bytes',
        () => new Response(new Uint8Array(0), { status: 200, headers: pdfHeaders }),
      ],
      [
        'a 200 with text/html',
        () =>
          new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      ],
      [
        'a 200 with application/pdfx',
        () => new Response(PDF, { status: 200, headers: { 'Content-Type': 'application/pdfx' } }),
      ],
      [
        'HTML labelled application/pdf',
        () => new Response('<!doctype html><p>sign in</p>', { status: 200, headers: pdfHeaders }),
      ],
      [
        'a body that fails midway',
        () => new Response(failing(), { status: 200, headers: pdfHeaders }),
      ],
    ];
    for (const [label, answer] of answers) {
      const caseDir = mkdtempSync(join(dir, 'fail-'));
      const { ctx } = harness(async () => answer());
      const savePath = join(caseDir, 'statement.pdf');
      const r = await run({ account_id: ACCOUNT, period: MONTH, save_to_path: savePath }, ctx);
      expect(isErr(r), label).toBe(true);
      if (isErr(r)) expect(typeof r.error.code, label).toBe('string');
      expect(existsSync(savePath), label).toBe(false);
      expect(readdirSync(caseDir), label).toEqual([]);
    }
  });

  it('a PDF that ends right after its signature is DOWNLOAD_FAILED and writes nothing', async () => {
    const caseDir = mkdtempSync(join(dir, 'short-'));
    const { ctx } = harness(
      async () =>
        new Response(Buffer.from('%PDF-'), {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        }),
    );
    const savePath = join(caseDir, 'statement.pdf');
    const r = await run({ account_id: ACCOUNT, period: MONTH, save_to_path: savePath }, ctx);
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('DOWNLOAD_FAILED');
      expect(r.error.message).toContain('not a complete file');
    }
    expect(existsSync(savePath)).toBe(false);
    expect(readdirSync(caseDir)).toEqual([]);
  });

  it('a save directory swapped for a symlink during the download is INVALID_PATH and writes nothing outside', async () => {
    const root = mkdtempSync(join(dir, 'swap-'));
    const inside = join(root, 'inside');
    const outside = mkdtempSync(join(tmpdir(), 'lgmcp-outside-'));
    const { mkdirSync, renameSync } = await import('node:fs');
    mkdirSync(inside);
    const { ctx } = harness(async () => {
      renameSync(inside, join(root, 'moved'));
      symlinkSync(outside, inside);
      return pdfResponse();
    }, realpathSync(root));
    const savePath = join(inside, 'statement.pdf');
    const r = await run({ account_id: ACCOUNT, period: MONTH, save_to_path: savePath }, ctx);
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.code).toBe('INVALID_PATH');
      expect(r.error.message).toContain('changed during the download');
    }
    expect(readdirSync(outside)).toEqual([]);
    rmSync(outside, { recursive: true, force: true });
  });

  it('a 404 passes through; a 401 is UNAUTHORIZED with the neutral advice', async () => {
    const notFound = harness(
      async () => new Response(JSON.stringify({ message: 'Not found.' }), { status: 404 }),
    );
    const r404 = await run(
      { account_id: ACCOUNT, period: MONTH, save_to_path: join(dir, 'nf.pdf') },
      notFound.ctx,
    );
    expect(isErr(r404)).toBe(true);
    if (isErr(r404)) expect(r404.error.code).toBe('NOT_FOUND');
    const denied = harness(
      async () =>
        new Response(
          JSON.stringify({ message: 'Please upgrade your plan to access this feature.' }),
          { status: 401 },
        ),
    );
    const r401 = await run(
      { account_id: ACCOUNT, period: MONTH, save_to_path: join(dir, 'denied.pdf') },
      denied.ctx,
    );
    expect('error' in r401).toBe(true);
    if ('error' in r401) {
      expect(r401.error.code).toBe('UNAUTHORIZED');
      expect(r401.error.message).toBe('Please upgrade your plan to access this feature.');
      expect(r401.error.suggestion).toContain('Artist Royalties');
    }
    expect(existsSync(join(dir, 'denied.pdf'))).toBe(false);
  });

  it("the formats refuse each other's selectors", async () => {
    const savePath = join(dir, 'cross.pdf');
    const cases: Record<string, unknown>[] = [
      {
        format: 'invoice_pdf',
        invoice_number: 'INV202601',
        account_id: ACCOUNT,
        save_to_path: savePath,
      },
      { format: 'invoice_pdf', invoice_number: 'INV202601', period: MONTH, save_to_path: savePath },
      { format: 'csv', invoice_number: 'INV202601', account_id: ACCOUNT },
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: MONTH,
        invoice_number: 'INV202601',
        save_to_path: savePath,
      },
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: MONTH,
        start_date: '2026-01-01',
        save_to_path: savePath,
      },
    ];
    for (const args of cases) {
      const { fetchFn, ctx } = harness(async () => pdfResponse());
      const r = await byName('download_statement').handler(args, ctx);
      expect(isErr(r), JSON.stringify(args)).toBe(true);
      if (isErr(r)) expect(r.error.code).toBe('INVALID_SELECTOR');
      expect(fetchFn).not.toHaveBeenCalled();
    }
    expect(existsSync(savePath)).toBe(false);
  });
});
