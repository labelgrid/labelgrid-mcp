/**
 * Test harness: runs the REAL command wiring (runCli) against a recording stub
 * core client, an in-memory token store, buffered output sinks and a scripted
 * confirmation line — no live network, no real credential store.
 */

import { type ApiResult, LabelGridClient } from '@labelgrid/core';
import type { CliClient, ClientOpts } from '../src/context.js';
import type { TokenStore } from '../src/credentials.js';
import { runCli } from '../src/program.js';

export const TEST_TOKEN = 'tok-test-value-abc123';

export class Buf {
  chunks: string[] = [];
  write(chunk: string, done?: (err?: Error | null) => void): boolean {
    this.chunks.push(chunk);
    done?.();
    return true;
  }
  get text(): string {
    return this.chunks.join('');
  }
}

export type Call = { method: string; args: unknown[] };

/** What client.exchange answers: the result, the HTTP status, the replay mark and the ETag. */
export type ExchangeReply = {
  result: ApiResult<unknown>;
  status: number;
  replayed?: boolean;
  etag?: string;
};

export type StubCfg = {
  /** The result every JSON-path method returns (default { data: { ok: true } }). */
  result?: ApiResult<unknown>;
  /** Per-call override: return undefined to fall back to `result`. */
  resultFor?: (method: string, path: string) => ApiResult<unknown> | undefined;
  /** Response factory for client.raw (default an empty 200). */
  rawResponse?: (url: string) => Response;
  /**
   * Answers client.exchange; the call is recorded before this runs, so a
   * throw models a request that was sent but never answered. Return
   * undefined to fall back to `resultFor`/`result` (looked up with the
   * lower-cased method) with status 204 for DELETE, 201 for POST, 200
   * otherwise, or the error's own status.
   */
  exchange?: (
    method: string,
    path: string,
    opts?: unknown,
  ) => ExchangeReply | undefined | Promise<ExchangeReply | undefined>;
  /** The ETag of a successful exchange that `exchange` does not answer. */
  etagFor?: (method: string, path: string) => string | undefined;
};

export function makeStubClient(cfg: StubCfg = {}): { client: CliClient; calls: Call[] } {
  const calls: Call[] = [];
  const fallback: ApiResult<unknown> = cfg.result ?? { data: { ok: true } };
  const pick = (method: string, path: string): ApiResult<unknown> =>
    cfg.resultFor?.(method, path) ?? fallback;
  const record = (method: string, args: unknown[]): ApiResult<unknown> => {
    calls.push({ method, args });
    return pick(method, String(args[0]));
  };
  const client = {
    get: async (path: string, query?: Record<string, unknown>) => record('get', [path, query]),
    post: async (path: string, body?: unknown, opts?: unknown) =>
      record('post', [path, body, opts]),
    patch: async (path: string, body?: unknown) => record('patch', [path, body]),
    put: async (path: string, body?: unknown, opts?: unknown) => record('put', [path, body, opts]),
    delete: async (path: string) => record('delete', [path]),
    exchange: async (method: string, path: string, opts?: unknown) => {
      calls.push({ method: 'exchange', args: [method, path, opts] });
      const reply = await cfg.exchange?.(method, path, opts);
      if (reply !== undefined) {
        const { result, status, replayed = false, etag } = reply;
        return { result, status, replayed, ...(etag !== undefined ? { etag } : {}) };
      }
      const result = pick(method.toLowerCase(), path);
      const verb = method.toUpperCase();
      const status =
        'error' in result
          ? result.error.status
          : verb === 'DELETE'
            ? 204
            : verb === 'POST'
              ? 201
              : 200;
      const etag = 'error' in result ? undefined : cfg.etagFor?.(verb, path);
      return { result, status, replayed: false, ...(etag !== undefined ? { etag } : {}) };
    },
    postMultipart: async (
      path: string,
      filePath: string,
      fieldName: string,
      extra?: Record<string, string | string[]>,
      opts?: unknown,
    ) => record('postMultipart', [path, filePath, fieldName, extra, opts]),
    getRaw: async (path: string, query?: Record<string, unknown>) => {
      calls.push({ method: 'getRaw', args: [path, query] });
      const res = cfg.rawResponse?.(path) ?? new Response(null, { status: 200 });
      if (res.ok) return { ok: true as const, res };
      let message = `Request failed with status ${res.status}.`;
      try {
        const body = JSON.parse(await res.text()) as Record<string, unknown>;
        if (typeof body.message === 'string') message = body.message;
      } catch {
        // keep default
      }
      const code =
        res.status === 401
          ? 'TOKEN_INVALID'
          : res.status === 403
            ? 'FORBIDDEN'
            : res.status === 404
              ? 'NOT_FOUND'
              : res.status >= 500
                ? 'SERVER_ERROR'
                : 'ERROR';
      return { ok: false as const, error: { code, message, status: res.status } };
    },
    raw: async (url: string, init: RequestInit) => {
      calls.push({ method: 'raw', args: [url, init] });
      // Real fetch consumes the request body; drain a stream body to completion
      // so an upload's read stream is not left orphaned (an unconsumed stream
      // would open/read after the test's temp files are cleaned up and throw).
      const body = init.body as AsyncIterable<unknown> | null;
      if (
        body != null &&
        typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
      ) {
        for await (const _chunk of body) {
          // discard — only draining
        }
      }
      return cfg.rawResponse?.(url) ?? new Response(null, { status: 200 });
    },
  };
  return { client: client as unknown as CliClient, calls };
}

export function memoryStore(initial: string | null = null): TokenStore & {
  readonly token: string | null;
} {
  let token = initial;
  return {
    save(t: string): string {
      token = t;
      return 'memory store';
    },
    load(): string | null {
      return token;
    },
    clear(): boolean {
      const had = token !== null;
      token = null;
      return had;
    },
    describe(): string {
      return 'memory store';
    },
    get token(): string | null {
      return token;
    },
  };
}

export type RunOpts = {
  env?: NodeJS.ProcessEnv;
  store?: TokenStore;
  /** The line returned by readLine (confirmation prompts / auth login input). */
  answer?: string;
  stub?: { client: CliClient; calls: Call[] };
  clientCfg?: StubCfg;
  /** Whether stdin is treated as an interactive terminal (default false). */
  stdinIsTTY?: boolean;
  /** The hidden-input reader used on the TTY login path. */
  readSecret?: () => Promise<string>;
  /** Overrides client construction (e.g. to throw an unexpected error). */
  createClient?: (opts: ClientOpts) => CliClient;
};

export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
  calls: Call[];
  /** Every createClient invocation (token + baseUrl actually used). */
  clientOpts: ClientOpts[];
  store: TokenStore;
};

export type FetchCall = { url: string; init: RequestInit };

/** What `runReal` needs of a stderr recorder: a sink that keeps the text written. */
export type Recorder = { write: Buf['write']; readonly text: string };

export type RealRunOpts = {
  env?: NodeJS.ProcessEnv;
  /** The confirmation line; ignored when `readLine` is given. */
  answer?: string;
  /** Overrides the confirmation reader (e.g. to change a file mid-prompt). */
  readLine?: () => Promise<string>;
  /** Replaces re-sending a caught signal to the process (default: a recorder). */
  resendSignal?: (signal: NodeJS.Signals) => void;
  /** Replaces the stderr buffer (e.g. one whose write calls back late). */
  stderr?: Recorder;
  /**
   * Answers every request the REAL core client sends. `io` exposes the output
   * buffers so a test can assert what was printed before the request left.
   */
  fetch: (
    url: string,
    init: RequestInit,
    io: { stdout: Buf; stderr: Recorder },
  ) => Response | Promise<Response>;
};

export type RealRunResult = {
  code: number;
  stdout: string;
  stderr: string;
  fetches: FetchCall[];
};

/**
 * Runs the real command wiring against the REAL core client, whose transport
 * is an injected fetch, so headers, multipart parts and options are observed
 * exactly as they would go on the wire.
 */
export async function runReal(argv: string[], opts: RealRunOpts): Promise<RealRunResult> {
  const stdout = new Buf();
  const stderr = opts.stderr ?? new Buf();
  const fetches: FetchCall[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const call = { url, init: init ?? {} };
    fetches.push(call);
    return opts.fetch(url, call.init, { stdout, stderr });
  }) as typeof fetch;
  const code = await runCli(argv, {
    env: opts.env ?? { LABELGRID_API_TOKEN: TEST_TOKEN },
    stdout,
    stderr,
    tokenStore: memoryStore(),
    createClient: (o) =>
      new LabelGridClient({
        baseUrl: o.baseUrl,
        token: o.token,
        version: 'test',
        fetchFn,
      }),
    readLine: opts.readLine ?? (async () => opts.answer ?? ''),
    stdinIsTTY: false,
    readSecret: async () => '',
    // Never signal the test process itself.
    resendSignal: opts.resendSignal ?? (() => {}),
  });
  return { code, stdout: stdout.text, stderr: stderr.text, fetches };
}

export async function run(argv: string[], opts: RunOpts = {}): Promise<RunResult> {
  const stdout = new Buf();
  const stderr = new Buf();
  const stub = opts.stub ?? makeStubClient(opts.clientCfg);
  const store = opts.store ?? memoryStore();
  const clientOpts: ClientOpts[] = [];
  const code = await runCli(argv, {
    env: opts.env ?? { LABELGRID_API_TOKEN: TEST_TOKEN },
    stdout,
    stderr,
    tokenStore: store,
    createClient: (o) => {
      clientOpts.push(o);
      if (opts.createClient !== undefined) return opts.createClient(o);
      return stub.client;
    },
    readLine: async () => opts.answer ?? '',
    // Default to non-TTY so tests never touch the real terminal; opt in per test.
    stdinIsTTY: opts.stdinIsTTY ?? false,
    readSecret: opts.readSecret ?? (async () => opts.answer ?? ''),
    resendSignal: () => {},
  });
  return { code, stdout: stdout.text, stderr: stderr.text, calls: stub.calls, clientOpts, store };
}
