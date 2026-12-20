/**
 * Output rendering: human-readable tables/key-value text by default, the raw
 * API response under `--json`. Errors print as one line `code: message` on
 * stderr (plus the error JSON on stdout under `--json`).
 *
 * EVERY byte that reaches stdout/stderr passes through {@link scrubSecrets},
 * so a resolved token value can never appear in output — even when an API
 * response or error message happens to echo it back.
 */

import type { ApiError } from '@labelgrid/core';

/**
 * A minimal writable sink (process.stdout/stderr or a test buffer). When
 * `done` is given, `write` calls it exactly once: with no argument when the
 * chunk is written, or with the error when it is not. A sink that returns and
 * never calls it is treated as one that did not write the chunk. A `write`
 * that blocks cannot be interrupted.
 */
export type Sink = { write(chunk: string, done?: (err?: Error | null) => void): unknown };

/** How long {@link writeAndWait} waits for a sink to confirm a write, by default. */
export const WRITE_ACK_TIMEOUT_MS = 5000;

type ErrorListener = (err: Error) => void;
type ErrorEvents = {
  once(event: 'error', listener: ErrorListener): unknown;
  off(event: 'error', listener: ErrorListener): unknown;
};

/** The sink's error events, when it emits them. */
function errorEvents(sink: Sink): ErrorEvents | undefined {
  const s = sink as Partial<ErrorEvents>;
  return typeof s.once === 'function' && typeof s.off === 'function'
    ? (sink as unknown as ErrorEvents)
    : undefined;
}

/**
 * Writes a chunk and resolves once the sink confirms it written. Rejects, once,
 * on the first of: the sink's error, a thrown `write`, an `error` event, or no
 * confirmation within `timeoutMs`. The bound limits how long the wait lasts
 * after `write` returns; it cannot interrupt a `write` that blocks, and a
 * confirmation that arrives before the wait has ended is accepted.
 *
 * When the wait ends while the write has not called back (a timeout), the
 * `error` listener stays attached until that callback fires and is removed one
 * turn after it, so a late failure's `error` event is swallowed, not thrown. A
 * `write` that throws leaves no write outstanding; its listener goes at once.
 */
export function writeAndWait(
  sink: Sink,
  text: string,
  timeoutMs: number = WRITE_ACK_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const events = errorEvents(sink);
    let settled = false;
    let outstanding = false;
    const onError: ErrorListener = (err) => settle(false, err, false);
    const stopListening = (): void => {
      events?.off('error', onError);
    };
    function settle(ok: boolean, err: unknown, keepListener: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A stream calls back with its error first and emits `error` after; the
      // listener stays one turn longer so that event is heard, not thrown.
      // While the write is outstanding, its callback removes the listener.
      if (keepListener) setImmediate(stopListening);
      else if (!outstanding) stopListening();
      if (ok) resolve();
      else reject(err);
    }
    function onWritten(err?: Error | null): void {
      outstanding = false;
      if (settled) setImmediate(stopListening);
      else if (err) settle(false, err, true);
      else settle(true, undefined, false);
    }
    events?.once('error', onError);
    const timer = setTimeout(
      () =>
        settle(
          false,
          new Error(`The sink did not report the write within ${timeoutMs} ms.`),
          false,
        ),
      timeoutMs,
    );
    try {
      outstanding = true;
      sink.write(text, onWritten);
    } catch (err) {
      outstanding = false;
      settle(false, err, false);
    }
  });
}

export type Output = {
  json: boolean;
  stdout: Sink;
  stderr: Sink;
  /** Secret values (the resolved token) masked out of every write. */
  secrets: string[];
};

const MASK = '***REDACTED***';

/** Replaces every occurrence of every secret value with a fixed mask. */
export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    out = out.split(secret).join(MASK);
  }
  return out;
}

function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function cell(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (isScalar(v)) return String(v);
  return JSON.stringify(v);
}

/** Renders an array of rows as an aligned plain-text table. */
export function renderTable(rows: unknown[]): string {
  if (rows.length === 0) return '(no rows)';
  if (!rows.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r))) {
    return rows.map((r) => cell(r)).join('\n');
  }
  const records = rows as Record<string, unknown>[];
  const columns: string[] = [];
  for (const row of records) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key);
    }
  }
  const widths = columns.map((col) =>
    Math.max(col.length, ...records.map((row) => cell(row[col]).length)),
  );
  const line = (values: string[]): string =>
    values
      .map((v, i) => v.padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  const out = [line(columns), line(widths.map((w) => '-'.repeat(w)))];
  for (const row of records) {
    out.push(line(columns.map((col) => cell(row[col]))));
  }
  return out.join('\n');
}

/** Renders an object as `key: value` lines (nested values as compact JSON). */
export function renderKeyValues(record: Record<string, unknown>): string {
  const entries = Object.entries(record);
  if (entries.length === 0) return '(empty)';
  return entries.map(([key, value]) => `${key}: ${cell(value)}`).join('\n');
}

/** Human rendering for an arbitrary API payload. */
export function humanize(payload: unknown): string {
  if (Array.isArray(payload)) return renderTable(payload);
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      const parts = [renderTable(record.data)];
      const meta = record.meta;
      if (meta !== null && typeof meta === 'object') {
        const bits = Object.entries(meta as Record<string, unknown>)
          .filter(([, v]) => isScalar(v))
          .map(([k, v]) => `${k}=${cell(v)}`);
        if (bits.length > 0) parts.push(bits.join('  '));
      }
      return parts.join('\n');
    }
    return renderKeyValues(record);
  }
  return cell(payload);
}

/** Prints a successful payload (raw JSON under --json, human text otherwise). */
export function printData(out: Output, payload: unknown): void {
  const text = out.json ? JSON.stringify(payload, null, 2) : humanize(payload);
  out.stdout.write(`${scrubSecrets(text, out.secrets)}\n`);
}

/** Prints a plain informational line (never used for API payloads). */
export function printLine(out: Output, text: string): void {
  out.stdout.write(`${scrubSecrets(text, out.secrets)}\n`);
}

/** Prints a structured error: one line to stderr, JSON to stdout under --json. */
export function printApiError(out: Output, error: ApiError): void {
  out.stderr.write(`${scrubSecrets(`${error.code}: ${error.message}`, out.secrets)}\n`);
  if (out.json) {
    out.stdout.write(`${scrubSecrets(JSON.stringify({ error }, null, 2), out.secrets)}\n`);
  }
}
