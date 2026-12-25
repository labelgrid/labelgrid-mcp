/**
 * Shared command helpers: execute an ApiResult-returning call and print it
 * (throwing exit 1 on a structured error), and parse `--fields`/`--fields-file`
 * JSON bodies and repeatable `--filter k=v` flags. The authenticated raw GET
 * for statement file downloads lives on the core client (`getRaw`).
 */

import { readFileSync } from 'node:fs';
import {
  type ApiError,
  type ApiResult,
  isArtistAccountId,
  isExpenseId,
  statementPeriodType,
} from '@labelgrid/core';
import type { Command } from 'commander';
import type { CommandContext } from './context.js';
import { displayText } from './display.js';
import { apiFailure } from './errors.js';
import { maskError, printApiError, printData, scrubSecrets } from './output.js';

/** Awaits an API result; prints data (exit 0) or the error (throws exit 1). */
export async function runApi(
  ctx: CommandContext,
  call: Promise<ApiResult<unknown>>,
): Promise<unknown> {
  const result = await call;
  if ('error' in result) {
    printApiError(ctx.out, result.error);
    throw apiFailure();
  }
  printData(ctx.out, result.data);
  return result.data;
}

/**
 * Sends a POST that supports an idempotency key. A success the API marks as an
 * earlier request's response is printed as `{ replayed, note, data }`.
 */
export async function runKeyedPost(
  ctx: CommandContext,
  path: string,
  body: unknown,
  idempotencyKey: string | undefined,
  note: string,
): Promise<void> {
  const { result, replayed } = await ctx.client.exchange<unknown>('POST', path, {
    body,
    idempotency: true,
    idempotencyKey,
  });
  const earlier = 'data' in result && (replayed || result.replayUnavailable === true);
  const shown = earlier ? { data: { replayed: true, note, data: result.data } } : result;
  await runApi(ctx, Promise.resolve(shown));
}

/** Refuses a blank key: the API treats it as no key, which turns off the retry protection. */
export function refuseBlankKey(cmd: Command, key: string | undefined): void {
  if (key !== undefined && key.trim() === '') {
    cmd.error('--idempotency-key must not be blank.');
  }
}

/** A positive decimal id: no sign, no leading zero, no dot segment. */
export const DECIMAL_ID = /^[1-9][0-9]*$/;

/**
 * A positive decimal id, or a usage error. Checked before an id goes into a
 * path, so a value such as `..` can never change the route.
 */
export function requireId(cmd: Command, flag: string, value: string): string {
  if (!DECIMAL_ID.test(value)) {
    cmd.error(`${flag} must be a positive whole number (received "${value}").`);
  }
  return value;
}

/** An artist account's `account_number` (a UUID), or a usage error. */
export function requireAccountId(cmd: Command, flag: string, value: string): string {
  if (!isArtistAccountId(value)) {
    cmd.error(`${flag} must be an artist account's account_number, a UUID (received "${value}").`);
  }
  return value;
}

/** A statement period, `YYYY-MM` or a quarter such as `Q12026`, or a usage error. */
export function requirePeriod(cmd: Command, flag: string, value: string): string {
  if (statementPeriodType(value) === undefined) {
    cmd.error(`${flag} must be YYYY-MM or a quarter such as Q12026 (received "${value}").`);
  }
  return value;
}

/** An expense id: a positive whole number that is a safe integer, or a usage error. */
export function requireExpenseId(cmd: Command, flag: string, value: string): number {
  requireId(cmd, flag, value);
  const id = Number(value);
  if (!isExpenseId(id)) {
    cmd.error(`${flag} is too large to be an expense id (received "${value}").`);
  }
  return id;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * A decimal number such as `12.50` or `-5`, or a usage error. The text is
 * checked before any conversion, so `0x10`, `1e3` and a blank are refused.
 */
export function requireDecimal(
  cmd: Command,
  flag: string,
  value: string,
  rules: { maxDecimals: number; min: number; max: number; nonZero?: boolean },
): number {
  const dot = value.indexOf('.');
  const decimals = dot === -1 ? 0 : value.length - dot - 1;
  if (!DECIMAL.test(value) || decimals > rules.maxDecimals) {
    cmd.error(
      `${flag} must be a number with at most ${rules.maxDecimals} decimals (received "${value}").`,
    );
  }
  const n = Number(value);
  if (n < rules.min || n > rules.max) {
    cmd.error(`${flag} must be between ${rules.min} and ${rules.max} (received "${value}").`);
  }
  if (rules.nonZero === true && n === 0) {
    cmd.error(`${flag} must not be zero.`);
  }
  return n;
}

/** A value that matches a pattern, or a usage error naming what was expected. */
export function requirePattern(
  cmd: Command,
  flag: string,
  value: string,
  pattern: RegExp,
  what: string,
): string {
  if (!pattern.test(value)) {
    cmd.error(`${flag} must be ${what} (received "${value}").`);
  }
  return value;
}

/** A record's public id: a 26-character ULID (no dot, slash or percent can match). */
const PUBLIC_ID = /^[0-9A-Za-z]{26}$/;

/**
 * A positive decimal id or a 26-character public id (a ULID), or a usage
 * error. For the routes that accept either form, such as a release or a track.
 */
export function requireRecordRef(cmd: Command, flag: string, value: string): string {
  if (!DECIMAL_ID.test(value) && !PUBLIC_ID.test(value)) {
    cmd.error(
      `${flag} must be a positive whole number or a 26-character public id (received "${value}").`,
    );
  }
  return value;
}

/** Prints a structured error and throws exit 1 (for locally-detected errors). */
export function failWith(ctx: CommandContext, error: ApiError): never {
  printApiError(ctx.out, error);
  throw apiFailure();
}

/**
 * Prints a structured error, then (outside `--json`) its suggestion on its
 * own line, and ends the command with exit 1. The error is masked first; the
 * stderr lines show its text escaped, the `--json` error on stdout is the
 * masked error as it is.
 */
export function fail(ctx: CommandContext, received: ApiError): never {
  const { stderr, stdout, secrets } = ctx.out;
  const error = maskError(received, secrets);
  // A stderr that cannot be written does not stop the --json error or the exit with 1.
  const toStderr = (text: string): void => {
    try {
      stderr.write(text);
    } catch {
      // Nothing more can be shown there; the exit code still reports the failure.
    }
  };
  toStderr(
    `${scrubSecrets(`${displayText(error.code)}: ${displayText(error.message)}`, secrets)}\n`,
  );
  if (ctx.out.json) {
    stdout.write(`${JSON.stringify({ error }, null, 2)}\n`);
  } else if (error.suggestion !== undefined) {
    toStderr(`${scrubSecrets(displayText(error.suggestion), secrets)}\n`);
  }
  throw apiFailure();
}

/**
 * Resolves the request body from --fields (inline JSON) or --fields-file (a
 * JSON file). Exactly one must be provided; parse problems are usage errors.
 */
export function parseFields(
  cmd: Command,
  fields: string | undefined,
  fieldsFile: string | undefined,
): Record<string, unknown> {
  if (fields !== undefined && fieldsFile !== undefined) {
    cmd.error('Pass either --fields or --fields-file, not both.');
  }
  let raw: string;
  if (fields !== undefined) {
    raw = fields;
  } else if (fieldsFile !== undefined) {
    try {
      raw = readFileSync(fieldsFile, 'utf8');
    } catch {
      return cmd.error(`Could not read --fields-file: ${fieldsFile}.`);
    }
  } else {
    return cmd.error('Missing required option: --fields <json> or --fields-file <path>.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return cmd.error('The fields payload is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return cmd.error('The fields payload must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/** Commander collector for a repeatable `--filter k=v` option. */
export function collectFilter(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Turns collected `k=v` strings into a filters object (usage error on a bad pair). */
export function parseFilters(
  cmd: Command,
  pairs: string[] | undefined,
): Record<string, string> | undefined {
  if (pairs === undefined || pairs.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) {
      cmd.error(`Invalid --filter "${pair}" — expected key=value.`);
    }
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** Parses a comma-separated list flag into an array (undefined passes through). */
export function commaList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}
