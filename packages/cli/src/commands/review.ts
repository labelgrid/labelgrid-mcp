/**
 * `labelgrid review` — release review reads, issue notes and review documents:
 *   issues --release <id>          — the review issues raised against a release
 *   quality-report --release <id>  — the Preflight QC report ([--refresh] re-runs
 *                                    the checks first; the server budgets refreshes)
 *   note --issue <id> --text <t>   — attach a note to a review issue
 *   documents --release <id>       — the release's review documents, each with
 *                                    the ids of the tracks it covers, and the
 *                                    open requests an upload can answer
 *   upload-document --release <id> --file <path> --type <type>
 *                  [--issue <id>] [--tracks <ids>] [--idempotency-key <key>]
 *                                  — upload a review document (confirmed); a
 *                                    private copy taken before the prompt is
 *                                    what is sent, and the idempotency key is
 *                                    printed before the send
 *   download-document --release <id> --document <id> [--out <path>] [--force]
 *                                  — the temporary link, or the file saved to
 *                                    --out without printing the link
 * Plus `labelgrid beatport enable --label <id>` — Beatport onboarding.
 */

import { randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type ApiError, assertAllowedExtension } from '@labelgrid/core';
import type { Command } from 'commander';
import { confirmOrAbort } from '../confirm.js';
import type { CommandContext, GlobalOpts, Resolved } from '../context.js';
import { buildContext } from '../context.js';
import { displayText } from '../display.js';
import { fileExistsError, validateOutPath } from '../downloads.js';
import type { Output } from '../output.js';
import { printData, printLine, renderTable, scrubSecrets, writeAndWait } from '../output.js';
import { DECIMAL_ID, fail, failWith, requireId, requireRecordRef, runApi } from '../run.js';
import { downloadUrlInvalid, saveSignedDownload, usableDownloadUrl } from './download.js';

/** The document types the API accepts for a review document. */
const REVIEW_DOCUMENT_TYPES = [
  'ai_statement',
  'rights_proof',
  'artist_authorization',
  'split_sheet',
  'remix_authorization',
];
const REVIEW_DOCUMENT_EXTS = ['.pdf', '.jpg', '.jpeg', '.png'];
const REVIEW_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_TRACK_IDS = 200;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Splits --tracks by hand, so a blank entry is refused rather than dropped.
 * Ids stay decimal strings: deduplicated as strings, sorted by BigInt, never
 * rounded through Number.
 */
function parseTrackIds(cmd: Command, value: string): string[] {
  const parts = value.split(',').map((p) => p.trim());
  for (const part of parts) {
    if (part === '') cmd.error('--tracks has an empty entry; pass track ids between commas.');
    if (!DECIMAL_ID.test(part)) {
      cmd.error(`--tracks must be track ids between commas (received "${value}").`);
    }
  }
  const unique = [...new Set(parts)];
  if (unique.length > MAX_TRACK_IDS) {
    cmd.error(`--tracks takes at most ${MAX_TRACK_IDS} track ids (received ${unique.length}).`);
  }
  return unique.sort((a, b) => {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/**
 * The track part of the upload prompt: the `--tracks` value as typed, or with
 * each entry trimmed, masked, when it holds a token; otherwise the sorted ids,
 * masked in their compact form, then spaced.
 */
function shownTracks(typed: string, tracks: string[], secrets: readonly string[]): string {
  const entries = typed
    .split(',')
    .map((p) => p.trim())
    .join(',');
  for (const value of [typed, entries]) {
    const masked = scrubSecrets(value, secrets);
    if (masked !== value) return masked;
  }
  return scrubSecrets(tracks.join(','), secrets).split(',').join(', ');
}

function formatSize(bytes: bigint): string {
  const n = Number(bytes);
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Whether an upload's response body is `{ data: { id } }`, a stored document's record. */
function hasDocumentId(body: unknown): boolean {
  if (!isRecord(body) || !isRecord(body.data)) return false;
  const id = body.data.id;
  return (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id !== '');
}

/** What an upload answered from an earlier one with the same key did, and what to read next. */
function replayNote(release: string, recordReturned: boolean): string {
  const opening = recordReturned
    ? 'The API returned the response it stored for an earlier upload with this key: that upload was stored, and this one stored nothing new.'
    : 'An earlier upload with this key was stored, but the API did not return its record; this upload stored nothing new.';
  return `${opening} The document may have changed or been removed since; look for it with \`labelgrid review documents --release ${release}\`. If it was sent to answer a request, read the request's state with \`labelgrid review issues --release ${release}\`: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new key.`;
}

function idList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.map((item) => String(isRecord(item) ? item.id : item));
}

function scopeText(issue: Record<string, unknown>): string {
  const trackIds = idList(issue.track_ids);
  if (trackIds !== undefined && trackIds.length > 0) return `tracks ${trackIds.join(', ')}`;
  if (issue.scope === 'release') return 'whole release';
  if (issue.scope === 'track') return 'specific tracks (pass at least one in --tracks)';
  return typeof issue.scope === 'string' ? issue.scope : 'not stated';
}

/**
 * Human rendering of `GET /releases/{id}/review-documents?view=summary`: the
 * document rows, each with the ids of the tracks it covers (`track_ids`, or
 * `tracks` from an API without the summary view), then the upload state and
 * each request an upload can answer. Reads only the fields it knows; anything
 * else in the response is ignored here (`--json` prints it all).
 */
function renderReviewDocuments(out: Output, payload: unknown, release: string): void {
  const body = isRecord(payload) ? payload : {};
  const listed = Array.isArray(body.data) ? body.data : [];
  const docs = listed.filter(isRecord);
  const rows = docs.map((d) => ({
    id: d.id,
    type: d.type,
    review_issue_id: d.review_issue_id,
    file:
      typeof d.original_filename === 'string'
        ? displayText(d.original_filename)
        : d.original_filename,
    size_bytes: d.size_bytes,
    scope:
      d.whole_release === true
        ? 'whole release'
        : ((Array.isArray(d.track_ids) ? idList(d.track_ids) : idList(d.tracks)) ?? []).join(', '),
    uploaded_at: d.uploaded_at,
  }));
  const lines = [renderTable(rows), '', 'Upload'];
  const upload = isRecord(body.upload) ? body.upload : undefined;
  if (upload === undefined) {
    lines.push('  (no upload state in the response)');
  } else {
    lines.push(`  can_upload: ${String(upload.can_upload)}`);
    if (typeof upload.blocked_reason === 'string') {
      lines.push(`  blocked_reason: ${upload.blocked_reason}`);
    }
    if (Array.isArray(upload.accepted_types)) {
      lines.push(`  accepted_types: ${upload.accepted_types.map(String).join(', ')}`);
    }
    if (typeof upload.max_documents === 'number') {
      lines.push(`  documents on the release: ${listed.length} of ${upload.max_documents}`);
    }
    if (typeof upload.documents_this_round === 'number') {
      lines.push(`  documents this round: ${upload.documents_this_round}`);
    }
    if (typeof upload.max_documents === 'number' && listed.length >= upload.max_documents) {
      lines.push('  at the limit: only an upload answering a listed request is accepted.');
    }
    if (typeof upload.max_file_bytes === 'number') {
      lines.push(`  max file size: ${upload.max_file_bytes} bytes`);
    }
    const issues = Array.isArray(upload.answerable_issues)
      ? upload.answerable_issues.filter(isRecord)
      : [];
    if (issues.length === 0) {
      lines.push('  answerable requests: none');
    } else {
      const despite = upload.can_upload === false ? ', even though can_upload is false' : '';
      lines.push(
        `  answerable requests (an upload with --issue <id> is accepted when its type is listed and it covers a track the request is about, or the whole release for a whole-release request${despite}; \`labelgrid review issues --release ${release} --json\` lists the tracks a request is about (affected_tracks); if it lists none, confirm the tracks before uploading):`,
      );
      for (const issue of issues) {
        const label =
          typeof issue.code === 'string'
            ? ` (${issue.code})`
            : typeof issue.type === 'string'
              ? ` (${issue.type})`
              : '';
        const types = Array.isArray(issue.accepted_types)
          ? issue.accepted_types.map(String).join(', ')
          : 'not stated';
        lines.push(
          `  - review issue ${String(issue.id)}${label}: accepts ${types}; scope: ${scopeText(issue)}`,
        );
      }
    }
  }
  out.stdout.write(`${scrubSecrets(lines.join('\n'), out.secrets)}\n`);
}

/** `size` is a byte count, or a phrase such as "more than 20971520". */
function fileTooLarge(size: bigint | string): ApiError {
  return {
    code: 'FILE_TOO_LARGE',
    message: `The file is ${size} bytes; a review document can be at most 20 MiB (${REVIEW_DOCUMENT_MAX_BYTES} bytes).`,
    status: 0,
  };
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

function tempCopyFailed(reason: string): ApiError {
  return {
    code: 'TEMP_COPY_FAILED',
    // The directory and Node's reason (which names the path) are escaped like
    // every other filename shown to a person.
    message: `Could not make a private copy in ${displayText(tmpdir())}: ${displayText(reason)}`,
    status: 0,
  };
}

/**
 * Reads the user's file through one handle: the open refuses a final symlink
 * and cannot block on a FIFO, `fstat` on that handle must show a regular file
 * within the limit, and the read stops after one byte past the limit, so a
 * file that grows while it is read is refused without being read in full.
 */
function readSource(path: string): { bytes: Buffer } | { error: ApiError } {
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    return { error: unreadable(path, reasonOf(err)) };
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return { error: unreadable(path, 'not a regular file.') };
    if (stat.size > BigInt(REVIEW_DOCUMENT_MAX_BYTES)) return { error: fileTooLarge(stat.size) };
    const limit = REVIEW_DOCUMENT_MAX_BYTES + 1;
    let buffer = Buffer.alloc(Math.min(Number(stat.size) + 1, limit));
    let total = 0;
    for (;;) {
      if (total === buffer.length) {
        if (buffer.length >= limit) break;
        const grown = Buffer.alloc(Math.min(buffer.length * 2, limit));
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
      const read = readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > REVIEW_DOCUMENT_MAX_BYTES) {
      return { error: fileTooLarge(`more than ${REVIEW_DOCUMENT_MAX_BYTES}`) };
    }
    return { bytes: buffer.subarray(0, total) };
  } catch (err) {
    return { error: unreadable(path, reasonOf(err)) };
  } finally {
    closeSync(fd);
  }
}

/** The signals after which the private copy is removed before the process ends. */
const CLEANUP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function unreadable(path: string, reason: string): ApiError {
  return {
    code: 'FILE_NOT_FOUND',
    message: `Could not read file at ${displayText(path)}: ${displayText(reason)}`,
    status: 0,
  };
}

type UploadOpts = {
  release: string;
  file: string;
  type: string;
  issue?: string;
  tracks?: string;
  idempotencyKey?: string;
};

/**
 * Uploads a private copy of the file, so the bytes sent are the bytes the user
 * confirmed: the file is read once before the prompt and written as a new
 * 0600 file into a fresh 0700 directory under its original basename (the
 * multipart filename); the size and identity come from the copy, and core is
 * told to send only that file. A change to the user's file while the prompt is
 * open changes nothing. The directory is removed on every outcome, including
 * SIGINT, SIGTERM or SIGHUP during the prompt or the request; a removal that
 * fails is reported on stderr and does not change the command's result.
 * Nothing is sent unless the idempotency key line can be shown unmasked and
 * stderr confirms it (KEY_NOT_SHOWN).
 */
async function uploadReviewDocument(
  ctx: CommandContext,
  release: string,
  opts: UploadOpts,
  issue: string | undefined,
  tracks: string[] | undefined,
  key: string,
): Promise<void> {
  // The key printed must be the key sent.
  const keyField = `idempotency key: ${key}. `;
  const keyLine = scrubSecrets(
    `${keyField}If this upload's outcome is unclear, retry with the same --idempotency-key, token, file and arguments. A 409 \`idempotency_key_processing\` means the first attempt is still running or its outcome is still being settled, which can take 15 minutes or more: wait and retry the same way. A retry more than 30 minutes after the first attempt can run as a new upload, so check \`labelgrid review documents --release ${release}\` first. A new upload, such as one answering a later send-back, needs a new key.\n`,
    ctx.out.secrets,
  );
  if (!keyLine.startsWith(keyField)) {
    fail(ctx, {
      code: 'KEY_NOT_SHOWN',
      message: `The idempotency key overlaps the API token and would be masked in the output, so this run sent nothing. If an earlier upload used this key and its outcome is unknown, do not start a new upload with a different key until \`labelgrid review documents --release ${release}\` shows whether it arrived; otherwise pass a different --idempotency-key.`,
      status: 0,
    });
  }
  const ext = assertAllowedExtension(opts.file, REVIEW_DOCUMENT_EXTS);
  if ('error' in ext) failWith(ctx, ext.error);
  const source = readSource(ext.realPath);
  if ('error' in source) failWith(ctx, source.error);
  const name = basename(ext.realPath);
  let privateDir: string;
  try {
    privateDir = mkdtempSync(join(tmpdir(), 'labelgrid-review-upload-'));
  } catch (err) {
    failWith(ctx, tempCopyFailed(reasonOf(err)));
  }
  const removeCopy = (): boolean => {
    try {
      rmSync(privateDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  };
  // A signal's default action ends the process without running `finally`:
  // remove the copy first, then re-send the signal so the exit status is the
  // signal's own.
  function stopWatching(): void {
    for (const s of CLEANUP_SIGNALS) process.off(s, onSignal);
  }
  function onSignal(signal: NodeJS.Signals): void {
    stopWatching();
    removeCopy();
    ctx.resendSignal(signal);
  }
  for (const s of CLEANUP_SIGNALS) process.on(s, onSignal);
  try {
    const copy = join(privateDir, name);
    let snapshot: BigIntStats;
    try {
      chmodSync(privateDir, 0o700);
      writeFileSync(copy, source.bytes, { flag: 'wx', mode: 0o600 });
      snapshot = statSync(copy, { bigint: true });
    } catch (err) {
      failWith(ctx, tempCopyFailed(reasonOf(err)));
    }
    await confirmOrAbort(
      ctx.out,
      `upload ${displayText(name)} (${formatSize(snapshot.size)}) as a ${opts.type} review document to release ${release}, ` +
        `${issue !== undefined ? `answering review issue ${issue}` : 'as a general upload'}, ` +
        `${tracks !== undefined ? `for tracks ${shownTracks(opts.tracks ?? '', tracks, ctx.out.secrets)}` : 'for the whole release'}`,
      ctx.yes,
      ctx.readLine,
    );
    try {
      await writeAndWait(ctx.out.stderr, keyLine);
    } catch {
      fail(ctx, {
        code: 'KEY_NOT_SHOWN',
        message:
          'stderr did not confirm that the idempotency key was written, so nothing was sent.',
        status: 0,
      });
    }
    const extras: Record<string, string | string[]> = { type: opts.type };
    if (issue !== undefined) extras.review_issue_id = issue;
    if (tracks !== undefined) extras.track_ids = tracks;
    const result = await ctx.client.postMultipart(
      `/releases/${encodeURIComponent(release)}/review-documents`,
      copy,
      'file',
      extras,
      {
        idempotencyKey: key,
        maxBytes: REVIEW_DOCUMENT_MAX_BYTES,
        expectIdentity: { dev: snapshot.dev, ino: snapshot.ino },
      },
    );
    if ('error' in result) failWith(ctx, result.error);
    // An upload succeeds only with a document id; a marked replay is reported
    // as stored, and any other success is an unknown outcome, never `null`. A
    // success answered from an earlier upload also says this one stored nothing.
    if (result.replayUnavailable === true || !hasDocumentId(result.data)) {
      const list = `\`labelgrid review documents --release ${release}\``;
      if (result.replayUnavailable !== true) {
        failWith(ctx, {
          code: 'UNKNOWN_OUTCOME',
          message: `The upload returned no document record, so its outcome is unknown. List the release's documents with ${list} before retrying.`,
          status: 0,
        });
      }
      if (result.replayed === true) {
        const note = replayNote(release, false);
        if (ctx.out.json) {
          printData(ctx.out, {
            stored: true,
            record_unavailable: true,
            release_id: release,
            replayed: true,
            note,
          });
        } else {
          printLine(ctx.out, `stored; record not returned. ${note}`);
        }
        return;
      }
      if (ctx.out.json) {
        printData(ctx.out, { stored: true, record_unavailable: true, release_id: release });
      } else {
        printLine(
          ctx.out,
          `stored; record not returned. List the release's documents with ${list}, and check the request's state before treating it as answered.`,
        );
      }
      return;
    }
    if (result.replayed === true) {
      printData(ctx.out, {
        replayed: true,
        note: replayNote(release, true),
        data: (result.data as { data: unknown }).data,
      });
      return;
    }
    printData(ctx.out, result.data);
  } finally {
    stopWatching();
    if (!removeCopy()) {
      ctx.out.stderr.write(
        scrubSecrets(
          `could not remove the private copy at ${privateDir}; remove it by hand.\n`,
          ctx.out.secrets,
        ),
      );
    }
  }
}

async function downloadReviewDocument(
  ctx: CommandContext,
  path: string,
  out: string | undefined,
  force: boolean,
): Promise<void> {
  if (out === undefined) {
    const minted = await ctx.client.get(path);
    if ('error' in minted) failWith(ctx, minted.error);
    // A 204 or a body without an http(s) link is an error, never `null`.
    if (usableDownloadUrl(minted.data) === undefined) failWith(ctx, downloadUrlInvalid());
    printData({ ...ctx.out, json: true }, minted.data);
    return;
  }
  const validated = validateOutPath(out);
  if ('code' in validated) failWith(ctx, validated);
  const outPath = validated.canonicalPath;
  // Refuse before asking for the link; the final move stays exclusive too.
  if (!force && existsSync(outPath)) failWith(ctx, fileExistsError(outPath));
  // Read the link without printing it: the signed URL is a credential.
  const minted = await ctx.client.get(path);
  if ('error' in minted) failWith(ctx, minted.error);
  const url = usableDownloadUrl(minted.data);
  if (url === undefined) failWith(ctx, downloadUrlInvalid());
  await saveSignedDownload(ctx, url, outPath, force);
}

export function registerReview(program: Command, resolved: Resolved): void {
  const review = program
    .command('review')
    .description('Release review issues, QC reports and review documents');

  review
    .command('issues')
    .description('List the review issues raised against a release')
    .requiredOption('--release <id>', 'the release id')
    .action(async (opts: { release: string }, cmd: Command) => {
      const release = requireRecordRef(cmd, '--release', opts.release);
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await runApi(ctx, ctx.client.get('/review-issues', { release_id: release }));
    });

  review
    .command('quality-report')
    .description('Retrieve the Preflight QC quality report for a release')
    .requiredOption('--release <id>', 'the release id')
    .option('--refresh', 're-run the QC checks before reading the report')
    .action(async (opts: { release: string; refresh?: boolean }, cmd: Command) => {
      const release = encodeURIComponent(requireRecordRef(cmd, '--release', opts.release));
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      if (opts.refresh === true) {
        const refreshed = await ctx.client.post(`/releases/${release}/quality-report/refresh`);
        if ('error' in refreshed) failWith(ctx, refreshed.error);
      }
      await runApi(ctx, ctx.client.get(`/releases/${release}/quality-report`));
    });

  review
    .command('note')
    .description('Attach a note to a review issue')
    .requiredOption('--issue <id>', 'the review issue id (from review issues)')
    .requiredOption('--text <note>', 'the note text')
    .action(async (opts: { issue: string; text: string }, cmd: Command) => {
      const issue = requireId(cmd, '--issue', opts.issue);
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await runApi(
        ctx,
        ctx.client.post(`/review-issues/${encodeURIComponent(issue)}/notes`, {
          note: opts.text,
        }),
      );
    });

  review
    .command('documents')
    .description(
      "List a release's review documents, each with the ids of the tracks it covers, and the requests an upload can answer",
    )
    .requiredOption('--release <id>', 'the release id')
    .action(async (opts: { release: string }, cmd: Command) => {
      const release = requireRecordRef(cmd, '--release', opts.release);
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      const result = await ctx.client.get(
        `/releases/${encodeURIComponent(release)}/review-documents`,
        { view: 'summary' },
      );
      if ('error' in result) failWith(ctx, result.error);
      // A 204 or a body without a document list is not an empty inventory.
      if (!isRecord(result.data) || !Array.isArray(result.data.data)) {
        failWith(ctx, {
          code: 'INVALID_RESPONSE',
          message: 'The review documents response did not contain a document list.',
          status: 0,
        });
      }
      if (ctx.out.json) {
        printData(ctx.out, result.data);
        return;
      }
      renderReviewDocuments(ctx.out, result.data, release);
    });

  review
    .command('upload-document')
    .description('Upload a PDF/JPG/PNG review document of up to 20 MiB (confirmed)')
    .requiredOption('--release <id>', 'the release id')
    .requiredOption('--file <path>', 'the local file (.pdf/.jpg/.jpeg/.png, at most 20 MiB)')
    .requiredOption('--type <type>', `the document type: ${REVIEW_DOCUMENT_TYPES.join('|')}`)
    .option(
      '--issue <id>',
      'the review issue id this answers: the id from review issues, review documents or, during a Preflight QC hold, review quality-report, not the issue code in the refusal (omit for a general upload)',
    )
    .option(
      '--tracks <ids>',
      'comma-separated track ids the document covers (omit for the whole release); a request about specific tracks needs at least one of them',
    )
    .option(
      '--idempotency-key <key>',
      'reuse the key of an upload whose outcome was unclear (8-128 of A-Z a-z 0-9 _ -); a new upload needs a new key, and one is generated when omitted',
    )
    .action(async (opts: UploadOpts, cmd: Command) => {
      const release = requireRecordRef(cmd, '--release', opts.release);
      if (!REVIEW_DOCUMENT_TYPES.includes(opts.type)) {
        cmd.error(
          `Invalid --type "${opts.type}" — expected one of: ${REVIEW_DOCUMENT_TYPES.join(', ')}.`,
        );
      }
      if (opts.idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(opts.idempotencyKey)) {
        cmd.error('--idempotency-key must be 8 to 128 characters of A-Z, a-z, 0-9, _ or -.');
      }
      const issue = opts.issue === undefined ? undefined : requireId(cmd, '--issue', opts.issue);
      const tracks = opts.tracks === undefined ? undefined : parseTrackIds(cmd, opts.tracks);
      const key = opts.idempotencyKey ?? randomUUID();
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await uploadReviewDocument(ctx, release, opts, issue, tracks, key);
    });

  review
    .command('download-document')
    .description(
      'Print a temporary download link for a review document, or save the file with --out',
    )
    .requiredOption('--release <id>', 'the release id')
    .requiredOption('--document <id>', 'the review document id (from review documents)')
    .option('--out <path>', 'absolute path to save the file to (the link is then not printed)')
    .option('--force', 'overwrite an existing file at --out')
    .action(
      async (
        opts: { release: string; document: string; out?: string; force?: boolean },
        cmd: Command,
      ) => {
        const release = requireRecordRef(cmd, '--release', opts.release);
        const document = requireId(cmd, '--document', opts.document);
        if (opts.force === true && opts.out === undefined) {
          cmd.error('--force applies only with --out.');
        }
        const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
        await downloadReviewDocument(
          ctx,
          `/releases/${encodeURIComponent(release)}/review-documents/${encodeURIComponent(document)}/download`,
          opts.out,
          opts.force === true,
        );
      },
    );
}

/** `labelgrid beatport enable --label <id>` — Beatport onboarding. */
export function registerBeatport(program: Command, resolved: Resolved): void {
  const beatport = program.command('beatport').description('Beatport onboarding');

  beatport
    .command('enable')
    .description(
      'Request Beatport onboarding for a label; declined or canceled requests can be retried',
    )
    .requiredOption('--label <id>', 'the label id')
    .requiredOption('--listed <yes|no>', 'whether the label is already listed on Beatport')
    .requiredOption('--genres <list>', 'comma-separated Beatport genre names (at least one)')
    .option('--label-name <name>', 'the label name on Beatport (required with --listed yes)')
    .option('--release-link <url>', 'a link to the latest release')
    .option(
      '--artists <text>',
      'artists associated with the label (required when the label has no releases yet)',
    )
    .option('--schedule <text>', 'the planned release schedule')
    .action(
      async (
        opts: {
          label: string;
          listed: string;
          genres: string;
          labelName?: string;
          releaseLink?: string;
          artists?: string;
          schedule?: string;
        },
        cmd: Command,
      ) => {
        const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
        const listed = opts.listed.toLowerCase();
        if (listed !== 'yes' && listed !== 'no') {
          cmd.error('Pass --listed yes or --listed no.');
        }
        // Split by hand rather than with commaList, which drops blank segments:
        // a blank entry (an unset shell variable) is refused, not silently lost.
        const genres = opts.genres.split(',').map((g) => g.trim());
        if (genres.every((g) => g === '')) {
          cmd.error('Pass at least one genre name in --genres.');
        }
        if (genres.some((g) => g === '')) {
          cmd.error('--genres has an empty entry; pass each genre name between commas.');
        }
        const labelName = opts.labelName?.trim() ?? '';
        if (listed === 'yes' && labelName === '') {
          cmd.error('Pass --label-name (the name as listed on Beatport) with --listed yes.');
        }
        await confirmOrAbort(
          ctx.out,
          `request Beatport onboarding for label ${opts.label} (pending requests will not be duplicated)`,
          ctx.yes,
          ctx.readLine,
        );
        await runApi(
          ctx,
          ctx.client.post(`/labels/${encodeURIComponent(opts.label)}/enable-beatport`, {
            is_label_listed_on_beatport: listed === 'yes',
            record_label_name: labelName === '' ? undefined : labelName,
            beatport_genres: genres,
            release_link: opts.releaseLink,
            associated_artists: opts.artists,
            release_schedule: opts.schedule,
          }),
        );
      },
    );
}
