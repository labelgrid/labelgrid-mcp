/**
 * Artist royalties: the shared checks, lists and path builders for the
 * `/artist-royalties/*` endpoints, and the four expense writes, each proven
 * from its response. The MCP server and the CLI both use these, so the two
 * surfaces check the same inputs and report a write the same way.
 *
 * A write is done only when its response shows it. Anything else is an
 * `UNKNOWN_OUTCOME` that says what to read before acting again: an unanswered
 * write may have been applied.
 *
 * An edit, a commit and a delete can be made conditional on the `ETag` of an
 * earlier read of the expense. The API then refuses the write with a 412, and
 * writes nothing, when the expense no longer matches that tag. The tag covers
 * the expense's own record, not the artists or royalty splits of its release.
 */

import type { ApiError, ApiResult, Exchange } from './api/http.js';

/** The expense categories the API accepts. */
export const ARTIST_EXPENSE_CATEGORIES = [
  'Royalty Payment',
  'Expense',
  'Adjustment',
  'Advance',
  'Mastering',
  'Marketing',
] as const;

export type ArtistExpenseCategory = (typeof ARTIST_EXPENSE_CATEGORIES)[number];

/** The fields a create or an edit sends. Committing is a separate request. */
export const ARTIST_EXPENSE_FIELDS = [
  'date',
  'category',
  'amount',
  'account_id',
  'release_id',
  'artist_split_percentage',
  'description',
] as const;

export type ArtistExpenseField = (typeof ARTIST_EXPENSE_FIELDS)[number];

/** A statement period: a month `YYYY-MM` or a quarter `Q<n><YYYY>`. */
export const STATEMENT_PERIOD_PATTERN = /^(\d{4}-(0[1-9]|1[0-2])|Q[1-4]\d{4})$/;

/** An idempotency key: 8 to 128 letters, digits, `_` or `-`. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** A release reference: its numeric id or its public id. */
export const RELEASE_REF_PATTERN = /^[A-Za-z0-9]{1,64}$/;

/** An expense date: `YYYY-MM-DD`. */
export const EXPENSE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A time of day `HH:MM:SS`, as a returned date may carry after the day and one space. */
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

const BAD_EXPENSE_DATE = 'date must be a day as YYYY-MM-DD.';

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a value is an artist account's `account_number` (a UUID, either case). */
export function isArtistAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value);
}

/** The statement type a period names, or undefined when it is not a period. */
export function statementPeriodType(value: unknown): 'month' | 'quarter' | undefined {
  if (typeof value !== 'string' || !STATEMENT_PERIOD_PATTERN.test(value)) return undefined;
  return value.startsWith('Q') ? 'quarter' : 'month';
}

/** Whether a value is an expense id: a positive safe integer. */
export function isExpenseId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const seg = (value: string | number): string => encodeURIComponent(String(value));

/** The artist royalties endpoint paths, each segment percent-encoded. */
export const artistRoyaltyPaths = {
  accounts: (): string => '/artist-royalties/accounts',
  account: (account: string): string => `/artist-royalties/accounts/${seg(account)}`,
  statements: (): string => '/artist-royalties/statements',
  statement: (account: string, period: string): string =>
    `/artist-royalties/accounts/${seg(account)}/statements/${seg(period)}`,
  statementPdf: (account: string, period: string): string =>
    `/artist-royalties/accounts/${seg(account)}/statements/${seg(period)}/pdf`,
  transactions: (account: string): string =>
    `/artist-royalties/accounts/${seg(account)}/transactions`,
  expenses: (): string => '/artist-royalties/expenses',
  expense: (expense: string | number): string => `/artist-royalties/expenses/${seg(expense)}`,
};

/** The advice on a refused token for these endpoints: either cause can apply. */
export const ARTIST_ROYALTIES_ACCESS_HINT =
  'Artist royalties need a plan that includes Artist Royalties and a valid API token. Check your plan; if it includes them, create a new token in your dashboard under Profile → API Tokens.';

/** A 401 becomes `UNAUTHORIZED` with the server's message and the neutral advice. */
export function accessHintError(error: ApiError): ApiError {
  if (error.status !== 401) return error;
  return { ...error, code: 'UNAUTHORIZED', suggestion: ARTIST_ROYALTIES_ACCESS_HINT };
}

/** {@link accessHintError} applied to a result; anything but a 401 is returned as is. */
export function withAccessHint<T>(result: ApiResult<T>): ApiResult<T> {
  if ('error' in result && result.error.status === 401) {
    return { error: accessHintError(result.error) };
  }
  return result;
}

/** How a surface tells its caller to read an expense back. */
export type ExpenseReadBack = {
  /** How to read one expense, given its id. */
  one: (expenseId: number) => string;
  /** How to list expenses. */
  list: string;
};

/** Whether a number has at most 2 decimals, as the expense split takes. */
export function hasAtMostTwoDecimals(value: number): boolean {
  return Math.round(value * 100) / 100 === value;
}

/** The one client method the single-expense read and the writes use. */
export type ExchangeClient = {
  exchange<T>(method: string, path: string, opts?: ExchangeOpts): Promise<Exchange<T>>;
};

type ExchangeOpts = {
  body?: unknown;
  headers?: Record<string, string>;
  idempotency?: boolean;
  idempotencyKey?: string;
  redirect?: 'manual';
};

/** An expense ETag as the API makes it: a quoted hash of 64 hex digits, with `W/` when an intermediary weakened it. */
export const EXPENSE_ETAG_PATTERN = /^(?:W\/)?"[0-9a-f]{64}"$/;

/** Whether a value is one expense ETag, with its quotes. */
export function isExpenseEtag(value: unknown): value is string {
  return typeof value === 'string' && EXPENSE_ETAG_PATTERN.test(value);
}

/**
 * Makes a write conditional. A write given this object is refused, not sent
 * unconditionally, when `ifMatch` is not an expense ETag, so the `etag` of a
 * read that had none can be passed as it is.
 */
export type ExpensePrecondition = { ifMatch: string | undefined };

type ExpenseBody = Partial<Record<ArtistExpenseField, unknown>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function expenseIdOf(value: unknown): number | undefined {
  const id = record(value)?.id;
  return isExpenseId(id) ? id : undefined;
}

/** True when a response could not show what happened: nothing came back, a 5xx, a 3xx or a 2xx. */
function outcomeUnknown(error: ApiError): boolean {
  return error.status === 0 || error.status >= 500 || (error.status >= 200 && error.status < 400);
}

/** What came back instead of a usable answer. A redirect is not followed, and usually means a wrong API URL. */
function noAnswer(error: ApiError): string {
  return error.status >= 300 && error.status < 400
    ? `a redirect (HTTP ${error.status}) that was not followed; check the API URL. There is no usable answer`
    : `no usable answer (${error.code})`;
}

/** The sent expense fields only, with undefined values left out. */
function pickExpenseFields(body: ExpenseBody): ExpenseBody {
  const picked: ExpenseBody = {};
  for (const field of ARTIST_EXPENSE_FIELDS) {
    if (body[field] !== undefined) picked[field] = body[field];
  }
  return picked;
}

function invalidSelector(message: string): ApiResult<never> {
  return { error: { code: 'INVALID_SELECTOR', message, status: 0 } };
}

/** Whether a body sends no date, or a date that is a day as `YYYY-MM-DD`. */
function dateIsDay(body: ExpenseBody): boolean {
  return (
    body.date === undefined ||
    (typeof body.date === 'string' && EXPENSE_DATE_PATTERN.test(body.date))
  );
}

const BAD_EXPENSE_ID = 'expense_id must be a positive integer.';

/** The exchange, with a rejection turned into an unanswered request. */
async function safeExchange(
  client: ExchangeClient,
  method: string,
  path: string,
  opts?: ExchangeOpts,
): Promise<Exchange<unknown>> {
  // A followed redirect could send a write twice, or answer it with the status
  // of another request, such as a 412 after the write was applied.
  const sent: ExchangeOpts | undefined = method === 'GET' ? opts : { ...opts, redirect: 'manual' };
  try {
    return await client.exchange<unknown>(method, path, sent);
  } catch (err) {
    return {
      result: {
        error: {
          code: 'NETWORK_ERROR',
          message: err instanceof Error ? err.message : 'The request failed.',
          status: 0,
        },
      },
      status: 0,
      replayed: false,
    };
  }
}

/** One expense as read, with the ETag of that same response when it has a usable one. */
export type ArtistExpenseRead = { result: ApiResult<unknown>; etag?: string };

/**
 * Reads one expense. `etag` is set only on a 200 that shows the requested
 * expense and carries one well-formed tag, so the tag always names the record
 * returned with it.
 */
export async function readArtistExpense(
  client: ExchangeClient,
  expenseId: number,
): Promise<ArtistExpenseRead> {
  if (!isExpenseId(expenseId)) return { result: invalidSelector(BAD_EXPENSE_ID) };
  const read = await safeExchange(client, 'GET', artistRoyaltyPaths.expense(expenseId));
  const result = withAccessHint(read.result);
  if (
    'error' in result ||
    read.status !== 200 ||
    expenseIdOf(result.data) !== expenseId ||
    !isExpenseEtag(read.etag)
  ) {
    return { result };
  }
  return { result, etag: read.etag };
}

/** An expense read as a caller sees it: the record with `etag` beside its fields, null when it has none. */
export function withExpenseEtag({ result, etag }: ArtistExpenseRead): ApiResult<unknown> {
  if ('error' in result) return result;
  const expense = record(result.data);
  return expense === undefined ? result : { data: { ...expense, etag: etag ?? null } };
}

/** A copy, so that the tag checked, the tag sent and the tag named in a refusal are one value. */
function holdPrecondition(
  precondition: ExpensePrecondition | undefined,
): ExpensePrecondition | undefined {
  return precondition === undefined ? undefined : { ifMatch: precondition?.ifMatch };
}

/** The refusal of a malformed precondition, or undefined when the write may be sent. */
function badPrecondition(
  precondition: ExpensePrecondition | undefined,
  expenseId: number,
  readBack: ExpenseReadBack,
): ApiResult<never> | undefined {
  if (precondition === undefined || isExpenseEtag(precondition.ifMatch)) return undefined;
  return invalidSelector(
    `The ETag must be the one from ${readBack.one(expenseId)}, unchanged and with its double quotes. Nothing was sent.`,
  );
}

function ifMatchHeader(precondition: ExpensePrecondition | undefined): ExchangeOpts {
  return precondition?.ifMatch === undefined
    ? {}
    : { headers: { 'If-Match': precondition.ifMatch } };
}

/**
 * The API's refusal of a conditional write, in words that do not invite a
 * resend with a fresh ETag: the caller has to look at the record again first.
 */
function staleError(
  status: number,
  precondition: ExpensePrecondition | undefined,
  expenseId: number,
  readBack: ExpenseReadBack,
  verb: 'edit' | 'commit' | 'delete',
): ApiError | undefined {
  // The response's status decides, not the error: a 412 without the API's own
  // code, or whose body could not be read, still refused the write, and its
  // text may invite a resend.
  if (precondition === undefined || status !== 412) return undefined;
  return {
    code: 'PRECONDITION_FAILED',
    message: `The ETag sent was not accepted for the expense as it is now, so this request wrote nothing. Read it with ${readBack.one(expenseId)}, then decide again whether to ${verb} it.${verb === 'commit' ? ' An approval of the earlier terms does not cover changed ones.' : ''} Do not resend this with a new ETag before checking the record. If that read returns the ETag that was sent, ${precondition.ifMatch} (ignore a leading W/), stop: the refusal has another cause. If an earlier try got no clear answer, that try may be the change.`,
    status,
  };
}

function unknownOutcome(message: string, status: number, cause?: string): ApiResult<never> {
  return {
    error: {
      code: 'UNKNOWN_OUTCOME',
      message,
      status,
      ...(cause !== undefined ? { details: { cause } } : {}),
    },
  };
}

/**
 * Creates an expense under the caller's idempotency key. Done only on a 201
 * whose uncommitted record shows every sent field and no account or release
 * that was not sent; a replay of an earlier request is checked the same way and
 * marked as one. A date is sent only as a day, `YYYY-MM-DD`.
 */
export async function createArtistExpense(
  client: ExchangeClient,
  input: ExpenseBody,
  idempotencyKey: string,
  readBack: ExpenseReadBack,
): Promise<ApiResult<unknown>> {
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return invalidSelector('The idempotency key must be 8 to 128 letters, digits, _ or -.');
  }
  const body = pickExpenseFields(input);
  if (!dateIsDay(body)) return invalidSelector(BAD_EXPENSE_DATE);
  const { result, status, replayed } = await safeExchange(
    client,
    'POST',
    artistRoyaltyPaths.expenses(),
    { body, idempotency: true, idempotencyKey },
  );
  const lost = `so the expense may have been created. Look for it first with ${readBack.list}, among committed and uncommitted expenses. When it is not listed and the first request made with this idempotency key was under 24 hours ago, send the same create again with the same idempotency key, fields and token: the API then returns the expense that request created, when it recorded one. Otherwise create it again only once it is not listed.`;
  // A replay answers for an earlier request, and a resend may not be answered
  // by a replay, so a replay that is not a 201 expense record is never resent.
  const replayUnknown = (what: string) =>
    unknownOutcome(
      `The create was answered again with ${status} and ${what}, not a 201 expense record. Look for the expense with ${readBack.list}, among committed and uncommitted expenses, before acting on it; do not send the create again.`,
      status,
    );
  if ('error' in result) {
    const error = result.error;
    if (error.status === 401) return { error: accessHintError(error) };
    if (replayed) return replayUnknown('no readable record');
    if (error.status === 409 && error.code === 'idempotency_key_processing') {
      return {
        error: {
          ...error,
          suggestion: `A request with this idempotency key is still running. Wait, then look for the expense with ${readBack.list}, among committed and uncommitted expenses. When it is not listed and the first request made with this key was under 24 hours ago, retry with the same idempotency key, fields and token; otherwise wait and look again before creating it again.`,
        },
      };
    }
    if (outcomeUnknown(error) || error.status === 409) {
      return unknownOutcome(`The create got ${noAnswer(error)}, ${lost}`, error.status, error.code);
    }
    return result;
  }
  if (result.replayUnavailable === true) {
    // The receipt for a stored record the API can no longer return is a 201.
    if (status !== 201) return replayUnknown('no readable record');
    return {
      data: {
        created: true,
        record_unavailable: true,
        note: `The expense was created by an earlier request with this key; the API did not return its record. Find it with ${readBack.list}.`,
      },
    };
  }
  const id = expenseIdOf(result.data);
  if (replayed && (status !== 201 || id === undefined)) {
    return replayUnknown(id === undefined ? 'no expense record' : `expense ${id}`);
  }
  if (id === undefined) {
    return unknownOutcome(`The create returned no expense record, ${lost}`, status);
  }
  if (status !== 201) {
    return unknownOutcome(`The create answered ${status}, not 201, ${lost}`, status);
  }
  const expense = record(result.data) ?? {};
  const unshown =
    expense.committed !== false
      ? 'committed'
      : ARTIST_EXPENSE_FIELDS.find(
          (field) => body[field] !== undefined && !showsField(field, body[field], expense),
        );
  if (unshown !== undefined) {
    const what = unshown === 'committed' ? 'committed false' : `the ${unshown} sent`;
    return {
      error: {
        code: 'UNKNOWN_OUTCOME',
        message: `The create returned expense ${id}, but its record does not show ${what}. Read it with ${readBack.one(id)} before acting on it; do not send the create again.`,
        status,
        details: { expense_id: id },
      },
    };
  }
  // An expense with an account goes to that account, and one with a release is
  // tied to that release: a create that sent neither is done only when its
  // record shows none of what it did not send.
  const shown = (value: unknown) => value !== undefined && value !== null;
  const unsent = [
    { sent: body.account_id, idKey: 'account_id', key: 'account', a: 'an', what: 'account' },
    { sent: body.release_id, idKey: 'release_id', key: 'release', a: 'a', what: 'release' },
  ] as const;
  for (const { sent, idKey, key, a, what } of unsent) {
    if (sent !== undefined) continue;
    const problem =
      shown(expense[idKey]) || shown(expense[key])
        ? `shows ${a} ${what} that was not sent`
        : expense[idKey] !== null || expense[key] !== null
          ? `does not show that it has no ${what}`
          : undefined;
    if (problem !== undefined) {
      return {
        error: {
          code: 'UNKNOWN_OUTCOME',
          message: `The create returned expense ${id}, but its record ${problem}. Read it with ${readBack.one(id)} before acting on it; do not send the create again.`,
          status,
          details: { expense_id: id },
        },
      };
    }
  }
  if (replayed) {
    return {
      data: {
        replayed: true,
        note: `This is the first response to this idempotency key, returned again; the expense may have changed since. Read it with ${readBack.one(id)} before acting on it.`,
        expense: result.data,
      },
    };
  }
  return result;
}

/** A string the API reads as a number: optional sign, digits with an optional fraction or exponent, surrounding whitespace. */
const NUMERIC_STRING_PATTERN = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

/** A sent number: a finite number, or a string the API reads as a number. */
function sentNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string' && NUMERIC_STRING_PATTERN.test(value)) return Number(value);
  return Number.NaN;
}

/**
 * A returned number: a finite number, or a plain decimal string that is
 * exactly the number it converts to, leading and trailing zeros aside.
 */
function gotNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) return Number.NaN;
  const negative = value.startsWith('-');
  const [whole = '', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const digits = whole.replace(/^0+(?=\d)/, '');
  const decimals = fraction.replace(/0+$/, '');
  const magnitude = decimals === '' ? digits : `${digits}.${decimals}`;
  const normal = negative && magnitude !== '0' ? `-${magnitude}` : magnitude;
  const n = Number(value);
  return normal === String(n) ? n : Number.NaN;
}

function sameNumber(sent: unknown, got: unknown): boolean {
  const a = sentNumber(sent);
  const b = gotNumber(got);
  return Number.isFinite(a) && Number.isFinite(b) && a === b;
}

/** Whether the response shows the value sent for one field. */
function showsField(
  field: ArtistExpenseField,
  sent: unknown,
  expense: Record<string, unknown>,
): boolean {
  const got = expense[field];
  switch (field) {
    case 'date':
      // A day is shown by that day alone or followed by one space and a time of day.
      return (
        typeof sent === 'string' &&
        EXPENSE_DATE_PATTERN.test(sent) &&
        typeof got === 'string' &&
        (got === sent ||
          (got.startsWith(`${sent} `) && TIME_OF_DAY_PATTERN.test(got.slice(sent.length + 1))))
      );
    case 'amount':
      // The API never stores an expense without an amount.
      return sameNumber(sent, got);
    case 'artist_split_percentage':
      // A null split clears it.
      return sent === null ? got === null : sameNumber(sent, got);
    case 'account_id': {
      const account = expense.account;
      if (sent === null) return got === null && (account === null || account === undefined);
      if (typeof sent !== 'string' || typeof got !== 'string') return false;
      if (sent.toLowerCase() !== got.toLowerCase()) return false;
      const shown = record(account);
      return (
        shown === undefined ||
        (typeof shown.account_number === 'string' &&
          shown.account_number.toLowerCase() === sent.toLowerCase())
      );
    }
    case 'release_id': {
      const release = record(expense.release);
      if (sent === null) {
        return got === null && (expense.release === null || expense.release === undefined);
      }
      if (typeof sent !== 'string' && typeof sent !== 'number') return false;
      // The record names its release by public id, a string; a nested public
      // id, when present, is that same string.
      if (typeof got !== 'string') return false;
      const publicId = release?.public_id;
      if (publicId !== undefined && publicId !== null && publicId !== got) return false;
      // The API reads a numeric selector as the internal id and anything else
      // as the public id, so each matches only the id of its own kind.
      const internal =
        (typeof sent === 'number' && Number.isFinite(sent)) ||
        (typeof sent === 'string' && NUMERIC_STRING_PATTERN.test(sent));
      if (!internal) return got === sent;
      const n = Number(sent);
      return Number.isSafeInteger(n) && typeof release?.id === 'number' && release.id === n;
    }
    case 'description':
      if (typeof sent === 'string') {
        const want = sent.trim();
        return want === '' ? got === null || got === '' : got === want;
      }
      return sent === null ? got === null || got === '' : false;
    default:
      return sent === null ? got === null || got === '' : got === sent;
  }
}

/**
 * Edits an uncommitted expense. Done only on a 200 whose record has the same
 * id, shows every sent field with its new value, and is still uncommitted.
 */
export async function updateArtistExpense(
  client: ExchangeClient,
  expenseId: number,
  input: ExpenseBody,
  readBack: ExpenseReadBack,
  precondition?: ExpensePrecondition,
): Promise<ApiResult<unknown>> {
  if (!isExpenseId(expenseId)) return invalidSelector(BAD_EXPENSE_ID);
  const held = holdPrecondition(precondition);
  const refused = badPrecondition(held, expenseId, readBack);
  if (refused !== undefined) return refused;
  const body = pickExpenseFields(input);
  if (Object.keys(body).length === 0) {
    return invalidSelector(
      'An edit needs at least one editable field. Committing is a separate request.',
    );
  }
  if (!dateIsDay(body)) return invalidSelector(BAD_EXPENSE_DATE);
  const { result, status } = await safeExchange(
    client,
    'PATCH',
    artistRoyaltyPaths.expense(expenseId),
    { body, ...ifMatchHeader(held) },
  );
  const readFirst = `Read it with ${readBack.one(expenseId)} before editing it again.`;
  if ('error' in result) {
    const error = result.error;
    if (error.status === 401) return { error: accessHintError(error) };
    const stale = staleError(status, held, expenseId, readBack, 'edit');
    if (stale !== undefined) return { error: stale };
    if (outcomeUnknown(error)) {
      return unknownOutcome(
        `The edit got ${noAnswer(error)}, so it may have been applied. ${readFirst}`,
        error.status,
        error.code,
      );
    }
    return result;
  }
  const expense = record(result.data);
  if (expense === undefined || expenseIdOf(expense) !== expenseId) {
    return unknownOutcome(
      `The edit did not return expense ${expenseId}, so its outcome is unknown. ${readFirst}`,
      status,
    );
  }
  if (status !== 200) {
    return unknownOutcome(
      `The edit answered ${status}, not 200, so its outcome is unknown. ${readFirst}`,
      status,
    );
  }
  for (const field of ARTIST_EXPENSE_FIELDS) {
    if (body[field] === undefined) continue;
    if (!showsField(field, body[field], expense)) {
      return unknownOutcome(
        `The edit's response does not show the new ${field}, so its outcome is unknown. ${readFirst}`,
        status,
      );
    }
  }
  if (expense.committed !== false) {
    return unknownOutcome(
      `The edit's response does not show the expense uncommitted, so its outcome is unknown. ${readFirst}`,
      status,
    );
  }
  return result;
}

/**
 * Commits an expense: sends exactly `{"commit": true}`. Done only on a 200
 * whose record has the same id and `committed: true`.
 */
export async function commitArtistExpense(
  client: ExchangeClient,
  expenseId: number,
  readBack: ExpenseReadBack,
  precondition?: ExpensePrecondition,
): Promise<ApiResult<unknown>> {
  if (!isExpenseId(expenseId)) return invalidSelector(BAD_EXPENSE_ID);
  const held = holdPrecondition(precondition);
  const refused = badPrecondition(held, expenseId, readBack);
  if (refused !== undefined) return refused;
  const { result, status } = await safeExchange(
    client,
    'PATCH',
    artistRoyaltyPaths.expense(expenseId),
    { body: { commit: true }, ...ifMatchHeader(held) },
  );
  const check = `Read it with ${readBack.one(expenseId)}: committed true means it is committed, by this or another request; check its terms. An approval of the earlier terms does not cover changed ones.`;
  if ('error' in result) {
    const error = result.error;
    if (error.status === 401) return { error: accessHintError(error) };
    const stale = staleError(status, held, expenseId, readBack, 'commit');
    if (stale !== undefined) return { error: stale };
    if (outcomeUnknown(error)) {
      return unknownOutcome(
        `The commit got ${noAnswer(error)}, so it may have been applied. ${check}`,
        error.status,
        error.code,
      );
    }
    return result;
  }
  const expense = record(result.data);
  if (expense === undefined || expenseIdOf(expense) !== expenseId || expense.committed !== true) {
    return unknownOutcome(
      `The commit's response does not show expense ${expenseId} committed, so its outcome is unknown. ${check}`,
      status,
    );
  }
  if (status !== 200) {
    return unknownOutcome(
      `The commit answered ${status}, not 200, so its outcome is unknown. ${check}`,
      status,
    );
  }
  return result;
}

/** Deletes an uncommitted expense. Done only on HTTP 204. */
export async function deleteArtistExpense(
  client: ExchangeClient,
  expenseId: number,
  readBack: ExpenseReadBack,
  precondition?: ExpensePrecondition,
): Promise<ApiResult<unknown>> {
  if (!isExpenseId(expenseId)) return invalidSelector(BAD_EXPENSE_ID);
  const held = holdPrecondition(precondition);
  const refused = badPrecondition(held, expenseId, readBack);
  if (refused !== undefined) return refused;
  const { result, status } = await safeExchange(
    client,
    'DELETE',
    artistRoyaltyPaths.expense(expenseId),
    ifMatchHeader(held),
  );
  const check = `Read it with ${readBack.one(expenseId)}: NOT_FOUND means it is no longer there for this token.`;
  if ('error' in result) {
    const error = result.error;
    if (error.status === 401) return { error: accessHintError(error) };
    const stale = staleError(status, held, expenseId, readBack, 'delete');
    if (stale !== undefined) return { error: stale };
    if (outcomeUnknown(error)) {
      return unknownOutcome(
        `The delete got ${noAnswer(error)}, so it may have been applied. ${check}`,
        error.status,
        error.code,
      );
    }
    return result;
  }
  if (status !== 204) {
    return unknownOutcome(
      `The delete answered ${status}, not 204, so its outcome is unknown. ${check}`,
      status,
    );
  }
  return { data: { deleted: true, expense_id: expenseId } };
}
