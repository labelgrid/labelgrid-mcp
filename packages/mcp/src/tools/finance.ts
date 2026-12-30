/**
 * Finance toolset: the consolidated financial query (statements, transactions,
 * royalty breakdowns) and statement downloads, including artist statement PDFs.
 * Both tools here are read-only; the toolset's artist expense tools write.
 *
 * `download_statement` saves a file to the caller-supplied `save_to_path`,
 * after validating it, and writes ONLY there. The PDFs come from an
 * authenticated raw GET (the shared client's JSON path would corrupt binary
 * bytes). The csv export is a JSON answer first: it is either still being built
 * or holds a signed link to a ZIP, which is fetched without auth headers.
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
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  type ApiError,
  type ApiResult,
  STATEMENT_PERIOD_PATTERN,
  accessHintError,
  artistRoyaltyPaths,
  isArtistAccountId,
  statementPeriodType,
} from '@labelgrid/core';
import { z } from 'zod';
import { applyProjection } from '../projection.js';
import type { ToolContext, ToolDef } from './types.js';

/** True when `child` is `root` itself or nested beneath it (after realpath). */
function isWithin(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Validates that save_to_path is absolute and its parent resolves (via
 * realpathSync, so a dangling/symlinked parent is rejected) to an existing real
 * directory, AND — when an `allowedRoot` is given — that the resolved parent is
 * inside that allow-list root, so a tool can only write under a sanctioned
 * directory even if an injected path points elsewhere. The parent is resolved
 * to its real target BEFORE the prefix check (the file itself does not exist
 * yet), so a symlinked parent cannot escape the root. On success it RETURNS the
 * canonical write path — `join(realpath(parent), basename)` — so the caller
 * writes to the resolved location, not the caller-supplied path whose parent
 * symlink could be swapped between this check and the write (a TOCTOU escape).
 * Writing itself is exclusive (see streamNewFile), so this never overwrites an
 * existing file.
 */
function validateSavePath(
  p: string,
  allowedRoot: string | undefined,
): { canonicalPath: string; dev: bigint; ino: bigint } | ApiError {
  if (!isAbsolute(p)) {
    return {
      code: 'INVALID_PATH',
      message: `save_to_path must be an absolute path (received: ${p}).`,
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
      message: `The parent directory of save_to_path does not exist: ${dir}.`,
      status: 0,
    };
  }
  let isDir = false;
  let dev = 0n;
  let ino = 0n;
  try {
    const stat = statSync(realDir, { bigint: true });
    isDir = stat.isDirectory();
    dev = stat.dev;
    ino = stat.ino;
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      code: 'INVALID_PATH',
      message: `The parent directory of save_to_path is not a directory: ${dir}.`,
      status: 0,
    };
  }
  if (allowedRoot !== undefined && !isWithin(allowedRoot, realDir)) {
    return {
      code: 'DOWNLOAD_DIR_NOT_ALLOWED',
      message: `save_to_path must be inside the allowed download directory (${allowedRoot}). Set LABELGRID_DOWNLOAD_DIR to change it.`,
      status: 0,
    };
  }
  return { canonicalPath: join(realDir, basename(p)), dev, ino };
}

/** Filesystem errors that mean "hardlinks are not supported here". */
const HARDLINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

/** Best-effort removal of a temp file — a missing file is not an error. */
function unlinkSafe(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    // already gone / never created — nothing to clean up
  }
}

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
 * `changed`, another file, or no readable file and not the same directory; or
 * the error when neither is shown (the temp alone is gone, or cannot be read).
 */
function tempState(temp: Temp): 'ours' | 'changed' | { unsure: unknown } {
  try {
    const named = lstatSync(temp.path, { bigint: true });
    return named.isFile() && sameId(named, temp) ? 'ours' : 'changed';
  } catch (err) {
    if (temp.dir === undefined) return { unsure: err };
    const dir = directoryId(temp.path);
    return dir !== undefined && sameId(dir, temp.dir) ? { unsure: err } : 'changed';
  }
}

/** Why the temp must not be read or published under its path; null when it may. */
function tempProblem(temp: Temp, path: string): ApiError | null {
  const state = tempState(temp);
  if (state === 'ours') return null;
  return state === 'changed' ? saveDirChanged(path) : writeFailed(path, state.unsure);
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

/**
 * Streams a web response body to a NEW file, never overwriting an existing one
 * and never leaving a partial file at the destination. The body is streamed to
 * a temp sibling in the SAME directory (`<path>.partial-<pid>`, created 'wx'),
 * then atomically hard-linked into place — the link is both atomic AND exclusive
 * (EEXIST → FILE_EXISTS), so a transfer that fails mid-stream leaves NO file at
 * `path` and NO temp sibling behind. On a filesystem without hardlinks
 * (EPERM/ENOTSUP/EXDEV/…) it falls back to a copy into a destination it creates exclusively.
 * A null body or zero bytes is EMPTY_DOWNLOAD. Never buffers the whole body in memory.
 * The temp is removed or published only while its path still names the file
 * created here; otherwise INVALID_PATH, and the partial file may remain.
 */
async function streamNewFile(
  path: string,
  body: ReadableStream<Uint8Array> | null,
  opts: StreamOptions,
): Promise<{ bytes: number } | ApiError> {
  if (body === null) return emptyDownload(path);
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  const tmpResult = await streamToTempSibling(path, source);
  if ('error' in tmpResult) {
    return tmpResult.sourceFailed ? (opts.sourceError ?? tmpResult.error) : tmpResult.error;
  }
  const { temp, fd } = tmpResult;
  try {
    const checked =
      tempProblem(temp, path) ?? checkTemp(fd, path, opts) ?? opts.recheck?.() ?? null;
    if (checked !== null) return discardTemp(temp, path, checked);
    return finalizeNewFile(temp, fd, path);
  } finally {
    closeSafe(fd);
  }
}

/** What a finished transfer must show before it is moved into place. */
type StreamOptions = {
  /** The file's first bytes must equal these, else DOWNLOAD_FAILED. */
  signature?: Buffer;
  /** These bytes must appear within the file's last 1024 bytes, else DOWNLOAD_FAILED. */
  trailer?: Buffer;
  /** Run after the checks and before publishing; an error removes the temp and is returned. */
  recheck?: () => ApiError | null;
  /** Returned instead of WRITE_FAILED when the body stream itself fails. */
  sourceError?: ApiError;
};

/** How far from the end of the file the trailer is looked for. */
const TRAILER_WINDOW = 1024;

function emptyDownload(path: string): ApiError {
  return {
    code: 'EMPTY_DOWNLOAD',
    message: `The download returned no bytes; nothing was written to ${path}.`,
    status: 0,
  };
}

/** Checks the temp file open on `fd` against the stream options; null when it passes. */
function checkTemp(fd: number, path: string, opts: StreamOptions): ApiError | null {
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return emptyDownload(path);
    if (opts.signature !== undefined) {
      const head = Buffer.alloc(opts.signature.length);
      const read = readSync(fd, head, 0, head.length, 0);
      if (read !== head.length || !head.equals(opts.signature)) {
        return {
          code: 'DOWNLOAD_FAILED',
          message: `The download is not the expected file type; nothing was written to ${path}.`,
          status: 0,
        };
      }
    }
    if (opts.trailer !== undefined) {
      const length = Math.min(size, TRAILER_WINDOW);
      const tail = Buffer.alloc(length);
      const read = readSync(fd, tail, 0, length, size - length);
      if (read !== length || !tail.includes(opts.trailer)) {
        return {
          code: 'DOWNLOAD_FAILED',
          message: `The download is not a complete file; nothing was written to ${path}.`,
          status: 0,
        };
      }
    }
    return null;
  } catch (err) {
    return writeFailed(path, err);
  }
}

/**
 * Streams `source` into a temp sibling of `finalPath`, created exclusively
 * ('wx'). A collision with a stale temp (a dead process) is retried once with a
 * random suffix. On a mid-stream failure the partial temp is removed, and
 * `sourceFailed` says whether the source stream failed first (rather than the
 * write). Returns the temp and a read descriptor on it, which the caller
 * closes, or a structured error.
 */
async function streamToTempSibling(
  finalPath: string,
  source: Readable,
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
        return { error: writeFailed(finalPath, err), sourceFailed: false };
      }
    }
  }
  if (tmp === undefined || out === undefined) {
    return { error: writeFailed(finalPath, lastErr), sourceFailed: false };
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
    const error = writeFailed(finalPath, err);
    return {
      error: temp === undefined ? error : discardTemp(temp, finalPath, error),
      sourceFailed: false,
    };
  }
  const ws = createWriteStream(tmp, { fd: out }); // autoClose closes it either way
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
    const error = writeFailed(finalPath, err);
    const reported = discardTemp(temp, finalPath, error);
    closeSafe(fd);
    return { error: reported, sourceFailed: reported === error && firstFailure === 'source' };
  }
}

/**
 * Moves a finished temp file, open for reading on `fd`, into `path` exclusively:
 * a hard link (atomic + exclusive) with an exclusive-copy fallback where
 * hardlinks are unavailable. The temp is removed while its path still names it.
 * Returns the byte count or a structured error.
 */
function finalizeNewFile(temp: Temp, fd: number, path: string): { bytes: number } | ApiError {
  let bytes: number;
  let published: FileId = temp;
  try {
    bytes = fstatSync(fd).size;
  } catch (err) {
    return discardTemp(temp, path, writeFailed(path, err));
  }
  const problem = tempProblem(temp, path);
  if (problem !== null) return problem;
  try {
    linkSync(temp.path, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return discardTemp(temp, path, fileExists(path));
    if (code === undefined || !HARDLINK_UNSUPPORTED.has(code)) {
      return discardTemp(temp, path, writeFailed(path, err));
    }
    // Non-atomic fallback for filesystems without hardlinks: a reader can see
    // the destination mid-copy (accepted for these rare filesystems). The
    // destination is first created exclusively and the bytes go through that
    // one descriptor, so a path swapped after the create is never written
    // through; only the file this process created is removed when the copy fails.
    const moved = tempProblem(temp, path);
    if (moved !== null) return moved;
    let out: number;
    try {
      out = openSync(path, 'wx', 0o600);
    } catch (createErr) {
      const exists = (createErr as NodeJS.ErrnoException).code === 'EEXIST';
      return discardTemp(temp, path, exists ? fileExists(path) : writeFailed(path, createErr));
    }
    const copied = copyIntoOwned(temp, fd, out, path);
    if ('failure' in copied) return discardTemp(temp, path, writeFailed(path, copied.failure));
    published = copied;
  }
  return dropPublishedTemp(temp, path, published) ?? { bytes };
}

function fileExists(path: string): ApiError {
  return {
    code: 'FILE_EXISTS',
    message: `A file already exists at ${path}. This tool never overwrites — choose a new path.`,
    status: 0,
  };
}

function writeFailed(path: string, err: unknown): ApiError {
  return {
    code: 'WRITE_FAILED',
    message: `Could not write to ${path}: ${err instanceof Error ? err.message : 'unknown error'}.`,
    status: 0,
  };
}

const ACCOUNT_ID_MESSAGE =
  "account_id is the artist account's account_number (a UUID), not a numeric id.";

const PDF_SIGNATURE = Buffer.from('%PDF-');
const PDF_TRAILER = Buffer.from('%%EOF');

const ZIP_SIGNATURE = Buffer.from('PK\x03\x04', 'latin1');
const ZIP_TRAILER = Buffer.from('PK\x05\x06', 'latin1');

function selectorError(message: string): ApiResult<unknown> {
  return { error: { code: 'INVALID_SELECTOR', message, status: 0 } };
}

/** A validated save path, and a check that its directory is still the same one. */
type SaveTarget = { path: string; recheck: () => ApiError | null };

/**
 * Validates save_to_path. `recheck` validates it again: a parent directory
 * swapped during the network wait must not receive the file.
 */
function saveTarget(savePath: string, downloadDir: string | undefined): SaveTarget | ApiError {
  const validated = validateSavePath(savePath, downloadDir);
  if ('code' in validated) return validated;
  const recheck = (): ApiError | null => {
    const again = validateSavePath(savePath, downloadDir);
    if (
      'code' in again ||
      again.canonicalPath !== validated.canonicalPath ||
      again.dev !== validated.dev ||
      again.ino !== validated.ino
    ) {
      return {
        code: 'INVALID_PATH',
        message: 'The directory of save_to_path changed during the download; nothing was written.',
        status: 0,
      };
    }
    return null;
  };
  return { path: validated.canonicalPath, recheck };
}

/**
 * Saves a PDF answer to `target`. A file is published only for status 200,
 * media type application/pdf, at least one byte, the PDF signature and its end
 * marker; anything else leaves no file behind.
 */
async function savePdf(target: SaveTarget, res: Response): Promise<ApiResult<unknown>> {
  const moved = target.recheck();
  if (moved !== null) {
    await res.body?.cancel().catch(() => {});
    return { error: moved };
  }
  const mediaType = (res.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (res.status !== 200 || mediaType !== 'application/pdf') {
    await res.body?.cancel().catch(() => {});
    return {
      error: {
        code: 'DOWNLOAD_FAILED',
        message: `The statement download answered ${res.status} with ${mediaType || 'no media type'}, not a PDF; nothing was written.`,
        status: res.status,
      },
    };
  }
  const written = await streamNewFile(target.path, res.body, {
    signature: PDF_SIGNATURE,
    trailer: PDF_TRAILER,
    recheck: target.recheck,
  });
  if ('code' in written) return { error: written };
  return { data: { saved_to: target.path, bytes: written.bytes } };
}

/** Writes an artist statement PDF to save_to_path. */
async function downloadArtistStatement(
  args: Record<string, unknown>,
  savePath: string | undefined,
  client: ToolContext['client'],
  downloadDir: string | undefined,
): Promise<ApiResult<unknown>> {
  const account = args.account_id;
  const period = args.period;
  if (account === undefined) {
    return selectorError(
      "format 'artist_statement_pdf' requires `account_id` — the account_number UUID.",
    );
  }
  if (period === undefined) {
    return selectorError("format 'artist_statement_pdf' requires `period` — YYYY-MM or Q1YYYY.");
  }
  if (savePath === undefined) {
    return selectorError(
      "format 'artist_statement_pdf' requires `save_to_path` — an absolute path to write the binary PDF to.",
    );
  }
  if (!isArtistAccountId(account)) return selectorError(ACCOUNT_ID_MESSAGE);
  if (statementPeriodType(period) === undefined) {
    return selectorError('period must be a month YYYY-MM or a quarter Q1YYYY to Q4YYYY.');
  }
  const target = saveTarget(savePath, downloadDir);
  if ('code' in target) return { error: target };
  const result = await client.getRaw(artistRoyaltyPaths.statementPdf(account, period as string));
  if (!result.ok) return { error: accessHintError(result.error) };
  return savePdf(target, result.res);
}

/**
 * The `uri` of a finished export when it is an https URL without a user name or
 * password, else undefined.
 */
function exportLink(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') return undefined;
  const uri = (data as { uri?: unknown }).uri;
  if (typeof uri !== 'string') return undefined;
  try {
    const { protocol, username, password } = new URL(uri);
    return protocol === 'https:' && username === '' && password === '' ? uri : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the answer to an export request says that the export before it failed. */
function previousExportFailed(data: unknown): boolean {
  if (data === null || typeof data !== 'object') return false;
  return (data as { context?: unknown }).context === 'previous_export_failed';
}

/**
 * The route and query of a csv export, or undefined unless the arguments are
 * exactly one complete selector: an invoice number, or both dates. An argument
 * that is present must not be blank.
 */
function exportRequest(
  args: Record<string, unknown>,
): { path: string; query?: Record<string, unknown> } | undefined {
  const { invoice_number: invoice, start_date, end_date } = args;
  const filled = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  if (filled(invoice) && start_date === undefined && end_date === undefined) {
    return { path: `/statements/${encodeURIComponent(String(invoice))}/csv` };
  }
  if (invoice === undefined && filled(start_date) && filled(end_date)) {
    return { path: '/statements/export/csv', query: { start_date, end_date } };
  }
  return undefined;
}

/** Whether anything, a dangling symlink included, is at `path`. */
function isTaken(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asks once for a csv export and saves the finished ZIP to save_to_path. Every
 * argument problem and an existing file are refused before the request, because
 * the request itself can start an export. An export that is still being built is
 * a result with `export_status: 'pending'`, not an error; it also has
 * `previous_export_failed: true` when the answer says that the previous export
 * failed. No error here holds the link, and a failure of the storage body
 * stream is reported in fixed text.
 */
async function downloadStatementExport(
  args: Record<string, unknown>,
  savePath: string | undefined,
  client: ToolContext['client'],
  downloadDir: string | undefined,
): Promise<ApiResult<unknown>> {
  const request = exportRequest(args);
  if (request === undefined) {
    return selectorError(
      "format 'csv' requires either `invoice_number`, or both `start_date` and `end_date`, and not blank.",
    );
  }
  if (savePath === undefined) {
    return selectorError(
      "format 'csv' requires `save_to_path` — an absolute path ending in .zip to write the export to.",
    );
  }
  if (!savePath.toLowerCase().endsWith('.zip')) {
    return {
      error: {
        code: 'INVALID_PATH',
        message: `The export is a ZIP, so save_to_path must end in .zip (received: ${savePath}).`,
        status: 0,
      },
    };
  }
  const target = saveTarget(savePath, downloadDir);
  if ('code' in target) return { error: target };
  if (isTaken(target.path)) return { error: fileExists(target.path) };

  const { result, status } = await client.exchange<unknown>('GET', request.path, {
    query: request.query,
  });
  // A 202 or 409 whose body could not be read keeps its own error.
  const pending =
    'error' in result ? status === 409 && result.error.code === 'CONFLICT' : status === 202;
  if (pending) {
    if ('data' in result && previousExportFailed(result.data)) {
      return {
        data: {
          export_status: 'pending',
          previous_export_failed: true,
          message:
            'The previous export failed and produced no file. A new export is queued; nothing was written. Tell the user. If an earlier call already reported a failure for this export, stop and tell the user to contact support. Otherwise make the same call again every few minutes. If it reports a failure again, stop and tell the user to contact support. If it is still pending 30 minutes from now, stop polling and tell the user the new export has not finished: it is waiting or running, or it stopped without reporting a failure. The same call later returns the file, reports a failure or is pending again; if the export has not started within six hours, that call can queue a new one. If a call made 6 to 24 hours from now is still pending, stop and tell the user to contact support.',
        },
      };
    }
    return {
      data: {
        export_status: 'pending',
        message:
          'The export is not ready yet; nothing was written. An export can take more than 15 minutes. Make the same call again every few minutes. If it is still pending 30 minutes after the first call, or after the last reported failure, stop polling and tell the user the export has not finished: it is waiting or running, or it stopped without reporting a failure. The same call later returns the file, reports a failure or is pending again; if the export has not started within six hours, that call can queue a new one. If a call made 6 to 24 hours after the first is still pending, stop and tell the user to contact support.',
      },
    };
  }
  if ('error' in result) return result;
  if (status !== 200) {
    return {
      error: {
        code: 'DOWNLOAD_FAILED',
        message: `The export request answered status ${status}, not 200; nothing was written.`,
        status,
      },
    };
  }
  const link = exportLink(result.data);
  if (link === undefined) {
    return {
      error: {
        code: 'DOWNLOAD_URL_INVALID',
        message: 'The export answer did not contain a usable uri; nothing was written.',
        status: 0,
      },
    };
  }

  let res: Response;
  try {
    // The link is the credential, so no auth header is sent.
    res = await client.raw(link, { method: 'GET', redirect: 'manual' });
  } catch (err) {
    const timedOut =
      err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      error: {
        code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: timedOut
          ? 'Fetching the export from storage timed out; nothing was written.'
          : 'Fetching the export from storage failed before a response arrived; nothing was written.',
        status: 0,
      },
    };
  }
  const moved = target.recheck();
  if (moved !== null) {
    await res.body?.cancel().catch(() => {});
    return { error: moved };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return {
      error: {
        code: 'DOWNLOAD_FAILED',
        message: `Fetching the export from storage failed with status ${res.status}; nothing was written.`,
        status: res.status,
      },
    };
  }
  const written = await streamNewFile(target.path, res.body, {
    signature: ZIP_SIGNATURE,
    trailer: ZIP_TRAILER,
    recheck: target.recheck,
    sourceError: {
      code: 'DOWNLOAD_FAILED',
      message:
        'The transfer from storage stopped before the file was complete; nothing was written.',
      status: 0,
    },
  });
  if ('code' in written) return { error: written };
  return { data: { export_status: 'ready', saved_to: target.path, bytes: written.bytes } };
}

const queryFinancials: ToolDef = {
  name: 'query_financials',
  toolset: 'finance',
  gate: 'read',
  title: 'Query financial data',
  description:
    'Query your financial data. Pick ONE `view`: ' +
    '`statements`: your royalty statements, paginated — `filters`: label_id, release_id, isrc, upc, start_date/end_date; group_by="release" rolls totals up per release. ' +
    '`statement_detail`: one statement by `invoice_number` (required). ' +
    '`transactions`: account transactions, paginated — same `filters` and `group_by`; sort with `sort`. ' +
    '`royalty_breakdown`: cursor-paginated — `group_by` is REQUIRED: a comma-separated, ordered subset of: track, dsp, release, territory, period (e.g. "release,dsp"); same `filters`; pass `cursor` to page. ' +
    'Statement line items (CSV) or the invoice PDF: download_statement.',
  inputShape: {
    view: z.enum(['statements', 'statement_detail', 'transactions', 'royalty_breakdown']),
    invoice_number: z.string().optional().describe('Required for view statement_detail.'),
    group_by: z.string().optional().describe('Required for royalty_breakdown.'),
    sort: z.string().optional().describe('Sort expression (view transactions).'),
    filters: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Filter names → values, passed through verbatim.'),
    cursor: z.string().optional().describe('Pagination cursor (view royalty_breakdown).'),
    page: z.number().int().positive().optional().describe('1-based page number.'),
    per_page: z.number().int().positive().optional().describe('Items per page.'),
    response_format: z
      .enum(['concise', 'detailed'])
      .optional()
      .describe("'concise' (default) or 'detailed' (verbatim API response)."),
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client }) => {
    const view = args.view as string;
    let result: ApiResult<unknown>;
    if (view === 'statements') {
      result = await client.get('/statements', {
        group_by: args.group_by,
        page: args.page,
        per_page: args.per_page,
        filter: args.filters,
      });
    } else if (view === 'statement_detail') {
      if (args.invoice_number === undefined) {
        return {
          error: {
            code: 'INVALID_SELECTOR',
            message:
              "view 'statement_detail' requires `invoice_number` — the statement invoice number.",
            status: 0,
          },
        };
      }
      result = await client.get(`/statements/${encodeURIComponent(String(args.invoice_number))}`);
    } else if (view === 'transactions') {
      result = await client.get('/transactions', {
        group_by: args.group_by,
        page: args.page,
        per_page: args.per_page,
        sort: args.sort,
        filter: args.filters,
      });
    } else {
      result = await client.get('/royalties/breakdown', {
        group_by: args.group_by,
        per_page: args.per_page,
        cursor: args.cursor,
        filter: args.filters,
      });
    }
    return applyProjection(result, 'query_financials', args.response_format);
  },
};

const downloadStatement: ToolDef = {
  name: 'download_statement',
  toolset: 'finance',
  gate: 'read',
  title: 'Download a statement file',
  description:
    "Download statement files. `format: 'artist_statement_pdf'`: an artist statement PDF; account_id (account_number UUID), period and save_to_path REQUIRED. `format: 'csv'`: statement line items as a ZIP of one or more CSV files, or a no-data note; save_to_path (ending in .zip) REQUIRED, with invoice_number (exports that statement's whole calendar month) OR start_date and end_date (whole months). `export_status: 'pending'`: no file was written; repeat the same call every few minutes. Still pending after 30 minutes: stop polling and tell the user it has not finished; the message says what to do next. `previous_export_failed: true`: the last export failed and a new one is queued; if it comes back again, stop and tell the user to contact support. 'ready': saved. `format: 'invoice_pdf'`: the invoice PDF; invoice_number and save_to_path REQUIRED. An existing file is never overwritten (returns FILE_EXISTS).",
  inputShape: {
    format: z.enum(['csv', 'invoice_pdf', 'artist_statement_pdf']),
    account_id: z.string().uuid(ACCOUNT_ID_MESSAGE).optional(),
    period: z.string().regex(STATEMENT_PERIOD_PATTERN).optional(),
    invoice_number: z
      .string()
      .optional()
      .describe('Statement invoice number. Required for invoice_pdf.'),
    start_date: z.string().optional().describe('CSV range start, YYYY-MM-DD.'),
    end_date: z.string().optional().describe('CSV range end, YYYY-MM-DD.'),
    save_to_path: z
      .string()
      .optional()
      .describe('Absolute file path; its parent directory must exist.'),
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client, config }): Promise<ApiResult<unknown>> => {
    const invoice = args.invoice_number as string | undefined;
    const savePath = args.save_to_path as string | undefined;

    // Each format takes only its own selectors.
    const foreign =
      args.format === 'artist_statement_pdf'
        ? ['invoice_number', 'start_date', 'end_date']
        : ['account_id', 'period'];
    const misplaced = foreign.find((key) => args[key] !== undefined);
    if (misplaced !== undefined) {
      return {
        error: {
          code: 'INVALID_SELECTOR',
          message: `format '${String(args.format)}' does not take \`${misplaced}\`.`,
          status: 0,
        },
      };
    }

    if (args.format === 'artist_statement_pdf') {
      return downloadArtistStatement(args, savePath, client, config.downloadDir);
    }

    if (args.format === 'invoice_pdf') {
      if (invoice === undefined || invoice === '') {
        return {
          error: {
            code: 'INVALID_SELECTOR',
            message:
              "format 'invoice_pdf' requires `invoice_number` — the statement invoice number.",
            status: 0,
          },
        };
      }
      if (savePath === undefined) {
        return {
          error: {
            code: 'INVALID_SELECTOR',
            message:
              "format 'invoice_pdf' requires `save_to_path` — an absolute path to write the binary PDF to.",
            status: 0,
          },
        };
      }
      const target = saveTarget(savePath, config.downloadDir);
      if ('code' in target) return { error: target };
      const result = await client.getRaw(`/statements/${encodeURIComponent(invoice)}/invoice`);
      if (!result.ok) return { error: result.error };
      return savePdf(target, result.res);
    }

    // format === 'csv'
    return downloadStatementExport(args, savePath, client, config.downloadDir);
  },
};

export const financeTools: ToolDef[] = [queryFinancials, downloadStatement];
