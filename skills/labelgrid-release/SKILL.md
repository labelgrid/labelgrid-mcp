---
name: labelgrid-release
description: Release music through LabelGrid end to end — draft the release and its tracks, upload audio and artwork, validate, review the quality report, distribute to stores, and track delivery — using the LabelGrid MCP server and/or the labelgrid CLI, choosing the right vehicle for each step.
---

# Releasing music through LabelGrid

This skill walks an agent through the full release lifecycle on the LabelGrid public
API, and — just as importantly — tells you **which vehicle to reach for at each step**.

LabelGrid ships two tools over the same API surface (both thin wrappers — every rule
and validation lives on the server, so the two behave identically):

- **`@labelgrid/mcp`** — the Model Context Protocol server. 38 consolidated tools your
  AI client calls directly. Best for reasoning steps: drafting metadata, reading
  validation output, inspecting review issues.
- **`@labelgrid/cli`** — the `labelgrid` command-line tool. The same API from a shell,
  with `--json` for pipelines. Best for moving file bytes and for batch/CI work.

Everything below names the **exact tool, selector, flag, and environment variable** for
each vehicle. Nothing here is invented — if a step exists in only one vehicle, that is
called out.

## 1. Pick the right vehicle

| Step type | Vehicle | Why |
| --- | --- | --- |
| Judgment / reasoning — draft release & track metadata, resolve genre/language/outlet IDs, read validation errors, inspect review issues | **MCP tools** | The agent reasons over structured JSON already in context; no shell required. |
| Byte-moving & batch — upload audio/artwork, download masters/statements, loop over many releases or tracks, run in CI | **CLI** (`labelgrid …`) | Streams file bytes, pipes `--json` to `jq`, and drives shell loops. **Available only when the environment can execute shell commands.** |
| Final gated actions — distribute, takedown, confirm a QC hold | **Either** | The MCP path is gated behind the full-writes acknowledgment (env vars); the CLI path prompts for interactive confirmation. |

Rule of thumb: **reason with MCP, move files and batch with the CLI.** When only one is
available, it can do the whole job — each vehicle gates the consequential steps its own
way (full-writes arming for MCP, confirmation prompts for the CLI); neither path skips
the gate.

### Setup & safety gates (read once)

Both vehicles authenticate with a LabelGrid API token
(`LABELGRID_API_TOKEN`; the CLI can also store it via `labelgrid auth login`). The MCP
server has three fail-closed gates:

1. **Reads** — always on.
2. **Safe writes** (`LABELGRID_ENABLE_WRITES`, on by default) — reversible, draft-stage
   changes: creating/editing draft releases and tracks, labels, artists, notes, landing
   pages.
3. **Full writes** (`LABELGRID_ENABLE_FULL_WRITES`, **off by default**) — consequential,
   hard-to-reverse actions: finalized (immutable) asset uploads, `distribute_release`,
   `takedown_release`, `confirm_review`. To arm them the user sets **both**:

   ```bash
   LABELGRID_ENABLE_FULL_WRITES=true
   LABELGRID_FULL_WRITES_ACK='I accept responsibility for AI-driven distribution actions'
   ```

   The acknowledgment must match exactly or full writes stay off.

Confirm which account your token belongs to (and see the release submission limit/quota)
before doing anything else:

- MCP: `get_account` with `view: 'profile'`
- CLI: `labelgrid auth whoami`

## 2. The end-to-end release workflow

### Step 1 — Look up reference data

Resolve the IDs and codes the create calls expect (genre, language, contributor role,
territory, outlet). Do this first so metadata is valid on the first write.

- MCP: `list_reference_data` with `type:` one of `genres`, `genre_categories`,
  `languages`, `contributor_roles`, `instruments`, `distro_outlets`, `territories`,
  `issue_definitions`, `webhook_event_types`. The same datasets are also MCP **resources**
  at `labelgrid://reference/{type}` — read the resource directly if your client surfaces
  resources, otherwise use the tool.
- Also resolve the owning label (and any existing artists) with
  `search_catalog` (`entity: 'label'` / `'artist'`), or CLI
  `labelgrid catalog search --type label` / `--type artist`.

### Step 2 — Create the draft release

A release is created in **DRAFT** state; you add tracks to it next.

- MCP: `create_catalog_item` with `entity: 'release'` and `fields`.
  Required on create: `content_type`, `label_id`, `artists`, `titles`, `cat` (catalog
  number), `artwork_ai_usage`, `primary_genre_id`. Many optional fields (release/original
  dates, copyright lines, extra genres, per-outlet URLs). `idempotency_key` is honored for
  releases.
- CLI: `labelgrid catalog create --type release --fields '<json>'` (or
  `--fields-file <path>`), optionally `--idempotency-key <key>`.

Capture the returned release `id` (on a replayed create it is at `data.id`) — every later step
needs it.

### Step 3 — Add each track

One call per track, against the release id from Step 2.

- MCP: `create_catalog_item` with `entity: 'track'` and `fields`.
  Required on create: `release_id`, `disc`, `track_num`, `composition_type`, `artists`,
  `audio_ai_usage`, `composition_ai_usage`, `commercial_samples`, `audio_language`,
  `contributors`, and `recording_country` (ISO 3166-1 alpha-2, e.g. `"US"`). Optional:
  `titles`, `isrc`, `iswc`, `writers`, `publishers`, `splits`, and more. `idempotency_key`
  is honored for tracks.
- CLI: `labelgrid catalog create --type track --fields '<json>'`.

### Step 4 — Upload audio and artwork

Finalized files. **These become immutable once the release is distributed — upload the
final versions before distributing.**

- **CLI (preferred when a shell is available)** — streams the file bytes. Uploads need
  no arming here because a file can simply be re-uploaded until the release is
  distributed; the irreversible step (distribute) keeps its own gate in both vehicles:

  ```bash
  labelgrid upload ./master.wav --track <track-id> --type stereo
  labelgrid upload ./cover.jpg  --release <release-id> --type cover-art
  ```

  Track types (`--track`): `stereo` (`.wav`/`.flac`), `dolby` (`.wav`),
  `lyrics` (`.lrc`/`.txt`). Release types (`--release`): `cover-art` (image),
  `motion-square`, `motion-tall` (`.mp4`/`.mov`). Each type enforces an extension
  allowlist.

- **MCP (when no shell is available)** — `upload_asset` with `target:` one of
  `track_stereo`, `track_dolby`, `track_lyrics`, `release_cover_art`,
  `release_motion_square`, `release_motion_tall`, plus `id` (the track id for `track_*`,
  the release id for `release_*`) and a local `file_path`. **`upload_asset` is in the
  `distribution` toolset — it requires full writes armed** (see the safety gates above).
  Audio and motion artwork process asynchronously; check state with `get_asset`
  (`mode: 'info'`).

### Step 5 — Validate (free, repeatable — always before distribute)

Validation changes nothing and is safe to run as many times as you like.

- MCP: `run_release_checks` with `check: 'validate'`. It returns a human-readable
  `errors` list and a machine-readable `errors_structured` list of anything that would
  block distribution.
- CLI: `labelgrid release validate <release-id>`.

Fix any problems (Step 6 below), then re-run validate until it is clean.

### Step 6 — Review the quality report (if the account has Preflight QC)

Preflight QC is an optional add-on. If the account has it, review the customer-facing
quality report before confirming the release.

- MCP: `get_release_review` with `view: 'quality_report'`. Re-run the checks with
  `run_release_checks` (`check: 'refresh_quality_report'`) — the server applies an hourly
  refresh budget. Without the add-on the API returns a 403, surfaced verbatim.
- CLI: `labelgrid review quality-report --release <release-id>` (add `--refresh` to re-run
  the checks first).
- If Preflight QC placed the release **on hold**, accept it with `confirm_review` (MCP,
  full-write) or `labelgrid release confirm-review <release-id>` (CLI; prompts for
  confirmation) after reviewing. Accepting the hold sends the release onward toward
  distribution — do it only on explicit user direction, never to "unstick" a workflow.
  If confirmation returns `blocking_issues_open`, each entry in `blocking_issues` gives
  only an issue `id` and `code`. Read `get_release_review` with `view: 'quality_report'`
  and `response_format: 'detailed'` (it also shows `hold`, `stale` and
  `checks_in_progress`; `view: 'issues'` is empty during a hold) and find each blocker by
  `id`; if one is not there, stop and report it. When its `requires_feedback` and
  `allow_user_note` are both true and its `status` is `confirmed`, answer it with a note;
  otherwise fix it on the release. A blocker with `accepts_document: true` also takes a
  document: `upload_review_document` with the blocker's `id` as `review_issue_id`, a
  `type` from its `accepted_document_types`, and `track_ids` for the tracks the file
  covers, taken from its `affected_tracks`. Upload it once. During a hold an upload starts
  no new check and does not by itself clear the blocker: the blocker still needs its note
  or its fix, and confirmation is refused until then. After a fix, re-run the checks:
  until then the report shows the findings from before the fix or none (`stale` is true)
  and confirmation is refused. Call `run_release_checks` (`check: 'refresh_quality_report'`); if it is
  refused, stop and report its `error.code`. Then read the report again with
  `response_format: 'detailed'` until `checks_in_progress` and `stale` are both false.
  The re-run can give an issue a new `id`, so find the blocker by its `code`; if no issue
  with that `code` is listed, the fix cleared it. Read its `level` again before retrying
  confirmation; if it is still `blocking`, stop and tell the user: never add another note
  or upload another document to retry.

### Step 7 — Distribute (final, consequential)

The final submission that sends the release to the stores. Validate should pass first.
The server enforces the account's weekly submission limit.

- MCP: `distribute_release` — a **full-write** tool, so full writes must be armed and
  acknowledged. Pass `idempotency_key` and **reuse the same value** if you retry an
  unobserved call.
- CLI: `labelgrid release distribute <release-id>` — prompts for confirmation
  interactively (that confirmation is the acknowledgment); add `--idempotency-key <key>`
  for a safe retry. `--yes` skips the prompt for non-interactive scripts — an agent
  passes it only when the user has explicitly instructed distributing that exact
  release, never on its own initiative.

**If distribution is refused for missing proof:**

- `proof_documents_required` (the tool result's `error.code`) means the release was sent
  back and still needs proof. The error carries `sendback_at` (the latest send-back) and
  `requirements`, one entry per request code: `issue_ids`, `missing`, `document_types`,
  and when present `issue_code` (the `code` that `view: 'issues'` shows for that issue)
  and `insufficient_reasons`.
- For every id in `issue_ids`, read the issue (`get_release_review`, `view: 'issues'`):
  its `affected_tracks` are the tracks the request is about. Then read
  `view: 'documents'`: `upload.answerable_issues` gives, per listed request, the accepted
  types and the `scope`. The `track_ids` on the documents in that view belong to files
  already uploaded. Never copy them into a new upload.
- Add NEW proof for each request, covering every track it is about. A review document:
  `upload_review_document` with `review_issue_id`, an accepted `type`, and `track_ids`
  for exactly the tracks the file covers. A request whose `scope` is `track` is refused
  without `track_ids`: always list the tracks the file covers for it. For any other
  request, leave `track_ids` out only when the file covers the whole release: a document
  with no tracks counts for every track. If an upload without `track_ids` is refused
  because a track link is required, the request is track-scoped: pass its tracks. A licence,
  when `missing` lists `track_license`: `manage_track_license` with `action: 'upload'`
  and `type` on each of those tracks (a cover also needs `original_track_link`; a track
  holds one cover, so if one exists check `list_track_licenses` and decide with the user
  whether to replace it before using `update`). When `missing` lists both, either
  answers.
- A request can be missing from `answerable_issues` although the refusal lists
  `review_document` for it. Then use the refusal's `issue_ids` and `document_types`. If
  that upload is refused, use the licence route when `missing` lists `track_license`;
  otherwise report the refusal to the user. Never drop `review_issue_id` to get an
  upload through: a general upload does not answer the request.
- A document judged insufficient does not answer a request. `insufficient_reasons` may be
  absent or empty; when it lists reasons (such as `unsigned` or `track_not_named`), they
  cover every file judged insufficient for that request, not one file. Before asking the
  user to replace a file, read `view: 'documents'` and check each file's `verdict` and
  `verdict_reason`; ask only for the files judged insufficient, with a file that fixes
  the reason. Uploading the same file again does not help: a copy keeps its verdict.
  Upload a corrected or replacement file under a new `idempotency_key`; reuse a key only
  to retry the same unchanged upload whose outcome you did not see.
- `insufficient_reasons` also counts track licences, and no read shows a licence's
  verdict. When it lists reasons and no document in `view: 'documents'` has `verdict`
  `insufficient`, the file judged insufficient can be a licence on one of the request's
  tracks or a copy of a file judged insufficient before. Do not tell the user that no
  file was judged insufficient: give the reasons and ask for a corrected file. Replace
  the licence when `missing` lists `track_license` (`list_track_licenses` for its id,
  then `manage_track_license` with `action: 'update'` and the new file), or upload a
  document of a type in `document_types`.
- If the issue lists no affected tracks, do not pick a track. The refusal message may
  name the tracks; show it to the user and confirm before asking for or uploading a
  file. Never branch on the message text.

### Step 8 — Track delivery

Watch the per-outlet delivery pipeline (statuses such as pending review, processing,
scheduled, complete, error).

- MCP: `get_delivery_queue` — one entry per (release, outlet); filter by `release_id`,
  `outlet_id`, or `status`.
- The CLI has no delivery-queue command — use the `get_delivery_queue` MCP tool for this
  read.

## 3. Common branches

### Fixing validation errors

Read `errors_structured` from `run_release_checks` (`check: 'validate'`), then make a
**targeted** edit and re-validate:

- MCP: `update_catalog_item` with the matching `entity` (`'release'` or `'track'`) and
  only the fields you are changing.
- CLI: `labelgrid catalog update <id> --type release|track --fields '<json>'`.

Drafts are freely editable. Once a release is submitted or distributed some fields lock —
changing one returns a 403 with code `RELEASE_LOCKED_FIELDS` naming exactly which fields
cannot change.

### A store row is off or gives a reason

- Read the release with `get_catalog_item` (`entity: 'release'`): each `dsp_configs` row
  has `enabled`, `last_ineligibility_reason_code` and `ineligibility_detail`. Concise
  `search_catalog` rows carry neither `enabled` nor the code, and only part of the detail:
  read the release itself. `enabled` and the code are independent: a row can be on and
  still give a code, so read both.
- A non-null `ineligibility_detail` means that store does not take the release's genre
  (`ineligibility_detail.genre_name`; the code is for example `genre_not_allowed`).
  `ineligibility_detail.suggested_genres` lists genres the store accepts and can be
  empty. Changing the genre is the user's call: show the options and never pick one
  without asking.
- Another `last_ineligibility_reason_code` with a null detail: tell the user the code and
  do not guess a fix. A null code gives no reason. Branch on these fields, not on any
  text.

### Review issues after submission

- MCP: `get_release_review` with `view: 'issues'` — each issue carries a `code` (see
  `list_reference_data` `type: 'issue_definitions'`), severity, a `level` and
  `allow_user_note`. Explain a fix or add context with `add_review_issue_note` on an
  issue whose `allow_user_note` is true (`review_issue_id` is the issue's `id` from the
  issues view, or from `view: 'quality_report'` while the release is on hold). Each issue
  also carries `accepts_document` and `accepted_document_types`: whether an issue of this
  kind takes a document, and of which types. They do not say that an upload is accepted
  now, and an issue whose `level` is `answered` is not answered again. Both stay the same
  after an upload: before uploading, read `view: 'documents'` and do not upload a file
  that is already listed for that issue.
- CLI: `labelgrid review issues --release <release-id>` and
  `labelgrid review note --issue <issue-id> --text "<note>"`.
- Route on `level`: `blocking` (fix it, or answer it when it asks for an answer),
  `answered` (your reply is in and LabelGrid acts next: do not add the same answer
  again, even though `requires_feedback` is still true), `requires_feedback` (it needs
  your answer), `informational`. The issue with code `metadata.ai-disclosure-understated`
  is answered with a note saying how the audio was made, never with a document. Some
  issues take neither a note nor a document and must be fixed on the release.
- Answer with a note only when the issue's `allow_user_note` is true; `requires_feedback`
  does not tell you that. A note to an issue with `allow_user_note: false` is refused
  (`ISSUE_NOTES_NOT_ALLOWED`): fix it on the release, or upload a document when
  `view: 'documents'` lists the issue in `answerable_issues`. If `upload_review_document`
  is refused with `DOCUMENT_ISSUE_NOT_ACCEPTING`, read the same issue again by its `id`
  before switching to a note, and switch only if it shows `allow_user_note: true`,
  `status` `confirmed` and a `level` other than `answered`. If `allow_user_note` is
  missing from the read, read it again; if it is still missing, stop and tell the user.
  A note never replaces proof that a `requirements` entry or `answerable_issues` still
  asks for, and the proof-of-rights checks below still apply. Branch on the tool result's
  `error.code` (it carries the API's `error_code`) and `allow_user_note`, never on the
  message; with the CLI, pass `--json` to read a refusal as JSON.
- Notes carry `verdict`, `awaiting_explanation` and `customer_reason`. A null `verdict`
  with `awaiting_explanation: true` is a decision whose explanation is pending.
- A note is 10 to 2,000 characters and every call appends one. After a call whose
  outcome you did not see, read the issue with `response_format: 'detailed'` and compare
  with the note ids and text you saw before the call. If you cannot tell whether your
  note is there (an older note with the same text, or other new notes), report it as
  unresolved and do not resend. While the release is on hold no read lists notes
  (`view: 'issues'` is empty and the quality report carries none), so an empty read does
  not mean the note is missing: the note is in only if the issue's `level` was not
  `answered` before the call and is `answered` after it; otherwise report it as
  unresolved and do not resend.
- Proof of rights on an approved release: `customer_review.post_approval_ask` on the
  release (`issue_id`, `due_at`, `answered`, and where the API sends them `revision` and
  `opened_at`). `attention_owner` stays `none`, so check the field itself, also when you
  found the issue in `view: 'issues'`. When you show the request to the user, note its
  `issue_id`, `revision` and `opened_at`: a higher `revision` is an amended request,
  another `opened_at` is a new one. Before any write: read the release again and require
  a non-null `post_approval_ask`; read `view: 'issues'` and require the issue with that
  id to have `status` `confirmed`; read its `custom_description` and check it still says
  what the user approved. If the request is closed, its text changed, or one of the
  three noted values changed, appeared or is gone, stop and tell the user. The request
  can list several numbered items (files to upload, questions to answer in a note): do
  each one that is not done yet. After an amendment, do not send again what you already
  sent for an earlier item; if you cannot tell which items are done, ask the user.
  `answered: true` does not mean every item is done, and a later item can be added.
  Where `revision` is present, an amendment raises it and returns `answered` to `false`;
  a request amended before the API sent `revision` can still show `answered: true`.
  Where it is absent, `answered` can stay `true` after an item is added: compare the
  text. A document for a later item or a later request needs a new `idempotency_key`.

### Taking a release down

Removes it from **all** outlets — final and consequential; re-distribution afterward is a
fresh submission.

- MCP: `takedown_release` — **full-write** (same arming as distribute).
- CLI: `labelgrid release takedown <release-id>` — prompts interactively (or `--yes`).

### Analytics and royalties after release

- MCP: `get_analytics` with `start_date`, `end_date` (both `YYYY-MM-DD`, window capped
  at 730 days) and `metrics` (required, any number of section keys in one request); optionally narrow
  by `platform` (e.g. `SPOTIFY`, `APPLE_MUSIC`, `DEEZER`, `AUDIOMACK`, `KUGOU`),
  `release_id`, `isrc`, `upc`, or `artist_names`. Call `get_analytics_availability`
  first to see which sections each platform reports and each platform's reporting
  cadence (KUGOU, KUWO and QQMUSIC report one point per week — do not average it
  across days).
- MCP: `query_financials` with `view:` `statements`, `statement_detail`, `transactions`,
  or `royalty_breakdown` (for `royalty_breakdown`, `group_by` is required — an ordered
  subset of `track,dsp,release,territory,period`).
- CLI: `labelgrid analytics get --start <date> --end <date>`,
  `labelgrid royalties breakdown --group-by release,dsp`,
  `labelgrid statement list`, `labelgrid transactions list`.

## 4. Safety notes

- **Never arm full writes silently.** `distribute_release`, `takedown_release`,
  `confirm_review`, and `upload_asset` only run when the user has set
  `LABELGRID_ENABLE_FULL_WRITES=true` **and** the exact `LABELGRID_FULL_WRITES_ACK`
  sentence. The user sets these — do not instruct them to bypass the gate, and do not
  treat a missing acknowledgment as something to work around. If a full-write tool is not
  available, that is the safe default doing its job: prepare and validate everything, and
  leave the irreversible submission as a deliberate, opt-in human step.
- **Destructive CLI commands prompt.** `release distribute`, `release takedown`,
  `release confirm-review`, `catalog delete`, `asset delete`, `license delete`,
  `beatport enable`, and the other destructive commands ask for confirmation before any
  API call. `--yes` skips the prompt only when the operator has deliberately chosen
  non-interactive mode — an agent never adds `--yes` on its own initiative.
- **Validation is free and repeatable — always validate before distribute.**
  `run_release_checks` (`check: 'validate'`) / `labelgrid release validate` changes
  nothing; run it, fix `errors_structured`, and re-run until clean, then distribute.
- **Uploads are immutable after distribution.** Upload the final audio and artwork before
  the distribute step; there is no editing them once the release is out.
- **The API owns validation.** Both tools are thin wrappers — pass fields through and let
  the server's structured errors (`VALIDATION_FAILED` with a field map, `FORBIDDEN` with
  the server's code) guide the fix. Never fabricate an ID, code, or field name; resolve it
  from `list_reference_data` or a `search_catalog` lookup.
