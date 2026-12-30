# Changelog

All notable changes to `@labelgrid/cli` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `labelgrid release short-url <id>` accepts a release's `public_id` (ULID)
  as well as its numeric `id`. The CLI sends ULIDs as strings even when they
  contain only digits.
- `labelgrid artist-royalties expense <id>` prints the expense's `etag`.
  `update-expense`, `delete-expense`, and `commit-expense` with `--yes`, take it
  as `--if-match`: the write is refused with `PRECONDITION_FAILED`, and nothing
  is written, when the expense changed since that read. An `--if-match` given
  twice, or taken as the value of the option before it, is a usage error.

### Changed

- A prompted `commit-expense` now sends the `ETag` of the expense it showed, so
  the API refuses the commit when the expense changed at any point after that
  read. This closes the window that the second read only narrowed. It does not
  cover the artists or royalty splits of the expense's release. When the API
  returns no usable `ETag`, the command stops with `PREVIEW_INCOMPLETE` before
  the prompt. With `--yes` and no `--if-match`, no such check is made.
- An expense write no longer follows a redirect: a 3xx answer is
  `UNKNOWN_OUTCOME`. A commit is done only on a 200.

## [0.6.0] - 2026-12-23

### Added

- `labelgrid artist-royalties`: artist accounts and balances, statements
  (`statement`, and `download-statement` for the PDF), an account's
  transactions, and artist expenses (`expenses`, `expense`). Expenses that are
  not committed can be created, edited and deleted (`create-expense`,
  `update-expense`, `delete-expense`); `commit-expense` applies one to the
  artist's balance after showing its terms and recipient and asking to
  confirm. A write is reported as done only when its response shows it;
  otherwise the command fails with `UNKNOWN_OUTCOME` and says what to read
  first. A refused token on these commands prints `UNAUTHORIZED` with advice.
  Without `--yes`, `commit-expense` reads the expense again after the
  confirmation and stops with `PREVIEW_STALE` if its terms or recipient
  changed; this narrows the window before the commit but does not close it,
  and a commit whose result differs from the preview exits 1 with
  `COMMITTED_WITH_CHANGES`. The preview and both comparisons include
  `ledger_amount`, the signed amount that reaches the balance. After a
  prompted commit, a committed record that does not show its terms or
  recipient exits 1 with `COMMITTED_UNVERIFIED`; with `--json`, each of these
  two errors is one object on stdout with the committed record under
  `error.details.expense`. Without `--yes`, an expense that either read shows
  as already committed stops with `ALREADY_COMMITTED`. `create-expense` sends
  nothing until stderr confirms its idempotency key is written; when stderr
  reports a failure or has not confirmed within 5 seconds, or when the key
  would be masked in the output, it stops with `KEY_NOT_SHOWN`.
  `update-expense` takes `--clear-split` and `--clear-description`. Outside
  `--json`, text from the API is printed with control characters escaped.
  `download-statement` writes nothing unless the download starts with the PDF
  signature and has the PDF end marker in its last 1024 bytes.

### Changed

- Depends on `@labelgrid/core` 0.5.0 (was 0.4.1).
- With `--json`, a refused `release distribute` prints `sendback_at` and
  `requirements` when the API sends them.
- `labelgrid review documents` points to `labelgrid review issues --json` for
  the tracks a request is about, and says to confirm the tracks when it lists
  none.

### Fixed

- A usage error and an `UNEXPECTED_ERROR` line never print a value given with
  `--token`, as typed or trimmed, or the token the command read.
- Every token a command holds (the environment token, each `--token` value,
  and the stored token when the command read it) is masked in what the
  command prints, whichever one it used; `--json` output stays valid JSON
  when a value is masked; `create-expense` stops with `KEY_NOT_SHOWN` when
  its key overlaps any of them. The usage error a `buildProgram()` parse
  rejects with has those tokens masked. A `--tracks` usage error shows the
  whole value received.
- A `--force` download of an empty response never removes a `.partial-<pid>`
  file it did not create.
- A download with `--force` reports its size without reading the destination
  back. On a filesystem without hardlinks, a download never removes a file
  that was already there and never writes through a path swapped in during
  the copy.
- A program built with buildProgram() masks the environment token as it is
  when a parse starts and when an error is masked, and the token a command
  resolved, also when the environment changed after the program was built.
- The review upload-document prompt masks a token held in the --tracks value or
  in the track list it shows.
- auth login refuses a --token that is blank after trimming (NO_TOKEN); the
  stored token is kept.
- download --statement --type invoice checks the answer before writing: it must
  be a status 200 application/pdf answer whose bytes start with %PDF- and hold
  %%EOF in their last 1024 bytes; anything else fails and an existing file is
  kept.
- download --statement --type csv saves the export of the statement's whole
  calendar month as a ZIP, which can hold several CSV files or a no-data note.
  --out must end in .zip. While the export is being built the command exits 1
  with EXPORT_PENDING and writes nothing; run it again every few minutes, for
  up to 30 minutes. When the previous export failed, the error says so and has
  details.previous_export_failed: true under --json; a new export is then
  queued. The file must start and end as a ZIP does; anything else fails and an
  existing file is kept.
- review upload-document sends nothing unless its idempotency key line was shown
  unmasked and stderr confirmed it (KEY_NOT_SHOWN); under --json the error
  reaches stdout even when stderr cannot be written.
- A timeout above 2147483647 ms is ignored with a warning instead of making
  every request fail.
- artist-royalties commit-expense commits nothing when a term of its preview
  would be masked or stderr does not confirm the preview (PREVIEW_INCOMPLETE);
  an account expense's preview names its release.
- review upload-document says when the answer comes from an earlier upload with
  the same idempotency key and this one stored nothing new: `replayed: true` and
  a note come with the record, which stays under `data`; when the record is not
  returned they come with the `--json` receipt, and the plain-text receipt line
  carries the note.
- `release distribute` and release/track `catalog create` now say when the API
  answered from an earlier successful call with the same idempotency key: the
  output is `{ replayed: true, note, data }`, with the earlier response under
  `data` (a created record's `id` is at `data.id`), instead of looking like a
  new success.
- A blank `--idempotency-key` is refused on these commands; it used to turn off
  the retry protection.
- A download checks, publishes or removes its temporary file only while the
  path still names the file it created. When the save directory is replaced
  during a download, it removes and publishes nothing there, fails with
  `INVALID_PATH` and says that a partial file may remain in the original
  directory; before, it could delete another download's partial file.

## [0.5.0] - 2026-12-01

### Added

- `labelgrid review documents --release <id>` lists a release's review
  documents in the API's summary view, each with the ids of the tracks it
  covers (`track_ids`; against an API without the summary view, rows carry
  `tracks` and the table reads either). It shows whether an upload is
  possible now, the documents on the release against `max_documents`, the
  documents this round, and, at the limit, that only an upload answering a
  listed request is accepted; then each open request an upload can answer,
  with the document types it accepts and its scope.
- `labelgrid review upload-document --release <id> --file <path> --type <type>`
  uploads a PDF, JPG or PNG review document of up to 20 MiB, optionally
  answering a request (`--issue`, the review issue id) for specific tracks
  (`--tracks`). It confirms the exact upload first and sends a private copy
  taken before the prompt, so the bytes sent are the bytes confirmed. It
  prints its idempotency key before sending so an unclear outcome can be
  retried with `--idempotency-key` and the same token, file and arguments. A
  409 `idempotency_key_processing` means the first attempt is still running
  or its outcome is still being settled, which can take 15 minutes or more; a
  retry more than 30 minutes after the first attempt can run as a new upload,
  so check `labelgrid review documents` first. A replay the API marks with
  `Idempotency-Response-Unavailable: true` is reported as stored without its
  record (with `--json`,
  `{ "stored": true, "record_unavailable": true, "release_id": "<id>" }`),
  exit 0. Any other success without a document id is `UNKNOWN_OUTCOME`,
  exit 1, pointing to `labelgrid review documents`.
- `labelgrid review download-document --release <id> --document <id>` prints a
  temporary download link, or with `--out` saves the file without printing the
  link.

### Changed

- Depends on `@labelgrid/core` 0.4.1 (was 0.3.0).

### Fixed

- `labelgrid download --track` treats any storage status other than 200, and
  an empty body, as an error: nothing is written and a file replaced with
  `--force` keeps its original bytes. Storage redirects are no longer
  followed, so a 3xx is an error too; a download link that is not an http(s)
  URL is refused; and a transfer that stops part-way is reported as
  `DOWNLOAD_FAILED` instead of `WRITE_FAILED`.
- `labelgrid download --track`, `labelgrid review issues --release` and
  `labelgrid review quality-report --release` now take a numeric id or a
  public id, and `labelgrid review note --issue` a numeric id, so a value such
  as `..` is a usage error instead of a request to another route. Every
  `review` `--release` flag accepts both forms.

## [0.4.0] - 2026-11-23

### Changed

- `labelgrid analytics get` help states the API's current limits: a window of
  up to 730 days and any number of section keys per request.
- Error codes follow the API more closely, which can change what a script
  matches on. When the API sends its own code (`code` or `error_code`), a 403,
  404, 409, 422 or 5xx error now reports that code instead of `FORBIDDEN`,
  `NOT_FOUND`, `CONFLICT`, `VALIDATION_FAILED` or `SERVER_ERROR`; without one,
  the generic code is kept. A field-validation 422 still reports
  `VALIDATION_FAILED`. Errors printed with `--json` may also carry `details`
  and `blocking_issues`.
- Depends on `@labelgrid/core` 0.3.0 (was 0.2.1).

### Fixed

- `labelgrid upload --type stereo` accepts only `.wav` and `.flac`, matching
  what the API accepts.
- `labelgrid beatport enable` takes the onboarding details the API requires:
  `--listed <yes|no>` and `--genres <list>` (required), `--label-name` (when
  listed), and the optional `--release-link`, `--artists` and `--schedule`.
  The command sent no request body before, so the API refused every request.

## [0.3.3] - 2026-09-30

### Changed

- `labelgrid beatport enable` no longer describes onboarding as one-time. Its
  help text says declined or canceled requests can be retried, and the
  confirmation prompt says a pending request will not be duplicated.

## [0.3.2] - 2026-08-05

### Changed

- `labelgrid analytics get --help` closes with a note that sections aggregate
  over the filter scope, so `--upc` returns release totals rather than per-track
  rows, and that per-track daily output comes from the `track-streams-daily` and
  `track-listeners-daily` sections.

### Fixed

- The command's header comment said the endpoint accepts section keys out of
  the 37 available. It takes 47.

## [0.3.1] - 2026-08-05

### Changed

- `labelgrid analytics get --platform` help text lists `AMAZON`, which the API
  accepts. The option has always been passed through to the API unchanged, so
  no previously working command changes behavior.

## [0.3.0] - 2026-07-27

### Added

- `labelgrid analytics availability` — prints the section-by-platform
  availability matrix and the per-platform reporting cadence.

### Changed

- **Breaking:** `labelgrid analytics get` now requires `--metrics` (1–12
  section keys), matching the API contract.
- `--platform` accepts all 10 platforms, including `DEEZER`, `BOOMPLAY`,
  `AWA`, `AUDIOMACK`, `KUGOU`, `KUWO`, and `QQMUSIC`.
- The reporting window cap rose from 30 to 400 days.

## [0.2.0] - 2026-07-23

### Added

- Global `--timeout <ms>` and `--transfer-timeout <ms>` flags, plus the
  `LABELGRID_TIMEOUT_MS` and `LABELGRID_TRANSFER_TIMEOUT_MS` environment
  variables, to configure the JSON request and transfer timeouts. The flag beats
  the env var; a non-positive-integer value is ignored with a warning.
- `upload` and `download` now show an in-place transfer-progress line on an
  interactive terminal (bytes transferred, and the total when known). It is
  silent when stderr is not a TTY or under `--json`.

### Changed

- `download` now streams the file body straight to disk instead of buffering
  the whole file in memory, so large track assets and statements download with
  flat memory use. The `wx`-exclusive / `--force` overwrite discipline is
  unchanged.

### Fixed

- `download` now writes to a temp sibling and moves it into place atomically
  only after the transfer succeeds. A failed or interrupted download no longer
  leaves a partial file at `--out`, and `--force` no longer truncates an
  existing good file before the new download completes — the original is kept
  untouched if the transfer fails.

## [0.1.1] - 2026-07-20

### Changed

- `release confirm-review` now asks for confirmation before calling the API,
  matching the other final release actions (`distribute`, `takedown`).
  Non-interactive scripts pass `--yes`, as before.

## [0.1.0] - 2026-07-20

### Added

- Initial release of the `labelgrid` command-line tool — a thin wrapper over
  the LabelGrid public API sharing its client (`@labelgrid/core`) with the
  `@labelgrid/mcp` server.
- Command groups: `auth` (login/logout/whoami/token-revoke), `catalog`
  (search/get/create/update/delete across labels, artists, writers,
  publishers, releases, tracks), `release` (validate/distribute/takedown/
  confirm-review/landing-config/short-url), `upload`, `download`, `asset`,
  `license`, `statement`, `transactions`, `royalties`, `analytics`,
  `webhook`, `review`, and `beatport`.
- Token handling: `LABELGRID_API_TOKEN` env var, a stored credential via
  `labelgrid auth login` (macOS Keychain, or a `0600` credentials file on
  other platforms), and a `--token` flag — resolved in that order. All
  output is scrubbed so a token value can never be echoed.
- Output modes: human-readable tables by default, the raw API response under
  `--json`. Exit codes: `0` success, `1` API/structured error, `2` usage.
- Destructive commands prompt `Type y to confirm` (skippable with `--yes`).
- Download safety: `--out` must be absolute, writes are exclusive
  (no overwrite without `--force`). Upload safety: per-type file-extension
  allowlists with symlink resolution.
