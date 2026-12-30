import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ApiResult, LabelGridClient } from '@labelgrid/core';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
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

  it('keeps the required inputs, paging and save path rules in the descriptions', () => {
    const q = byName('query_financials').description;
    expect(q).toContain('`group_by` is REQUIRED');
    expect(q).toContain('pass `cursor` to page');
    const d = byName('download_statement').description;
    expect(d).toContain('invoice_number and save_to_path REQUIRED');
    expect(d).toContain('save_to_path (ending in .zip) REQUIRED');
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

const INVOICE = '00000000-0000-4000-8000-000000000001';
/** The envelope of a ZIP: its signature, a few bytes and an end record. */
const ZIP = Buffer.concat([
  Buffer.from('PK\x03\x04', 'latin1'),
  Buffer.from('test entry'),
  Buffer.from('PK\x05\x06', 'latin1'),
  Buffer.alloc(18),
]);
const ZIP_END = ZIP.subarray(ZIP.length - 22);
const LINK = 'https://files.example.test/export.zip?signature=signed-value';

function typed(body: BodyInit | null, contentType: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

/** The API's answer once an export is finished. */
function ready(uri: string = LINK): Response {
  return typed(JSON.stringify({ filename: 'a.zip', uri, context: 'cached' }), 'application/json');
}

/** Sends storage requests to `storage` and every other request to `api`. */
function route(
  api: () => Response,
  storage: () => Response | Promise<Response> = () => new Response(ZIP),
): Responder {
  return async (url) => (new URL(url).host === 'files.example.test' ? storage() : api());
}

/** A new empty directory under `parent`, as its real path. */
function emptyDir(parent: string): string {
  return realpathSync(mkdtempSync(join(parent, 'case-')));
}

/** Calls download_statement through a server and an in-memory client. */
async function callDownload(
  args: Record<string, unknown>,
  responder: Responder,
  downloadDir: string,
) {
  const fetchFn = vi.fn(responder);
  const config: Config = {
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok-test-value-abc123',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: false,
    toolsets: null,
    downloadDir,
  };
  const apiClient = new LabelGridClient({
    baseUrl: config.baseUrl,
    token: config.token,
    fetchFn: fetchFn as unknown as typeof fetch,
    version: 't',
  });
  const server = buildServer(config, apiClient, financeTools);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: 'download_statement', arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    const body = JSON.parse(text) as Record<string, unknown> & {
      error?: { code: string; message: string; status: number };
    };
    return { isError: result.isError === true, body, text, fetchFn };
  } finally {
    await client.close();
  }
}

/** A body that hands over `file` on its first read and records reads and a cancel. */
function recordingBody(file: Uint8Array) {
  const seen = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.pulls += 1;
        controller.enqueue(new Uint8Array(file));
        controller.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, body };
}

/** A save directory that `swap` replaces with a symlink to a directory outside `root`. */
function swappableDir(parent: string) {
  const root = emptyDir(parent);
  const outside = emptyDir(parent);
  const inside = join(root, 'inside');
  mkdirSync(inside);
  const swap = () => {
    renameSync(inside, join(root, 'moved'));
    symlinkSync(outside, inside);
  };
  return { root, inside, outside, swap };
}

/** A body that fails before it delivers a byte. */
function failingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('connection reset'));
    },
  });
}

/** Whether a partial download in `saveDir` holds bytes, waiting up to two seconds for it. */
async function partialHasBytes(saveDir: string): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    const partial = readdirSync(saveDir).find((f) => f.includes('.partial-'));
    if (partial !== undefined && statSync(join(saveDir, partial)).size > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

describe('download_statement format=csv', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-fin-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const csvResponder: Responder = route(() => ready());
  const byInvoice = { invoice_number: INVOICE };
  const byRange = { start_date: '2026-01-01', end_date: '2026-01-31' };

  /** Asks for the csv of one statement, saved to `statement.zip` in an empty directory. */
  async function csvCall(
    responder: Responder,
    selectors: Record<string, unknown> = byInvoice,
    saveDir: string = emptyDir(dir),
  ) {
    const savePath = join(saveDir, 'statement.zip');
    const r = await callDownload(
      { format: 'csv', ...selectors, save_to_path: savePath },
      responder,
      saveDir,
    );
    return { ...r, saveDir, savePath };
  }

  it.each<[string, Record<string, unknown>, string, Record<string, string>]>([
    ['one statement', byInvoice, `/statements/${INVOICE}/csv`, {}],
    ['a date range', byRange, '/statements/export/csv', byRange],
  ])('a finished export is saved as the ZIP: %s', async (_what, selectors, path, query) => {
    const { isError, body, text, fetchFn, saveDir, savePath } = await csvCall(
      csvResponder,
      selectors,
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(isError).toBe(false);
    expect(body).toEqual({ export_status: 'ready', saved_to: savePath, bytes: ZIP.length });
    expect(readFileSync(savePath).equals(ZIP)).toBe(true);
    expect(readdirSync(saveDir)).toEqual(['statement.zip']);
    const [api, storage] = fetchFn.mock.calls;
    const url = new URL(api[0]);
    expect(url.pathname.endsWith(path)).toBe(true);
    expect(Object.fromEntries(url.searchParams)).toEqual(query);
    expect(storage[0]).toBe(LINK);
    expect(storage[1].headers).toBeUndefined();
    expect(storage[1].redirect).toBe('manual');
    expect(text).not.toContain('signed-value');
  });

  const queued = () =>
    typed('{"message":"server text","lockname":"lock-value"}', 'application/json', 202);
  const running = () => typed('{"message":"server text"}', 'application/json', 409);
  const plainPending = {
    export_status: 'pending',
    message:
      'The export is not ready yet; nothing was written. An export can take more than 15 minutes. Make the same call again every few minutes. If it is still pending 30 minutes after the first call, or after the last reported failure, stop polling and tell the user the export has not finished: it is waiting or running, or it stopped without reporting a failure. The same call later returns the file, reports a failure or is pending again; if the export has not started within six hours, that call can queue a new one. If a call made 6 to 24 hours after the first is still pending, stop and tell the user to contact support.',
  };

  it.each<[string, () => Response, Record<string, unknown>]>([
    ['queued, one statement', queued, byInvoice],
    ['queued, a date range', queued, byRange],
    ['already running, one statement', running, byInvoice],
    ['already running, a date range', running, byRange],
  ])(
    'an export that is not ready is a pending result, not an error, and writes nothing: %s',
    async (_what, answer, selectors) => {
      const { isError, body, text, fetchFn, saveDir } = await csvCall(route(answer), selectors);
      expect(isError).toBe(false);
      expect(body).toEqual(plainPending);
      expect(text).not.toContain('server text');
      expect(text).not.toContain('lock-value');
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(readdirSync(saveDir)).toEqual([]);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['one statement', byInvoice],
    ['a date range', byRange],
  ])('an export queued after a failed one is pending and says so: %s', async (_what, selectors) => {
    const { isError, body, text, fetchFn, saveDir } = await csvCall(
      route(() =>
        typed(
          '{"message":"server text","lockname":"lock-value","context":"previous_export_failed"}',
          'application/json',
          202,
        ),
      ),
      selectors,
    );
    expect(isError).toBe(false);
    expect(body).toEqual({
      export_status: 'pending',
      previous_export_failed: true,
      message:
        'The previous export failed and produced no file. A new export is queued; nothing was written. Tell the user. If an earlier call already reported a failure for this export, stop and tell the user to contact support. Otherwise make the same call again every few minutes. If it reports a failure again, stop and tell the user to contact support. If it is still pending 30 minutes from now, stop polling and tell the user the new export has not finished: it is waiting or running, or it stopped without reporting a failure. The same call later returns the file, reports a failure or is pending again; if the export has not started within six hours, that call can queue a new one. If a call made 6 to 24 hours from now is still pending, stop and tell the user to contact support.',
    });
    expect(text).not.toContain('server text');
    expect(text).not.toContain('lock-value');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it.each<[string, number, string, string]>([
    ['another context', 202, '{"context":"cached"}', 'application/json'],
    ['a different case', 202, '{"context":"PREVIOUS_EXPORT_FAILED"}', 'application/json'],
    ['a trailing space', 202, '{"context":"previous_export_failed "}', 'application/json'],
    ['a context of true', 202, '{"context":true}', 'application/json'],
    ['a context of null', 202, '{"context":null}', 'application/json'],
    ['a list with the value', 202, '{"context":["previous_export_failed"]}', 'application/json'],
    ['a nested value', 202, '{"data":{"context":"previous_export_failed"}}', 'application/json'],
    ['only the message', 202, '{"message":"previous_export_failed"}', 'application/json'],
    ['a JSON string', 202, '"previous_export_failed"', 'application/json'],
    ['a JSON list', 202, '[{"context":"previous_export_failed"}]', 'application/json'],
    ['a text body', 202, 'previous_export_failed', 'text/plain'],
    ['an empty body', 202, '', 'application/json'],
    ['a JSON null', 202, 'null', 'application/json'],
    ['a running export', 409, '{"context":"previous_export_failed"}', 'application/json'],
  ])(
    'an export is plainly pending unless a 202 reports the failure: %s',
    async (_what, status, answer, type) => {
      const { isError, body, fetchFn, saveDir } = await csvCall(
        route(() => typed(answer, type, status)),
      );
      expect(isError).toBe(false);
      expect(body).toEqual(plainPending);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(readdirSync(saveDir)).toEqual([]);
    },
  );

  it('a finished export is saved whatever its context says', async () => {
    const { isError, body, savePath } = await csvCall(
      route(() =>
        typed(JSON.stringify({ uri: LINK, context: 'previous_export_failed' }), 'application/json'),
      ),
    );
    expect(isError).toBe(false);
    expect(body).toEqual({ export_status: 'ready', saved_to: savePath, bytes: ZIP.length });
    expect(readFileSync(savePath).equals(ZIP)).toBe(true);
  });

  it('the description names the failure flag and the 30 minute limit', () => {
    const { description } = byName('download_statement');
    expect(description).toContain('`previous_export_failed: true`');
    expect(description).toContain(
      'Still pending after 30 minutes: stop polling and tell the user it has not finished; the message says what to do next.',
    );
    expect(description).toContain(
      'if it comes back again, stop and tell the user to contact support',
    );
    expect(description).not.toContain('three pending calls');
  });

  it('csv without save_to_path is INVALID_SELECTOR and sends nothing', async () => {
    const { isError, body, fetchFn } = await callDownload(
      { format: 'csv', ...byInvoice },
      csvResponder,
      emptyDir(dir),
    );
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_SELECTOR');
    expect(body.error?.message).toContain('save_to_path');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a csv save_to_path that does not end in .zip is INVALID_PATH and sends nothing', async () => {
    const saveDir = emptyDir(dir);
    const { isError, body, fetchFn } = await callDownload(
      { format: 'csv', ...byInvoice, save_to_path: join(saveDir, 'out.csv') },
      csvResponder,
      saveDir,
    );
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_PATH');
    expect(body.error?.message).toContain('.zip');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it.each<[string, () => Response]>([
    ['no fields', () => typed('{}', 'application/json')],
    ['a uri that is not text', () => typed('{"uri":5}', 'application/json')],
    ['an ftp uri', () => ready('ftp://files.example.test/signed-value')],
    ['an http uri', () => ready(LINK.replace('https:', 'http:'))],
    ['a uri with a user name', () => ready('https://user:signed-value@files.example.test/a.zip')],
    [
      'the link in another field',
      () => typed(JSON.stringify({ download_url: LINK }), 'application/json'),
    ],
    ['an empty body', () => typed('', 'application/json')],
    ['a text/csv body', () => typed('a,b', 'text/csv')],
    [
      'JSON cut inside the link',
      () => typed(`{"filename":"a.zip","uri":"${LINK}`, 'application/json'),
    ],
  ])('a csv answer without a usable link is DOWNLOAD_URL_INVALID: %s', async (_what, answer) => {
    const { isError, body, text, fetchFn, saveDir } = await csvCall(route(answer));
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('DOWNLOAD_URL_INVALID');
    expect(text).not.toContain('signed-value');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it.each<[string, string, () => Response]>([
    ['an expired link', 'DOWNLOAD_FAILED', () => new Response('expired', { status: 403 })],
    [
      'a redirect',
      'DOWNLOAD_FAILED',
      () => new Response(null, { status: 302, headers: { Location: `${LINK}&next=1` } }),
    ],
    ['part of the file', 'DOWNLOAD_FAILED', () => new Response(ZIP, { status: 206 })],
    ['no bytes', 'EMPTY_DOWNLOAD', () => new Response('')],
    [
      'the wrong start',
      'DOWNLOAD_FAILED',
      () => new Response(Buffer.concat([Buffer.from('<html>'), ZIP_END])),
    ],
    [
      'no end record',
      'DOWNLOAD_FAILED',
      () => new Response(ZIP.subarray(0, ZIP.length - ZIP_END.length)),
    ],
    [
      'a request that fails',
      'NETWORK_ERROR',
      () => {
        throw new TypeError(`fetch failed for ${LINK}`);
      },
    ],
    [
      'a request that times out',
      'TIMEOUT',
      () => {
        throw new DOMException(`timed out: ${LINK}`, 'TimeoutError');
      },
    ],
  ])('a storage answer that is not a whole ZIP writes nothing: %s', async (_what, code, answer) => {
    const { isError, body, text, fetchFn, saveDir } = await csvCall(route(() => ready(), answer));
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(isError).toBe(true);
    expect(body.error?.code).toBe(code);
    expect(text).not.toContain('signed-value');
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it('a save directory swapped while storage answers is INVALID_PATH and the body is not read', async () => {
    const { root, inside, outside, swap } = swappableDir(dir);
    const { seen, body: zip } = recordingBody(ZIP);
    const { isError, body, fetchFn } = await callDownload(
      { format: 'csv', ...byInvoice, save_to_path: join(inside, 'statement.zip') },
      route(
        () => ready(),
        () => {
          swap();
          return new Response(zip);
        },
      ),
      root,
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_PATH');
    expect(readdirSync(outside)).toEqual([]);
    expect(seen).toEqual({ pulls: 0, cancelled: true });
  });

  it('an existing file is refused before any csv request', async () => {
    const saveDir = emptyDir(dir);
    writeFileSync(join(saveDir, 'statement.zip'), 'old statement');
    const { isError, body, fetchFn, savePath } = await csvCall(csvResponder, byInvoice, saveDir);
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('FILE_EXISTS');
    expect(readFileSync(savePath, 'utf8')).toBe('old statement');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a csv save_to_path outside the download directory is refused before any request', async () => {
    const { isError, body, fetchFn } = await callDownload(
      { format: 'csv', ...byInvoice, save_to_path: join(emptyDir(dir), 'statement.zip') },
      csvResponder,
      emptyDir(dir),
    );
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('DOWNLOAD_DIR_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each<[string, string, () => Response]>([
    [
      'the body fails after a 202',
      'NETWORK_ERROR',
      () => new Response(failingBody(), { status: 202 }),
    ],
    [
      'the body fails after a 409',
      'NETWORK_ERROR',
      () => new Response(failingBody(), { status: 409 }),
    ],
    [
      'an oversized 409',
      'RESPONSE_TOO_LARGE',
      () =>
        new Response('{"message":"server text"}', {
          status: 409,
          headers: { 'Content-Length': '10000001' },
        }),
    ],
  ])('a csv answer that could not be read keeps its own error: %s', async (_what, code, answer) => {
    const { isError, body, fetchFn, saveDir } = await csvCall(route(answer));
    expect(isError).toBe(true);
    expect(body.error?.code).toBe(code);
    expect(body).not.toHaveProperty('export_status');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it('a 409 with its own error code is that error, not pending', async () => {
    const { isError, body, fetchFn, saveDir } = await csvCall(
      route(() =>
        typed(
          '{"error_code":"EXPORT_UNAVAILABLE","message":"server text"}',
          'application/json',
          409,
        ),
      ),
    );
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('EXPORT_UNAVAILABLE');
    expect(body).not.toHaveProperty('export_status');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it('a transfer that stops after bytes were written leaves no file', async () => {
    const saveDir = emptyDir(dir);
    let sawBytes = false;
    let pulls = 0;
    const stopping = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(new Uint8Array(ZIP.subarray(0, 8)));
              return;
            }
            sawBytes = await partialHasBytes(saveDir);
            controller.error(new Error(`connection reset for ${LINK}`));
          },
        }),
      );
    const { isError, body, text } = await csvCall(
      route(() => ready(), stopping),
      byInvoice,
      saveDir,
    );
    expect(sawBytes).toBe(true);
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('DOWNLOAD_FAILED');
    expect(text).not.toContain('signed-value');
    expect(readdirSync(saveDir)).toEqual([]);
  });

  /**
   * Calls for a csv whose body delivers `first`, waits until those bytes are in
   * the temp file, swaps the save directory (its replacement holds `decoy` under
   * the temp file's name), then ends with `last` or fails.
   */
  async function swappedMidTransfer(first: Buffer, last: Buffer | Error, decoy?: Buffer) {
    const { root, inside, outside, swap } = swappableDir(dir);
    const partial = `statement.zip.partial-${process.pid}`;
    if (decoy !== undefined) writeFileSync(join(outside, partial), decoy);
    let sawBytes = false;
    let pulls = 0;
    const swapping = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(new Uint8Array(first));
              return;
            }
            sawBytes = await partialHasBytes(inside);
            swap();
            if (last instanceof Error) {
              controller.error(last);
              return;
            }
            controller.enqueue(new Uint8Array(last));
            controller.close();
          },
        }),
      );
    const result = await callDownload(
      { format: 'csv', ...byInvoice, save_to_path: join(inside, 'statement.zip') },
      route(() => ready(), swapping),
      root,
    );
    expect(sawBytes).toBe(true);
    return { ...result, outside, moved: join(root, 'moved'), partial };
  }

  const DECOY = Buffer.concat([ZIP.subarray(0, 4), Buffer.from('another download'), ZIP_END]);

  it.each<[string, Buffer, Buffer | Error]>([
    ['the transfer completes', ZIP.subarray(0, 8), ZIP.subarray(8)],
    ['the file fails its check', Buffer.from('not a zip'), Buffer.from(' at all')],
    ['the stream fails', ZIP.subarray(0, 8), new Error(`connection reset for ${LINK}`)],
  ])(
    'a save directory swapped after bytes were written: when %s, the other partial file is kept and nothing is published',
    async (_what, first, last) => {
      const { isError, body, text, outside, moved, partial } = await swappedMidTransfer(
        first,
        last,
        DECOY,
      );
      expect(isError).toBe(true);
      expect(body.error?.code).toBe('INVALID_PATH');
      expect(body.error?.message).toContain('save directory changed');
      expect(body.error?.message).toContain('partial file may remain');
      expect(text).not.toContain('signed-value');
      expect(readdirSync(outside)).toEqual([partial]);
      expect(readFileSync(join(outside, partial)).equals(DECOY)).toBe(true);
      expect(readdirSync(moved)).toEqual([partial]);
    },
  );

  it('a stream that fails after the save directory was swapped reports the partial file it leaves', async () => {
    const { body, text, outside, moved, partial } = await swappedMidTransfer(
      ZIP.subarray(0, 8),
      new Error(`connection reset for ${LINK}`),
    );
    expect(body.error?.code).toBe('INVALID_PATH');
    expect(body.error?.message).toContain('partial file may remain');
    expect(text).not.toContain('signed-value');
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(moved)).toEqual([partial]);
  });

  it('a second csv save to the same path is refused without a request', async () => {
    const saveDir = emptyDir(dir);
    const first = await csvCall(csvResponder, byInvoice, saveDir);
    expect(first.body.export_status).toBe('ready');
    const second = await csvCall(csvResponder, byInvoice, saveDir);
    expect(second.isError).toBe(true);
    expect(second.body.error?.code).toBe('FILE_EXISTS');
    expect(second.fetchFn).not.toHaveBeenCalled();
    expect(readFileSync(second.savePath).equals(ZIP)).toBe(true);
  });

  it('a csv path taken during the transfer is FILE_EXISTS and is kept', async () => {
    const saveDir = emptyDir(dir);
    const taken = join(saveDir, 'statement.zip');
    const { isError, body, fetchFn } = await csvCall(
      route(
        () => ready(),
        () => {
          writeFileSync(taken, 'written meanwhile');
          return new Response(ZIP);
        },
      ),
      byInvoice,
      saveDir,
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('FILE_EXISTS');
    expect(readFileSync(taken, 'utf8')).toBe('written meanwhile');
    expect(readdirSync(saveDir)).toEqual(['statement.zip']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['none', {}],
    ['an invoice with both dates', { ...byInvoice, ...byRange }],
    ['a start date only', { start_date: byRange.start_date }],
    ['an end date only', { end_date: byRange.end_date }],
    ['a blank invoice', { invoice_number: '' }],
    ['a blank invoice with both dates', { invoice_number: '', ...byRange }],
  ])('csv takes exactly one complete selector: %s', async (_what, selectors) => {
    const { isError, body, fetchFn, saveDir } = await csvCall(csvResponder, selectors);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_SELECTOR');
    expect(readdirSync(saveDir)).toEqual([]);
  });

  it('reports the canonical write path when the parent is a symlink', async () => {
    const realDir = mkdtempSync(join(dir, 'real-'));
    const linkDir = join(dir, 'via-link');
    symlinkSync(realDir, linkDir);
    // Allow-list the parent so the symlinked path is permitted.
    const { ctx } = harness(csvResponder, realpathSync(dir));
    const savePath = join(linkDir, 'out.zip');
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: savePath },
      ctx,
    );
    const d = data(r) as { saved_to: string; bytes: number };
    // The file lands at (and is reported at) the resolved real directory, not the
    // caller-supplied symlinked path.
    expect(d.saved_to).toBe(join(realpathSync(realDir), 'out.zip'));
    expect(readFileSync(join(realDir, 'out.zip')).equals(ZIP)).toBe(true);
  });

  it('rejects a relative save_to_path without any HTTP call', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: 'relative/out.zip' },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a save_to_path whose parent directory does not exist', async () => {
    const { fetchFn, ctx } = harness(csvResponder);
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-9', save_to_path: join(dir, 'nope', 'out.zip') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('passes through a 404 as a structured error', async () => {
    const { ctx } = harness(async () => new Response('{"message":"gone"}', { status: 404 }));
    const r = await byName('download_statement').handler(
      { format: 'csv', invoice_number: 'INV-X', save_to_path: join(dir, 'nf.zip') },
      ctx,
    );
    expect(isErr(r)).toBe(true);
    if (isErr(r)) expect(r.error.code).toBe('NOT_FOUND');
  });
});

describe('download_statement format=invoice_pdf', () => {
  const PDF = Buffer.from('%PDF-1.7\n%test body\n%%EOF\n');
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
    const { fetchFn, ctx } = harness(async () => typed(PDF, 'application/pdf'));
    const savePath = join(dir, 'invoice.pdf');
    const r = await byName('download_statement').handler(
      { format: 'invoice_pdf', invoice_number: 'INV-1', save_to_path: savePath },
      ctx,
    );
    expect(lastUrl(fetchFn)).toContain('/statements/INV-1/invoice');
    expect(existsSync(savePath)).toBe(true);
    expect(readFileSync(savePath).equals(PDF)).toBe(true);
    const d = data(r) as { saved_to: string; bytes: number };
    expect(d.bytes).toBe(PDF.length);
  });

  it('streams a large PDF body to disk byte-identically', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 256;
    big.write('%PDF-', 0);
    big.write('%%EOF', big.length - 5);
    const { ctx } = harness(async () => typed(big, 'application/pdf'));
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
    const inside = mkdtempSync(join(dir, 'inside-'));
    const { ctx } = harness(async () => typed(PDF, 'application/pdf'), realpathSync(dir));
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
    const { ctx } = harness(async () => typed(PDF, 'application/pdf'));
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

  it.each<[string, string, () => Response]>([
    ['a 204', 'DOWNLOAD_FAILED', () => new Response(null, { status: 204 })],
    ['part of the file', 'DOWNLOAD_FAILED', () => typed(PDF, 'application/pdf', 206)],
    ['a PDF sent as text/plain', 'DOWNLOAD_FAILED', () => typed(PDF, 'text/plain')],
    ['a PDF with no media type', 'DOWNLOAD_FAILED', () => new Response(PDF)],
    [
      'bytes without the PDF signature',
      'DOWNLOAD_FAILED',
      () => typed('<html>sign in</html>\n%%EOF\n', 'application/pdf'),
    ],
    [
      'a PDF without its end marker',
      'DOWNLOAD_FAILED',
      () => typed('%PDF-1.7\ncut', 'application/pdf'),
    ],
    ['a null body', 'EMPTY_DOWNLOAD', () => typed(null, 'application/pdf')],
    ['an empty body', 'EMPTY_DOWNLOAD', () => typed('', 'application/pdf')],
  ])(
    'an invoice answer that is not a whole PDF writes nothing: %s',
    async (_what, code, answer) => {
      const saveDir = emptyDir(dir);
      const { isError, body } = await callDownload(
        {
          format: 'invoice_pdf',
          invoice_number: INVOICE,
          save_to_path: join(saveDir, 'invoice.pdf'),
        },
        async () => answer(),
        saveDir,
      );
      expect(isError).toBe(true);
      expect(body.error?.code).toBe(code);
      expect(readdirSync(saveDir)).toEqual([]);
    },
  );

  it('an invoice save directory swapped during the download is INVALID_PATH and the body is not read', async () => {
    const { root, inside, outside, swap } = swappableDir(dir);
    const { seen, body: pdf } = recordingBody(PDF);
    const { isError, body } = await callDownload(
      { format: 'invoice_pdf', invoice_number: INVOICE, save_to_path: join(inside, 'invoice.pdf') },
      async () => {
        swap();
        return typed(pdf, 'application/pdf');
      },
      root,
    );
    expect(isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_PATH');
    expect(readdirSync(outside)).toEqual([]);
    expect(seen).toEqual({ pulls: 0, cancelled: true });
  });

  it('an invoice PDF with media type parameters is saved', async () => {
    const saveDir = emptyDir(dir);
    const savePath = join(saveDir, 'invoice.pdf');
    const { isError, body } = await callDownload(
      { format: 'invoice_pdf', invoice_number: INVOICE, save_to_path: savePath },
      async () => typed(PDF, 'application/pdf; charset=binary'),
      saveDir,
    );
    expect(isError).toBe(false);
    expect(body).toEqual({ saved_to: savePath, bytes: PDF.length });
    expect(readFileSync(savePath).equals(PDF)).toBe(true);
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
