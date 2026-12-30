import { LabelGridClient } from '@labelgrid/core';
import { describe, expect, it, vi } from 'vitest';
import * as coverage from '../../src/coverage.js';
import { artistRoyaltyTools } from '../../src/tools/artist-royalties.js';
import type { ToolContext, ToolDef } from '../../src/tools/types.js';

const BASE = 'https://api.example.test/api/public';
const ACCOUNT = '3f2c1a9e-5b7d-4c8e-9a01-23456789abcd';
const FLAT = 'GET /artist-royalties/transactions';
const SERVED = 'GET /artist-royalties/accounts/{account}/transactions';

const { COVERAGE, EXCLUDED, PENDING_DOCS, CONSTRAINT_BINDINGS } = coverage;
const SERVED_BY = ((coverage as Record<string, unknown>).SERVED_BY ?? {}) as Record<
  string,
  { op: string; selectors?: Record<string, string>; reviewed: string }
>;

const isArtistOp = (op: string) => op.includes('/artist-royalties/');

function harness(payload: unknown = { data: [] }) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
  const client = new LabelGridClient({
    baseUrl: BASE,
    token: 'tok',
    fetchFn: fetchFn as unknown as typeof fetch,
    version: 't',
  });
  const config = {
    baseUrl: BASE,
    token: 'tok',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: true,
    toolsets: null,
  };
  return { fetchFn, ctx: { client, config } as unknown as ToolContext };
}

function byName(name: string): ToolDef {
  const t = (artistRoyaltyTools as ToolDef[]).find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

describe('artist royalties coverage manifest', () => {
  it('maps eleven operations to their tools and none is pending', () => {
    const mapped = Object.fromEntries(Object.entries(COVERAGE).filter(([op]) => isArtistOp(op)));
    expect(mapped).toEqual({
      'GET /artist-royalties/accounts': 'query_artist_royalties',
      'GET /artist-royalties/accounts/{account}': 'query_artist_royalties',
      'GET /artist-royalties/statements': 'query_artist_royalties',
      'GET /artist-royalties/accounts/{account}/statements/{period}': 'query_artist_royalties',
      'GET /artist-royalties/accounts/{account}/statements/{period}/pdf': 'download_statement',
      'GET /artist-royalties/accounts/{account}/transactions': 'query_artist_royalties',
      'GET /artist-royalties/expenses': 'query_artist_royalties',
      'GET /artist-royalties/expenses/{expense}': 'query_artist_royalties',
      'POST /artist-royalties/expenses': 'manage_artist_expense',
      'PATCH /artist-royalties/expenses/{expense}': 'manage_artist_expense',
      'DELETE /artist-royalties/expenses/{expense}': 'manage_artist_expense',
    });
    expect(Object.keys(PENDING_DOCS).filter(isArtistOp)).toEqual([]);
  });

  it('records the flat transactions list as served by the transactions view, with a SERVED_BY entry', () => {
    expect(EXCLUDED[FLAT]).toBe('served by query_artist_royalties (view transactions)');
    expect(FLAT in COVERAGE).toBe(false);
    const entry = SERVED_BY[FLAT];
    expect(entry).toBeDefined();
    expect(entry.op).toBe(SERVED);
    expect(entry.op in COVERAGE).toBe(true);
    expect(entry.selectors).toEqual({ 'query:account_id': 'path:account' });
    expect(entry.reviewed).toMatch(/^sha256:[0-9a-f]{16}$/);
    for (const key of Object.keys(SERVED_BY)) expect(key in EXCLUDED).toBe(true);
  });

  it('every artist royalties binding names the tool that covers its operation', () => {
    const bindings = CONSTRAINT_BINDINGS.filter((b) => isArtistOp(b.op));
    expect(bindings).toHaveLength(13);
    for (const b of bindings) expect(b.tool).toBe(COVERAGE[b.op]);
  });
});

describe('every artist royalties binding’s wire key is what the handler sends', () => {
  const SENTINEL: Record<string, unknown> = {
    page: 44,
    per_page: 45,
    committed_status: 'uncommitted',
    category: 'Marketing',
    amount: 123.45,
    artist_split_percentage: 37,
  };
  const VIEW_BY_PATH: Record<string, string> = {
    '/artist-royalties/accounts': 'accounts',
    '/artist-royalties/expenses': 'expenses',
    '/artist-royalties/statements': 'statements',
    '/artist-royalties/accounts/{account}/transactions': 'transactions',
  };
  const bindings = CONSTRAINT_BINDINGS.filter((b) => isArtistOp(b.op));
  let generated = 0;

  async function sent(b: (typeof bindings)[number]) {
    const space = b.op.indexOf(' ');
    const method = b.op.slice(0, space);
    const path = b.op.slice(space + 1);
    const args: Record<string, unknown> = {};
    if (b.tool === 'query_artist_royalties') {
      args.view = VIEW_BY_PATH[path];
      if (args.view === 'transactions') args.account_id = ACCOUNT;
    } else if (method === 'POST') {
      Object.assign(args, {
        action: 'create',
        date: '2026-01-02',
        category: 'Expense',
        amount: 10,
        account_id: ACCOUNT,
        idempotency_key: 'wire-check-key-0001',
      });
    } else {
      Object.assign(args, { action: 'update', expense_id: 7, etag: `"${'a'.repeat(64)}"` });
    }
    args[b.field] = SENTINEL[b.field];
    const { fetchFn, ctx } = harness({ id: 7 });
    await byName(b.tool).handler(args, ctx);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(String(url));
    expect((init.method ?? 'GET').toUpperCase()).toBe(method);
    expect(parsed.pathname).toBe(
      `/api/public${path.replace('{account}', ACCOUNT).replace('{expense}', '7')}`,
    );
    return { parsed, init };
  }

  for (const b of bindings) {
    generated++;
    it(`${b.op} ${b.input} ← ${b.tool}.${b.field}`, async () => {
      expect(b.field in SENTINEL).toBe(true);
      const { parsed, init } = await sent(b);
      if (b.input.startsWith('query:')) {
        expect(parsed.searchParams.getAll(b.wire)).toEqual([String(SENTINEL[b.field])]);
      } else {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body[b.wire]).toEqual(SENTINEL[b.field]);
      }
    });
  }

  it('generated one test per binding', () => {
    expect(generated).toBe(13);
  });
});

describe('the transactions view sends every input the served routes take', () => {
  it('sends filter[start_date], filter[end_date], page and per_page, and the account in the path', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_artist_royalties').handler(
      {
        view: 'transactions',
        account_id: ACCOUNT,
        start_date: '2026-01-01',
        end_date: '2026-03-31',
        page: 2,
        per_page: 50,
      },
      ctx,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchFn.mock.calls[0][0]));
    expect(url.pathname).toBe(`/api/public/artist-royalties/accounts/${ACCOUNT}/transactions`);
    const reviewed: Record<string, string> = {
      'filter[start_date]': '2026-01-01',
      'filter[end_date]': '2026-03-31',
      page: '2',
      per_page: '50',
    };
    for (const [wire, value] of Object.entries(reviewed)) {
      expect(url.searchParams.getAll(wire)).toEqual([value]);
    }
    // The account selector travels in the path, as SERVED_BY's selectors record.
    expect(url.searchParams.has('account_id')).toBe(false);
    expect(SERVED_BY[FLAT]?.selectors?.['query:account_id']).toBe('path:account');
  });
});
