# Changelog

All notable changes to `@labelgrid/mcp` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `query_artist_royalties` (view `expense`) returns the expense's `etag`, or
  null when the API sent no usable one.

### Changed

- **Breaking input change:** `commit_artist_expense`, and
  `manage_artist_expense` for `update` and `delete`, require `etag` from that
  read. If the expense changed since the read, the API writes nothing and the
  tool returns `PRECONDITION_FAILED`, saying to read the expense and decide
  again. The check covers the expense's own record, not the artists or royalty
  splits of its release.
- An expense write no longer follows a redirect: a 3xx answer is
  `UNKNOWN_OUTCOME`. A commit is done only on a 200.

## [0.12.2] - 2026-12-30

### Fixed

- `get_catalog_item`, `update_catalog_item` and `delete_catalog_item` now reject
  a separate `public_id` argument before sending a request. Previously, these
  tools silently ignored it and used `id`. Pass only `id` to select an item.
  For release lookups, `id` can still be a ULID string. Track lookups, updates
  and deletes still require numeric IDs.

## [0.12.1] - 2026-12-30

### Fixed

- `get_catalog_item` now accepts a release's `public_id` (ULID) from `search_catalog`
  as well as its numeric `id`. Other catalog entities, updates and deletes still require numeric IDs.

## [0.12.0] - 2026-12-30

### Added

- `get_delivery_queue` and `get_release_review` accept a release's `public_id`
  (ULID) as well as its numeric `id` in `release_id`. Responses are unchanged.
- `manage_release_links` accepts either identifier in `release_id` to create
  or reuse a short URL and to update the landing page configuration.
- In the `flags` view of `query_artificial_streaming`, `filters.release_id`
  accepts a release ULID or numeric ID.

### Changed

- Upgraded from `@modelcontextprotocol/sdk` (`^1.32.3`) to MCP SDK v2
  (`@modelcontextprotocol/server@^2.6.0`) and `zod` from `^3.25.76` to
  `^4.6.7`, removing the unused `@hono/node-server` dependency.
- Calling an unregistered or gated-off tool now returns a JSON-RPC protocol
  error (`Tool <name> not found`) instead of an `isError` tool result, matching
  MCP SDK v2 behavior (with configured API tokens masked in error messages).

### Security

- Eliminated High-severity `zod` advisory `GHSA-mrhx-c7xc-m3w5` from production
  dependencies (`npm audit --omit=dev` reports 0 vulnerabilities).

## [0.11.0] - 2026-12-23

### Added

- Artist royalties tools in the `finance` toolset: `query_artist_royalties`
  reads accounts, statements, transactions and expenses;
  `manage_artist_expense` creates, edits and deletes uncommitted expenses;
  `commit_artist_expense` commits an expense.
  `manage_artist_expense` refuses an artist split with more than 2 decimals
  before sending, and `null` clears `artist_split_percentage` or
  `description` on an edit. The query description names `page` and
  `per_page` for the four lists.
- `download_statement` `format: 'artist_statement_pdf'` writes an artist
  statement PDF. A download that does not start with the PDF signature or
  has no PDF end marker in its last 1024 bytes writes nothing.
- `LABELGRID_ENABLE_EXPENSE_COMMITS`: committing an artist expense needs full
  writes and this variable.

### Changed

- Depends on `@labelgrid/core` 0.5.0 (was 0.4.1).
- The `finance` toolset now includes write tools. Set
  `LABELGRID_READ_ONLY=true` to keep a read-only surface.
- The dependency floors are `@modelcontextprotocol/sdk` ^1.29.0 and `zod`
  ^3.25.76.
- `distribute_release`, `upload_review_document`, `manage_track_license`,
  `add_review_issue_note` and `get_release_review` say which read each
  argument comes from and what each write needs: a proof refusal is answered
  with new proof for every track a request is about, taken from the issue's
  `affected_tracks`; a licence upload needs `type`, and a cover also needs
  `original_track_link`; a note is 10 to 2,000 characters and each call
  appends one; an issue's `level` says whether it still needs an answer.
- Concise `get_catalog_item` and `search_catalog` keep a release's review
  status (`customer_review`: `state`, `attention_owner` and
  `post_approval_ask`).
- Concise `get_release_review` issues keep `level`, `custom_description` and
  each note's `verdict`, `awaiting_explanation` and `customer_reason`.
- `download_statement` `format: 'csv'` requires `save_to_path`, ending in
  `.zip`. It no longer returns the export's status or download link inline; the
  file is saved to `save_to_path`.
- `download_statement` `format: 'csv'` takes `invoice_number`, or `start_date`
  with `end_date`, and refuses any other combination.
- Concise `get_catalog_item` and `search_catalog` keep `revision` and `opened_at` of
  a release's `post_approval_ask` when the API sends them.
- `get_release_review` keeps `allow_user_note` in its concise view; its
  description and `add_review_issue_note`'s say a note answers only an issue
  whose `allow_user_note` is true.
- `get_catalog_item` on a release keeps each `dsp_configs` row's `enabled`,
  `last_ineligibility_reason_code` and `ineligibility_detail` in its concise
  view.
- `confirm_review` says how to find a blocker by id, when a note clears it,
  and to refresh the quality report after a fix.
- `distribute_release` says `insufficient_reasons` also count track licenses,
  whose verdict no read shows, and copies of an insufficient file, to ask for
  a corrected file when no listed document explains them, and to replace a
  license with `manage_track_license` `update` only when `missing` lists
  `track_license`; `add_review_issue_note` says how an unobserved note is
  checked during a hold; `confirm_review` says to stop when the refresh is
  refused or the hold has ended, to wait for the refreshed report and to match
  the blocker by `code`.
- Shorter descriptions for `get_account`, `list_reference_data`,
  `list_webhooks`, `manage_webhook`, `query_artificial_streaming`,
  `manage_release_links`, `query_financials`, `delete_catalog_item`,
  `update_catalog_item`, `manage_track_license`, `get_analytics`,
  `upload_asset`, `delete_asset` and `download_statement`; no rule changes.

### Fixed

- A `proof_documents_required` refusal returns `sendback_at` and
  `requirements`.
- `add_review_issue_note` accepts the review issue id as the decimal string
  the reads return.
- A tool result, and the log line for a tool call or for a tool that throws,
  never contain the configured API token; it is replaced with `[redacted]`.
- The configured API token is also masked in a resource read, in the error for
  a tool call refused before its handler runs, in a protocol error and in the
  startup and configuration warnings, including a token that holds a character
  JSON escapes or sits where a long text is cut. A token is replaced in the data before the
  result text is built, so the text stays valid JSON. Listings, tool names and
  schemas are never rewritten.
- `download_statement` on a filesystem without hardlinks never removes a file
  that was already at `save_to_path`, and never writes through a path swapped
  in during the copy.
- The API coverage check compares `required`, `style`, `explode` and a
  `content` encoding of the inputs a served-by route shares, fails when the
  served-by list is missing, and checks the commit payload: its type, that the
  request body requires nothing else and carries no rule the check does not
  read, and that its tool is registered.
- `download_statement` `format: 'csv'` saves the export as a ZIP instead of
  writing the API's export-status answer as the file. The export covers whole
  calendar months, and the ZIP can hold several CSV files or a no-data note.
  While the export is being built the tool returns `export_status: 'pending'`
  and writes nothing. Make the same call again every few minutes, for up to
  30 minutes. When the previous export failed, that result also has
  `previous_export_failed: true`; a new export is then queued.
- `download_statement` `format: 'invoice_pdf'` writes a file only from a status
  200 `application/pdf` answer that starts with the PDF signature and has the
  PDF end marker in its last 1024 bytes.
- The error for an unknown resource masks the configured API token also when
  the URI held it with a tab or line break, with a literal percent escape, or
  lower-cased as its scheme or host.
- A tool whose handler throws an error with a message that is not text returns
  the usual UNEXPECTED_ERROR result.
- A refused connect no longer removes the token masking a second server put on
  the same transport.
- A timeout above 2147483647 ms is ignored with a warning instead of making
  every request fail.
- upload_review_document says when the answer comes from an earlier upload with
  the same idempotency_key and this one stored nothing new: `replayed: true` and
  a note come with the record, which stays under `data`, or with the receipt
  when the record is not returned.
- `distribute_release` and release/track `create_catalog_item` now say when the
  API answered from an earlier successful call with the same idempotency_key:
  the output is `{ replayed: true, note, data }`, with the earlier response under
  `data` (a created record's `id` is at `data.id`), instead of looking like a
  new success.
- An `idempotency_key` that is blank, or has a character other than letters,
  digits, `_` and `-`, is refused on these tools before any request is sent; a
  blank one used to turn off the retry protection.
- `distribute_release` names `issue_code` and `insufficient_reasons` of a
  `proof_documents_required` refusal, and `upload_review_document` says a
  changed file needs a new key.
- `download_statement` checks, publishes or removes its temporary file only
  while the path still names the file it created. When the save directory is
  replaced during a download, it removes and publishes nothing there, returns
  `INVALID_PATH` and says that a partial file may remain in the original
  directory; before, it could delete another download's partial file.

## [0.10.1] - 2026-12-01

### Changed

- `get_release_review` view `documents` requests the API's summary view, so
  each document carries `track_ids` without track titles. Against an API
  without the summary view, `tracks` is still reduced to `track_ids`. A 204,
  or a body without a `data` array, is an `INVALID_RESPONSE` error rather than
  an empty list.
- `upload_review_document` says to retry with the same token, key, file and
  arguments; that a 409 `idempotency_key_processing` means waiting and
  retrying, which can take 15 minutes or more; and to check the document list
  before a retry more than 30 minutes after the first attempt.
- Depends on `@labelgrid/core` 0.4.1 (was 0.4.0).

### Fixed

- `upload_review_document` no longer returns `null` for a 201 with an empty
  body. A replay the API marks with `Idempotency-Response-Unavailable: true`
  returns `{ stored: true, record_unavailable: true, release_id, note }`; any
  other success without a document id is an `UNKNOWN_OUTCOME` error pointing
  to `get_release_review` view `documents`.

## [0.10.0] - 2026-11-29

### Added

- `upload_review_document` (full writes) uploads a PDF, JPG or PNG of up to
  20 MB as a release review document. Pass `review_issue_id` to answer a review
  request, and `track_ids` when the request is about specific tracks; without
  `review_issue_id` it is a general upload. `idempotency_key` is required:
  retrying with the same key and the same file stores no second copy within
  the server's 24-hour idempotency window.
- `get_release_review` has two new views: `documents` lists a release's review
  documents (each with `track_ids`) and the `upload` block that says which
  requests an upload can answer; `document_download` returns a temporary
  download link for `review_document_id`.

### Changed

- `distribute_release` explains a `proof_documents_required` refusal: a
  `review_document` proof is answered with `upload_review_document`, a
  `track_license` proof with `manage_track_license`.

## [0.9.0] - 2026-11-23

### Added

- `get_analytics` accepts the `downloads` section (daily download units, net
  of refunds) and the `tiktok-engagement` social section.

### Changed

- `get_analytics` follows the API's current limits: a window of up to 730 days,
  and any number of section keys in one request (the 12-key cap is gone).
- A 422 refusal that carries its own code (for example
  `unsupported_audio_format` or `active_label_cap_exceeded`) now reports that
  code instead of `VALIDATION_FAILED`. A plain field-validation 422 still
  reports `VALIDATION_FAILED`.

### Fixed

- `upload_asset` accepts only WAV and FLAC for `track_stereo`, matching what
  the API accepts. AIFF files were refused by the server after upload.
- `enable_beatport` sends the onboarding details the API requires:
  `is_label_listed_on_beatport` and one or more `beatport_genres`, plus
  `record_label_name` when the label is already listed, and the optional
  `release_link`, `associated_artists` and `release_schedule`. The tool sent no
  request body before, so the API refused every request. A listed label with
  no name, or a blank genre name, is refused before the request is sent.

### Security

- Logged tool arguments mask values under keys containing `url` or `link`
  (for example `release_link`), and any URL inside another logged string is
  replaced, since a URL can carry an access token.

## [0.8.3] - 2026-11-18

### Added

- `get_release_profile_protection` reads a release's Spotify Artist Profile
  Protection status from the new `GET /releases/{release}/profile-protection`
  endpoint, so a tool caller can see when Spotify is keeping a live release off
  the artist's profile until the artist approves it in Spotify for Artists.

## [0.8.2] - 2026-11-09

### Changed

- `get_delivery_queue` keeps each outlet's `latest_success` (`operation`,
  `queue_id`, `completed_at`) and `currently_live` in concise mode. The API
  added both fields, so a tool caller can tell a store's last completed work
  apart from a later failed attempt, and see which stores the release is
  still live on.

- `create_catalog_item` writer guidance states that `ipi` is required when
  `pro` is new or changed, and that a duplicate name is refused with a 422;
  reuse the existing writer found with `search_catalog`.

## [0.8.1] - 2026-10-02

### Changed

- `search_catalog` and `get_catalog_item` keep the release `preflight_hold` flag
  in concise mode, so a Preflight QC hold can be told apart from a release
  queued for review without a verbose call.

## [0.8.0] - 2026-09-30

### Security

- Refresh the desktop bundle's locked production dependencies to patched
  compatible versions. The MCP SDK remains on v1.

### Fixed

- Oversized tool responses now return a bounded `RESULT_TOO_LARGE` error instead
  of a serialized data prefix that could exceed the 400,000-character limit.
  Write operations may already have completed; check their state before retrying.
- Oversized API and handler errors remain valid JSON, preserving bounded
  diagnostic fields and explicitly marking omitted details.
- An oversized error keeps its `blocking_issues` list when the error fits after
  bulky API details are dropped; otherwise the list may be truncated.

### Changed

- `get_delivery_queue` now requires `release_id` and returns the public API's
  canonical release delivery status, including aggregate state, historical
  predicates, and one current state per outlet. It no longer reads or interprets
  raw distribution queue rows; the former outlet, status, and pagination inputs
  have been removed.
- `confirm_review` documents the `blocking_issues_open` error: it lists the
  blocking issues to resolve, or to answer with a review-issue note, before
  retrying.
- `enable_beatport` no longer describes onboarding as one-time. Declined or
  canceled requests can be submitted again; a pending request or an already
  verified label does not start another one.

## [0.7.0] - 2026-08-20

### Added

- `delete_catalog_item` accepts `replace_with` for writers and publishers. The
  replacement receives every credit before the original is deleted. Other
  entity types reject the parameter without sending a delete request.
- `query_financials` concise responses include `credit_amount`, preserving
  positive, zero and explicit null values from the API.

### Changed

- Writer and publisher deletion guidance now names all references that can
  block deletion and documents the `REPLACEMENT_UNAVAILABLE` response.

## [0.6.1] - 2026-08-05

### Changed

- `get_analytics` states how the summary aggregates: every section aggregates
  over the resolved filter scope, so a `upc` filter returns release totals
  rather than a row per track. Per-track output comes from the `track-*-daily`
  sections (which need a `release_id`, `isrc` or `upc` scope) or from
  `get_analytics_rankings`.
- `get_analytics_rankings` is described as the per-entity breakdown of a scope
  as well as a leaderboard — `type: 'tracks'` with a `upc` or `release_id`
  filter ranks the tracks on that release.
- Descriptions on the `metrics`, `view` and `type` parameters were removed where
  they restated the parameter's own enum or its tool description. No parameter,
  enum value or validation rule changed.

## [0.6.0] - 2026-08-05

### Added

- `get_analytics_rankings` — top-N rankings for a window, ordered by summed
  streams. `view: 'leaderboards'` ranks top artists, tracks or albums (`type`
  required); `view: 'placements'` ranks the playlists and radio containers
  driving streams.
- `get_rate_limit` — the account's API rate budget per category, with the
  ceiling, the remaining allowance and the window reset.
- 10 new analytics section keys (47 total): eight social and UGC sections
  (`social-usage-over-time`, `social-reach-over-time`, `social-platform-mix`,
  `social-top-tracks`, `social-territory`, `social-artist-reach`,
  `social-artist-reach-daily`, `soundcloud-engagement`) and two per-track daily
  series (`track-streams-daily`, `track-listeners-daily`, which need a
  `release_id`, `isrc` or `upc` scope).
- `ugc_platform` filter on `get_analytics`, narrowing the social and UGC
  sections.
- `AMAZON` as a `platform` filter value on `get_analytics` and
  `get_analytics_rankings` (11 total), matching the platforms the API accepts.
- `query_financials` concise mode now returns the fee fields — `labelgrid_fee`,
  `platform_fee_usd`, `ugc_fee_usd`, `labelgrid_rate` and `labelgrid_ugc_rate`.
  Previously a fee was visible only with `response_format: 'detailed'`.

### Changed

- Social and UGC sections report their own per-section availability in
  `meta.social_availability`; the streaming availability matrix does not cover
  them. A use, a view and a play are distinct quantities and are never summed
  with each other or with streams.
- `track-listeners-daily` sums each platform track entry's daily count. Where a
  track exists as more than one entry it is not a distinct count of people, and
  it is not summable across dates.
- Tool descriptions across the catalog were tightened. No tool names,
  parameters or behavior changed beyond the items above.

## [0.5.0] - 2026-07-27

### Added

- `get_analytics_availability` — one static call returning the section-by-platform
  `availability` matrix and the per-platform `platform_cadence` map (`daily` or
  `weekly`). Fetch it once before `get_analytics` so an unreported section is
  treated as unavailable rather than as an empty chart.
- 22 new analytics section keys (37 total), including library adds, shazams
  (plus by-city and by-state), playlist adds, detailed source split, discovery
  and repeat rates, listener plan mix, listeners by region, Apple streams by
  city, Apple discovery cohorts, average listen time, and hour-of-day.
- 7 new `platform` filter values (10 total): `DEEZER`, `BOOMPLAY`, `AWA`,
  `AUDIOMACK`, `KUGOU`, `KUWO`, `QQMUSIC`. The three Tencent platforms report
  weekly — one point per week carrying the whole week.

### Changed

- **Breaking:** `get_analytics` now requires `metrics` (1–12 section keys per
  request), matching the API contract. Split a larger selection across
  requests — responses are cached per scope and window.
- The reporting window cap rose from 30 to 400 days. Windows over 90 days draw
  a separate, lower rate budget; a 429 response carries `retry_after_seconds`.
- Tool descriptions across the catalog were tightened. No tool names,
  parameters, or behavior changed beyond the items above.

## [0.4.0] - 2026-07-23

### Added

- `LABELGRID_TIMEOUT_MS` and `LABELGRID_TRANSFER_TIMEOUT_MS` configure the JSON
  request timeout and the upload/download transfer timeout. A non-positive-
  integer value is ignored with a warning and the built-in default applies.
- `LABELGRID_DOWNLOAD_DIR` — the only directory `download_statement` may write a
  `save_to_path` into (default: `~/Downloads` if present, else the working
  directory). A path resolving outside it is refused with a structured error.

### Changed

- `download_statement` now streams both the invoice PDF and a saved CSV export
  straight to disk instead of buffering the whole file in memory. An inline CSV
  (no `save_to_path`) is read with a 10 MB byte ceiling enforced up front and
  mid-stream; a larger export returns `RESPONSE_TOO_LARGE` and must be saved to
  a path.

### Fixed

- `download_statement` now writes a `save_to_path` file via a temp sibling that
  is atomically linked into place, so a failed download never leaves a partial
  file, and reports `saved_to` as the realpath-resolved canonical path.

## [0.3.1] - 2026-07-20

### Changed

- Internal restructure: the repository is now an npm workspace and the shared
  LabelGrid API client (HTTP transport, uploads, content types, the
  catalog-entity registry, and redacting logging) moved into the
  `@labelgrid/core` package, which this server now depends on. No behavior
  change — the tool catalog, gating, toolsets, resources and responses are
  identical to 0.3.0.

## [0.3.0] - 2026-07-16

### Changed

- **BREAKING: the 83 per-endpoint tools were consolidated into 30 tools** that
  select their target with an argument (`entity`, `view`, `action`, `check`,
  `format`, `target`, `type`). Every 0.2.x capability is preserved — see the
  full old→new mapping in the README's
  [Migrating from 0.2.x](./README.md#migrating-from-02x) section.
- **BREAKING: toolsets regrouped into eight sets** — `account`, `reference`,
  `catalog`, `releases`, `insights`, `finance`, `webhooks`, `distribution`.
  Legacy set names (`identity`, `review`, `delivery`, `analytics`,
  `accounting`) are still accepted in `LABELGRID_TOOLSETS` and map silently to
  their current set.
- **The `webhooks` toolset is now off by default.** Name it explicitly in
  `LABELGRID_TOOLSETS` to enable it. The default connected surface is 21 tools;
  the setup-mode listing applies the same default.
- Large read responses default to a concise projection: reads marked with
  `response_format` keep only high-signal fields (ids always kept) unless
  `response_format: 'detailed'` is passed, which returns the verbatim API
  response.

### Added

- MCP resources: the nine reference datasets are exposed at
  `labelgrid://reference/{type}` alongside the `list_reference_data` tool.
- A tool-catalog token budget gate in CI (`npm run measure-tokens`) that fails
  when the full catalog's estimated context cost exceeds 8,000 tokens.

## [0.2.2] - 2026-07-16

### Changed

- API requests time out after 60 seconds (structured `TIMEOUT` error) and raw
  transfers after 10 minutes — a hung call can no longer hang a tool.
- CI and publish workflows install dependencies with `--ignore-scripts`.

## [0.2.1] - 2026-07-15

### Added

- Dockerfile (the server runs containerized; boots into setup mode without credentials).
- `glama.json` metadata and score badges.

### Changed

- Setup mode now lists the full tool catalog for introspection; every catalog
  tool returns setup guidance (`NOT_CONNECTED`) until a token is configured.

## [0.2.0] - 2026-07-15

### Added

- MCPB one-click bundle for Claude Desktop, attached to GitHub releases.

## [0.1.1] - 2026-07-15

### Changed

- Declare the MCP registry name in the npm package manifest (no functional change).

## [0.1.0] - 2026-07-15

First release.

### Added

- 83 tools over the LabelGrid public API, in ten toolsets: identity, reference
  data, catalog (labels, artists, writers, publishers, releases, tracks),
  release drafting, review & quality reads, analytics, accounting & royalties,
  delivery status, webhooks, and distribution.
- Three-tier safety model, fail-closed at registration and at call time:
  reads always on; safe writes on by default (`LABELGRID_ENABLE_WRITES=false`
  or `LABELGRID_READ_ONLY=true` to disable); full writes (distribution,
  takedowns, immutable uploads) off by default, requiring
  `LABELGRID_ENABLE_FULL_WRITES=true` plus an explicit acknowledgment sentence.
- Typed HTTP client with structured error normalization, byte-bounded
  responses, and optional caller-supplied idempotency keys on release/track
  creation and distribution.
- File-handling guardrails: per-tool extension allow-lists with symlink
  resolution, no-overwrite statement downloads, presigned uploads that never
  carry the API token.
- Legal and data-handling disclosures in the README, the MCP `instructions`
  field, and stderr at startup.
- CI (lint, typecheck, unit tests on Node 20/22, repository hygiene scan,
  API-coverage drift check), secret-gated sandbox contract suite, and
  release-triggered npm trusted publishing with provenance.
- MCP registry manifest (`server.json`).
- Setup mode: starting without a token launches a single `setup` tool that walks the user through creating and configuring their API token in chat.
