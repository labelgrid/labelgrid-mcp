/**
 * Shared parsing for the configurable request/transfer timeouts, used by both
 * the MCP server (env vars) and the CLI (flags and env vars). A value must be a
 * whole number of milliseconds from 1 to {@link MAX_TIMEOUT_MS}; anything else
 * is rejected so the caller can fall back to the client default and warn once.
 */

/** The largest timeout accepted: the longest delay Node's timers can hold. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type TimeoutParse = {
  /** The parsed ms, 1 to {@link MAX_TIMEOUT_MS}, or undefined when unset OR invalid. */
  value: number | undefined;
  /** True only when a value was supplied but was not a whole number in that range. */
  invalid: boolean;
};

/** Parses a timeout string into whole milliseconds, 1 to {@link MAX_TIMEOUT_MS}. */
export function parseTimeoutMs(raw: string | undefined): TimeoutParse {
  if (raw === undefined || raw.trim() === '') return { value: undefined, invalid: false };
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n > 0 && n <= MAX_TIMEOUT_MS) {
    return { value: n, invalid: false };
  }
  return { value: undefined, invalid: true };
}
