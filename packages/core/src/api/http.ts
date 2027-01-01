/**
 * The single typed HTTP client for the LabelGrid public API.
 *
 * Every tool goes through this client. It owns transport, header injection,
 * query serialization, optional idempotency keys and — critically — error
 * normalization: HTTP failures are turned into a structured {@link ApiError}
 * and returned, never thrown. Business rules live server-side; this file is
 * transport only (no retries, no queues).
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { contentType } from './content-types.js';

/** Hard ceiling on a single response body, in bytes/characters. */
const MAX_RESPONSE_BYTES = 10_000_000;

/**
 * Default byte ceiling for buffered multipart uploads when a caller does not
 * pass a tighter endpoint limit (100 MiB). Large audio/video binaries use the
 * streaming presigned-URL flow in `upload.ts` instead.
 */
export const DEFAULT_MULTIPART_MAX_BYTES = 100 * 1024 * 1024;

function isReadOnlyMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD';
}

function formatTimeout(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

function timeoutMessage(method: string, timeoutMs: number, whileReading: boolean): string {
  const duration = formatTimeout(timeoutMs);
  const phase = whileReading ? ' while reading the response' : '';
  if (isReadOnlyMethod(method)) {
    return `The request timed out after ${duration}${phase}. Try again, or narrow the request.`;
  }
  return `The ${method.toUpperCase()} request timed out after ${duration}${phase}. The change may already have completed; check state before retrying, or reuse the same idempotency key if supported.`;
}

function cancelledMessage(method: string): string {
  if (isReadOnlyMethod(method)) return 'The request was cancelled.';
  return `The ${method.toUpperCase()} request was cancelled. The change may already have completed; check state before retrying.`;
}

function responseTooLargeMessage(method: string, status: number, declaredLength?: number): string {
  const head =
    declaredLength !== undefined
      ? `The response is ${declaredLength} bytes, over the ${MAX_RESPONSE_BYTES}-byte limit.`
      : `The response body exceeds the ${MAX_RESPONSE_BYTES}-byte limit.`;
  if (isReadOnlyMethod(method)) {
    return `${head} Narrow the request with pagination or filters.`;
  }
  return `${head} The ${method.toUpperCase()} request may already have completed (status ${status}); check state before retrying.`;
}

const signalToController = new WeakMap<AbortSignal, AbortController>();
const signalFinalizer = new FinalizationRegistry<Array<() => void>>((cleanups) => {
  for (const cleanup of cleanups) cleanup();
  cleanups.length = 0;
});

/**
 * Combines multiple AbortSignals into one. Uses native `AbortSignal.any()`
 * when available (Node 20.3+), falling back to an `AbortController` with
 * explicit disposal and WeakRef/FinalizationRegistry cleanup for Node 20.0–20.2
 * compatibility so completed scopes never retain listeners on long-lived signals.
 */
function combineSignals(signals: readonly AbortSignal[]): {
  signal: AbortSignal;
  dispose: () => void;
} {
  if (signals.length === 1) return { signal: signals[0], dispose: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([...signals]), dispose: () => {} };
  }
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, dispose: () => {} };
    }
  }
  const combinedSignal = controller.signal;
  signalToController.set(combinedSignal, controller);
  const weakController = new WeakRef(controller);
  const cleanups: Array<() => void> = [];
  const unregisterToken = {};
  const dispose = (): void => {
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
    signalFinalizer.unregister(unregisterToken);
  };
  const onAbort = (source: AbortSignal): void => {
    const target = weakController.deref();
    dispose();
    target?.abort(source.reason);
  };
  for (const s of signals) {
    const listener = (): void => onAbort(s);
    s.addEventListener('abort', listener, { once: true });
    cleanups.push(() => s.removeEventListener('abort', listener));
  }
  signalFinalizer.register(combinedSignal, cleanups, unregisterToken);
  return { signal: combinedSignal, dispose };
}

export type ApiError = {
  code: string;
  message: string;
  status: number;
  field?: string;
  suggestion?: string;
  retry_after_seconds?: number;
  errors?: unknown;
  details?: unknown;
  /** Actionable release-review issues returned when confirm-review is blocked. */
  blocking_issues?: unknown;
  /** Structured validation detail passed through verbatim from the API (422). */
  errors_structured?: unknown;
  /** The latest send-back of a refused resubmission, passed through verbatim. */
  sendback_at?: unknown;
  /** What each open review request still needs, passed through verbatim. */
  requirements?: unknown;
};

/**
 * The marked replay is its own member: a 201 with a zero-byte body that carries
 * `Idempotency-Response-Unavailable: true`, a replayed request whose stored
 * response kept no body. The request ran; its record was not returned, so its
 * `data` is always null.
 */
export type ApiResult<T = unknown> =
  | { data: T; replayUnavailable?: undefined }
  | { data: null; replayUnavailable: true }
  | { error: ApiError };

/**
 * The outcome of a raw authenticated GET: either the live {@link Response} (for
 * the caller to stream a file body from) or a normalized structured error.
 */
export type RawResult = { ok: true; res: Response } | { ok: false; error: ApiError };

type RequestOpts = {
  query?: Record<string, unknown>;
  body?: unknown;
  idempotency?: boolean;
  /** A caller-supplied idempotency key; when absent a fresh UUID is generated. */
  idempotencyKey?: string;
  /** Optional caller abort signal, composed with the client timeout. */
  signal?: AbortSignal;
};

type SendOpts = RequestOpts & {
  headers?: Record<string, string>;
  rawBody?: BodyInit;
  /** `manual` returns a redirect as the answer instead of sending the request on. */
  redirect?: 'manual';
};

/**
 * One request's result with the HTTP status (0 when no response arrived) and
 * whether the response, success or error, was marked as a replay
 * (`Idempotency-Replayed: true`; false when no response arrived). `etag` is the
 * response's `ETag` header exactly as received, absent when it had none.
 */
export type Exchange<T = unknown> = {
  result: ApiResult<T>;
  status: number;
  replayed: boolean;
  etag?: string;
};

/**
 * A multipart POST's result. `replayed` is present, and true, only on a success
 * the API marked `Idempotency-Replayed: true`: an earlier request with the same
 * key succeeded, and this one ran nothing.
 */
export type MultipartResult<T = unknown> = ApiResult<T> & { replayed?: true };

const TOKEN_SUGGESTION =
  'Check LABELGRID_API_TOKEN — create a new token in your dashboard under Profile → API Tokens.';

/**
 * Serializes a query object into a URL search string, supporting nested
 * `filter[label_id]=5` objects and repeated `metrics[]=a&metrics[]=b` arrays.
 * Null/undefined values are skipped. Bracket structure is kept literal; only
 * key names and values are percent-encoded.
 */
function buildQuery(query?: Record<string, unknown>): string {
  if (!query) return '';
  const parts: string[] = [];
  const push = (rawKey: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    parts.push(`${rawKey}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    const ek = encodeURIComponent(key);
    if (Array.isArray(value)) {
      for (const item of value) push(`${ek}[]`, item);
    } else if (typeof value === 'object') {
      for (const [subKey, subValue] of Object.entries(value as Record<string, unknown>)) {
        const esk = encodeURIComponent(subKey);
        if (Array.isArray(subValue)) {
          for (const item of subValue) push(`${ek}[${esk}][]`, item);
        } else {
          push(`${ek}[${esk}]`, subValue);
        }
      }
    } else {
      push(ek, value);
    }
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

type ServerErrorParts = {
  code?: string;
  message?: string;
  field?: string;
  errors?: unknown;
  errors_structured?: unknown;
  details?: unknown;
  blocking_issues?: unknown;
  sendback_at?: unknown;
  requirements?: unknown;
};

/**
 * Extracts typed fields from the backend's top-level and nested error shapes,
 * including public `error_code` and `details` fields.
 */
function extractServerError(body: unknown): ServerErrorParts {
  if (typeof body === 'string') {
    return { message: body };
  }
  if (body === null || typeof body !== 'object') {
    return {};
  }
  const record = body as Record<string, unknown>;
  const errors = record.errors;
  const errorsStructured = record.errors_structured;
  const details = record.details;
  const blockingIssues = record.blocking_issues;
  const sentBackAt = record.sendback_at;
  const requirements = record.requirements;
  const topLevelCode =
    typeof record.error_code === 'string'
      ? record.error_code
      : typeof record.code === 'string'
        ? record.code
        : undefined;

  // Shape: { error: { code, message } }
  if (record.error !== null && typeof record.error === 'object') {
    const nested = record.error as Record<string, unknown>;
    return {
      code:
        typeof nested.error_code === 'string'
          ? nested.error_code
          : typeof nested.code === 'string'
            ? nested.code
            : topLevelCode,
      message:
        typeof nested.message === 'string'
          ? nested.message
          : typeof nested.error === 'string'
            ? nested.error
            : undefined,
      errors,
      errors_structured: errorsStructured,
      details,
      blocking_issues: blockingIssues,
      sendback_at: sentBackAt,
      requirements,
    };
  }
  // Shape: { error: 'string' }
  if (typeof record.error === 'string') {
    return {
      code: topLevelCode,
      message: record.error,
      errors,
      errors_structured: errorsStructured,
      details,
      blocking_issues: blockingIssues,
      sendback_at: sentBackAt,
      requirements,
    };
  }
  // Shapes: { message } and/or { errors } and/or top-level { code }
  const parts: ServerErrorParts = {
    code: topLevelCode,
    message: typeof record.message === 'string' ? record.message : undefined,
    field: typeof record.field === 'string' ? record.field : undefined,
    errors,
    errors_structured: errorsStructured,
    details,
    blocking_issues: blockingIssues,
    sendback_at: sentBackAt,
    requirements,
  };
  // Derive a message from the first validation error when none was given.
  if (parts.message === undefined && errors !== null && typeof errors === 'object') {
    const first = Object.values(errors as Record<string, unknown>)[0];
    if (Array.isArray(first) && typeof first[0] === 'string') {
      parts.message = first[0];
    } else if (typeof first === 'string') {
      parts.message = first;
    }
  }
  return parts;
}

function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get('Retry-After');
  if (raw === null) return undefined;
  const seconds = Number.parseInt(raw, 10);
  return Number.isNaN(seconds) ? undefined : seconds;
}

/** Normalizes a non-2xx HTTP response into a structured {@link ApiError}. */
function normalizeError(res: Response, body: unknown): ApiError {
  const server = extractServerError(body);
  const status = res.status;
  const withCommon = (code: string, message: string, extra: Partial<ApiError> = {}): ApiError => ({
    code,
    message,
    status,
    ...(server.field !== undefined ? { field: server.field } : {}),
    ...(server.errors !== undefined ? { errors: server.errors } : {}),
    ...(server.details !== undefined ? { details: server.details } : {}),
    ...(server.blocking_issues !== undefined ? { blocking_issues: server.blocking_issues } : {}),
    ...(server.sendback_at !== undefined ? { sendback_at: server.sendback_at } : {}),
    ...(server.requirements !== undefined ? { requirements: server.requirements } : {}),
    ...extra,
  });

  switch (status) {
    case 401:
      return withCommon('TOKEN_INVALID', server.message ?? 'Your API token was rejected.', {
        suggestion: TOKEN_SUGGESTION,
      });
    case 403:
      return withCommon(server.code ?? 'FORBIDDEN', server.message ?? 'Forbidden.');
    case 404:
      return withCommon(
        server.code ?? 'NOT_FOUND',
        server.message ?? 'The requested resource was not found.',
      );
    case 409:
      return withCommon(
        server.code ?? 'CONFLICT',
        server.message ?? 'The request conflicts with the current state.',
      );
    case 422:
      // A refusal with its own code keeps it. A plain field-validation failure
      // stays VALIDATION_FAILED, including where the server labels it
      // `validation_failed` (the track-file endpoints do), so one condition has
      // one code.
      return withCommon(
        server.code === undefined || server.code === 'validation_failed'
          ? 'VALIDATION_FAILED'
          : server.code,
        server.message ?? 'The submitted data was invalid.',
        {
          ...(server.errors_structured !== undefined
            ? { errors_structured: server.errors_structured }
            : {}),
        },
      );
    case 429: {
      const retryAfter = parseRetryAfter(res);
      return withCommon('RATE_LIMITED', server.message ?? 'Rate limit exceeded.', {
        ...(retryAfter !== undefined ? { retry_after_seconds: retryAfter } : {}),
      });
    }
    default:
      if (status >= 500) {
        return withCommon(
          server.code ?? 'SERVER_ERROR',
          server.message ?? 'The server encountered an error.',
        );
      }
      return withCommon(
        server.code ?? 'ERROR',
        server.message ?? `Request failed with status ${status}.`,
      );
  }
}

function fileTooLarge(size: number, limit: number): ApiError {
  return {
    code: 'FILE_TOO_LARGE',
    message: `The file is ${size} bytes, over the ${limit}-byte upload limit.`,
    status: 0,
  };
}

/** The device and inode a caller checked, to be matched by the file actually opened. */
/** A file's device and inode, from a `bigint` stat so large inode numbers stay exact. */
export type FileIdentity = { dev: bigint; ino: bigint };

/**
 * Reads a file of at most `maxBytes` through one open handle. What is
 * guaranteed, from the open onwards:
 * - the open does not follow a symbolic link in the final path component
 *   (`O_NOFOLLOW`), and is non-blocking, so a FIFO cannot hang the call;
 * - `fstat` on that handle must show a regular file within the limit and, when
 *   `expectIdentity` is given, the same device and inode the caller checked;
 * - the bytes come from that handle, and the read stops at `maxBytes + 1`
 *   bytes, so a file that grows after the check is never buffered past the
 *   limit.
 * A file replaced before the open is caught only through `expectIdentity`.
 * An open/read failure other than a refused symlink throws for the caller to map.
 */
async function readBoundedFile(
  filePath: string,
  maxBytes: number,
  expectIdentity?: FileIdentity,
): Promise<{ bytes: Buffer } | { error: ApiError }> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `Could not read file at ${filePath}: the path is a symbolic link.`,
          status: 0,
        },
      };
    }
    throw err;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `Could not read file at ${filePath}: not a regular file.`,
          status: 0,
        },
      };
    }
    if (
      expectIdentity !== undefined &&
      (stat.dev !== expectIdentity.dev || stat.ino !== expectIdentity.ino)
    ) {
      return {
        error: {
          code: 'FILE_CHANGED',
          message: `The file at ${filePath} changed after it was checked; nothing was sent.`,
          status: 0,
        },
      };
    }
    const size = Number(stat.size);
    if (size > maxBytes) return { error: fileTooLarge(size, maxBytes) };
    // Sized to the stat'd length plus one byte, so reaching end-of-file needs no
    // regrowth; a file that grew after the stat grows the buffer, never past
    // maxBytes + 1.
    let buffer = Buffer.alloc(size + 1);
    let total = 0;
    for (;;) {
      if (total === buffer.length) {
        const grown = Buffer.alloc(Math.min(buffer.length * 2, maxBytes + 1));
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { error: fileTooLarge(total, maxBytes) };
    }
    return { bytes: buffer.subarray(0, total) };
  } finally {
    await handle.close();
  }
}

export class LabelGridClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly version: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly rawTimeoutMs: number;
  private signals: readonly AbortSignal[];

  constructor(opts: {
    baseUrl: string;
    token: string;
    fetchFn?: typeof fetch;
    version: string;
    /** Full User-Agent string; defaults to `labelgrid-mcp/<version>`. */
    userAgent?: string;
    /** API request timeout (default 60s) — a hung call must never hang a tool. */
    timeoutMs?: number;
    /** Timeout for raw transfers like presigned uploads (default 10min). */
    rawTimeoutMs?: number;
    /** Optional default abort signal applied to every request from this client. */
    signal?: AbortSignal;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.version = opts.version;
    this.userAgent = opts.userAgent ?? `labelgrid-mcp/${opts.version}`;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.rawTimeoutMs = opts.rawTimeoutMs ?? 600_000;
    this.signals = opts.signal !== undefined ? [opts.signal] : [];
  }

  /**
   * Returns a view of this client bound to `signal` so caller cancellation
   * (such as MCP `notifications/cancelled`) aborts in-flight requests and raw
   * transfers while preserving request timeouts.
   */
  withSignal(signal?: AbortSignal): LabelGridClient {
    if (signal === undefined) return this;
    const next = new LabelGridClient({
      baseUrl: this.baseUrl,
      token: this.token,
      fetchFn: this.fetchFn,
      version: this.version,
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
      rawTimeoutMs: this.rawTimeoutMs,
    });
    next.signals = [...this.signals, signal];
    return next;
  }

  private composeSignal(
    timeoutMs: number,
    extra?: AbortSignal,
  ): {
    signal: AbortSignal;
    timeoutSignal: AbortSignal;
    callerSignals: AbortSignal[];
    dispose: () => void;
  } {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const callerSignals: AbortSignal[] = [...this.signals];
    if (extra !== undefined) callerSignals.push(extra);
    if (callerSignals.length === 0) {
      return { signal: timeoutSignal, timeoutSignal, callerSignals, dispose: () => {} };
    }
    const { signal, dispose } = combineSignals([timeoutSignal, ...callerSignals]);
    return { signal, timeoutSignal, callerSignals, dispose };
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
  }

  private async send<T>(method: string, path: string, opts: SendOpts = {}): Promise<ApiResult<T>> {
    return (await this.exchange<T>(method, path, opts)).result;
  }

  /**
   * Sends one request and returns its result together with the HTTP status (0
   * when no response arrived) and whether the response, success or error,
   * carried `Idempotency-Replayed: true`, and its `ETag` when it had one. For
   * callers that must prove a write from its response or make one conditional;
   * the verbs below return the result alone.
   */
  async exchange<T>(method: string, path: string, opts: SendOpts = {}): Promise<Exchange<T>> {
    let status = 0;
    let replayed = false;
    let etag: string | undefined;
    const result = await this.dispatch<T>(method, path, opts, (res) => {
      status = res.status;
      etag = res.headers.get('ETag') ?? undefined;
      replayed = res.headers.get('Idempotency-Replayed')?.trim().toLowerCase() === 'true';
    });
    return { result, status, replayed, ...(etag !== undefined ? { etag } : {}) };
  }

  private async dispatch<T>(
    method: string,
    path: string,
    opts: SendOpts,
    onResponse: (res: Response) => void,
  ): Promise<ApiResult<T>> {
    const url = `${this.baseUrl}${path}${buildQuery(opts.query)}`;
    const headers: Record<string, string> = { ...this.authHeaders(), ...opts.headers };
    if (opts.idempotency || opts.idempotencyKey !== undefined) {
      // A caller-supplied key is used verbatim (so a caller can dedupe a retry
      // across separate tool calls); otherwise a fresh UUID is generated.
      headers['Idempotency-Key'] = opts.idempotencyKey ?? randomUUID();
    }
    // A raw body is a byte transfer (a multipart upload), not a JSON call — it
    // gets the longer transfer timeout so a large file on a slow uplink is not
    // aborted at the 60s JSON deadline.
    const effectiveTimeoutMs = opts.rawBody !== undefined ? this.rawTimeoutMs : this.timeoutMs;
    const { signal, timeoutSignal, callerSignals, dispose } = this.composeSignal(
      effectiveTimeoutMs,
      opts.signal,
    );
    const init: RequestInit = { method, headers, signal };
    if (opts.redirect !== undefined) init.redirect = opts.redirect;
    if (opts.rawBody !== undefined) {
      init.body = opts.rawBody;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    try {
      let res: Response;
      try {
        res = await this.fetchFn(url, init);
      } catch (err) {
        return {
          error: this.mapRequestError(
            err,
            method,
            effectiveTimeoutMs,
            timeoutSignal,
            callerSignals,
            false,
          ),
        };
      }
      onResponse(res);

      // Cheap pre-check: bound the response before reading when the length is known.
      const declaredLength = Number.parseInt(res.headers.get('Content-Length') ?? '', 10);
      if (!Number.isNaN(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        try {
          await res.body?.cancel();
        } catch {
          // best-effort cleanup — the size bound is what matters here.
        }
        return {
          error: {
            code: 'RESPONSE_TOO_LARGE',
            message: responseTooLargeMessage(method, res.status, declaredLength),
            status: res.status,
          },
        };
      }

      const tooLarge: ApiResult<T> = {
        error: {
          code: 'RESPONSE_TOO_LARGE',
          message: responseTooLargeMessage(method, res.status),
          status: res.status,
        },
      };

      // A chunked/streamed response carries no Content-Length, so bound it AS we
      // read: accumulate chunks with a running byte counter and abort the moment
      // the counter crosses the ceiling — never buffering the whole oversized body.
      // The request timeout keeps running while the body streams, so a read can
      // also abort here — map that to the same structured TIMEOUT/CANCELLED.
      let read: { text: string; bytes: number } | { error: ApiError };
      try {
        read = await this.readBody(res, tooLarge as { error: ApiError });
      } catch (err) {
        return {
          error: this.mapRequestError(
            err,
            method,
            effectiveTimeoutMs,
            timeoutSignal,
            callerSignals,
            true,
          ),
        };
      }
      if ('error' in read) {
        return read; // the bounded reader returned the too-large error result
      }
      const { text, bytes } = read;
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      if (res.ok) {
        if (
          res.status === 201 &&
          bytes === 0 &&
          res.headers.get('Idempotency-Response-Unavailable')?.trim().toLowerCase() === 'true'
        ) {
          return { data: null, replayUnavailable: true };
        }
        return { data: body as T };
      }
      return { error: normalizeError(res, body) };
    } finally {
      dispose();
    }
  }

  /**
   * Reads a response body with the byte ceiling enforced mid-stream. Returns
   * the decoded text and the number of bytes read (a BOM the decoder drops is
   * still counted), or the supplied too-large error result when the ceiling is
   * crossed. Abort/timeout rejections propagate to the caller for mapping.
   */
  private async readBody(
    res: Response,
    tooLarge: { error: ApiError },
  ): Promise<{ text: string; bytes: number } | { error: ApiError }> {
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            // cancel() can reject (e.g. an already-errored stream); swallow it so
            // an oversized response ALWAYS returns RESPONSE_TOO_LARGE.
            try {
              await reader.cancel();
            } catch {
              // best-effort cleanup — the size bound is what matters here.
            }
            return tooLarge;
          }
          chunks.push(value);
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { text: new TextDecoder('utf-8').decode(merged), bytes: total };
    }
    // No readable stream (some test stubs) — fall back to text() and measure
    // the true byte length as a backstop (multi-byte chars exceed char count).
    const text = await res.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_RESPONSE_BYTES) {
      return tooLarge;
    }
    return { text, bytes };
  }

  get<T>(path: string, query?: Record<string, unknown>): Promise<ApiResult<T>> {
    return this.send<T>('GET', path, { query });
  }

  post<T>(
    path: string,
    body?: unknown,
    opts?: { idempotency?: boolean; idempotencyKey?: string },
  ): Promise<ApiResult<T>> {
    return this.send<T>('POST', path, {
      body,
      idempotency: opts?.idempotency,
      idempotencyKey: opts?.idempotencyKey,
    });
  }

  patch<T>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.send<T>('PATCH', path, { body });
  }

  put<T>(
    path: string,
    body?: unknown,
    opts?: { idempotency?: boolean; idempotencyKey?: string },
  ): Promise<ApiResult<T>> {
    return this.send<T>('PUT', path, {
      body,
      idempotency: opts?.idempotency,
      idempotencyKey: opts?.idempotencyKey,
    });
  }

  /**
   * A delete carries its parameters in the query string, never in a body: RFC
   * 9110 gives a DELETE body no defined semantics and intermediaries drop it.
   * Omitting `query` sends exactly the URL it always did.
   */
  delete<T>(path: string, query?: Record<string, unknown>): Promise<ApiResult<T>> {
    return this.send<T>('DELETE', path, { query });
  }

  /**
   * Sends a multipart/form-data POST with a single file field plus optional
   * extra fields. A string value is one part; an array value under a bare key
   * (`track_ids`) becomes one `track_ids[]` part per item, in order. A
   * missing/unreadable file yields a FILE_NOT_FOUND error result rather than
   * throwing.
   *
   * `opts.idempotency` adds an Idempotency-Key header, as the JSON verbs do; an
   * explicit `opts.idempotencyKey` is always sent, with or without it.
   * `opts.maxBytes` (a non-negative safe integer, else INVALID_LIMIT) bounds
   * the file, and `opts.expectIdentity` names the device and inode the caller
   * checked. Either one reads through a single handle that refuses a final
   * symlink: a non-regular file or symlink returns FILE_NOT_FOUND, a different
   * file FILE_CHANGED, a file over the limit FILE_TOO_LARGE, all without
   * sending anything.
   *
   * A success the API returned again for the same idempotency key carries
   * `replayed: true`; no other result has the field.
   */
  async postMultipart<T>(
    path: string,
    filePath: string,
    fieldName: string,
    extra?: Record<string, string | string[]>,
    opts?: {
      idempotency?: boolean;
      idempotencyKey?: string;
      maxBytes?: number;
      expectIdentity?: FileIdentity;
    },
  ): Promise<MultipartResult<T>> {
    const maxBytes = opts?.maxBytes;
    if (maxBytes !== undefined && !(Number.isSafeInteger(maxBytes) && maxBytes >= 0)) {
      return {
        error: {
          code: 'INVALID_LIMIT',
          message: `maxBytes must be a non-negative safe integer; got ${String(maxBytes)}.`,
          status: 0,
        },
      };
    }
    let bytes: Buffer;
    try {
      // Every multipart upload reads through one O_NOFOLLOW | O_NONBLOCK handle
      // with a byte ceiling (defaulting to DEFAULT_MULTIPART_MAX_BYTES), so a
      // FIFO cannot hang the server and oversized files are rejected locally.
      const bounded = await readBoundedFile(
        filePath,
        maxBytes ?? DEFAULT_MULTIPART_MAX_BYTES,
        opts?.expectIdentity,
      );
      if ('error' in bounded) return { error: bounded.error };
      bytes = bounded.bytes;
    } catch (err) {
      return {
        error: {
          code: 'FILE_NOT_FOUND',
          message: `Could not read file at ${filePath}: ${err instanceof Error ? err.message : 'unknown error'}`,
          status: 0,
        },
      };
    }
    const form = new FormData();
    // Wrap the buffer's bytes in a zero-copy Uint8Array VIEW (same underlying
    // memory, honoring byteOffset/byteLength on a pooled Buffer), which the Blob
    // then copies once. The previous `new Blob([new Uint8Array(bytes)])` made an
    // extra full copy before the Blob's own copy — that redundant copy is gone.
    // Node's FormData accepts a Blob field. Streaming multipart is not practical
    // with undici's FormData (it materializes the parts), so this stays a single
    // in-memory buffer — acceptable for the small files (images, PDFs, lyrics)
    // that use the multipart path; the large binaries go through the streaming
    // presigned-URL flow instead.
    // The `as BlobPart` cast is only because the DOM lib types a Buffer's
    // ArrayBufferLike (which could be a SharedArrayBuffer) too narrowly for
    // BlobPart; the view is a valid Blob part at runtime.
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) as BlobPart;
    form.append(fieldName, new Blob([view], { type: contentType(filePath) }), basename(filePath));
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (Array.isArray(value)) {
        for (const item of value) form.append(`${key}[]`, item);
      } else {
        form.append(key, value);
      }
    }
    // Let fetch set the multipart Content-Type boundary; do not override it.
    const { result, replayed } = await this.exchange<T>('POST', path, {
      rawBody: form,
      idempotency: opts?.idempotency === true || opts?.idempotencyKey !== undefined,
      idempotencyKey: opts?.idempotencyKey,
    });
    return replayed && 'data' in result ? { ...result, replayed: true } : result;
  }

  /**
   * Performs a raw request with NO Authorization header — used for presigned
   * upload PUTs, where the signed URL is already the credential and an extra
   * Bearer token would break the signature.
   */
  raw(url: string, init: RequestInit): Promise<Response> {
    // Compose, never replace: spreading `...init` last would let a caller-supplied
    // signal silently drop the transfer timeout or the client cancellation signal.
    const { signal, dispose } = this.composeSignal(this.rawTimeoutMs, init.signal ?? undefined);
    return this.fetchFn(url, { ...init, signal }).catch((err) => {
      dispose();
      throw err;
    });
  }

  /**
   * Authenticated raw GET for file-body downloads (statement CSV/PDF): sends the
   * same auth headers as the JSON path but returns the live {@link Response} on
   * success so the caller streams the body to disk, never buffering a large file
   * in memory. Redirects are refused (`redirect: 'manual'`) so an upstream 302
   * (e.g. to a sign-in page) is never followed or saved as a download. A non-2xx
   * is read and normalized to the same structured {@link ApiError} as the JSON
   * path; a network/timeout/cancel failure maps to NETWORK_ERROR/TIMEOUT/CANCELLED.
   */
  async getRaw(path: string, query?: Record<string, unknown>): Promise<RawResult> {
    const url = `${this.baseUrl}${path}${buildQuery(query)}`;
    const { signal, timeoutSignal, callerSignals, dispose } = this.composeSignal(this.rawTimeoutMs);
    let keepAlive = false;
    try {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'GET',
          headers: this.authHeaders(),
          redirect: 'manual',
          signal,
        });
      } catch (err) {
        return {
          ok: false,
          error: this.mapRequestError(
            err,
            'GET',
            this.rawTimeoutMs,
            timeoutSignal,
            callerSignals,
            false,
          ),
        };
      }
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        try {
          await res.body?.cancel();
        } catch {
          // best-effort cleanup
        }
        return {
          ok: false,
          error: {
            code: 'DOWNLOAD_FAILED',
            message: `Download refused an unexpected HTTP ${res.status} redirect.`,
            status: res.status,
          },
        };
      }
      if (res.ok) {
        keepAlive = true;
        return { ok: true, res };
      }
      // Read and normalize the error body exactly as the JSON path does.
      let body: unknown = null;
      try {
        const text = await res.text();
        if (text.length > 0) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
      } catch {
        // no readable error body — normalizeError falls back to status defaults
      }
      return { ok: false, error: normalizeError(res, body) };
    } finally {
      if (!keepAlive) dispose();
    }
  }

  /** Maps a fetch or body-read rejection (cancel vs timeout vs network) to a structured error. */
  private mapRequestError(
    err: unknown,
    method: string,
    timeoutMs: number,
    timeoutSignal: AbortSignal,
    callerSignals: readonly AbortSignal[],
    whileReading: boolean,
  ): ApiError {
    if (!timeoutSignal.aborted && callerSignals.some((s) => s.aborted)) {
      return {
        code: 'CANCELLED',
        message: cancelledMessage(method),
        status: 0,
      };
    }
    if (
      timeoutSignal.aborted ||
      (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError'))
    ) {
      return {
        code: 'TIMEOUT',
        message: timeoutMessage(method, timeoutMs, whileReading),
        status: 0,
      };
    }
    const fallback = whileReading ? 'Reading the response failed.' : 'Network request failed.';
    return {
      code: 'NETWORK_ERROR',
      message: err instanceof Error ? err.message : fallback,
      status: 0,
    };
  }
}
