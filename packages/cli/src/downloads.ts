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

/** A file's device and inode, as bigint so a large inode is never rounded. */
type FileId = { dev: bigint; ino: bigint };

function sameId(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Whether `path` still names the file `id` (same device and inode, not a symlink). */
function namesFile(path: string, id: FileId): boolean {
  try {
    const named = lstatSync(path, { bigint: true });
    return named.isFile() && sameId(named, id);
  } catch {
    return false;
  }
}

/** Whether `path` still names the file open on `fd`. */
function sameFile(fd: number, path: string): boolean {
  try {
    return namesFile(path, fstatSync(fd, { bigint: true }));
  } catch {
    return false;
  }
}

/** The temp file this process created: its path, its identity and its directory's. */
type Temp = FileId & { path: string; dir: FileId | undefined };

/** The identity of the directory holding `path`; undefined when it cannot be read. */
function directoryId(path: string): FileId | undefined {
  try {
    const { dev, ino } = statSync(dirname(path), { bigint: true });
    return { dev, ino };
  } catch {
    return undefined;
  }
}

/** Reads the identity of the temp just created on `fd`; throws when it cannot. */
function identifyTemp(fd: number, path: string, dir: FileId | undefined): Temp {
  try {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return { path, dev, ino, dir };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unknown error';
    throw new Error(`${reason}; a partial file may remain`);
  }
}

/**
 * What the temp's path names now: `ours`, the file this process created;
 * `changed`, another file, or nothing because the directory itself changed; or
 * the error when neither is shown (the temp alone is gone, or cannot be read).
 */
function tempState(temp: Temp): 'ours' | 'changed' | { unsure: unknown } {
  try {
    const named = lstatSync(temp.path, { bigint: true });
    return named.isFile() && sameId(named, temp) ? 'ours' : 'changed';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || temp.dir === undefined) return { unsure: err };
    const dir = directoryId(temp.path);
    return dir !== undefined && sameId(dir, temp.dir) ? { unsure: err } : 'changed';
  }
}

/** Why the temp must not be read or published under its path; null when it may. */
function tempProblem(temp: Temp, path: string): ApiError | null {
  const state = tempState(temp);
  if (state === 'ours') return null;
  return state === 'changed' ? saveDirChanged(path) : writeFailedError(path, state.unsure);
}

/**
 * Removes the temp only while its path still names it, and returns `error`; or,
 * when the path names something else, removes nothing and says so instead.
 * Node cannot unlink by descriptor, so a swap between this check and the
 * unlink is not detected.
 */
function discardTemp(temp: Temp, path: string, error: ApiError): ApiError {
  const state = tempState(temp);
  if (state === 'changed') return saveDirChanged(path);
  if (state === 'ours') unlinkSafe(temp.path);
  return error;
}

/**
 * Drops the temp after `published` was put at `path`. An error only when the
 * temp's path no longer names it and `path` no longer names the published file.
 */
function dropPublishedTemp(temp: Temp, path: string, published: FileId): ApiError | null {
  if (tempState(temp) === 'ours') {
    unlinkSafe(temp.path);
    return null;
  }
  if (namesFile(path, published)) return null;
  return {
    code: 'INVALID_PATH',
    message: `The save directory changed while the download was being saved; the file may be in the original directory instead of at ${path}.`,
    status: 0,
  };
}

function saveDirChanged(path: string): ApiError {
  return {
    code: 'INVALID_PATH',
    message: `The save directory changed during the download; nothing was saved to ${path}, and a partial file may remain in the original directory.`,
    status: 0,
  };
}

/** Closes a descriptor whose close error does not matter. */
function closeSafe(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // only read from, or its file is being dropped
  }
}

/**
 * Copies the temp, read through `src`, into the destination open on `out`, then
 * closes `out`. Returns the destination's identity, or the failure. On a
 * failure the destination is removed only while `path` still names the file
 * this process created.
 */
function copyIntoOwned(
  temp: Temp,
  src: number,
  out: number,
  path: string,
): FileId | { failure: unknown } {
  try {
    // A directory swapped just before the destination was created gets no bytes.
    if (tempState(temp) !== 'ours') throw new Error('the temporary file changed before the copy');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let position = 0; ; ) {
      const read = readSync(src, chunk, 0, chunk.length, position);
      if (read === 0) break;
      position += read;
      let written = 0;
      while (written < read) written += writeSync(out, chunk, written, read - written);
    }
    const { dev, ino } = fstatSync(out, { bigint: true });
    if (!namesFile(path, { dev, ino })) {
      return { failure: new Error('the destination changed during the copy') };
    }
    return { dev, ino };
  } catch (failure) {
    if (sameFile(out, path)) unlinkSafe(path);
    return { failure };
  } finally {
    closeSync(out);
  }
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
 * 1024 bytes of the file open on `fd` (false when it cannot be read).
 */
function endsWithin(fd: number, trailer: Buffer, skip: number): boolean {
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(skip, size - TRAILER_WINDOW);
    if (size - start < trailer.length) return false;
    const tail = Buffer.alloc(size - start);
    const read = readSync(fd, tail, 0, tail.length, start);
    return tail.subarray(0, read).includes(trailer);
  } catch {
    return false;
  }
}

/** Whether the first bytes of the file open on `fd` equal `signature` (false when unreadable). */
function startsWith(fd: number, signature: Buffer): boolean {
  try {
    const head = Buffer.alloc(signature.length);
    const read = readSync(fd, head, 0, signature.length, 0);
    return read === signature.length && head.equals(signature);
  } catch {
    return false;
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
 * On ANY failure the temp sibling is removed, but only while its path still
 * names the file created here; when it names something else (the directory was
 * swapped) nothing is removed or published and INVALID_PATH says a partial file
 * may remain. Never buffers the whole file in memory. `onProgress` (when given) is called with the running byte count.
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
    const dir = directoryId(path);
    let fd: number;
    try {
      fd = openSync(tmp, 'wx', 0o600);
    } catch (err) {
      // The temp was not created by this call (it may be another's): leave it.
      return { error: writeFailedError(path, err) };
    }
    let temp: Temp;
    try {
      temp = identifyTemp(fd, tmp, dir);
    } catch (err) {
      closeSafe(fd);
      return { error: writeFailedError(path, err) };
    }
    try {
      closeSync(fd);
      const problem = tempProblem(temp, path);
      if (problem !== null) return { error: problem };
      renameSync(tmp, path);
      return { bytes: 0 };
    } catch (err) {
      return { error: discardTemp(temp, path, writeFailedError(path, err)) };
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
  const { temp, fd } = tmpResult;
  try {
    const failed = tempProblem(temp, path) ?? checkTemp(fd, path, opts);
    if (failed !== null) return { error: discardTemp(temp, path, failed) };
    return finalizeDownload(temp, fd, path, force);
  } finally {
    closeSafe(fd);
  }
}

/** Checks the temp file open on `fd` against the stream options; null when it passes. */
function checkTemp(
  fd: number,
  path: string,
  opts: { requireBytes?: boolean; signature?: Buffer; trailer?: Buffer },
): ApiError | null {
  if (opts.requireBytes === true) {
    try {
      if (fstatSync(fd).size === 0) return emptyDownloadError();
    } catch (err) {
      return writeFailedError(path, err);
    }
  }
  if (opts.signature !== undefined && !startsWith(fd, opts.signature)) return signatureError();
  if (opts.trailer !== undefined && !endsWithin(fd, opts.trailer, opts.signature?.length ?? 0)) {
    return trailerError();
  }
  return null;
}

/**
 * Streams `source` into a temp sibling of `finalPath`, created exclusively
 * ('wx'). A collision with a stale temp (a dead process) is retried once with a
 * random suffix. On a mid-stream failure the partial temp is removed, and
 * `sourceFailed` says whether the source stream failed first (rather than the
 * write). Returns the temp and a read descriptor on it, which the caller closes.
 */
async function streamToTempSibling(
  finalPath: string,
  source: Readable,
  openSink?: (fd: number) => Writable,
): Promise<{ temp: Temp; fd: number } | { error: ApiError; sourceFailed: boolean }> {
  const candidates = [
    `${finalPath}.partial-${process.pid}`,
    `${finalPath}.partial-${process.pid}-${randomBytes(6).toString('hex')}`,
  ];
  // Secure the temp fd BEFORE attaching the pipeline: pipeline() destroys its
  // streams on failure, so an open-time EEXIST (stale temp) must be resolved
  // without touching the source, or the retry would pipe a destroyed body.
  const dir = directoryId(finalPath);
  let tmp: string | undefined;
  let out: number | undefined;
  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      out = openSync(candidate, 'wx', 0o600);
      tmp = candidate;
      break;
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { error: writeFailedError(finalPath, err), sourceFailed: false };
      }
    }
  }
  if (tmp === undefined || out === undefined) {
    return { error: writeFailedError(finalPath, lastErr), sourceFailed: false };
  }
  // A read descriptor held until the download ends: the checks and the copy read
  // the file itself, and its inode cannot be reused while it is open.
  let temp: Temp | undefined;
  let fd: number | undefined;
  try {
    temp = identifyTemp(out, tmp, dir);
    fd = openSync(tmp, 'r');
    if (!sameId(fstatSync(fd, { bigint: true }), temp)) {
      throw new Error('the temporary file changed after it was created');
    }
  } catch (err) {
    closeSafe(out);
    if (fd !== undefined) closeSafe(fd);
    const error = writeFailedError(finalPath, err);
    return {
      error: temp === undefined ? error : discardTemp(temp, finalPath, error),
      sourceFailed: false,
    };
  }
  // autoClose closes the write descriptor either way
  const ws = openSink !== undefined ? openSink(out) : createWriteStream(tmp, { fd: out });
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
    return { temp, fd };
  } catch (err) {
    // We created it, then the transfer failed: drop the partial. A changed
    // directory is reported instead of the failure, whichever side failed.
    const error = writeFailedError(finalPath, err);
    const reported = discardTemp(temp, finalPath, error);
    closeSafe(fd);
    return { error: reported, sourceFailed: reported === error && firstFailure === 'source' };
  }
}

/**
 * Moves a finished temp file, open for reading on `fd`, into `path`. With
 * `force` it is an atomic rename (replaces any existing file only after the
 * transfer succeeded). Without `force` it is an exclusive hard link (EEXIST →
 * FILE_EXISTS) with an exclusive-copy fallback where hardlinks are unavailable.
 * The temp is removed while its path still names it.
 */
function finalizeDownload(
  temp: Temp,
  fd: number,
  path: string,
  force: boolean,
): { bytes: number } | { error: ApiError } {
  try {
    // Counted from the temp before it moves: the destination is never read back.
    const bytes = fstatSync(fd).size;
    let published: FileId = temp;
    const problem = tempProblem(temp, path);
    if (problem !== null) return { error: problem };
    if (force) {
      renameSync(temp.path, path);
      return { bytes };
    }
    try {
      linkSync(temp.path, path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return { error: discardTemp(temp, path, fileExistsError(path)) };
      if (code === undefined || !HARDLINK_UNSUPPORTED.has(code)) throw err;
      // Non-atomic fallback for filesystems without hardlinks: a reader can
      // see the destination mid-copy (accepted for these rare filesystems),
      // but an interrupted copy must not LEAVE a partial destination. The
      // destination is created exclusively first and the bytes go through
      // that one descriptor, so a path swapped after the create is never
      // written through, and a failed copy removes only the file this
      // process made, never one that was already there.
      const moved = tempProblem(temp, path);
      if (moved !== null) return { error: moved };
      let out: number;
      try {
        out = openSync(path, 'wx', 0o600);
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException).code !== 'EEXIST') throw openErr;
        return { error: discardTemp(temp, path, fileExistsError(path)) };
      }
      const copied = copyIntoOwned(temp, fd, out, path);
      if ('failure' in copied) throw copied.failure;
      published = copied;
    }
    const lost = dropPublishedTemp(temp, path, published);
    return lost !== null ? { error: lost } : { bytes };
  } catch (err) {
    return { error: discardTemp(temp, path, writeFailedError(path, err)) };
  }
}
