/**
 * The endpoint-coverage manifest, consumed by the API-coverage drift check.
 *
 * `COVERAGE` maps every public endpoint (method + path) this server exposes as a
 * tool to that tool's name. `EXCLUDED` lists public endpoints deliberately not
 * exposed in v1, each with a short customer-appropriate reason. `PENDING_DOCS`
 * lists tool endpoints whose reference documentation is still being generated
 * (the drift check tolerates their absence from the API document snapshot).
 *
 * The drift check fails when the live API document contains a path+method that
 * is neither covered nor excluded — the signal to add a tool (or an exclusion)
 * in the same cycle the API grows.
 *
 * Keys use the API document's exact path templates (e.g. `{release}`) and an
 * uppercase method followed by a single space.
 */

export const COVERAGE: Record<string, string> = {
  // account
  'GET /me': 'get_account',
  'GET /rate-limit': 'get_rate_limit',
  'DELETE /tokens/current': 'revoke_api_token',
  'DELETE /tokens/{tokenId}': 'revoke_api_token',
  // reference
  'GET /genres': 'list_reference_data',
  'GET /genre-categories': 'list_reference_data',
  'GET /languages': 'list_reference_data',
  'GET /contributor-roles': 'list_reference_data',
  'GET /instruments': 'list_reference_data',
  'GET /distro-outlets': 'list_reference_data',
  'GET /territories': 'list_reference_data',
  // insights
  'GET /analytics/summary': 'get_analytics',
  'GET /analytics/availability': 'get_analytics_availability',
  'GET /analytics/leaderboards': 'get_analytics_rankings',
  'GET /analytics/placements': 'get_analytics_rankings',
  // catalog reads
  'GET /labels': 'search_catalog',
  'GET /labels/{label}': 'get_catalog_item',
  'GET /artists': 'search_catalog',
  'GET /artists/{artist}': 'get_catalog_item',
  'GET /writers': 'search_catalog',
  'GET /writers/{writer}': 'get_catalog_item',
  'GET /publishers': 'search_catalog',
  'GET /publishers/{publisher}': 'get_catalog_item',
  'GET /releases': 'search_catalog',
  'GET /releases/{release}': 'get_catalog_item',
  'GET /tracks': 'search_catalog',
  'GET /tracks/{track}': 'get_catalog_item',
  // asset reads
  'GET /tracks/{track}/files/{fileType}': 'get_asset',
  'GET /tracks/{track}/licenses': 'list_track_licenses',
  'GET /tracks/{track}/licenses/{trackLicense}': 'list_track_licenses',
  'GET /releases/{release}/files/{assetType}': 'get_asset',
  // release review reads
  'GET /review-issues': 'get_release_review',
  'GET /issue-definitions': 'list_reference_data',
  'GET /releases/{release}/quality-report': 'get_release_review',
  'GET /stream-radar/flags': 'query_artificial_streaming',
  'GET /stream-radar/flags/{streamRadarFlag}': 'query_artificial_streaming',
  // delivery
  'GET /releases/{releaseId}/delivery-status': 'get_delivery_queue',
  'GET /releases/{release}/profile-protection': 'get_release_profile_protection',
  'GET /releases/{release}/landing-config': 'get_landing_config',
  // finance
  'GET /statements': 'query_financials',
  'GET /statements/{invoiceNumber}': 'query_financials',
  'GET /statements/{invoiceNumber}/csv': 'download_statement',
  'GET /statements/export/csv': 'download_statement',
  'GET /statements/{invoiceNumber}/invoice': 'download_statement',
  'GET /transactions': 'query_financials',
  'GET /royalties/breakdown': 'query_financials',
  'GET /royalties/artificial-streams': 'query_artificial_streaming',
  'GET /artificial-streaming-fee/{period}': 'query_artificial_streaming',
  // artist royalties
  'GET /artist-royalties/accounts': 'query_artist_royalties',
  'GET /artist-royalties/accounts/{account}': 'query_artist_royalties',
  'GET /artist-royalties/statements': 'query_artist_royalties',
  'GET /artist-royalties/accounts/{account}/statements/{period}': 'query_artist_royalties',
  'GET /artist-royalties/accounts/{account}/statements/{period}/pdf': 'download_statement',
  'GET /artist-royalties/accounts/{account}/transactions': 'query_artist_royalties',
  'GET /artist-royalties/expenses': 'query_artist_royalties',
  'GET /artist-royalties/expenses/{expense}': 'query_artist_royalties',
  'POST /artist-royalties/expenses': 'manage_artist_expense',
  // One tool per operation: the PATCH is listed under the tool that edits;
  // commit_artist_expense sends it with `commit` alone, checked through FIXED_PAYLOADS.
  'PATCH /artist-royalties/expenses/{expense}': 'manage_artist_expense',
  'DELETE /artist-royalties/expenses/{expense}': 'manage_artist_expense',
  // webhooks
  'GET /webhooks': 'list_webhooks',
  'POST /webhooks': 'manage_webhook',
  'GET /webhooks/event-types': 'list_reference_data',
  'GET /webhooks/{webhook}': 'list_webhooks',
  'PATCH /webhooks/{webhook}': 'manage_webhook',
  'DELETE /webhooks/{webhook}': 'manage_webhook',
  'GET /webhooks/{webhook}/logs': 'list_webhooks',
  'POST /webhooks/{webhook}/regenerate-secret': 'manage_webhook',
  'POST /webhooks/{webhook}/test': 'manage_webhook',
  // catalog writes
  'POST /labels': 'create_catalog_item',
  'PATCH /labels/{label}': 'update_catalog_item',
  'DELETE /labels/{label}': 'delete_catalog_item',
  'POST /labels/{label}/images/{imageType}': 'upload_image',
  'POST /artists': 'create_catalog_item',
  'PATCH /artists/{artist}': 'update_catalog_item',
  'DELETE /artists/{artist}': 'delete_catalog_item',
  'POST /artists/{artist}/photo': 'upload_image',
  'POST /writers': 'create_catalog_item',
  'PATCH /writers/{writer}': 'update_catalog_item',
  'DELETE /writers/{writer}': 'delete_catalog_item',
  'POST /publishers': 'create_catalog_item',
  'PATCH /publishers/{publisher}': 'update_catalog_item',
  'DELETE /publishers/{publisher}': 'delete_catalog_item',
  // release/track draft writes
  'POST /releases': 'create_catalog_item',
  'PATCH /releases/{release}': 'update_catalog_item',
  'DELETE /releases/{release}': 'delete_catalog_item',
  'POST /tracks': 'create_catalog_item',
  'PATCH /tracks/{track}': 'update_catalog_item',
  'DELETE /tracks/{track}': 'delete_catalog_item',
  'POST /releases/{release}/validate': 'run_release_checks',
  'POST /releases/{release}/quality-report/refresh': 'run_release_checks',
  'PUT /releases/{release}/landing-config': 'manage_release_links',
  'POST /releases/short-url': 'manage_release_links',
  'POST /review-issues/{reviewReleaseIssue}/notes': 'add_review_issue_note',
  // review documents
  'GET /releases/{release}/review-documents': 'get_release_review',
  'GET /releases/{release}/review-documents/{reviewDocument}/download': 'get_release_review',
  'POST /releases/{release}/review-documents': 'upload_review_document',
  // full writes (distribution)
  'POST /tracks/{track}/files/{fileType}/upload-url': 'upload_asset',
  'PUT /tracks/{track}/files/{fileType}': 'upload_asset',
  'DELETE /tracks/{track}/files/{fileType}': 'delete_asset',
  'POST /releases/{release}/files/{assetType}/upload-url': 'upload_asset',
  'PUT /releases/{release}/files/{assetType}': 'upload_asset',
  'DELETE /releases/{release}/files/{assetType}': 'delete_asset',
  'POST /tracks/{track}/licenses': 'manage_track_license',
  'POST /tracks/{track}/licenses/{trackLicense}': 'manage_track_license',
  'DELETE /tracks/{track}/licenses/{trackLicense}': 'manage_track_license',
  'POST /releases/{release}/photo': 'upload_asset',
  'POST /releases/{release}/distribute': 'distribute_release',
  'POST /releases/{release}/takedown-all': 'takedown_release',
  'POST /releases/{release}/confirm-review': 'confirm_review',
  'POST /labels/{label}/enable-beatport': 'enable_beatport',
};

export const EXCLUDED: Record<string, string> = {
  // The per-metric analytics endpoints are all served by get_analytics.
  'GET /analytics/streams': 'served by get_analytics (summary)',
  'GET /analytics/listeners': 'served by get_analytics (summary)',
  'GET /analytics/saves': 'served by get_analytics (summary)',
  'GET /analytics/skips': 'served by get_analytics (summary)',
  'GET /analytics/shares': 'served by get_analytics (summary)',
  'GET /analytics/completion-rate': 'served by get_analytics (summary)',
  'GET /analytics/lyrics-view-rate': 'served by get_analytics (summary)',
  'GET /analytics/canvas-view-rate': 'served by get_analytics (summary)',
  'GET /analytics/device-split': 'served by get_analytics (summary)',
  'GET /analytics/source-split': 'served by get_analytics (summary)',
  'GET /analytics/saves-by-tier': 'served by get_analytics (summary)',
  'GET /analytics/streams-by-country': 'served by get_analytics (summary)',
  'GET /analytics/streams-by-gender': 'served by get_analytics (summary)',
  'GET /analytics/streams-by-age': 'served by get_analytics (summary)',
  'GET /analytics/shares-by-country': 'served by get_analytics (summary)',
  // The same rows as the per-account list; compared through SERVED_BY.
  'GET /artist-royalties/transactions': 'served by query_artist_royalties (view transactions)',
  // Alternate/adjacent surfaces intentionally not exposed in v1.
  'GET /artist-royalties/accounts/{account}/statements/periods':
    'not added to deprecated standalone MCP (sunsets March 1, 2027); use hosted MCP or public API',
  'GET /analytics/landing-pages/releases/{release}': 'landing-page analytics — not exposed in v1',
  'GET /analytics/landing-pages/labels/{label}': 'landing-page analytics — not exposed in v1',
  'GET /queues/distro':
    'raw queue history — use the canonical release delivery status projection instead',
  'PATCH /releases/{release}/landing-config':
    'the same operation as PUT, served by manage_release_links (action update_landing_config)',
  'POST /releases/{release}/withdraw-review': 'withdraw-review flow — not exposed in v1',
  'GET /resolve/label/{labelSlug}': 'label-website resolution — not exposed in v1',
  'GET /site-settings/{label}': 'label-website settings — not exposed in v1',
  'GET /site-settings/links/{label}': 'label-website settings — not exposed in v1',
  'GET /tracks/{track}/file-upload-attempts/{uploadAttempt}':
    'per-upload audio processing status — not exposed in v1',
  'GET /tracks/{track}/licenses/{trackLicense}/download':
    'license file download — not exposed in v1',
  'GET /transactions/csv': 'transaction CSV export — not exposed in v1',
};

/**
 * Excluded endpoints served by a covered one, keyed by the excluded endpoint.
 * The drift check compares the two: every input of the excluded endpoint must
 * be an input of `op` with the same constraints (a `selectors` input is taken
 * by `op` under the mapped name), their `200` JSON response schemas must be
 * equal, each parameter both take must be sent the same way (`required`,
 * `style`, `explode`, and `content` when a parameter is given as one), and
 * `reviewed` pins a digest of both input lists with
 * those, so any change to either, the same change to both included, reopens
 * the entry.
 */
export const SERVED_BY: Record<
  string,
  { op: string; selectors?: Record<string, string>; reviewed: string }
> = {
  // Reviewed: the transactions view sends `filter[start_date]`,
  // `filter[end_date]`, `page` and `per_page`, and selects the account by path.
  'GET /artist-royalties/transactions': {
    op: 'GET /artist-royalties/accounts/{account}/transactions',
    selectors: { 'query:account_id': 'path:account' },
    reviewed: 'sha256:2362b49424c21d37',
  },
};

/**
 * Values a tool always sends as is. The drift check fails when the operation
 * no longer takes the input, or no longer types it as stated, or the request
 * body requires a property the tool's entries do not send, or carries a rule
 * the check does not read, or the tool is not registered.
 */
export const FIXED_PAYLOADS: Array<{ op: string; tool: string; input: string; type: string }> = [
  {
    op: 'PATCH /artist-royalties/expenses/{expense}',
    tool: 'commit_artist_expense',
    input: 'body(application/json):commit',
    type: 'boolean',
  },
];

export const PENDING_DOCS: Record<string, string> = {
  'GET /account': 'get_account',
  'GET /analytics/availability': 'get_analytics_availability',
  'GET /releases/{releaseId}/delivery-status': 'get_delivery_queue',
  'GET /releases/{release}/profile-protection': 'get_release_profile_protection',
  'GET /tracks/{track}/files/{assetType}/download-url': 'get_asset',
};

/**
 * Constraint drift manifest, read by the API-coverage drift check
 * (scripts/check-api-coverage.mjs → scripts/lib/constraint-drift.mjs).
 *
 * A binding ties an API input of a covered operation to the tool field that
 * supplies it, and names the constraints (`expect`) both sides must carry and
 * agree on. An input is `<in>:<name>` (`query:metrics[]`) or
 * `body(<media type>):<property path>`; `wire` repeats the API input name the
 * tool's handler sends. `toolOnly` lists values the tool accepts that the API
 * normalises before validating. `apiNull` says why a tool does not offer the null
 * its API input accepts; it covers null alone, and fails once the API refuses
 * null or the tool offers it. `toolLimits` declares a tool-side bound the API
 * document does not carry, with the value it was reviewed at: the check lists
 * it while the tool still sets that value and fails when the value changes. For
 * `items`, the value is the constraint set of the array items
 * (`{ minimum: 1 }`).
 */
export interface ToolLimit {
  value: number | Record<string, unknown>;
  reason: string;
}

export interface ConstraintBinding {
  op: string;
  input: string;
  tool: string;
  field: string;
  wire: string;
  expect: Array<
    | 'enum'
    | 'minimum'
    | 'maximum'
    | 'exclusiveMinimum'
    | 'exclusiveMaximum'
    | 'minItems'
    | 'maxItems'
  >;
  toolOnly?: string[];
  apiNull?: string;
  toolLimits?: Record<string, ToolLimit>;
}

/** `APPLE_MUSIC` is accepted as an alias and normalised to `ITUNES` before validation. */
const PLATFORM_ALIAS = ['APPLE_MUSIC'];

const analyticsFilters = (op: string, tool: string): ConstraintBinding[] => [
  {
    op,
    input: 'query:filter[platform]',
    tool,
    field: 'platform',
    wire: 'filter[platform]',
    expect: ['enum'],
    toolOnly: PLATFORM_ALIAS,
  },
  {
    op,
    input: 'query:filter[ugc_platform]',
    tool,
    field: 'ugc_platform',
    wire: 'filter[ugc_platform]',
    expect: ['enum'],
  },
];

export const CONSTRAINT_BINDINGS: ConstraintBinding[] = [
  {
    op: 'GET /analytics/summary',
    input: 'query:metrics[]',
    tool: 'get_analytics',
    field: 'metrics',
    wire: 'metrics[]',
    expect: ['enum', 'minItems', 'maxItems'],
  },
  ...analyticsFilters('GET /analytics/summary', 'get_analytics'),
  ...analyticsFilters('GET /analytics/leaderboards', 'get_analytics_rankings'),
  ...analyticsFilters('GET /analytics/placements', 'get_analytics_rankings'),
  {
    op: 'GET /analytics/leaderboards',
    input: 'query:type',
    tool: 'get_analytics_rankings',
    field: 'type',
    wire: 'type',
    expect: ['enum'],
  },
  {
    op: 'GET /analytics/leaderboards',
    input: 'query:limit',
    tool: 'get_analytics_rankings',
    field: 'limit',
    wire: 'limit',
    expect: ['minimum', 'maximum'],
  },
  {
    op: 'GET /analytics/placements',
    input: 'query:limit',
    tool: 'get_analytics_rankings',
    field: 'limit',
    wire: 'limit',
    expect: ['minimum', 'maximum'],
  },
  {
    op: 'GET /analytics/summary',
    input: 'query:filter[release_id]',
    tool: 'get_analytics',
    field: 'release_id',
    wire: 'filter[release_id]',
    expect: ['minimum'],
  },
  ...['GET /analytics/leaderboards', 'GET /analytics/placements'].flatMap(
    (op): ConstraintBinding[] => [
      {
        op,
        input: 'query:filter[release_id]',
        tool: 'get_analytics_rankings',
        field: 'release_id',
        wire: 'filter[release_id]',
        expect: ['minimum'],
      },
      {
        op,
        input: 'query:filter[label_id]',
        tool: 'get_analytics_rankings',
        field: 'label_id',
        wire: 'filter[label_id]',
        expect: ['minimum'],
      },
    ],
  ),
  {
    op: 'GET /stream-radar/flags',
    input: 'query:page',
    tool: 'query_artificial_streaming',
    field: 'page',
    wire: 'page',
    expect: ['minimum'],
  },
  {
    op: 'POST /tracks/{track}/licenses',
    input: 'body(multipart/form-data):type',
    tool: 'manage_track_license',
    field: 'type',
    wire: 'type',
    expect: ['enum'],
  },
  {
    op: 'POST /tracks/{track}/licenses',
    input: 'body(multipart/form-data):license_provider',
    tool: 'manage_track_license',
    field: 'license_provider',
    wire: 'license_provider',
    expect: ['enum'],
    apiNull: 'on create, null stores the same as leaving the field out',
  },
  {
    op: 'POST /tracks/{track}/licenses/{trackLicense}',
    input: 'body(multipart/form-data):license_provider',
    tool: 'manage_track_license',
    field: 'license_provider',
    wire: 'license_provider',
    expect: ['enum'],
    apiNull: 'on update, null keeps the stored value, the same as leaving the field out',
  },
  {
    op: 'POST /labels/{label}/enable-beatport',
    input: 'body(application/json):beatport_genres',
    tool: 'enable_beatport',
    field: 'beatport_genres',
    wire: 'beatport_genres',
    expect: ['minItems'],
  },
  {
    op: 'POST /releases/{release}/review-documents',
    input: 'body(multipart/form-data):type',
    tool: 'upload_review_document',
    field: 'type',
    wire: 'type',
    expect: ['enum'],
  },
  {
    op: 'POST /releases/{release}/review-documents',
    input: 'body(multipart/form-data):track_ids',
    tool: 'upload_review_document',
    field: 'track_ids',
    wire: 'track_ids',
    expect: ['maxItems'],
    toolLimits: {
      minItems: { value: 1, reason: 'an empty list is refused locally; omit track_ids instead' },
      items: { value: { minimum: 1 }, reason: 'track ids are positive integers' },
    },
  },
  ...[
    'GET /artist-royalties/accounts',
    'GET /artist-royalties/expenses',
    'GET /artist-royalties/statements',
    'GET /artist-royalties/accounts/{account}/transactions',
  ].flatMap((op): ConstraintBinding[] => [
    {
      op,
      input: 'query:page',
      tool: 'query_artist_royalties',
      field: 'page',
      wire: 'page',
      expect: ['minimum'],
    },
    {
      op,
      input: 'query:per_page',
      tool: 'query_artist_royalties',
      field: 'per_page',
      wire: 'per_page',
      expect: ['minimum', 'maximum'],
    },
  ]),
  {
    op: 'GET /artist-royalties/expenses',
    input: 'query:filter[committed_status]',
    tool: 'query_artist_royalties',
    field: 'committed_status',
    wire: 'filter[committed_status]',
    expect: ['enum'],
    apiNull: 'null applies no filter, the same as leaving it out',
  },
  {
    op: 'POST /artist-royalties/expenses',
    input: 'body(application/json):category',
    tool: 'manage_artist_expense',
    field: 'category',
    wire: 'category',
    expect: ['enum'],
  },
  {
    op: 'POST /artist-royalties/expenses',
    input: 'body(application/json):amount',
    tool: 'manage_artist_expense',
    field: 'amount',
    wire: 'amount',
    expect: ['minimum', 'maximum'],
  },
  ...['POST /artist-royalties/expenses', 'PATCH /artist-royalties/expenses/{expense}'].map(
    (op): ConstraintBinding => ({
      op,
      input: 'body(application/json):artist_split_percentage',
      tool: 'manage_artist_expense',
      field: 'artist_split_percentage',
      wire: 'artist_split_percentage',
      expect: ['minimum', 'maximum'],
    }),
  ),
];

/**
 * API inputs with a constraint that no tool field pins, keyed `<op> <input>`.
 * `reviewed` is a digest of the API constraint as last reviewed. An input that is
 * a union with an enum in it (known values or any text) takes `reviewedShape`
 * instead: a digest of every branch, its types and its values. `reviewedTool`
 * is a digest of the tool side: the forwarded field's whole schema shape, or,
 * for a `not-sent` input, the tool's sorted field paths at every depth (a new
 * field may start sending it). A change on either side fails the check, which prints
 * the new digest, until the entry is reviewed again.
 * `node scripts/check-api-coverage.mjs --report-unaccounted` lists the inputs
 * that have no entry yet.
 */
export const CONSTRAINT_UNPINNED: Record<
  string,
  {
    tool: string;
    field?: string;
    mode: 'forwarded' | 'not-sent';
    reviewed?: string;
    reviewedShape?: string;
    reviewedTool: string;
    reason: string;
  }
> = {
  'GET /analytics/summary query:limit': {
    tool: 'get_analytics',
    field: 'limit',
    mode: 'forwarded',
    reviewed: 'sha256:e124f13a75b1a367',
    reviewedTool: 'sha256:99ec9034ff69cd5e',
    reason: 'the tool does not cap `limit`; the API refuses a larger value',
  },
  'GET /analytics/summary query:filter[label_id]': {
    tool: 'get_analytics',
    mode: 'not-sent',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:ec639a773fb855e8',
    reason: 'the summary tool sends no label filter',
  },
  'GET /artist-royalties/statements query:filter[type]': {
    tool: 'query_artist_royalties',
    mode: 'not-sent',
    reviewed: 'sha256:fa8bce027408cb1f',
    reviewedTool: 'sha256:a9b93e3fdd559acc',
    reason:
      'no caller field sends it: the statements view sends month or quarter from the period, both reviewed values; a change to the enum reopens this entry',
  },
  'GET /releases/{release}/review-documents query:view': {
    tool: 'get_release_review',
    mode: 'not-sent',
    reviewed: 'sha256:7e88c679ab93161c',
    reviewedTool: 'sha256:f127e0a1ae038861',
    reason:
      'no caller field sends it: the documents view always sends `summary`, one of the reviewed values; a change to the enum reopens this entry',
  },
  'GET /tracks/{track}/files/{fileType} path:fileType': {
    tool: 'get_asset',
    field: 'asset',
    mode: 'forwarded',
    reviewed: 'sha256:93b56113e0141ad7',
    reviewedTool: 'sha256:695447de044721f6',
    reason: 'routed: the tool maps its `asset` value to this path segment',
  },
  'GET /releases/{release}/files/{assetType} path:assetType': {
    tool: 'get_asset',
    field: 'asset',
    mode: 'forwarded',
    reviewed: 'sha256:02522c258ec0ab53',
    reviewedTool: 'sha256:695447de044721f6',
    reason: 'routed: the tool maps its `asset` value to this path segment',
  },
  'GET /stream-radar/flags query:per_page': {
    tool: 'query_artificial_streaming',
    field: 'per_page',
    mode: 'forwarded',
    reviewed: 'sha256:58ec82306dc932d6',
    reviewedTool: 'sha256:99ec9034ff69cd5e',
    reason: 'the tool does not cap `per_page`; the API refuses a larger value',
  },
  'GET /statements query:group_by': {
    tool: 'query_financials',
    field: 'group_by',
    mode: 'forwarded',
    reviewed: 'sha256:b24ff2c4ce6f2727',
    reviewedTool: 'sha256:00404e686415370f',
    reason: 'forwarded as given; the API validates it',
  },
  'GET /transactions query:group_by': {
    tool: 'query_financials',
    field: 'group_by',
    mode: 'forwarded',
    reviewed: 'sha256:b24ff2c4ce6f2727',
    reviewedTool: 'sha256:00404e686415370f',
    reason: 'forwarded as given; the API validates it',
  },
  'GET /royalties/breakdown query:per_page': {
    tool: 'query_financials',
    field: 'per_page',
    mode: 'forwarded',
    reviewed: 'sha256:ea25e00a5690b84c',
    reviewedTool: 'sha256:99ec9034ff69cd5e',
    reason: 'the tool does not cap `per_page`; the API refuses a larger value',
  },
  'GET /royalties/artificial-streams query:dsp': {
    tool: 'query_artificial_streaming',
    field: 'filters',
    mode: 'forwarded',
    reviewed: 'sha256:9cc28366ec4ec94c',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `filters`; the API validates it',
  },
  'GET /royalties/artificial-streams query:release_id': {
    tool: 'query_artificial_streaming',
    field: 'filters',
    mode: 'forwarded',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `filters`; the API validates it',
  },
  'GET /royalties/artificial-streams query:per_page': {
    tool: 'query_artificial_streaming',
    field: 'per_page',
    mode: 'forwarded',
    reviewed: 'sha256:ea25e00a5690b84c',
    reviewedTool: 'sha256:99ec9034ff69cd5e',
    reason: 'the tool does not cap `per_page`; the API refuses a larger value',
  },
  'POST /labels body(application/json):default_label_share': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:7cd488e327452a59',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /labels/{label} body(application/json):default_label_share': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:7cd488e327452a59',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /labels/{label}/images/{imageType} path:imageType': {
    tool: 'upload_image',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:c55754d090125204',
    reviewedTool: 'sha256:dfe714687c110716',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'POST /artists body(application/json):writers[].percentage_share': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /artists body(application/json):contributors[].ai_contribution': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:0bcdcea90995f425',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /artists/{artist} body(application/json):writers[].percentage_share': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /artists/{artist} body(application/json):contributors[].ai_contribution': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:0bcdcea90995f425',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):content_type': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewedShape: 'sha256:fa7807b4adbf32ad',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):artists[].position': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):artwork_ai_usage': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):cline_year': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):pline_year': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):explicit': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a6da8161afeaacf0',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):dsp_configs[].rights_claim_behavior': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:835fde78eebc7a6b',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):dsp_configs[].exclusive_period': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:8f1094be46153134',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /releases body(application/json):spoken_word_subtype': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:58f6deb18be8ea04',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):content_type': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewedShape: 'sha256:fa7807b4adbf32ad',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):artists[].position': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):artwork_ai_usage': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):cline_year': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):pline_year': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):explicit': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a6da8161afeaacf0',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):dsp_configs[].rights_claim_behavior': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:835fde78eebc7a6b',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):dsp_configs[].exclusive_period': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:8f1094be46153134',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /releases/{release} body(application/json):spoken_word_subtype': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:58f6deb18be8ea04',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):disc': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:e124f13a75b1a367',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):track_num': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a3a346c8df0adf8a',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):composition_type': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a1d9d2b84b2ad781',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):artists[].position': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):audio_ai_usage': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):composition_ai_usage': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):video_ai_usage': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):recording_country': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:0d638d3a4cff18ce',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):commercial_samples': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:52fe08f8610961de',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):cline_year': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):pline_year': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):explicit': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:292fb305d77a2325',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):preview_start_time': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:32f9f6ef9bc62490',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):preview_length': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a97697515b6b4548',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):master_splits[].entity_type': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:24aacd61ba9899c9',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):writers[].percentage_share': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):contributors[].ai_contribution': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:0bcdcea90995f425',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):publishers[].percentage_share': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'POST /tracks body(application/json):copyright_owners[].percentage_share': {
    tool: 'create_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):disc': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:e124f13a75b1a367',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):track_num': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a3a346c8df0adf8a',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):composition_type': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:6a47419da59c926d',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):artists[].position': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:2eef2910a3ce1244',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):audio_ai_usage': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):composition_ai_usage': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):video_ai_usage': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:49f9a341d892e2e7',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):recording_country': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3c06af64cb6a0b08',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):commercial_samples': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:52fe08f8610961de',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):cline_year': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):pline_year': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3fb234e69add98db',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):explicit': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:292fb305d77a2325',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):preview_start_time': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:32f9f6ef9bc62490',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):preview_length': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:a97697515b6b4548',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):master_splits[].entity_type': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:24aacd61ba9899c9',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):writers[].percentage_share': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):contributors[].ai_contribution': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:0bcdcea90995f425',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):publishers[].percentage_share': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PATCH /tracks/{track} body(application/json):copyright_owners[].percentage_share': {
    tool: 'update_catalog_item',
    field: 'fields',
    mode: 'forwarded',
    reviewed: 'sha256:3f51d70d636e545e',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `fields`; the API validates it',
  },
  'PUT /releases/{release}/landing-config body(application/json):links_page_enabled': {
    tool: 'manage_release_links',
    field: 'config',
    mode: 'forwarded',
    reviewed: 'sha256:a6c2735faa0b4802',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `config`; the API validates it',
  },
  'PUT /releases/{release}/landing-config body(application/json):config_mode': {
    tool: 'manage_release_links',
    field: 'config',
    mode: 'forwarded',
    reviewed: 'sha256:249f462e82f92c80',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `config`; the API validates it',
  },
  'PUT /releases/{release}/landing-config body(application/json):page_style': {
    tool: 'manage_release_links',
    field: 'config',
    mode: 'forwarded',
    reviewed: 'sha256:d769656b431796a3',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `config`; the API validates it',
  },
  'PUT /releases/{release}/landing-config body(application/json):pre_order_links': {
    tool: 'manage_release_links',
    field: 'config',
    mode: 'forwarded',
    reviewed: 'sha256:7107ca4a743ba9ee',
    reviewedTool: 'sha256:31b84d65b2ac1f54',
    reason: 'forwarded as given in `config`; the API validates it',
  },
  'POST /tracks/{track}/files/{fileType}/upload-url path:fileType': {
    tool: 'upload_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:93b56113e0141ad7',
    reviewedTool: 'sha256:a2cba598bc93385a',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'PUT /tracks/{track}/files/{fileType} path:fileType': {
    tool: 'upload_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:93b56113e0141ad7',
    reviewedTool: 'sha256:a2cba598bc93385a',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'DELETE /tracks/{track}/files/{fileType} path:fileType': {
    tool: 'delete_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:93b56113e0141ad7',
    reviewedTool: 'sha256:726542003b2105b6',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'POST /releases/{release}/files/{assetType}/upload-url path:assetType': {
    tool: 'upload_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:02522c258ec0ab53',
    reviewedTool: 'sha256:a2cba598bc93385a',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'PUT /releases/{release}/files/{assetType} path:assetType': {
    tool: 'upload_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:02522c258ec0ab53',
    reviewedTool: 'sha256:a2cba598bc93385a',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
  'DELETE /releases/{release}/files/{assetType} path:assetType': {
    tool: 'delete_asset',
    field: 'target',
    mode: 'forwarded',
    reviewed: 'sha256:02522c258ec0ab53',
    reviewedTool: 'sha256:726542003b2105b6',
    reason: 'routed: the tool maps its `target` value to this path segment',
  },
};

/**
 * Tool fields whose enum or upper bound is the tool's own (a mode selector, a
 * routing choice, an output format), keyed `<tool>.<field>`. A field in a form
 * the check cannot compare (a union, for instance) also pins `reviewedTool`, a
 * digest of its whole schema shape, so a later change to it fails the check.
 */
export type ToolLocalEntry = string | { reason: string; reviewedTool: string };

export const TOOL_LOCAL_FIELDS: Record<string, ToolLocalEntry> = {
  'get_account.view': 'selects which account read to run',
  'list_reference_data.type': 'selects which reference list to read',
  'search_catalog.entity': 'selects the catalog endpoint',
  'search_catalog.response_format': 'output projection',
  'get_catalog_item.entity': 'selects the catalog endpoint',
  'get_catalog_item.id': {
    reason: 'accepts a positive integer for every entity or a ULID for releases only',
    reviewedTool: 'sha256:0496e4e742f5ea2b',
  },
  'get_catalog_item.response_format': 'output projection',
  'create_catalog_item.entity': 'selects the catalog endpoint',
  'update_catalog_item.entity': 'selects the catalog endpoint',
  'delete_catalog_item.entity': 'selects the catalog endpoint',
  'get_asset.parent': 'selects the asset endpoint',
  'get_asset.mode': 'selects the asset endpoint',
  'get_release_review.view': 'selects which review read to run',
  'get_release_review.release_id': {
    reason: 'accepts a positive integer or a release ULID for all four review reads',
    reviewedTool: 'sha256:0496e4e742f5ea2b',
  },
  'get_release_review.response_format': 'output projection',
  'get_delivery_queue.release_id': {
    reason: 'accepts a positive integer or a release ULID in the delivery status path',
    reviewedTool: 'sha256:0496e4e742f5ea2b',
  },
  'get_delivery_queue.response_format': 'output projection',
  'run_release_checks.check': 'selects which check endpoint to call',
  'manage_release_links.action': 'selects the request method',
  'manage_release_links.release_id': {
    reason: 'accepts a positive integer or a release ULID for both smart-link actions',
    reviewedTool: 'sha256:0496e4e742f5ea2b',
  },
  'get_analytics_rankings.view': 'selects leaderboards or placements',
  'query_artificial_streaming.view': 'selects the endpoint',
  'query_artificial_streaming.response_format': 'output projection',
  'query_financials.view': 'selects the endpoint',
  'query_financials.response_format': 'output projection',
  'query_artist_royalties.view': 'selects the endpoint',
  'manage_artist_expense.action': 'selects the request method',
  'manage_artist_expense.etag': 'sent as the If-Match header',
  'commit_artist_expense.etag': 'sent as the If-Match header',
  'download_statement.format': 'selects the download endpoint',
  'list_webhooks.view': 'selects which webhook read to run',
  'manage_webhook.action': 'selects the request method',
  'manage_track_license.action': 'selects the request method',
  'add_review_issue_note.review_issue_id': {
    reason: 'a decimal string or a safe integer, sent in the path; the API sets no range on it',
    reviewedTool: 'sha256:1eb51898ac0f5159',
  },
  'upload_review_document.review_issue_id': {
    reason: 'a decimal string or a safe integer, sent as a string; the API sets no range on it',
    reviewedTool: 'sha256:1eb51898ac0f5159',
  },
};
