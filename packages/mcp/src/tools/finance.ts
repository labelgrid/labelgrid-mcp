/**
 * Finance toolset: the consolidated financial query (statements, transactions,
 * royalty breakdowns) and statement downloads, including artist statement PDFs.
 * Both tools here are read-only; the toolset's artist expense tools write.
 *
 * `download_statement` fetches a file body. It validates the caller-supplied
 * `save_to_path` and writes ONLY there; a CSV without a save path is returned
 * inline, truncated at 100KB. Downloads use an authenticated raw GET (the
 * shared client's JSON path would corrupt binary PDFs), with the same auth
 * headers the client sends.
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
  writeFileSync,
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
import { maskText, tokenSpellings } from '../mask.js';
import { applyProjection } from '../projection.js';
import type { ToolContext, ToolDef } from './types.js';

const INLINE_CSV_LIMIT = 100 * 1024;

/**
 * Hard ceiling on the CSV body read into memory when NO save_to_path is given.
 * A larger export must be written to disk (save_to_path streams it); reading an
 * unbounded body inline is exactly the memory blow-up this bound prevents.
 */
const MAX_INLINE_DOWNLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Reads a text body with a byte ceiling enforced up front (Content-Length) AND
 * mid-stream: it aborts the moment the running byte count crosses `max`, so an
 * oversized body is never fully buffered. Returns the decoded text or a
 * RESPONSE_TOO_LARGE error naming save_to_path as the way to handle a big export.
 */
async function readBoundedText(res: Response, max: number): Promise<string | ApiError> {
  const tooLarge: ApiError = {
    code: 'RESPONSE_TOO_LARGE',
    message: `The export exceeds the ${max}-byte inline limit. Pass save_to_path to stream it to a file instead.`,
    status: res.status,
  };
  const declared = Number.parseInt(res.headers.get('Content-Length') ?? '', 10);
  if (!Number.isNaN(declared) && declared > max) {
    // Cancel the still-live body so the connection is released rather than held
    // open (the mid-stream path below cancels via the reader).
    await res.body?.cancel().catch(() => {});
    return tooLarge;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text) > max ? tooLarge : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > max) {
        try {
          await reader.cancel();
        } catch {
          // best-effort — the size bound is what matters
        }
        return tooLarge;
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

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
 * Writing itself is exclusive (see writeNewFile), so this never overwrites an
 * existing file.
 */
function validateSavePath(
  p: string,
  allowedRoot: string | undefined,
): { canonicalPath: string; dev: number; ino: number } | ApiError {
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
  let dev = 0;
  let ino = 0;
  try {
    const stat = statSync(realDir);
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

/**
 * Writes a file with exclusive creation ('wx'): an existing path is NEVER
 * overwritten. Returns FILE_EXISTS on collision, or a structured write error,
 * or null on success.
 */
function writeNewFile(path: string, data: string | Buffer): ApiError | null {
  try {
    writeFileSync(path, data, { flag: 'wx' });
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return {
        code: 'FILE_EXISTS',
        message: `A file already exists at ${path}. This tool never overwrites — choose a new path.`,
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

/**
 * Streams a web response body to a NEW file, never overwriting an existing one
 * and never leaving a partial file at the destination. The body is streamed to
 * a temp sibling in the SAME directory (`<path>.partial-<pid>`, created 'wx'),
 * then atomically hard-linked into place — the link is both atomic AND exclusive
 * (EEXIST → FILE_EXISTS), so a transfer that fails mid-stream leaves NO file at
 * `path` and NO temp sibling behind. On a filesystem without hardlinks
 * (EPERM/ENOTSUP/EXDEV/…) it falls back to a copy into a destination it creates exclusively.
 * Never buffers the whole body in memory.
 */
async function streamNewFile(
  path: string,
  body: ReadableStream<Uint8Array> | null,
  opts: StreamOptions = {},
): Promise<{ bytes: number } | ApiError> {
  if (body === null) {
    if (opts.requireBytes) return emptyDownload(path);
    const err = writeNewFile(path, Buffer.alloc(0));
    return err ?? { bytes: 0 };
  }
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  const tmpResult = await streamToTempSibling(path, source);
  if ('code' in tmpResult) return tmpResult;
  const checked = checkTemp(tmpResult.tmp, path, opts) ?? opts.recheck?.() ?? null;
  if (checked !== null) {
    unlinkSafe(tmpResult.tmp);
    return checked;
  }
  return finalizeNewFile(tmpResult.tmp, path);
}

/** What a finished transfer must show before it is moved into place. */
type StreamOptions = {
  /** A null body or zero bytes is EMPTY_DOWNLOAD. */
  requireBytes?: boolean;
  /** The file's first bytes must equal these, else DOWNLOAD_FAILED. */
  signature?: Buffer;
  /** These bytes must appear within the file's last 1024 bytes, else DOWNLOAD_FAILED. */
  trailer?: Buffer;
  /** Run after the checks and before publishing; an error removes the temp and is returned. */
  recheck?: () => ApiError | null;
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

/** Checks the temp file against the stream options; null when it passes. */
function checkTemp(tmp: string, path: string, opts: StreamOptions): ApiError | null {
  if (!opts.requireBytes && opts.signature === undefined && opts.trailer === undefined) {
    return null;
  }
  let size: number;
  try {
    size = statSync(tmp).size;
  } catch (err) {
    return writeFailed(path, err);
  }
  if (opts.requireBytes && size === 0) return emptyDownload(path);
  if (opts.signature !== undefined) {
    const head = Buffer.alloc(opts.signature.length);
    let read = 0;
    try {
      const fd = openSync(tmp, 'r');
      try {
        read = readSync(fd, head, 0, head.length, 0);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      return writeFailed(path, err);
    }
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
    let read = 0;
    try {
      const fd = openSync(tmp, 'r');
      try {
        read = readSync(fd, tail, 0, length, size - length);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      return writeFailed(path, err);
    }
    if (read !== length || !tail.includes(opts.trailer)) {
      return {
        code: 'DOWNLOAD_FAILED',
        message: `The download is not a complete file; nothing was written to ${path}.`,
        status: 0,
      };
    }
  }
  return null;
}

/**
 * Streams `source` into a temp sibling of `finalPath`, created exclusively
 * ('wx'). A collision with a stale temp (a dead process) is retried once with a
 * random suffix. On a mid-stream failure the partial temp is removed. Returns
 * the temp path, or a structured error.
 */
async function streamToTempSibling(
  finalPath: string,
  source: Readable,
): Promise<{ tmp: string } | ApiError> {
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
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return writeFailed(finalPath, err);
    }
  }
  if (tmp === undefined || fd === undefined) return writeFailed(finalPath, lastErr);
  const ws = createWriteStream(tmp, { fd }); // autoClose closes the fd either way
  try {
    await pipeline(source, ws);
    return { tmp };
  } catch (err) {
    unlinkSafe(tmp); // we created it, then the transfer failed — drop the partial
    return writeFailed(finalPath, err);
  }
}

/**
 * Moves a finished temp file into `path` exclusively: a hard link (atomic +
 * exclusive) with an exclusive-copy fallback where hardlinks are unavailable.
 * The temp is always removed. Returns the byte count or a structured error.
 */
function finalizeNewFile(tmp: string, path: string): { bytes: number } | ApiError {
  let bytes: number;
  try {
    bytes = statSync(tmp).size;
  } catch (err) {
    unlinkSafe(tmp);
    return writeFailed(path, err);
  }
  try {
    linkSync(tmp, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      unlinkSafe(tmp);
      return fileExists(path);
    }
    if (code !== undefined && HARDLINK_UNSUPPORTED.has(code)) {
      // Non-atomic fallback for filesystems without hardlinks: a reader can see
      // the destination mid-copy (accepted for these rare filesystems). The
      // destination is first created exclusively and the bytes go through that
      // one descriptor, so a path swapped after the create is never written
      // through; only the file this process created is removed when the copy fails.
      let out: number;
      try {
        out = openSync(path, 'wx', 0o600);
      } catch (createErr) {
        unlinkSafe(tmp);
        if ((createErr as NodeJS.ErrnoException).code === 'EEXIST') return fileExists(path);
        return writeFailed(path, createErr);
      }
      const failure = copyIntoOwned(tmp, out, path);
      if (failure !== undefined) {
        unlinkSafe(tmp);
        return writeFailed(path, failure);
      }
    } else {
      unlinkSafe(tmp);
      return writeFailed(path, err);
    }
  }
  unlinkSafe(tmp);
  return { bytes };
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

function selectorError(message: string): ApiResult<unknown> {
  return { error: { code: 'INVALID_SELECTOR', message, status: 0 } };
}

/**
 * Writes an artist statement PDF to save_to_path. A file is published only for
 * status 200, media type application/pdf, at least one byte and the PDF
 * signature; anything else leaves no file behind.
 */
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
  const validated = validateSavePath(savePath, downloadDir);
  if ('code' in validated) return { error: validated };
  const result = await client.getRaw(artistRoyaltyPaths.statementPdf(account, period as string));
  if (!result.ok) return { error: accessHintError(result.error) };
  const res = result.res;
  // The directory is checked again after the network wait and before publishing:
  // a parent swapped in the meantime must not receive the file.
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
  const moved = recheck();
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
  const written = await streamNewFile(validated.canonicalPath, res.body, {
    requireBytes: true,
    signature: PDF_SIGNATURE,
    trailer: PDF_TRAILER,
    recheck,
  });
  if ('code' in written) return { error: written };
  return { data: { saved_to: validated.canonicalPath, bytes: written.bytes } };
}

const queryFinancials: ToolDef = {
  name: 'query_financials',
  toolset: 'finance',
  gate: 'read',
  title: 'Query financial data',
  description:
    'Query your financial data. Pick ONE view with `view`: ' +
    '`statements` lists your royalty statements, paginated — `filters`: label_id, release_id, isrc, upc, start_date/end_date; group_by="release" rolls totals up per release. ' +
    '`statement_detail` retrieves one statement by `invoice_number` (required). ' +
    '`transactions` lists account transactions, paginated — same `filters` and `group_by`; sort with `sort`. ' +
    '`royalty_breakdown` returns a cursor-paginated royalty breakdown — `group_by` is REQUIRED for this view: a comma-separated, ordered subset of: track, dsp, release, territory, period (e.g. "release,dsp"); same `filters`; pass `cursor` to page. ' +
    "Use download_statement for statement line items (CSV) or the invoice PDF. response_format:'detailed' returns the verbatim API response.",
  inputShape: {
    view: z
      .enum(['statements', 'statement_detail', 'transactions', 'royalty_breakdown'])
      .describe('Which financial read.'),
    invoice_number: z.string().optional().describe('Required for view statement_detail.'),
    group_by: z
      .string()
      .optional()
      .describe(
        'Required for royalty_breakdown; "release" rolls statements/transactions up per release.',
      ),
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
      .describe("'concise' (default) or 'detailed'."),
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
    "Download statement files. `format: 'artist_statement_pdf'`: an artist statement PDF; account_id (account_number UUID), period and save_to_path REQUIRED. `format: 'csv'` downloads statement line items — pass invoice_number for one statement, OR a start_date/end_date range to export across statements; with save_to_path the CSV is written there and the byte count returned; otherwise it is returned inline, truncated at 100KB (truncated: true) — use save_to_path for large exports. `format: 'invoice_pdf'` downloads the invoice PDF — invoice_number and save_to_path are both REQUIRED (the PDF is binary). An existing file is never overwritten (returns FILE_EXISTS).",
  inputShape: {
    format: z.enum(['csv', 'invoice_pdf', 'artist_statement_pdf']).describe('Which file.'),
    account_id: z.string().uuid(ACCOUNT_ID_MESSAGE).optional(),
    period: z.string().regex(STATEMENT_PERIOD_PATTERN).optional(),
    invoice_number: z
      .string()
      .optional()
      .describe('Single-statement invoice number. Required for format invoice_pdf.'),
    start_date: z.string().optional().describe('CSV export range start, YYYY-MM-DD.'),
    end_date: z.string().optional().describe('CSV export range end, YYYY-MM-DD.'),
    save_to_path: z
      .string()
      .optional()
      .describe('Absolute path (its parent directory must exist) to write the file to.'),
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
      const validated = validateSavePath(savePath, config.downloadDir);
      if ('code' in validated) return { error: validated };
      const canonicalPath = validated.canonicalPath;
      const result = await client.getRaw(`/statements/${encodeURIComponent(invoice)}/invoice`);
      if (!result.ok) return { error: result.error };
      const written = await streamNewFile(canonicalPath, result.res.body);
      if ('code' in written) return { error: written };
      return { data: { saved_to: canonicalPath, bytes: written.bytes } };
    }

    // format === 'csv'
    let canonicalPath: string | undefined;
    if (savePath !== undefined) {
      const validated = validateSavePath(savePath, config.downloadDir);
      if ('code' in validated) return { error: validated };
      canonicalPath = validated.canonicalPath;
    }
    let path: string;
    let query: Record<string, unknown> | undefined;
    if (invoice !== undefined && invoice !== '') {
      path = `/statements/${encodeURIComponent(invoice)}/csv`;
    } else {
      // Let the core client serialize the range (its buildQuery), not a
      // hand-rolled query string.
      path = '/statements/export/csv';
      query = { start_date: args.start_date, end_date: args.end_date };
    }
    const result = await client.getRaw(path, query);
    if (!result.ok) return { error: result.error };
    if (canonicalPath !== undefined) {
      // Stream the export straight to disk — never buffer the whole CSV.
      const written = await streamNewFile(canonicalPath, result.res.body);
      if ('code' in written) return { error: written };
      return { data: { saved_to: canonicalPath, bytes: written.bytes } };
    }
    // Inline: read with the byte ceiling enforced (Content-Length + mid-stream).
    const text = await readBoundedText(result.res, MAX_INLINE_DOWNLOAD_BYTES);
    if (typeof text !== 'string') return { error: text };
    const totalBytes = Buffer.byteLength(text);
    // Mask the token before the cut, so no part of one is left at the cut.
    const masked = maskText(text, tokenSpellings(config.token));
    const truncated = masked.length > INLINE_CSV_LIMIT;
    const content = truncated ? masked.slice(0, INLINE_CSV_LIMIT) : masked;
    return { data: { content, truncated, bytes: totalBytes } };
  },
};

export const financeTools: ToolDef[] = [queryFinancials, downloadStatement];
