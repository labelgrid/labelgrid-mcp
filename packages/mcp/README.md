# LabelGrid MCP Server (Deprecated)

[![npm version](https://img.shields.io/npm/v/%40labelgrid%2Fmcp)](https://www.npmjs.com/package/@labelgrid/mcp) [![CI](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml) [![LabelGrid MCP server](https://glama.ai/mcp/servers/@labelgrid/labelgrid-mcp/badges/score.svg)](https://glama.ai/mcp/servers/@labelgrid/labelgrid-mcp)

> **Deprecated (sunsets March 1, 2027):** This standalone local `@labelgrid/mcp` package is deprecated and will sunset on **March 1, 2027**. Use the **Hosted LabelGrid MCP server** at `https://api.labelgrid.com/mcp` instead. It connects directly from ChatGPT, Claude, and Codex over Streamable HTTP with OAuth 2.1 (no Node.js installation or static API token required).
>
> **How to migrate before March 1, 2027:**
> 1. Remove the local `npx -y @labelgrid/mcp` entry (or `labelgrid.mcpb` extension) from your AI client configuration.
> 2. Revoke any static API token created solely for `@labelgrid/mcp` in your LabelGrid dashboard under **API tokens**.
> 3. Connect your client to `https://api.labelgrid.com/mcp` and sign in with OAuth 2.1. Full guide: [Connect Your AI Assistant to LabelGrid (MCP)](https://help.labelgrid.com/en/developers/mcp-server/).
>
> For scripted terminal automation or binary audio and artwork uploads, continue using the [LabelGrid Public API](https://help.labelgrid.com/en/developers/api-overview/) or [`@labelgrid/cli`](../cli/README.md).

`@labelgrid/mcp` — the legacy standalone [Model Context Protocol](https://modelcontextprotocol.io) server for [LabelGrid](https://labelgrid.com), the music distribution platform. Point Claude Desktop, Claude Code, Cursor, or any MCP client at your own LabelGrid account and manage your music catalog, releases, files, analytics, royalty accounting, artist royalties, webhooks, and distribution in natural language — 38 consolidated tools forming a thin, typed wrapper over the LabelGrid public API, so every rule and validation stays on the server.

## Quickstart

You need a LabelGrid API token (see [Getting a token](#getting-a-token)) and Node.js 20+. The server runs on demand via `npx` — nothing to install globally.

### Claude Desktop — one-click install

The quickest way in, with no config file to edit:

1. Download **`labelgrid.mcpb`** from the [latest release](https://github.com/labelgrid/labelgrid-mcp/releases/latest).
2. Double-click it, or open Claude Desktop → **Settings → Extensions** and drag the file in.
3. When prompted, paste your [LabelGrid API token](#getting-a-token) — or leave it blank and let the in-chat guided setup walk you through creating one.

To update later, download the newer `.mcpb` and install it over the old one. Prefer to configure it yourself, or using a different client? The manual `npx` setup below works everywhere.

### Claude Desktop — manual config

Add this to your `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "labelgrid": {
      "command": "npx",
      "args": ["-y", "@labelgrid/mcp"],
      "env": {
        "LABELGRID_API_TOKEN": "your-token-here"
      }
    }
  }
}
```

Restart Claude Desktop. You should see the LabelGrid tools appear.

### Claude Code

```bash
claude mcp add labelgrid -e LABELGRID_API_TOKEN=your-token-here -- npx -y @labelgrid/mcp
```

### Cursor

Add this to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project):

```json
{
  "mcpServers": {
    "labelgrid": {
      "command": "npx",
      "args": ["-y", "@labelgrid/mcp"],
      "env": {
        "LABELGRID_API_TOKEN": "your-token-here"
      }
    }
  }
}
```

### First run / setup mode

If you start the server without `LABELGRID_API_TOKEN`, it does not fail — it launches in **setup mode**: the full tool catalog stays listed so you can see what the server offers, and a `setup` helper leads the way. Nothing can run in this state — every catalog tool returns setup guidance instead. Just ask your AI client to "set up LabelGrid" and it will walk you through creating a token and adding it to your config. Once the token is set, restart your client and the tools go live.

## Getting a token

API access is part of LabelGrid's [API plans](https://help.labelgrid.com/en/integrations/api-overview) — see the [API Overview and Quickstart](https://help.labelgrid.com/en/integrations/api-overview) for what the API offers and how to activate it.

1. Sign in to your LabelGrid dashboard.
2. Go to **Profile → API Tokens**. (If you don't see this option, your account doesn't have API access yet — the [API overview](https://help.labelgrid.com/en/integrations/api-overview) explains how to get it, or contact support.)
3. Create a token and copy it into your client config as `LABELGRID_API_TOKEN`.

Treat the token like a password: it grants access to your catalog. Never commit it or paste it into a shared chat. Revoke a token any time from the same screen (or with the `revoke_api_token` tool).

## Configuration

All configuration is via environment variables in your client config.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LABELGRID_API_TOKEN` | — | **Required.** Your API token. |
| `LABELGRID_API_URL` | production API | Override the API base URL. |
| `LABELGRID_ENABLE_WRITES` | `true` | Safe writes (create/update drafts, labels, artists, …). Set `false` to turn off safe writes; for reads only, use `LABELGRID_READ_ONLY`. |
| `LABELGRID_ENABLE_FULL_WRITES` | `false` | Arm full writes — see [Safety model](#safety-model). Also requires the acknowledgment below. |
| `LABELGRID_FULL_WRITES_ACK` | — | Must equal the exact acknowledgment sentence to arm full writes. |
| `LABELGRID_ENABLE_EXPENSE_COMMITS` | `false` | Allow committing artist expenses (`commit_artist_expense`). Needs full writes armed. |
| `LABELGRID_READ_ONLY` | `false` | Force reads only; overrides both write flags. |
| `LABELGRID_TOOLSETS` | all except `webhooks` | Comma-separated subset of toolsets to expose. |
| `LABELGRID_TIMEOUT_MS` | `60000` | JSON request timeout in milliseconds. Must be a whole number from 1 to 2147483647; any other value is ignored with a warning. |
| `LABELGRID_TRANSFER_TIMEOUT_MS` | `600000` | Upload/download transfer timeout in milliseconds (for presigned uploads and statement downloads). Same range and warning. |
| `LABELGRID_DOWNLOAD_DIR` | `~/Downloads` if it exists, else the working directory | The only directory `download_statement` may write a `save_to_path` into; a path outside it is refused. |

Valid toolsets (8): `account`, `reference`, `catalog`, `releases`, `insights`, `finance`, `webhooks`, `distribution`.

- **`webhooks` is opt-in**: it is excluded from the default surface. Name it explicitly in `LABELGRID_TOOLSETS` (e.g. `LABELGRID_TOOLSETS=webhooks` or `catalog,releases,webhooks`) to enable the webhook tools.
- **Legacy toolset names** from 0.2.x (`identity`, `review`, `delivery`, `analytics`, `accounting`) are still accepted in `LABELGRID_TOOLSETS` and map silently to their current toolset (`account`, `releases`, `releases`, `insights`, `finance`).

The nine reference datasets are also exposed as MCP **resources** at `labelgrid://reference/{type}`; the `list_reference_data` tool serves the same data for clients that don't surface resources.

## Tool reference

<!-- TOOLS:BEGIN -->

_38 tools across 8 toolsets. This table is generated from the
tool definitions by `npm run gen-docs` — do not edit it by hand._

### Account `account`

| Tool | Gate | Description |
| --- | --- | --- |
| `get_account` | read | Read the authenticated LabelGrid account. Pick ONE `view`: `profile` — the account profile, incl. release submission limit/quota and terms-acceptance status; use it first to confirm which account your API token belongs to. `balance` — your accounting summary: current balance and account-level financial totals. |
| `get_rate_limit` | read | The account’s API rate budget per category (read, write, export, analytics): ceiling, remaining, and window reset. Every token on the account shares one budget; a null ceiling means none applies. Free to call — use it to pace requests and to recover from a 429. |
| `revoke_api_token` | write | Revoke a LabelGrid API token. Pass token_id to revoke a specific token; omit it to revoke the token currently in use. WARNING: revoking the current token immediately ends this session — the server loses access and stops working until you configure a new token. |

### Reference data `reference`

| Tool | Gate | Description |
| --- | --- | --- |
| `list_reference_data` | read | Fetch a reference dataset that resolves the IDs and codes other tools expect. Pick ONE `type`: `genres` and `genre_categories` (genre IDs), `languages` (audio/metadata language codes), `contributor_roles`, `instruments`, `distro_outlets` (the outlets/stores available to you), `territories` (country codes), `issue_definitions` (review issue codes — string slugs — with severity and whether they block distribution), or `webhook_event_types` (event types with their payload schemas). Also exposed as MCP resources at labelgrid://reference/{type}; this tool is the fallback. |

### Catalog (labels, artists, writers, publishers, releases, tracks) `catalog`

| Tool | Gate | Description |
| --- | --- | --- |
| `search_catalog` | read | List catalog entities of one kind, paginated. `filters` takes the endpoint’s own filter names, passed through verbatim — label: search (case-insensitive name or slug). artist: artist_name. writer: name, ipi. publisher: name, ipi. release: search (title, catalog number, barcode/UPC, public_id, artist, or label), label_id, is_live (1 = live only), barcode_number (UPC/EAN), cat. track: release_id, isrc. Use get_catalog_item for full detail. |
| `get_catalog_item` | read | Get a catalog item by numeric ID. For a release, you can also pass its `public_id` (ULID) from `search_catalog` as `id`. Use `response_format: detailed` for the full record. |
| `create_catalog_item` | write | Create a catalog entity: pass its attributes in `fields` — the API owns all validation. Required and common fields per entity: label — required: name, default_email; optional: support email, website/platform URLs, default copyright lines, isrc_base. artist — required: artist_name; optional: full_name, email, location, bios, isni, default_language, platform profile URLs. writer — required: first_name, last_name; optional: middle_name, display_credits, email, country, pro, ipi (required when pro is new or changed), isni, publisher_id (or publisher_name/publisher_pro/publisher_ipi). A name already in your catalog is refused with a 422 — find that writer with search_catalog (name filter) and reuse it. publisher — required: name; optional: ipi, pro, isni, controlled_publisher. release — required on create: content_type, label_id, artists, titles, cat (catalog number), artwork_ai_usage, primary_genre_id; many optional fields (dates, copyright lines, genres, per-outlet URLs). track — required on create: release_id, disc, track_num, composition_type, artists, audio_ai_usage, composition_ai_usage, commercial_samples, audio_language, contributors, and recording_country (ISO 3166-1 alpha-2, e.g. "US"); optional: titles, isrc, iswc, writers, publishers, splits, and more. A release is created in DRAFT state — add tracks, then run the release checks before distributing. |
| `update_catalog_item` | write | Update a catalog entity: supply only the fields to change in `fields` (same field sets as create_catalog_item). Once a release is submitted or distributed, some release and track fields are locked — changing one returns a 403 with code RELEASE_LOCKED_FIELDS naming them. |
| `delete_catalog_item` | write | Delete a catalog entity. The API refuses deletes that would orphan data — label: refused while the label still has releases — remove or reassign its releases first. artist: refused while still referenced by releases or tracks. writer: refused while still referenced by tracks or artists, unless replace_with reassigns those credits. publisher: refused while still referenced by tracks or label default publishers, unless replace_with reassigns those credits. release: only a never-submitted draft can be deleted. track: refused once the release is no longer an editable draft. `replace_with` is writer and publisher only; a 422 REPLACEMENT_UNAVAILABLE means nothing was deleted. |
| `upload_image` | write | Upload a label image (logo, dark-mode logo, or background) or an artist photo from a local image file, per `target`. |
| `get_asset` | read | Read a track or release asset. Valid combinations: (1) mode='info' + parent='track' + asset stereo\|dolby\|lyrics — file metadata (not the bytes) incl. processing state. (2) mode='info' + parent='release' + asset square\|tall — motion-artwork (animated cover) video metadata. (3) mode='download_url' + parent='track' + asset audio_16\|audio_24\|audio_32 (WAV master) or audio_preview_full\|audio_preview_clip (MP3 preview) — returns { download_url, expires_in }, a signed URL that expires roughly 10 minutes after issue; fetch it directly — do not send your API token to it. Any other combination is refused. |

### Releases (review, delivery, links, licenses, checks) `releases`

| Tool | Gate | Description |
| --- | --- | --- |
| `get_release_review` | read | Read a release review by `public_id` (ULID) or numeric ID. Pick one `view`: `issues`: code (see list_reference_data issue_definitions), severity and `level`: blocking (fix or answer it), answered (waiting on LabelGrid; do not answer again), requires_feedback (answer it; a note only when `allow_user_note` is true), informational. `quality_report`: check Preflight QC before distribution (optional add-on, 403 without it). `documents`: files and requests an upload can answer. `document_download`: get a temporary link for `review_document_id`. Download the file without the LabelGrid token. `response_format`: issues and quality_report only. |
| `get_delivery_queue` | read | Get delivery status by `public_id` (ULID) or numeric ID: overall state, plus current state, `latest_success` and `currently_live` per outlet. Unknown and out-of-account releases both return `RELEASE_NOT_ACCESSIBLE`. |
| `get_release_profile_protection` | read | Read whether Spotify keeps a release off the artist's profile until the artist approves it in Spotify for Artists: status and synced_at. |
| `get_landing_config` | read | Retrieve a release's smart-link landing-page configuration: enabled state, style/mode, custom copy, action list, pre-order links. Change it via manage_release_links (action update_landing_config). |
| `list_track_licenses` | read | List a track's licenses (e.g. cover/mechanical or sample clearances), paginated. Pass `license_id` to retrieve one license instead. |
| `run_release_checks` | write | Run an automated check on a release. Pick ONE with `check`: `validate` returns problems that would block distribution (human-readable `errors` + machine-readable `errors_structured`); it changes nothing and is safe to repeat — run it before distributing. `refresh_quality_report` re-runs the Preflight QC checks (read the report with get_release_review view quality_report); an hourly refresh budget may rate-limit frequent calls. Preflight QC is an optional add-on. |
| `manage_release_links` | write | Use a release `public_id` (ULID) or numeric ID. `update_landing_config` replaces settings with `config`. `config.actions`: v2 action-list, one entry per call-to-action. Other keys: links_page_enabled, config_mode, page_style, custom_cta_text, custom_description, pre_order_links. `create_short_url` creates or reuses the short URL for the landing page. Safe to repeat. |
| `add_review_issue_note` | write | Add a note to a release review issue — to explain a fix, add reviewer context, or give a written answer (code metadata.ai-disclosure-understated takes a note, never a document). Only if `allow_user_note` is true; else 422 ISSUE_NOTES_NOT_ALLOWED. Each call appends a note and cannot be deduplicated: after an unobserved call, compare get_release_review view issues (response_format detailed) with the notes seen before it, and do not resend if unsure. During a hold no read lists notes: the note is in only if the issue level changed to answered after the call. `review_issue_id` comes from get_release_review view issues (view quality_report during a hold). |
| `upload_review_document` | full-write | Upload a PDF/JPG/PNG review document, max 20 MB. To answer a request, pass its review_issue_id: get_release_review view documents lists answerable_issues (accepted types, scope), and a proof_documents_required refusal lists issue_ids and document_types for requests that view may omit. track_ids: the tracks the file covers, from the issue’s affected_tracks, never from another document’s track_ids; a request with scope track is refused without them; otherwise omit only when the file covers the whole release. Never drop review_issue_id to get an upload through. Without it: a general upload. Retry with the same token, key, file and arguments; on 409 idempotency_key_processing, wait and retry (can take 15+ min). After 30 min, check view documents first. A changed file needs a new key. |

### Insights (analytics & artificial streaming) `insights`

| Tool | Gate | Description |
| --- | --- | --- |
| `get_analytics` | read | Streaming analytics summary. Window ≤730 days; `metrics` takes any number of section keys. KUGOU/KUWO/QQMUSIC report weekly: one point carries the whole week — never average per day. `meta` carries `platform_cadence`, `section_granularity`, `sections_as_of` and `sections_complete_through` (later dates still filling in). Sections aggregate over the filter scope (`upc` gives release totals); for per-track rows use `track-*-daily` (needs a `release_id`, `isrc` or `upc` scope) or get_analytics_rankings. `track-listeners-daily` sums per-entry daily counts: not distinct people, not summable across dates. `track-*-daily` refuses tracks × days × platforms over 50,000: narrow the window. `downloads`: daily units (Amazon), net of refunds (can be negative), never streams; no row up to `sections_complete_through.downloads` means zero. `social-*` / `*-engagement` cover social/UGC usage, not streaming: `platform` is a UGC platform, `ugc_platform` narrows them; use, view and play are distinct quantities never summed together or with streams. Selecting any adds `meta.social_availability` (which UGC platforms report each signal); the streaming matrix omits them. Rate-limited ~60/min, plus a separate ~30/min for windows over 90 days; a 429 carries retry_after_seconds. |
| `get_analytics_availability` | read | Static `availability` matrix (per section, per platform) plus `platform_cadence` (daily\|weekly per platform). Account- and date-independent: fetch once, reuse. Read it before get_analytics so an unreported section is treated as unavailable, not an empty chart. |
| `get_analytics_rankings` | read | Top-N rankings by summed streams for a window; `type` tracks with a `upc`/`release_id` filter ranks that release’s tracks. Pick ONE `view`: `leaderboards` — your top artists, tracks or albums (`type` required; `all` returns all three in one call). `placements` — playlists and radio containers driving streams, summed across storefronts. Same scope filters as get_analytics; `limit` 1-50 (default 10). Under a `platform` filter, `availability: not_available_for_platform` means no ranking there and `data` is empty. |
| `query_artificial_streaming` | read | Pick one `view`: `flags` lists Stream Radar warnings by page (optional add-on, 403 without it). `filters`: status, severity, dsp, isrc, release_id (ULID or numeric ID), detected_from/detected_to. `flag_detail`: one flag by `flag_id`. `records`: reported streams behind fees (cursor, `filters`: dsp, start_date/end_date, numeric release_id, isrc). `fee_breakdown`: fees by release for `period` (YYYY-MM). response_format:'detailed' returns the verbatim API response. |

### Finance (statements, transactions, royalties, artist royalties) `finance`

| Tool | Gate | Description |
| --- | --- | --- |
| `query_financials` | read | Query your financial data. Pick ONE `view`: `statements`: your royalty statements, paginated — `filters`: label_id, release_id, isrc, upc, start_date/end_date; group_by="release" rolls totals up per release. `statement_detail`: one statement by `invoice_number` (required). `transactions`: account transactions, paginated — same `filters` and `group_by`; sort with `sort`. `royalty_breakdown`: cursor-paginated — `group_by` is REQUIRED: a comma-separated, ordered subset of: track, dsp, release, territory, period (e.g. "release,dsp"); same `filters`; pass `cursor` to page. Statement line items (CSV) or the invoice PDF: download_statement. |
| `download_statement` | read | Download statement files. `format: 'artist_statement_pdf'`: an artist statement PDF; account_id (account_number UUID), period and save_to_path REQUIRED. `format: 'csv'`: statement line items as a ZIP of one or more CSV files, or a no-data note; save_to_path (ending in .zip) REQUIRED, with invoice_number (exports that statement's whole calendar month) OR start_date and end_date (whole months). `export_status: 'pending'`: the export is still being built and no file was written; repeat the same call every few minutes; if still pending after 30 minutes, stop and tell the user. `previous_export_failed: true`: the last export failed and a new one is queued; if it comes back again, stop and tell the user to contact support. 'ready': saved. `format: 'invoice_pdf'`: the invoice PDF; invoice_number and save_to_path REQUIRED. An existing file is never overwritten (returns FILE_EXISTS). |
| `query_artist_royalties` | read | Read artist royalty data (needs a plan with Artist Royalties). Pick ONE `view`; each takes only the fields listed. `accounts`: your artist accounts and balances (`search`). `account`: one account (`account_id`). `statements`: accounts that have statements (`account_id`, `period`, `search`). `statement`: one period of one account with its transactions (`account_id`, `period`); late royalties or corrections can change it. `transactions`: one account's transactions (`account_id`, `start_date`/`end_date`). `expenses`: expenses (`account_id`, `search`, `start_date`/`end_date`, `committed_status`); `account_id` also lists expenses on releases that artist appears on. `expense`: one expense (`expense_id`). A statement as a PDF, or one too long to return: download_statement. The four lists also take `page` and `per_page` (default 50, max 1000). |
| `manage_artist_expense` | write | Create, edit or delete an artist expense that is not committed. `create`: `idempotency_key` (your own; reuse it only to retry this same create), `date`, `category`, `amount`, and `account_id` or `release_id`. `update`: `expense_id` and only the fields to change; to move an expense from an account to a release, send `release_id` with `account_id: null`; `null` clears `artist_split_percentage` or `description`. `delete`: `expense_id` only. `amount`: not zero, at most 2 decimals, negative only for Adjustment. On UNKNOWN_OUTCOME, do what it says before any retry. A committed expense cannot be edited or deleted. Committing is commit_artist_expense. |
| `commit_artist_expense` | full-write + opt-in | Commit an artist expense as it is stored now: applies it to the artist's balance. FINAL: a committed expense cannot be edited, committed again or deleted. Read it first (query_artist_royalties view expense): its `account` receives it; with no `account`, the artists on its `release` when it is committed do, whatever list it appeared in. If the outcome is unknown, read it again before retrying. |

### Webhooks (off by default — enable via LABELGRID_TOOLSETS) `webhooks`

| Tool | Gate | Description |
| --- | --- | --- |
| `list_webhooks` | read | Read your webhook subscriptions. `view: 'config'` (the default) lists them — URL, subscribed events, active state — or retrieves one when `webhook_id` is given. `view: 'logs'` retrieves the recent delivery log for a webhook (`webhook_id` required): attempts, response codes and outcomes. |
| `manage_webhook` | write | Manage a webhook subscription. Pick ONE `action`: `create` — `fields`: `name`, `url` (your HTTPS endpoint), `events` (see list_reference_data type webhook_event_types); the signing secret is returned ONCE on creation — store it to verify payloads. `update` — supply only the fields to change in `fields`: name, url, events, or is_active (false pauses deliveries). `delete` — permanently removes the subscription. `test` — sends a test event. `rotate_secret` — returns a new signing secret — WARNING: the old secret stops working immediately; update your endpoint or deliveries fail verification. `webhook_id` is required for every action except create. |

### Distribution (full writes) `distribution`

| Tool | Gate | Description |
| --- | --- | --- |
| `upload_asset` | full-write | Upload a finalized track or release asset from a local file. `track_stereo` (WAV/FLAC), `track_dolby` (Dolby Atmos WAV) and `track_lyrics` (LRC) process asynchronously — check state with get_asset (mode info). `release_cover_art` uploads or replaces the static cover art image. `release_motion_square`/`release_motion_tall` upload the animated cover (motion artwork) video, also asynchronous. All assets become immutable once the release is distributed. |
| `delete_asset` | full-write | Delete a track asset (track_*) or an animated cover / motion artwork video (release_motion_*). Allowed only while the parent release is an editable draft. Cover art cannot be deleted. |
| `manage_track_license` | full-write | Manage license documents on a track (cover or cleared sample). `upload` attaches a new license — `file_path` and `type` (cover/sample) required; a cover also needs `original_track_link`, and a track holds one cover: if the upload is refused because one exists, read list_track_licenses and use `update` only to replace that file. `update` replaces the file and/or metadata — `track_license_id` (from list_track_licenses) and `file_path` required. `delete` permanently removes a license and its file — `track_license_id` required; cannot be undone. Immutability-governed once the release is live. |
| `distribute_release` | full-write | Submit a release to the stores/outlets — the FINAL action that sends it out; run_release_checks (check validate) should pass first. The server enforces the account’s weekly submission limit. Reuse the SAME idempotency_key when retrying an unobserved call; without one each call is a new submission. A 422 proof_documents_required carries sendback_at (latest send-back) and requirements, one per request code: {code, issue_code, issue_ids, missing, document_types, insufficient_reasons}. issue_code (may be absent) matches code in view issues. insufficient_reasons (may be absent or empty): why sent files did not count; if any, check verdicts in view documents and upload a corrected file under a new idempotency_key. Reasons also count track licenses (no read shows their verdict) and copies of an insufficient file: if no document on that request’s tracks or whole_release is insufficient, ask for a corrected file; replace a license (manage_track_license action update) only if missing lists track_license. For each, add new proof covering every track the request is about (affected_tracks of each issue in get_release_review view issues; if none are listed, ask, do not guess): upload_review_document with review_issue_id from issue_ids, a type from document_types (empty: no document answers it) and track_ids of the tracks the file covers, or, if missing lists track_license, manage_track_license on each such track. Branch on error code and requirements, not message. |
| `takedown_release` | full-write | Take a release down from ALL outlets/stores — a final action that removes it everywhere it was delivered. Re-distribution is a fresh submission. |
| `confirm_review` | full-write | Confirm a release Preflight QC placed on hold, moving it into distribution review, after reviewing the quality report and accepting the release as-is. blocking_issues_open lists each blocker's id and code: find it by id in get_release_review view quality_report; answer with a note only if its requires_feedback and allow_user_note are both true, else fix it, run refresh_quality_report (refused: stop), then read the report detailed (hold false: stop) until checks_in_progress and stale are false and match the blocker by code (its id can change; none with that code: cleared). Re-read before retrying; stop if still blocking. Safe to repeat. |
| `enable_beatport` | full-write | Request Beatport onboarding for a label. Declined or canceled requests can be submitted again; pending requests and verified labels do not start another request. Confirm the label is correct first. |

<!-- TOOLS:END -->

## Migrating from 0.2.x

Version 0.3.0 is a **breaking release**: the 83 per-endpoint tools were consolidated into 30 tools that select their target with an argument (`entity`, `view`, `action`, `check`, `format`, `target`, `type`). Every 0.2.x capability is preserved — the table below maps each old tool to its new call. Toolsets were regrouped into eight sets (legacy set names are still accepted as aliases in `LABELGRID_TOOLSETS`), and the `webhooks` toolset is now off by default.

| Old tool (0.2.x) | New call (0.3.0) |
| --- | --- |
| `get_me` | `get_account` (`view: 'profile'`) |
| `get_account_summary` | `get_account` (`view: 'balance'`) |
| `revoke_api_token` | `revoke_api_token` (unchanged) |
| `list_reference_data` | `list_reference_data` (now 9 `type` values) |
| `list_issue_definitions` | `list_reference_data` (`type: 'issue_definitions'`) |
| `list_webhook_event_types` | `list_reference_data` (`type: 'webhook_event_types'`) |
| `list_labels` | `search_catalog` (`entity: 'label'`) |
| `list_artists` | `search_catalog` (`entity: 'artist'`) |
| `list_writers` | `search_catalog` (`entity: 'writer'`) |
| `list_publishers` | `search_catalog` (`entity: 'publisher'`) |
| `list_releases` | `search_catalog` (`entity: 'release'`) |
| `list_tracks` | `search_catalog` (`entity: 'track'`) |
| `get_label` | `get_catalog_item` (`entity: 'label'`) |
| `get_artist` | `get_catalog_item` (`entity: 'artist'`) |
| `get_writer` | `get_catalog_item` (`entity: 'writer'`) |
| `get_publisher` | `get_catalog_item` (`entity: 'publisher'`) |
| `get_release` | `get_catalog_item` (`entity: 'release'`) |
| `get_track` | `get_catalog_item` (`entity: 'track'`) |
| `create_label` | `create_catalog_item` (`entity: 'label'`) |
| `create_artist` | `create_catalog_item` (`entity: 'artist'`) |
| `create_writer` | `create_catalog_item` (`entity: 'writer'`) |
| `create_publisher` | `create_catalog_item` (`entity: 'publisher'`) |
| `create_release` | `create_catalog_item` (`entity: 'release'`) |
| `create_track` | `create_catalog_item` (`entity: 'track'`) |
| `update_label` | `update_catalog_item` (`entity: 'label'`) |
| `update_artist` | `update_catalog_item` (`entity: 'artist'`) |
| `update_writer` | `update_catalog_item` (`entity: 'writer'`) |
| `update_publisher` | `update_catalog_item` (`entity: 'publisher'`) |
| `update_release` | `update_catalog_item` (`entity: 'release'`) |
| `update_track` | `update_catalog_item` (`entity: 'track'`) |
| `delete_label` | `delete_catalog_item` (`entity: 'label'`) |
| `delete_artist` | `delete_catalog_item` (`entity: 'artist'`) |
| `delete_writer` | `delete_catalog_item` (`entity: 'writer'`) |
| `delete_publisher` | `delete_catalog_item` (`entity: 'publisher'`) |
| `delete_release` | `delete_catalog_item` (`entity: 'release'`) |
| `delete_track` | `delete_catalog_item` (`entity: 'track'`) |
| `upload_label_image` | `upload_image` (`target: 'label_logo'` \| `'label_logo_dark'` \| `'label_background'`) |
| `upload_artist_photo` | `upload_image` (`target: 'artist_photo'`) |
| `get_track_file` | `get_asset` (`parent: 'track'`, `mode: 'info'`, `asset: 'stereo'` \| `'dolby'` \| `'lyrics'`) |
| `get_release_file` | `get_asset` (`parent: 'release'`, `mode: 'info'`, `asset: 'square'` \| `'tall'`) |
| `get_track_audio_download_url` | `get_asset` (`parent: 'track'`, `mode: 'download_url'`, `asset: 'audio_16'` \| `'audio_24'` \| `'audio_32'` \| `'audio_preview_full'` \| `'audio_preview_clip'`) |
| `list_track_licenses` | `list_track_licenses` (unchanged) |
| `get_track_license` | `list_track_licenses` (`license_id: …`) |
| `list_review_issues` | `get_release_review` (`view: 'issues'`) |
| `get_quality_report` | `get_release_review` (`view: 'quality_report'`) |
| `list_stream_radar_flags` | `query_artificial_streaming` (`view: 'flags'`) |
| `get_stream_radar_flag` | `query_artificial_streaming` (`view: 'flag_detail'`, `flag_id: …`) |
| `list_artificial_streams` | `query_artificial_streaming` (`view: 'records'`) |
| `get_artificial_fee_breakdown` | `query_artificial_streaming` (`view: 'fee_breakdown'`, `period: 'YYYY-MM'`) |
| `get_analytics` | `get_analytics` (unchanged) |
| `get_delivery_queue` | `get_delivery_queue` (`release_id` is now required; returns canonical delivery status) |
| `get_landing_config` | `get_landing_config` (unchanged) |
| `list_statements` | `query_financials` (`view: 'statements'`) |
| `get_statement` | `query_financials` (`view: 'statement_detail'`, `invoice_number: …`) |
| `list_transactions` | `query_financials` (`view: 'transactions'`) |
| `get_royalties_breakdown` | `query_financials` (`view: 'royalty_breakdown'`, `group_by: …`) |
| `download_statement_csv` | `download_statement` (`format: 'csv'`; saves a ZIP to `save_to_path`) |
| `download_statement_invoice` | `download_statement` (`format: 'invoice_pdf'`) |
| `list_webhooks` | `list_webhooks` (`view: 'config'`, the default) |
| `get_webhook` | `list_webhooks` (`view: 'config'`, `webhook_id: …`) |
| `get_webhook_logs` | `list_webhooks` (`view: 'logs'`, `webhook_id: …`) |
| `create_webhook` | `manage_webhook` (`action: 'create'`) |
| `update_webhook` | `manage_webhook` (`action: 'update'`) |
| `delete_webhook` | `manage_webhook` (`action: 'delete'`) |
| `test_webhook` | `manage_webhook` (`action: 'test'`) |
| `rotate_webhook_secret` | `manage_webhook` (`action: 'rotate_secret'`) |
| `validate_release` | `run_release_checks` (`check: 'validate'`) |
| `refresh_quality_report` | `run_release_checks` (`check: 'refresh_quality_report'`) |
| `update_landing_config` | `manage_release_links` (`action: 'update_landing_config'`, `config: …`) |
| `create_release_short_url` | `manage_release_links` (`action: 'create_short_url'`) |
| `add_review_issue_note` | `add_review_issue_note` (unchanged) |
| `upload_track_audio` | `upload_asset` (`target: 'track_stereo'` \| `'track_dolby'` \| `'track_lyrics'`) |
| `upload_release_artwork` | `upload_asset` (`target: 'release_cover_art'`) |
| `upload_release_asset` | `upload_asset` (`target: 'release_motion_square'` \| `'release_motion_tall'`) |
| `delete_track_audio` | `delete_asset` (`target: 'track_stereo'` \| `'track_dolby'` \| `'track_lyrics'`) |
| `delete_release_asset` | `delete_asset` (`target: 'release_motion_square'` \| `'release_motion_tall'`) |
| `upload_track_license` | `manage_track_license` (`action: 'upload'`) |
| `update_track_license` | `manage_track_license` (`action: 'update'`, `track_license_id: …`) |
| `delete_track_license` | `manage_track_license` (`action: 'delete'`, `track_license_id: …`) |
| `distribute_release` | `distribute_release` (unchanged) |
| `takedown_release` | `takedown_release` (unchanged) |
| `confirm_review` | `confirm_review` (unchanged) |
| `enable_beatport` | `enable_beatport` (unchanged) |

## Safety model

The server has three gates. Each is fail-closed: a tool is only registered — and only callable — when its gate is armed.

1. **Reads** — always on. Listing and fetching your catalog, analytics, statements, and so on.
2. **Safe writes** (`LABELGRID_ENABLE_WRITES`, on by default) — day-to-day catalog and account changes: creating and editing draft releases and tracks, labels, artists, writers, publishers, webhooks, landing pages, notes, and uncommitted artist expenses. This tier also includes three irreversible actions: revoking an API token (`revoke_api_token`), deleting catalog items (`delete_catalog_item`), and deleting webhooks or rotating webhook signing secrets (`manage_webhook`, only when the `webhooks` toolset is explicitly enabled). Set `LABELGRID_ENABLE_WRITES=false` to turn these off; for reads only, set `LABELGRID_READ_ONLY=true`, which also turns off full writes.
3. **Full writes** (`LABELGRID_ENABLE_FULL_WRITES`, off by default) — consequential, hard-to-reverse actions. To arm them you must set **both**:

   ```bash
   LABELGRID_ENABLE_FULL_WRITES=true
   LABELGRID_FULL_WRITES_ACK=I accept responsibility for AI-driven distribution actions
   ```

   The acknowledgment string must match exactly, or full writes stay off. When armed, the `distribution` toolset becomes available. These tools can:

   - upload finalized (immutable) track audio and release artwork,
   - upload, update, and delete track licenses,
   - **distribute a release to stores** — a final submission subject to your account's weekly limit,
   - **take a release down from all stores**,
   - confirm a held release into review,
   - request Beatport onboarding for a label; declined or canceled requests can be submitted again.

   Committing an artist expense applies it to the artist's balance and cannot be undone. It needs full writes plus `LABELGRID_ENABLE_EXPENSE_COMMITS=true`. Like every full write, it is not turned off by `LABELGRID_ENABLE_WRITES=false`; `LABELGRID_READ_ONLY=true` turns it off.

Leaving `LABELGRID_ENABLE_FULL_WRITES` unset is the safe default: your AI assistant can prepare and validate everything, but the irreversible submission stays a deliberate, opt-in step.

## Rate limits & errors

Every tool returns either the API's JSON payload or a **structured error** — never a raw protocol failure — so your assistant can reason about what went wrong. The error shape is:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "The submitted data was invalid.",
    "status": 422,
    "errors": { "title": ["The title field is required."] }
  }
}
```

Common codes: `TOKEN_INVALID` (401 — check your token), `FORBIDDEN` (403 — plan/permission or a locked field, with the server's code passed through), `NOT_FOUND` (404), `VALIDATION_FAILED` (422, with `errors`, or the server's own code when the 422 carries one), `RATE_LIMITED` (429), `SERVER_ERROR` (5xx), `NETWORK_ERROR`, and `FILE_NOT_FOUND` / `UPLOAD_FAILED` for local file operations.

**Rate limits.** A `429` is surfaced with a `retry_after_seconds` field (from the API's `Retry-After` header). The server does **not** auto-retry — your client decides when to try again. Analytics is limited to roughly 60 requests per minute.

## Contributing

Issues and pull requests are welcome. An API-coverage drift check runs in CI against a committed snapshot of the public API document and fails when the snapshot gains an endpoint this server does not expose (refresh the snapshot with `node scripts/fetch-openapi.mjs`). This repo uses:

- **TypeScript** (strict ESM), Node 20+, with `@modelcontextprotocol/server` and `zod` as the only runtime dependencies.
- **[Biome](https://biomejs.dev)** for lint + format (`npm run lint`).
- **[Vitest](https://vitest.dev)** for tests (`npm test`).

Local workflow:

```bash
npm ci
npm run build        # tsc
npm test             # unit tests
npm run lint         # biome
npm run leak-guard   # repository hygiene scan
npm run gen-docs     # regenerate the tool table above (after build)
```

Every tool is a thin declaration — one HTTP call plus response shaping, no client-side business logic. Please keep it that way: validation and rules belong on the server. The tool table in this README is generated (`npm run gen-docs`); edit tool descriptions in `src/tools/`, not the table.

## Legal notices

These disclosures are also surfaced at runtime: in the MCP `instructions` field your client receives on initialize, and on stderr at startup. The text below mirrors the runtime constants in `src/legal.ts`.

- **Summary.** This software is provided AS-IS, without warranty of any kind, express or implied. By using it you accept sole responsibility for your use of the LabelGrid API and for every action taken by any AI client or agent you connect to this server, including write operations against your LabelGrid account. Your use of the API through this server is governed by the LabelGrid API Terms of Service and Acceptable Use Policy. This server does not bypass server-side protections such as rate limits, plan entitlements, or terms enforcement. See [LICENSE](./LICENSE) (MIT).
- **Full writes.** When full writes are armed: distribution submissions, takedowns, and immutable file uploads initiated by an AI agent have real, potentially irreversible consequences for your releases on streaming platforms and stores. By setting the `LABELGRID_FULL_WRITES_ACK` acknowledgment variable you accepted that all such actions are your sole responsibility.
- **Data handling.** This server transmits your LabelGrid catalogue and account data to the AI client you configure. Choosing that client, and disclosing that data flow where required, is your responsibility.

## License

[MIT](./LICENSE) © LabelGrid
