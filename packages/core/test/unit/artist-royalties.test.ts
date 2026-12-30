import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { type ApiResult, type Exchange, LabelGridClient } from '../../src/api/http.js';
import {
  ARTIST_EXPENSE_CATEGORIES,
  ARTIST_EXPENSE_FIELDS,
  ARTIST_ROYALTIES_ACCESS_HINT,
  type ExchangeClient,
  type ExpenseReadBack,
  RELEASE_REF_PATTERN,
  STATEMENT_PERIOD_PATTERN,
  artistRoyaltyPaths,
  commitArtistExpense,
  createArtistExpense,
  deleteArtistExpense,
  hasAtMostTwoDecimals,
  isArtistAccountId,
  isExpenseId,
  readArtistExpense,
  statementPeriodType,
  updateArtistExpense,
  withAccessHint,
  withExpenseEtag,
} from '../../src/artist-royalties.js';
import * as entry from '../../src/index.js';

const BASE = 'https://api.example.test/api/public';
const ACCOUNT = '3f2c8a1e-5b7d-4c9a-8e21-0a6b4d9f7c13';
const EXPENSE_ID = 41;
const KEY = 'expense-key-0001';
const READ_BACK: ExpenseReadBack = {
  one: (id) => `read expense ${id}`,
  list: 'list the uncommitted expenses',
};

type Call = { url: string; init: RequestInit };

/** A response whose body is exactly the text given, so numbers are never rebuilt from a double. */
function raw(status: number, text: string | null, headers: Record<string, string> = {}): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function clientWith(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return answer(call);
  });
  const client = new LabelGridClient({
    baseUrl: BASE,
    token: 'tok-abc',
    fetchFn: fetchFn as unknown as typeof fetch,
    version: '1.0.0',
  });
  return { client, calls };
}

function rejecting(err: unknown) {
  return clientWith(() => {
    throw err;
  });
}

const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');

function errorOf(result: ApiResult<unknown>) {
  if (!('error' in result)) throw new Error(`expected an error, got ${JSON.stringify(result)}`);
  return result.error;
}

function dataOf(result: ApiResult<unknown>) {
  if (!('data' in result)) throw new Error(`expected data, got ${JSON.stringify(result)}`);
  return result.data as Record<string, unknown>;
}

function headerOf(call: Call, name: string): string | undefined {
  return (call.init.headers as Record<string, string>)[name];
}

const expenseText = (fields: string) =>
  `{"id":${EXPENSE_ID},"expense_number":"E0041","date":"2026-01-02 00:00:00","category":"Expense","amount":100,"artist_split_percentage":null,"description":"Mixing","committed":false,"account_id":"${ACCOUNT}","release_id":null,"account":{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}},"release":null${fields}}`;

const REL = 'a8Xk29QpLm';

/** An uncommitted expense on release `REL` with no account, then each replacement in `over`. */
function onRelease(over: Record<string, string>): string {
  let text = expenseText('')
    .replace(`"account_id":"${ACCOUNT}"`, '"account_id":null')
    .replace(
      `"account":{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}}`,
      '"account":null',
    )
    .replace('"release_id":null', `"release_id":"${REL}"`)
    .replace('"release":null', `"release":{"id":42,"public_id":"${REL}","title":"Tide"}`);
  for (const [from, to] of Object.entries(over)) {
    if (!text.includes(from)) throw new Error(`onRelease: ${from} is not in the record`);
    text = text.replace(from, to);
  }
  return text;
}

const relBody = { date: '2026-01-02', category: 'Expense', amount: 100, release_id: REL };

/** The resend advice for a lost create: the list read first, the same-key resend second. */
const LOST_TEXT = `so the expense may have been created. Look for it first with ${READ_BACK.list}, among committed and uncommitted expenses. When it is not listed and the first request made with this idempotency key was under 24 hours ago, send the same create again with the same idempotency key, fields and token: the API then returns the expense that request created, when it recorded one. Otherwise create it again only once it is not listed.`;

/** The advice while the first request with the key is still running. */
const PROCESSING_TEXT = `A request with this idempotency key is still running. Wait, then look for the expense with ${READ_BACK.list}, among committed and uncommitted expenses. When it is not listed and the first request made with this key was under 24 hours ago, retry with the same idempotency key, fields and token; otherwise wait and look again before creating it again.`;

/** A client whose one exchange returns exactly what is given. */
function stubClient(answer: Exchange<unknown>): ExchangeClient {
  return { exchange: async <T>() => answer as Exchange<T> };
}

/** A create that may not be sent again: UNKNOWN_OUTCOME at the status given, pointing at the list. */
function expectNoResend(result: ApiResult<unknown>, status: number) {
  const error = errorOf(result);
  expect(error.code).toBe('UNKNOWN_OUTCOME');
  expect(error.status).toBe(status);
  expect(error.message).toContain(READ_BACK.list);
  expect(error.message).toContain('do not send the create again');
  expect(error.message).not.toContain('send the same create');
  expect(error.details).toBeUndefined();
  return error;
}

const REPLAYED = { 'Idempotency-Replayed': 'true' };

describe('artist royalties checks', () => {
  it('isArtistAccountId accepts a UUID in either case', () => {
    expect(isArtistAccountId(ACCOUNT)).toBe(true);
    expect(isArtistAccountId(ACCOUNT.toUpperCase())).toBe(true);
    for (const bad of ['42', '', '..', 42, undefined, `${ACCOUNT} `]) {
      expect(isArtistAccountId(bad)).toBe(false);
    }
  });

  it('statementPeriodType reads a month and a quarter', () => {
    expect(statementPeriodType('2026-01')).toBe('month');
    expect(statementPeriodType('2026-12')).toBe('month');
    expect(statementPeriodType('Q12026')).toBe('quarter');
    expect(statementPeriodType('Q42025')).toBe('quarter');
    const bad = ['2026-13', '2026-1', 'Q52026', 'q12026', '2026-Q1', '', '2026-01-01'];
    for (const value of bad) {
      expect(statementPeriodType(value)).toBeUndefined();
      expect(STATEMENT_PERIOD_PATTERN.test(value)).toBe(false);
    }
    for (const value of ['2026-01', 'Q12026'])
      expect(STATEMENT_PERIOD_PATTERN.test(value)).toBe(true);
  });

  it('isExpenseId accepts a positive safe integer only', () => {
    expect(isExpenseId(1)).toBe(true);
    expect(isExpenseId(Number.MAX_SAFE_INTEGER)).toBe(true);
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, '7', Number.NaN, undefined]) {
      expect(isExpenseId(bad)).toBe(false);
    }
  });

  it('RELEASE_REF_PATTERN accepts ids and public ids', () => {
    for (const ok of ['42', 'R1', 'a8Xk29QpLm']) expect(RELEASE_REF_PATTERN.test(ok)).toBe(true);
    for (const bad of ['', ' ', 'a b', 'a-b', 'x'.repeat(65)]) {
      expect(RELEASE_REF_PATTERN.test(bad)).toBe(false);
    }
  });

  it('ARTIST_EXPENSE_CATEGORIES lists the six categories', () => {
    expect([...ARTIST_EXPENSE_CATEGORIES]).toEqual([
      'Royalty Payment',
      'Expense',
      'Adjustment',
      'Advance',
      'Mastering',
      'Marketing',
    ]);
  });

  it('ARTIST_EXPENSE_FIELDS lists the seven editable fields and not commit', () => {
    expect([...ARTIST_EXPENSE_FIELDS]).toEqual([
      'date',
      'category',
      'amount',
      'account_id',
      'release_id',
      'artist_split_percentage',
      'description',
    ]);
    expect(ARTIST_EXPENSE_FIELDS as readonly string[]).not.toContain('commit');
  });

  it('artistRoyaltyPaths builds every path', () => {
    expect(artistRoyaltyPaths.accounts()).toBe('/artist-royalties/accounts');
    expect(artistRoyaltyPaths.account(ACCOUNT)).toBe(`/artist-royalties/accounts/${ACCOUNT}`);
    expect(artistRoyaltyPaths.statements()).toBe('/artist-royalties/statements');
    expect(artistRoyaltyPaths.statement(ACCOUNT, 'Q12026')).toBe(
      `/artist-royalties/accounts/${ACCOUNT}/statements/Q12026`,
    );
    expect(artistRoyaltyPaths.statementPdf(ACCOUNT, '2026-01')).toBe(
      `/artist-royalties/accounts/${ACCOUNT}/statements/2026-01/pdf`,
    );
    expect(artistRoyaltyPaths.transactions(ACCOUNT)).toBe(
      `/artist-royalties/accounts/${ACCOUNT}/transactions`,
    );
    expect(artistRoyaltyPaths.expenses()).toBe('/artist-royalties/expenses');
    expect(artistRoyaltyPaths.expense(EXPENSE_ID)).toBe(`/artist-royalties/expenses/${EXPENSE_ID}`);
  });

  it('percent-encodes each segment', () => {
    expect(artistRoyaltyPaths.account('../x')).toBe('/artist-royalties/accounts/..%2Fx');
    expect(artistRoyaltyPaths.statement('a/b', 'c?d')).toBe(
      '/artist-royalties/accounts/a%2Fb/statements/c%3Fd',
    );
    expect(artistRoyaltyPaths.expense('7/commit')).toBe('/artist-royalties/expenses/7%2Fcommit');
  });

  it('the module is exported from the package entry', () => {
    expect(entry.createArtistExpense).toBe(createArtistExpense);
    expect(entry.artistRoyaltyPaths).toBe(artistRoyaltyPaths);
    expect(entry.withAccessHint).toBe(withAccessHint);
  });
});

describe('createArtistExpense', () => {
  const body = { date: '2026-01-02', category: 'Expense', amount: 100, account_id: ACCOUNT };

  it('sends the body and the key, and returns the record', async () => {
    const { client, calls } = clientWith(() => raw(201, expenseText('')));
    const result = await createArtistExpense(client, body, KEY, READ_BACK);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('POST');
    expect(new URL(calls[0].url).pathname).toBe('/api/public/artist-royalties/expenses');
    expect(JSON.parse(String(calls[0].init.body))).toEqual(body);
    expect(headerOf(calls[0], 'Idempotency-Key')).toBe(KEY);
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });

  it('returns a receipt for a marked replay', async () => {
    const { client } = clientWith(() =>
      raw(201, null, { 'Idempotency-Response-Unavailable': 'true' }),
    );
    const data = dataOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(data.created).toBe(true);
    expect(data.record_unavailable).toBe(true);
    expect(String(data.note)).toContain(READ_BACK.list);
  });

  it('marks an ordinary replay', async () => {
    const { client } = clientWith(() =>
      raw(201, expenseText(''), { 'Idempotency-Replayed': 'true' }),
    );
    const data = dataOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(data.replayed).toBe(true);
    expect((data.expense as Record<string, unknown>).id).toBe(EXPENSE_ID);
    expect(String(data.note)).toContain(READ_BACK.one(EXPENSE_ID));
    expect(String(data.note)).toContain('before acting on it');
  });

  it('a replay is checked like a first response', async () => {
    const accountShown = `"account":{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}}`;
    const replayed = { 'Idempotency-Replayed': 'true' };
    const withAccount = clientWith(() =>
      raw(201, onRelease({ '"account":null': accountShown }), replayed),
    );
    const error = errorOf(await createArtistExpense(withAccount.client, relBody, KEY, READ_BACK));
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('an account that was not sent');
    expect(error.details).toEqual({ expense_id: EXPENSE_ID });

    const otherAmount = clientWith(() =>
      raw(201, expenseText('').replace('"amount":100', '"amount":500'), replayed),
    );
    const changed = errorOf(await createArtistExpense(otherAmount.client, body, KEY, READ_BACK));
    expect(changed.code).toBe('UNKNOWN_OUTCOME');
    expect(changed.message).toContain('amount');
  });

  it('a create that sent no release is not done on a record that shows one', async () => {
    const withRelease = expenseText('')
      .replace('"release_id":null', `"release_id":"${REL}"`)
      .replace('"release":null', `"release":{"id":42,"public_id":"${REL}","title":"Tide"}`);
    for (const headers of [{}, REPLAYED]) {
      const { client } = clientWith(() => raw(201, withRelease, headers));
      const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.status).toBe(201);
      expect(error.message).toContain('a release that was not sent');
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
      expect(error.message).toContain('do not send the create again');
      expect(error.details).toEqual({ expense_id: EXPENSE_ID });
    }

    const { client } = clientWith(() =>
      raw(201, expenseText('').replace('"release_id":null,', '')),
    );
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('does not show that it has no release');
  });

  it.each([
    {
      name: 'shows a release beside a null release_id',
      response: expenseText('').replace(
        '"release":null',
        `"release":{"id":42,"public_id":"${REL}","title":"Tide"}`,
      ),
      says: 'a release that was not sent',
    },
    {
      name: 'has a null release_id and no release key',
      response: expenseText('').replace(',"release":null', ''),
      says: 'does not show that it has no release',
    },
    {
      name: 'shows a release_id beside a null release',
      response: expenseText('').replace('"release_id":null', `"release_id":"${REL}"`),
      says: 'a release that was not sent',
    },
  ])(
    'a create that sent no release is not done on a record that $name',
    async ({ response, says }) => {
      const { client } = clientWith(() => raw(201, response));
      const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.status).toBe(201);
      expect(error.message).toContain(says);
      expect(error.details).toEqual({ expense_id: EXPENSE_ID });
    },
  );

  it('a create answered other than 201 is UNKNOWN_OUTCOME that says to look for it first, then send it again with the same key', async () => {
    const { client } = clientWith(() => raw(202, '{"id":7,"queued":true}'));
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('202');
    expect(error.message).toContain(READ_BACK.list);
  });

  it('a created record that does not show what was sent is UNKNOWN_OUTCOME naming it', async () => {
    const cases: Array<[string, string]> = [
      [expenseText('').replace('"amount":100', '"amount":500'), 'amount'],
      [expenseText('').replace('"committed":false', '"committed":true'), 'committed'],
    ];
    for (const [response, named] of cases) {
      const { client } = clientWith(() => raw(201, response));
      const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(named);
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
      expect(error.message).toContain('do not send the create again');
      expect(error.details).toEqual({ expense_id: EXPENSE_ID });
    }
  });

  it('sends only the expense fields', async () => {
    const { client, calls } = clientWith(() => raw(201, expenseText('')));
    await createArtistExpense(client, { ...body, commit: true } as typeof body, KEY, READ_BACK);
    expect(JSON.parse(String(calls[0].init.body))).toStrictEqual(body);
  });

  it("a create is not done when the record's release id is not a string", async () => {
    const created = [
      onRelease({ '"release_id":"a8Xk29QpLm"': '"release_id":["a8Xk29QpLm"]' }),
      onRelease({ '"public_id":"a8Xk29QpLm"': '"public_id":["a8Xk29QpLm"]' }),
    ];
    for (const response of created) {
      const { client } = clientWith(() => raw(201, response));
      const error = errorOf(await createArtistExpense(client, relBody, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain('release_id');
    }
    const edited = onRelease({
      '"id":42': '"id":[42]',
      '"release_id":"a8Xk29QpLm"': '"release_id":"zzz"',
      '"public_id":"a8Xk29QpLm"': '"public_id":"zzz"',
    });
    const { client } = clientWith(() => raw(200, edited));
    const error = errorOf(
      await updateArtistExpense(client, EXPENSE_ID, { release_id: '42' }, READ_BACK),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('release_id');

    const nestedNotNumeric = clientWith(() =>
      raw(
        201,
        onRelease({
          '"release_id":"a8Xk29QpLm"': '"release_id":"zzz"',
          '"public_id":"a8Xk29QpLm"': '"public_id":"zzz"',
          '"id":42': '"id":"a8Xk29QpLm"',
        }),
      ),
    );
    const byNested = errorOf(
      await createArtistExpense(nestedNotNumeric.client, relBody, KEY, READ_BACK),
    );
    expect(byNested.code).toBe('UNKNOWN_OUTCOME');
    expect(byNested.message).toContain('release_id');

    const listSent = clientWith(() => raw(201, onRelease({})));
    const byList = errorOf(
      await createArtistExpense(
        listSent.client,
        { ...relBody, release_id: [REL] } as unknown as typeof relBody,
        KEY,
        READ_BACK,
      ),
    );
    expect(byList.code).toBe('UNKNOWN_OUTCOME');
    expect(byList.message).toContain('release_id');

    const good = clientWith(() => raw(201, onRelease({})));
    expect(dataOf(await createArtistExpense(good.client, relBody, KEY, READ_BACK)).id).toBe(
      EXPENSE_ID,
    );
  });

  it('a create that sent no account is not done when the record shows one', async () => {
    const accountShown = `"account":{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}}`;
    const cases = [
      onRelease({
        '"account_id":null': `"account_id":"${ACCOUNT}"`,
        '"account":null': accountShown,
      }),
      onRelease({ '"account":null': accountShown }),
    ];
    for (const response of cases) {
      const { client } = clientWith(() => raw(201, response));
      const error = errorOf(await createArtistExpense(client, relBody, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain('an account that was not sent');
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
      expect(error.message).toContain('do not send the create again');
      expect(error.details).toEqual({ expense_id: EXPENSE_ID });
    }
    const { client } = clientWith(() => raw(201, onRelease({})));
    expect(dataOf(await createArtistExpense(client, relBody, KEY, READ_BACK)).id).toBe(EXPENSE_ID);
  });

  const bothOmitted = onRelease({ '"account_id":null,': '', '"account":null,': '' });
  it.each([
    { name: 'both account fields omitted', response: bothOmitted, headers: {} },
    {
      name: 'account_id omitted',
      response: onRelease({ '"account_id":null,': '' }),
      headers: {},
    },
    { name: 'account omitted', response: onRelease({ '"account":null,': '' }), headers: {} },
    {
      name: 'both account fields omitted, on a 201 replay',
      response: bothOmitted,
      headers: REPLAYED,
    },
  ])(
    'a create that sent no account is not done when its record does not show none: $name',
    async ({ response, headers }) => {
      expect(bothOmitted).not.toContain('"account');
      const { client } = clientWith(() => raw(201, response, headers));
      const error = errorOf(await createArtistExpense(client, relBody, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.status).toBe(201);
      expect(error.message).toBe(
        `The create returned expense ${EXPENSE_ID}, but its record does not show that it has no account. Read it with ${READ_BACK.one(EXPENSE_ID)} before acting on it; do not send the create again.`,
      );
      expect(error.details).toEqual({ expense_id: EXPENSE_ID });
    },
  );

  it('a 2xx without an expense id is UNKNOWN_OUTCOME', async () => {
    for (const response of [
      () => raw(201, null),
      () =>
        new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ]) {
      const { client } = clientWith(response);
      const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(READ_BACK.list);
    }
  });

  it('a lost response is UNKNOWN_OUTCOME that says to look for it first, then send it again with the same key', async () => {
    const cases = [
      rejecting(new TypeError('socket hang up')),
      rejecting(timeout()),
      clientWith(() => raw(500, '{"message":"Server Error"}')),
      clientWith(() => raw(503, '{"message":"Unavailable"}')),
    ];
    for (const { client } of cases) {
      const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain('may have been created');
      expect(error.message).toContain(READ_BACK.list);
      expect(error.message).toContain('among committed and uncommitted expenses');
      expect(error.message).toContain(LOST_TEXT);
      expect(error.message.indexOf(READ_BACK.list)).toBeLessThan(
        error.message.indexOf('same idempotency key'),
      );
      expect(error.message).toContain('same idempotency key, fields and token');
      expect(error.message).not.toContain('creates it once');
      expect(error.message.toLowerCase()).not.toContain('try again');
    }
  });

  it('a 409 idempotency_key_processing says to wait and look for it first, then retry with the same key', async () => {
    const { client } = clientWith(() =>
      raw(409, '{"message":"Still running.","error_code":"idempotency_key_processing"}'),
    );
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('idempotency_key_processing');
    expect(error.suggestion).toBe(PROCESSING_TEXT);
    const suggestion = String(error.suggestion);
    expect(suggestion.indexOf(READ_BACK.list)).toBeLessThan(
      suggestion.indexOf('same idempotency key,'),
    );
    expect(suggestion).not.toContain('creates it once');

    const other = clientWith(() =>
      raw(409, '{"message":"Conflict.","error_code":"other_conflict"}'),
    );
    const unknown = errorOf(await createArtistExpense(other.client, body, KEY, READ_BACK));
    expect(unknown.code).toBe('UNKNOWN_OUTCOME');
    expect(unknown.message).toContain(READ_BACK.list);
  });

  it('a 422 and a 400 pass through unchanged', async () => {
    const invalid = clientWith(() =>
      raw(
        422,
        '{"message":"The amount may not be zero.","errors":{"amount":["The amount may not be zero."]}}',
      ),
    );
    const e422 = errorOf(await createArtistExpense(invalid.client, body, KEY, READ_BACK));
    expect(e422.code).toBe('VALIDATION_FAILED');
    expect(e422.message).toBe('The amount may not be zero.');

    const badKey = clientWith(() =>
      raw(400, '{"message":"Bad key.","error_code":"invalid_idempotency_key"}'),
    );
    const e400 = errorOf(await createArtistExpense(badKey.client, body, KEY, READ_BACK));
    expect(e400.code).toBe('invalid_idempotency_key');
    expect(e400.status).toBe(400);
  });
});

describe('updateArtistExpense', () => {
  it('proves the edit', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ amount: 500 }, expenseText('').replace('"amount":100', '"amount":500')],
      [{ date: '2026-01-02' }, expenseText('')],
      [
        { account_id: null, release_id: '42' },
        expenseText('')
          .replace(`"account_id":"${ACCOUNT}"`, '"account_id":null')
          .replace(
            `"account":{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}}`,
            '"account":null',
          )
          .replace('"release_id":null', '"release_id":"a8Xk29QpLm"')
          .replace('"release":null', '"release":{"id":42,"public_id":"a8Xk29QpLm","title":"Tide"}'),
      ],
      [
        { release_id: 'a8Xk29QpLm' },
        expenseText('')
          .replace('"release_id":null', '"release_id":"a8Xk29QpLm"')
          .replace('"release":null', '"release":{"id":42,"public_id":"a8Xk29QpLm","title":"Tide"}'),
      ],
      [{ account_id: ACCOUNT.toUpperCase() }, expenseText('')],
      [
        { description: '' },
        expenseText('').replace('"description":"Mixing"', '"description":null'),
      ],
      [
        { description: 'Studio time\n' },
        expenseText('').replace('"description":"Mixing"', '"description":"Studio time"'),
      ],
      [
        { description: null },
        expenseText('').replace('"description":"Mixing"', '"description":""'),
      ],
      [{ category: 'Marketing' }, expenseText('').replace('"Expense"', '"Marketing"')],
      [
        { artist_split_percentage: 50 },
        expenseText('').replace('"artist_split_percentage":null', '"artist_split_percentage":50'),
      ],
      [{ artist_split_percentage: null }, expenseText('')],
    ];
    for (const [body, response] of cases) {
      const { client, calls } = clientWith(() => raw(200, response));
      const result = await updateArtistExpense(client, EXPENSE_ID, body, READ_BACK);
      expect(dataOf(result).id).toBe(EXPENSE_ID);
      expect(calls[0].init.method).toBe('PATCH');
      expect(JSON.parse(String(calls[0].init.body))).toEqual(body);
      expect(headerOf(calls[0], 'Idempotency-Key')).toBeUndefined();
    }
  });

  it('a same-id response that does not show the change is UNKNOWN_OUTCOME naming the field', async () => {
    const cases: Array<[Record<string, unknown>, string | null, string]> = [
      [{ amount: 500 }, expenseText(''), 'amount'],
      [{ account_id: null }, expenseText(''), 'account_id'],
      [{ account_id: null }, `{"id":${EXPENSE_ID}}`, 'account_id'],
      [
        { account_id: null },
        expenseText('').replace(`"account_id":"${ACCOUNT}"`, '"account_id":null'),
        'account_id',
      ],
      [
        { account_id: ACCOUNT },
        expenseText('').replace(
          `"account_number":"${ACCOUNT}"`,
          '"account_number":"9d1e7b3a-2c4f-4a8e-b6d0-5f3a1c9e8b72"',
        ),
        'account_id',
      ],
      [{ release_id: null }, `{"id":${EXPENSE_ID}}`, 'release_id'],
      [
        { release_id: 'a8Xk29QpLm' },
        expenseText('')
          .replace('"release_id":null', '"release_id":"a8Xk29QpLm"')
          .replace('"release":null', '"release":{"id":42,"public_id":"Zq7Wm3Rt5Y","title":"Tide"}'),
        'release_id',
      ],
      [{ description: null }, `{"id":${EXPENSE_ID}}`, 'description'],
      [{ description: 'Studio' }, expenseText(''), 'description'],
      [{ category: 'Marketing' }, expenseText(''), 'category'],
      [
        { artist_split_percentage: 50 },
        expenseText('').replace('"artist_split_percentage":null', '"artist_split_percentage":40'),
        'artist_split_percentage',
      ],
      [
        { amount: 100 },
        expenseText('').replace(`"id":${EXPENSE_ID}`, '"id":99'),
        `expense ${EXPENSE_ID}`,
      ],
      [{ amount: 100 }, null, `expense ${EXPENSE_ID}`],
    ];
    for (const [body, response, named] of cases) {
      const { client } = clientWith(() => raw(200, response));
      const error = errorOf(await updateArtistExpense(client, EXPENSE_ID, body, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(named);
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
    }
  });

  it('a lost response is UNKNOWN_OUTCOME that says to read the expense', async () => {
    for (const { client } of [rejecting(new TypeError('reset')), rejecting(timeout())]) {
      const error = errorOf(
        await updateArtistExpense(client, EXPENSE_ID, { amount: 5 }, READ_BACK),
      );
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain('may have been applied');
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
    }
  });
});

describe('a replayed create is done only as a 201 expense record', () => {
  const body = { date: '2026-01-02', category: 'Expense', amount: 100, account_id: ACCOUNT };

  it.each([
    {
      name: 'a replayed 200 with a matching record',
      status: 200,
      says: `expense ${EXPENSE_ID}`,
      client: () => clientWith(() => raw(200, expenseText(''), REPLAYED)).client,
    },
    {
      name: 'a replayed 202 with a matching record',
      status: 202,
      says: `expense ${EXPENSE_ID}`,
      client: () => clientWith(() => raw(202, expenseText(''), REPLAYED)).client,
    },
    {
      name: 'a replayed 202 with a queued id',
      status: 202,
      says: 'expense 7',
      client: () => clientWith(() => raw(202, '{"id":7,"queued":true}', REPLAYED)).client,
    },
    {
      name: 'a replayed 201 with no id',
      status: 201,
      says: 'no expense record',
      client: () => clientWith(() => raw(201, null, REPLAYED)).client,
    },
    {
      name: 'a replayed 201 whose body is over the size ceiling',
      status: 201,
      says: 'no readable record',
      client: () =>
        clientWith(() => raw(201, expenseText(''), { ...REPLAYED, 'Content-Length': '20000000' }))
          .client,
    },
    {
      name: 'a replayed 201 the client could not read',
      status: 201,
      says: 'no readable record',
      client: () =>
        stubClient({
          result: { error: { code: 'RESPONSE_TOO_LARGE', message: 'Too large.', status: 201 } },
          status: 201,
          replayed: true,
        }),
    },
  ])(
    '$name is UNKNOWN_OUTCOME that says not to send it again',
    async ({ status, says, client }) => {
      const error = expectNoResend(
        await createArtistExpense(client(), body, KEY, READ_BACK),
        status,
      );
      expect(error.message).toContain(
        `answered again with ${status} and ${says}, not a 201 expense record`,
      );
    },
  );

  it.each([
    { name: 'a replayed 500', status: 500, text: '{"message":"Server Error"}' },
    {
      name: 'a replayed 422',
      status: 422,
      text: '{"message":"The amount may not be zero.","errors":{"amount":["The amount may not be zero."]}}',
    },
  ])('$name is UNKNOWN_OUTCOME that says not to send it again', async ({ status, text }) => {
    const { client } = clientWith(() => raw(status, text, REPLAYED));
    const error = expectNoResend(await createArtistExpense(client, body, KEY, READ_BACK), status);
    expect(error.message).toContain(
      `answered again with ${status} and no readable record, not a 201 expense record`,
    );
    expect(error.message).not.toContain(LOST_TEXT);
  });

  it('a replayed 401 still gets the access hint', async () => {
    const { client } = clientWith(() => raw(401, '{"message":"Unauthenticated."}', REPLAYED));
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.status).toBe(401);
    expect(error.suggestion).toBe(ARTIST_ROYALTIES_ACCESS_HINT);
  });

  it('a 500 that is not a replay still says to look for it first, then send it again', async () => {
    const { client } = clientWith(() => raw(500, '{"message":"Server Error"}'));
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(500);
    expect(error.message).toContain(LOST_TEXT);
  });

  it.each([
    { name: 'a receipt at 202, replayed', replayed: true },
    { name: 'a receipt at 202, not replayed', replayed: false },
  ])('$name is UNKNOWN_OUTCOME with no readable record', async ({ replayed }) => {
    const client = stubClient({
      result: { data: null, replayUnavailable: true },
      status: 202,
      replayed,
    });
    const error = expectNoResend(await createArtistExpense(client, body, KEY, READ_BACK), 202);
    expect(error.message).toContain('no readable record');
  });

  it.each([
    {
      name: 'a client receipt at 201',
      client: () =>
        stubClient({
          result: { data: null, replayUnavailable: true },
          status: 201,
          replayed: false,
        }),
    },
    {
      name: 'the API replay of a stored answer with no body',
      client: () =>
        clientWith(() =>
          raw(201, null, { 'Idempotency-Response-Unavailable': 'true', ...REPLAYED }),
        ).client,
    },
  ])('$name is the record-unavailable receipt', async ({ client }) => {
    const data = dataOf(await createArtistExpense(client(), body, KEY, READ_BACK));
    expect(data.created).toBe(true);
    expect(data.record_unavailable).toBe(true);
    expect(String(data.note)).toContain(READ_BACK.list);
  });
});

describe('a release selector matches by the kind of id it is', () => {
  const numericPublicId = onRelease({
    '"release_id":"a8Xk29QpLm"': '"release_id":"42"',
    '"id":42': '"id":99',
    '"public_id":"a8Xk29QpLm"': '"public_id":"42"',
  });

  it.each([
    { name: 'the number 42', sent: 42 },
    { name: 'the string "42"', sent: '42' },
  ])(
    '$name is an internal id, so a record whose public id is "42" does not show it',
    async ({ sent }) => {
      const { client } = clientWith(() => raw(201, numericPublicId));
      const error = errorOf(
        await createArtistExpense(
          client,
          { ...relBody, release_id: sent } as typeof relBody,
          KEY,
          READ_BACK,
        ),
      );
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.status).toBe(201);
      expect(error.message).toContain('release_id');
    },
  );

  it.each([
    { name: 'the string "042"', sent: '042' },
    { name: 'the number 42', sent: 42 },
    { name: 'the string "42"', sent: '42' },
    { name: 'the public id', sent: REL },
  ])('$name matches the record of release 42', async ({ sent }) => {
    const { client } = clientWith(() => raw(201, onRelease({})));
    const result = await createArtistExpense(
      client,
      { ...relBody, release_id: sent } as typeof relBody,
      KEY,
      READ_BACK,
    );
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });

  it.each([
    {
      name: 'the string "1e5" against a record whose public id is "1e5"',
      sent: '1e5',
      response: onRelease({
        '"release_id":"a8Xk29QpLm"': '"release_id":"1e5"',
        '"id":42': '"id":99',
        '"public_id":"a8Xk29QpLm"': '"public_id":"1e5"',
      }),
    },
    {
      name: 'the string "1e30", not a safe integer, against release 1e30',
      sent: '1e30',
      response: onRelease({ '"id":42': '"id":1e30' }),
    },
  ])('$name does not show it', async ({ sent, response }) => {
    expect(RELEASE_REF_PATTERN.test(sent)).toBe(true);
    const { client } = clientWith(() => raw(201, response));
    const error = errorOf(
      await createArtistExpense(client, { ...relBody, release_id: sent }, KEY, READ_BACK),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(201);
    expect(error.message).toContain('release_id');
  });

  it('the string "1e5" is an internal id, so it matches the record of release 100000', async () => {
    expect(RELEASE_REF_PATTERN.test('1e5')).toBe(true);
    const { client } = clientWith(() => raw(201, onRelease({ '"id":42': '"id":100000' })));
    const result = await createArtistExpense(
      client,
      { ...relBody, release_id: '1e5' },
      KEY,
      READ_BACK,
    );
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });
});

describe('an edit proves each number it sent', () => {
  const withField = (field: string, value: string) =>
    field === 'amount'
      ? expenseText('').replace('"amount":100', `"amount":${value}`)
      : expenseText('').replace('"artist_split_percentage":null', `"${field}":${value}`);

  it.each([
    { name: 'split 0 against " "', field: 'artist_split_percentage', sent: 0, got: '" "' },
    { name: 'amount 0 against " "', field: 'amount', sent: 0, got: '" "' },
    { name: 'amount 100 against "1e2"', field: 'amount', sent: 100, got: '"1e2"' },
    {
      name: 'amount 100 against "100.000000000000001"',
      field: 'amount',
      sent: 100,
      got: '"100.000000000000001"',
    },
    { name: "amount '' against 0", field: 'amount', sent: '', got: '0' },
    { name: 'amount true against 1', field: 'amount', sent: true, got: '1' },
    { name: 'amount null against null', field: 'amount', sent: null, got: 'null' },
    { name: "amount '0x64' against 100", field: 'amount', sent: '0x64', got: '100' },
    { name: 'amount 100 against "+100"', field: 'amount', sent: 100, got: '"+100"' },
    { name: 'amount 100 against " 100"', field: 'amount', sent: 100, got: '" 100"' },
    { name: 'amount 0.5 against ".5"', field: 'amount', sent: 0.5, got: '".5"' },
    { name: 'amount 5 against "5."', field: 'amount', sent: 5, got: '"5."' },
    { name: "amount ' ' against 0", field: 'amount', sent: ' ', got: '0' },
  ])('$name does not show the sent value', async ({ field, sent, got }) => {
    const { client } = clientWith(() => raw(200, withField(field, got)));
    const error = errorOf(
      await updateArtistExpense(client, EXPENSE_ID, { [field]: sent } as never, READ_BACK),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(200);
    expect(error.message).toContain(`the new ${field}`);
    expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
  });

  it.each([
    { name: 'amount 100.5 against "100.50"', field: 'amount', sent: 100.5, got: '"100.50"' },
    { name: 'amount -5 against "-5.00"', field: 'amount', sent: -5, got: '"-5.00"' },
    { name: 'amount 100 against "100"', field: 'amount', sent: 100, got: '"100"' },
    { name: 'amount 0 against "0.00"', field: 'amount', sent: 0, got: '"0.00"' },
    { name: 'amount 0.5 against "0.50"', field: 'amount', sent: 0.5, got: '"0.50"' },
    { name: 'amount 100.5 against "0100.50"', field: 'amount', sent: 100.5, got: '"0100.50"' },
    { name: 'amount 0 against "-0.00"', field: 'amount', sent: 0, got: '"-0.00"' },
    { name: 'amount -5 against -5', field: 'amount', sent: -5, got: '-5' },
    { name: 'split "1e2" against 100', field: 'artist_split_percentage', sent: '1e2', got: '100' },
    { name: 'split null against null', field: 'artist_split_percentage', sent: null, got: 'null' },
  ])('$name shows the sent value', async ({ field, sent, got }) => {
    const { client } = clientWith(() => raw(200, withField(field, got)));
    const result = await updateArtistExpense(
      client,
      EXPENSE_ID,
      { [field]: sent } as never,
      READ_BACK,
    );
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });
});

describe('a sent date is shown only by that day', () => {
  const dated = (got: string) =>
    expenseText('').replace('"date":"2026-01-02 00:00:00"', `"date":"${got}"`);

  it.each([
    { got: '2026-01-020' },
    { got: '2026-01-021 00:00:00' },
    { got: '2026-01-02x' },
    { got: '2026-01-02 ' },
    { got: '2026-01-02 garbage' },
    { got: '2026-01-02 24:00:00' },
    { got: '2026-01-02 00:60:00' },
    { got: '2026-01-02 00:00:00x' },
  ])('an edit that sent 2026-01-02 is not shown by "$got"', async ({ got }) => {
    const { client } = clientWith(() => raw(200, dated(got)));
    const error = errorOf(
      await updateArtistExpense(client, EXPENSE_ID, { date: '2026-01-02' }, READ_BACK),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(200);
    expect(error.message).toContain('the new date');
    expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
  });

  it('a create that sent 2026-01-02 is not done on a record dated 2026-01-020', async () => {
    const { client } = clientWith(() => raw(201, dated('2026-01-020')));
    const error = errorOf(
      await createArtistExpense(
        client,
        { date: '2026-01-02', category: 'Expense', amount: 100, account_id: ACCOUNT },
        KEY,
        READ_BACK,
      ),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(201);
    expect(error.message).toContain('the date sent');
    expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
    expect(error.message).toContain('do not send the create again');
    expect(error.details).toEqual({ expense_id: EXPENSE_ID });
  });

  it.each([
    { got: '2026-01-02' },
    { got: '2026-01-02 00:00:00' },
    { got: '2026-01-02 13:45:10' },
    { got: '2026-01-02 23:59:59' },
  ])('an edit that sent 2026-01-02 is shown by "$got"', async ({ got }) => {
    const { client } = clientWith(() => raw(200, dated(got)));
    const result = await updateArtistExpense(client, EXPENSE_ID, { date: '2026-01-02' }, READ_BACK);
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });

  it.each([{ got: '2026-01-03 00:00:00' }, { got: '2026-01-01 23:59:59' }])(
    'an edit that sent 2026-01-02 is not shown by another day, "$got"',
    async ({ got }) => {
      const { client } = clientWith(() => raw(200, dated(got)));
      const error = errorOf(
        await updateArtistExpense(client, EXPENSE_ID, { date: '2026-01-02' }, READ_BACK),
      );
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.status).toBe(200);
    },
  );
});

describe('an edit is done only as a 200 uncommitted record', () => {
  it.each([
    {
      name: 'an edit answered 202',
      status: 202,
      response: expenseText(''),
      says: 'The edit answered 202, not 200, so its outcome is unknown.',
    },
    {
      name: 'an edit whose record is committed',
      status: 200,
      response: expenseText('').replace('"committed":false', '"committed":true'),
      says: "The edit's response does not show the expense uncommitted, so its outcome is unknown.",
    },
  ])('$name is UNKNOWN_OUTCOME', async ({ status, response, says }) => {
    const { client } = clientWith(() => raw(status, response));
    const error = errorOf(
      await updateArtistExpense(client, EXPENSE_ID, { amount: 100 }, READ_BACK),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(status);
    expect(error.message).toBe(
      `${says} Read it with ${READ_BACK.one(EXPENSE_ID)} before editing it again.`,
    );
  });

  it('an edit answered 200 with the record uncommitted is done', async () => {
    const { client } = clientWith(() => raw(200, expenseText('')));
    const result = await updateArtistExpense(client, EXPENSE_ID, { amount: 100 }, READ_BACK);
    expect(dataOf(result).id).toBe(EXPENSE_ID);
  });
});

describe('the writes check their input', () => {
  it('an edit sends only the expense fields', async () => {
    const { client, calls } = clientWith(() =>
      raw(200, expenseText('').replace('"amount":100', '"amount":5')),
    );
    await updateArtistExpense(client, EXPENSE_ID, { amount: 5, commit: true } as never, READ_BACK);
    expect(String(calls[0].init.body)).toBe('{"amount":5}');
  });

  it('an empty edit and a bad expense id are refused without a request', async () => {
    const attempts = [
      (c: LabelGridClient) =>
        updateArtistExpense(c, EXPENSE_ID, { commit: true } as never, READ_BACK),
      (c: LabelGridClient) => updateArtistExpense(c, 0, { amount: 5 }, READ_BACK),
      (c: LabelGridClient) => commitArtistExpense(c, 1.5, READ_BACK),
      (c: LabelGridClient) => deleteArtistExpense(c, -1, READ_BACK),
    ];
    for (const attempt of attempts) {
      const { client, calls } = clientWith(() => raw(200, expenseText('')));
      const error = errorOf(await attempt(client));
      expect(error.code).toBe('INVALID_SELECTOR');
      expect(error.status).toBe(0);
      expect(calls).toHaveLength(0);
    }
  });

  it('a create without a valid idempotency key is refused without a request', async () => {
    for (const key of [undefined, null, '', 'short', 'has space 1']) {
      const { client, calls } = clientWith(() => raw(201, expenseText('')));
      const error = errorOf(
        await createArtistExpense(client, { amount: 1 }, key as unknown as string, READ_BACK),
      );
      expect(error.code).toBe('INVALID_SELECTOR');
      expect(error.status).toBe(0);
      expect(calls).toHaveLength(0);
    }
  });

  it('a date that is not YYYY-MM-DD is refused without a request', async () => {
    for (const date of [
      '2026-09-25T11:37:41.593067+00:00',
      '2026-01-02 00:00:00',
      20260102,
      null,
    ]) {
      const attempts = [
        {
          status: 201,
          send: (c: LabelGridClient) =>
            createArtistExpense(
              c,
              { date, category: 'Expense', amount: 100, account_id: ACCOUNT },
              KEY,
              READ_BACK,
            ),
        },
        {
          status: 200,
          send: (c: LabelGridClient) => updateArtistExpense(c, EXPENSE_ID, { date }, READ_BACK),
        },
      ];
      for (const { status, send } of attempts) {
        const { client, calls } = clientWith(() => raw(status, expenseText('')));
        const error = errorOf(await send(client));
        expect(error.code).toBe('INVALID_SELECTOR');
        expect(error.status).toBe(0);
        expect(error.message).toContain('YYYY-MM-DD');
        expect(calls).toHaveLength(0);
      }
    }
  });

  it('a rejected exchange is UNKNOWN_OUTCOME with the read-back text', async () => {
    const client = {
      exchange: async () => {
        throw new Error('stream destroyed');
      },
    };
    const results: Array<[ApiResult<unknown>, string]> = [
      [await createArtistExpense(client, { amount: 1 }, KEY, READ_BACK), READ_BACK.list],
      [
        await updateArtistExpense(client, EXPENSE_ID, { amount: 1 }, READ_BACK),
        READ_BACK.one(EXPENSE_ID),
      ],
      [await commitArtistExpense(client, EXPENSE_ID, READ_BACK), READ_BACK.one(EXPENSE_ID)],
      [await deleteArtistExpense(client, EXPENSE_ID, READ_BACK), READ_BACK.one(EXPENSE_ID)],
    ];
    for (const [result, text] of results) {
      const error = errorOf(result);
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(text);
    }
  });

  it('hasAtMostTwoDecimals accepts up to two decimals only', () => {
    for (const ok of [0, 50, 33.33, 12.5, 100]) expect(hasAtMostTwoDecimals(ok)).toBe(true);
    for (const bad of [33.333, 0.001, 12.345]) expect(hasAtMostTwoDecimals(bad)).toBe(false);
  });
});

describe('commitArtistExpense', () => {
  it('sends exactly {"commit":true} and needs the same id and committed true', async () => {
    const committed = expenseText('').replace('"committed":false', '"committed":true');
    const ok = clientWith(() => raw(200, committed));
    const result = await commitArtistExpense(ok.client, EXPENSE_ID, READ_BACK);
    expect(dataOf(result).committed).toBe(true);
    expect(ok.calls[0].init.method).toBe('PATCH');
    expect(String(ok.calls[0].init.body)).toBe('{"commit":true}');

    for (const response of [
      expenseText(''),
      expenseText('').replace('"committed":false,', ''),
      committed.replace(`"id":${EXPENSE_ID}`, '"id":99'),
      null,
    ]) {
      const { client } = clientWith(() => raw(200, response));
      const error = errorOf(await commitArtistExpense(client, EXPENSE_ID, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
    }
  });

  it('a commit whose response is lost says to read the expense, and the read shows it is done', async () => {
    const failures: Array<() => Response> = [
      () => {
        throw new TypeError('socket hang up');
      },
      () => {
        throw timeout();
      },
      () => raw(502, '{"message":"Bad gateway"}'),
    ];
    for (const fail of failures) {
      let committed = false;
      const { client } = clientWith(({ init }) => {
        if (init.method === 'PATCH') {
          committed = true;
          return fail();
        }
        return raw(200, expenseText('').replace('"committed":false', `"committed":${committed}`));
      });
      const error = errorOf(await commitArtistExpense(client, EXPENSE_ID, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message.toLowerCase()).not.toContain('try again');
      expect(error.message).toContain('committed true means it is committed');
      const read = await client.get(artistRoyaltyPaths.expense(EXPENSE_ID));
      expect(dataOf(read).committed).toBe(true);
    }
  });

  it('a 422 passes through', async () => {
    const { client } = clientWith(() =>
      raw(422, '{"message":"This expense is already committed."}'),
    );
    const error = errorOf(await commitArtistExpense(client, EXPENSE_ID, READ_BACK));
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.message).toBe('This expense is already committed.');
  });
});

describe('deleteArtistExpense', () => {
  it('succeeds on 204 only', async () => {
    const ok = clientWith(() => new Response(null, { status: 204 }));
    expect(dataOf(await deleteArtistExpense(ok.client, EXPENSE_ID, READ_BACK))).toEqual({
      deleted: true,
      expense_id: EXPENSE_ID,
    });
    expect(ok.calls[0].init.method).toBe('DELETE');

    const doubtful: Array<() => Response> = [
      () =>
        new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      () => raw(200, '{"deleted":true}'),
      () => raw(202, null),
      () => {
        throw new TypeError('reset');
      },
    ];
    for (const answer of doubtful) {
      const { client } = clientWith(answer);
      const error = errorOf(await deleteArtistExpense(client, EXPENSE_ID, READ_BACK));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
      expect(error.message).toContain('NOT_FOUND means it is no longer there');
    }

    const refused = clientWith(() =>
      raw(422, '{"message":"Committed expenses cannot be deleted."}'),
    );
    expect(errorOf(await deleteArtistExpense(refused.client, EXPENSE_ID, READ_BACK)).code).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('conditional expense writes', () => {
  const TAG = `"${'0a'.repeat(32)}"`;
  type Send = (
    c: LabelGridClient,
    precondition?: { ifMatch: string | undefined },
  ) => Promise<ApiResult<unknown>>;
  const writes: Array<[string, Send, () => Response]> = [
    [
      'edit',
      (c, p) => updateArtistExpense(c, EXPENSE_ID, { amount: 250.5 }, READ_BACK, p),
      () => raw(200, expenseText('').replace(/"amount":[^,]+/, '"amount":250.5')),
    ],
    [
      'commit',
      (c, p) => commitArtistExpense(c, EXPENSE_ID, READ_BACK, p),
      () => raw(200, expenseText('').replace('"committed":false', '"committed":true')),
    ],
    [
      'delete',
      (c, p) => deleteArtistExpense(c, EXPENSE_ID, READ_BACK, p),
      () => new Response(null, { status: 204 }),
    ],
  ];

  it('the tag of a read, strong or weak, goes back byte for byte as If-Match', async () => {
    for (const tag of [TAG, `W/${TAG}`]) {
      for (const [verb, send, done] of writes) {
        const { client, calls } = clientWith(({ init }) =>
          init.method === 'GET' ? raw(200, expenseText(''), { ETag: tag }) : done(),
        );
        const read = await readArtistExpense(client, EXPENSE_ID);
        expect(read.etag).toBe(tag);
        dataOf(await send(client, { ifMatch: read.etag }));
        expect(calls, verb).toHaveLength(2);
        expect(new Headers(calls[1].init.headers).get('If-Match'), verb).toBe(tag);
      }
    }
  });

  it('a write without a precondition sends no If-Match', async () => {
    for (const [verb, send, done] of writes) {
      const { client, calls } = clientWith(done);
      dataOf(await send(client));
      expect(new Headers(calls[0].init.headers).has('If-Match'), verb).toBe(false);
    }
  });

  it('a read gives a tag only with the record asked for and one well-formed tag', async () => {
    const text = expenseText('');
    const answers = [
      raw(200, text),
      raw(200, text, { ETag: 'abc' }),
      raw(200, text, { ETag: `${TAG}, ${TAG}` }),
      raw(202, text, { ETag: TAG }),
      raw(200, text.replace(`"id":${EXPENSE_ID}`, '"id":99'), { ETag: TAG }),
    ];
    for (const answer of answers) {
      const { client } = clientWith(() => answer);
      const read = await readArtistExpense(client, EXPENSE_ID);
      expect(read.etag).toBeUndefined();
      expect(dataOf(withExpenseEtag(read)).etag).toBeNull();
    }
  });

  it('a precondition that is not one expense tag is refused, never dropped', async () => {
    const bad = [
      undefined,
      '',
      '*',
      '"*"',
      TAG.slice(1, -1),
      `${TAG}, *`,
      `${TAG}\n`,
      `"${'\u2192'.repeat(64)}"`,
    ];
    for (const [verb, send, done] of writes) {
      const { client, calls } = clientWith(done);
      const error = errorOf(await send(client, null as never));
      expect(error.code, `${verb} null`).toBe('INVALID_SELECTOR');
      expect(calls).toHaveLength(0);
    }
    for (const ifMatch of bad) {
      for (const [verb, send, done] of writes) {
        const { client, calls } = clientWith(done);
        const error = errorOf(await send(client, { ifMatch }));
        expect(error.code, `${verb} ${ifMatch}`).toBe('INVALID_SELECTOR');
        expect(calls).toHaveLength(0);
      }
    }
  });

  it('a 412 says nothing was written and to read and decide again, after one request', async () => {
    const message = 'It changed. Re-fetch it and retry with the current ETag.';
    const bodies = [
      JSON.stringify({ message, error_code: 'PRECONDITION_FAILED' }),
      JSON.stringify({ message }),
      `<html><body>${message}</body></html>`,
    ];
    const answers = [
      ...bodies.map((body) => () => raw(412, body)),
      () =>
        new Response(new ReadableStream({ start: (c) => c.error(new Error('reset')) }), {
          status: 412,
        }),
    ];
    for (const [i, answer] of answers.entries()) {
      const tag = i === 0 ? `W/${TAG}` : TAG;
      for (const [verb, send] of writes) {
        const { client, calls } = clientWith(answer);
        const error = errorOf(await send(client, { ifMatch: tag }));
        expect(error.code).toBe('PRECONDITION_FAILED');
        expect(error.status).toBe(412);
        expect(error.message).toContain('this request wrote nothing');
        expect(error.message).toContain(READ_BACK.one(EXPENSE_ID));
        expect(error.message).toContain(`decide again whether to ${verb} it`);
        expect(error.message.includes('An approval of the earlier terms')).toBe(verb === 'commit');
        expect(error.message).toContain('that try may be the change');
        expect(error.message).toContain(
          `returns the ETag that was sent, ${tag} (ignore a leading W/), stop: the refusal has another cause`,
        );
        expect(error.message).not.toContain('retry with the current ETag');
        expect(calls, verb).toHaveLength(1);
      }
    }
  });

  it('the tag that was checked is the one sent and named, whatever happens to the object', async () => {
    for (const [verb, send] of writes) {
      let reads = 0;
      const once = {
        get ifMatch() {
          reads += 1;
          return reads === 1 ? TAG : undefined;
        },
      };
      const first = clientWith(() => raw(412, null));
      await send(first.client, once);
      expect(new Headers(first.calls[0].init.headers).get('If-Match'), verb).toBe(TAG);

      const changed = { ifMatch: TAG };
      const second = clientWith(() => {
        changed.ifMatch = `"${'0b'.repeat(32)}"`;
        return raw(412, null);
      });
      const error = errorOf(await send(second.client, changed));
      expect(error.message, verb).toContain(`the ETag that was sent, ${TAG} `);
    }
  });

  it('a redirect is not followed: one request, and an unknown outcome', async () => {
    const seen: string[] = [];
    let status = 0;
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      // The request a followed redirect would send is refused with a 412.
      const first = seen.length === 1;
      res.writeHead(first ? status : 412, first ? { Location: '/elsewhere' } : {});
      req.resume().on('end', () => res.end());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new LabelGridClient({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: 'tok-abc',
        version: '1.0.0',
      });
      for (status of [303, 307]) {
        for (const [verb, send] of writes) {
          seen.length = 0;
          const error = errorOf(await send(client, { ifMatch: TAG }));
          expect(error.code, `${verb} ${status}`).toBe('UNKNOWN_OUTCOME');
          expect(error.status).toBe(status);
          expect(error.message).toContain(`a redirect (HTTP ${status})`);
          expect(error.message).toContain('check the API URL');
          expect(seen).toHaveLength(1);
        }
        seen.length = 0;
        const create = errorOf(await createArtistExpense(client, { amount: 1 }, KEY, READ_BACK));
        expect(create.code).toBe('UNKNOWN_OUTCOME');
        expect(create.message).toContain(`a redirect (HTTP ${status})`);
        expect(seen).toHaveLength(1);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a commit answered with another 2xx is not done', async () => {
    const committed = expenseText('').replace('"committed":false', '"committed":true');
    const { client } = clientWith(() => raw(202, committed));
    const error = errorOf(
      await commitArtistExpense(client, EXPENSE_ID, READ_BACK, { ifMatch: TAG }),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.status).toBe(202);
  });

  it('a precondition does not weaken the proof of a write', async () => {
    const doubtful = [
      () => raw(500, '{"message":"Server Error"}'),
      () => raw(200, expenseText('').replace(`"id":${EXPENSE_ID}`, '"id":99')),
    ];
    for (const answer of doubtful) {
      for (const [verb, send] of writes) {
        const { client, calls } = clientWith(answer);
        const error = errorOf(await send(client, { ifMatch: TAG }));
        expect(error.code, verb).toBe('UNKNOWN_OUTCOME');
        expect(error.message.includes('An approval of the earlier terms')).toBe(verb === 'commit');
        expect(calls).toHaveLength(1);
      }
    }
  });
});

describe('access hint', () => {
  it('every function turns a 401 into UNAUTHORIZED with the server message and neutral advice', async () => {
    const bodies = ['{"message":"Please upgrade your plan to access this feature."}', null];
    for (const text of bodies) {
      const calls = [
        (c: LabelGridClient) => createArtistExpense(c, { amount: 1 }, KEY, READ_BACK),
        (c: LabelGridClient) => updateArtistExpense(c, EXPENSE_ID, { amount: 1 }, READ_BACK),
        (c: LabelGridClient) => commitArtistExpense(c, EXPENSE_ID, READ_BACK),
        (c: LabelGridClient) => deleteArtistExpense(c, EXPENSE_ID, READ_BACK),
        (c: LabelGridClient) => c.get(artistRoyaltyPaths.accounts()).then(withAccessHint),
        (c: LabelGridClient) => readArtistExpense(c, EXPENSE_ID).then(withExpenseEtag),
      ];
      for (const call of calls) {
        const { client } = clientWith(() => raw(401, text));
        const error = errorOf(await call(client));
        expect(error.code).toBe('UNAUTHORIZED');
        expect(error.status).toBe(401);
        expect(error.suggestion).toBe(ARTIST_ROYALTIES_ACCESS_HINT);
        if (text !== null) {
          expect(error.message).toBe('Please upgrade your plan to access this feature.');
        }
      }
    }
    expect(ARTIST_ROYALTIES_ACCESS_HINT).toContain('plan');
    expect(ARTIST_ROYALTIES_ACCESS_HINT).toContain('token');
  });

  it('withAccessHint leaves a 404 alone', () => {
    const notFound: ApiResult<unknown> = {
      error: { code: 'NOT_FOUND', message: 'No such account.', status: 404 },
    };
    expect(withAccessHint(notFound)).toBe(notFound);
  });
});
