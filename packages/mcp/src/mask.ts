/**
 * Masking of the configured API token in what the server writes.
 *
 * Data is masked as data, before any text is built from it, so the text stays
 * valid JSON (see {@link maskResult}). Text the MCP SDK builds outside our
 * callbacks (a tool call refused before its handler, an unknown resource, a
 * request it cannot parse) is masked as it leaves, in the error fields of a
 * response only (see {@link maskOutgoing}). Listings, schemas, successful
 * results and the JSON-RPC envelope are passed on untouched.
 */

import { type ApiResult, maskDeep, maskFields, maskValues, redactSecrets } from '@labelgrid/core';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { MAX_TOOL_TEXT } from './tools/types.js';

const MASK = '[redacted]';

/**
 * Character ceiling for plain-text error messages produced by the MCP SDK
 * (such as Zod input validation diagnostics on large enums) and JSON-RPC
 * `error.message` strings. Our own structured JSON tool errors stay governed by
 * {@link MAX_TOOL_TEXT} (400,000 characters).
 */
export const MAX_SDK_ERROR_TEXT = 16_000;
const TRUNCATED_SUFFIX = ' [truncated]';
const BOUNDED_JSON_OVERFLOW = JSON.stringify(
  {
    error: {
      code: 'RESULT_TOO_LARGE',
      message: 'Error response exceeded the 400,000-character limit; details were omitted.',
      status: 0,
    },
  },
  null,
  2,
);

/**
 * The spellings of each token that text built here can hold: the value, its
 * trimmed form and the JSON-escaped form of both. A value that is empty after
 * trimming is not a token and is dropped.
 */
export function tokenSpellings(...values: Array<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    for (const form of [value, value.trim()]) {
      out.add(form);
      out.add(JSON.stringify(form).slice(1, -1));
    }
  }
  return [...out];
}

/** Replaces every occurrence of a token spelling in a text with `[redacted]`. */
export function maskText(text: string, secrets: readonly string[]): string {
  return maskValues(text, secrets, MASK);
}

/** Decodes each run of `%XX` escapes it can decode; a run it cannot is kept. */
function decodePercentRuns(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * Each token with the forms a URL parser leaves of it: tabs and line breaks
 * removed, its own `%XX` runs decoded, and both lower-cased.
 */
function parsedForms(secrets: readonly string[]): string[] {
  const out = new Set<string>(secrets);
  for (const value of secrets) {
    const stripped = value.replace(/[\t\n\r]/g, '');
    const decoded = decodePercentRuns(stripped);
    for (const form of [stripped, decoded, stripped.toLowerCase(), decoded.toLowerCase()]) {
      if (form !== '') out.add(form);
    }
  }
  return [...out];
}

/**
 * {@link maskText} for text the SDK built from a request, which can hold a
 * token as the URL parser rewrote it (tabs and line breaks removed, a literal
 * `%XX` kept beside encoded characters, the scheme or a web host lower-cased):
 * each such form is masked, and when the text with its `%XX` runs decoded
 * still holds a form, that decoded text is returned masked. A token the parser
 * rewrites otherwise (ends cut, dot segments removed, a backslash turned into
 * a slash in a web URL path, a host rewritten in parts or as punycode or IPv4)
 * is not masked.
 */
export function maskBuiltText(text: string, secrets: readonly string[]): string {
  const forms = parsedForms(secrets);
  const masked = maskText(text, forms);
  const decoded = decodePercentRuns(masked);
  if (decoded === masked) return masked;
  const decodedMasked = maskText(decoded, forms);
  return decodedMasked === decoded ? masked : decodedMasked;
}

/**
 * A copy of a tool or resource result with the tokens masked in its data or
 * its error. The branch is decided on the original result, so masking never
 * turns a success into an error or back.
 */
export function maskResult<T>(result: ApiResult<T>, secrets: readonly string[]): ApiResult<T> {
  if (secrets.length === 0) return result;
  if ('data' in result) return { data: maskDeep(result.data, secrets, MASK) as T };
  return { error: maskFields(result.error, secrets, MASK) };
}

function holdsToken(text: string, secrets: readonly string[]): boolean {
  return maskText(text, secrets) !== text;
}

/** Step 1 of {@link logMeta}: values masked, keys unchanged. */
function maskLogValues(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === 'string') {
    if (!holdsToken(v, secrets)) return v;
    // A URL next to a token is dropped whole, so the URL scrubber is never
    // handed a URL whose scheme was partly replaced.
    return v.includes('://') ? MASK : maskText(v, secrets);
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) && holdsToken(String(v), secrets) ? MASK : v;
  }
  if (Array.isArray(v)) return v.map((item) => maskLogValues(item, secrets));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
      Object.defineProperty(out, key, {
        value: maskLogValues(value, secrets),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

/**
 * The metadata of a log line with the tokens masked: values first (a string
 * that holds a token and a URL becomes `[redacted]` whole), then the core
 * secret and URL redaction on the original key names, then the keys.
 */
export function logMeta(meta: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return redactSecrets(meta);
  return maskDeep(redactSecrets(maskLogValues(meta, secrets)), secrets, MASK);
}

type SendFn = Transport['send'];

/** The unpatched `send` of each transport for masking, so a second patch never stacks. */
const unpatched = new WeakMap<Transport, SendFn>();
/** The unpatched `send` of each transport for error-size bounding. */
const unbounded = new WeakMap<Transport, SendFn>();

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`;
}

/**
 * Bounds outgoing error payloads so SDK-generated diagnostics (for example Zod
 * validation errors on large enums) can never exceed the wire ceiling.
 * Structured JSON tool results produced by {@link toToolResult} remain subject
 * only to {@link MAX_TOOL_TEXT} so valid recovery payloads stay intact.
 */
function boundMessage(message: JSONRPCMessage): JSONRPCMessage {
  const m = message as Record<string, unknown>;
  const error = m.error as Record<string, unknown> | undefined;
  if (
    error !== null &&
    typeof error === 'object' &&
    typeof error.message === 'string' &&
    error.message.length > MAX_SDK_ERROR_TEXT
  ) {
    return {
      ...m,
      error: { ...error, message: capText(error.message, MAX_SDK_ERROR_TEXT) },
    } as unknown as JSONRPCMessage;
  }
  const result = m.result as Record<string, unknown> | undefined;
  if (
    result !== null &&
    typeof result === 'object' &&
    result.isError === true &&
    Array.isArray(result.content)
  ) {
    let changed = false;
    const content = result.content.map((item: unknown) => {
      const i = item as { type?: unknown; text?: unknown };
      if (i === null || i.type !== 'text' || typeof i.text !== 'string') return item;
      const isStructuredJson = i.text.startsWith('{');
      const limit = isStructuredJson ? MAX_TOOL_TEXT : MAX_SDK_ERROR_TEXT;
      if (i.text.length <= limit) return item;
      changed = true;
      return {
        ...i,
        text: isStructuredJson ? BOUNDED_JSON_OVERFLOW : capText(i.text, limit),
      };
    });
    if (changed) {
      return { ...m, result: { ...result, content } } as unknown as JSONRPCMessage;
    }
  }
  return message;
}

/**
 * Patches a transport's `send` so outgoing SDK error payloads stay bounded.
 * Mirrors {@link maskOutgoing}: idempotent per transport and returns a restore
 * callback.
 */
export function boundOutgoing(transport: Transport): () => void {
  const hadOwn = Object.hasOwn(transport, 'send');
  const previous = transport.send;
  const original = unbounded.get(transport) ?? previous;
  unbounded.set(transport, original);
  const installed: SendFn = (message, options) =>
    original.call(transport, boundMessage(message), options);
  transport.send = installed;
  return () => {
    if (transport.send !== installed) return;
    if (hadOwn) transport.send = previous;
    else Reflect.deleteProperty(transport, 'send');
    if (previous === original) unbounded.delete(transport);
  };
}

/** A copy of an outgoing message with the tokens masked in its error fields only. */
function maskMessage(message: JSONRPCMessage, secrets: readonly string[]): JSONRPCMessage {
  const m = message as Record<string, unknown>;
  const error = m.error as Record<string, unknown> | undefined;
  if (error !== null && typeof error === 'object') {
    const masked: Record<string, unknown> = { ...error };
    if (typeof error.message === 'string') masked.message = maskBuiltText(error.message, secrets);
    if ('data' in error) masked.data = maskDeep(error.data, secrets, MASK);
    return { ...m, error: masked } as unknown as JSONRPCMessage;
  }
  const result = m.result as Record<string, unknown> | undefined;
  if (
    result !== null &&
    typeof result === 'object' &&
    result.isError === true &&
    Array.isArray(result.content)
  ) {
    // The text of an error result can be this server's own JSON, so it is
    // masked as it is and never decoded.
    const content = result.content.map((item: unknown) => {
      const i = item as { type?: unknown; text?: unknown };
      return i !== null && i.type === 'text' && typeof i.text === 'string'
        ? { ...i, text: maskText(i.text, secrets) }
        : item;
    });
    return { ...m, result: { ...result, content } } as unknown as JSONRPCMessage;
  }
  return message;
}

/**
 * Patches a transport's `send` so the error of a response and the text of an
 * error result have the tokens masked; every other message is passed on as
 * the same object, and the send options are forwarded. Patching the same
 * transport again replaces the earlier patch. Returns a function that puts the
 * earlier `send` back; after a later patch replaced this one it does nothing.
 * With no token nothing is patched.
 */
export function maskOutgoing(transport: Transport, secrets: readonly string[]): () => void {
  if (secrets.length === 0) return () => {};
  const hadOwn = Object.hasOwn(transport, 'send');
  const previous = transport.send;
  const original = unpatched.get(transport) ?? previous;
  unpatched.set(transport, original);
  const installed: SendFn = (message, options) =>
    original.call(transport, maskMessage(message, secrets), options);
  transport.send = installed;
  return () => {
    if (transport.send !== installed) return;
    if (hadOwn) transport.send = previous;
    else Reflect.deleteProperty(transport, 'send');
    if (previous === original) unpatched.delete(transport);
  };
}
