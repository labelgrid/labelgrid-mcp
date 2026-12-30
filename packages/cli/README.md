# LabelGrid CLI

[![CI](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml)

`@labelgrid/cli` — the official command-line tool for [LabelGrid](https://labelgrid.com), the music distribution platform. Manage your catalog, releases, files, analytics, royalty accounting, webhooks, and distribution from the terminal or from scripts. The CLI is a thin, typed wrapper over the LabelGrid public API — every rule and validation stays on the server, and `--json` gives you the raw API response for scripting.

## Install

Node.js 20+ is required.

```bash
# Install globally
npm install -g @labelgrid/cli
labelgrid --version

# Or run on demand without installing
npx -y @labelgrid/cli auth whoami
```

The installed command is `labelgrid`.

## Authentication

You need a LabelGrid API token. API access is part of LabelGrid's [API plans](https://help.labelgrid.com/en/integrations/api-overview): sign in to your LabelGrid dashboard, go to **Profile → API Tokens**, and create a token. Treat it like a password — never commit it or paste it into a shared chat.

The CLI resolves a token in this order:

1. **`LABELGRID_API_TOKEN` environment variable** — highest precedence; ideal for CI and one-off shells.
2. **The stored token** from `labelgrid auth login` — on macOS it lives in the system Keychain (the token never touches the filesystem); on other platforms in `~/.config/labelgrid/credentials`, written mode `0600`.
3. **The `--token <token>` flag** — lowest precedence; for CI systems that inject secrets as arguments.

```bash
# Interactive setup: paste the token when prompted (or pipe it in)
labelgrid auth login

# Verify which account the resolved token belongs to
labelgrid auth whoami

# Remove the stored token
labelgrid auth logout
```

In CI, prefer the environment variable:

```bash
export LABELGRID_API_TOKEN=...   # from your CI secret store
labelgrid catalog search --type release --json
```

The CLI does not print a token it holds: the environment token, each --token value, and the stored token when the command read it, are masked wherever an API response, an argument or an error message would show one.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `LABELGRID_API_TOKEN` | Your API token (highest-precedence credential). |
| `LABELGRID_API_URL` | Override the API base URL (the `--api-url` flag beats it). |
| `LABELGRID_TIMEOUT_MS` | JSON request timeout in milliseconds, default `60000` (the `--timeout` flag beats it). |
| `LABELGRID_TRANSFER_TIMEOUT_MS` | Upload/download transfer timeout in milliseconds, default `600000` (the `--transfer-timeout` flag beats it). |

## Global flags

Every command accepts these, written before or after the subcommand:

| Flag | Purpose |
| --- | --- |
| `--json` | Print the raw API response as JSON (for scripts and `jq`). |
| `--token <token>` | Supply a token on the command line (lowest precedence). |
| `--api-url <url>` | Override the API base URL for this invocation. |
| `--yes` | Skip confirmation prompts on destructive commands. |
| `--timeout <ms>` | JSON request timeout in milliseconds, a whole number from 1 to 2147483647 (a value outside that range is ignored with a warning). |
| `--transfer-timeout <ms>` | Upload/download transfer timeout in milliseconds, with the same range and warning. |

## Transfer progress

When stderr is an interactive terminal, `upload` and `download` show a single,
in-place line with the bytes transferred (and the total when known), refreshed
about twice a second. Progress is silent when stderr is not a TTY (piped or
redirected) or under `--json`, so scripts and machine-readable output are never
polluted. Cover-art uploads use a small buffered request and show no incremental
progress.

## Command groups

Run `labelgrid --help` or `labelgrid <group> --help` for full usage. One example per group:

### `auth` — authentication and token management

`login`, `logout`, `whoami`, `token-revoke [--token-id <id>]`

```bash
labelgrid auth whoami
```

### `catalog` — labels, artists, writers, publishers, releases, tracks

`search`, `get <id>`, `create`, `update <id>`, `delete <id>` — pick the kind with `--type label|artist|writer|publisher|release|track`. `search` takes repeatable `--filter k=v` pairs (passed through verbatim — the API owns validation); `create`/`update` take the payload as `--fields <json>` or `--fields-file <path>`. Release and track creates honor `--idempotency-key` to dedupe a retried call. When a create with the same key already succeeded, the repeat creates nothing new while the API keeps that key: the output is `replayed: true`, a `note`, and the earlier response under `data` (`null` when no copy was kept), so the record's `id` is at `data.id`. Check `replayed` before reading `id`. After a refused call, or once the key has expired, the same command runs as a new create.

```bash
labelgrid catalog search --type release --filter label_id=123 --per-page 20
```

### `release` — the release lifecycle

`validate <id>` (safe, repeatable), `distribute <id>` (final, confirmed), `takedown <id>` (final, confirmed), `confirm-review <id>` (final, confirmed), `landing-config <id>`, `short-url <id>`. When a `distribute` with the same `--idempotency-key` already succeeded, the repeat submits nothing new while the API keeps that key, and returns `replayed: true`, a `note`, and the earlier response under `data`. After a refused call, or once the key has expired, the same command submits the release.

`short-url` accepts a release's `public_id` (ULID) or positive numeric `id`.
Both return the same short URL for the same release.

```bash
labelgrid release validate 456
labelgrid release short-url 01ARZ3NDEKTSV4RRFFQ69G5FAV
```

### `track` — alias guidance

Tracks are catalog entities; `labelgrid track` prints the equivalent `catalog --type track` commands.

```bash
labelgrid catalog search --type track --filter release_id=456
```

### `upload` — finalized asset uploads

`labelgrid upload <file> --track <id>|--release <id> --type stereo|dolby|lyrics|cover-art|motion-square|motion-tall`. Track types (`stereo`, `dolby`, `lyrics`) need `--track`; release types (`cover-art`, `motion-square`, `motion-tall`) need `--release`.

```bash
labelgrid upload ./master.wav --track 789 --type stereo
```

### `download` — track audio and statement files

`--track <id> --type audio_16|audio_24|audio_32|preview_full|preview_clip`, or `--statement <invoice> --type csv|invoice`. Both write to `--out <absolute-path>`; add `--force` to overwrite an existing file. A track download that does not return the whole file (any status other than 200, a redirect included, or no bytes) is an error, and an existing file is left as it was.

A statement download checks the answer before it writes. `--type invoice` saves only a status 200 `application/pdf` answer whose bytes start with `%PDF-` and hold `%%EOF` in their last 1024 bytes. Anything else is an error, and an existing file is left as it was. A 404 is reported as the API's own error.

`--type csv` saves the export of the statement's whole calendar month as a ZIP, which can hold several CSV files or a note that there is no data. `--out` must end in `.zip`, and an existing file is refused before any request unless `--force` is given. While the export is being built the command exits 1 with `EXPORT_PENDING` and writes nothing: an export can take more than 15 minutes, so run it again every few minutes, and if it is still pending 30 minutes after the first run, or after the last reported failure, stop and contact support. When the previous export failed, the command says so with the same code and exit status and, under `--json`, `details.previous_export_failed: true`; a new export is then queued. If it says so again for the same export, stop and contact support. The failure is reported once, to whichever client asks first, so a plain pending answer does not prove that the previous export worked.

```bash
labelgrid download --statement 00000000-0000-4000-8000-000000000001 --type invoice --out /tmp/invoice.pdf
labelgrid download --statement 00000000-0000-4000-8000-000000000001 --type csv --out /tmp/statement.zip
```

### `asset` — delete a track or release asset file

`labelgrid asset delete --track <id> --type stereo|dolby|lyrics` or `--release <id> --type motion-square|motion-tall`. Allowed only while the parent release is an editable draft.

```bash
labelgrid asset delete --track 789 --type lyrics
```

### `license` — track license documents (cover/sample clearances)

`list`, `add`, `update`, `delete` — files are `.pdf`/`.jpg`/`.jpeg`/`.png`.

```bash
labelgrid license add --track 789 --file ./clearance.pdf --type cover
```

### `statement` — royalty statements

`list` (with `--filter` and `--group-by release`), `get <invoice>`

```bash
labelgrid statement list --filter start_date=2026-01-01 --filter end_date=2026-03-31
```

### `transactions` — account transactions

```bash
labelgrid transactions list --group-by release
```

### `royalties` — royalty breakdowns and artificial-streaming data

`breakdown` (cursor-paginated; `--group-by` is an ordered subset of `track,dsp,release,territory,period`), `artificial-streams`, `artificial-fee --period YYYY-MM`

```bash
labelgrid royalties breakdown --group-by release,dsp --filter start_date=2026-01-01
```

### `artist-royalties` — artist accounts, statements and expenses

Reads: `accounts`, `account <account>`, `statements`, `statement <account> --period <p>`, `download-statement <account> --period <p> --out <path>`, `transactions --account <account>`, `expenses` (`--status committed|uncommitted`), `expense <id>`. An account is its `account_number` (a UUID); a period is `YYYY-MM` or a quarter such as `Q12026`. `expenses --account` also lists expenses on releases that artist appears on. `download-statement` saves only a PDF.

Writes: `create-expense`, `update-expense <id>` (only the flags given are sent; `--clear-account`, `--clear-release`, `--clear-split` and `--clear-description` each remove one), `delete-expense <id>`, `commit-expense <id>`. Expenses can be created, edited and deleted until they are committed. Committing applies an expense to the artist's balance and cannot be undone: its `account` receives it, or with no account, the artists on its release as they are when the commit is posted. `commit-expense` reads the expense, shows its terms, with the signed amount that reaches the balance (`ledger_amount`), and the recipient, and then prompts. The preview of an expense with an account also names its release, when it has one. If a term would be masked because it holds the API token, stderr does not confirm that the terms are written, or the API returns no usable ETag for the expense, the command stops before the prompt and commits nothing (`PREVIEW_INCOMPLETE`). After you confirm, it reads the expense again and commits nothing if a term or the ETag changed (`PREVIEW_STALE`; stderr names each shown term that changed) or if it is committed by then (`ALREADY_COMMITTED`). The commit then carries the ETag of the expense you were shown, so the API refuses it and writes nothing if the expense changed at any point since (`PRECONDITION_FAILED`). This check covers the expense's own record. It does not cover the artists or royalty splits of its release, which can still change before the commit is posted. When the committed record differs from the preview, the command names each change and ends with `COMMITTED_WITH_CHANGES` (exit 1). After a prompted commit, a committed record that does not show its terms or recipient ends the command with `COMMITTED_UNVERIFIED` (exit 1); the expense is committed. With `--json`, each of these two errors is one object on stdout with the committed record under `error.details.expense`. With `--yes` the committed record is printed as returned and is not compared.

`expense <id>` prints the expense's `etag`. Pass it as `--if-match` to `update-expense`, `delete-expense`, or `commit-expense` with `--yes`, and the write is refused with `PRECONDITION_FAILED`, writing nothing, if the expense changed since that read. Then read the expense and decide again before sending anything. Without `--if-match`, `update-expense`, `delete-expense` and `commit-expense --yes` make no such check. An `--if-match` given twice, or taken as the value of the option before it, is a usage error and sends nothing. The value includes its double quotes, so take it from `--json` output with `jq -r .etag`, without backslashes, and keep it quoted in the shell.

`create-expense` sends its request only after stderr confirms its idempotency key is written; if stderr reports a failure or has not confirmed within 5 seconds, nothing is sent (`KEY_NOT_SHOWN`). If the outcome is unclear, look for the expense with `labelgrid artist-royalties expenses` (every page; without `--status`) first; when it is not listed and the first request made with that key was under 24 hours ago, send the same create again with the same `--idempotency-key`, flags and token.

```bash
labelgrid artist-royalties statement 3f2b6c1e-9a4d-4c8b-a1e2-0f5d7c9b8a61 --period Q12026
labelgrid artist-royalties create-expense --account 3f2b6c1e-9a4d-4c8b-a1e2-0f5d7c9b8a61 \
  --date 2026-02-01 --category Mastering --amount 150.00 --split 50

etag="$(labelgrid --json artist-royalties expense 123 | jq -r .etag)"
labelgrid artist-royalties update-expense 123 --amount 175.00 --if-match "$etag"
```

### `analytics` — streaming analytics

`get --start <date> --end <date> --metrics <list>` (max 730-day window; any number of section keys per request), optionally `--platform`, `--release-id`, `--isrc`, `--upc`. `availability` prints the section-by-platform availability matrix and each platform's reporting cadence (daily or weekly).

```bash
labelgrid analytics get --start 2026-06-01 --end 2026-06-28 --metrics streams,listeners
labelgrid analytics availability
```

### `webhook` — webhook subscriptions

`list`, `get <id>`, `create`, `update <id>`, `delete <id>`, `test <id>`, `rotate-secret <id>`, `logs <id>`. `create`/`update` take `--fields <json>` or `--fields-file <path>` with `name`, `url` (the HTTPS endpoint receiving deliveries), and `events` (the event-subscription object — see the [API documentation](https://help.labelgrid.com/en/integrations/api-overview) for the event types). The create response carries the signing secret ONCE — store it to verify incoming payloads.

```bash
labelgrid webhook create --fields-file ./hook.json
labelgrid webhook logs 42
```

### `review` — release review issues, QC reports and review documents

`issues --release <id>`, `quality-report --release <id> [--refresh]`, `note --issue <id> --text <t>`. Preflight QC is an optional add-on; without it the API returns a 403, surfaced verbatim.

```bash
labelgrid review issues --release 456
```

When a review asks for documents (a `proof_documents_required` refusal), answer it from the terminal. With `--json`, a refused `release distribute` prints `sendback_at` and, under `requirements`, each open request with its review issue ids; add new proof for each, covering every track the request is about:

- `documents --release <id>` lists the release's review documents in the API's summary view, each with the ids of the tracks it covers, then whether an upload is possible now (`can_upload`), the documents on the release against `max_documents`, the documents this round, and each open request an upload can answer: its review issue id, the document types it accepts, and its scope (the whole release, or specific tracks). At the limit, only an upload answering a listed request is accepted; `labelgrid review issues --release <id> --json` lists the tracks a request is about (`affected_tracks`); if it lists none, confirm the tracks before uploading. With `--json` the response is printed as sent: each row carries `track_ids`, or `tracks` against an API without the summary view.
- `upload-document --release <id> --file <path> --type <type> [--issue <id>] [--tracks <ids>] [--idempotency-key <key>]` uploads a PDF, JPG or PNG of up to 20 MiB. `--type` is one of `ai_statement`, `rights_proof`, `artist_authorization`, `split_sheet` or `remix_authorization`. To answer a request, pass its review issue id as `--issue`: the `id` from `labelgrid review issues` or from `documents`, not the issue code in the refusal. Without `--issue` the upload is a general one. `--tracks` takes comma-separated track ids; with none, the document covers the whole release, and a request about specific tracks needs at least one of them. The command shows the exact upload and asks for confirmation (`--yes` skips it). It copies the file to a private temporary directory before the prompt and sends that copy, so the bytes sent are the ones you confirmed even if the file changes while the prompt is open; the copy is removed afterwards, also when the command is interrupted with Ctrl-C or ended by SIGTERM or SIGHUP.
- `download-document --release <id> --document <id> [--out <path>] [--force]` prints a temporary download link as JSON, or with `--out <absolute-path>` saves the file there without printing the link.

Every upload carries an idempotency key, printed to stderr before the request is sent. The upload is refused and nothing is sent when the key would be masked in the output, or when stderr reports a failure or has not confirmed the key within 5 seconds (`KEY_NOT_SHOWN`). If an upload's outcome is unclear (a timeout, a dropped connection), retry with the same `--idempotency-key`, token, file and arguments. A 409 `idempotency_key_processing` means the first attempt is still running or its outcome is still being settled, which can take 15 minutes or more: wait and retry the same way. A retry more than 30 minutes after the first attempt can run as a new upload, so check `labelgrid review documents` first. A retry answered with "stored; record not returned" means the upload was stored: list the release's documents and check the request's state. When the answer comes from an earlier upload with the same key, the output says that this upload stored nothing new (with `--json`, `replayed: true` and a `note`); read the request's state with `labelgrid review issues --release <id>`, because a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new key; without `--idempotency-key` each run generates a fresh one.

```bash
labelgrid review documents --release 456
labelgrid review upload-document --release 456 --file ./rights.pdf --type rights_proof --issue 9012 --tracks 789,790
labelgrid review download-document --release 456 --document 31 --out /tmp/rights.pdf
```

### `beatport` — Beatport onboarding

`enable --label <id> --listed <yes|no> --genres <list>` — request Beatport onboarding (confirmed). `--listed` says whether the label is already on Beatport; with `--listed yes`, also pass `--label-name` (the name as listed there). `--genres` takes one or more comma-separated Beatport genre names. Optional: `--release-link`, `--artists`, `--schedule`. Declined or canceled requests can be submitted again; pending requests and verified labels do not start another request.

```bash
labelgrid beatport enable --label 123 --listed no --genres "House,Tech House"
```

## `--json` and scripting

By default the CLI prints human-readable tables and `key: value` text. With `--json` it prints the **raw API response** to stdout, so it composes with `jq` and shell pipelines. A `release distribute` or release/track `catalog create` that the API answered from an earlier call with the same `--idempotency-key` prints `{ replayed, note, data }`, with that response under `data`:

```bash
# Every live release id
labelgrid catalog search --type release --filter is_live=1 --json | jq -r '.data[].id'

# Bulk operations are shell loops (with --yes for non-interactive confirms)
labelgrid catalog search --type track --filter release_id=456 --json \
  | jq -r '.data[].id' \
  | while read -r id; do labelgrid catalog get "$id" --type track --json; done
```

**Exit codes:** `0` success · `1` API or structured error · `2` usage error (bad flags/arguments). Errors print as one line `CODE: message` on stderr; under `--json` the error JSON is also printed to stdout, so a pipeline can parse failures too:

```text
NOT_FOUND: No release found with that id.
```

Common codes match the API: `TOKEN_INVALID` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `CONFLICT` (409), `PRECONDITION_FAILED` (412, the write was refused against the ETag sent: read the expense and decide again, never resend automatically), `VALIDATION_FAILED` (422, with field errors), `RATE_LIMITED` (429), `SERVER_ERROR` (5xx), plus local ones such as `NO_TOKEN`, `INVALID_PATH`, `FILE_EXISTS`, and `NETWORK_ERROR`. When the API sends its own code with a 403, 404, 409, 422 or 5xx (for example `TRIAL_PROHIBITED` or `unsupported_audio_format`), that code is reported instead of the generic one; match on the specific codes you handle and fall back to the HTTP status.

## Destructive commands and confirmation

Destructive commands — `catalog delete`, `release distribute`, `release takedown`, `asset delete`, `license delete`, `webhook delete`, `webhook rotate-secret`, `auth token-revoke`, `beatport enable`, `artist-royalties delete-expense`, `artist-royalties commit-expense` — prompt before acting:

```text
About to distribute release 456 to the stores.
Type y to confirm:
```

Anything other than `y`/`yes` aborts (exit 1) before any API call. Pass `--yes` to skip the prompt in scripts. `artist-royalties commit-expense` reads the expense before its prompt and makes no change when the read does not show the terms it states or carries no usable ETag, when a term would be masked or when stderr does not confirm the terms. It reads it again after the confirmation, making no change when a term or the ETag changed or it is already committed, and ties the commit to the expense shown. With `--yes` it sends the commit directly, without the reads, and checks for a change only when `--if-match` is given.

**How this differs from the LabelGrid MCP server:** the [MCP server](https://www.npmjs.com/package/@labelgrid/mcp) is driven by an AI agent, so its consequential actions are gated behind environment variables including an explicit acknowledgment sentence — nothing at runtime can ask a human. At a terminal, **you** are present for every command: the interactive confirmation (or your deliberate `--yes`) is the acknowledgment, so the CLI needs no environment arming.

## Download & upload safety

**Downloads** write with a deliberate discipline:

- `--out` must be an **absolute path** whose parent directory exists (symlinked parents are resolved; a dangling link is rejected).
- The write is **exclusive**: an existing file is never overwritten — you get `FILE_EXISTS` unless you pass `--force`.
- Track audio downloads fetch a short-lived signed URL from the API and then download the bytes directly from storage — your API token is never sent to the storage host.

**Uploads** are guarded before any byte leaves your machine:

- Each `--type` has a file-extension allowlist (for example `stereo` accepts `.wav`/`.flac`; `cover-art` accepts common image formats), so the CLI cannot be pointed at an arbitrary file.
- Symlinks are resolved first and the allowlist is applied to the real target.
- The parent flag must match the type: track asset types require `--track`, release asset types require `--release`.
- Uploaded assets become immutable once the release is distributed — upload final files before distributing.

## License

[MIT](./LICENSE) © LabelGrid
