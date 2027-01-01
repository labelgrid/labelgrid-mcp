import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { ARTIST_ROYALTIES_ACCESS_HINT, type ApiResult } from '@labelgrid/core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WRITE_ACK_TIMEOUT_MS } from '../../src/output.js';
import {
  Buf,
  type ExchangeReply,
  type RunResult,
  TEST_TOKEN,
  makeStubClient,
  run,
  runReal,
} from '../helpers.js';

const API = 'https://api.example.test/api/public';
const ENV = { LABELGRID_API_TOKEN: TEST_TOKEN, LABELGRID_API_URL: API };
const ACCOUNT = '3f2b6c1e-9a4d-4c8b-a1e2-0f5d7c9b8a61';
const OTHER_ACCOUNT = '9c1d2e3f-4a5b-4c6d-8e7f-a0b1c2d3e4f5';
const MONTH = '2026-01';
const QUARTER = 'Q12026';
const EXPENSE_ID = 41;
const OTHER_EXPENSE_ID = 42;
/** A release public id: a 26-character ULID. */
const RELEASE = '01JD3X5Y7Z9ABCDEFGHJKMNPQR';
const OTHER_RELEASE = '01JD3X5Y7Z9ABCDEFGHJKMNPQS';
const KEY = 'key-0001-abcd';
const EXPENSES_PATH = '/artist-royalties/expenses';
const EXPENSE_PATH = `${EXPENSES_PATH}/${EXPENSE_ID}`;
const PDF_PATH = `/artist-royalties/accounts/${ACCOUNT}/statements/${MONTH}/pdf`;
const PDF_BYTES = '%PDF-1.7\nstatement body\n%%EOF\n';
const UNAUTHENTICATED = { code: 'TOKEN_INVALID', message: 'Unauthenticated.', status: 401 };

/** An uncommitted expense on an artist account, as the API returns it. */
const EXPENSE: Record<string, unknown> = {
  id: EXPENSE_ID,
  expense_number: 'E0041',
  date: '2026-01-02 00:00:00',
  category: 'Expense',
  amount: 100,
  ledger_amount: -100,
  artist_split_percentage: null,
  description: 'Mixing',
  committed: false,
  account_id: ACCOUNT,
  release_id: null,
  account: { account_number: ACCOUNT, artist: { id: 5, name: 'Ada' } },
  release: null,
};

/** An uncommitted expense on a release, as the API returns it. */
const RELEASE_EXPENSE: Record<string, unknown> = {
  ...EXPENSE,
  account_id: null,
  account: null,
  release_id: RELEASE,
  release: { id: 9, public_id: RELEASE, title: 'Night Drive' },
};

/** The ETag every stubbed read of an expense carries unless a test says otherwise. */
const ETAG = `"${'0a'.repeat(32)}"`;
const OTHER_ETAG = `"${'0b'.repeat(32)}"`;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lg-cli-artist-royalties-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.useRealTimers();
});

function ar(...args: string[]): string[] {
  return ['artist-royalties', ...args];
}

function json(body: unknown, status = 200, etag?: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(etag ? { ETag: etag } : {}) },
  });
}

function header(init: RequestInit, name: string): string | null {
  return new Headers(init.headers as HeadersInit | undefined).get(name);
}

function pdf(body: BodyInit | null, contentType = 'application/pdf', status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

/** A usage error: exit 2, no request, and the command itself was recognised. */
function expectUsage(r: RunResult, mention?: string): void {
  expect(r.code).toBe(2);
  expect(r.calls).toEqual([]);
  expect(r.stderr).not.toContain('unknown command');
  if (mention !== undefined) expect(r.stderr).toContain(mention);
}

/** The exchanges that write: every verb but GET. */
function writeCalls(r: RunResult) {
  return r.calls.filter((c) => c.method === 'exchange' && c.args[0] !== 'GET');
}

/** The verb of each exchange, or the client method of any other call. */
function verbs(r: RunResult): unknown[] {
  return r.calls.map((c) => (c.method === 'exchange' ? c.args[0] : c.method));
}

/** The opts object of the n-th write. */
function exchangeOpts(
  r: RunResult,
  n = 0,
): { body?: Record<string, unknown> } & Record<string, unknown> {
  return writeCalls(r)[n].args[2] as { body?: Record<string, unknown> } & Record<string, unknown>;
}

function writes(r: RunResult): number {
  return writeCalls(r).length;
}

/**
 * A stub whose GETs of the expense return `preview` (a list answers each read
 * in turn, its last entry repeated) and whose PATCH returns `committed`. Each
 * read carries the tag at its place in `etags`, the last one repeated.
 */
function commitStub(
  preview: ApiResult<unknown> | Array<ApiResult<unknown>>,
  committed?: ApiResult<unknown>,
  etags: Array<string | undefined> = [ETAG],
) {
  const reads = Array.isArray(preview) ? preview : [preview];
  let n = 0;
  let tagged = 0;
  return makeStubClient({
    etagFor: (method) =>
      method === 'GET' ? etags[Math.min(tagged++, etags.length - 1)] : undefined,
    resultFor: (method, path) => {
      if (path !== EXPENSE_PATH) return undefined;
      if (method === 'get') return reads[Math.min(n++, reads.length - 1)];
      if (method === 'patch') return committed;
      return undefined;
    },
  });
}

function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _omitted, ...rest } = record;
  return rest;
}

/**
 * A stderr stream that fails the idempotency key line: it records each chunk,
 * the number of error listeners when the key line arrives, and calls back with
 * an error for that line only.
 */
class FailingKeyStream extends Writable {
  chunks: string[] = [];
  listenersAtKey: number | undefined;

  constructor() {
    super({ decodeStrings: false });
  }

  override _write(chunk: unknown, _enc: BufferEncoding, done: (err?: Error | null) => void): void {
    const text = String(chunk);
    this.chunks.push(text);
    if (text.startsWith('idempotency key:')) {
      this.listenersAtKey = this.listenerCount('error');
      done(new Error('EPIPE'));
    } else {
      done();
    }
  }

  get text(): string {
    return this.chunks.join('');
  }
}

/** Lets the event loop turn `n` times. */
async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Polls until `check` holds or about two seconds pass; returns whether it held. */
async function waitFor(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe('artist-royalties reads', () => {
  it('accounts routes the search and paging', async () => {
    const r = await run(ar('accounts', '--search', 'ada', '--page', '2', '--per-page', '10'));
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'get',
        args: [
          '/artist-royalties/accounts',
          { page: '2', per_page: '10', filter: { search: 'ada' } },
        ],
      },
    ]);
  });

  it('account routes to the account path', async () => {
    const r = await run(ar('account', ACCOUNT));
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].method).toBe('get');
    expect(r.calls[0].args[0]).toBe(`/artist-royalties/accounts/${ACCOUNT}`);
    expect(r.calls[0].args[1]).toBeUndefined();
  });

  it('statements derives the type from the period, and sends none without one', async () => {
    const month = await run(
      ar('statements', '--account', ACCOUNT, '--period', MONTH, '--search', 'jan', '--page', '1'),
    );
    expect(month.code).toBe(0);
    expect(month.calls).toEqual([
      {
        method: 'get',
        args: [
          '/artist-royalties/statements',
          {
            page: '1',
            filter: { account_id: ACCOUNT, type: 'month', period: MONTH, search: 'jan' },
          },
        ],
      },
    ]);

    const quarter = await run(ar('statements', '--period', QUARTER, '--per-page', '5'));
    expect(quarter.code).toBe(0);
    expect(quarter.calls[0].args).toEqual([
      '/artist-royalties/statements',
      { per_page: '5', filter: { type: 'quarter', period: QUARTER } },
    ]);

    const none = await run(ar('statements'));
    expect(none.code).toBe(0);
    expect(none.calls[0].args[0]).toBe('/artist-royalties/statements');
    const query = none.calls[0].args[1] as { filter?: Record<string, unknown> } | undefined;
    expect(query?.filter?.type).toBeUndefined();
    expect(query?.filter?.period).toBeUndefined();
  });

  it('statement routes to the account statement for the period', async () => {
    const r = await run(ar('statement', ACCOUNT, '--period', QUARTER));
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].method).toBe('get');
    expect(r.calls[0].args[0]).toBe(`/artist-royalties/accounts/${ACCOUNT}/statements/${QUARTER}`);
  });

  it('transactions routes the account, the date range and paging', async () => {
    const r = await run(
      ar(
        'transactions',
        '--account',
        ACCOUNT,
        '--start-date',
        '2026-01-01',
        '--end-date',
        '2026-03-31',
        '--page',
        '3',
        '--per-page',
        '50',
      ),
    );
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'get',
        args: [
          `/artist-royalties/accounts/${ACCOUNT}/transactions`,
          {
            page: '3',
            per_page: '50',
            filter: { start_date: '2026-01-01', end_date: '2026-03-31' },
          },
        ],
      },
    ]);
  });

  it('expenses routes every filter', async () => {
    const r = await run(
      ar(
        'expenses',
        '--account',
        ACCOUNT,
        '--search',
        'mix',
        '--start-date',
        '2026-01-01',
        '--end-date',
        '2026-01-31',
        '--status',
        'uncommitted',
        '--page',
        '2',
        '--per-page',
        '25',
      ),
    );
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'get',
        args: [
          EXPENSES_PATH,
          {
            page: '2',
            per_page: '25',
            filter: {
              account_id: ACCOUNT,
              search: 'mix',
              start_date: '2026-01-01',
              end_date: '2026-01-31',
              committed_status: 'uncommitted',
            },
          },
        ],
      },
    ]);
    const committed = await run(ar('expenses', '--status', 'committed'));
    expect(committed.code).toBe(0);
    const query = committed.calls[0].args[1] as { filter: Record<string, unknown> };
    expect(query.filter.committed_status).toBe('committed');
  });

  it('expense routes to the expense path', async () => {
    const r = await run(ar('expense', String(EXPENSE_ID)), {
      clientCfg: { result: { data: EXPENSE } },
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].args.slice(0, 2)).toEqual(['GET', EXPENSE_PATH]);
    expect(r.stdout).toContain('E0041');
  });

  it('expense prints the etag of its read, null when it has none', async () => {
    for (const etag of [ETAG, undefined]) {
      const r = await run(['--json', ...ar('expense', String(EXPENSE_ID))], {
        clientCfg: { result: { data: EXPENSE }, etagFor: () => etag },
      });
      expect(JSON.parse(r.stdout)).toEqual({ ...EXPENSE, etag: etag ?? null });
    }
    const plain = await run(ar('expense', String(EXPENSE_ID)), {
      clientCfg: { result: { data: EXPENSE }, etagFor: () => ETAG },
    });
    expect(plain.stdout).toContain(ETAG);
  });

  it('expense prints API text escaped, and --json prints it as sent', async () => {
    const description = 'A\nB\x1b[31mC\u202eD';
    const clientCfg = { result: { data: { ...EXPENSE, description } } };
    const human = await run(ar('expense', String(EXPENSE_ID)), { clientCfg });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('A\\x0aB\\x1b[31mC\\u{202e}D');
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(human.stdout.replaceAll('\n', ''))).toBe(false);

    const asJson = await run(['--json', ...ar('expense', String(EXPENSE_ID))], { clientCfg });
    expect(asJson.code).toBe(0);
    expect((JSON.parse(asJson.stdout) as { description: string }).description).toBe(description);
  });

  it('expense prints an API error message escaped', async () => {
    const message = 'A\nB\x1b[31mC\u202eD';
    const r = await run(ar('expense', String(EXPENSE_ID)), {
      clientCfg: { result: { error: { code: 'NOT_FOUND', message, status: 404 } } },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('A\\x0aB\\x1b[31mC\\u{202e}D');
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(r.stderr.replaceAll('\n', ''))).toBe(false);
  });

  it('an oversize statement names the PDF download, not paging', async () => {
    const r = await run(ar('statement', ACCOUNT, '--period', MONTH), {
      clientCfg: {
        result: {
          error: {
            code: 'RESPONSE_TOO_LARGE',
            message:
              'The response body exceeds the limit. Narrow the request with pagination or filters.',
            status: 200,
          },
        },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('RESPONSE_TOO_LARGE');
    expect(r.stderr).toContain('download-statement');
    expect(r.stderr).not.toContain('pagination');
  });

  it('statement without --period is a usage error', async () => {
    expectUsage(await run(ar('statement', ACCOUNT)), '--period');
  });

  it('transactions without --account is a usage error', async () => {
    expectUsage(await run(ar('transactions')), '--account');
  });

  it('--status open is a usage error', async () => {
    expectUsage(await run(ar('expenses', '--status', 'open')), '--status');
  });

  it('a numeric or malformed account is a usage error naming account_number', async () => {
    for (const argv of [
      ar('account', '42'),
      ar('account', 'not-an-account'),
      ar('statement', '42', '--period', MONTH),
      ar('transactions', '--account', '42'),
      ar('statements', '--account', 'abc'),
      ar('expenses', '--account', '42'),
      ar('download-statement', '42', '--period', MONTH, '--out', join(dir, 'never.pdf')),
    ]) {
      expectUsage(await run(argv), 'account_number');
    }
  });

  it('a malformed period is a usage error', async () => {
    for (const period of ['2026-1', '2026-13', 'Q52026', 'Q1-2026', '202601']) {
      expectUsage(await run(ar('statement', ACCOUNT, '--period', period)), 'period');
      expectUsage(await run(ar('statements', '--period', period)), 'period');
    }
  });

  it('an expense id of .., 7/commit or 20 digits is a usage error', async () => {
    for (const id of ['..', '7/commit', '12345678901234567890']) {
      expectUsage(await run(ar('expense', id)));
      expectUsage(await run(ar('update-expense', id, '--amount', '5')));
      expectUsage(await run(ar('delete-expense', id, '--yes')));
      expectUsage(await run(ar('commit-expense', id, '--yes')));
    }
  });

  it('a --token value is masked in a usage error', async () => {
    const secret = 'tok-secret-value-123456';
    const r = await run(ar('account', secret, '--token', secret));
    expect(r.code).toBe(2);
    expect(r.stderr).not.toContain(secret);
    const inline = await run(ar('account', secret, `--token=${secret}`));
    expect(inline.code).toBe(2);
    expect(inline.stderr).not.toContain(secret);
  });

  it('a padded --token value is masked in a usage error', async () => {
    const secret = 'tok-secret-value-123456';
    for (const argv of [
      ar('account', secret, '--token', ` ${secret} `),
      ar('account', secret, `--token= ${secret} `),
    ]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
      expect(r.stderr).not.toContain(secret);
      expect(r.stderr).toContain('[redacted]');
    }
  });

  it('a --token value that extends the env token is masked whole in a usage error', async () => {
    const longer = `${TEST_TOKEN}xyz`;
    const r = await run(ar('account', longer, '--token', longer));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('(received "[redacted]")');
    expect(r.stderr).not.toContain('xyz');
  });

  it('two tokens that partly overlap in an argument are masked as one span', async () => {
    const r = await run(ar('account', 'ACCTTOKENXabcdefghij', '--token', 'Xabcdefghij'), {
      env: { LABELGRID_API_TOKEN: 'ACCTTOKENX' },
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('(received "[redacted]")');
    expect(r.stderr).not.toContain('ACCTTOKEN');
    expect(r.stderr).not.toContain('abcdefghij');
  });

  it('an error text that holds a token with a control character is masked as shown', async () => {
    const token = 'tok\u0007bell-value-123456';
    const r = await run(ar('expense', String(EXPENSE_ID)), {
      env: { LABELGRID_API_TOKEN: token },
      clientCfg: {
        result: { error: { code: 'VALIDATION_FAILED', message: `bad ${token}`, status: 422 } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain('bell-value-123456');
  });

  it('--json prints a 15-digit balance digit for digit', async () => {
    for (const balance of ['1234567.12345678', '-9999999.99999999']) {
      const r = await runReal(['--json', ...ar('account', ACCOUNT)], {
        env: ENV,
        fetch: () =>
          new Response(`{"account_number":"${ACCOUNT}","current_balance":${balance}}`, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      expect(r.code).toBe(0);
      expect(r.fetches[0].url).toBe(`${API}/artist-royalties/accounts/${ACCOUNT}`);
      expect(r.stdout).toMatch(
        new RegExp(`"current_balance":\\s*${balance.replace('.', '\\.')}\\b`),
      );
    }
  });

  it("a statement's totals as numbers", async () => {
    const body =
      '{"opening_balance":1250.5,"closing_balance":980.25,"total_credits":0,"total_debits":270.25,"transactions":[]}';
    const r = await runReal(['--json', ...ar('statement', ACCOUNT, '--period', MONTH)], {
      env: ENV,
      fetch: () =>
        new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    expect(r.code).toBe(0);
    expect(r.fetches[0].url).toBe(
      `${API}/artist-royalties/accounts/${ACCOUNT}/statements/${MONTH}`,
    );
    expect(r.stdout).toMatch(/"opening_balance":\s*1250\.5\b/);
    expect(r.stdout).toMatch(/"closing_balance":\s*980\.25\b/);
    expect(r.stdout).toMatch(/"total_credits":\s*0\b/);
    expect(r.stdout).toMatch(/"total_debits":\s*270\.25\b/);
    expect(r.stdout).not.toContain('"1250.5"');
    expect(r.stdout).not.toContain('"980.25"');
  });

  it('a 401 shows the advice in human mode and in --json', async () => {
    const clientCfg = { result: { error: UNAUTHENTICATED } };

    const human = await run(ar('accounts'), { clientCfg });
    expect(human.code).toBe(1);
    expect(human.stderr).toContain('UNAUTHORIZED: Unauthenticated.');
    const lines = human.stderr.split('\n');
    const advice = lines.find((l) => l.includes(ARTIST_ROYALTIES_ACCESS_HINT));
    expect(advice).toBeDefined();
    expect(advice).not.toContain('UNAUTHORIZED');

    const asJson = await run(['--json', ...ar('accounts')], { clientCfg });
    expect(asJson.code).toBe(1);
    const parsed = JSON.parse(asJson.stdout) as { error: Record<string, unknown> };
    expect(parsed.error.code).toBe('UNAUTHORIZED');
    expect(parsed.error.message).toBe('Unauthenticated.');
    expect(parsed.error.suggestion).toBe(ARTIST_ROYALTIES_ACCESS_HINT);
  });

  it('a 401 on download-statement shows the advice in human mode and in --json', async () => {
    const d = mkdtempSync(join(dir, 'pdf401-'));
    const out = join(d, 'statement.pdf');
    const clientCfg = { rawResponse: () => json({ message: 'Unauthenticated.' }, 401) };
    const argv = ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out);

    const human = await run(argv, { clientCfg });
    expect(human.code).toBe(1);
    expect(human.stderr).toContain('UNAUTHORIZED: Unauthenticated.');
    const advice = human.stderr.split('\n').find((l) => l.includes(ARTIST_ROYALTIES_ACCESS_HINT));
    expect(advice).toBeDefined();
    expect(advice).not.toContain('UNAUTHORIZED');

    const asJson = await run(['--json', ...argv], { clientCfg });
    expect(asJson.code).toBe(1);
    const parsed = JSON.parse(asJson.stdout) as { error: Record<string, unknown> };
    expect(parsed.error.code).toBe('UNAUTHORIZED');
    expect(parsed.error.suggestion).toBe(ARTIST_ROYALTIES_ACCESS_HINT);
    expect(readdirSync(d)).toEqual([]);
  });
});

describe('artist-royalties download-statement', () => {
  it('download-statement writes the PDF with an authenticated raw GET', async () => {
    const d = mkdtempSync(join(dir, 'pdf-ok-'));
    const out = join(d, 'statement.pdf');
    const r = await runReal(
      ['--json', ...ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out)],
      { env: ENV, fetch: () => pdf(PDF_BYTES) },
    );
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0].url).toBe(`${API}${PDF_PATH}`);
    expect(r.fetches[0].init.method).toBe('GET');
    expect(header(r.fetches[0].init, 'Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    expect(readFileSync(out, 'utf8')).toBe(PDF_BYTES);
    expect(readdirSync(d)).toEqual(['statement.pdf']);
    const printed = JSON.parse(r.stdout) as { saved_to: string; bytes: number };
    expect(realpathSync(printed.saved_to)).toBe(realpathSync(out));
    expect(printed.bytes).toBe(Buffer.byteLength(PDF_BYTES));
    expect(r.stdout).not.toContain(TEST_TOKEN);
    expect(r.stderr).not.toContain(TEST_TOKEN);
  });

  it('never overwrites without --force', async () => {
    const d = mkdtempSync(join(dir, 'pdf-exists-'));
    const out = join(d, 'statement.pdf');
    writeFileSync(out, 'old statement');
    const r = await run(ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out), {
      clientCfg: { rawResponse: () => pdf(PDF_BYTES) },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('FILE_EXISTS');
    expect(readFileSync(out, 'utf8')).toBe('old statement');
    expect(readdirSync(d)).toEqual(['statement.pdf']);
  });

  it('a relative --out is refused before any call', async () => {
    const r = await run(
      ar('download-statement', ACCOUNT, '--period', MONTH, '--out', 'statement.pdf'),
      { clientCfg: { rawResponse: () => pdf(PDF_BYTES) } },
    );
    expect(r.code).not.toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.stderr).not.toContain('unknown command');
    expect(r.stderr).toContain('absolute');
  });

  it('an HTTP error is a structured error (exit 1)', async () => {
    const d = mkdtempSync(join(dir, 'pdf-404-'));
    const out = join(d, 'statement.pdf');
    const clientCfg = {
      rawResponse: () => json({ message: 'No statement for that period.' }, 404),
    };
    const argv = ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out);
    const human = await run(argv, { clientCfg });
    expect(human.code).toBe(1);
    expect(human.calls[0]).toEqual({ method: 'getRaw', args: [PDF_PATH, undefined] });
    expect(human.stderr).toContain('NOT_FOUND: No statement for that period.');
    const asJson = await run(['--json', ...argv], { clientCfg });
    expect(asJson.code).toBe(1);
    const parsed = JSON.parse(asJson.stdout) as { error: Record<string, unknown> };
    expect(parsed.error.code).toBe('NOT_FOUND');
    expect(readdirSync(d)).toEqual([]);
  });

  /** Answers that must never be published as the statement. */
  const failures: Array<[string, () => Response]> = [
    ['a 204', () => pdf(null, 'application/pdf', 204)],
    ['zero bytes', () => pdf('')],
    ['text/html', () => pdf(PDF_BYTES, 'text/html')],
    ['application/pdfx', () => pdf(PDF_BYTES, 'application/pdfx')],
    ['HTML labelled application/pdf', () => pdf('<html><body>Sign in</body></html>')],
    [
      'a body that fails midway',
      () =>
        pdf(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('%PDF-1.7\npartial'));
              controller.error(new Error('connection reset mid-stream'));
            },
          }),
        ),
    ],
  ];

  it('with --force, an existing file survives every failure', async () => {
    for (const [name, response] of failures) {
      const d = mkdtempSync(join(dir, 'pdf-force-fail-'));
      const out = join(d, 'statement.pdf');
      writeFileSync(out, 'old statement');
      const r = await run(
        ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out, '--force'),
        { clientCfg: { rawResponse: response } },
      );
      expect(r.code, name).toBe(1);
      expect(readFileSync(out, 'utf8'), name).toBe('old statement');
      expect(readdirSync(d), name).toEqual(['statement.pdf']);
    }
  });

  it('without --force, the same failures write nothing', async () => {
    for (const [name, response] of failures) {
      const d = mkdtempSync(join(dir, 'pdf-fail-'));
      const out = join(d, 'statement.pdf');
      const r = await run(ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out), {
        clientCfg: { rawResponse: response },
      });
      expect(r.code, name).toBe(1);
      expect(r.calls[0]?.method, name).toBe('getRaw');
      expect(readdirSync(d), name).toEqual([]);
    }
  });

  it('with --force, a PDF that ends after its signature replaces nothing', async () => {
    const d = mkdtempSync(join(dir, 'pdf-short-'));
    const out = join(d, 'statement.pdf');
    writeFileSync(out, 'old statement');
    const r = await run(
      ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out, '--force'),
      { clientCfg: { rawResponse: () => pdf('%PDF-') } },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(readFileSync(out, 'utf8')).toBe('old statement');
    expect(readdirSync(d)).toEqual(['statement.pdf']);
  });

  it('with --force, a real PDF replaces the file', async () => {
    const d = mkdtempSync(join(dir, 'pdf-replace-'));
    const out = join(d, 'statement.pdf');
    writeFileSync(out, 'old statement');
    const r = await run(
      ar('download-statement', ACCOUNT, '--period', MONTH, '--out', out, '--force'),
      { clientCfg: { rawResponse: () => pdf(PDF_BYTES, 'application/pdf; charset=binary') } },
    );
    expect(r.code).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(PDF_BYTES);
    expect(readdirSync(d)).toEqual(['statement.pdf']);
  });
});

describe('artist-royalties expense writes', () => {
  const CREATE = ['create-expense', '--date', '2026-01-02', '--category', 'Expense'];
  const created = (data: unknown): ExchangeReply => ({ result: { data }, status: 201 });

  it('create-expense sends the typed fields and the given key', async () => {
    const r = await run(
      ar(
        ...CREATE,
        '--amount',
        '100.50',
        '--account',
        ACCOUNT,
        '--split',
        '50',
        '--description',
        'Mixing',
        '--idempotency-key',
        KEY,
      ),
      {
        clientCfg: {
          exchange: () => created({ ...EXPENSE, amount: 100.5, artist_split_percentage: 50 }),
        },
      },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].method).toBe('exchange');
    expect(r.calls[0].args[0]).toBe('POST');
    expect(r.calls[0].args[1]).toBe(EXPENSES_PATH);
    const opts = exchangeOpts(r);
    expect(opts.idempotency).toBe(true);
    expect(opts.idempotencyKey).toBe(KEY);
    expect(opts.body).toStrictEqual({
      date: '2026-01-02',
      category: 'Expense',
      amount: 100.5,
      account_id: ACCOUNT,
      artist_split_percentage: 50,
      description: 'Mixing',
    });
    expect(r.stdout).toContain('E0041');

    const onRelease = await run(
      ar(...CREATE, '--amount', '20', '--release', RELEASE, '--idempotency-key', KEY),
      { clientCfg: { exchange: () => created({ ...RELEASE_EXPENSE, amount: 20 }) } },
    );
    expect(onRelease.code).toBe(0);
    expect(exchangeOpts(onRelease).body).toStrictEqual({
      date: '2026-01-02',
      category: 'Expense',
      amount: 20,
      release_id: RELEASE,
    });
  });

  it('create-expense without --idempotency-key prints its key before the request', async () => {
    let stderrAtRequest: string | undefined;
    const r = await runReal(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      env: ENV,
      fetch: (_url, _init, io) => {
        stderrAtRequest = io.stderr.text;
        return json(EXPENSE, 201);
      },
    });
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0].init.method).toBe('POST');
    const printed = /^idempotency key: ([A-Za-z0-9_-]{8,128})/m.exec(stderrAtRequest ?? '');
    expect(printed).not.toBeNull();
    expect(header(r.fetches[0].init, 'Idempotency-Key')).toBe(printed?.[1]);

    // The request leaves and nothing comes back: the key is already on stderr.
    const lost = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: {
        exchange: () => {
          throw new Error('connection dropped after send');
        },
      },
    });
    expect(lost.code).not.toBe(0);
    expect(writes(lost)).toBe(1);
    const sentKey = exchangeOpts(lost).idempotencyKey as string;
    expect(sentKey).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(lost.stderr).toMatch(new RegExp(`^idempotency key: ${sentKey}`, 'm'));
    const outcome = lost.stderr.split('\n').find((l) => l.startsWith('UNKNOWN_OUTCOME'));
    expect(outcome).toBeDefined();
    expect(outcome).toContain('labelgrid artist-royalties expenses');
    const text = String(outcome);
    expect(text.indexOf('same idempotency key')).toBeGreaterThan(
      text.indexOf('labelgrid artist-royalties expenses'),
    );
    expect(text).not.toContain('creates it once');
  });

  it('create-expense tells a lost create to search every page, not only uncommitted', async () => {
    const r = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: {
        exchange: () => ({
          result: { error: { code: 'NETWORK_ERROR', message: 'x', status: 0 } },
          status: 0,
        }),
      },
    });
    expect(r.code).toBe(1);
    const keyLine = r.stderr.split('\n').find((l) => l.startsWith('idempotency key:'));
    expect(keyLine).toBeDefined();
    expect(keyLine).toContain('every page');
    expect(keyLine).not.toContain('--status uncommitted');
  });

  it('create-expense sends nothing until the key is on stderr', async () => {
    let shown = false;
    const late = new Buf();
    late.write = (chunk: string, done?: (err?: Error | null) => void): boolean => {
      late.chunks.push(chunk);
      setTimeout(() => {
        shown = true;
        done?.();
      }, 20);
      return false;
    };
    let shownAtRequest: boolean | undefined;
    const r = await runReal(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      env: ENV,
      stderr: late,
      fetch: () => {
        shownAtRequest = shown;
        return json(EXPENSE, 201);
      },
    });
    expect(r.code).toBe(0);
    expect(shownAtRequest).toBe(true);

    const broken = new Buf();
    broken.write = (chunk: string, done?: (err?: Error | null) => void): boolean => {
      broken.chunks.push(chunk);
      if (chunk.startsWith('idempotency key:')) done?.(new Error('EPIPE'));
      else done?.();
      return false;
    };
    const refused = await runReal(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      env: ENV,
      stderr: broken,
      fetch: () => json(EXPENSE, 201),
    });
    expect(refused.fetches).toHaveLength(0);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('KEY_NOT_SHOWN');
  });

  it('create-expense sends nothing when its key would be masked in the output', async () => {
    const r = await runReal(
      ar(
        ...CREATE,
        '--amount',
        '100',
        '--account',
        ACCOUNT,
        '--idempotency-key',
        `key-${TEST_TOKEN}`,
      ),
      { env: ENV, fetch: () => json(EXPENSE, 201) },
    );
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('KEY_NOT_SHOWN');
    expect(r.stderr).not.toContain(TEST_TOKEN);
    expect(r.stderr).toContain('if an earlier request was made with this key');
    expect(r.stderr).toContain('every page');
  });

  it('create-expense sends nothing when the token overlaps the end of its key', async () => {
    const r = await runReal(
      ar(...CREATE, '--amount', '100', '--account', ACCOUNT, '--idempotency-key', TEST_TOKEN),
      {
        env: { ...ENV, LABELGRID_API_TOKEN: `${TEST_TOKEN}.` },
        fetch: () => json(EXPENSE, 201),
      },
    );
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('KEY_NOT_SHOWN');
  });

  it('create-expense sends nothing when its key is a --token value the env token outranks', async () => {
    const flag = 'flag-credential-02';
    const r = await runReal(
      ar(
        ...CREATE,
        '--amount',
        '100',
        '--account',
        ACCOUNT,
        '--token',
        flag,
        '--idempotency-key',
        flag,
      ),
      { env: ENV, fetch: () => json(EXPENSE, 201) },
    );
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('KEY_NOT_SHOWN');
    expect(r.stderr).not.toContain(flag);
  });

  it('with two tokens held, the key shown is the key sent', async () => {
    const key = 'expense-key-000001';
    const r = await runReal(
      ar(
        ...CREATE,
        '--amount',
        '100',
        '--account',
        ACCOUNT,
        '--token',
        'flag-credential-02',
        '--idempotency-key',
        key,
      ),
      { env: ENV, fetch: () => json(EXPENSE, 201) },
    );
    expect(r.fetches).toHaveLength(1);
    expect(header(r.fetches[0].init, 'Idempotency-Key')).toBe(key);
    expect(r.stderr).toContain(`idempotency key: ${key}. `);
  });

  it('create-expense ties the retry window to the first request with the key', async () => {
    const r = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: {
        exchange: () => ({
          result: { error: { code: 'NETWORK_ERROR', message: 'x', status: 0 } },
          status: 0,
        }),
      },
    });
    expect(r.code).toBe(1);
    const lines = r.stderr.split('\n');
    const keyLine = lines.find((l) => l.startsWith('idempotency key:'));
    const outcome = lines.find((l) => l.startsWith('UNKNOWN_OUTCOME'));
    expect(keyLine).toContain(
      'If the outcome is unclear, look for the expense with `labelgrid artist-royalties expenses` (every page; without --status) first; when it is not listed and the first request made with this key was under 24 hours ago, send the same create again with this --idempotency-key and the same flags and token.',
    );
    expect(outcome).toContain(
      'the first request made with this idempotency key was under 24 hours ago, send the same create again',
    );
    expect(String(outcome).indexOf('same idempotency key')).toBeGreaterThan(
      String(outcome).indexOf('labelgrid artist-royalties expenses'),
    );
    expect(outcome).not.toContain('creates it once');
    expect(keyLine).toContain('every page');
  });

  it(
    'create-expense gives up and sends nothing when stderr never confirms the key',
    {
      timeout: 2000,
    },
    async () => {
      const quiet = new Buf();
      quiet.write = (chunk: string): boolean => {
        quiet.chunks.push(chunk);
        return true;
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const running = runReal(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
          env: ENV,
          stderr: quiet,
          fetch: () => json(EXPENSE, 201),
        });
        for (let i = 0; i < 1000 && !quiet.text.includes('idempotency key:'); i++) await turns(1);
        expect(quiet.text).toContain('idempotency key:');
        await vi.advanceTimersByTimeAsync(WRITE_ACK_TIMEOUT_MS);
        const r = await running;
        expect(r.fetches).toHaveLength(0);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('idempotency key:');
        expect(r.stderr).toContain('KEY_NOT_SHOWN');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('create-expense reports KEY_NOT_SHOWN when the stderr stream fails', async () => {
    const stderr = new FailingKeyStream();
    const r = await runReal(['--json', ...ar(...CREATE, '--amount', '100', '--account', ACCOUNT)], {
      env: ENV,
      stderr,
      fetch: () => json(EXPENSE, 201),
    });
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).error.code).toBe('KEY_NOT_SHOWN');
    expect(stderr.listenersAtKey).toBeGreaterThanOrEqual(1);
    await turns(2);
    expect(stderr.listenerCount('error')).toBe(0);
  });

  it('create-expense ends with exit 1 when stderr cannot be written at all', async () => {
    for (const asJson of [true, false]) {
      const stderr = new Buf();
      stderr.write = (): boolean => {
        throw new Error('EIO');
      };
      const argv = ar(...CREATE, '--amount', '100', '--account', ACCOUNT);
      const r = await runReal(asJson ? ['--json', ...argv] : argv, {
        env: ENV,
        stderr,
        fetch: () => json(EXPENSE, 201),
      });
      expect(r.fetches).toHaveLength(0);
      expect(r.code).toBe(1);
      if (asJson) expect(JSON.parse(r.stdout).error.code).toBe('KEY_NOT_SHOWN');
    }
  });

  it('create-expense prints a receipt for a marked replay', async () => {
    const r = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: {
        exchange: () => ({ result: { data: null, replayUnavailable: true }, status: 201 }),
      },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('record_unavailable');
  });

  it('create-expense marks an ordinary replay', async () => {
    const r = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: { exchange: () => ({ ...created(EXPENSE), replayed: true }) },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('replayed');
    expect(r.stdout).toContain('E0041');
  });

  it('create-expense fails with UNKNOWN_OUTCOME (exit 1) on a success without an id', async () => {
    const r = await run(ar(...CREATE, '--amount', '100', '--account', ACCOUNT), {
      clientCfg: { exchange: () => created({ ok: true }) },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNKNOWN_OUTCOME');
  });

  it('create-expense without --account or --release is a usage error', async () => {
    expectUsage(await run(ar(...CREATE, '--amount', '100')), '--account');
  });

  it('create-expense refuses an unknown --category', async () => {
    expectUsage(
      await run(
        ar(
          'create-expense',
          '--date',
          '2026-01-02',
          '--category',
          'Snacks',
          '--amount',
          '5',
          '--account',
          ACCOUNT,
        ),
      ),
      '--category',
    );
  });

  it('create-expense refuses a malformed --amount', async () => {
    for (const amount of ['', 'abc', '0x10', '1e3', '10.005', '0']) {
      expectUsage(await run(ar(...CREATE, '--amount', amount, '--account', ACCOUNT)), '--amount');
    }
  });

  it('create-expense refuses a --split outside 0 to 100', async () => {
    for (const split of ['-1', '101', 'abc']) {
      expectUsage(
        await run(ar(...CREATE, '--amount', '5', '--account', ACCOUNT, '--split', split)),
        '--split',
      );
    }
  });

  it('create-expense refuses an empty or spaced --release', async () => {
    for (const release of ['', 'a b']) {
      expectUsage(await run(ar(...CREATE, '--amount', '5', '--release', release)), '--release');
    }
  });

  it('create-expense refuses a --date with a time', async () => {
    expectUsage(
      await run(
        ar(
          'create-expense',
          '--date',
          '2026-01-01T10:00:00',
          '--category',
          'Expense',
          '--amount',
          '5',
          '--account',
          ACCOUNT,
        ),
      ),
      '--date',
    );
  });

  it('create-expense refuses a malformed --idempotency-key', async () => {
    for (const key of ['short', 'has spaces in it', 'x'.repeat(129)]) {
      expectUsage(
        await run(ar(...CREATE, '--amount', '5', '--account', ACCOUNT, '--idempotency-key', key)),
        '--idempotency-key',
      );
    }
  });

  it('create-expense sends a negative amount for an Adjustment', async () => {
    const r = await run(
      ar(
        'create-expense',
        '--date',
        '2026-01-02',
        '--category',
        'Adjustment',
        '--amount',
        '-5',
        '--account',
        ACCOUNT,
      ),
      {
        clientCfg: { exchange: () => created({ ...EXPENSE, category: 'Adjustment', amount: -5 }) },
      },
    );
    expect(r.code).toBe(0);
    expect(exchangeOpts(r).body).toMatchObject({ category: 'Adjustment', amount: -5 });
  });

  it('update-expense sends only the flags given', async () => {
    const r = await run(
      ar('update-expense', String(EXPENSE_ID), '--amount', '250.5', '--description', 'Mixed again'),
      {
        clientCfg: {
          resultFor: (method, path) =>
            method === 'patch' && path === EXPENSE_PATH
              ? { data: { ...EXPENSE, amount: 250.5, description: 'Mixed again' } }
              : undefined,
        },
      },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].args[0]).toBe('PATCH');
    expect(r.calls[0].args[1]).toBe(EXPENSE_PATH);
    expect(exchangeOpts(r).body).toStrictEqual({ amount: 250.5, description: 'Mixed again' });
  });

  it('update-expense: with no flag it is a usage error naming commit-expense', async () => {
    expectUsage(await run(ar('update-expense', String(EXPENSE_ID))), 'commit-expense');
  });

  it('update-expense: it has no --commit option', async () => {
    expectUsage(await run(ar('update-expense', String(EXPENSE_ID), '--commit')), '--commit');
    expectUsage(
      await run(ar('update-expense', String(EXPENSE_ID), '--amount', '5', '--commit')),
      '--commit',
    );
    const control = await run(ar('update-expense', String(EXPENSE_ID), '--amount', '5'), {
      clientCfg: { result: { data: { ...EXPENSE, amount: 5 } } },
    });
    expect(control.code).toBe(0);
    expect(exchangeOpts(control).body).toStrictEqual({ amount: 5 });
  });

  it("update-expense: --release '' makes no call", async () => {
    expectUsage(await run(ar('update-expense', String(EXPENSE_ID), '--release', '')), '--release');
  });

  it('update-expense --release R1 --clear-account sends account_id null', async () => {
    const r = await run(
      ar('update-expense', String(EXPENSE_ID), '--release', 'R1', '--clear-account'),
      {
        clientCfg: {
          result: {
            data: { ...EXPENSE, account_id: null, account: null, release_id: 'R1', release: null },
          },
        },
      },
    );
    expect(r.code).toBe(0);
    expect(exchangeOpts(r).body).toStrictEqual({ release_id: 'R1', account_id: null });
  });

  it('update-expense --clear-account on a response that shows only the id is UNKNOWN_OUTCOME', async () => {
    const r = await run(ar('update-expense', String(EXPENSE_ID), '--clear-account'), {
      clientCfg: { result: { data: { id: EXPENSE_ID } } },
    });
    expect(writes(r)).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNKNOWN_OUTCOME');
  });

  it('update-expense --clear-split and --clear-description send null', async () => {
    const split = await run(ar('update-expense', String(EXPENSE_ID), '--clear-split'), {
      clientCfg: { result: { data: { ...EXPENSE, artist_split_percentage: null } } },
    });
    expect(split.code).toBe(0);
    expect(exchangeOpts(split).body).toStrictEqual({ artist_split_percentage: null });

    const description = await run(ar('update-expense', String(EXPENSE_ID), '--clear-description'), {
      clientCfg: { result: { data: { ...EXPENSE, description: null } } },
    });
    expect(description.code).toBe(0);
    expect(exchangeOpts(description).body).toStrictEqual({ description: null });

    expectUsage(
      await run(ar('update-expense', String(EXPENSE_ID), '--split', '5', '--clear-split')),
      '--clear-split',
    );
    expectUsage(
      await run(
        ar('update-expense', String(EXPENSE_ID), '--description', 'x', '--clear-description'),
      ),
      '--clear-description',
    );
  });

  it('update-expense: --account with --clear-account is a usage error', async () => {
    expectUsage(
      await run(ar('update-expense', String(EXPENSE_ID), '--account', ACCOUNT, '--clear-account')),
      '--clear-account',
    );
  });

  it('update-expense fails when the response does not show the change', async () => {
    const unchanged = await run(ar('update-expense', String(EXPENSE_ID), '--amount', '250'), {
      clientCfg: { result: { data: EXPENSE } },
    });
    expect(unchanged.code).toBe(1);
    expect(writes(unchanged)).toBe(1);
    expect(unchanged.stderr).toContain('UNKNOWN_OUTCOME');

    const otherId = await run(ar('update-expense', String(EXPENSE_ID), '--amount', '250'), {
      clientCfg: { result: { data: { ...EXPENSE, id: OTHER_EXPENSE_ID, amount: 250 } } },
    });
    expect(otherId.code).toBe(1);
    expect(otherId.stderr).toContain('UNKNOWN_OUTCOME');
  });

  it('delete-expense is confirm-gated', async () => {
    const declined = await run(ar('delete-expense', String(EXPENSE_ID)), { answer: '' });
    expect(declined.code).toBe(1);
    expect(declined.calls).toEqual([]);
    expect(declined.stderr).toContain('Type y to confirm');
    expect(declined.stderr).not.toContain('unknown command');

    const confirmed = await run(ar('delete-expense', String(EXPENSE_ID)), { answer: 'y' });
    expect(confirmed.code).toBe(0);
    expect(confirmed.calls).toHaveLength(1);
    expect(confirmed.calls[0].args.slice(0, 2)).toEqual(['DELETE', EXPENSE_PATH]);

    const yes = await run(ar('delete-expense', String(EXPENSE_ID), '--yes'));
    expect(yes.code).toBe(0);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0].method).toBe('exchange');
    expect(yes.calls[0].args.slice(0, 2)).toEqual(['DELETE', EXPENSE_PATH]);
  });

  it('delete-expense: a 200 with a body is UNKNOWN_OUTCOME (exit 1)', async () => {
    const r = await run(ar('delete-expense', String(EXPENSE_ID), '--yes'), {
      clientCfg: { exchange: () => ({ result: { data: EXPENSE }, status: 200 }) },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNKNOWN_OUTCOME');
  });

  it('delete-expense: a 202 likewise', async () => {
    const r = await run(ar('delete-expense', String(EXPENSE_ID), '--yes'), {
      clientCfg: { exchange: () => ({ result: { data: { queued: true } }, status: 202 }) },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNKNOWN_OUTCOME');
  });
});

describe('artist-royalties commit-expense', () => {
  const COMMITTED = { data: { ...EXPENSE, committed: true } };

  /** The stderr written before the confirmation question. */
  function beforePrompt(stderr: string): string {
    const at = stderr.indexOf('Type y to confirm');
    expect(at).toBeGreaterThanOrEqual(0);
    return stderr.slice(0, at);
  }

  it('commit-expense is confirm-gated and sends exactly { commit: true }', async () => {
    const declined = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({ data: EXPENSE }, COMMITTED),
    });
    expect(declined.code).toBe(1);
    expect(declined.calls).toHaveLength(1);
    expect(declined.calls[0].args.slice(0, 2)).toEqual(['GET', EXPENSE_PATH]);

    const confirmed = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, COMMITTED),
    });
    expect(confirmed.code).toBe(0);
    // Read, confirm, read again to compare, then commit.
    expect(verbs(confirmed)).toEqual(['GET', 'GET', 'PATCH']);
    expect(confirmed.calls[1].args[1]).toBe(EXPENSE_PATH);
    expect(confirmed.calls[2].args).toStrictEqual([
      'PATCH',
      EXPENSE_PATH,
      { body: { commit: true }, headers: { 'If-Match': ETAG }, redirect: 'manual' },
    ]);

    const yes = await run(ar('commit-expense', String(EXPENSE_ID), '--yes'), {
      stub: commitStub({ data: EXPENSE }, COMMITTED),
    });
    expect(yes.code).toBe(0);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0].method).toBe('exchange');
    expect(yes.calls[0].args).toStrictEqual([
      'PATCH',
      EXPENSE_PATH,
      { body: { commit: true }, redirect: 'manual' },
    ]);
  });

  it('commit-expense is tied to the first read: another tag on the second stops it', async () => {
    const changed = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, COMMITTED, [ETAG, OTHER_ETAG]),
    });
    expect(verbs(changed)).toEqual(['GET', 'GET']);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('PREVIEW_STALE');

    // A weakened or missing second tag is no sign of a change; the first is sent.
    for (const second of [`W/${ETAG}`, undefined]) {
      const same = await run(ar('commit-expense', String(EXPENSE_ID)), {
        answer: 'y',
        stub: commitStub({ data: EXPENSE }, COMMITTED, [ETAG, second]),
      });
      expect(same.code).toBe(0);
      expect(exchangeOpts(same).headers).toEqual({ 'If-Match': ETAG });
    }
  });

  it('commit-expense without an etag on its first read stops before the prompt', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, COMMITTED, [undefined]),
    });
    expect(verbs(r)).toEqual(['GET']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PREVIEW_INCOMPLETE');
    expect(r.stderr).not.toContain('Type y to confirm');
  });

  it('commit-expense refused with a 412 ends with exit 1 after one write', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        { data: EXPENSE },
        { error: { code: 'PRECONDITION_FAILED', message: 'Changed.', status: 412 } },
      ),
    });
    expect(verbs(r)).toEqual(['GET', 'GET', 'PATCH']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PRECONDITION_FAILED');
    expect(r.stderr).toContain('this request wrote nothing');
  });

  it('--if-match is sent as given, and a malformed one or one on a prompted commit is a usage error', async () => {
    const id = String(EXPENSE_ID);
    const commands = [
      ar('update-expense', id, '--amount', '250.5'),
      ar('delete-expense', id, '--yes'),
      ar('commit-expense', id, '--yes'),
    ];
    for (const argv of commands) {
      const sent = await run([...argv, '--if-match', ETAG], {
        clientCfg: {
          exchange: () => ({
            result: { error: { code: 'PRECONDITION_FAILED', message: 'Changed.', status: 412 } },
            status: 412,
          }),
        },
      });
      expect(sent.code).toBe(1);
      expect(sent.calls).toHaveLength(1);
      expect(exchangeOpts(sent).headers).toEqual({ 'If-Match': ETAG });
      for (const bad of ['', '*', ETAG.slice(1, -1), ETAG.replaceAll('"', '\\"')]) {
        expectUsage(await run([...argv, '--if-match', bad]), '--if-match');
      }
    }
    expectUsage(await run(ar('commit-expense', id, '--if-match', ETAG)), '--yes');
  });

  it('an --if-match that another option took, or that is given twice, never sends the write unchecked', async () => {
    const id = String(EXPENSE_ID);
    for (const argv of [
      ar('update-expense', id, '--amount', '250.5'),
      ar('delete-expense', id, '--yes'),
      ar('commit-expense', id, '--yes'),
    ]) {
      // As typed with an empty, unquoted variable: --token $EMPTY --if-match=...
      const taken = await run([...argv, '--token', `--if-match=${ETAG}`]);
      expectUsage(taken, 'Pass --if-match once');
      const twice = await run([...argv, `--if-match=${ETAG}`, `--if-match=${ETAG}`]);
      expectUsage(twice, 'Pass --if-match once');
    }
  });

  it.each([
    ['update-expense', ['--amount', '250.5'], 'PATCH', () => json({ ...EXPENSE, amount: 250.5 })],
    ['delete-expense', ['--yes'], 'DELETE', () => new Response(null, { status: 204 })],
  ] as const)('%s --if-match reaches the request itself', async (command, flags, verb, done) => {
    const r = await runReal(ar(command, String(EXPENSE_ID), ...flags, '--if-match', ETAG), {
      env: ENV,
      fetch: () => done(),
    });
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0].init.method).toBe(verb);
    expect(header(r.fetches[0].init, 'If-Match')).toBe(ETAG);
  });

  it('commit-expense names the terms and the recipient', async () => {
    const onAccount = {
      ...EXPENSE,
      category: 'Mastering',
      amount: 1250.75,
      artist_split_percentage: 25,
    };
    const a = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({ data: onAccount }),
    });
    const shown = beforePrompt(a.stderr);
    const lines = shown.split('\n');
    expect(shown).toContain('2026-01-02');
    expect(shown).toContain('Mastering');
    expect(shown).toContain('1250.75');
    expect(lines.some((l) => /split/i.test(l) && l.includes('25'))).toBe(true);
    expect(shown).toContain(ACCOUNT);
    expect(shown).toContain('Ada');
    expect(shown).toContain('as stored');
    expect(shown).toContain('cannot be undone');
    expect(writes(a)).toBe(0);

    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({ data: RELEASE_EXPENSE }),
    });
    const onRelease = beforePrompt(r.stderr);
    expect(onRelease).toContain('Night Drive');
    expect(onRelease).toContain(RELEASE);
    expect(onRelease).toContain('as they are when the commit is posted');
    expect(onRelease.split('\n').some((l) => /split/i.test(l) && l.includes('not set'))).toBe(true);
    expect(writes(r)).toBe(0);
  });

  it('commit-expense makes no write for a preview that proves too little', async () => {
    const accountMismatch = { ...EXPENSE, account_id: OTHER_ACCOUNT };
    const releaseMismatch = { ...RELEASE_EXPENSE, release_id: OTHER_RELEASE };
    const cases: Array<[string, ApiResult<unknown>]> = [
      ['the read fails', { error: { code: 'NOT_FOUND', message: 'Not found.', status: 404 } }],
      ['another id', { data: { ...EXPENSE, id: OTHER_EXPENSE_ID } }],
      ['committed missing', { data: without(EXPENSE, 'committed') }],
      ['committed: true', { data: { ...EXPENSE, committed: true } }],
      ['no date', { data: without(EXPENSE, 'date') }],
      ['an unknown category', { data: { ...EXPENSE, category: 'Snacks' } }],
      ['a non-numeric amount', { data: { ...EXPENSE, amount: 'abc' } }],
      ['split absent', { data: without(EXPENSE, 'artist_split_percentage') }],
      [
        'no account and no release',
        { data: { ...EXPENSE, account_id: null, account: null, release_id: null, release: null } },
      ],
      ['account_id differs from the account', { data: accountMismatch }],
      ['release_id differs from the release', { data: releaseMismatch }],
      [
        'an account_id with no account object',
        { data: { ...RELEASE_EXPENSE, account_id: ACCOUNT, account: null } },
      ],
      ['account_id absent on a release expense', { data: without(RELEASE_EXPENSE, 'account_id') }],
      ['an account that is not an object', { data: { ...RELEASE_EXPENSE, account: 'x' } }],
    ];
    for (const [name, preview] of cases) {
      const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
        answer: 'y',
        stub: commitStub(preview, COMMITTED),
      });
      expect(verbs(r)[0], name).toBe('GET');
      expect(writes(r), name).toBe(0);
      expect(r.code, name).toBe(1);
    }

    // An explicit null split is a known term, not a missing one.
    const nullSplit = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, COMMITTED),
    });
    expect(nullSplit.code).toBe(0);
    expect(writes(nullSplit)).toBe(1);
  });

  it('commit-expense makes no write when release_id is not the string its release names', async () => {
    const done = (x: Record<string, unknown>) => ({ data: { ...x, committed: true } });
    const bad = [
      { ...RELEASE_EXPENSE, release_id: [RELEASE] },
      {
        ...RELEASE_EXPENSE,
        release_id: 123,
        release: { id: 9, public_id: '123', title: 'Night Drive' },
      },
    ];
    for (const record of bad) {
      const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
        answer: 'y',
        stub: commitStub({ data: record }, done(record)),
      });
      expect(verbs(r)).toEqual(['GET']);
      expect(writes(r)).toBe(0);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('PREVIEW_INCOMPLETE');
      expect(r.stderr).toContain('a release_id that matches its release');
    }

    const good = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: RELEASE_EXPENSE }, done(RELEASE_EXPENSE)),
    });
    expect(writes(good)).toBe(1);
    expect(good.code).toBe(0);

    const second = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        [{ data: RELEASE_EXPENSE }, { data: { ...RELEASE_EXPENSE, release_id: [RELEASE] } }],
        done(RELEASE_EXPENSE),
      ),
    });
    expect(verbs(second)).toEqual(['GET', 'GET']);
    expect(writes(second)).toBe(0);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('PREVIEW_INCOMPLETE');
  });

  it('commit-expense says when a preview read shows the expense committed', async () => {
    const line = `ALREADY_COMMITTED: Expense ${EXPENSE_ID} is already committed; this command sent no commit.`;
    const already = { data: { ...EXPENSE, committed: true } };
    const cases: Array<[string[], ApiResult<unknown> | Array<ApiResult<unknown>>]> = [
      [ar('commit-expense', String(EXPENSE_ID)), already],
      [ar('commit-expense', String(EXPENSE_ID)), [{ data: EXPENSE }, already]],
      [['--json', ...ar('commit-expense', String(EXPENSE_ID))], already],
    ];
    for (const [argv, reads] of cases) {
      const r = await run(argv, { answer: 'y', stub: commitStub(reads, COMMITTED) });
      expect(writes(r)).toBe(0);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(line);
      expect(r.stderr).not.toContain('PREVIEW_INCOMPLETE');
      if (argv[0] === '--json') expect(JSON.parse(r.stdout).error.code).toBe('ALREADY_COMMITTED');
    }

    const other = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: { ...EXPENSE, id: OTHER_EXPENSE_ID, committed: true } }, COMMITTED),
    });
    expect(other.stderr).toContain('PREVIEW_INCOMPLETE');
    expect(other.stderr).not.toContain('ALREADY_COMMITTED');

    const yes = await run(ar('commit-expense', String(EXPENSE_ID), '--yes'), {
      clientCfg: {
        exchange: () => ({
          result: {
            error: { code: 'VALIDATION_FAILED', message: 'Already committed.', status: 422 },
          },
          status: 422,
        }),
      },
    });
    expect(yes.calls.map((c) => c.method)).toEqual(['exchange']);
    expect(yes.stderr).toContain('VALIDATION_FAILED');
    expect(yes.stderr).not.toContain('ALREADY_COMMITTED');
    expect(yes.code).toBe(1);
  });

  it('commit-expense shows API text escaped', async () => {
    const title = 'A\nB\x1b[31mC\u202eD';
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({
        data: { ...RELEASE_EXPENSE, release: { id: 9, public_id: RELEASE, title } },
      }),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Type y to confirm');
    expect(r.stderr).toContain('A\\x0aB\\x1b[31mC\\u{202e}D');
    // No raw control, format or separator character other than the line breaks.
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(r.stderr.replaceAll('\n', ''))).toBe(false);
    const lines = r.stderr.split('\n');
    const titleLine = lines.find((l) => l.includes('A\\x0aB'));
    expect(titleLine).toBeDefined();
    expect(lines.some((l) => l.startsWith('B'))).toBe(false);
    for (const term of ['2026-01-02', 'Expense', '100']) {
      expect(titleLine).not.toContain(term);
      expect(lines.some((l) => l.includes(term) && l !== titleLine)).toBe(true);
    }
    expect(writes(r)).toBe(0);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['an amount', '987654', { ...EXPENSE, amount: 987654, ledger_amount: -987654 }],
    [
      'the artist name',
      'Ada Lovelace-0001',
      {
        ...EXPENSE,
        account: { account_number: ACCOUNT, artist: { id: 5, name: 'Ada Lovelace-0001' } },
      },
    ],
    [
      'the title of the release paid',
      'Night Drive-0001',
      {
        ...RELEASE_EXPENSE,
        release: { id: 9, public_id: RELEASE, title: 'Live: Night Drive-0001' },
      },
    ],
    [
      'the title of the release on an account expense',
      'Night Drive-0001',
      {
        ...EXPENSE,
        release_id: RELEASE,
        release: { id: 9, public_id: RELEASE, title: 'Live: Night Drive-0001' },
      },
    ],
    ['the fixed text of the prompt', 'cannot be undone', { ...EXPENSE }],
  ])(
    'commit-expense commits nothing when a term it would show is masked: %s',
    async (_what, token, data) => {
      const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
        env: { LABELGRID_API_TOKEN: token },
        answer: 'y',
        stub: commitStub({ data }, { data: { ...data, committed: true } }),
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('PREVIEW_INCOMPLETE');
      expect(r.stderr).toContain('The term is masked in every output while this token is in use.');
      expect(r.stderr).not.toContain('Type y to confirm');
      expect(r.stderr).not.toContain(token);
      expect(writes(r)).toBe(0);
      expect(verbs(r)).toEqual(['GET']);
    },
  );

  it('commit-expense shows the release of an account expense in its preview', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'n',
      stub: commitStub({
        data: {
          ...EXPENSE,
          release_id: RELEASE,
          release: { id: 9, public_id: RELEASE, title: 'Live: Night Drive' },
        },
      }),
    });
    expect(r.stderr).toContain(`release: Live: Night Drive (${RELEASE})`);
    expect(writes(r)).toBe(0);
  });

  it.each(['released', 'rejected', 'never'] as const)(
    'commit-expense reads the answer only after stderr confirms the terms: %s',
    async (outcome) => {
      type Done = (err?: Error | null) => void;
      let held: Done | undefined;
      const stderr = new Buf();
      stderr.write = (chunk: string, done?: Done): boolean => {
        stderr.chunks.push(chunk);
        if (chunk.startsWith(`expense ${EXPENSE_ID}\n`)) held = done;
        else done?.();
        return true;
      };
      const readLine = vi.fn(async () => 'y');
      let patches = 0;
      let ifMatch: string | null = null;
      const start = () =>
        runReal(ar('commit-expense', String(EXPENSE_ID)), {
          env: ENV,
          stderr,
          readLine,
          fetch: (_url, init) => {
            if (init.method !== 'PATCH') return json(EXPENSE, 200, ETAG);
            patches++;
            ifMatch = header(init, 'If-Match');
            return json({ ...EXPENSE, committed: true });
          },
        });
      const expectWaiting = (): void => {
        expect(patches).toBe(0);
        expect(readLine).not.toHaveBeenCalled();
      };
      let r: Awaited<ReturnType<typeof start>>;
      if (outcome === 'never') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const running = start();
          for (let i = 0; i < 1000 && held === undefined; i++) await turns(1);
          expect(held).toBeDefined();
          expectWaiting();
          await vi.advanceTimersByTimeAsync(WRITE_ACK_TIMEOUT_MS);
          r = await running;
        } finally {
          vi.useRealTimers();
        }
      } else {
        const running = start();
        expect(await waitFor(() => held !== undefined)).toBe(true);
        expectWaiting();
        held?.(outcome === 'rejected' ? new Error('EPIPE') : undefined);
        r = await running;
      }
      if (outcome === 'released') {
        expect(r.code).toBe(0);
        expect(patches).toBe(1);
        expect(ifMatch).toBe(ETAG);
      } else {
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('PREVIEW_INCOMPLETE');
        expect(patches).toBe(0);
      }
    },
  );

  it('a preview term that is an object holding a token with a quote stops the commit before the prompt', async () => {
    const token = 'tok"quote\\back-123456';
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      env: { LABELGRID_API_TOKEN: token },
      answer: 'y',
      stub: commitStub({
        data: {
          ...RELEASE_EXPENSE,
          release: { id: 9, public_id: RELEASE, title: { en: `Live at ${token}` } },
        },
      }),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PREVIEW_INCOMPLETE');
    expect(r.stderr).not.toContain('Type y to confirm');
    expect(r.stderr).not.toContain('back-123456');
    expect(writes(r)).toBe(0);
  });

  it('commit-expense shows an escaped artist name on an account expense', async () => {
    const name = 'A\nB\x1b[31mC\u202eD';
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({
        data: { ...EXPENSE, account: { account_number: ACCOUNT, artist: { id: 5, name } } },
      }),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Type y to confirm');
    expect(r.stderr).toContain('A\\x0aB\\x1b[31mC\\u{202e}D');
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(r.stderr.replaceAll('\n', ''))).toBe(false);
    expect(r.stderr.split('\n').some((l) => l.startsWith('B'))).toBe(false);
    expect(writes(r)).toBe(0);
  });

  /** The stderr line that names a changed field and both of its values. */
  function changedLine(stderr: string, field: string, was: string, now: string) {
    return stderr
      .split('\n')
      .find((l) => l.includes(`${field} changed`) && l.includes(was) && l.includes(now));
  }

  it('commit-expense commits nothing when the expense changed after the preview', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub([{ data: EXPENSE }, { data: { ...EXPENSE, amount: 500 } }], {
        data: { ...EXPENSE, committed: true, amount: 500 },
      }),
    });
    expect(writes(r)).toBe(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PREVIEW_STALE');
    expect(changedLine(r.stderr, 'amount', '100', '500')).toBeDefined();
  });

  it('commit-expense commits nothing when the account changed after the preview', async () => {
    const otherAccount = {
      ...EXPENSE,
      account_id: OTHER_ACCOUNT,
      account: { account_number: OTHER_ACCOUNT, artist: { id: 6, name: 'Bea' } },
    };
    const toOther = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub([{ data: EXPENSE }, { data: otherAccount }], COMMITTED),
    });
    expect(writes(toOther)).toBe(0);
    expect(toOther.code).toBe(1);
    expect(toOther.stderr).toContain('PREVIEW_STALE');
    expect(changedLine(toOther.stderr, 'account_id', ACCOUNT, OTHER_ACCOUNT)).toBeDefined();

    const toRelease = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub([{ data: EXPENSE }, { data: RELEASE_EXPENSE }], COMMITTED),
    });
    expect(writes(toRelease)).toBe(0);
    expect(toRelease.code).toBe(1);
    expect(toRelease.stderr).toContain('PREVIEW_STALE');
    expect(changedLine(toRelease.stderr, 'account_id', ACCOUNT, 'not set')).toBeDefined();
  });

  it('commit-expense fails when the committed record differs from the preview', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, { data: { ...EXPENSE, committed: true, amount: 500 } }),
    });
    expect(writes(r)).toBe(1);
    expect(r.code).toBe(1);
    expect(changedLine(r.stderr, 'amount', '100', '500')).toBeDefined();
    expect(r.stderr).toContain(
      `COMMITTED_WITH_CHANGES: expense ${EXPENSE_ID} is committed; its terms differ from the preview.`,
    );
  });

  it('commit-expense reports a committed record whose account and account_id disagree', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        { data: RELEASE_EXPENSE },
        {
          data: {
            ...RELEASE_EXPENSE,
            committed: true,
            account: { account_number: ACCOUNT, artist: { id: 5, name: 'Ada' } },
          },
        },
      ),
    });
    expect(writes(r)).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `COMMITTED_UNVERIFIED: expense ${EXPENSE_ID} is committed; its record does not show an account_id that matches its account`,
    );
    expect(r.stderr).toContain(`labelgrid artist-royalties expense ${EXPENSE_ID}`);
    expect(r.stderr).not.toContain('COMMITTED_WITH_CHANGES');
    expect(r.stdout).toContain('committed: true');
  });

  it('commit-expense reports a committed record that omits the split', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        { data: EXPENSE },
        { data: without({ ...EXPENSE, committed: true }, 'artist_split_percentage') },
      ),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('COMMITTED_UNVERIFIED');
    expect(r.stderr).toContain('a split percentage or an explicit null');
  });

  it('commit-expense --json prints one error object when the committed record differs', async () => {
    const r = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, { data: { ...EXPENSE, committed: true, amount: 500 } }),
    });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out)).toEqual(['error']);
    expect(out.error.code).toBe('COMMITTED_WITH_CHANGES');
    expect(out.error.status).toBe(0);
    expect(out.error.details.committed).toBe(true);
    expect(out.error.details.changed).toEqual(['amount']);
    expect(out.error.details).not.toHaveProperty('unverified');
    expect(out.error.details.expense.id).toBe(EXPENSE_ID);
    expect(out.error.details.expense.amount).toBe(500);
    expect(r.stderr).toContain(
      `COMMITTED_WITH_CHANGES: expense ${EXPENSE_ID} is committed; its terms differ from the preview.`,
    );
  });

  it('commit-expense --json prints one error object when the committed record cannot be checked', async () => {
    const r = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub(
        { data: RELEASE_EXPENSE },
        {
          data: {
            ...RELEASE_EXPENSE,
            committed: true,
            account: { account_number: ACCOUNT, artist: { id: 5, name: 'Ada' } },
          },
        },
      ),
    });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.error.code).toBe('COMMITTED_UNVERIFIED');
    expect(out.error.details.committed).toBe(true);
    expect(out.error.details.unverified).toBe('an account_id that matches its account');
    expect(out.error.details.expense.id).toBe(EXPENSE_ID);
    expect(out.error.details).not.toHaveProperty('changed');
  });

  it('commit-expense --json prints the committed record when nothing differs', async () => {
    const r = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, COMMITTED),
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(COMMITTED.data);
    expect(verbs(r)).toEqual(['GET', 'GET', 'PATCH']);
  });

  it('commit-expense commits a release expense whose record matches the preview', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        { data: RELEASE_EXPENSE },
        { data: { ...RELEASE_EXPENSE, committed: true } },
      ),
    });
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('COMMITTED_UNVERIFIED');
    expect(r.stderr).not.toContain('COMMITTED_WITH_CHANGES');
  });

  it('commit-expense prints the committed record before the first line about a change, outside --json', async () => {
    let stdout: Buf | undefined;
    let stdoutAtChange: string | undefined;
    const stderr = new Buf();
    const write = stderr.write.bind(stderr);
    stderr.write = (chunk: string, done?: (err?: Error | null) => void): boolean => {
      if (
        stdoutAtChange === undefined &&
        chunk.includes('changed between the preview and the commit')
      ) {
        stdoutAtChange = stdout?.text ?? '';
      }
      return write(chunk, done);
    };
    const r = await runReal(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      env: ENV,
      stderr,
      fetch: (_url, init, io) => {
        stdout = io.stdout;
        return init.method === 'PATCH'
          ? json({ ...EXPENSE, committed: true, amount: 500 })
          : json(EXPENSE, 200, ETAG);
      },
    });
    expect(r.code).toBe(1);
    expect(stdoutAtChange).toContain('amount: 500');
    expect(r.stderr).toContain(
      `COMMITTED_WITH_CHANGES: expense ${EXPENSE_ID} is committed; its terms differ from the preview.`,
    );
  });

  it('commit-expense commits nothing when only the sign of the ledger amount changed after the preview', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        [{ data: { ...EXPENSE, ledger_amount: 100 } }, { data: EXPENSE }],
        COMMITTED,
      ),
    });
    expect(writes(r)).toBe(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('PREVIEW_STALE');
    expect(changedLine(r.stderr, 'ledger_amount', '100', '-100')).toBeDefined();
  });

  it('commit-expense reports a committed record whose ledger amount changed sign', async () => {
    const r = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub({ data: { ...EXPENSE, ledger_amount: 100 } }, COMMITTED),
    });
    expect(writes(r)).toBe(1);
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.error.code).toBe('COMMITTED_WITH_CHANGES');
    expect(out.error.details.changed).toEqual(['ledger_amount']);
  });

  it('commit-expense shows the ledger amount and needs it in the preview', async () => {
    const shown = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: '',
      stub: commitStub({ data: EXPENSE }),
    });
    expect(beforePrompt(shown.stderr).split('\n')).toContain('ledger amount: -100');
    expect(writes(shown)).toBe(0);

    const missing = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: without(EXPENSE, 'ledger_amount') }, COMMITTED),
    });
    expect(writes(missing)).toBe(0);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('PREVIEW_INCOMPLETE');
    expect(missing.stderr).toContain('a numeric ledger_amount');
  });

  it('commit-expense stops or reports when the artist of the account changed', async () => {
    const other = {
      ...EXPENSE,
      account: { account_number: ACCOUNT, artist: { id: 6, name: 'Bea' } },
    };
    const stale = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub([{ data: EXPENSE }, { data: other }], COMMITTED),
    });
    expect(writes(stale)).toBe(0);
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain('PREVIEW_STALE');
    expect(stale.stderr).toContain('the recipient changed after the preview.');

    const committed = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, { data: { ...other, committed: true } }),
    });
    expect(writes(committed)).toBe(1);
    expect(committed.code).toBe(1);
    const out = JSON.parse(committed.stdout);
    expect(out.error.code).toBe('COMMITTED_WITH_CHANGES');
    expect(out.error.details.changed).toEqual(['recipient']);
    expect(committed.stderr).toContain('the recipient changed between the preview and the commit.');
  });

  it('commit-expense --yes sends one request and prints the record without comparing it', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID), '--yes'), {
      stub: commitStub(
        { data: RELEASE_EXPENSE },
        {
          data: {
            ...RELEASE_EXPENSE,
            committed: true,
            account: { account_number: ACCOUNT, artist: { id: 5, name: 'Ada' } },
          },
        },
      ),
    });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.method)).toEqual(['exchange']);
    expect(r.stdout).toContain('committed: true');
    expect(r.stderr).not.toContain('COMMITTED_UNVERIFIED');
    expect(r.stderr).not.toContain('COMMITTED_WITH_CHANGES');
  });

  it('commit-expense names a changed term when the committed record also omits one', async () => {
    const committed = {
      data: without({ ...EXPENSE, committed: true, amount: 500 }, 'artist_split_percentage'),
    };
    const plain = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, committed),
    });
    expect(writes(plain)).toBe(1);
    expect(plain.code).toBe(1);
    expect(changedLine(plain.stderr, 'amount', '100', '500')).toBeDefined();
    expect(plain.stderr).toContain('COMMITTED_WITH_CHANGES');
    expect(plain.stderr).toContain('a split percentage or an explicit null');
    expect(plain.stderr).not.toContain('COMMITTED_UNVERIFIED');

    const asJson = await run(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      stub: commitStub({ data: EXPENSE }, committed),
    });
    const out = JSON.parse(asJson.stdout);
    expect(out.error.details.changed).toEqual(['amount']);
    expect(out.error.details.unverified).toBe('a split percentage or an explicit null');
  });

  it('commit-expense checks the release of an expense that has an account', async () => {
    const shown = { id: 9, public_id: RELEASE, title: 'Night Drive' };
    const preview = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: { ...EXPENSE, release: shown } }, COMMITTED),
    });
    expect(writes(preview)).toBe(0);
    expect(preview.code).toBe(1);
    expect(preview.stderr).toContain('PREVIEW_INCOMPLETE');
    expect(preview.stderr).toContain('a release_id that matches its release');

    const committed = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub(
        { data: EXPENSE },
        { data: { ...without(EXPENSE, 'release_id'), committed: true, release: shown } },
      ),
    });
    expect(writes(committed)).toBe(1);
    expect(committed.code).toBe(1);
    expect(committed.stderr).toContain('COMMITTED_UNVERIFIED');
    expect(committed.stderr).toContain('a release_id that matches its release');
  });

  it('commit-expense commits an expense that has an account and a release', async () => {
    const both = {
      ...EXPENSE,
      release_id: RELEASE,
      release: { id: 9, public_id: RELEASE, title: 'Night Drive' },
    };
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      stub: commitStub({ data: both }, { data: { ...both, committed: true } }),
    });
    expect(r.code).toBe(0);
    expect(writes(r)).toBe(1);
    const shown = beforePrompt(r.stderr);
    expect(shown).toContain(`account: ${ACCOUNT}`);
    expect(shown).not.toContain('split among the artists');
  });

  it('commit-expense --json still prints its error object when stderr fails after the commit', async () => {
    const stderr = new Buf();
    const write = stderr.write.bind(stderr);
    stderr.write = (chunk: string, done?: (err?: Error | null) => void): boolean => {
      if (chunk.includes('changed between the preview and the commit')) throw new Error('EIO');
      return write(chunk, done);
    };
    const r = await runReal(['--json', ...ar('commit-expense', String(EXPENSE_ID))], {
      answer: 'y',
      env: ENV,
      stderr,
      fetch: (_url, init) =>
        init.method === 'PATCH'
          ? json({ ...EXPENSE, committed: true, amount: 500 })
          : json(EXPENSE, 200, ETAG),
    });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out)).toEqual(['error']);
    expect(out.error.code).toBe('COMMITTED_WITH_CHANGES');
    expect(out.error.details.changed).toEqual(['amount']);
    expect(r.fetches.filter((f) => f.init.method === 'PATCH')).toHaveLength(1);
  });

  it('commit-expense reports a change to an amount the held token masks', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID)), {
      answer: 'y',
      env: { LABELGRID_API_TOKEN: '987654' },
      stub: commitStub(
        { data: { ...EXPENSE } },
        { data: { ...EXPENSE, committed: true, amount: 1987654, ledger_amount: -1987654 } },
      ),
    });
    expect(writes(r)).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('COMMITTED_WITH_CHANGES');
    expect(r.stderr).toContain('amount changed between the preview and the commit');
    expect(r.stderr).not.toContain('987654');
  });

  it('commit-expense --yes prints API text escaped', async () => {
    const description = 'A\nB\x1b[31mC\u202eD';
    const r = await run(ar('commit-expense', String(EXPENSE_ID), '--yes'), {
      stub: commitStub({ data: EXPENSE }, { data: { ...EXPENSE, committed: true, description } }),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('A\\x0aB\\x1b[31mC\\u{202e}D');
    expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(r.stdout.replaceAll('\n', ''))).toBe(false);
  });

  it('commit-expense with a lost response fails with UNKNOWN_OUTCOME and says to read the expense', async () => {
    const r = await run(ar('commit-expense', String(EXPENSE_ID), '--yes'), {
      clientCfg: {
        exchange: () => ({
          result: { error: { code: 'NETWORK_ERROR', message: 'x', status: 0 } },
          status: 0,
        }),
      },
    });
    expect(r.code).toBe(1);
    expect(writes(r)).toBe(1);
    expect(r.stderr).toContain('UNKNOWN_OUTCOME');
    expect(r.stderr).toContain(`labelgrid artist-royalties expense ${EXPENSE_ID}`);
  });
});
