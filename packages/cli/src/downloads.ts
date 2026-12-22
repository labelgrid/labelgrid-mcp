/**
 * Download write discipline — the same rules as the server-side statement
 * download: `--out` must be an absolute path whose parent directory resolves
 * (via realpath, so a dangling symlink parent is rejected) to a real
 * directory, and the write is wx-exclusive so an existing file is NEVER
 * overwritten — unless the user passes `--force`.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  createWriteStream,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ApiError } from '@labelgrid/core';

/**
 * Validates an --out path. On success RETURNS the canonical write path —
 * `join(realpath(parent), basename)` — so the caller writes to the resolved
 * location, not the caller-supplied path whose parent symlink could be swapped
 * between this check and the write (a TOCTOU escape).
 */
export function validateOutPath(p: string): { canonicalPath: string } | ApiError {
  if (!isAbsolute(p)) {
    return {
      code: 'INVALID_PATH',
      message: `--out must be an absolute path (received: ${p}).`,
      status: 0,
    };
  }
  const dir = dirname(p);
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return {
      code: 'INVALID_PATH',
      message: `The parent directory of --out does not exist: ${dir}.`,
      status: 0,
    };
  }
  let isDir = false;
  try {
    isDir = statSync(realDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      code: 'INVALID_PATH',
      message: `The parent directory of --out is not a directory: ${dir}.`,
      status: 0,
    };
  }
  return { canonicalPath: join(realDir, basename(p)) };
}

/**
 * Writes the file. Without `force` the write is exclusive ('wx') and an
 * existing path returns FILE_EXISTS; with `force` an existing file is
 * overwritten. Returns a structured error, or null on success.
 */
export function writeDownload(
  path: string,
  data: string | Buffer,
  force: boolean,
): ApiError | null {
  try {
    writeFileSync(path, data, { flag: force ? 'w' : 'wx' });
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return {
        code: 'FILE_EXISTS',
        message: `A file already exists at ${path}. Pass --force to overwrite, or choose a new path.`,
        status: 0,
      };
    }
    return {
      code: 'WRITE_FAILED',
      message: `Could not write to ${path}: ${err instanceof Error ? err.message : 'unknown error'}.`,
      status: 0,
    };
  }
}

/** Filesystem errors that mean "hardlinks are not supported here". */
const HARDLINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

/** Whether `path` still names the file open on `fd` (same device and inode, not a symlink). */
function sameFile(fd: number, path: string): boolean {
  try {
    const open = fstatSync(fd);
    const named = lstatSync(path);
    return named.isFile() && open.dev === named.dev && open.ino === named.ino;
  } catch {
    return false;
  }
}

/**
 * Copies `tmp` into the destination open on `out`, then closes it. Returns
 * the failure, or undefined. On a failure the destination is removed only
 * while `path` still names the file this process created.
 */
function copyIntoOwned(tmp: string, out: number, path: string): unknown {
  let failure: unknown;
  let src: number | undefined;
  try {
    src = openSync(tmp, 'r');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(src, chunk, 0, chunk.length, null);
      if (read === 0) break;
      let written = 0;
      while (written < read) written += writeSync(out, chunk, written, read - written);
    }
    if (!sameFile(out, path)) failure = new Error('the destination changed during the copy');
  } catch (err) {
    failure = err;
    if (sameFile(out, path)) unlinkSafe(path);
  } finally {
    if (src !== undefined) closeSync(src);
    closeSync(out);
  }
  return failure;
}

/** Best-effort removal of a temp file — a missing file is not an error. */
function unlinkSafe(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    // already gone / never created — nothing to clean up
  }
}

/** The error for a download that delivered no bytes. */
function emptyDownloadError(): ApiError {
  return {
    code: 'EMPTY_DOWNLOAD',
    message: 'The download returned no bytes, so nothing was written.',
    status: 0,
  };
}

/** The error for a download whose first bytes are not the expected file signature. */
function signatureError(): ApiError {
  return {
    code: 'DOWNLOAD_FAILED',
    message: 'The download is not the expected file type, so nothing was written.',
    status: 0,
  };
}

/** The error for a download whose last bytes do not carry the expected trailer. */
function trailerError(): ApiError {
  return {
    code: 'DOWNLOAD_FAILED',
    message: 'The download is not a complete file, so nothing was written.',
    status: 0,
  };
}

/** How far from the end of a file its trailer may sit. */
const TRAILER_WINDOW = 1024;

/**
 * Whether `trailer` appears, after the first `skip` bytes, within the last
 * 1024 bytes of a file (false when it cannot be read).
 */
function endsWithin(path: string, trailer: Buffer, skip: number): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = statSync(path).size;
    const start = Math.max(skip, size - TRAILER_WINDOW);
    if (size - start < trailer.length) return false;
    const tail = Buffer.alloc(size - start);
    const read = readSync(fd, tail, 0, tail.length, start);
    return tail.subarray(0, read).includes(trailer);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether a file's first bytes equal `signature` (false when it cannot be read). */
function startsWith(path: string, signature: Buffer): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(signature.length);
    const read = readSync(fd, head, 0, signature.length, 0);
    return read === signature.length && head.equals(signature);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function fileExistsError(path: string): ApiError {
  return {
    code: 'FILE_EXISTS',
    message: `A file already exists at ${path}. Pass --force to overwrite, or choose a new path.`,
    status: 0,
  };
}

function writeFailedError(path: string, err: unknown): ApiError {
  return {
    code: 'WRITE_FAILED',
    message: `Could not write to ${path}: ${err instanceof Error ? err.message : 'unknown error'}.`,
    status: 0,
  };
}

/**
 * Streams a web response body to disk WITHOUT ever truncating an existing file
 * before the transfer succeeds and WITHOUT leaving a partial file behind. The
 * body is streamed to a temp sibling in the SAME directory
 * (`<path>.partial-<pid>`, created 'wx'), then moved into place atomically:
 *   - without `force`: a hard link (atomic AND exclusive — EEXIST → FILE_EXISTS),
 *     with an exclusive-copy fallback where hardlinks are unavailable;
 *   - with `force`: a rename (atomic replace — the existing file survives
 *     untouched until the transfer succeeds).
 * On ANY failure the temp sibling is removed. Never buffers the whole file in
 * memory. `onProgress` (when given) is called with the running byte count.
 * With `requireBytes`, a null body or a zero-byte transfer is EMPTY_DOWNLOAD:
 * the temp sibling is removed and the destination is never touched.
 * With `signature`, the finished temp file must start with those bytes, else
 * it is removed and DOWNLOAD_FAILED is returned, again leaving the destination
 * untouched. With `trailer`, those bytes must appear after the signature
 * within the last 1024 bytes of the temp file, else likewise DOWNLOAD_FAILED.
 * With `sourceError`, a failure of the body stream itself (a dropped
 * connection, a timeout) returns that error instead of WRITE_FAILED, so the
 * stream's own message is never shown; a failure of the write stays
 * WRITE_FAILED. `openSink` replaces the file write stream on the temp's fd (a
 * test seam for a failing disk); the sink must close the fd it is given.
 */
export async function streamDownload(
  path: string,
  body: ReadableStream<Uint8Array> | null,
  force: boolean,
  onProgress?: (bytesSoFar: number) => void,
  opts: {
    requireBytes?: boolean;
    signature?: Buffer;
    trailer?: Buffer;
    sourceError?: ApiError;
    openSink?: (fd: number) => Writable;
  } = {},
): Promise<{ bytes: number } | { error: ApiError }> {
  if (body === null) {
    if (opts.requireBytes === true) return { error: emptyDownloadError() };
    // No body to stream (e.g. an empty response). Without force, exclusive
    // create as usual; with force, go through a temp + atomic rename so the
    // existing file is never truncated ahead of a successful replacement.
    if (!force) {
      const err = writeDownload(path, Buffer.alloc(0), false);
      return err ? { error: err } : { bytes: 0 };
    }
    const tmp = `${path}.partial-${process.pid}`;
    let fd: number;
    try {
      fd = openSync(tmp, 'wx', 0o600);
    } catch (err) {
      // The temp was not created by this call (it may be another's): leave it.
      return { error: writeFailedError(path, err) };
    }
    try {
      closeSync(fd);
      renameSync(tmp, path);
      return { bytes: 0 };
    } catch (err) {
      unlinkSafe(tmp);
      return { error: writeFailedError(path, err) };
    }
  }
  let source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  let counted = 0;
  if (onProgress !== undefined) {
    source = source.on('data', (chunk: Buffer) => {
      counted += chunk.length;
      onProgress(counted);
    });
  }
  const tmpResult = await streamToTempSibling(path, source, opts.openSink);
  if ('error' in tmpResult) {
    if (tmpResult.sourceFailed && opts.sourceError !== undefined) {
      return { error: opts.sourceError };
    }
    return { error: tmpResult.error };
  }
  if (opts.requireBytes === true) {
    let size: number;
    try {
      size = statSync(tmpResult.tmp).size;
    } catch (err) {
      unlinkSafe(tmpResult.tmp);
      return { error: writeFailedError(path, err) };
    }
    if (size === 0) {
      unlinkSafe(tmpResult.tmp);
      return { error: emptyDownloadError() };
    }
  }
  if (opts.signature !== undefined && !startsWith(tmpResult.tmp, opts.signature)) {
    unlinkSafe(tmpResult.tmp);
    return { error: signatureError() };
  }
  if (
    opts.trailer !== undefined &&
    !endsWithin(tmpResult.tmp, opts.trailer, opts.signature?.length ?? 0)
  ) {
    unlinkSafe(tmpResult.tmp);
    return { error: trailerError() };
  }
  const moved = finalizeDownload(tmpResult.tmp, path, force);
  return 'error' in moved ? moved : { bytes: moved.bytes };
}

/**
 * Streams `source` into a temp sibling of `finalPath`, created exclusively
 * ('wx'). A collision with a stale temp (a dead process) is retried once with a
 * random suffix. On a mid-stream failure the partial temp is removed, and
 * `sourceFailed` says whether the source stream failed first (rather than the
 * write).
 */
async function streamToTempSibling(
  finalPath: string,
  source: Readable,
  openSink?: (fd: number) => Writable,
): Promise<{ tmp: string } | { error: ApiError; sourceFailed: boolean }> {
  const candidates = [
    `${finalPath}.partial-${process.pid}`,
    `${finalPath}.partial-${process.pid}-${randomBytes(6).toString('hex')}`,
  ];
  // Secure the temp fd BEFORE attaching the pipeline: pipeline() destroys its
  // streams on failure, so an open-time EEXIST (stale temp) must be resolved
  // without touching the source, or the retry would pipe a destroyed body.
  let tmp: string | undefined;
  let fd: number | undefined;
  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      fd = openSync(candidate, 'wx', 0o600);
      tmp = candidate;
      break;
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { error: writeFailedError(finalPath, err), sourceFailed: false };
      }
    }
  }
  if (tmp === undefined || fd === undefined) {
    return { error: writeFailedError(finalPath, lastErr), sourceFailed: false };
  }
  // autoClose closes the fd either way
  const ws = openSink !== undefined ? openSink(fd) : createWriteStream(tmp, { fd });
  // pipeline() destroys every stream with the first error, so both streams emit
  // 'error' whichever failed; the one that emits first is the origin.
  let firstFailure: 'source' | 'write' | undefined;
  source.once('error', () => {
    firstFailure ??= 'source';
  });
  ws.once('error', () => {
    firstFailure ??= 'write';
  });
  try {
    await pipeline(source, ws);
    return { tmp };
  } catch (err) {
    unlinkSafe(tmp); // we created it, then the transfer failed — drop the partial
    return { error: writeFailedError(finalPath, err), sourceFailed: firstFailure === 'source' };
  }
}

/**
 * Moves a finished temp file into `path`. With `force` it is an atomic rename
 * (replaces any existing file only after the transfer succeeded). Without
 * `force` it is an exclusive hard link (EEXIST → FILE_EXISTS) with an
 * exclusive-copy fallback where hardlinks are unavailable. The temp is always
 * removed.
 */
function finalizeDownload(
  tmp: string,
  path: string,
  force: boolean,
): { bytes: number } | { error: ApiError } {
  try {
    // Counted from the temp before it moves: the destination is never read back.
    const bytes = statSync(tmp).size;
    if (force) {
      renameSync(tmp, path);
      return { bytes };
    }
    try {
      linkSync(tmp, path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        unlinkSafe(tmp);
        return { error: fileExistsError(path) };
      }
      if (code !== undefined && HARDLINK_UNSUPPORTED.has(code)) {
        // Non-atomic fallback for filesystems without hardlinks: a reader can
        // see the destination mid-copy (accepted for these rare filesystems),
        // but an interrupted copy must not LEAVE a partial destination. The
        // destination is created exclusively first and the bytes go through
        // that one descriptor, so a path swapped after the create is never
        // written through, and a failed copy removes only the file this
        // process made, never one that was already there.
        let out: number;
        try {
          out = openSync(path, 'wx', 0o600);
        } catch (openErr) {
          unlinkSafe(tmp);
          if ((openErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return { error: fileExistsError(path) };
          }
          return { error: writeFailedError(path, openErr) };
        }
        const failure = copyIntoOwned(tmp, out, path);
        if (failure !== undefined) {
          unlinkSafe(tmp);
          return { error: writeFailedError(path, failure) };
        }
      } else {
        unlinkSafe(tmp);
        return { error: writeFailedError(path, err) };
      }
    }
    unlinkSafe(tmp);
    return { bytes };
  } catch (err) {
    unlinkSafe(tmp);
    return { error: writeFailedError(path, err) };
  }
}
