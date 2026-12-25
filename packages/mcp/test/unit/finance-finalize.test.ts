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
  beforeLink: undefined as (() => void) | undefined,
  afterLink: undefined as (() => void) | undefined,
  beforeCreate: undefined as { path: string; run: () => void } | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Writable } = await import('node:stream');
  const fail = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      faults.beforeLink?.();
      if (faults.link !== undefined) throw fail(faults.link);
      actual.linkSync(...args);
      faults.afterLink?.();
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
      if (flags === 'wx' && String(p) === faults.beforeCreate?.path) faults.beforeCreate.run();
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
    faults.beforeLink = undefined;
    faults.afterLink = undefined;
    faults.beforeCreate = undefined;
  });

  /**
   * A PDF call whose save directory `swap` replaces with a symlink to another
   * directory, which holds a file of the same name as the download's temp.
   */
  function swappablePdf() {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'lgmcp-swap-')));
    const inside = join(root, 'inside');
    const moved = join(root, 'moved');
    const outside = join(root, 'outside');
    fs.mkdirSync(inside);
    fs.mkdirSync(outside);
    const partial = `statement.pdf.partial-${process.pid}`;
    const decoy = join(outside, partial);
    fs.writeFileSync(decoy, 'another download');
    const savePath = join(inside, 'statement.pdf');
    return {
      root,
      moved,
      outside,
      partial,
      decoy,
      savePath,
      swap: () => {
        fs.renameSync(inside, moved);
        fs.symlinkSync(outside, inside);
      },
      call: () =>
        download?.handler(
          {
            format: 'artist_statement_pdf',
            account_id: ACCOUNT,
            period: '2026-03',
            save_to_path: savePath,
          },
          context(root),
        ),
    };
  }

  it.each(['at the failed link', 'just before the destination is created'])(
    'the copy fallback publishes nothing when the save directory is swapped %s',
    async (when) => {
      const t = swappablePdf();
      faults.link = 'EXDEV';
      if (when === 'at the failed link') faults.beforeLink = t.swap;
      else faults.beforeCreate = { path: t.savePath, run: t.swap };
      const r = await t.call();
      expect(r).toMatchObject({
        error: {
          code: 'INVALID_PATH',
          message: expect.stringContaining('partial file may remain'),
        },
      });
      expect(fs.readdirSync(t.outside)).toEqual([t.partial]);
      expect(fs.readFileSync(t.decoy, 'utf8')).toBe('another download');
      expect(fs.readdirSync(t.moved)).toEqual([t.partial]);
      fs.rmSync(t.root, { recursive: true, force: true });
    },
  );

  it('a replacement that cannot be followed is reported as a changed directory', async () => {
    const t = swappablePdf();
    faults.link = 'EXDEV';
    faults.beforeLink = () => {
      const inside = join(t.root, 'inside');
      fs.renameSync(inside, t.moved);
      fs.symlinkSync(inside, inside);
    };
    const r = await t.call();
    expect(r).toMatchObject({
      error: {
        code: 'INVALID_PATH',
        message: expect.stringContaining('partial file may remain'),
      },
    });
    expect(fs.readdirSync(t.moved)).toEqual([t.partial]);
    fs.rmSync(t.root, { recursive: true, force: true });
  });

  it('a save directory swapped right after the link keeps the other partial file and is reported', async () => {
    const t = swappablePdf();
    faults.afterLink = t.swap;
    const r = await t.call();
    expect(r).toMatchObject({
      error: {
        code: 'INVALID_PATH',
        message: expect.stringContaining('may be in the original directory'),
      },
    });
    expect(fs.readdirSync(t.outside)).toEqual([t.partial]);
    expect(fs.readFileSync(t.decoy, 'utf8')).toBe('another download');
    expect(fs.readFileSync(join(t.moved, 'statement.pdf')).equals(PDF)).toBe(true);
    fs.rmSync(t.root, { recursive: true, force: true });
  });

  it('a temp removed by someone else after the link is still a saved file', async () => {
    const t = swappablePdf();
    faults.afterLink = () => fs.unlinkSync(`${t.savePath}.partial-${process.pid}`);
    const r = await t.call();
    expect(r).toEqual({ data: { saved_to: t.savePath, bytes: PDF.length } });
    fs.rmSync(t.root, { recursive: true, force: true });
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
