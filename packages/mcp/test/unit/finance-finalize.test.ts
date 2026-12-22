import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LabelGridClient } from '@labelgrid/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config.js';
import { financeTools } from '../../src/tools/finance.js';
import type { ToolContext } from '../../src/tools/types.js';

const faults = vi.hoisted(() => ({
  link: undefined as string | undefined,
  copy: undefined as string | undefined,
  write: undefined as string | undefined,
  swapAt: undefined as string | undefined,
  swapTo: undefined as string | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Writable } = await import('node:stream');
  const fail = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (faults.link !== undefined) throw fail(faults.link);
      return actual.linkSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      if (faults.copy !== undefined) throw fail(faults.copy);
      return actual.copyFileSync(...args);
    },
    writeSync: (...args: unknown[]) => {
      if (faults.copy !== undefined) throw fail(faults.copy);
      return (actual.writeSync as (...a: unknown[]) => number)(...args);
    },
    // A disk that takes the file but fails on its first write.
    createWriteStream: (...args: Parameters<typeof actual.createWriteStream>) => {
      const code = faults.write;
      if (code === undefined) return actual.createWriteStream(...args);
      const { fd } = args[1] as { fd: number };
      return new Writable({
        write: (_chunk, _encoding, done) => done(fail(code)),
        destroy: (err, done) => {
          actual.closeSync(fd);
          done(err);
        },
      });
    },
    // Swaps the freshly created destination for a symlink, as a racing process could.
    openSync: (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
      const fd = (actual.openSync as (...a: unknown[]) => number)(p, flags, mode);
      if (faults.swapTo !== undefined && flags === 'wx' && String(p) === faults.swapAt) {
        actual.unlinkSync(p);
        actual.symlinkSync(faults.swapTo, p);
      }
      return fd;
    },
  };
});

const ACCOUNT = '3f2c1a9e-7b4d-4c1e-9a8b-2d6e5f4a3b21';
const PDF = Buffer.from('%PDF-1.7\n%test body\n%%EOF\n');

const pdfFetch = async (_url: string): Promise<Response> =>
  new Response(PDF, { status: 200, headers: { 'Content-Type': 'application/pdf' } });

function context(downloadDir: string, fetchFn = pdfFetch): ToolContext {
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
    downloadDir,
  };
  return { client, config } as ToolContext;
}

const download = financeTools.find((t) => t.name === 'download_statement');
if (!download) throw new Error('download_statement not found');

describe('publishing a downloaded file without hardlinks', () => {
  afterEach(() => {
    faults.link = undefined;
    faults.copy = undefined;
    faults.write = undefined;
    faults.swapAt = undefined;
    faults.swapTo = undefined;
  });

  it('the copy fallback never writes through a symlink swapped in after the create', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-final-')));
    const outside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-outside-')));
    const victim = join(outside, 'keep.txt');
    fs.writeFileSync(victim, 'keep me');
    const savePath = join(dir, 'statement.pdf');
    faults.link = 'EXDEV';
    faults.swapAt = savePath;
    faults.swapTo = victim;
    const r = await download.handler(
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: '2026-03',
        save_to_path: savePath,
      },
      context(dir),
    );
    expect('error' in r && r.error.code).toBe('WRITE_FAILED');
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
    expect(fs.lstatSync(savePath).isSymbolicLink()).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('a failed copy over an existing file is FILE_EXISTS and leaves that file intact', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-final-')));
    const savePath = join(dir, 'statement.pdf');
    fs.writeFileSync(savePath, 'kept bytes');
    faults.link = 'EXDEV';
    faults.copy = 'EIO';
    const r = await download.handler(
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: '2026-03',
        save_to_path: savePath,
      },
      context(dir),
    );
    expect('error' in r && r.error.code).toBe('FILE_EXISTS');
    expect(fs.readFileSync(savePath, 'utf8')).toBe('kept bytes');
    expect(fs.readdirSync(dir)).toEqual(['statement.pdf']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a failed copy to a new path leaves no file behind', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-final-')));
    const savePath = join(dir, 'statement.pdf');
    faults.link = 'EXDEV';
    faults.copy = 'EIO';
    const r = await download.handler(
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: '2026-03',
        save_to_path: savePath,
      },
      context(dir),
    );
    expect('error' in r && r.error.code).toBe('WRITE_FAILED');
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the copy fallback publishes the bytes and reports their count', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-final-')));
    const savePath = join(dir, 'statement.pdf');
    faults.link = 'EXDEV';
    const r = await download.handler(
      {
        format: 'artist_statement_pdf',
        account_id: ACCOUNT,
        period: '2026-03',
        save_to_path: savePath,
      },
      context(dir),
    );
    expect('data' in r && r.data).toEqual({ saved_to: savePath, bytes: PDF.length });
    expect(fs.readFileSync(savePath).equals(PDF)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['statement.pdf']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a csv write that fails on disk is WRITE_FAILED and leaves no file', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-final-')));
    const zip = Buffer.concat([
      Buffer.from('PK\x03\x04', 'latin1'),
      Buffer.from('test entry'),
      Buffer.from('PK\x05\x06', 'latin1'),
      Buffer.alloc(18),
    ]);
    const fetchFn = vi.fn(async (url: string) =>
      new URL(url).host === 'files.example.test'
        ? new Response(zip)
        : new Response(
            JSON.stringify({ uri: 'https://files.example.test/export.zip?signature=signed-value' }),
          ),
    );
    faults.write = 'ENOSPC';
    const r = await download.handler(
      {
        format: 'csv',
        invoice_number: '00000000-0000-4000-8000-000000000001',
        save_to_path: join(dir, 'statement.zip'),
      },
      context(dir, fetchFn),
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect('error' in r && r.error.code).toBe('WRITE_FAILED');
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
