import { ARTIST_EXPENSE_CATEGORIES, type ApiResult, LabelGridClient } from '@labelgrid/core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { artistRoyaltyTools } from '../../src/tools/artist-royalties.js';
import { type ToolContext, type ToolDef, toToolResult } from '../../src/tools/types.js';

const ACCOUNT = '3f2c8a1e-5b7d-4c9a-8e21-0a6b4d9f7c13';
const MONTH = '2026-01';
const QUARTER = 'Q12026';
const EXPENSE_ID = 41;
const KEY = 'expense-key-0001';
const ETAG = `"${'0a'.repeat(32)}"`;

type Call = { url: URL; init: RequestInit };
type Responder = (call: Call) => Response | Promise<Response>;

/** A response whose body is exactly the text given, so numbers are never rebuilt from a double. */
function raw(status: number, text: string | null, headers: Record<string, string> = {}): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function harness(responder: Responder = () => raw(200, '{"data":[]}')) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const call = { url: new URL(String(url)), init: init ?? {} };
    calls.push(call);
    return responder(call);
  });
  const client = new LabelGridClient({
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
    fetchFn: fetchFn as unknown as typeof fetch,
    version: 't',
  });
  const config: Config = {
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: true,
    toolsets: null,
    downloadDir: '/tmp',
  };
  return { calls, ctx: { client, config } as ToolContext };
}

function tool(name: string): ToolDef {
  const t = artistRoyaltyTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}
const query = tool('query_artist_royalties');
const manage = tool('manage_artist_expense');
const commit = tool('commit_artist_expense');

function parses(t: ToolDef, args: Record<string, unknown>): boolean {
  return z.object(t.inputShape).strict().safeParse(args).success;
}

function errorOf(result: ApiResult<unknown>) {
  if (!('error' in result)) throw new Error(`expected an error, got ${JSON.stringify(result)}`);
  return result.error;
}
function dataOf(result: ApiResult<unknown>) {
  if (!('data' in result)) throw new Error(`expected data, got ${JSON.stringify(result.error)}`);
  return result.data as Record<string, unknown>;
}

async function refused(t: ToolDef, args: Record<string, unknown>, named?: string) {
  const { calls, ctx } = harness();
  const error = errorOf(await t.handler(args, ctx));
  expect(error.code).toBe('INVALID_SELECTOR');
  if (named !== undefined) expect(error.message).toContain(named);
  expect(calls).toHaveLength(0);
  return error;
}

const expenseText = (over: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    id: String(EXPENSE_ID),
    expense_number: '"E0041"',
    date: '"2026-01-02 00:00:00"',
    category: '"Expense"',
    amount: '100',
    ledger_amount: '100',
    artist_split_percentage: 'null',
    description: '"Mixing"',
    committed: 'false',
    committed_at: 'null',
    account_id: `"${ACCOUNT}"`,
    release_id: 'null',
    account: `{"account_number":"${ACCOUNT}","artist":{"id":5,"name":"Ada"}}`,
    release: 'null',
    ...over,
  };
  return `{${Object.entries(fields)
    .map(([k, v]) => `"${k}":${v}`)
    .join(',')}}`;
};

describe('artist royalties tool shape', () => {
  it('exports the three artist royalty tools in the finance toolset', () => {
    expect(artistRoyaltyTools.map((t) => t.name)).toEqual([
      'query_artist_royalties',
      'manage_artist_expense',
      'commit_artist_expense',
    ]);
    expect(artistRoyaltyTools.map((t) => t.toolset)).toEqual(['finance', 'finance', 'finance']);
    expect(artistRoyaltyTools.map((t) => t.gate)).toEqual(['read', 'safe_write', 'expense_commit']);
    expect(query.annotations).toEqual({ readOnlyHint: true });
    expect(manage.annotations).toEqual({ destructiveHint: true });
    expect(commit.annotations).toEqual({ destructiveHint: true });
    for (const t of artistRoyaltyTools) expect(t.strictInput).toBe(true);
    expect(query.logArgs).toBeUndefined();
    expect(manage.logArgs?.({ action: 'create', amount: 5, description: 'x' })).toEqual({
      action: 'create',
    });
    expect(commit.logArgs?.({ expense_id: 7 })).toEqual({ expense_id: 7 });
  });
});

describe('query_artist_royalties', () => {
  it('rejects an unknown view, a numeric account_id and a malformed period via zod', () => {
    expect(parses(query, { view: 'accounts' })).toBe(true);
    expect(parses(query, { view: 'ledger' })).toBe(false);
    expect(parses(query, { view: 'account', account_id: '42' })).toBe(false);
    expect(parses(query, { view: 'statement', account_id: ACCOUNT, period: '2026-13' })).toBe(
      false,
    );
    expect(parses(query, { view: 'accounts', per_page: 0 })).toBe(false);
    expect(parses(query, { view: 'accounts', per_page: 1001 })).toBe(false);
    expect(parses(query, { view: 'accounts', per_page: 1000 })).toBe(true);
    expect(parses(query, { view: 'expenses', committed_status: 'open' })).toBe(false);
    const issue = z.object(query.inputShape).safeParse({ view: 'account', account_id: '42' });
    expect(issue.success).toBe(false);
    expect(JSON.stringify(issue.error?.issues)).toContain('account_number');
  });

  it('view accounts sends search and paging', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'accounts', search: 'Ada', page: 2, per_page: 10 }, ctx);
    expect(calls[0].url.pathname).toBe('/api/public/artist-royalties/accounts');
    expect(calls[0].url.searchParams.get('filter[search]')).toBe('Ada');
    expect(calls[0].url.searchParams.get('page')).toBe('2');
    expect(calls[0].url.searchParams.get('per_page')).toBe('10');
  });

  it('view account reads one account by path', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'account', account_id: ACCOUNT }, ctx);
    expect(calls[0].url.pathname).toBe(`/api/public/artist-royalties/accounts/${ACCOUNT}`);
    expect(calls[0].url.search).toBe('');
  });

  it('view statements derives filter[type] from a month period', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'statements', account_id: ACCOUNT, period: MONTH }, ctx);
    expect(calls[0].url.pathname).toBe('/api/public/artist-royalties/statements');
    expect(calls[0].url.searchParams.get('filter[type]')).toBe('month');
    expect(calls[0].url.searchParams.get('filter[period]')).toBe(MONTH);
    expect(calls[0].url.searchParams.get('filter[account_id]')).toBe(ACCOUNT);
  });

  it('view statements derives filter[type] from a quarter period', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'statements', period: QUARTER }, ctx);
    expect(calls[0].url.searchParams.get('filter[type]')).toBe('quarter');
    expect(calls[0].url.searchParams.get('filter[period]')).toBe(QUARTER);
  });

  it('view statements without a period sends neither filter[type] nor filter[period]', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'statements', search: 'Ada' }, ctx);
    expect(calls[0].url.searchParams.has('filter[type]')).toBe(false);
    expect(calls[0].url.searchParams.has('filter[period]')).toBe(false);
    expect(calls[0].url.searchParams.get('filter[search]')).toBe('Ada');
  });

  it('view statement reads a month and a quarter by path', async () => {
    for (const period of [MONTH, QUARTER]) {
      const { calls, ctx } = harness();
      await query.handler({ view: 'statement', account_id: ACCOUNT, period }, ctx);
      expect(calls[0].url.pathname).toBe(
        `/api/public/artist-royalties/accounts/${ACCOUNT}/statements/${period}`,
      );
    }
  });

  it('view transactions reads the account route with a date range', async () => {
    const { calls, ctx } = harness();
    await query.handler(
      {
        view: 'transactions',
        account_id: ACCOUNT,
        start_date: '2026-01-01',
        end_date: '2026-03-31',
        page: 1,
        per_page: 50,
      },
      ctx,
    );
    expect(calls[0].url.pathname).toBe(
      `/api/public/artist-royalties/accounts/${ACCOUNT}/transactions`,
    );
    expect(calls[0].url.searchParams.get('filter[start_date]')).toBe('2026-01-01');
    expect(calls[0].url.searchParams.get('filter[end_date]')).toBe('2026-03-31');
    expect(calls[0].url.searchParams.has('account_id')).toBe(false);
  });

  it('view expenses sends every filter', async () => {
    const { calls, ctx } = harness();
    await query.handler(
      {
        view: 'expenses',
        account_id: ACCOUNT,
        search: 'Mix',
        start_date: '2026-01-01',
        end_date: '2026-02-01',
        committed_status: 'uncommitted',
        page: 3,
        per_page: 25,
      },
      ctx,
    );
    const params = calls[0].url.searchParams;
    expect(calls[0].url.pathname).toBe('/api/public/artist-royalties/expenses');
    expect(params.get('filter[account_id]')).toBe(ACCOUNT);
    expect(params.get('filter[search]')).toBe('Mix');
    expect(params.get('filter[start_date]')).toBe('2026-01-01');
    expect(params.get('filter[end_date]')).toBe('2026-02-01');
    expect(params.get('filter[committed_status]')).toBe('uncommitted');
    expect(params.get('page')).toBe('3');
    expect(params.get('per_page')).toBe('25');
  });

  it('view expense reads one expense by path', async () => {
    const { calls, ctx } = harness();
    await query.handler({ view: 'expense', expense_id: EXPENSE_ID }, ctx);
    expect(calls[0].url.pathname).toBe(`/api/public/artist-royalties/expenses/${EXPENSE_ID}`);
  });

  it('views that need a selector refuse without it', async () => {
    await refused(query, { view: 'account' }, 'account_id');
    await refused(query, { view: 'statement', period: MONTH }, 'account_id');
    await refused(query, { view: 'transactions' }, 'account_id');
    await refused(query, { view: 'statement', account_id: ACCOUNT }, 'period');
    await refused(query, { view: 'expense' }, 'expense_id');
  });

  // Written here from the plan, not imported, so a change to the tool's table fails this test.
  const VIEW_FIELDS: Record<string, string[]> = {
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
  const SAMPLE: Record<string, unknown> = {
    account_id: ACCOUNT,
    period: MONTH,
    expense_id: EXPENSE_ID,
    search: 'Ada',
    start_date: '2026-01-01',
    end_date: '2026-02-01',
    committed_status: 'committed',
    page: 1,
    per_page: 10,
  };

  it('a view refuses a field that is not its own', async () => {
    let checked = 0;
    for (const [view, own] of Object.entries(VIEW_FIELDS)) {
      for (const field of Object.keys(SAMPLE).filter((f) => !own.includes(f))) {
        await refused(query, { view, [field]: SAMPLE[field] }, field);
        checked++;
      }
    }
    expect(checked).toBe(39);
    await refused(query, { view: 'accounts', account_id: ACCOUNT }, 'account_id');
    await refused(query, { view: 'account', account_id: ACCOUNT, period: MONTH }, 'period');
    await refused(query, { view: 'expense', expense_id: 1, account_id: ACCOUNT }, 'account_id');
    await refused(query, { view: 'transactions', account_id: ACCOUNT, search: 'x' }, 'search');
  });

  it('the handler refuses a numeric account id, a malformed period and an unsafe expense id handed to it directly', async () => {
    await refused(query, { view: 'account', account_id: '42' }, 'account_number');
    await refused(query, { view: 'account', account_id: 42 }, 'account_number');
    await refused(query, { view: 'statement', account_id: ACCOUNT, period: '2026-1' }, 'period');
    await refused(
      query,
      { view: 'expense', expense_id: Number.MAX_SAFE_INTEGER + 2 },
      'expense_id',
    );
    await refused(query, { view: 'expense', expense_id: '7/commit' }, 'expense_id');
  });

  it("returns the API's JSON with no projection marker", async () => {
    const body = `{"data":[{"account_number":"${ACCOUNT}","current_balance":12.5}],"meta":{"total":1}}`;
    const { ctx } = harness(() => raw(200, body));
    const result = await query.handler({ view: 'accounts' }, ctx);
    expect(dataOf(result)).toEqual(JSON.parse(body));
    expect(JSON.stringify(result)).not.toContain('_projection');
  });

  it('a balance of 15 significant digits comes back digit for digit', async () => {
    for (const balance of ['1234567.12345678', '-9999999.99999999']) {
      const { ctx } = harness(() =>
        raw(200, `{"current_balance":${balance},"account_number":"${ACCOUNT}"}`),
      );
      const text = toToolResult(await query.handler({ view: 'account', account_id: ACCOUNT }, ctx))
        .content[0].text;
      expect(text).toContain(`"current_balance": ${balance}`);
    }
  });

  it("a statement's totals come back as the numbers the API sent", async () => {
    const body =
      '{"opening_balance":1250.5,"closing_balance":980.25,"total_credits":0,"total_debits":270.25,"transactions":[]}';
    const { ctx } = harness(() => raw(200, body));
    const text = toToolResult(
      await query.handler({ view: 'statement', account_id: ACCOUNT, period: MONTH }, ctx),
    ).content[0].text;
    expect(text).toContain('"opening_balance": 1250.5');
    expect(text).toContain('"closing_balance": 980.25');
    expect(text).toContain('"total_credits": 0');
    expect(text).toContain('"total_debits": 270.25');
  });

  it('a statement too large to return points to the PDF', async () => {
    const big = `{"transactions":["${'x'.repeat(400_100)}"]}`;
    const declared = () => raw(200, '{}', { 'Content-Length': '20000000' });
    const streamed = () => {
      const chunk = new TextEncoder().encode('x'.repeat(1_000_000));
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ > 11) controller.close();
          else controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 200 });
    };
    for (const responder of [() => raw(200, big), declared, streamed]) {
      const { ctx } = harness(responder);
      const error = errorOf(
        await query.handler({ view: 'statement', account_id: ACCOUNT, period: MONTH }, ctx),
      );
      expect(['RESULT_TOO_LARGE', 'RESPONSE_TOO_LARGE']).toContain(error.code);
      expect(error.suggestion).toContain('download_statement');
      expect(error.suggestion).toContain('artist_statement_pdf');
      expect(error.suggestion).not.toContain('transactions');
      expect(error.suggestion).not.toContain('pagination');
      expect(error.message).not.toContain('pagination');
    }
    const { ctx } = harness(declared);
    const accounts = errorOf(await query.handler({ view: 'accounts' }, ctx));
    expect(accounts.code).toBe('RESPONSE_TOO_LARGE');
    expect(accounts.suggestion).toBeUndefined();
  });

  it('a 401 is UNAUTHORIZED with the server message and neutral advice', async () => {
    const { ctx } = harness(() =>
      raw(401, '{"message":"Please upgrade your plan to access this feature."}'),
    );
    const error = errorOf(await query.handler({ view: 'accounts' }, ctx));
    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.message).toBe('Please upgrade your plan to access this feature.');
    expect(error.suggestion).toContain('Artist Royalties');
    expect(error.suggestion).toContain('token');
  });

  it('a 404 is NOT_FOUND', async () => {
    const { ctx } = harness(() => raw(404, '{"message":"Not found."}'));
    expect(errorOf(await query.handler({ view: 'account', account_id: ACCOUNT }, ctx)).code).toBe(
      'NOT_FOUND',
    );
  });

  it('has no concise allowlist and names no removed field', async () => {
    const projection = await import('../../src/projection.js');
    expect(JSON.stringify(Object.keys(projection))).toBeDefined();
    const source = JSON.stringify(artistRoyaltyTools.map((t) => [t.description, t.inputShape]));
    expect(source).not.toContain('response_format');
    expect(Object.keys(query.inputShape)).not.toContain('response_format');
  });

  it('the description names the paging fields of the lists', () => {
    expect(query.description).toContain('`page`');
    expect(query.description).toContain('`per_page`');
  });

  it('the expenses view says what an account filter lists; the commit tool says who receives an expense', () => {
    expect(query.description).toContain('releases');
    expect(commit.description).toContain('account');
    expect(commit.description).toContain('release');
  });
});

describe('manage_artist_expense', () => {
  const create = {
    action: 'create',
    idempotency_key: KEY,
    date: '2026-01-02',
    category: 'Expense',
    amount: 100,
    account_id: ACCOUNT,
  };

  it('schema: category is the shared list; amount and split carry the bounds; nullable ids; patterns', () => {
    for (const category of ARTIST_EXPENSE_CATEGORIES) {
      expect(parses(manage, { ...create, category })).toBe(true);
    }
    expect(parses(manage, { ...create, category: 'Travel' })).toBe(false);
    expect(parses(manage, { ...create, amount: 100000000 })).toBe(false);
    expect(parses(manage, { ...create, amount: -100000000 })).toBe(false);
    expect(parses(manage, { ...create, artist_split_percentage: 101 })).toBe(false);
    expect(parses(manage, { ...create, artist_split_percentage: -1 })).toBe(false);
    expect(parses(manage, { action: 'update', expense_id: 1, account_id: null })).toBe(true);
    expect(parses(manage, { action: 'update', expense_id: 1, release_id: null })).toBe(true);
    expect(parses(manage, { action: 'update', expense_id: 1, release_id: '' })).toBe(false);
    expect(parses(manage, { action: 'update', expense_id: 1, release_id: 'a b' })).toBe(false);
    expect(parses(manage, { ...create, date: '2026-01-02T10:00:00' })).toBe(false);
    expect(parses(manage, { ...create, idempotency_key: 'short12' })).toBe(false);
    expect(parses(manage, { ...create, idempotency_key: 'has a space' })).toBe(false);
  });

  it("create → POST with exactly the editable fields and the caller's Idempotency-Key", async () => {
    const { calls, ctx } = harness(() => raw(201, expenseText()));
    const result = await manage.handler({ ...create, description: 'Mixing' }, ctx);
    expect(dataOf(result).id).toBe(EXPENSE_ID);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url.pathname).toBe('/api/public/artist-royalties/expenses');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      date: '2026-01-02',
      category: 'Expense',
      amount: 100,
      account_id: ACCOUNT,
      description: 'Mixing',
    });
    expect((calls[0].init.headers as Record<string, string>)['Idempotency-Key']).toBe(KEY);
  });

  it('create without idempotency_key is refused', async () => {
    const { idempotency_key: _, ...rest } = create;
    await refused(manage, rest, 'idempotency_key');
  });

  it('create refuses without date, category or amount, or without a recipient; accepts either alone', async () => {
    for (const field of ['date', 'category', 'amount']) {
      const args: Record<string, unknown> = { ...create };
      delete args[field];
      await refused(manage, args, field);
    }
    const { account_id: _, ...noRecipient } = create;
    await refused(manage, noRecipient, 'release_id');
    await refused(manage, { ...noRecipient, account_id: null }, 'release_id');

    for (const recipient of [{ account_id: ACCOUNT }, { release_id: 'R1' }]) {
      const { calls, ctx } = harness(() => raw(201, expenseText()));
      await manage.handler({ ...noRecipient, ...recipient }, ctx);
      expect(JSON.parse(String(calls[0].init.body))).toMatchObject(recipient);
    }
    const { calls, ctx } = harness(() => raw(201, expenseText()));
    await manage.handler({ ...noRecipient, account_id: null, release_id: 'R1' }, ctx);
    expect(JSON.parse(String(calls[0].init.body))).not.toHaveProperty('account_id');
  });

  it('a create whose whole tool result was lost can be repeated without a second expense', async () => {
    const stored = new Map<string, string>();
    const { calls, ctx } = harness(({ init }) => {
      const key = (init.headers as Record<string, string>)['Idempotency-Key'];
      const first = stored.get(key);
      if (first !== undefined) return raw(201, first, { 'Idempotency-Replayed': 'true' });
      const text = expenseText();
      stored.set(key, text);
      return raw(201, text);
    });
    await manage.handler(create, ctx); // the result is discarded, as if it never arrived
    const second = dataOf(await manage.handler(create, ctx));
    expect(calls).toHaveLength(2);
    const keys = calls.map((c) => (c.init.headers as Record<string, string>)['Idempotency-Key']);
    expect(keys).toEqual([KEY, KEY]);
    expect(stored.size).toBe(1);
    expect(second.replayed).toBe(true);
  });

  it('create passes the core outcomes through', async () => {
    const lost = harness(() => {
      throw new TypeError('socket hang up');
    });
    const lostError = errorOf(await manage.handler(create, lost.ctx));
    expect(lostError.code).toBe('UNKNOWN_OUTCOME');
    expect(lostError.message).toContain('every page');
    expect(lostError.message).not.toContain('committed_status uncommitted');
    const receipt = harness(() => raw(201, null, { 'Idempotency-Response-Unavailable': 'true' }));
    expect(dataOf(await manage.handler(create, receipt.ctx)).record_unavailable).toBe(true);
  });

  it('update sends only the fields supplied', async () => {
    const { calls, ctx } = harness(() => raw(200, expenseText({ amount: '500' })));
    const result = await manage.handler(
      { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, amount: 500 },
      ctx,
    );
    expect(dataOf(result).amount).toBe(500);
    expect(calls[0].init.method).toBe('PATCH');
    expect(calls[0].url.pathname).toBe(`/api/public/artist-royalties/expenses/${EXPENSE_ID}`);
    expect(String(calls[0].init.body)).toBe('{"amount":500}');
    expect((calls[0].init.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
  });

  it('update can move an expense to a release', async () => {
    const moved = expenseText({
      account_id: 'null',
      account: 'null',
      release_id: '"R1"',
      release: '{"id":42,"public_id":"R1","title":"Tide"}',
    });
    const { calls, ctx } = harness(() => raw(200, moved));
    const result = await manage.handler(
      { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, release_id: 'R1', account_id: null },
      ctx,
    );
    expect(dataOf(result).release_id).toBe('R1');
    const body = String(calls[0].init.body);
    expect(body).toContain('"account_id":null');
    expect(body).toContain('"release_id":"R1"');
  });

  it('update refuses a split with more than 2 decimals before any request', async () => {
    await refused(
      manage,
      { action: 'update', expense_id: EXPENSE_ID, artist_split_percentage: 33.333 },
      'at most 2 decimals',
    );
    const { calls, ctx } = harness(() =>
      raw(200, expenseText({ artist_split_percentage: '33.33' })),
    );
    dataOf(
      await manage.handler(
        { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, artist_split_percentage: 33.33 },
        ctx,
      ),
    );
    expect(calls).toHaveLength(1);
  });

  it('update with a null split or description clears it', async () => {
    expect(
      parses(manage, { action: 'update', expense_id: EXPENSE_ID, artist_split_percentage: null }),
    ).toBe(true);
    expect(parses(manage, { action: 'update', expense_id: EXPENSE_ID, description: null })).toBe(
      true,
    );
    const cleared = harness(() => raw(200, expenseText({ artist_split_percentage: 'null' })));
    dataOf(
      await manage.handler(
        { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, artist_split_percentage: null },
        cleared.ctx,
      ),
    );
    expect(String(cleared.calls[0].init.body)).toBe('{"artist_split_percentage":null}');
    const kept = harness(() => raw(200, expenseText({ artist_split_percentage: '50' })));
    const error = errorOf(
      await manage.handler(
        { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, artist_split_percentage: null },
        kept.ctx,
      ),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('artist_split_percentage');
    const description = harness(() => raw(200, expenseText({ description: 'null' })));
    dataOf(
      await manage.handler(
        { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, description: null },
        description.ctx,
      ),
    );
    expect(String(description.calls[0].init.body)).toBe('{"description":null}');
    expect(manage.description).toContain('`null` clears');
  });

  it('update with no field to change is refused and points to commit_artist_expense', async () => {
    await refused(manage, { action: 'update', expense_id: EXPENSE_ID }, 'commit_artist_expense');
  });

  it('a commit key is refused on every action', async () => {
    for (const action of ['create', 'update', 'delete']) {
      for (const value of [true, false]) {
        const base = action === 'create' ? create : { action, expense_id: EXPENSE_ID };
        await refused(manage, { ...base, action, commit: value }, 'commit');
        await refused(manage, { ...base, action, amount: 5, commit: value }, 'commit');
      }
    }
  });

  it('each action refuses fields that are not its own', async () => {
    await refused(
      manage,
      { action: 'delete', expense_id: EXPENSE_ID, account_id: ACCOUNT },
      'account_id',
    );
    await refused(manage, { action: 'delete', expense_id: EXPENSE_ID, amount: 5 }, 'amount');
    await refused(
      manage,
      { action: 'update', expense_id: EXPENSE_ID, amount: 5, idempotency_key: KEY },
      'idempotency_key',
    );
    await refused(manage, { ...create, expense_id: EXPENSE_ID }, 'expense_id');
  });

  it('update and delete refuse without expense_id, and with an unsafe one', async () => {
    for (const action of ['update', 'delete']) {
      const extra = action === 'update' ? { amount: 5 } : {};
      await refused(manage, { action, ...extra }, 'expense_id');
      await refused(
        manage,
        { action, expense_id: Number.MAX_SAFE_INTEGER + 2, ...extra },
        'expense_id',
      );
    }
  });

  it('an update the response does not show is UNKNOWN_OUTCOME', async () => {
    const { ctx } = harness(() => raw(200, expenseText()));
    const error = errorOf(
      await manage.handler(
        { action: 'update', expense_id: EXPENSE_ID, etag: ETAG, amount: 500 },
        ctx,
      ),
    );
    expect(error.code).toBe('UNKNOWN_OUTCOME');
    expect(error.message).toContain('amount');
    expect(error.message).toContain('query_artist_royalties');
  });

  it('delete → DELETE; a 204 is done; a 200 with a body is UNKNOWN_OUTCOME; a 422 passes through', async () => {
    const ok = harness(() => new Response(null, { status: 204 }));
    expect(
      dataOf(
        await manage.handler({ action: 'delete', expense_id: EXPENSE_ID, etag: ETAG }, ok.ctx),
      ),
    ).toEqual({
      deleted: true,
      expense_id: EXPENSE_ID,
    });
    expect(ok.calls[0].init.method).toBe('DELETE');
    const body = harness(() => raw(200, '{"deleted":true}'));
    expect(
      errorOf(
        await manage.handler({ action: 'delete', expense_id: EXPENSE_ID, etag: ETAG }, body.ctx),
      ).code,
    ).toBe('UNKNOWN_OUTCOME');
    const refusedDelete = harness(() =>
      raw(422, '{"message":"Committed expenses cannot be deleted."}'),
    );
    const error = errorOf(
      await manage.handler(
        { action: 'delete', expense_id: EXPENSE_ID, etag: ETAG },
        refusedDelete.ctx,
      ),
    );
    expect(error.code).toBe('VALIDATION_FAILED');
  });

  it("a 422 on create passes through with the API's message", async () => {
    const { ctx } = harness(() =>
      raw(
        422,
        '{"message":"Only an Adjustment can be negative.","errors":{"amount":["Only an Adjustment can be negative."]}}',
      ),
    );
    const error = errorOf(await manage.handler({ ...create, amount: -5 }, ctx));
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.message).toBe('Only an Adjustment can be negative.');
  });
});

describe('commit_artist_expense', () => {
  it('→ PATCH with exactly {"commit":true}; returns the committed record', async () => {
    const { calls, ctx } = harness(() => raw(200, expenseText({ committed: 'true' })));
    const result = await commit.handler({ expense_id: EXPENSE_ID, etag: ETAG }, ctx);
    expect(dataOf(result).committed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('PATCH');
    expect(calls[0].url.pathname).toBe(`/api/public/artist-royalties/expenses/${EXPENSE_ID}`);
    expect(String(calls[0].init.body)).toBe('{"commit":true}');
  });

  it('a 2xx that does not show the commit, and a lost response, are UNKNOWN_OUTCOME that say to read the expense', async () => {
    const responders: Responder[] = [
      () => raw(200, expenseText()),
      () => {
        throw new TypeError('socket hang up');
      },
    ];
    for (const responder of responders) {
      const { ctx } = harness(responder);
      const error = errorOf(await commit.handler({ expense_id: EXPENSE_ID, etag: ETAG }, ctx));
      expect(error.code).toBe('UNKNOWN_OUTCOME');
      expect(error.message).toContain(
        `query_artist_royalties (view expense, expense_id ${EXPENSE_ID})`,
      );
    }
  });

  it('passes a 422 through', async () => {
    const { ctx } = harness(() => raw(422, '{"message":"This expense is already committed."}'));
    expect(errorOf(await commit.handler({ expense_id: EXPENSE_ID, etag: ETAG }, ctx)).message).toBe(
      'This expense is already committed.',
    );
  });

  it('refuses an unsafe expense id and any other key handed to the handler', async () => {
    await refused(commit, { expense_id: Number.MAX_SAFE_INTEGER + 2 }, 'expense_id');
    await refused(commit, {}, 'expense_id');
    await refused(commit, { expense_id: EXPENSE_ID, amount: 1 }, 'amount');
    await refused(commit, { expense_id: EXPENSE_ID, commit: true }, 'commit');
  });
});

describe('expense writes need the etag of a read', () => {
  const updateArgs = { action: 'update', expense_id: EXPENSE_ID, amount: 500 };
  const deleteArgs = { action: 'delete', expense_id: EXPENSE_ID };
  const commitArgs = { expense_id: EXPENSE_ID };
  const targets: Array<[ToolDef, Record<string, unknown>]> = [
    [manage, updateArgs],
    [manage, deleteArgs],
    [commit, commitArgs],
  ];

  it('view expense returns the record with its etag, or null when the read has none', async () => {
    for (const [headers, etag] of [
      [{ ETag: ETAG }, ETAG],
      [{}, null],
    ] as Array<[Record<string, string>, string | null]>) {
      const { ctx } = harness(() => raw(200, expenseText(), headers));
      const data = dataOf(await query.handler({ view: 'expense', expense_id: EXPENSE_ID }, ctx));
      expect(data).toEqual({ ...JSON.parse(expenseText()), etag });
    }
  });

  it('update, delete and commit without a usable etag are refused and name the read', async () => {
    for (const [t, args] of targets) {
      for (const etag of [undefined, null, '', '*']) {
        const error = await refused(t, { ...args, etag }, 'view expense');
        expect(error.message).toContain('stop and report it');
      }
    }
    await refused(
      manage,
      {
        action: 'create',
        idempotency_key: KEY,
        date: '2026-01-02',
        category: 'Expense',
        amount: 5,
        account_id: ACCOUNT,
        etag: ETAG,
      },
      'etag',
    );
  });

  it('the etag is sent as If-Match, and a 412 is an error after one request', async () => {
    for (const [t, args] of targets) {
      const { calls, ctx } = harness(() =>
        raw(412, '{"message":"Changed.","error_code":"PRECONDITION_FAILED"}'),
      );
      const error = errorOf(await t.handler({ ...args, etag: ETAG }, ctx));
      expect(error.code).toBe('PRECONDITION_FAILED');
      expect(error.message).toContain('this request wrote nothing');
      expect(calls).toHaveLength(1);
      expect(new Headers(calls[0].init.headers).get('If-Match')).toBe(ETAG);
    }
  });
});
