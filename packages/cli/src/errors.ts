/**
 * The CLI's exit-code contract:
 *   0 — success
 *   1 — an API or structured error (already printed by the time this throws)
 *   2 — usage error (bad flags/arguments; commander errors map here too)
 */

import { maskValues } from '@labelgrid/core';

export class CliError extends Error {
  readonly exitCode: number;

  constructor(exitCode: number, message = '') {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

/** Thrown after a structured API error has been printed. */
export function apiFailure(): CliError {
  return new CliError(1);
}

/** Thrown after a confirmation prompt was declined. */
export function aborted(): CliError {
  return new CliError(1);
}

/** The mask a redacted token value is replaced with in error output. */
const ERROR_MASK = '[redacted]';

/** Replaces every occurrence of a known token value in `text` with the mask. */
export function redactToken(text: string, token?: string): string {
  if (token === undefined || token.length === 0) return text;
  return maskValues(text, [token], ERROR_MASK);
}

/** Replaces every occurrence of every known token value in `text` with the mask. */
export function redactTokens(text: string, tokens: readonly string[]): string {
  return maskValues(text, tokens, ERROR_MASK);
}

/**
 * Sanitizes an UNEXPECTED (non-structured) error message for display:
 *   1. redacts every known token value in the whole message, so a token that
 *      spans a line break or the cut below leaves no part of itself,
 *   2. keeps only the first line (drops any trailing stderr / argv dump),
 *   3. reduces a child-process `Command failed: <exe> <argv…>` prefix to just
 *      `Command failed: <exe>` — the argv can carry a secret.
 * Exit-code handling is unchanged; only the printed text is sanitized.
 */
export function scrubErrorMessage(raw: string, tokens?: string | readonly string[]): string {
  const list = tokens === undefined ? [] : typeof tokens === 'string' ? [tokens] : tokens;
  const firstLine = redactTokens(raw, list).split('\n', 1)[0];
  return firstLine.replace(/^(Command failed:\s*\S+).*$/, '$1');
}
