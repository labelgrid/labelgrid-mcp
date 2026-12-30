/**
 * Releases toolset: release-level reads (review results, delivery status,
 * the smart-link landing config, track licenses, review documents) plus the
 * safe-write release checks, landing-page management and review-issue notes,
 * and the full-write review-document upload.
 *
 * The two [proj] reads (`get_release_review`, `get_delivery_queue`) default to
 * concise-mode projection; `response_format: 'detailed'` returns the verbatim
 * API response.
 */

import { statSync } from 'node:fs';
import { type ApiResult, type MultipartResult, assertAllowedExtension } from '@labelgrid/core';
import { z } from 'zod';
import { applyProjection } from '../projection.js';
import type { ToolDef } from './types.js';

const releaseId = z.number().int().positive().describe('The release id.');
export const releaseRef = z
  .union([releaseId, z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/)])
  .describe('The release public_id (ULID) or numeric id.');

const responseFormat = z
  .enum(['concise', 'detailed'])
  .optional()
  .describe(
    "'concise' (default) keeps high-signal fields and ids; 'detailed' is the verbatim response.",
  );

/** A positive decimal id, as a number or as the string a list response returns. */
const decimalId = z.union([
  z.string().regex(/^[1-9][0-9]*$/),
  // Only ids a number holds exactly; a larger id goes as a decimal string.
  z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER),
]);

/** Reduces each listed review document's `tracks` to `track_ids`; `upload` is kept whole. */
function slimReviewDocuments(result: ApiResult<unknown>): ApiResult<unknown> {
  if (!('data' in result)) return result;
  const body = result.data as Record<string, unknown> | null;
  if (body === null || typeof body !== 'object' || !Array.isArray(body.data)) return result;
  return {
    data: {
      ...body,
      data: body.data.map((doc: unknown) => {
        if (doc === null || typeof doc !== 'object') return doc;
        const { tracks, ...rest } = doc as Record<string, unknown>;
        if (!Array.isArray(tracks)) return doc;
        return {
          ...rest,
          track_ids: tracks.map((t: unknown) =>
            t !== null && typeof t === 'object' ? (t as { id?: unknown }).id : t,
          ),
        };
      }),
    },
  };
}

/** A 204 or a body without a `data` array is not an empty inventory. */
function requireDocumentList(result: ApiResult<unknown>): ApiResult<unknown> {
  if (!('data' in result)) return result;
  const body = result.data;
  if (
    body !== null &&
    typeof body === 'object' &&
    Array.isArray((body as { data?: unknown }).data)
  ) {
    return result;
  }
  return {
    error: {
      code: 'INVALID_RESPONSE',
      message: 'The review documents response did not contain a document list.',
      status: 0,
    },
  };
}

const getReleaseReview: ToolDef = {
  name: 'get_release_review',
  toolset: 'releases',
  gate: 'read',
  title: 'Get release review results',
  description:
    'Read a release review by `public_id` (ULID) or numeric ID. Pick one `view`: ' +
    '`issues`: code (see list_reference_data issue_definitions), severity and `level`: blocking (fix or answer it), answered (waiting on LabelGrid; do not answer again), requires_feedback (answer it; a note only when `allow_user_note` is true), informational. `accepts_document` true: unless answered, it takes a document of a type in `accepted_document_types` (upload_review_document); it stays true after an upload. ' +
    '`quality_report`: check Preflight QC before distribution (optional add-on, 403 without it); its issues carry the same fields. ' +
    '`documents`: files and requests an upload can answer. ' +
    '`document_download`: get a temporary link for `review_document_id`. Download the file without the LabelGrid token. ' +
    '`response_format`: issues and quality_report only.',
  inputShape: {
    release_id: releaseRef,
    view: z
      .enum(['issues', 'quality_report', 'documents', 'document_download'])
      .describe('Which review read.'),
    review_document_id: z.number().int().positive().optional(),
    response_format: responseFormat,
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client }) => {
    if (args.view === 'documents') {
      return requireDocumentList(
        slimReviewDocuments(
          await client.get(`/releases/${args.release_id}/review-documents`, { view: 'summary' }),
        ),
      );
    }
    if (args.view === 'document_download') {
      if (args.review_document_id === undefined) {
        return {
          error: {
            code: 'INVALID_SELECTOR',
            message:
              "view 'document_download' requires `review_document_id` — a document id from view documents.",
            status: 0,
          },
        };
      }
      return client.get(
        `/releases/${args.release_id}/review-documents/${String(args.review_document_id)}/download`,
      );
    }
    const result =
      args.view === 'quality_report'
        ? await client.get(`/releases/${args.release_id}/quality-report`)
        : await client.get('/review-issues', { release_id: args.release_id });
    return applyProjection(result, 'get_release_review', args.response_format);
  },
};

const getDeliveryQueue: ToolDef = {
  name: 'get_delivery_queue',
  toolset: 'releases',
  gate: 'read',
  title: 'Get release delivery status',
  description:
    'Get delivery status by `public_id` (ULID) or numeric ID: overall state, plus current state, `latest_success` and `currently_live` per outlet. Unknown and out-of-account releases both return `RELEASE_NOT_ACCESSIBLE`.',
  inputShape: {
    release_id: releaseRef,
    response_format: responseFormat,
  },
  annotations: { readOnlyHint: true },
  handler: async (args, { client }) => {
    const result = await client.get(`/releases/${args.release_id}/delivery-status`);
    return applyProjection(result, 'get_delivery_queue', args.response_format);
  },
};

const getReleaseProfileProtection: ToolDef = {
  name: 'get_release_profile_protection',
  toolset: 'releases',
  gate: 'read',
  title: 'Get Spotify profile protection',
  description:
    "Read whether Spotify keeps a release off the artist's profile until the artist approves it in Spotify for Artists: status and synced_at.",
  inputShape: { release_id: releaseId },
  annotations: { readOnlyHint: true },
  handler: (args, { client }) => client.get(`/releases/${args.release_id}/profile-protection`),
};

const getLandingConfig: ToolDef = {
  name: 'get_landing_config',
  toolset: 'releases',
  gate: 'read',
  title: 'Get a release landing-page config',
  description:
    "Retrieve a release's smart-link landing-page configuration: enabled state, style/mode, custom copy, action list, pre-order links. Change it via manage_release_links (action update_landing_config).",
  inputShape: { release_id: releaseId },
  annotations: { readOnlyHint: true },
  handler: (args, { client }) => client.get(`/releases/${args.release_id}/landing-config`),
};

const listTrackLicenses: ToolDef = {
  name: 'list_track_licenses',
  toolset: 'releases',
  gate: 'read',
  title: 'List track licenses',
  description:
    "List a track's licenses (e.g. cover/mechanical or sample clearances), paginated. Pass `license_id` to retrieve one license instead.",
  inputShape: {
    track_id: z.number().int().positive().describe('The track id.'),
    license_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Retrieve one license by id instead of listing.'),
    page: z.number().int().positive().optional(),
    per_page: z.number().int().positive().optional(),
  },
  annotations: { readOnlyHint: true },
  handler: (args, { client }) => {
    if (args.license_id !== undefined) {
      return client.get(`/tracks/${args.track_id}/licenses/${args.license_id}`);
    }
    return client.get(`/tracks/${args.track_id}/licenses`, {
      page: args.page,
      per_page: args.per_page,
    });
  },
};

const runReleaseChecks: ToolDef = {
  name: 'run_release_checks',
  toolset: 'releases',
  gate: 'safe_write',
  title: 'Run release checks',
  description:
    'Run an automated check on a release. Pick ONE with `check`: ' +
    '`validate` returns problems that would block distribution (human-readable `errors` + machine-readable `errors_structured`); it changes nothing and is safe to repeat — run it before distributing. ' +
    '`refresh_quality_report` re-runs the Preflight QC checks (read the report with get_release_review view quality_report); an hourly refresh budget may rate-limit frequent calls. Preflight QC is an optional add-on.',
  inputShape: {
    release_id: releaseId,
    check: z.enum(['validate', 'refresh_quality_report']).describe('Which check to run.'),
  },
  annotations: { idempotentHint: true },
  handler: (args, { client }) =>
    args.check === 'refresh_quality_report'
      ? client.post(`/releases/${args.release_id}/quality-report/refresh`)
      : client.post(`/releases/${args.release_id}/validate`),
};

const manageReleaseLinks: ToolDef = {
  name: 'manage_release_links',
  toolset: 'releases',
  gate: 'safe_write',
  title: 'Manage a release smart link',
  description:
    'Use a release `public_id` (ULID) or numeric ID. `update_landing_config` replaces settings with `config`. ' +
    '`config.actions`: v2 action-list, one entry per call-to-action. Other keys: links_page_enabled, config_mode, page_style, custom_cta_text, custom_description, pre_order_links. ' +
    '`create_short_url` creates or reuses the short URL for the landing page. Safe to repeat.',
  inputShape: {
    release_id: releaseRef,
    action: z.enum(['update_landing_config', 'create_short_url']).describe('Which action.'),
    config: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Required for update_landing_config.'),
  },
  annotations: {},
  handler: (args, { client }) => {
    if (args.action === 'create_short_url') {
      return client.post('/releases/short-url', { release_id: args.release_id });
    }
    if (args.config === undefined) {
      return Promise.resolve({
        error: {
          code: 'INVALID_SELECTOR',
          message:
            "action 'update_landing_config' requires `config` — the landing-page configuration to set.",
          status: 0,
        },
      });
    }
    return client.put(`/releases/${args.release_id}/landing-config`, args.config);
  },
};

const addReviewIssueNote: ToolDef = {
  name: 'add_review_issue_note',
  toolset: 'releases',
  gate: 'safe_write',
  title: 'Add a note to a review issue',
  description:
    'Add a note to a release review issue — to explain a fix, add reviewer context, or give a written answer (code metadata.ai-disclosure-understated takes a note, never a document). Only if `allow_user_note` is true; else 422 ISSUE_NOTES_NOT_ALLOWED. Each call appends a note and cannot be deduplicated: after an unobserved call, compare get_release_review view issues (response_format detailed) with the notes seen before it, and do not resend if unsure. During a hold no read lists notes: the note is in only if the issue level changed to answered after the call. `review_issue_id` comes from get_release_review view issues (view quality_report during a hold).',
  inputShape: {
    review_issue_id: decimalId,
    note: z.string().describe('The note text, 10 to 2,000 characters.'),
  },
  annotations: {},
  handler: (args, { client }) =>
    client.post(`/review-issues/${args.review_issue_id}/notes`, { note: args.note }),
};

const REVIEW_DOCUMENT_EXTS = ['.pdf', '.jpg', '.jpeg', '.png'];
const REVIEW_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;

const uploadReviewDocument: ToolDef = {
  name: 'upload_review_document',
  toolset: 'releases',
  gate: 'full_write',
  title: 'Upload a review document',
  description:
    'Upload a PDF/JPG/PNG review document, max 20 MB. To answer a request, pass its review_issue_id and a type in its accepted_document_types: get_release_review view issues (view quality_report during a hold) shows both; view documents lists answerable_issues (requests an upload can answer now, scope), and a proof_documents_required refusal lists issue_ids and document_types for requests that view may omit. track_ids: the tracks the file covers, from the issue’s affected_tracks, never from another document’s track_ids; a request with scope track is refused without them; otherwise omit only when the file covers the whole release. Never drop review_issue_id to get an upload through. Without it: a general upload. During a hold an upload starts no new check and does not by itself clear a blocker. Retry with the same token, key, file and arguments; on 409 idempotency_key_processing, wait and retry (can take 15+ min). After 30 min, check view documents first. A changed file needs a new key.',
  inputShape: {
    release_id: z.number().int().positive(),
    file_path: z.string(),
    type: z.enum([
      'ai_statement',
      'rights_proof',
      'artist_authorization',
      'split_sheet',
      'remix_authorization',
    ]),
    review_issue_id: decimalId.optional(),
    track_ids: z.array(z.number().int().positive()).min(1).max(200).optional(),
    idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  },
  annotations: { destructiveHint: false },
  handler: async (args, { client }): Promise<ApiResult<unknown>> => {
    const ext = assertAllowedExtension(args.file_path as string, REVIEW_DOCUMENT_EXTS);
    if ('error' in ext) return { error: ext.error };
    // The device and inode at the checked path, taken now: core refuses to send a
    // different file if the path is replaced between this stat and its open.
    let identity: { dev: bigint; ino: bigint };
    try {
      const { dev, ino } = statSync(ext.realPath, { bigint: true });
      identity = { dev, ino };
    } catch (err) {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `Could not read file at ${ext.realPath}: ${err instanceof Error ? err.message : 'unknown error'}`,
          status: 0,
        },
      };
    }
    const extra: Record<string, string | string[]> = { type: String(args.type) };
    if (args.review_issue_id !== undefined) extra.review_issue_id = String(args.review_issue_id);
    if (Array.isArray(args.track_ids)) {
      // Sorted and deduplicated, so a retry under the same key sends the same request.
      extra.track_ids = [...new Set(args.track_ids as number[])].sort((a, b) => a - b).map(String);
    }
    const result = await client.postMultipart(
      `/releases/${args.release_id}/review-documents`,
      ext.realPath,
      'file',
      extra,
      {
        idempotency: true,
        idempotencyKey: args.idempotency_key as string,
        maxBytes: REVIEW_DOCUMENT_MAX_BYTES,
        expectIdentity: identity,
      },
    );
    return receiptOrOutcome(result, args.release_id as number);
  },
};

const DOCUMENT_LIST = 'get_release_review view documents';
const REVIEW_ISSUES = 'get_release_review view issues';

/** What an upload answered from an earlier one with the same key did, and what to read next. */
function replayNote(recordReturned: boolean): string {
  const opening = recordReturned
    ? 'The API returned the response it stored for an earlier upload with this idempotency_key: that upload was stored, and this one stored nothing new.'
    : 'An earlier upload with this idempotency_key was stored, but the API did not return its record; this upload stored nothing new.';
  return `${opening} The document may have changed or been removed since; look for it with ${DOCUMENT_LIST}. If it was sent to answer a request, read the request's state with ${REVIEW_ISSUES}: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new idempotency_key.`;
}

/** Whether an upload's response body is `{ data: { id } }`, a stored document's record. */
function hasDocumentId(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  const doc = (body as { data?: unknown }).data;
  if (doc === null || typeof doc !== 'object') return false;
  const id = (doc as { id?: unknown }).id;
  return (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id !== '');
}

/**
 * An upload succeeds only with a document id. A replay the API marks as stored
 * without its record becomes a receipt; any other success is an error. A success
 * answered from an earlier upload also says that this one stored nothing new.
 */
function receiptOrOutcome(result: MultipartResult<unknown>, releaseId: number): ApiResult<unknown> {
  if (!('data' in result)) return result;
  if (result.replayUnavailable !== true && hasDocumentId(result.data)) {
    if (result.replayed !== true) return result;
    return {
      data: {
        replayed: true,
        note: replayNote(true),
        data: (result.data as { data: unknown }).data,
      },
    };
  }
  if (result.replayUnavailable === true) {
    return {
      data: {
        stored: true,
        record_unavailable: true,
        release_id: releaseId,
        ...(result.replayed === true
          ? { replayed: true, note: replayNote(false) }
          : {
              note: `The upload was stored; the API did not return its record. List the release's documents with ${DOCUMENT_LIST}, and check the request's state before treating it as answered.`,
            }),
      },
    };
  }
  return {
    error: {
      code: 'UNKNOWN_OUTCOME',
      message: `The upload returned no document record, so its outcome is unknown. List the release's documents with ${DOCUMENT_LIST} before retrying.`,
      status: 0,
    },
  };
}

export const releaseTools: ToolDef[] = [
  getReleaseReview,
  getDeliveryQueue,
  getReleaseProfileProtection,
  getLandingConfig,
  listTrackLicenses,
  runReleaseChecks,
  manageReleaseLinks,
  addReviewIssueNote,
  uploadReviewDocument,
];
