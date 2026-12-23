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
  lstatFor: undefined as string | undefined,
  beforeLink: undefined as (() => void) | undefined,
  afterLink: undefined as (() => void) | undefined,
  beforeCreate: undefined as { path: string; run: () => void } | undefined,
  afterCreate: undefined as { path: string; run: () => void } | undefined,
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
  const lstatSync = ((p: realFs.PathLike, ...rest: unknown[]) => {
    if (faults.lstatFor !== undefined && String(p) === faults.lstatFor) throw errno('EACCES');
    return (actual.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.lstatSync;
  const linkSync = ((a: realFs.PathLike, b: realFs.PathLike) => {
    faults.beforeLink?.();
    if (faults.linkCode !== undefined) throw errno(faults.linkCode);
    actual.linkSync(a, b);
    faults.afterLink?.();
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
    if (flags === 'wx' && String(p) === faults.beforeCreate?.path) faults.beforeCreate.run();
    const fd = (actual.openSync as (...a: unknown[]) => number)(p, flags, mode);
    if (flags === 'wx' && String(p) === faults.afterCreate?.path) faults.afterCreate.run();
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
    lstatSync,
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
  faults.lstatFor = undefined;
  faults.beforeLink = undefined;
  faults.afterLink = undefined;
  faults.beforeCreate = undefined;
  faults.afterCreate = undefined;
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

describe('a save directory swapped during the download', () => {
  const OTHER = '%PDF-1.7\nanother download\n%%EOF\n';
  const CHECKS = {
    requireBytes: true,
    signature: Buffer.from('%PDF-'),
    trailer: Buffer.from('%%EOF'),
    sourceError: { code: 'DOWNLOAD_FAILED', message: 'The transfer stopped.', status: 0 },
  };

  /**
   * A save directory that `swap` replaces with a symlink to another directory,
   * which holds a file of the same name as the download's temp.
   */
  function swappable() {
    const root = realFs.mkdtempSync(join(dir, 'swap-'));
    const inside = join(root, 'inside');
    const moved = join(root, 'moved');
    const outside = join(root, 'outside');
    realFs.mkdirSync(inside);
    realFs.mkdirSync(outside);
    const partial = `statement.pdf.partial-${process.pid}`;
    realFs.writeFileSync(join(outside, partial), OTHER);
    const swap = () => {
      realFs.renameSync(inside, moved);
      realFs.symlinkSync(outside, inside);
    };
    const expectOtherKept = () => {
      expect(realFs.readdirSync(outside)).toEqual([partial]);
      expect(realFs.readFileSync(join(outside, partial), 'utf8')).toBe(OTHER);
    };
    return { inside, moved, partial, swap, expectOtherKept, out: join(inside, 'statement.pdf') };
  }

  /** A body that runs `act` once `first` is in the temp file, then ends with `last` or fails. */
  function actingBody(tmp: string, act: () => void, first: string, last: string | Error) {
    let pulls = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new TextEncoder().encode(first));
          return;
        }
        await vi.waitFor(() => expect(realFs.statSync(tmp).size).toBeGreaterThan(0));
        act();
        if (last instanceof Error) {
          controller.error(last);
          return;
        }
        controller.enqueue(new TextEncoder().encode(last));
        controller.close();
      },
    });
  }

  const changed = {
    error: { code: 'INVALID_PATH', message: expect.stringContaining('partial file may remain') },
  };

  it.each<[string, string, string | Error, boolean]>([
    ['the transfer completes', '%PDF-1.7\n', 'new statement\n%%EOF\n', false],
    ['a forced transfer completes', '%PDF-1.7\n', 'new statement\n%%EOF\n', true],
    ['the file fails its check', '<html>', '</html>', false],
    ['the stream fails', '%PDF-1.7\n', new Error('reset for ?signature=signed-value'), false],
  ])(
    'when %s, the other partial file is kept and nothing is published',
    async (_what, first, last, force) => {
      const t = swappable();
      if (force) realFs.writeFileSync(t.out, 'old statement');
      const source = actingBody(join(t.inside, t.partial), t.swap, first, last);
      const result = await streamDownload(t.out, source, force, undefined, CHECKS);
      expect(result).toMatchObject(changed);
      expect(JSON.stringify(result)).not.toContain('signed-value');
      t.expectOtherKept();
      expect(realFs.readdirSync(t.moved).sort()).toEqual(
        force ? ['statement.pdf', t.partial] : [t.partial],
      );
      if (force) {
        expect(realFs.readFileSync(join(t.moved, 'statement.pdf'), 'utf8')).toBe('old statement');
      }
    },
  );

  it('a replacement that cannot be followed is reported as a changed directory', async () => {
    const t = swappable();
    const act = () => {
      realFs.renameSync(t.inside, t.moved);
      realFs.symlinkSync(t.inside, t.inside);
    };
    const source = actingBody(join(t.inside, t.partial), act, '%PDF-1.7\n', new Error('reset'));
    const result = await streamDownload(t.out, source, false, undefined, CHECKS);
    expect(result).toMatchObject(changed);
    expect(realFs.readdirSync(t.moved)).toEqual([t.partial]);
  });

  it('an empty forced download publishes nothing', async () => {
    const t = swappable();
    realFs.writeFileSync(t.out, 'old statement');
    faults.afterCreate = { path: join(t.inside, t.partial), run: t.swap };
    const result = await streamDownload(t.out, null, true);
    expect(result).toMatchObject(changed);
    t.expectOtherKept();
    expect(realFs.readFileSync(join(t.moved, 'statement.pdf'), 'utf8')).toBe('old statement');
  });

  it.each(['at the failed link', 'just before the destination is created'])(
    'the copy fallback publishes nothing when the swap comes %s',
    async (when) => {
      const t = swappable();
      faults.linkCode = 'EXDEV';
      if (when === 'at the failed link') faults.beforeLink = t.swap;
      else faults.beforeCreate = { path: t.out, run: t.swap };
      const result = await streamDownload(t.out, body(NEW_BYTES), false);
      expect(result).toMatchObject(changed);
      t.expectOtherKept();
      expect(realFs.readdirSync(t.moved)).toEqual([t.partial]);
    },
  );

  it('a swap right after the link keeps the other partial file and is reported', async () => {
    const t = swappable();
    faults.afterLink = t.swap;
    const result = await streamDownload(t.out, body(NEW_BYTES), false);
    expect(result).toMatchObject({
      error: {
        code: 'INVALID_PATH',
        message: expect.stringContaining('may be in the original directory'),
      },
    });
    t.expectOtherKept();
    expect(realFs.readFileSync(join(t.moved, 'statement.pdf'), 'utf8')).toBe(NEW_BYTES);
  });

  it('a temp removed by someone else after the link is still a saved file', async () => {
    const t = swappable();
    faults.afterLink = () => realFs.unlinkSync(join(t.inside, t.partial));
    const result = await streamDownload(t.out, body(NEW_BYTES), false);
    expect(result).toEqual({ bytes: Buffer.byteLength(NEW_BYTES) });
    expect(realFs.readFileSync(t.out, 'utf8')).toBe(NEW_BYTES);
  });

  it.each(['only the temp is removed', 'the temp cannot be looked up'])(
    'a stream failure keeps its own error when %s',
    async (what) => {
      const t = swappable();
      const tmp = join(t.inside, t.partial);
      const act = () => {
        if (what === 'only the temp is removed') realFs.unlinkSync(tmp);
        else faults.lstatFor = tmp;
      };
      const source = actingBody(tmp, act, '%PDF-1.7\n', new Error('reset'));
      const result = await streamDownload(t.out, source, false, undefined, CHECKS);
      expect(result).toEqual({ error: CHECKS.sourceError });
    },
  );
});
