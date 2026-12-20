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
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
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
  };
});

const ACCOUNT = '3f2c1a9e-7b4d-4c1e-9a8b-2d6e5f4a3b21';
const PDF = Buffer.from('%PDF-1.7\n%test body\n%%EOF\n');

function context(downloadDir: string): ToolContext {
  const client = new LabelGridClient({
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
    fetchFn: (async () =>
      new Response(PDF, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      })) as unknown as typeof fetch,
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
});
