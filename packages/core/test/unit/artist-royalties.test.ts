import { describe, expect, it, vi } from 'vitest';
import { type ApiResult, LabelGridClient } from '../../src/api/http.js';
import {
  ARTIST_EXPENSE_CATEGORIES,
  ARTIST_EXPENSE_FIELDS,
  ARTIST_ROYALTIES_ACCESS_HINT,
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
  statementPeriodType,
  updateArtistExpense,
  withAccessHint,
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

  it('a create answered other than 201 is UNKNOWN_OUTCOME that says to send it again with the same key', async () => {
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
    const omitted = onRelease({ '"account_id":null,': '', '"account":null,': '' });
    expect(omitted).not.toContain('"account');
    for (const response of [onRelease({}), omitted]) {
      const { client } = clientWith(() => raw(201, response));
      expect(dataOf(await createArtistExpense(client, relBody, KEY, READ_BACK)).id).toBe(
        EXPENSE_ID,
      );
    }
  });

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

  it('a lost response is UNKNOWN_OUTCOME that says to send it again with the same key', async () => {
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
      expect(error.message).toContain('Within 24 hours');
      expect(error.message).toContain(
        'Within 24 hours of the first request made with this idempotency key',
      );
      expect(error.message).toContain('do not know when');
      expect(error.message.indexOf('same idempotency key')).toBeLessThan(
        error.message.indexOf(READ_BACK.list),
      );
      expect(error.message).toContain('same idempotency key, fields and token');
      expect(error.message.toLowerCase()).not.toContain('try again');
    }
  });

  it('a 409 idempotency_key_processing says to wait and retry with the same key', async () => {
    const { client } = clientWith(() =>
      raw(409, '{"message":"Still running.","error_code":"idempotency_key_processing"}'),
    );
    const error = errorOf(await createArtistExpense(client, body, KEY, READ_BACK));
    expect(error.code).toBe('idempotency_key_processing');
    expect(error.suggestion).toContain('Wait');
    expect(error.suggestion).toContain('same idempotency key');
    expect(error.suggestion).toContain('same idempotency key, fields and token');
    expect(error.suggestion).toContain('within 24 hours of the first request made with this key');
    expect(error.suggestion).toContain(READ_BACK.list);
    expect(error.suggestion).toContain('committed and uncommitted');
    expect(error.suggestion).toContain('wait and look again');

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
      expect(error.message).toContain('committed true means the commit is done');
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
      expect(error.message).toContain('NOT_FOUND means it was deleted');
    }

    const refused = clientWith(() =>
      raw(422, '{"message":"Committed expenses cannot be deleted."}'),
    );
    expect(errorOf(await deleteArtistExpense(refused.client, EXPENSE_ID, READ_BACK)).code).toBe(
      'VALIDATION_FAILED',
    );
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
