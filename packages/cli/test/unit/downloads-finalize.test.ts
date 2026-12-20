/**
 * The download finalizer under filesystem faults: `node:fs` is wrapped so a
 * test can make one call fail for one path, while every other call is real.
 */

import * as realFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const faults = vi.hoisted(() => ({
  statFor: undefined as string | undefined,
  linkCode: undefined as string | undefined,
  copyCode: undefined as string | undefined,
}));

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: injected`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const statSync = ((p: realFs.PathLike, ...rest: unknown[]) => {
    if (faults.statFor !== undefined && String(p) === faults.statFor) throw errno('EIO');
    return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.statSync;
  const linkSync = ((a: realFs.PathLike, b: realFs.PathLike) => {
    if (faults.linkCode !== undefined) throw errno(faults.linkCode);
    return actual.linkSync(a, b);
  }) as typeof actual.linkSync;
  const copyFileSync = ((a: realFs.PathLike, b: realFs.PathLike, mode?: number) => {
    if (faults.copyCode !== undefined) throw errno(faults.copyCode);
    return actual.copyFileSync(a, b, mode);
  }) as typeof actual.copyFileSync;
  const wrapped = { ...actual, statSync, linkSync, copyFileSync };
  return { ...wrapped, default: wrapped };
});

const { streamDownload } = await import('../../src/downloads.js');

const NEW_BYTES = '%PDF-1.7\nnew statement\n%%EOF\n';

function body(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

let dir: string;
beforeAll(() => {
  dir = realFs.mkdtempSync(join(tmpdir(), 'lg-cli-finalize-'));
});
afterAll(() => realFs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  faults.statFor = undefined;
  faults.linkCode = undefined;
  faults.copyCode = undefined;
});

describe('download finalizer', () => {
  it('with force, the byte count never reads the destination back', async () => {
    const d = realFs.mkdtempSync(join(dir, 'force-'));
    const out = join(d, 'statement.pdf');
    realFs.writeFileSync(out, 'old statement');
    faults.statFor = out;
    const result = await streamDownload(out, body(NEW_BYTES), true);
    expect(result).toEqual({ bytes: Buffer.byteLength(NEW_BYTES) });
    faults.statFor = undefined;
    expect(realFs.readFileSync(out, 'utf8')).toBe(NEW_BYTES);
    expect(realFs.readdirSync(d)).toEqual(['statement.pdf']);
  });

  it('the copy fallback never removes a file that was already there', async () => {
    const d = realFs.mkdtempSync(join(dir, 'copy-'));
    const out = join(d, 'statement.pdf');
    realFs.writeFileSync(out, 'old statement');
    faults.linkCode = 'EXDEV';
    faults.copyCode = 'EIO';
    const result = await streamDownload(out, body(NEW_BYTES), false);
    expect('error' in result && result.error.code).toBe('FILE_EXISTS');
    expect(realFs.readFileSync(out, 'utf8')).toBe('old statement');
    expect(realFs.readdirSync(d)).toEqual(['statement.pdf']);
  });

  it('the copy fallback publishes the file when the destination is free', async () => {
    const d = realFs.mkdtempSync(join(dir, 'copy-ok-'));
    const out = join(d, 'statement.pdf');
    faults.linkCode = 'EXDEV';
    const result = await streamDownload(out, body(NEW_BYTES), false);
    expect(result).toEqual({ bytes: Buffer.byteLength(NEW_BYTES) });
    expect(realFs.readFileSync(out, 'utf8')).toBe(NEW_BYTES);
    expect(realFs.readdirSync(d)).toEqual(['statement.pdf']);
  });

  it('a failed copy removes the file it created and the temp', async () => {
    const d = realFs.mkdtempSync(join(dir, 'copy-fail-'));
    const out = join(d, 'statement.pdf');
    faults.linkCode = 'EXDEV';
    faults.copyCode = 'EIO';
    const result = await streamDownload(out, body(NEW_BYTES), false);
    expect('error' in result && result.error.code).toBe('WRITE_FAILED');
    expect(realFs.readdirSync(d)).toEqual([]);
  });
});
