/**
 * `labelgrid artist-royalties` — artist accounts, their statements and
 * transactions, and artist expenses:
 *   accounts | account | statements | statement | download-statement |
 *   transactions | expenses | expense — reads;
 *   create-expense | update-expense | delete-expense | commit-expense — writes.
 * Every id is checked before it goes into a path. A write is reported as done
 * only when its response proves it; anything else is UNKNOWN_OUTCOME with what
 * to read before acting again. `delete-expense` and `commit-expense` prompt.
 */

import { randomUUID } from 'node:crypto';
import {
  ARTIST_EXPENSE_CATEGORIES,
  type ApiResult,
  EXPENSE_DATE_PATTERN,
  EXPENSE_ETAG_PATTERN,
  type ExpensePrecondition,
  type ExpenseReadBack,
  IDEMPOTENCY_KEY_PATTERN,
  RELEASE_REF_PATTERN,
  accessHintError,
  artistRoyaltyPaths,
  commitArtistExpense,
  createArtistExpense,
  deleteArtistExpense,
  isArtistAccountId,
  readArtistExpense,
  statementPeriodType,
  updateArtistExpense,
  withAccessHint,
  withExpenseEtag,
} from '@labelgrid/core';
import { type Command, Option } from 'commander';
import { confirmOrAbort } from '../confirm.js';
import type { CommandContext, GlobalOpts, Resolved } from '../context.js';
import { buildContext } from '../context.js';
import { displayText } from '../display.js';
import { validateOutPath } from '../downloads.js';
import { maskData, printData, scrubSecrets, writeAndWait } from '../output.js';
import {
  fail,
  requireAccountId,
  requireDecimal,
  requireExpenseId,
  requirePattern,
  requirePeriod,
} from '../run.js';
import { PDF_SIGNATURE, PDF_TRAILER, saveAuthenticatedDownload } from './download.js';

const GROUP = 'labelgrid artist-royalties';

const READ_BACK: ExpenseReadBack = {
  one: (id) => `\`${GROUP} expense ${id}\``,
  list: `\`${GROUP} expenses\` (every page; without --status)`,
};

const AMOUNT_RULES = { maxDecimals: 2, min: -99999999.99, max: 99999999.99, nonZero: true };
const SPLIT_RULES = { maxDecimals: 2, min: 0, max: 100 };

/** The terms a commit preview shows and compares with the committed record. */
const TERMS = [
  'date',
  'category',
  'amount',
  'ledger_amount',
  'artist_split_percentage',
  'account_id',
  'release_id',
] as const;

/** A copy of API data with every string value and key escaped for a person. */
function escapedCopy(value: unknown): unknown {
  if (typeof value === 'string') return displayText(value);
  if (Array.isArray(value)) return value.map(escapedCopy);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        displayText(k),
        escapedCopy(v),
      ]),
    );
  }
  return value;
}

/**
 * Prints a result's data (masked, then escaped outside `--json`), or fails
 * with its error (a 401 gains the access advice). Returns the data as received.
 */
function show(ctx: CommandContext, result: ApiResult<unknown>): unknown {
  const checked = withAccessHint(result);
  if ('error' in checked) fail(ctx, checked.error);
  const masked = maskData(checked.data, ctx.out.secrets);
  printData(ctx.out, ctx.out.json ? masked : escapedCopy(masked));
  return checked.data;
}

function context(resolved: Resolved, cmd: Command): CommandContext {
  return buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
}

function paging(opts: { page?: string; perPage?: string }): Record<string, unknown> {
  return { page: opts.page, per_page: opts.perPage };
}

/**
 * A term as shown to a person: masked with `secrets`, then serialised and
 * escaped; a null as "not set".
 */
function term(value: unknown, secrets: readonly string[]): string {
  if (value === null || value === undefined) return 'not set';
  const masked = maskData(value, secrets);
  return displayText(typeof masked === 'string' ? masked : JSON.stringify(masked));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Who receives a committed expense, as the preview proved it. */
type Recipient =
  | { kind: 'account'; number: string; artist: unknown; artistId: unknown }
  | { kind: 'release'; title: unknown; publicId: string };

type Preview = { expense: Record<string, unknown>; recipient: Recipient };

/** What a preview read proves: the preview, that the expense is already committed, or what it lacks. */
type Proof = Preview | { alreadyCommitted: true } | { lacks: string };

/**
 * Checks that a preview read proves what the prompt states: the same id, not
 * committed, and the terms {@link proveTerms} checks. Returns what it lacks
 * otherwise.
 */
function provePreview(data: unknown, expenseId: number): Proof {
  const expense = record(data);
  if (expense === undefined) return { lacks: 'an expense record' };
  if (expense.id !== expenseId) return { lacks: `expense ${expenseId}` };
  if (expense.committed === true) return { alreadyCommitted: true };
  if (expense.committed !== false) return { lacks: 'whether it is committed' };
  return proveTerms(expense);
}

/**
 * Checks that a record shows the terms a preview states: a date, a known
 * category, a numeric amount and a numeric ledger amount (the signed amount
 * that reaches the balance), a split that is a number or an explicit null, a
 * release_id that matches its release, and a recipient whose two forms agree.
 * Returns what it lacks otherwise.
 */
function proveTerms(expense: Record<string, unknown>): Preview | { lacks: string } {
  if (typeof expense.date !== 'string' || expense.date === '') return { lacks: 'a date' };
  if (!(ARTIST_EXPENSE_CATEGORIES as readonly unknown[]).includes(expense.category)) {
    return { lacks: 'a known category' };
  }
  if (typeof expense.amount !== 'number' || !Number.isFinite(expense.amount)) {
    return { lacks: 'a numeric amount' };
  }
  if (typeof expense.ledger_amount !== 'number' || !Number.isFinite(expense.ledger_amount)) {
    return { lacks: 'a numeric ledger_amount' };
  }
  const split = expense.artist_split_percentage;
  if (
    !('artist_split_percentage' in expense) ||
    (split !== null && (typeof split !== 'number' || !Number.isFinite(split)))
  ) {
    return { lacks: 'a split percentage or an explicit null' };
  }
  // The release pair, whoever is paid: a release on an expense that has an
  // account still has effects when the expense is committed.
  const shownRelease = record(expense.release);
  if (
    !('release_id' in expense) ||
    (shownRelease !== undefined
      ? typeof shownRelease.public_id !== 'string' || shownRelease.public_id !== expense.release_id
      : expense.release !== null || expense.release_id !== null)
  ) {
    return { lacks: 'a release_id that matches its release' };
  }
  const account = record(expense.account);
  if (account !== undefined) {
    const number = account.account_number;
    if (
      !isArtistAccountId(number) ||
      typeof expense.account_id !== 'string' ||
      number.toLowerCase() !== expense.account_id.toLowerCase()
    ) {
      return { lacks: 'an account_id that matches its account' };
    }
    return {
      expense,
      recipient: {
        kind: 'account',
        number,
        artist: record(account.artist)?.name,
        artistId: record(account.artist)?.id,
      },
    };
  }
  // A release expense only when the record says plainly that it has no account.
  if (expense.account !== null || expense.account_id !== null) {
    return { lacks: 'an account_id that matches its account' };
  }
  const release = record(expense.release);
  if (release === undefined) return { lacks: 'an account or a release' };
  const publicId = release.public_id;
  if (
    typeof publicId !== 'string' ||
    !RELEASE_REF_PATTERN.test(publicId) ||
    typeof expense.release_id !== 'string' ||
    expense.release_id !== publicId
  ) {
    return { lacks: 'a release_id that matches its release' };
  }
  return { expense, recipient: { kind: 'release', title: release.title, publicId } };
}

/**
 * The terms of a preview, one per line, masked with `s`. An account expense
 * that also has a release names it.
 */
function termsText(expenseId: number, preview: Preview, s: readonly string[]): string {
  const e = preview.expense;
  const r = preview.recipient;
  const release = r.kind === 'account' ? record(e.release) : undefined;
  const lines = [
    `expense ${expenseId}`,
    `date: ${term(e.date, s)}`,
    `category: ${term(e.category, s)}`,
    `amount: ${term(e.amount, s)}`,
    `ledger amount: ${term(e.ledger_amount, s)}`,
    `split: ${e.artist_split_percentage === null ? 'not set' : `${term(e.artist_split_percentage, s)}%`}`,
    r.kind === 'account'
      ? `account: ${term(r.number, s)} (${term(r.artist, s)})`
      : `release: ${term(r.title, s)} (${term(r.publicId, s)})`,
  ];
  if (release !== undefined) {
    lines.push(`release: ${term(release.title, s)} (${term(release.public_id, s)})`);
  }
  return scrubSecrets(`${lines.join('\n')}\n`, s);
}

function commitPrompt(expenseId: number, r: Recipient, s: readonly string[]): string {
  const asStored = `commit artist expense ${expenseId} as stored when the request is made`;
  return r.kind === 'account'
    ? `${asStored}, to account ${term(r.number, s)} (${term(r.artist, s)}): this applies it to the artist's balance and cannot be undone`
    : `${asStored}, split among the artists on release ${term(r.title, s)} (${term(r.publicId, s)}) as they are when the commit is posted: this applies it to their balances and cannot be undone`;
}

function sameTerm(field: (typeof TERMS)[number], before: unknown, after: unknown): boolean {
  if (field === 'account_id' && typeof before === 'string' && typeof after === 'string') {
    return before.toLowerCase() === after.toLowerCase();
  }
  return JSON.stringify(before ?? null) === JSON.stringify(after ?? null);
}

/** The recipient as one comparable value: its kind and its identifier. */
function recipientKey(r: Recipient): string {
  return r.kind === 'account'
    ? `account:${r.number.toLowerCase()}:${JSON.stringify(r.artistId ?? null)}`
    : `release:${r.publicId}`;
}

/**
 * The terms that differ between the preview and a later record, in the order
 * of {@link TERMS}, then `recipient` when the later record's recipient is
 * given, differs, and no account_id or release_id change already says so.
 * Writes nothing.
 */
function changedTerms(
  before: Preview,
  after: Record<string, unknown>,
  afterRecipient: Recipient | undefined,
): string[] {
  const changed: string[] = TERMS.filter(
    (field) => !sameTerm(field, before.expense[field], after[field]),
  );
  if (
    afterRecipient !== undefined &&
    recipientKey(afterRecipient) !== recipientKey(before.recipient) &&
    !changed.includes('account_id') &&
    !changed.includes('release_id')
  ) {
    changed.push('recipient');
  }
  return changed;
}

/** Writes a line on stderr; a stderr that cannot be written does not stop the command. */
function note(ctx: CommandContext, text: string): void {
  try {
    ctx.out.stderr.write(scrubSecrets(text, ctx.out.secrets));
  } catch {
    // The exit code and the --json error still report the outcome.
  }
}

/** Names, on stderr, each changed term (`when` says between which records). */
function noteChanges(
  ctx: CommandContext,
  changed: string[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  when: string,
): void {
  for (const field of changed) {
    note(
      ctx,
      field === 'recipient'
        ? `the recipient changed ${when}.\n`
        : `${field} changed ${when}: was ${term(before[field], ctx.out.secrets)}, now ${term(after[field], ctx.out.secrets)}.\n`,
    );
  }
}

/**
 * Reads the expense and proves it as a preview, or fails with what it lacks.
 * `etag` is the one of that same response, absent when it had no usable one.
 */
async function readPreview(
  ctx: CommandContext,
  expenseId: number,
): Promise<Preview & { etag?: string }> {
  const { result: read, etag } = await readArtistExpense(ctx.client, expenseId);
  if ('error' in read) fail(ctx, read.error);
  const proved = provePreview(read.data, expenseId);
  if ('alreadyCommitted' in proved) {
    fail(ctx, {
      code: 'ALREADY_COMMITTED',
      message: `Expense ${expenseId} is already committed; this command sent no commit.`,
      status: 0,
    });
  }
  if ('lacks' in proved) {
    fail(ctx, {
      code: 'PREVIEW_INCOMPLETE',
      message: `The expense read before the commit does not show ${proved.lacks}, so nothing was committed. Read it with ${READ_BACK.one(expenseId)}.`,
      status: 0,
    });
  }
  return etag === undefined ? proved : { ...proved, etag };
}

/** Whether two ETags name the same record; a weakened one still does. */
function sameEtag(a: string, b: string): boolean {
  return a.replace(/^W\//, '') === b.replace(/^W\//, '');
}

const IF_MATCH_HELP =
  'the etag that `expense <id>` printed; the write is refused if the expense changed since that read. Without it no such check is made';

/** The arguments of the invocation as typed. Commander keeps them but does not type them. */
function typedArgs(cmd: Command): string[] {
  let root = cmd;
  while (root.parent) root = root.parent;
  return (root as Command & { rawArgs: string[] }).rawArgs;
}

/**
 * The precondition from --if-match, or undefined when it was not given. An
 * option whose value is missing takes the next argument, so a typed --if-match
 * can end as the value of --token; that must not send the write unchecked.
 */
function ifMatchOption(cmd: Command, value: string | undefined): ExpensePrecondition | undefined {
  const typed = typedArgs(cmd).filter((arg) => /^--if-match(?:=|$)/.test(arg)).length;
  if (typed !== (value === undefined ? 0 : 1)) {
    cmd.error(
      'Pass --if-match once, with its value. If you did, the option before it has no value and took it.',
    );
  }
  if (value === undefined) return undefined;
  return {
    ifMatch: requirePattern(
      cmd,
      '--if-match',
      value,
      EXPENSE_ETAG_PATTERN,
      `the etag from \`${GROUP} expense <id>\` with its double quotes, inside single quotes and without backslashes (from --json output, take it with \`jq -r .etag\`)`,
    ),
  };
}

type ExpenseFlags = {
  date?: string;
  category?: string;
  amount?: string;
  account?: string;
  release?: string;
  split?: string;
  description?: string;
};

/** The request body from the typed flags given; each is checked first. */
function expenseBody(cmd: Command, opts: ExpenseFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.date !== undefined) {
    body.date = requirePattern(
      cmd,
      '--date',
      opts.date,
      EXPENSE_DATE_PATTERN,
      'a date as YYYY-MM-DD',
    );
  }
  if (opts.category !== undefined) body.category = opts.category;
  if (opts.amount !== undefined) {
    body.amount = requireDecimal(cmd, '--amount', opts.amount, AMOUNT_RULES);
  }
  if (opts.account !== undefined)
    body.account_id = requireAccountId(cmd, '--account', opts.account);
  if (opts.release !== undefined) {
    body.release_id = requirePattern(
      cmd,
      '--release',
      opts.release,
      RELEASE_REF_PATTERN,
      'a release id or public id: 1 to 64 letters or digits',
    );
  }
  if (opts.split !== undefined) {
    body.artist_split_percentage = requireDecimal(cmd, '--split', opts.split, SPLIT_RULES);
  }
  if (opts.description !== undefined) body.description = opts.description;
  return body;
}

function categoryOption(): Option {
  return new Option('--category <category>', 'expense category').choices([
    ...ARTIST_EXPENSE_CATEGORIES,
  ]);
}

export function registerArtistRoyalties(program: Command, resolved: Resolved): void {
  const group = program
    .command('artist-royalties')
    .description('Artist accounts, statements, transactions and expenses');

  group
    .command('accounts')
    .description('List your artist accounts and their balances')
    .option('--search <text>', 'search by artist name')
    .option('--page <n>', '1-based page number')
    .option('--per-page <n>', 'items per page')
    .action(async (opts: { search?: string; page?: string; perPage?: string }, cmd: Command) => {
      const ctx = context(resolved, cmd);
      show(
        ctx,
        await ctx.client.get(artistRoyaltyPaths.accounts(), {
          ...paging(opts),
          filter: { search: opts.search },
        }),
      );
    });

  group
    .command('account <account>')
    .description('Retrieve one artist account by its account_number')
    .action(async (account: string, _opts: unknown, cmd: Command) => {
      requireAccountId(cmd, 'account', account);
      const ctx = context(resolved, cmd);
      show(ctx, await ctx.client.get(artistRoyaltyPaths.account(account)));
    });

  group
    .command('statements')
    .description('List artist accounts that have statements')
    .option('--account <account>', 'an account_number')
    .option('--period <period>', 'YYYY-MM or a quarter such as Q12026')
    .option('--search <text>', 'search by artist name')
    .option('--page <n>', '1-based page number')
    .option('--per-page <n>', 'items per page')
    .action(
      async (
        opts: {
          account?: string;
          period?: string;
          search?: string;
          page?: string;
          perPage?: string;
        },
        cmd: Command,
      ) => {
        if (opts.account !== undefined) requireAccountId(cmd, '--account', opts.account);
        if (opts.period !== undefined) requirePeriod(cmd, '--period', opts.period);
        const ctx = context(resolved, cmd);
        show(
          ctx,
          await ctx.client.get(artistRoyaltyPaths.statements(), {
            ...paging(opts),
            filter: {
              account_id: opts.account,
              type: opts.period === undefined ? undefined : statementPeriodType(opts.period),
              period: opts.period,
              search: opts.search,
            },
          }),
        );
      },
    );

  group
    .command('statement <account>')
    .description("Retrieve one artist account's statement for a period")
    .requiredOption('--period <period>', 'YYYY-MM or a quarter such as Q12026')
    .action(async (account: string, opts: { period: string }, cmd: Command) => {
      requireAccountId(cmd, 'account', account);
      requirePeriod(cmd, '--period', opts.period);
      const ctx = context(resolved, cmd);
      const result = await ctx.client.get(artistRoyaltyPaths.statement(account, opts.period));
      if ('error' in result && result.error.code === 'RESPONSE_TOO_LARGE') {
        fail(ctx, {
          ...result.error,
          message: 'The statement is over the response size limit.',
          suggestion: `Download it as a PDF instead: ${GROUP} download-statement ${account} --period ${opts.period} --out <absolute path>.`,
        });
      }
      show(ctx, result);
    });

  group
    .command('download-statement <account>')
    .description("Download an artist account's statement for a period as a PDF")
    .requiredOption('--period <period>', 'YYYY-MM or a quarter such as Q12026')
    .requiredOption('--out <path>', 'absolute path to write the PDF to')
    .option('--force', 'overwrite an existing file at --out')
    .action(
      async (
        account: string,
        opts: { period: string; out: string; force?: boolean },
        cmd: Command,
      ) => {
        requireAccountId(cmd, 'account', account);
        requirePeriod(cmd, '--period', opts.period);
        const ctx = context(resolved, cmd);
        const validated = validateOutPath(opts.out);
        if ('code' in validated) fail(ctx, validated);
        await saveAuthenticatedDownload(
          ctx,
          artistRoyaltyPaths.statementPdf(account, opts.period),
          validated.canonicalPath,
          opts.force === true,
          {
            mediaType: 'application/pdf',
            signature: PDF_SIGNATURE,
            trailer: PDF_TRAILER,
            fail: (error) => fail(ctx, accessHintError(error)),
          },
        );
      },
    );

  group
    .command('transactions')
    .description("List one artist account's transactions")
    .requiredOption('--account <account>', 'an account_number')
    .option('--start-date <date>', 'from this date (YYYY-MM-DD)')
    .option('--end-date <date>', 'up to this date (YYYY-MM-DD)')
    .option('--page <n>', '1-based page number')
    .option('--per-page <n>', 'items per page')
    .action(
      async (
        opts: {
          account: string;
          startDate?: string;
          endDate?: string;
          page?: string;
          perPage?: string;
        },
        cmd: Command,
      ) => {
        requireAccountId(cmd, '--account', opts.account);
        const ctx = context(resolved, cmd);
        show(
          ctx,
          await ctx.client.get(artistRoyaltyPaths.transactions(opts.account), {
            ...paging(opts),
            filter: { start_date: opts.startDate, end_date: opts.endDate },
          }),
        );
      },
    );

  group
    .command('expenses')
    .description(
      'List artist expenses; --account also lists expenses on releases that artist appears on',
    )
    .option('--account <account>', 'an account_number')
    .option('--search <text>', 'search text')
    .option('--start-date <date>', 'from this date (YYYY-MM-DD)')
    .option('--end-date <date>', 'up to this date (YYYY-MM-DD)')
    .addOption(
      new Option('--status <status>', 'committed or uncommitted').choices([
        'committed',
        'uncommitted',
      ]),
    )
    .option('--page <n>', '1-based page number')
    .option('--per-page <n>', 'items per page')
    .action(
      async (
        opts: {
          account?: string;
          search?: string;
          startDate?: string;
          endDate?: string;
          status?: string;
          page?: string;
          perPage?: string;
        },
        cmd: Command,
      ) => {
        if (opts.account !== undefined) requireAccountId(cmd, '--account', opts.account);
        const ctx = context(resolved, cmd);
        show(
          ctx,
          await ctx.client.get(artistRoyaltyPaths.expenses(), {
            ...paging(opts),
            filter: {
              account_id: opts.account,
              search: opts.search,
              start_date: opts.startDate,
              end_date: opts.endDate,
              committed_status: opts.status,
            },
          }),
        );
      },
    );

  group
    .command('expense <id>')
    .description('Retrieve one artist expense, with the etag that --if-match takes')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const expenseId = requireExpenseId(cmd, 'id', id);
      const ctx = context(resolved, cmd);
      show(ctx, withExpenseEtag(await readArtistExpense(ctx.client, expenseId)));
    });

  group
    .command('create-expense')
    .description(
      'Create an artist expense, not committed. Without --idempotency-key a new key is made and printed before the request',
    )
    .requiredOption('--date <date>', 'YYYY-MM-DD')
    .addOption(categoryOption().makeOptionMandatory())
    .requiredOption(
      '--amount <amount>',
      'not zero, at most 2 decimals; negative only for Adjustment',
    )
    .option('--account <account>', 'the account_number that receives it')
    .option('--release <release>', 'a release id or public id; its artists receive it')
    .option('--split <percent>', 'artist split percentage, 0 to 100')
    .option('--description <text>', 'description')
    .option('--idempotency-key <key>', 'your key, reused only to retry this same create')
    .action(async (opts: ExpenseFlags & { idempotencyKey?: string }, cmd: Command) => {
      const body = expenseBody(cmd, opts);
      if (body.account_id === undefined && body.release_id === undefined) {
        cmd.error('Pass --account or --release.');
      }
      if (opts.idempotencyKey !== undefined) {
        requirePattern(
          cmd,
          '--idempotency-key',
          opts.idempotencyKey,
          IDEMPOTENCY_KEY_PATTERN,
          '8 to 128 letters, digits, _ or -',
        );
      }
      const ctx = context(resolved, cmd);
      const key = opts.idempotencyKey ?? randomUUID();
      // The key printed must be the key sent.
      const keyField = `idempotency key: ${key}. `;
      const keyLine = scrubSecrets(
        `${keyField}If the outcome is unclear, look for the expense with ${READ_BACK.list} first; when it is not listed and the first request made with this key was under 24 hours ago, send the same create again with this --idempotency-key and the same flags and token.\n`,
        ctx.out.secrets,
      );
      if (!keyLine.startsWith(keyField)) {
        fail(ctx, {
          code: 'KEY_NOT_SHOWN',
          message: `The idempotency key overlaps the API token and would be masked in the output, so nothing was sent. Pass a different --idempotency-key; if an earlier request was made with this key, first look for the expense with ${READ_BACK.list}.`,
          status: 0,
        });
      }
      try {
        await writeAndWait(ctx.out.stderr, keyLine);
      } catch {
        fail(ctx, {
          code: 'KEY_NOT_SHOWN',
          message:
            'stderr did not confirm that the idempotency key was written, so nothing was sent.',
          status: 0,
        });
      }
      show(ctx, await createArtistExpense(ctx.client, body, key, READ_BACK));
    });

  group
    .command('update-expense <id>')
    .description('Edit an artist expense that is not committed; only the flags given are sent')
    .option('--date <date>', 'YYYY-MM-DD')
    .addOption(categoryOption())
    .option('--amount <amount>', 'not zero, at most 2 decimals; negative only for Adjustment')
    .option('--account <account>', 'the account_number that receives it')
    .option('--clear-account', 'remove the account')
    .option('--release <release>', 'a release id or public id')
    .option('--clear-release', 'remove the release')
    .option('--split <percent>', 'artist split percentage, 0 to 100')
    .option('--clear-split', 'remove the split percentage')
    .option('--description <text>', 'description')
    .option('--clear-description', 'remove the description')
    .option('--if-match <etag>', IF_MATCH_HELP)
    .action(
      async (
        id: string,
        opts: ExpenseFlags & {
          clearAccount?: boolean;
          clearRelease?: boolean;
          clearSplit?: boolean;
          clearDescription?: boolean;
          ifMatch?: string;
        },
        cmd: Command,
      ) => {
        const expenseId = requireExpenseId(cmd, 'id', id);
        if (opts.account !== undefined && opts.clearAccount === true) {
          cmd.error('Pass --account or --clear-account, not both.');
        }
        if (opts.release !== undefined && opts.clearRelease === true) {
          cmd.error('Pass --release or --clear-release, not both.');
        }
        if (opts.split !== undefined && opts.clearSplit === true) {
          cmd.error('Pass --split or --clear-split, not both.');
        }
        if (opts.description !== undefined && opts.clearDescription === true) {
          cmd.error('Pass --description or --clear-description, not both.');
        }
        const body = expenseBody(cmd, opts);
        if (opts.clearAccount === true) body.account_id = null;
        if (opts.clearRelease === true) body.release_id = null;
        if (opts.clearSplit === true) body.artist_split_percentage = null;
        if (opts.clearDescription === true) body.description = null;
        if (Object.keys(body).length === 0) {
          cmd.error(
            `Pass at least one field to change. To commit an expense, use \`${GROUP} commit-expense\`.`,
          );
        }
        const precondition = ifMatchOption(cmd, opts.ifMatch);
        const ctx = context(resolved, cmd);
        show(ctx, await updateArtistExpense(ctx.client, expenseId, body, READ_BACK, precondition));
      },
    );

  group
    .command('delete-expense <id>')
    .description('Delete an artist expense that is not committed (prompts; --yes skips)')
    .option('--if-match <etag>', IF_MATCH_HELP)
    .action(async (id: string, opts: { ifMatch?: string }, cmd: Command) => {
      const expenseId = requireExpenseId(cmd, 'id', id);
      const precondition = ifMatchOption(cmd, opts.ifMatch);
      const ctx = context(resolved, cmd);
      await confirmOrAbort(ctx.out, `delete artist expense ${expenseId}`, ctx.yes, ctx.readLine);
      show(ctx, await deleteArtistExpense(ctx.client, expenseId, READ_BACK, precondition));
    });

  group
    .command('commit-expense <id>')
    .description(
      "Commit an artist expense as stored: applies it to the artist's balance and cannot be undone. Reads it and prompts first, then commits only if the expense is still the one shown; that check does not cover the artists or royalty splits of its release. --yes sends the commit directly, without the reads or the prompt, and checks nothing unless --if-match is given",
    )
    .option('--if-match <etag>', `with --yes: ${IF_MATCH_HELP}`)
    .action(async (id: string, opts: { ifMatch?: string }, cmd: Command) => {
      const expenseId = requireExpenseId(cmd, 'id', id);
      let precondition = ifMatchOption(cmd, opts.ifMatch);
      const ctx = context(resolved, cmd);
      if (precondition !== undefined && !ctx.yes) {
        cmd.error(
          'Pass --if-match only with --yes. Without --yes the commit is tied to the expense the prompt shows.',
        );
      }
      let preview: Preview | undefined;
      if (!ctx.yes) {
        const first = await readPreview(ctx, expenseId);
        const shownEtag = first.etag;
        if (shownEtag === undefined) {
          fail(ctx, {
            code: 'PREVIEW_INCOMPLETE',
            message: `The API returned no usable ETag with expense ${expenseId}, so the commit could not be tied to the terms shown and nothing was committed.`,
            status: 0,
          });
        }
        preview = first;
        const s = ctx.out.secrets;
        const shown = termsText(expenseId, preview, s);
        const action = commitPrompt(expenseId, preview.recipient, s);
        // The person must see the terms as they are: the text masked with the
        // held tokens has to equal the text masked with none.
        if (
          shown !== termsText(expenseId, preview, []) ||
          scrubSecrets(action, s) !== commitPrompt(expenseId, preview.recipient, [])
        ) {
          fail(ctx, {
            code: 'PREVIEW_INCOMPLETE',
            message: `A term of expense ${expenseId} holds the API token and would be masked in the preview, so nothing was committed. The term is masked in every output while this token is in use.`,
            status: 0,
          });
        }
        try {
          await writeAndWait(ctx.out.stderr, shown);
        } catch {
          fail(ctx, {
            code: 'PREVIEW_INCOMPLETE',
            message: `stderr did not confirm that the terms of expense ${expenseId} were written, so nothing was committed.`,
            status: 0,
          });
        }
        await confirmOrAbort(ctx.out, action, false, ctx.readLine);
        // Read again and compare: a changed term or another ETag stops the
        // commit, and each shown term that changed is named. A read without an
        // ETag stops nothing by itself: the commit then carries the ETag of the
        // first read, the record the person approved, so the API refuses it
        // when the expense changed at any point after that read. The ETag does
        // not cover the artists or royalty splits of the expense's release.
        const current = await readPreview(ctx, expenseId);
        const stale = changedTerms(preview, current.expense, current.recipient);
        noteChanges(ctx, stale, preview.expense, current.expense, 'after the preview');
        if (
          stale.length > 0 ||
          (current.etag !== undefined && !sameEtag(current.etag, shownEtag))
        ) {
          fail(ctx, {
            code: 'PREVIEW_STALE',
            message:
              'The expense changed after the preview, so nothing was committed. Run the command again to see its current terms.',
            status: 0,
          });
        }
        precondition = { ifMatch: shownEtag };
      }
      const result = await commitArtistExpense(ctx.client, expenseId, READ_BACK, precondition);
      // With --yes there is no approved preview to compare with.
      if (preview === undefined || 'error' in result) {
        show(ctx, result);
        return;
      }
      // Compare the committed record as returned, before anything is written.
      const after = record(result.data) ?? {};
      const proved = proveTerms(after);
      const unverified = 'lacks' in proved ? proved.lacks : undefined;
      const changed = changedTerms(
        preview,
        after,
        'lacks' in proved ? undefined : proved.recipient,
      );
      if (changed.length === 0 && unverified === undefined) {
        show(ctx, result);
        return;
      }
      // Outside --json the committed record comes first; with --json the
      // error object below is the one document on stdout and carries it.
      if (!ctx.out.json) show(ctx, result);
      noteChanges(ctx, changed, preview.expense, after, 'between the preview and the commit');
      const readIt = `Read it with ${READ_BACK.one(expenseId)}.`;
      if (changed.length > 0) {
        fail(ctx, {
          code: 'COMMITTED_WITH_CHANGES',
          message: `expense ${expenseId} is committed; its terms differ from the preview.${
            unverified !== undefined
              ? ` Its record also does not show ${unverified}. ${readIt}`
              : ''
          }`,
          status: 0,
          details: {
            committed: true,
            changed,
            ...(unverified !== undefined ? { unverified } : {}),
            expense: result.data,
          },
        });
      }
      fail(ctx, {
        code: 'COMMITTED_UNVERIFIED',
        message: `expense ${expenseId} is committed; its record does not show ${unverified}, so it was not fully checked against the preview. ${readIt}`,
        status: 0,
        details: { committed: true, unverified, expense: result.data },
      });
    });
}
