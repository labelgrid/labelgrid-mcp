/**
 * Concise-mode field projection.
 *
 * Tools marked [proj] accept `response_format: 'concise' | 'detailed'`
 * (default concise). Concise mode projects the API response down to a per-tool
 * allowlist of high-signal fields so large payloads stop swamping the client's
 * context window; `'detailed'` bypasses projection and returns the verbatim
 * API response.
 *
 * The walk keeps, on every object: any key in the per-tool allowlist, ALWAYS
 * `id` and any key ending `_id`, and any key whose value is an object/array
 * (containers are what the walk traverses — this is what keeps pagination
 * envelopes like `{ data: [...] }` intact while their leaves are filtered).
 * Kept values are recursed into. A `"_projection": "concise"` marker is
 * appended at the TOP level only (when the top level is an object).
 *
 * Pagination fidelity: a subtree keyed exactly `meta` or `links` (at ANY depth)
 * is preserved VERBATIM — every field, unfiltered — so page counts, totals and
 * next/prev links always survive. Top-level primitive cursor keys
 * (`next_cursor`, `prev_cursor`, `cursor`) are likewise preserved so
 * cursor-paginated responses stay pageable under concise mode.
 *
 * Release review status: on a concise `get_catalog_item` / `search_catalog`
 * read of releases, each release row's own `customer_review` keeps its
 * documented fields ({@link RELEASE_REVIEW_FIELDS}), because
 * `post_approval_ask` is the only sign of an open request on an approved
 * release. The pick is scoped to release rows and to the listed fields: a
 * generic `state` key would also match a writer's address field, and copying
 * the whole subtree would pass fields nobody listed. A concise `get_catalog_item`
 * read of a release also keeps each of its own `dsp_configs` rows' switch,
 * reason code and genre detail.
 *
 * Projection is presentation-only — it never transforms values. The 400K
 * toToolResult cap stays as the backstop for anything projection cannot tame.
 */

import type { ApiResult } from '@labelgrid/core';

/** The shared allowlist for catalog entity reads (search_catalog / get_catalog_item). */
const CATALOG_FIELDS: readonly string[] = [
  'title',
  'name',
  'artist_name',
  'full_name',
  'first_name',
  'last_name',
  'display_credits',
  'status',
  'review_status',
  'preflight_hold',
  'locked',
  'locked_reason',
  'is_live',
  'barcode_number',
  'cat',
  'isrc',
  'release_date',
  'created_at',
  'updated_at',
  'email',
  'ipi',
  'pro',
];

/** Per-tool concise-mode field allowlists, keyed by tool name. */
export const CONCISE_ALLOWLISTS: Record<string, readonly string[]> = {
  search_catalog: CATALOG_FIELDS,
  get_catalog_item: CATALOG_FIELDS,
  get_release_review: [
    'code',
    'title',
    'severity',
    'status',
    'requires_feedback',
    'message',
    'created_at',
    'level',
    'custom_description',
    'verdict',
    'awaiting_explanation',
    'customer_reason',
    'allow_user_note',
    'is_blocking',
    'accepts_document',
    'accepted_document_types',
    'answer_only',
    'fix_submitted_awaiting_reverify',
    'author_role',
    'text',
    'submitted_at',
    'generated_at',
    'checks_in_progress',
    'stale',
    'hold',
    'review_status',
    'release_status',
    'name',
    'version',
  ],
  get_delivery_queue: [
    'state',
    'currently_live',
    'ever_submitted',
    'ever_delivered',
    'outlet',
    'operation',
    'queue_id',
    'updated_at',
    'error_code',
    'latest_success',
    'completed_at',
  ],
  query_artificial_streaming: [
    'dsp',
    'country',
    'quantity',
    'period',
    'date',
    'date_reported',
    'activity_date',
    'status',
    'severity',
    'isrc',
    'upc',
    'total_amount',
    'amount',
    'currency',
    'track_name',
    'artist_name',
    'album_name',
    'penalty_fee_suspended',
  ],
  query_financials: [
    'period',
    'status',
    'currency',
    'gross_usd',
    'credit_amount',
    'labelgrid_fee',
    'platform_fee_usd',
    'ugc_fee_usd',
    'labelgrid_rate',
    'labelgrid_ugc_rate',
    'net_usd',
    'amount',
    'total_due_usd',
    'invoice_number',
    'transaction_type',
    'scope',
    'date_paid',
    'created_at',
    'dsp',
    'dsp_name',
    'territory',
    'isrc',
    'report_type',
    'adjustment',
  ],
};

/** Subtrees whose entire contents are kept verbatim, at any depth. */
const VERBATIM_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['meta', 'links']);
/** Primitive cursor keys preserved at the TOP level only. */
const TOP_LEVEL_CURSOR_KEYS: ReadonlySet<string> = new Set([
  'next_cursor',
  'prev_cursor',
  'cursor',
]);

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object';
}

function projectValue(value: unknown, keep: ReadonlySet<string>, topLevel = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => projectValue(item, keep));
  }
  if (isContainer(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // Pagination envelopes: a `meta`/`links` subtree is kept verbatim, unfiltered.
      if (VERBATIM_ENVELOPE_KEYS.has(key)) {
        out[key] = item;
        continue;
      }
      // Top-level primitive cursor keys survive so pagination isn't lost.
      if (topLevel && TOP_LEVEL_CURSOR_KEYS.has(key) && !isContainer(item)) {
        out[key] = item;
        continue;
      }
      if (keep.has(key) || key === 'id' || key.endsWith('_id') || isContainer(item)) {
        out[key] = isContainer(item) ? projectValue(item, keep) : item;
      }
    }
    return out;
  }
  return value;
}

/**
 * Projects `value` down to the allowlisted fields (plus `id`/`*_id` and
 * container keys), appending the `_projection: 'concise'` marker at the top
 * level when the top level is an object.
 */
export function projectConcise(value: unknown, keep: readonly string[]): unknown {
  const keepSet = new Set(keep);
  const projected = projectValue(value, keepSet, true);
  if (isContainer(projected) && !Array.isArray(projected)) {
    return { ...projected, _projection: 'concise' };
  }
  return projected;
}

/**
 * Applies a [proj] tool's concise projection to a successful result. Errors
 * pass through untouched; `response_format: 'detailed'` bypasses projection
 * entirely (the verbatim API response); absent or `'concise'` projects.
 */
export function applyProjection(
  result: ApiResult<unknown>,
  toolName: string,
  responseFormat: unknown,
): ApiResult<unknown> {
  if (responseFormat === 'detailed') return result;
  if ('error' in result) return result;
  return { data: projectConcise(result.data, CONCISE_ALLOWLISTS[toolName] ?? []) };
}

/** The documented fields of a release's `customer_review`, kept in concise catalog reads. */
export const RELEASE_REVIEW_FIELDS = {
  customer_review: ['state', 'attention_owner', 'post_approval_ask'],
  post_approval_ask: ['issue_id', 'due_at', 'answered', 'message', 'revision', 'opened_at'],
} as const;

/** The documented fields of a release's `dsp_configs` rows, kept in a concise single-release read. */
const RELEASE_STORE_FIELDS = {
  dsp_configs: ['distro_outlet_id', 'enabled', 'last_ineligibility_reason_code'],
  ineligibility_detail: ['genre_id', 'genre_name'],
  suggested_genres: ['id', 'name'],
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A new object holding only the listed keys `value` has whose values are primitives or null. */
function pickPrimitives(
  value: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(value, key) && !isContainer(value[key])) out[key] = value[key];
  }
  return out;
}

/**
 * Reduces a release's `customer_review` to its documented fields. A null
 * `post_approval_ask` stays null, an object is reduced to its listed fields,
 * anything else is dropped.
 */
function pickCustomerReview(value: Record<string, unknown>): Record<string, unknown> {
  const out = pickPrimitives(
    value,
    RELEASE_REVIEW_FIELDS.customer_review.filter((key) => key !== 'post_approval_ask'),
  );
  const ask = value.post_approval_ask;
  if (ask === null) {
    out.post_approval_ask = null;
  } else if (isPlainObject(ask)) {
    out.post_approval_ask = pickPrimitives(ask, RELEASE_REVIEW_FIELDS.post_approval_ask);
  }
  return out;
}

/**
 * Reduces a release store row to its documented fields. A null
 * `ineligibility_detail` stays null, an object is reduced to its listed fields
 * and its `suggested_genres` list, anything else is dropped.
 */
function pickStoreRow(row: Record<string, unknown>): Record<string, unknown> {
  const out = pickPrimitives(row, RELEASE_STORE_FIELDS.dsp_configs);
  const detail = row.ineligibility_detail;
  if (detail === null) {
    out.ineligibility_detail = null;
  } else if (isPlainObject(detail)) {
    const picked = pickPrimitives(detail, RELEASE_STORE_FIELDS.ineligibility_detail);
    if (Array.isArray(detail.suggested_genres)) {
      picked.suggested_genres = detail.suggested_genres
        .filter(isPlainObject)
        .map((genre) => pickPrimitives(genre, RELEASE_STORE_FIELDS.suggested_genres));
    }
    out.ineligibility_detail = picked;
  }
  return out;
}

/**
 * {@link applyProjection} for the catalog reads, which also keeps the review
 * status of a release row: the top-level object (`get_catalog_item`) or each
 * element of the top-level `data` array (`search_catalog`). Only a row's OWN
 * plain-object `customer_review` is picked; nothing else in the payload, and
 * no other entity, is touched. A single release read also keeps each store
 * row's switch and reason; search rows do not, to keep a page within the
 * result limit.
 */
export function applyCatalogProjection(
  result: ApiResult<unknown>,
  toolName: string,
  entity: unknown,
  responseFormat: unknown,
): ApiResult<unknown> {
  const projected = applyProjection(result, toolName, responseFormat);
  if (responseFormat === 'detailed' || entity !== 'release') return projected;
  if (!('data' in result) || !('data' in projected)) return projected;
  const original = result.data;
  const out = projected.data;
  if (!isPlainObject(original) || !isPlainObject(out)) return projected;
  if (toolName === 'get_catalog_item') {
    keepReviewStatus(original, out);
    keepStoreRows(original, out);
  } else if (toolName === 'search_catalog') {
    if (Array.isArray(original.data) && Array.isArray(out.data)) {
      for (let i = 0; i < original.data.length; i++) {
        keepReviewStatus(original.data[i], out.data[i]);
      }
    }
  }
  return projected;
}

/** Sets the projected row's `customer_review` from the original row's own plain object. */
function keepReviewStatus(row: unknown, target: unknown): void {
  if (isPlainObject(row) && isPlainObject(target) && isPlainObject(row.customer_review)) {
    target.customer_review = pickCustomerReview(row.customer_review);
  }
}

/** Sets each projected store row from the original release row's own `dsp_configs` objects. */
function keepStoreRows(row: unknown, target: unknown): void {
  if (!isPlainObject(row) || !isPlainObject(target)) return;
  const rows = row.dsp_configs;
  const out = target.dsp_configs;
  if (!Array.isArray(rows) || !Array.isArray(out)) return;
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i];
    if (isPlainObject(item)) out[i] = pickStoreRow(item);
  }
}
