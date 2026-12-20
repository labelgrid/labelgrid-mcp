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

  it('a lost response is UNKNOWN_OUTCOME that says to look first', async () => {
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
