# Changelog

All notable changes to `@labelgrid/core` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

`@labelgrid/core` is primarily an internal shared client for the LabelGrid MCP
server and CLI — there are no API-stability promises before 1.0.

## [Unreleased]

### Added

- `updateArtistExpense`, `commitArtistExpense` and `deleteArtistExpense` take
  an optional precondition, the `ETag` of an earlier read, and send it
  unchanged as `If-Match`. When the expense no longer matches, the API writes
  nothing and the result is `PRECONDITION_FAILED`, saying to read the expense
  and decide again. A malformed or missing tag in a precondition is refused
  without a request. The tag covers the expense's own record, not the artists
  or royalty splits of its release.
- `readArtistExpense` reads one expense with the `ETag` of that same response;
  `withExpenseEtag` puts it beside the record's fields. `exchange()` returns
  the response's `ETag` as `etag`.

### Changed

- After an unclear commit or delete, the advice no longer says that a committed
  or missing expense proves that this request did it.
- An expense write no longer follows a redirect: a 3xx answer is
  `UNKNOWN_OUTCOME`. A commit is done only on a 200.

## [0.5.0] - 2026-12-23

### Added

- `LabelGridClient.exchange()`: sends one request and returns its result with
  the HTTP status (0 when no response arrived) and whether the response,
  success or error, carried `Idempotency-Replayed: true`. The verbs return the same results as before.
- Artist royalties helpers: the expense categories and editable fields, checks
  for an account number, a statement period, an expense id, a release
  reference, an expense date and an idempotency key, the endpoint path
  builders, `withAccessHint` (a 401 becomes `UNAUTHORIZED` with advice that
  covers a plan without Artist Royalties and a refused token), and
  `createArtistExpense`, `updateArtistExpense`, `commitArtistExpense` and
  `deleteArtistExpense`, each done only when its response shows the write, and
  otherwise `UNKNOWN_OUTCOME` saying what to read before acting again. A
  create is done only on a 201 whose uncommitted record shows every field sent
  and no account or release that was not sent; an edit only on a 200 whose
  uncommitted record shows every field sent, a cleared account or release
  included. A date sent is shown only by a record dated that day, alone or
  followed by a time of day. The writes send only the editable fields, refuse
  an empty edit, an expense id that is not a positive integer, a date that is
  not `YYYY-MM-DD` or a create without a valid idempotency key, without a
  request, and report a request that throws as `UNKNOWN_OUTCOME`. A lost
  create, and a create answered while the first request is still running, say
  to look for it among committed and uncommitted expenses first, and only when
  it is not listed, within 24 hours of the first request made with that key,
  to send it again with the same idempotency key, fields and token.
  `hasAtMostTwoDecimals` checks an artist split.
- `exchange()` sends an `idempotencyKey` given without `idempotency: true`.
- `maskValues`, `maskDeep` and `maskFields`.

### Changed

- A refused request keeps `sendback_at` and `requirements` on the error when
  the API sends them, passed through verbatim.
- A failed upload to storage logs a fixed reason (a known network code,
  `timeout`, `aborted` or `network error`), never text from the error.

### Fixed

- parseTimeoutMs rejects a value above 2147483647 ms, the largest delay Node's
  timers accept.
- `postMultipart` marks a success the API returned again for the same
  idempotency key with `replayed: true` (type `MultipartResult`). Other results
  are unchanged.

## [0.4.1] - 2026-12-01

### Added

- A 201 with a zero-byte body that carries `Idempotency-Response-Unavailable:
  true` (a replayed request whose stored response has no body) returns
  `{ data: null, replayUnavailable: true }`, its own member of `ApiResult`, so
  its `data` is typed `null`. Every other response is returned as before.

## [0.4.0] - 2026-11-29

### Added

- `postMultipart` takes an optional fifth argument
  `{ idempotency, idempotencyKey, maxBytes, expectIdentity }`.
  `idempotency: true` adds an `Idempotency-Key` header, as it does for `post`
  and `put`; for `postMultipart`, an explicit `idempotencyKey` is sent even
  without `idempotency: true`. With `maxBytes` (a
  non-negative safe integer, otherwise `INVALID_LIMIT`) or `expectIdentity`
  (the `dev` and `ino` the caller checked), the file is read through one
  handle that does not follow a final symbolic link. A symlink or a path that
  is not a regular file returns `FILE_NOT_FOUND`, a different file than the
  one checked `FILE_CHANGED`, and a file over the limit `FILE_TOO_LARGE`, all
  before any request is sent.
- An array value in `postMultipart`'s extra fields is sent as one `name[]` part
  per item, in order.

Existing calls without the new argument send exactly what they sent before.

## [0.3.0] - 2026-11-23

### Changed

- A 422 response that carries its own `error_code` or `code` keeps that code on
  the normalized error instead of `VALIDATION_FAILED`, as 403, 404, 409 and 5xx
  responses already did. A 422 without one, or with the generic
  `validation_failed`, still maps to `VALIDATION_FAILED`.

### Security

- Log redaction also masks string values under keys containing `url` or
  `link`, and replaces any URL inside other logged strings, since a URL can
  carry an access token in its query string.

## [0.2.4] - 2026-11-09

### Changed

- Writer field guidance states that `ipi` is required when `pro` is new or
  changed, and that a duplicate writer name is refused with a 422.

## [0.2.3] - 2026-09-30

### Changed

- Public API `error_code` and `details` fields are preserved on normalized
  errors, including typed 404 and 5xx responses.
- Normalized errors also preserve the API's `blocking_issues` field, which
  lists the review issues that block a confirm-review request.

## [0.2.2] - 2026-08-20

### Added

- Catalog entities now declare whether their delete endpoint accepts a
  replacement, allowing clients to expose reassignment only for writers and
  publishers.
- `LabelGridClient.delete()` accepts optional query parameters while preserving
  the existing request URL byte-for-byte when none are supplied.

### Changed

- Writer and publisher delete guidance now names every reference that can block
  deletion.

## [0.2.1] - 2026-08-05

### Changed

- The catalog entity descriptions carried by this package were tightened. The
  `RELEASE_LOCKED_FIELDS` caveat now lives only on the tool it applies to
  instead of being repeated for every entity. Field requirements, paths and
  exported types are unchanged.

## [0.2.0] - 2026-07-23

### Added

- `MAX_UPLOAD_BYTES` (4 GiB) upload ceiling and a `FILE_TOO_LARGE` structured
  error. An oversized file is now rejected with an honest size-and-limit
  message instead of being mislabeled `FILE_NOT_FOUND`.
- `mintUpload`, `putToPresignedUrl` and `commitUpload` — the presigned upload
  flow's three steps are now individually exported and composed by
  `uploadViaPresignedUrl`, so an alternate transport can reuse mint + commit and
  swap only the byte-transfer step. Pure refactor; no behavior change.
- `LabelGridClient.getRaw(path, query?)` — an authenticated raw GET for file
  downloads that returns the live response for streaming, or the same
  normalized structured error as the JSON path, honoring the raw transfer
  timeout. Consolidates the duplicated authed-download helpers that lived in the
  MCP and CLI packages.

### Changed

- Presigned-URL uploads now stream the file from disk with an explicit
  `Content-Length` header instead of buffering the whole file into memory, so
  peak memory stays flat regardless of file size. (An explicit `Content-Length`
  is required — S3-compatible presigned PUTs reject a chunked body with 411.)
- Multipart uploads no longer make a redundant in-memory copy of the file bytes
  before building the form Blob.
- `UploadOptions` accepts an optional `onProgress` callback, invoked with the
  running byte count as the presigned PUT streams (for a transfer-progress UI).

### Fixed

- Multipart uploads (cover art, license documents) now use the longer raw
  transfer timeout instead of the 60s JSON request timeout, so a large file on
  a slow uplink is no longer aborted mid-upload.
- `raw()` now composes a caller-supplied `AbortSignal` with the transfer-timeout
  signal (`AbortSignal.any`) instead of letting the caller's signal silently
  replace and disable the timeout.
- Presigned-upload progress reporting now forwards a source-stream error onto
  the composed request body, so a file that becomes unreadable mid-transfer
  fails cleanly as `UPLOAD_FAILED` instead of raising an unhandled stream error.

## [0.1.0] - 2026-07-20

### Added

- Initial release, extracted from the `@labelgrid/mcp` server: the LabelGrid
  public-API HTTP transport with structured errors and timeouts, presigned-URL
  and multipart upload flows with extension allowlists and symlink resolution,
  upload content-type resolution, the catalog-entity registry, and stderr-only
  logging with secret redaction.
