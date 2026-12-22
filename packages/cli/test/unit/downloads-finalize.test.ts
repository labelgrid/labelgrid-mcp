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
  swapAt: undefined as string | undefined,
  swapTo: undefined as string | undefined,
  closeAt: undefined as string | undefined,
  closeFd: undefined as number | undefined,
  closeFired: 0,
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
  const writeSync = ((...args: unknown[]) => {
    if (faults.copyCode !== undefined) throw errno(faults.copyCode);
    return (actual.writeSync as (...a: unknown[]) => number)(...args);
  }) as typeof actual.writeSync;
  // Fails after the file is written, as a close that fails would.
  const writeFileSync = ((p: realFs.PathOrFileDescriptor, ...rest: unknown[]) => {
    (actual.writeFileSync as (...a: unknown[]) => void)(p, ...rest);
    if (faults.closeAt !== undefined && String(p) === faults.closeAt) throw errno('EIO');
  }) as typeof actual.writeFileSync;
  // Swaps the freshly created destination for a symlink, as a racing process could.
  const openSync = ((p: realFs.PathLike, flags?: unknown, mode?: unknown) => {
    const fd = (actual.openSync as (...a: unknown[]) => number)(p, flags, mode);
    if (faults.closeAt !== undefined && String(p) === faults.closeAt) faults.closeFd = fd;
    if (faults.swapTo !== undefined && flags === 'wx' && String(p) === faults.swapAt) {
      actual.unlinkSync(p);
      actual.symlinkSync(faults.swapTo, p);
    }
    return fd;
  }) as typeof actual.openSync;
  const closeSync = ((fd: number) => {
    actual.closeSync(fd);
    if (faults.closeFd !== undefined && fd === faults.closeFd) {
      faults.closeFd = undefined;
      faults.closeFired++;
      throw errno('EIO');
    }
  }) as typeof actual.closeSync;
  const wrapped = {
    ...actual,
    statSync,
    linkSync,
    copyFileSync,
    writeSync,
    writeFileSync,
    openSync,
    closeSync,
  };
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
  faults.swapAt = undefined;
  faults.swapTo = undefined;
  faults.closeAt = undefined;
  faults.closeFd = undefined;
  faults.closeFired = 0;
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

  it('the copy fallback never writes through a symlink swapped in after the create', async () => {
    const d = realFs.mkdtempSync(join(dir, 'copy-swap-'));
    const outside = realFs.mkdtempSync(join(dir, 'outside-'));
    const victim = join(outside, 'keep.txt');
    realFs.writeFileSync(victim, 'keep me');
    const out = join(d, 'statement.pdf');
    faults.linkCode = 'EXDEV';
    faults.swapAt = out;
    faults.swapTo = victim;
    const result = await streamDownload(out, body(NEW_BYTES), false);
    expect('error' in result && result.error.code).toBe('WRITE_FAILED');
    expect(realFs.readFileSync(victim, 'utf8')).toBe('keep me');
    expect(realFs.readdirSync(d)).toEqual(['statement.pdf']);
    expect(realFs.lstatSync(out).isSymbolicLink()).toBe(true);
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

  it('an empty forced download leaves a temp file it did not create', async () => {
    const d = realFs.mkdtempSync(join(dir, 'empty-force-'));
    const out = join(d, 'statement.pdf');
    const tmp = `${out}.partial-${process.pid}`;
    realFs.writeFileSync(out, 'old statement');
    realFs.writeFileSync(tmp, 'mine');
    const result = await streamDownload(out, null, true);
    expect('error' in result && result.error.code).toBe('WRITE_FAILED');
    expect(realFs.readFileSync(tmp, 'utf8')).toBe('mine');
    expect(realFs.readFileSync(out, 'utf8')).toBe('old statement');
  });

  it('an empty forced download removes the temp file it created when closing it fails', async () => {
    const d = realFs.mkdtempSync(join(dir, 'empty-force-close-'));
    const out = join(d, 'statement.pdf');
    const tmp = `${out}.partial-${process.pid}`;
    realFs.writeFileSync(out, 'old statement');
    faults.closeAt = tmp;
    const result = await streamDownload(out, null, true);
    expect(faults.closeFired).toBe(1);
    expect('error' in result && result.error.code).toBe('WRITE_FAILED');
    expect(realFs.existsSync(tmp)).toBe(false);
    expect(realFs.readFileSync(out, 'utf8')).toBe('old statement');
  });

  it('an empty forced download replaces the file with an empty one and leaves no temp', async () => {
    const d = realFs.mkdtempSync(join(dir, 'empty-force-'));
    const out = join(d, 'statement.pdf');
    realFs.writeFileSync(out, 'old statement');
    const witness = join(realFs.mkdtempSync(join(dir, 'empty-force-witness-')), 'old.pdf');
    realFs.linkSync(out, witness);
    const result = await streamDownload(out, null, true);
    expect(result).toEqual({ bytes: 0 });
    expect(realFs.readFileSync(out, 'utf8')).toBe('');
    expect(realFs.readFileSync(witness, 'utf8')).toBe('old statement');
    expect(realFs.readdirSync(d)).toEqual(['statement.pdf']);
  });
});
