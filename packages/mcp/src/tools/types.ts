/**
 * The declarative tool contract every tool family produces, plus the
 * {@link ApiResult}-to-MCP result mapper.
 *
 * A tool is a plain data declaration — name, gate, zod input shape, client-hint
 * annotations and a one-call handler. The server module turns each declaration
 * into a registered MCP tool. This keeps every tool a thin wrapper: one HTTP
 * call, no client-side business logic.
 */

import type { ApiError, ApiResult, LabelGridClient } from '@labelgrid/core';
import type { z } from 'zod';
import type { Config } from '../config.js';
import type { Gate } from '../gating.js';

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
};

export type ToolContext = { client: LabelGridClient; config: Config; signal?: AbortSignal };

export type ToolDef = {
  name: string;
  toolset: string;
  gate: Gate;
  title: string;
  description: string;
  inputShape: z.ZodRawShape;
  annotations: ToolAnnotations;
  /** Register the input as a strict object: an unknown key is refused before the handler. */
  strictInput?: boolean;
  preprocessInput?: (input: unknown, ctx: z.RefinementCtx) => unknown;
  /** The arguments written to the call log; the default logs them all (redacted). */
  logArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ApiResult<unknown>>;
};

export type ToolResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

/**
 * Sends a POST that supports an idempotency key. A success the API marks as an
 * earlier request's response is returned as `{ replayed, note, data }`.
 */
export async function keyedPost(
  client: LabelGridClient,
  path: string,
  body: unknown,
  idempotencyKey: string | undefined,
  note: string,
): Promise<ApiResult<unknown>> {
  const { result, replayed } = await client.exchange<unknown>('POST', path, {
    body,
    idempotency: true,
    idempotencyKey,
  });
  const earlier = 'data' in result && (replayed || result.replayUnavailable === true);
  return earlier ? { data: { replayed: true, note, data: result.data } } : result;
}

/** Hard ceiling on the serialized text of a single tool result, in characters. */
export const MAX_TOOL_TEXT = 400_000;

/** Set on a refusal whose open requests were too large to return, when it has no suggestion. */
const REQUIREMENTS_TRUNCATED_SUGGESTION =
  'The open requests were too large to return. Read them with get_release_review (view issues and view documents); do not repeat this call to retrieve them.';

/** Maps an {@link ApiResult} to an MCP tool result: pretty JSON, error flagged. */
export function toToolResult(r: ApiResult<unknown>): ToolResult {
  if ('data' in r) {
    const text = JSON.stringify(r.data ?? null, null, 2);
    if (text.length > MAX_TOOL_TEXT) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: {
                  code: 'RESULT_TOO_LARGE',
                  message:
                    'Response exceeded the 400,000-character limit; response data was omitted.',
                  status: 0,
                  suggestion:
                    'Use pagination or filters to narrow reads. If this was a write, it may already have completed. Check its state before retrying.',
                },
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    return { content: [{ type: 'text', text }] };
  }
  const errorText = JSON.stringify({ error: r.error }, null, 2);
  if (errorText.length <= MAX_TOOL_TEXT) {
    return { content: [{ type: 'text', text: errorText }], isError: true };
  }
  // Omit bulky API details first, preserving the diagnostic core when it fits.
  // Blocking issues are what a caller needs to recover, so they are kept
  // unless they are too large on their own.
  const bounded: ApiError = { ...r.error };
  if (bounded.errors !== undefined) bounded.errors = '[truncated]';
  if (bounded.errors_structured !== undefined) bounded.errors_structured = '[truncated]';
  if (bounded.details !== undefined) bounded.details = '[truncated]';
  const boundedText = JSON.stringify({ error: bounded }, null, 2);
  if (boundedText.length <= MAX_TOOL_TEXT) {
    return { content: [{ type: 'text', text: boundedText }], isError: true };
  }
  if (bounded.blocking_issues !== undefined) {
    bounded.blocking_issues = '[truncated]';
    const withoutIssuesText = JSON.stringify({ error: bounded }, null, 2);
    if (withoutIssuesText.length <= MAX_TOOL_TEXT) {
      return { content: [{ type: 'text', text: withoutIssuesText }], isError: true };
    }
  }
  // Bound raw fields before encoding. Five string prefixes of at most 8,000 code units
  // leave room even when JSON escaping expands each code unit to six characters.
  const compact: ApiError = {
    code: boundDiagnostic(bounded.code),
    message: boundDiagnostic(bounded.message),
    status: bounded.status,
    field: bounded.field === undefined ? undefined : boundDiagnostic(bounded.field),
    suggestion: bounded.suggestion === undefined ? undefined : boundDiagnostic(bounded.suggestion),
    retry_after_seconds: bounded.retry_after_seconds,
    errors: bounded.errors,
    errors_structured: bounded.errors_structured,
    details: bounded.details,
    blocking_issues: bounded.blocking_issues,
    sendback_at:
      bounded.sendback_at === undefined
        ? undefined
        : typeof bounded.sendback_at === 'string'
          ? boundDiagnostic(bounded.sendback_at)
          : '[truncated]',
  };
  // The open requests are what a caller needs to recover: kept whole whenever they fit.
  if (bounded.requirements !== undefined) {
    const withRequirementsText = JSON.stringify(
      { error: { ...compact, requirements: bounded.requirements } },
      null,
      2,
    );
    if (withRequirementsText.length <= MAX_TOOL_TEXT) {
      return { content: [{ type: 'text', text: withRequirementsText }], isError: true };
    }
    compact.requirements = '[truncated]';
    if (compact.suggestion === undefined) compact.suggestion = REQUIREMENTS_TRUNCATED_SUGGESTION;
  }
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: compact }, null, 2) }],
    isError: true,
  };
}

function boundDiagnostic(value: string): string {
  return value.length > 8_000 ? `${value.slice(0, 8_000)} [truncated]` : value;
}
