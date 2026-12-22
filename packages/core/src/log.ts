/**
 * stderr-only structured logging with secret redaction.
 *
 * stdout is reserved for the MCP protocol stream, so every log line goes to
 * stderr. Any structured metadata is passed through {@link redactSecrets}
 * first so tokens, passwords and signed URLs never reach the log.
 */

const SECRET_KEY = /token|password|secret|nonce|authorization|key/i;
// A URL can carry an access token in its query (a signed upload URL, a private
// preview link, a webhook endpoint), so values under url/link keys are masked,
// and a URL inside any other logged string is replaced. A boolean or number
// under such a key (`links_page_enabled`) carries no URL and is kept. Any
// `scheme://` URL is matched (https, s3, ftp, …); letters glued in front of the
// scheme are removed with it. Scheme-less forms (`www.…`, `//host/…`) are not.
const URL_KEY = /url|link/i;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;
const URL_END = /[\s"'<>]/;
const MASK = '***REDACTED***';
const URL_MASK = '[url redacted]';

/**
 * Replaces every `scheme://…` URL in `text`, scheme letters included. A plain
 * scan anchored on each literal `://`, not a regex: an unanchored scheme run
 * would rescan from every letter (polynomial backtracking), and skipping a
 * whole regex match after a bare `://` would also skip a URL glued after it.
 * Each character is visited a bounded number of times.
 */
function scrubUrls(text: string): string {
  if (!text.includes('://')) return text;
  let out = '';
  let last = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf('://', from);
    if (at === -1) break;
    let start = at;
    while (start > last && SCHEME_CHAR.test(text[start - 1] as string)) start--;
    if (start === at) {
      // A bare `://` with no scheme in front is not a URL; keep looking after it.
      from = at + 3;
      continue;
    }
    let end = at + 3;
    while (end < text.length && !URL_END.test(text[end] as string)) end++;
    out += text.slice(last, start) + URL_MASK;
    last = end;
    from = end;
  }
  return out + text.slice(last);
}

/**
 * Deep-clones a value, replacing the value of any object key whose name looks
 * like a secret with a fixed mask, and every URL inside a string with a
 * placeholder. Other values are preserved (arrays and nested objects are walked
 * recursively).
 */
export function redactSecrets(v: unknown): unknown {
  if (typeof v === 'string') {
    return scrubUrls(v);
  }
  if (Array.isArray(v)) {
    return v.map((item) => redactSecrets(item));
  }
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
      const carriesUrl =
        URL_KEY.test(key) && typeof value !== 'boolean' && typeof value !== 'number';
      out[key] = SECRET_KEY.test(key) || carriesUrl ? MASK : redactSecrets(value);
    }
    return out;
  }
  return v;
}

/**
 * Replaces every occurrence of every non-empty value in `text` with `mask`.
 * Matches are found in the original text, so a mask is never rescanned.
 * Occurrences that overlap (of one value or of two) become one mask;
 * occurrences that only touch stay separate. One forward sweep with one
 * search cursor per value; no list of matches is kept.
 */
export function maskValues(text: string, values: readonly string[], mask: string): string {
  const vals = values.filter((v) => v.length > 0);
  if (vals.length === 0) return text;
  const next = vals.map((v) => text.indexOf(v));
  let out = '';
  let last = 0;
  for (;;) {
    let start = -1;
    for (const at of next) {
      if (at !== -1 && (start === -1 || at < start)) start = at;
    }
    if (start === -1) break;
    let end = start;
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i] as string;
        let at = next[i] as number;
        while (at !== -1 && (at === start || at < end)) {
          end = Math.max(end, at + v.length);
          at = text.indexOf(v, at + 1);
          grew = true;
        }
        next[i] = at;
      }
    }
    out += text.slice(last, start) + mask;
    last = end;
  }
  return out + text.slice(last);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function maskWalk(v: unknown, vals: readonly string[], mask: string): unknown {
  if (typeof v === 'string') return maskValues(v, vals, mask);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return v;
    const digits = String(v);
    return vals.some((t) => digits.includes(t)) ? mask : v;
  }
  if (Array.isArray(v)) return v.map((item) => maskWalk(item, vals, mask));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(v)) {
      const masked = maskValues(key, vals, mask);
      let name = masked;
      for (let n = 2; Object.hasOwn(out, name); n++) name = `${masked} (${n})`;
      Object.defineProperty(out, name, {
        value: maskWalk(value, vals, mask),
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
 * A copy of plain data with every value masked: each string and each object
 * key through {@link maskValues} (a key that masks to a name already in the
 * copy gets ` (2)`, ` (3)`… so no field is lost), and a finite number whose
 * decimal text holds a value becomes `mask`. Other values are kept. With no
 * non-empty value it returns its input.
 */
export function maskDeep(value: unknown, values: readonly string[], mask: string): unknown {
  const vals = values.filter((v) => v.length > 0);
  if (vals.length === 0) return value;
  return maskWalk(value, vals, mask);
}

/**
 * A copy of one record with its own field names kept and every field value
 * through {@link maskDeep}. For a record whose field names are this code's,
 * such as an API error.
 */
export function maskFields<T extends object>(
  record: T,
  values: readonly string[],
  mask: string,
): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    Object.defineProperty(out, key, {
      value: maskDeep(value, values, mask),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

export type LogLevel = 'info' | 'warn' | 'error';

/** Writes a single redacted log line to stderr (never stdout). */
export function log(level: LogLevel, msg: string, meta?: unknown): void {
  let line = `[${level}] ${redactSecrets(msg)}`;
  if (meta !== undefined) {
    line += ` ${JSON.stringify(redactSecrets(meta))}`;
  }
  process.stderr.write(`${line}\n`);
}
