/**
 * Distribution toolset (full writes): the consequential actions that put a
 * release into the world or change immutable assets. Every tool here is gated
 * `full_write`, so it is neither registered nor callable unless the operator
 * has explicitly armed full writes (the flag AND the acknowledgment sentence).
 *
 * These wrap: finalized audio/artwork/motion-artwork uploads (via the
 * presigned-URL flow or multipart), license file management, the FINAL
 * distribute/takedown actions, the Preflight-QC confirm-review step, and
 * Beatport onboarding.
 */

import { statSync } from 'node:fs';
import {
  type ApiError,
  type ApiResult,
  DEFAULT_MULTIPART_MAX_BYTES,
  type FileIdentity,
  IDEMPOTENCY_KEY_PATTERN,
  assertAllowedExtension,
  uploadViaPresignedUrl,
} from '@labelgrid/core';
import { z } from 'zod';
import { type ToolDef, keyedPost } from './types.js';

/** Per-target upload extension allow-lists: an upload tool never reads an arbitrary file. */
const TRACK_UPLOAD_EXTS: Record<string, string[]> = {
  track_stereo: ['.wav', '.flac'],
  track_dolby: ['.wav'],
  track_lyrics: ['.lrc', '.txt'],
};
const MOTION_EXTS = ['.mp4', '.mov'];
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff'];
const LICENSE_EXTS = ['.pdf', '.jpg', '.jpeg', '.png'];
/** Documented API limit for track license uploads (OpenAPI: "Maximum size: 10MB."). */
const TRACK_LICENSE_MAX_BYTES = 10 * 1024 * 1024;

function statFileIdentity(filePath: string): { identity: FileIdentity } | { error: ApiError } {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `Could not read file at ${filePath}: not a regular file.`,
          status: 0,
        },
      };
    }
    return { identity: { dev: st.dev, ino: st.ino } };
  } catch (err) {
    return {
      error: {
        code: 'FILE_NOT_FOUND',
        message: `Could not read file at ${filePath}: ${err instanceof Error ? err.message : 'unknown error'}`,
        status: 0,
      },
    };
  }
}

/** target → the API's track fileType path segment. */
const TRACK_FILE_TYPES: Record<string, string> = {
  track_stereo: 'stereo',
  track_dolby: 'dolby',
  track_lyrics: 'lyrics',
};

/** target → the API's release motion-artwork assetType path segment. */
const MOTION_ASSET_TYPES: Record<string, string> = {
  release_motion_square: 'square',
  release_motion_tall: 'tall',
};

const releaseId = z.number().int().positive().describe('The release id.');

/** Optional caller-supplied idempotency key, plumbed to the Idempotency-Key header. */
const idempotencyKey = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN)
  .optional()
  .describe(
    'Deduplicated by the server for 24h — reuse the SAME key when retrying a call whose outcome you did not observe.',
  );

/** Optional license metadata shared by the license upload/update actions. */
const licenseMeta = {
  license_id: z.string().optional().describe('The license/clearance reference number, if any.'),
  license_provider: z
    .enum(['licensing_agency', 'direct_from_publisher'])
    .optional()
    .describe('Where the license came from.'),
  license_provider_name: z.string().optional(),
  original_track_link: z.string().optional().describe('URL to the source track.'),
} as const;

/** Collects the defined license metadata fields into a string map for multipart. */
function licenseExtra(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    'type',
    'license_id',
    'license_provider',
    'license_provider_name',
    'original_track_link',
  ]) {
    const v = args[key];
    if (v !== undefined && v !== null) out[key] = String(v);
  }
  return out;
}

const uploadAsset: ToolDef = {
  name: 'upload_asset',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Upload a release/track asset',
  description:
    'Upload a finalized track or release asset from a local file. ' +
    '`track_stereo` (WAV/FLAC), `track_dolby` (Dolby Atmos WAV) and `track_lyrics` (LRC) process asynchronously — check state with get_asset (mode info). ' +
    '`release_cover_art` uploads or replaces the static cover art image. ' +
    '`release_motion_square`/`release_motion_tall` upload the animated cover (motion artwork) video, also asynchronous. ' +
    'All assets become immutable once the release is distributed.',
  inputShape: {
    target: z
      .enum([
        'track_stereo',
        'track_dolby',
        'track_lyrics',
        'release_cover_art',
        'release_motion_square',
        'release_motion_tall',
      ])
      .describe('Which asset to upload.'),
    id: z.number().int().positive().describe('The track or release id, per `target`.'),
    file_path: z.string().describe('Local path to the file to upload.'),
  },
  annotations: {},
  handler: async (args, { client }): Promise<ApiResult<unknown>> => {
    const target = args.target as string;
    const filePath = args.file_path as string;
    if (target in TRACK_FILE_TYPES) {
      const ext = assertAllowedExtension(filePath, TRACK_UPLOAD_EXTS[target]);
      if ('error' in ext) return { error: ext.error };
      const fileType = TRACK_FILE_TYPES[target];
      return uploadViaPresignedUrl(client, {
        uploadUrlPath: `/tracks/${args.id}/files/${fileType}/upload-url`,
        commitPath: `/tracks/${args.id}/files/${fileType}`,
        filePath: ext.realPath,
      });
    }
    if (target === 'release_cover_art') {
      const ext = assertAllowedExtension(filePath, IMAGE_EXTS);
      if ('error' in ext) return { error: ext.error };
      const id = statFileIdentity(ext.realPath);
      if ('error' in id) return { error: id.error };
      return client.postMultipart(`/releases/${args.id}/photo`, ext.realPath, 'file', undefined, {
        maxBytes: DEFAULT_MULTIPART_MAX_BYTES,
        expectIdentity: id.identity,
      });
    }
    const ext = assertAllowedExtension(filePath, MOTION_EXTS);
    if ('error' in ext) return { error: ext.error };
    const assetType = MOTION_ASSET_TYPES[target];
    return uploadViaPresignedUrl(client, {
      uploadUrlPath: `/releases/${args.id}/files/${assetType}/upload-url`,
      commitPath: `/releases/${args.id}/files/${assetType}`,
      filePath: ext.realPath,
    });
  },
};

const deleteAsset: ToolDef = {
  name: 'delete_asset',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Delete a release/track asset',
  description:
    'Delete a track asset (track_*) or an animated cover / motion artwork video (release_motion_*). Allowed only while the parent release is an editable draft. Cover art cannot be deleted.',
  inputShape: {
    target: z
      .enum([
        'track_stereo',
        'track_dolby',
        'track_lyrics',
        'release_motion_square',
        'release_motion_tall',
      ])
      .describe('Which asset to delete.'),
    id: z
      .number()
      .int()
      .positive()
      .describe('The track id (track_*) or release id (release_motion_*).'),
  },
  annotations: { destructiveHint: true },
  handler: (args, { client }) => {
    const target = args.target as string;
    if (target in TRACK_FILE_TYPES) {
      return client.delete(`/tracks/${args.id}/files/${TRACK_FILE_TYPES[target]}`);
    }
    return client.delete(`/releases/${args.id}/files/${MOTION_ASSET_TYPES[target]}`);
  },
};

const manageTrackLicense: ToolDef = {
  name: 'manage_track_license',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Manage a track license',
  description:
    'Manage license documents on a track (cover or cleared sample). ' +
    '`upload` attaches a new license — `file_path` and `type` (cover/sample) required; a cover also needs `original_track_link`, and a track holds one cover: if the upload is refused because one exists, read list_track_licenses and use `update` only to replace that file. ' +
    '`update` replaces the file and/or metadata — `track_license_id` (from list_track_licenses) and `file_path` required. ' +
    '`delete` permanently removes a license and its file — `track_license_id` required; cannot be undone. ' +
    'Immutability-governed once the release is live.',
  inputShape: {
    action: z.enum(['upload', 'update', 'delete']).describe('Which license action.'),
    track_id: z.number().int().positive().describe('The track id.'),
    track_license_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Required for update/delete.'),
    file_path: z
      .string()
      .optional()
      .describe('Local path to the license file. Required for upload/update.'),
    type: z.enum(['cover', 'sample']).optional().describe('Kind of license (upload).'),
    ...licenseMeta,
  },
  annotations: { destructiveHint: true },
  handler: async (args, { client }): Promise<ApiResult<unknown>> => {
    const action = args.action as string;
    if ((action === 'update' || action === 'delete') && args.track_license_id === undefined) {
      return {
        error: {
          code: 'INVALID_SELECTOR',
          message: `action '${action}' requires \`track_license_id\` — the license to act on (from list_track_licenses).`,
          status: 0,
        },
      };
    }
    if (action === 'delete') {
      return client.delete(`/tracks/${args.track_id}/licenses/${args.track_license_id}`);
    }
    if (args.file_path === undefined) {
      return {
        error: {
          code: 'INVALID_SELECTOR',
          message: `action '${action}' requires \`file_path\` — the local license file to submit.`,
          status: 0,
        },
      };
    }
    const ext = assertAllowedExtension(args.file_path as string, LICENSE_EXTS);
    if ('error' in ext) return { error: ext.error };
    const id = statFileIdentity(ext.realPath);
    if ('error' in id) return { error: id.error };
    const path =
      action === 'upload'
        ? `/tracks/${args.track_id}/licenses`
        : `/tracks/${args.track_id}/licenses/${args.track_license_id}`;
    return client.postMultipart(path, ext.realPath, 'file', licenseExtra(args), {
      maxBytes: TRACK_LICENSE_MAX_BYTES,
      expectIdentity: id.identity,
    });
  },
};

const distributeRelease: ToolDef = {
  name: 'distribute_release',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Distribute a release',
  description:
    'Submit a release to the stores/outlets — the FINAL action that sends it out; run_release_checks (check validate) should pass first. The server enforces the account’s weekly submission limit. Reuse the SAME idempotency_key when retrying an unobserved call; without one each call is a new submission. A 422 proof_documents_required carries sendback_at (latest send-back) and requirements, one per request code: {code, issue_code, issue_ids, missing, document_types, insufficient_reasons}. issue_code (may be absent) matches code in view issues. insufficient_reasons (may be absent or empty): why sent files did not count; if any, check verdicts in view documents and upload a corrected file under a new idempotency_key. Reasons also count track licenses (no read shows their verdict) and copies of an insufficient file: if no document on that request’s tracks or whole_release is insufficient, ask for a corrected file; replace a license (manage_track_license action update) only if missing lists track_license. For each, add new proof covering every track the request is about (affected_tracks of each issue in get_release_review view issues; if none are listed, ask, do not guess): upload_review_document with review_issue_id from issue_ids, a type from document_types (empty: no document answers it) and track_ids of the tracks the file covers, or, if missing lists track_license, manage_track_license on each such track. Branch on error code and requirements, not message.',
  inputShape: { release_id: releaseId, idempotency_key: idempotencyKey },
  annotations: { destructiveHint: true },
  handler: (args, { client }) =>
    keyedPost(
      client,
      `/releases/${args.release_id}/distribute`,
      undefined,
      args.idempotency_key as string | undefined,
      `An earlier distribute call for this release with this idempotency_key succeeded, and this call submitted nothing new. data is the response to that earlier call, or null when no copy was kept. The release may have changed since, for example been sent back: read its review_status and preflight_hold with get_catalog_item (entity release, id ${args.release_id}). Do not repeat the call with a new key only because of this answer: a new idempotency_key makes a new submission.`,
    ),
};

const takedownRelease: ToolDef = {
  name: 'takedown_release',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Take down a release',
  description:
    'Take a release down from ALL outlets/stores — a final action that removes it everywhere it was delivered. Re-distribution is a fresh submission.',
  inputShape: { release_id: releaseId },
  annotations: { destructiveHint: true },
  handler: (args, { client }) => client.post(`/releases/${args.release_id}/takedown-all`),
};

const confirmReview: ToolDef = {
  name: 'confirm_review',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Confirm a held release into review',
  description:
    "Confirm a release Preflight QC placed on hold, moving it into distribution review, after reviewing the quality report and accepting the release as-is. blocking_issues_open lists each blocker's id and code: find it by id in get_release_review view quality_report; answer with a note only if its requires_feedback and allow_user_note are both true, else fix it, run refresh_quality_report (refused: stop), then read the report detailed (hold false: stop) until checks_in_progress and stale are false and match the blocker by code (its id can change; none with that code: cleared). Re-read before retrying; stop if still blocking. A document (accepts_document true) does not by itself clear a blocker. Safe to repeat.",
  inputShape: { release_id: releaseId },
  annotations: { destructiveHint: true, idempotentHint: true },
  handler: (args, { client }) => client.post(`/releases/${args.release_id}/confirm-review`),
};

const enableBeatport: ToolDef = {
  name: 'enable_beatport',
  toolset: 'distribution',
  gate: 'full_write',
  title: 'Request Beatport onboarding for a label',
  description:
    'Request Beatport onboarding for a label. Declined or canceled requests can be submitted again; pending requests and verified labels do not start another request. Confirm the label is correct first.',
  inputShape: {
    label_id: z.number().int().positive().describe('The label id.'),
    is_label_listed_on_beatport: z.boolean(),
    record_label_name: z.string().optional().describe('Name on Beatport; required if listed.'),
    beatport_genres: z.array(z.string().trim().min(1)).min(1).describe('Beatport genre names.'),
    release_link: z.string().optional(),
    associated_artists: z.string().optional().describe('Required if the label has no releases.'),
    release_schedule: z.string().optional(),
  },
  annotations: { destructiveHint: true },
  handler: (args, { client }) => {
    const name = typeof args.record_label_name === 'string' ? args.record_label_name.trim() : '';
    if (args.is_label_listed_on_beatport === true && name === '') {
      return Promise.resolve({
        error: {
          code: 'INVALID_SELECTOR',
          message: 'record_label_name is required when is_label_listed_on_beatport is true.',
          status: 0,
        },
      });
    }
    return client.post(`/labels/${args.label_id}/enable-beatport`, {
      is_label_listed_on_beatport: args.is_label_listed_on_beatport,
      record_label_name: name === '' ? undefined : name,
      beatport_genres: args.beatport_genres,
      release_link: args.release_link,
      associated_artists: args.associated_artists,
      release_schedule: args.release_schedule,
    });
  },
};

export const distributionTools: ToolDef[] = [
  uploadAsset,
  deleteAsset,
  manageTrackLicense,
  distributeRelease,
  takedownRelease,
  confirmReview,
  enableBeatport,
];
