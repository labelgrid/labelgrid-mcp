/**
 * Artist royalties (finance toolset): one read tool over the artist accounts,
 * statements, transactions and expenses, a safe-write tool that creates, edits
 * and deletes an uncommitted expense, and a separately gated tool that commits
 * one.
 *
 * Each call accepts only the fields of the view or action it selects, and is
 * refused before any request otherwise. The writes go through the shared core
 * functions, which report a write as done only when its response shows it.
 */

import {
  ARTIST_EXPENSE_CATEGORIES,
  ARTIST_EXPENSE_FIELDS,
  type ApiResult,
  EXPENSE_DATE_PATTERN,
  type ExpenseReadBack,
  IDEMPOTENCY_KEY_PATTERN,
  RELEASE_REF_PATTERN,
  STATEMENT_PERIOD_PATTERN,
  artistRoyaltyPaths,
  commitArtistExpense,
  createArtistExpense,
  deleteArtistExpense,
  hasAtMostTwoDecimals,
  isArtistAccountId,
  isExpenseEtag,
  isExpenseId,
  readArtistExpense,
  statementPeriodType,
  updateArtistExpense,
  withAccessHint,
  withExpenseEtag,
} from '@labelgrid/core';
import { z } from 'zod';
import { MAX_TOOL_TEXT, type ToolDef } from './types.js';

const ACCOUNT_ID_MESSAGE =
  'account_id must be the account UUID (`account_number`), not a numeric id.';

const accountId = z.string().uuid(ACCOUNT_ID_MESSAGE);
const expenseId = z.number().int().positive();

const ETAG_MESSAGE =
  '`etag` must be the one from query_artist_royalties (view expense) for this expense, unchanged and with its double quotes, so the write is refused if the expense changed since that read. Read the expense and check it first. When that read shows `etag: null`, this tool cannot make the write: stop and report it.';

/** The ETag of the caller's own read; the tools never read one for themselves. */
const etag = z.string(ETAG_MESSAGE);

const READ_BACK: ExpenseReadBack = {
  one: (id) => `query_artist_royalties (view expense, expense_id ${id})`,
  list: 'query_artist_royalties (view expenses, every page, without committed_status)',
};

function refuse(message: string): ApiResult<never> {
  return { error: { code: 'INVALID_SELECTOR', message, status: 0 } };
}

/** The first supplied key outside `allowed`, if any. */
function foreignKey(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(args).find((key) => args[key] !== undefined && !allowed.includes(key));
}

const VIEW_FIELDS: Record<string, readonly string[]> = {
  accounts: ['search', 'page', 'per_page'],
  account: ['account_id'],
  statements: ['account_id', 'period', 'search', 'page', 'per_page'],
  statement: ['account_id', 'period'],
  transactions: ['account_id', 'start_date', 'end_date', 'page', 'per_page'],
  expenses: [
    'account_id',
    'search',
    'start_date',
    'end_date',
    'committed_status',
    'page',
    'per_page',
  ],
  expense: ['expense_id'],
};

const VIEWS = [
  'accounts',
  'account',
  'statements',
  'statement',
  'transactions',
  'expenses',
  'expense',
] as const;

const PDF_SUGGESTION =
  "This statement is too long to return. Download it with download_statement (format 'artist_statement_pdf', same account_id and period).";

/** The statement view's size failures both point to the PDF. */
function statementResult(result: ApiResult<unknown>): ApiResult<unknown> {
  if ('error' in result) {
    if (result.error.code === 'RESPONSE_TOO_LARGE') {
      return {
        error: {
          ...result.error,
          message: 'The statement is over the response size limit.',
          suggestion: PDF_SUGGESTION,
        },
      };
    }
    return withAccessHint(result);
  }
  if (JSON.stringify(result.data ?? null, null, 2).length > MAX_TOOL_TEXT) {
    return {
      error: {
        code: 'RESULT_TOO_LARGE',
        message: 'Response exceeded the 400,000-character limit; response data was omitted.',
        status: 0,
        suggestion: PDF_SUGGESTION,
      },
    };
  }
  return result;
}

const queryArtistRoyalties: ToolDef = {
  name: 'query_artist_royalties',
  toolset: 'finance',
  gate: 'read',
  title: 'Query artist royalties',
  description:
    'Read artist royalty data (needs a plan with Artist Royalties). Pick ONE `view`; each takes only the fields listed. ' +
    '`accounts`: your artist accounts and balances (`search`). ' +
    '`account`: one account (`account_id`). ' +
    '`statements`: accounts that have statements (`account_id`, `period`, `search`). ' +
    '`statement`: one period of one account with its transactions (`account_id`, `period`); late royalties or corrections can change it. ' +
    "`transactions`: one account's transactions (`account_id`, `start_date`/`end_date`). " +
    '`expenses`: expenses (`account_id`, `search`, `start_date`/`end_date`, `committed_status`); `account_id` also lists expenses on releases that artist appears on. ' +
    '`expense`: one expense (`expense_id`). ' +
    'A statement as a PDF, or one too long to return: download_statement. ' +
    'The four lists also take `page` and `per_page` (default 50, max 1000).',
  inputShape: {
    view: z.enum(VIEWS),
    account_id: accountId.optional(),
    period: z.string().regex(STATEMENT_PERIOD_PATTERN).optional(),
    expense_id: expenseId.optional(),
    search: z.string().optional(),
    start_date: z.string().optional(),
    end_date: z.string().optional(),
    committed_status: z.enum(['committed', 'uncommitted']).optional(),
    page: z.number().int().positive().optional(),
    per_page: z.number().int().min(1).max(1000).optional(),
  },
  annotations: { readOnlyHint: true },
  strictInput: true,
  handler: async (args, { client }) => {
    const view = args.view as string;
    const allowed = VIEW_FIELDS[view];
    if (allowed === undefined) return refuse(`Unknown view '${String(view)}'.`);
    const extra = foreignKey(args, ['view', ...allowed]);
    if (extra !== undefined) {
      return refuse(`view '${view}' does not take \`${extra}\`; it takes: ${allowed.join(', ')}.`);
    }
    if (args.account_id !== undefined && !isArtistAccountId(args.account_id)) {
      return refuse(ACCOUNT_ID_MESSAGE);
    }
    if (args.period !== undefined && statementPeriodType(args.period) === undefined) {
      return refuse('period must be `YYYY-MM` or a quarter as `Q12026`.');
    }
    if (args.expense_id !== undefined && !isExpenseId(args.expense_id)) {
      return refuse('expense_id must be a positive integer.');
    }
    const needs = (field: string): ApiResult<never> | undefined =>
      args[field] === undefined ? refuse(`view '${view}' requires \`${field}\`.`) : undefined;
    const paging = { page: args.page, per_page: args.per_page };
    switch (view) {
      case 'accounts':
        return withAccessHint(
          await client.get(artistRoyaltyPaths.accounts(), {
            ...paging,
            filter: { search: args.search },
          }),
        );
      case 'account': {
        const missing = needs('account_id');
        if (missing) return missing;
        return withAccessHint(
          await client.get(artistRoyaltyPaths.account(args.account_id as string)),
        );
      }
      case 'statements':
        return withAccessHint(
          await client.get(artistRoyaltyPaths.statements(), {
            ...paging,
            filter: {
              account_id: args.account_id,
              type: args.period === undefined ? undefined : statementPeriodType(args.period),
              period: args.period,
              search: args.search,
            },
          }),
        );
      case 'statement': {
        const missing = needs('account_id') ?? needs('period');
        if (missing) return missing;
        return statementResult(
          await client.get(
            artistRoyaltyPaths.statement(args.account_id as string, args.period as string),
          ),
        );
      }
      case 'transactions': {
        const missing = needs('account_id');
        if (missing) return missing;
        return withAccessHint(
          await client.get(artistRoyaltyPaths.transactions(args.account_id as string), {
            ...paging,
            filter: { start_date: args.start_date, end_date: args.end_date },
          }),
        );
      }
      case 'expenses':
        return withAccessHint(
          await client.get(artistRoyaltyPaths.expenses(), {
            ...paging,
            filter: {
              account_id: args.account_id,
              search: args.search,
              start_date: args.start_date,
              end_date: args.end_date,
              committed_status: args.committed_status,
            },
          }),
        );
      default: {
        const missing = needs('expense_id');
        if (missing) return missing;
        return withExpenseEtag(await readArtistExpense(client, args.expense_id as number));
      }
    }
  },
};

const ACTION_FIELDS: Record<string, readonly string[]> = {
  create: [...ARTIST_EXPENSE_FIELDS, 'idempotency_key'],
  update: ['expense_id', 'etag', ...ARTIST_EXPENSE_FIELDS],
  delete: ['expense_id', 'etag'],
};

/** The request body: the editable fields given, a null kept only on update. */
function expenseBody(args: Record<string, unknown>, keepNull: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of ARTIST_EXPENSE_FIELDS) {
    const value = args[field];
    if (value === undefined || (value === null && !keepNull)) continue;
    body[field] = value;
  }
  return body;
}

const expenseLogArgs = (args: Record<string, unknown>): Record<string, unknown> => ({
  action: args.action,
  ...(args.expense_id !== undefined ? { expense_id: args.expense_id } : {}),
});

const manageArtistExpense: ToolDef = {
  name: 'manage_artist_expense',
  toolset: 'finance',
  gate: 'safe_write',
  title: 'Manage an artist expense',
  description:
    'Create, edit or delete an artist expense that is not committed. ' +
    '`create`: `idempotency_key` (your own; reuse it only to retry this same create), `date`, `category`, `amount`, and `account_id` or `release_id`. ' +
    '`update`: `expense_id`, `etag` and only the fields to change; to move an expense from an account to a release, send `release_id` with `account_id: null`; `null` clears `artist_split_percentage` or `description`. ' +
    '`delete`: `expense_id` and `etag`. ' +
    '`etag`: from query_artist_royalties view expense. ' +
    '`amount`: not zero, at most 2 decimals, negative only for Adjustment. ' +
    'On UNKNOWN_OUTCOME, do what it says before any retry. ' +
    'A committed expense cannot be edited or deleted. Committing is commit_artist_expense.',
  inputShape: {
    action: z.enum(['create', 'update', 'delete']),
    expense_id: expenseId.optional(),
    date: z.string().regex(EXPENSE_DATE_PATTERN).optional(),
    category: z.enum(ARTIST_EXPENSE_CATEGORIES).optional(),
    amount: z.number().min(-99999999.99).max(99999999.99).optional(),
    account_id: accountId.nullable().optional(),
    release_id: z.string().regex(RELEASE_REF_PATTERN).nullable().optional(),
    artist_split_percentage: z.number().min(0).max(100).nullable().optional(),
    description: z.string().nullable().optional(),
    idempotency_key: z.string().regex(IDEMPOTENCY_KEY_PATTERN).optional(),
    etag: etag.optional(),
  },
  annotations: { destructiveHint: true },
  strictInput: true,
  logArgs: expenseLogArgs,
  handler: async (args, { client }) => {
    if ('commit' in args) {
      return refuse(
        'manage_artist_expense does not take `commit`. Committing is commit_artist_expense.',
      );
    }
    const action = args.action as string;
    const allowed = ACTION_FIELDS[action];
    if (allowed === undefined) return refuse(`Unknown action '${String(action)}'.`);
    const extra = foreignKey(args, ['action', ...allowed]);
    if (extra !== undefined) {
      return refuse(
        `action '${action}' does not take \`${extra}\`; it takes: ${allowed.join(', ')}.`,
      );
    }
    if (
      args.account_id !== undefined &&
      args.account_id !== null &&
      !isArtistAccountId(args.account_id)
    ) {
      return refuse(ACCOUNT_ID_MESSAGE);
    }
    if (
      typeof args.artist_split_percentage === 'number' &&
      !hasAtMostTwoDecimals(args.artist_split_percentage)
    ) {
      return refuse('artist_split_percentage takes at most 2 decimals.');
    }
    if (action === 'create') {
      if (args.idempotency_key === undefined) {
        return refuse(
          'action create requires `idempotency_key`: your own key, reused only to retry this same create.',
        );
      }
      for (const field of ['date', 'category', 'amount']) {
        if (args[field] === undefined || args[field] === null) {
          return refuse(`action create requires \`${field}\`.`);
        }
      }
      const body = expenseBody(args, false);
      if (body.account_id === undefined && body.release_id === undefined) {
        return refuse('action create requires `account_id` or `release_id`.');
      }
      return createArtistExpense(client, body, args.idempotency_key as string, READ_BACK);
    }
    if (!isExpenseId(args.expense_id)) {
      return refuse(`action ${action} requires \`expense_id\`: a positive integer.`);
    }
    if (action === 'update') {
      const body = expenseBody(args, true);
      if (Object.keys(body).length === 0) {
        return refuse(
          'action update needs at least one field to change. Committing is commit_artist_expense.',
        );
      }
      if (!isExpenseEtag(args.etag)) return refuse(ETAG_MESSAGE);
      return updateArtistExpense(client, args.expense_id, body, READ_BACK, {
        ifMatch: args.etag,
      });
    }
    if (!isExpenseEtag(args.etag)) return refuse(ETAG_MESSAGE);
    return deleteArtistExpense(client, args.expense_id, READ_BACK, { ifMatch: args.etag });
  },
};

const commitArtistExpenseTool: ToolDef = {
  name: 'commit_artist_expense',
  toolset: 'finance',
  gate: 'expense_commit',
  title: 'Commit an artist expense',
  description:
    "Commit an artist expense as it is stored now: applies it to the artist's balance. FINAL: a committed expense cannot be edited, committed again or deleted. " +
    'Read it first (query_artist_royalties view expense) and send its `etag`. Its `account` receives it; with no `account`, the artists on its `release` when it is committed do, whatever list it appeared in. ' +
    'If the outcome is unknown, read it again before retrying.',
  inputShape: {
    expense_id: expenseId,
    etag,
  },
  annotations: { destructiveHint: true },
  strictInput: true,
  logArgs: (args) => ({ expense_id: args.expense_id }),
  handler: async (args, { client }) => {
    const extra = foreignKey(args, ['expense_id', 'etag']);
    if (extra !== undefined) {
      return refuse(`commit_artist_expense takes only \`expense_id\` and \`etag\`, not \`${extra}\`.`);
    }
    if (!isExpenseId(args.expense_id)) {
      return refuse('commit_artist_expense requires `expense_id`: a positive integer.');
    }
    if (!isExpenseEtag(args.etag)) return refuse(ETAG_MESSAGE);
    return commitArtistExpense(client, args.expense_id, READ_BACK, { ifMatch: args.etag });
  },
};

export const artistRoyaltyTools: ToolDef[] = [
  queryArtistRoyalties,
  manageArtistExpense,
  commitArtistExpenseTool,
];
