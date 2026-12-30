/**
 * `labelgrid download` — three modes:
 *   --track <id> --type audio_16|audio_24|audio_32|preview_full|preview_clip:
 *     asks the API for a signed download URL, then fetches the bytes from it
 *     directly (the signed URL is the credential — no auth header is sent).
 *     Redirects are not followed, and only a 200 with a non-empty body is
 *     saved.
 *   --statement <invoice> --type invoice: an authenticated raw GET of the
 *     invoice PDF, saved only from an application/pdf answer that starts with
 *     %PDF- and holds %%EOF in its last 1024 bytes.
 *   --statement <invoice> --type csv: asks the API for the export once. While
 *     it is being built the command ends with EXPORT_PENDING, which also says
 *     when the export before it failed; once it is finished the ZIP is fetched
 *     from its signed link, as for a track, and saved as delivered.
 * All write to --out with the wx-exclusive/absolute-path discipline
 * (overwrite requires --force).
 */

import { lstat } from 'node:fs/promises';
import type { ApiError } from '@labelgrid/core';
import type { Command } from 'commander';
import type { CommandContext, GlobalOpts, Resolved } from '../context.js';
import { buildContext } from '../context.js';
import { fileExistsError, streamDownload, validateOutPath } from '../downloads.js';
import { printData } from '../output.js';
import { makeProgress } from '../progress.js';
import { fail, failWith, requireRecordRef, runApi } from '../run.js';

/** Reads a numeric Content-Length off a response, or undefined when absent. */
function contentLength(res: Response): number | undefined {
  const n = Number.parseInt(res.headers.get('Content-Length') ?? '', 10);
  return Number.isNaN(n) ? undefined : n;
}

/** CLI track asset names → the API asset path segment. */
const TRACK_ASSETS: Record<string, string> = {
  audio_16: 'audio_16',
  audio_24: 'audio_24',
  audio_32: 'audio_32',
  preview_full: 'audio_preview_full',
  preview_clip: 'audio_preview_clip',
};

const STATEMENT_TYPES = new Set(['csv', 'invoice']);

/** The bytes a PDF starts with. */
export const PDF_SIGNATURE = Buffer.from('%PDF-', 'latin1');
/** The end marker of a PDF. */
export const PDF_TRAILER = Buffer.from('%%EOF', 'latin1');

/** The bytes a ZIP with at least one entry starts with. */
const ZIP_SIGNATURE = Buffer.from('PK\x03\x04', 'latin1');
/** The start of the end record of a ZIP. */
const ZIP_TRAILER = Buffer.from('PK\x05\x06', 'latin1');

/**
 * The `download_url` of a mint response when it is an http(s) URL, else
 * undefined. A 204 (no body), a missing or non-string field, or another scheme
 * is not a usable link.
 */
export function usableDownloadUrl(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') return undefined;
  const url = (data as { download_url?: unknown }).download_url;
  if (typeof url !== 'string') return undefined;
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return undefined;
  }
  return protocol === 'https:' || protocol === 'http:' ? url : undefined;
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

/** The error for a response without a usable link in `field` (never echoes the URL). */
export function downloadUrlInvalid(field = 'download_url'): ApiError {
  return {
    code: 'DOWNLOAD_URL_INVALID',
    message: `The download response did not contain a usable ${field}.`,
    status: 0,
  };
}

/** A failure of the storage body stream itself, in fixed text. */
const TRANSFER_STOPPED: ApiError = {
  code: 'DOWNLOAD_FAILED',
  message: 'The transfer from storage stopped before the file was complete.',
  status: 0,
};

async function downloadTrackAsset(
  ctx: CommandContext,
  trackId: string,
  asset: string,
  outPath: string,
  force: boolean,
): Promise<void> {
  const minted = await ctx.client.get(
    `/tracks/${encodeURIComponent(trackId)}/files/${asset}/download-url`,
  );
  if ('error' in minted) {
    await runApi(ctx, Promise.resolve(minted)); // prints the error + throws
    return;
  }
  const url = usableDownloadUrl(minted.data);
  if (url === undefined) failWith(ctx, downloadUrlInvalid());
  await saveSignedDownload(ctx, url, outPath, force);
}

/**
 * Fetches a signed storage URL (the URL is the credential, so no auth header is
 * sent) and streams it to `outPath`. A redirect is not followed, so a 3xx is a
 * non-200 like any other. Only a 200 with at least one byte is a download, and
 * with `checks` the file must also hold the given signature and trailer;
 * anything else is an error and nothing is written. No message printed here
 * contains the URL or a stream's own error text. Prints `{ saved_to, bytes }`
 * on success.
 */
export async function saveSignedDownload(
  ctx: CommandContext,
  url: string,
  outPath: string,
  force: boolean,
  checks: { signature?: Buffer; trailer?: Buffer } = {},
): Promise<void> {
  let res: Response;
  try {
    res = await ctx.client.raw(url, { method: 'GET', redirect: 'manual' });
  } catch (err) {
    const timedOut =
      err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
    failWith(ctx, {
      code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: timedOut
        ? 'Fetching the file from storage timed out.'
        : 'Fetching the file from storage failed before a response arrived.',
      status: 0,
    });
  }
  if (res.status !== 200) {
    try {
      await res.body?.cancel();
    } catch {
      // best-effort: the body is discarded either way
    }
    failWith(ctx, {
      code: 'DOWNLOAD_FAILED',
      message: `Fetching the file from storage failed with status ${res.status}.`,
      status: res.status,
    });
  }
  const progress = makeProgress(ctx.out, contentLength(res));
  const written = await streamDownload(outPath, res.body, force, progress.onProgress, {
    requireBytes: true,
    signature: checks.signature,
    trailer: checks.trailer,
    sourceError: TRANSFER_STOPPED,
  });
  progress.done();
  if ('error' in written) failWith(ctx, written.error);
  printData(ctx.out, { saved_to: outPath, bytes: written.bytes });
}

/** What an authenticated download must prove before its file is published. */
export type AuthenticatedDownloadOpts = {
  /** Only a status 200 with exactly this media type (parameters allowed) is saved. */
  mediaType: string;
  /** The file must start with these bytes, checked before it is moved into place. */
  signature?: Buffer;
  /** These bytes must follow the signature within the file's last 1024 bytes. */
  trailer?: Buffer;
  /** Prints an error and ends the command (defaults to the plain error line). */
  fail?: (error: ApiError) => never;
};

/** The media type of a response, without parameters, in lower case. */
function mediaTypeOf(res: Response): string {
  return (res.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * An authenticated raw GET of `apiPath`, streamed to `outPath`. Every call
 * requires status 200, `opts.mediaType` and at least one byte: another status
 * or media type is DOWNLOAD_FAILED and its body is discarded, and no bytes is
 * EMPTY_DOWNLOAD. The file is written to a temp sibling and moved into place
 * only after every check passes, so with `force` an existing file survives
 * every failure. Prints `{ saved_to, bytes }` on success.
 */
export async function saveAuthenticatedDownload(
  ctx: CommandContext,
  apiPath: string,
  outPath: string,
  force: boolean,
  opts: AuthenticatedDownloadOpts,
): Promise<void> {
  const fail: (error: ApiError) => never =
    opts.fail ?? ((error: ApiError): never => failWith(ctx, error));
  const result = await ctx.client.getRaw(apiPath);
  if (!result.ok) fail(result.error);
  const res = result.res;
  if (res.status !== 200 || mediaTypeOf(res) !== opts.mediaType) {
    try {
      await res.body?.cancel();
    } catch {
      // best-effort: the body is discarded either way
    }
    fail({
      code: 'DOWNLOAD_FAILED',
      message:
        res.status !== 200
          ? `The download answered status ${res.status}, not 200, so nothing was written.`
          : `The download is not ${opts.mediaType}, so nothing was written.`,
      status: res.status,
    });
  }
  const progress = makeProgress(ctx.out, contentLength(res));
  const written = await streamDownload(outPath, res.body, force, progress.onProgress, {
    requireBytes: true,
    signature: opts.signature,
    trailer: opts.trailer,
    sourceError: TRANSFER_STOPPED,
  });
  progress.done();
  if ('error' in written) fail(written.error);
  printData(ctx.out, { saved_to: outPath, bytes: written.bytes });
}

/**
 * Asks once for the csv export at `apiPath` and saves the finished ZIP. An
 * export that is still being built is EXPORT_PENDING, with its own text and
 * `details` when the answer says that the previous export failed; a wrong --out
 * name and, without `force`, an existing file are refused before the request.
 */
async function downloadStatementExport(
  ctx: CommandContext,
  apiPath: string,
  outPath: string,
  force: boolean,
): Promise<void> {
  if (!outPath.toLowerCase().endsWith('.zip')) {
    failWith(ctx, {
      code: 'INVALID_PATH',
      message: `The statement export is a ZIP, so --out must end in .zip (received: ${outPath}).`,
      status: 0,
    });
  }
  if (!force) {
    const found = await lstat(outPath).catch(() => undefined);
    if (found !== undefined) failWith(ctx, fileExistsError(outPath));
  }
  const { result, status } = await ctx.client.exchange<unknown>('GET', apiPath);
  // A 202 or 409 whose body could not be read keeps its own error.
  const pending =
    'error' in result ? status === 409 && result.error.code === 'CONFLICT' : status === 202;
  if (pending) {
    if ('data' in result && previousExportFailed(result.data)) {
      fail(ctx, {
        code: 'EXPORT_PENDING',
        message:
          'The previous statement export failed and produced no file. A new export is queued; nothing was written.',
        status,
        suggestion:
          'If an earlier run already reported a failure for this export, stop and contact support. Otherwise run the same command again every few minutes. If it reports a failure again, stop and contact support. If it is still pending 30 minutes from now, stop polling: the new export has not finished. It is waiting or running, or it stopped without reporting a failure. The same command later saves the file, reports a failure or is pending again; if the export has not started within six hours, that run can queue a new one. If a run made 6 to 24 hours from now is still pending, stop and contact support.',
        details: { previous_export_failed: true },
      });
    }
    fail(ctx, {
      code: 'EXPORT_PENDING',
      message: 'The statement export is not ready yet; nothing was written.',
      status,
      suggestion:
        'An export can take more than 15 minutes. Run the same command again every few minutes. If it is still pending 30 minutes after the first run, or after the last reported failure, stop polling: the export has not finished. It is waiting or running, or it stopped without reporting a failure. The same command later saves the file, reports a failure or is pending again; if the export has not started within six hours, that run can queue a new one. If a run made 6 to 24 hours after the first is still pending, stop and contact support.',
    });
  }
  if ('error' in result) failWith(ctx, result.error);
  if (status !== 200) {
    failWith(ctx, {
      code: 'DOWNLOAD_FAILED',
      message: `The export request answered status ${status}, not 200, so nothing was written.`,
      status,
    });
  }
  const link = exportLink(result.data);
  if (link === undefined) failWith(ctx, downloadUrlInvalid('uri'));
  await saveSignedDownload(ctx, link, outPath, force, {
    signature: ZIP_SIGNATURE,
    trailer: ZIP_TRAILER,
  });
}

async function downloadStatementFile(
  ctx: CommandContext,
  invoice: string,
  type: string,
  outPath: string,
  force: boolean,
): Promise<void> {
  const statement = `/statements/${encodeURIComponent(invoice)}`;
  if (type === 'csv') {
    await downloadStatementExport(ctx, `${statement}/csv`, outPath, force);
    return;
  }
  await saveAuthenticatedDownload(ctx, `${statement}/invoice`, outPath, force, {
    mediaType: 'application/pdf',
    signature: PDF_SIGNATURE,
    trailer: PDF_TRAILER,
  });
}

export function registerDownload(program: Command, resolved: Resolved): void {
  program
    .command('download')
    .description('Download a track audio asset or a statement file to a local path')
    .option('--track <id>', `track download (types: ${Object.keys(TRACK_ASSETS).join('|')})`)
    .option('--statement <invoice>', 'statement download (types: invoice|csv; csv saves a ZIP)')
    .requiredOption('--type <type>', 'what to download (depends on --track vs --statement)')
    .requiredOption('--out <path>', 'absolute path to write the file to')
    .option('--force', 'overwrite an existing file at --out')
    .action(
      async (
        opts: { track?: string; statement?: string; type: string; out: string; force?: boolean },
        cmd: Command,
      ) => {
        if ((opts.track === undefined) === (opts.statement === undefined)) {
          cmd.error('Pass exactly one of --track <id> or --statement <invoice>.');
        }
        if (opts.track !== undefined) requireRecordRef(cmd, '--track', opts.track);
        if (opts.track !== undefined && TRACK_ASSETS[opts.type] === undefined) {
          cmd.error(
            `Invalid --type "${opts.type}" for a track download — expected one of: ${Object.keys(TRACK_ASSETS).join(', ')}.`,
          );
        }
        if (opts.statement !== undefined && !STATEMENT_TYPES.has(opts.type)) {
          cmd.error(
            `Invalid --type "${opts.type}" for a statement download — expected csv or invoice.`,
          );
        }
        const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
        const validated = validateOutPath(opts.out);
        if ('code' in validated) failWith(ctx, validated);
        // Write to (and report) the realpath-resolved canonical path, closing the
        // parent-symlink swap between validation and the write.
        const outPath = validated.canonicalPath;
        const force = opts.force === true;
        if (opts.track !== undefined) {
          await downloadTrackAsset(ctx, opts.track, TRACK_ASSETS[opts.type], outPath, force);
          return;
        }
        await downloadStatementFile(ctx, opts.statement as string, opts.type, outPath, force);
      },
    );
}
