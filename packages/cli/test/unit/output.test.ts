import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { CommanderError } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WRITE_ACK_TIMEOUT_MS, writeAndWait } from '../../src/output.js';
import { buildProgram, knownTokens, runCli } from '../../src/program.js';
import { VERSION } from '../../src/version.js';
import { Buf, TEST_TOKEN, makeStubClient, memoryStore, run } from '../helpers.js';

const secret = 'tok-secret-value-123456';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lets the event loop turn `n` times. */
async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The outcome of `p`, or 'still waiting' when a real 1000 ms timer ends first. */
async function raced(p: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const waiting = new Promise((resolve) => {
    timer = setTimeout(() => resolve('still waiting'), 1000);
  });
  try {
    return await Promise.race([
      p.then(
        () => 'resolved',
        (err: unknown) => err,
      ),
      waiting,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Records whether `p` is still pending, resolved or rejected. */
function track(p: Promise<unknown>): { state: string; error?: unknown } {
  const t: { state: string; error?: unknown } = { state: 'pending' };
  p.then(
    () => {
      t.state = 'resolved';
    },
    (err: unknown) => {
      t.state = 'rejected';
      t.error = err;
    },
  );
  return t;
}

type Done = (err?: Error | null) => void;

/** An event-emitting sink whose write is the function given. */
function emitterSink(write: (chunk: string, done?: Done) => unknown) {
  const sink = new EventEmitter() as EventEmitter & { write: typeof write };
  sink.write = write;
  return sink;
}

describe('writeAndWait', () => {
  it('resolves once the sink calls back', async () => {
    const buf = new Buf();
    await expect(writeAndWait(buf, 'x\n')).resolves.toBeUndefined();
    expect(buf.text).toBe('x\n');
    const late = {
      write: (_chunk: string, done?: Done) => {
        setTimeout(() => done?.(), 20);
        return false;
      },
    };
    await expect(writeAndWait(late, 'x\n')).resolves.toBeUndefined();
  });

  it("rejects with the sink's error", async () => {
    const sink = { write: (_chunk: string, done?: Done) => done?.(new Error('EPIPE')) };
    await expect(writeAndWait(sink, 'x\n')).rejects.toThrow('EPIPE');
  });

  it('rejects when write throws', async () => {
    const sink = {
      write: () => {
        throw new Error('EIO');
      },
    };
    await expect(writeAndWait(sink, 'x\n')).rejects.toThrow('EIO');
  });

  it('gives up on a sink that never calls back', async () => {
    const chunks: string[] = [];
    const silent = {
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
    };
    const outcome = await raced(writeAndWait(silent, 'x\n', 20));
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/did not report/);
    expect(chunks).toEqual(['x\n']);
  });

  it('waits WRITE_ACK_TIMEOUT_MS by default', async () => {
    expect(WRITE_ACK_TIMEOUT_MS).toBe(5000);
    vi.useFakeTimers();
    const silent = { write: () => true };
    const t = track(writeAndWait(silent, 'x\n'));
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state).toBe('rejected');
  });

  it('the wait holds the process with a referenced timer', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const silent = { write: () => true };
    const settled = writeAndWait(silent, 'x\n', 50).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    const at = spy.mock.calls.findIndex((call) => call[1] === 50);
    expect(at).toBeGreaterThanOrEqual(0);
    const timer = spy.mock.results[at]?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(true);
    expect(await settled).toBeInstanceOf(Error);
  });

  it('a stream that fails calls back first and emits error after, and both are handled', async () => {
    const stream = new Writable({
      decodeStrings: false,
      write(_chunk, _enc, done) {
        done(new Error('EPIPE'));
      },
    });
    const order: string[] = [];
    let atEvent: number | undefined;
    const write = stream.write.bind(stream);
    stream.write = ((chunk: string, done?: Done) =>
      write(chunk, (err) => {
        order.push('callback');
        done?.(err);
      })) as typeof stream.write;
    const emit = stream.emit.bind(stream);
    stream.emit = ((event: string | symbol, ...args: unknown[]) => {
      if (event === 'error') {
        order.push('event');
        atEvent = stream.listenerCount('error');
        if (atEvent === 0) return false;
      }
      return emit(event, ...args);
    }) as typeof stream.emit;

    await expect(writeAndWait(stream, 'x\n', 1000)).rejects.toThrow('EPIPE');
    await turns(2);
    expect(order).toEqual(['callback', 'event']);
    expect(atEvent).toBeGreaterThanOrEqual(1);
    expect(stream.listenerCount('error')).toBe(0);
  });

  it('an error event before any callback rejects the wait', async () => {
    let unheard = false;
    const sink = emitterSink(() => {
      setTimeout(() => {
        if (sink.listenerCount('error') > 0) sink.emit('error', new Error('gone'));
        else unheard = true;
      }, 5);
      return true;
    });
    const outcome = await raced(writeAndWait(sink, 'x\n', 1000));
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('gone');
    expect(unheard).toBe(false);
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('leaves no timer and no listener after a good write', async () => {
    vi.useFakeTimers();
    const sink = emitterSink((_chunk, done) => {
      done?.();
      return true;
    });
    await writeAndWait(sink, 'x\n');
    expect(vi.getTimerCount()).toBe(0);
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('failures on one sink leave no listener behind', async () => {
    let kept: Done | undefined;
    let mode: 'keep' | 'throw' | 'fail' = 'keep';
    const sink = emitterSink((_chunk, done) => {
      if (mode === 'keep') {
        kept = done;
        return true;
      }
      if (mode === 'throw') throw new Error('EIO');
      done?.(new Error('EPIPE'));
      return false;
    });

    const first = writeAndWait(sink, 'x\n', 20);
    const firstOutcome = await raced(first);
    expect(firstOutcome).toBeInstanceOf(Error);
    await turns(2);
    // The timed-out write is still outstanding: its listener stays.
    expect(sink.listenerCount('error')).toBe(1);

    mode = 'throw';
    await expect(writeAndWait(sink, 'x\n', 1000)).rejects.toThrow('EIO');
    await turns(2);
    expect(sink.listenerCount('error')).toBe(1);

    mode = 'fail';
    await expect(writeAndWait(sink, 'x\n', 1000)).rejects.toThrow('EPIPE');
    await turns(2);
    expect(sink.listenerCount('error')).toBe(1);

    expect(() => kept?.()).not.toThrow();
    expect(() => kept?.(new Error('late'))).not.toThrow();
    await turns(2);
    expect(sink.listenerCount('error')).toBe(0);
    await expect(first).rejects.toBe(firstOutcome);
  });

  it('keeps the error listener until a timed-out write calls back', async () => {
    let held: Done | undefined;
    const sink = emitterSink((_chunk, done) => {
      held = done;
      return true;
    });
    const outcome = await raced(writeAndWait(sink, 'x\n', 20));
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/did not report/);
    await turns(2);
    expect(sink.listenerCount('error')).toBe(1);

    held?.(new Error('EPIPE'));
    const atEmit = sink.listenerCount('error');
    let heard = false;
    expect(() => {
      heard = sink.emit('error', new Error('EPIPE'));
    }).not.toThrow();
    expect(atEmit).toBe(1);
    expect(heard).toBe(true);
    await turns(1);
    expect(sink.listenerCount('error')).toBe(0);

    expect(await raced(writeAndWait(sink, 'x\n', 20))).toBeInstanceOf(Error);
    expect(sink.listenerCount('error')).toBe(1);
    held?.();
    expect(sink.listenerCount('error')).toBe(1);
    await turns(1);
    expect(sink.listenerCount('error')).toBe(0);
  });

  it('a confirmation is accepted however long the write took', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sink = {
      write: (_chunk: string, done?: Done) => {
        vi.setSystemTime(Date.now() + 6000);
        done?.();
        return true;
      },
    };
    await expect(writeAndWait(sink, 'x\n')).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('exit codes', () => {
  it('success is 0', async () => {
    expect((await run(['auth', 'whoami'])).code).toBe(0);
  });

  it('an API error is 1', async () => {
    const r = await run(['auth', 'whoami'], {
      clientCfg: { result: { error: { code: 'NOT_FOUND', message: 'nope', status: 404 } } },
    });
    expect(r.code).toBe(1);
  });

  it('an unknown command is a usage error (2)', async () => {
    expect((await run(['frobnicate'])).code).toBe(2);
  });

  it('a missing required option is a usage error (2)', async () => {
    expect((await run(['catalog', 'search'])).code).toBe(2);
  });

  it('--version prints the package version and exits 0', async () => {
    const r = await run(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(VERSION);
  });

  it('--help exits 0', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('labelgrid');
  });

  it('help and version do not read the token store, and a usage error reads it once', async () => {
    let loads = 0;
    const store = {
      ...memoryStore(),
      load(): string | null {
        loads += 1;
        return null;
      },
    };
    expect((await run(['--version'], { store })).code).toBe(0);
    expect((await run(['--help'], { store })).code).toBe(0);
    expect((await run(['auth', '--help'], { store })).code).toBe(0);
    expect(loads).toBe(0);
    expect((await run(['frobnicate'], { store })).code).toBe(2);
    expect(loads).toBe(1);
  });
});

describe('output modes', () => {
  const payload = {
    data: [
      { id: 1, name: 'Alpha', status: 'live' },
      { id: 2, name: 'Beta', status: 'draft' },
    ],
    meta: { total: 2 },
  };

  it('--json prints the raw API response to stdout', async () => {
    const r = await run(['webhook', 'list', '--json'], {
      clientCfg: { result: { data: payload } },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(payload);
  });

  it('global flags also work before the subcommand', async () => {
    const r = await run(['--json', 'webhook', 'list'], {
      clientCfg: { result: { data: payload } },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(payload);
  });

  it('the default human view renders a table for list payloads', async () => {
    const r = await run(['webhook', 'list'], { clientCfg: { result: { data: payload } } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('id');
    expect(r.stdout).toContain('name');
    expect(r.stdout).toContain('Alpha');
    expect(r.stdout).toContain('Beta');
    expect(r.stdout).toContain('total=2');
  });

  it('an error prints one line `code: message` to stderr', async () => {
    const r = await run(['auth', 'whoami'], {
      clientCfg: {
        result: { error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded.', status: 429 } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('RATE_LIMITED: Rate limit exceeded.');
    expect(r.stdout).toBe('');
  });

  it('an error under --json also emits the error JSON on stdout', async () => {
    const r = await run(['auth', 'whoami', '--json'], {
      clientCfg: {
        result: { error: { code: 'FORBIDDEN', message: 'Forbidden.', status: 403 } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('FORBIDDEN: Forbidden.');
    expect(JSON.parse(r.stdout)).toEqual({
      error: { code: 'FORBIDDEN', message: 'Forbidden.', status: 403 },
    });
  });
});

describe('token redaction', () => {
  it('a token echoed in an API error message never reaches stdout/stderr', async () => {
    const r = await run(['auth', 'whoami', '--json'], {
      clientCfg: {
        result: {
          error: {
            code: 'TOKEN_INVALID',
            message: `The token ${TEST_TOKEN} was rejected.`,
            status: 401,
          },
        },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stdout).not.toContain(TEST_TOKEN);
    expect(r.stderr).not.toContain(TEST_TOKEN);
    expect(r.stderr).toContain('***REDACTED***');
  });

  it('a token echoed in a success payload is scrubbed from both output modes', async () => {
    const stub = makeStubClient({ result: { data: { echoed: TEST_TOKEN, ok: true } } });
    const json = await run(['auth', 'whoami', '--json'], { stub });
    expect(json.stdout).not.toContain(TEST_TOKEN);
    expect(json.stdout).toContain('***REDACTED***');

    const human = await run(['auth', 'whoami'], { stub });
    expect(human.stdout).not.toContain(TEST_TOKEN);
    expect(human.stdout).toContain('***REDACTED***');
  });

  it('a --token value the env token outranks is masked in the output', async () => {
    const flag = 'flag-credential-02';
    const argv = ['auth', 'whoami', '--json', '--token', flag];
    const env = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const data = await run(argv, { env, clientCfg: { result: { data: { echoed: flag } } } });
    expect(data.stdout).not.toContain(flag);
    expect(data.stderr).not.toContain(flag);
    const error = await run(argv, {
      env,
      clientCfg: {
        result: { error: { code: 'VALIDATION_FAILED', message: `bad ${flag}`, status: 422 } },
      },
    });
    expect(error.code).toBe(1);
    expect(error.stdout).not.toContain(flag);
    expect(error.stderr).not.toContain(flag);
  });

  it('a token with a quote is absent from the parsed --json output and from a nested value in the table view', async () => {
    const token = 'tok"quote\\back-123456';
    const env = { LABELGRID_API_TOKEN: token };
    const clientCfg = { result: { data: { echoed: token, nested: { inner: token } } } };
    const json = await run(['auth', 'whoami', '--json'], { env, clientCfg });
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      echoed: '***REDACTED***',
      nested: { inner: '***REDACTED***' },
    });
    const human = await run(['auth', 'whoami'], { env, clientCfg });
    expect(human.code).toBe(0);
    expect(human.stdout).not.toContain('back-123456');
  });

  it('a numeric token leaves --json output valid JSON', async () => {
    const r = await run(['auth', 'whoami', '--json'], {
      env: { LABELGRID_API_TOKEN: '987654' },
      clientCfg: { result: { data: { id: 987654, name: 'n' } } },
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ id: '***REDACTED***', name: 'n' });
  });

  it('a whitespace-only env token masks nothing', async () => {
    const payload = {
      data: [
        { id: 1, name: 'A', status: 'live' },
        { id: 2, name: 'Alphabetical', status: 'draft' },
      ],
      meta: { total: 2 },
    };
    const clientCfg = { result: { data: payload } };
    const blank = await run(['webhook', 'list'], {
      env: { LABELGRID_API_TOKEN: '   ' },
      store: memoryStore(TEST_TOKEN),
      clientCfg,
    });
    const plain = await run(['webhook', 'list'], {
      env: {},
      store: memoryStore(TEST_TOKEN),
      clientCfg,
    });
    expect(blank.code).toBe(0);
    expect(blank.stdout).toContain('A    ');
    expect(blank.stdout).toBe(plain.stdout);
    expect(blank.stdout).not.toContain('REDACTED');
  });
});

describe('a program built directly', () => {
  const secret = 'flag-credential-02';

  function program() {
    const stdout = new Buf();
    const stderr = new Buf();
    const built = buildProgram({
      env: { LABELGRID_API_TOKEN: TEST_TOKEN },
      stdout,
      stderr,
      tokenStore: memoryStore(),
    });
    return { built, stderr };
  }

  async function rejection(p: Promise<unknown>): Promise<CommanderError> {
    const outcome = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(CommanderError);
    return outcome as CommanderError;
  }

  it('a parse masks a --token value in the usage error it prints and in the error it rejects with', async () => {
    const { built, stderr } = program();
    const err = await rejection(
      built.parseAsync(['artist-royalties', 'account', secret, '--token', secret], {
        from: 'user',
      }),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(secret);
  });

  it('a parse of a node argv masks a --token value the same way', async () => {
    const { built, stderr } = program();
    const err = await rejection(
      built.parseAsync([
        'node',
        'labelgrid',
        'artist-royalties',
        'account',
        secret,
        '--token',
        secret,
      ]),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(secret);
  });

  it('a parse with no argument reads process.argv', async () => {
    const saved = process.argv;
    process.argv = ['node', 'labelgrid', 'artist-royalties', 'account', secret, '--token', secret];
    try {
      const { built, stderr } = program();
      const err = await rejection(built.parseAsync());
      expect(err.exitCode).toBe(1);
      expect(err.message).not.toContain(secret);
      expect(stderr.text).not.toContain(secret);
    } finally {
      process.argv = saved;
    }
  });

  it("a second parse still masks the first parse's token", async () => {
    const first = 'first-credential-01';
    const { built, stderr } = program();
    await built.parseAsync(['auth', 'logout', '--token', first], { from: 'user' });
    const err = await rejection(
      built.parseAsync(['artist-royalties', 'account', first, '--token', secret], {
        from: 'user',
      }),
    );
    expect(err.message).not.toContain(first);
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(first);
    expect(stderr.text).not.toContain(secret);
  });

  function programOn(env: NodeJS.ProcessEnv) {
    const stdout = new Buf();
    const stderr = new Buf();
    const built = buildProgram({ env, stdout, stderr, tokenStore: memoryStore() });
    return { built, stderr };
  }

  it('a parse masks an env token that was set after the program was built', async () => {
    const asyncEnv: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const viaAsync = programOn(asyncEnv);
    asyncEnv.LABELGRID_API_TOKEN = secret;
    const err = await rejection(
      viaAsync.built.parseAsync(['auth', 'whoami', `--${secret}`], { from: 'user' }),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).not.toContain(secret);
    expect(viaAsync.stderr.text).not.toContain(secret);

    const syncEnv: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const viaSync = programOn(syncEnv);
    syncEnv.LABELGRID_API_TOKEN = secret;
    let thrown: unknown;
    try {
      viaSync.built.parse(['auth', 'whoami', `--${secret}`], { from: 'user' });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CommanderError);
    expect((thrown as CommanderError).exitCode).toBe(1);
    expect((thrown as CommanderError).message).not.toContain(secret);
    expect(viaSync.stderr.text).not.toContain(secret);
  });

  it('a usage error after the command resolved its token masks an env token a pre-action listener set', async () => {
    const env: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const { built, stderr } = programOn(env);
    built.hook('preAction', async () => {
      await Promise.resolve();
      env.LABELGRID_API_TOKEN = secret;
    });
    const err = await rejection(
      built.parseAsync(['catalog', 'search', '--type', secret], { from: 'user' }),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(secret);
  });

  it('a usage error before the command resolved its token masks an env token a pre-action listener set', async () => {
    const env: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const { built, stderr } = programOn(env);
    built.hook('preAction', async () => {
      await Promise.resolve();
      env.LABELGRID_API_TOKEN = secret;
    });
    const err = await rejection(
      built.parseAsync(
        ['review', 'upload-document', '--release', '55', '--file', 'x.pdf', '--type', secret],
        { from: 'user' },
      ),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).toContain('Invalid --type');
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(secret);
  });

  it('an unknown option masks an env token a pre-subcommand listener set', async () => {
    const env: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const { built, stderr } = programOn(env);
    built.hook('preSubcommand', async () => {
      env.LABELGRID_API_TOKEN = secret;
    });
    const err = await rejection(
      built.parseAsync(['auth', 'whoami', `--${secret}`], { from: 'user' }),
    );
    expect(err.exitCode).toBe(1);
    expect(err.message).toContain('unknown option');
    expect(err.message).not.toContain(secret);
    expect(stderr.text).not.toContain(secret);
  });
});

describe('unexpected-error output is scrubbed', () => {
  it('redacts the resolved token from an unexpected error message', async () => {
    const r = await run(['auth', 'whoami'], {
      env: { LABELGRID_API_TOKEN: TEST_TOKEN },
      createClient: () => {
        throw new Error(`connection to ${TEST_TOKEN} refused`);
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNEXPECTED_ERROR:');
    expect(r.stderr).toContain('[redacted]');
    expect(r.stderr).not.toContain(TEST_TOKEN);
  });

  it('keeps only the sanitized first line of a child-process-style error', async () => {
    const r = await run(['auth', 'whoami'], {
      env: { LABELGRID_API_TOKEN: TEST_TOKEN },
      createClient: () => {
        throw new Error(
          `Command failed: security add-generic-password -w ${TEST_TOKEN}\nextra stderr line`,
        );
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNEXPECTED_ERROR: Command failed: security');
    // The argv (with the token) and trailing stderr are dropped.
    expect(r.stderr).not.toContain('add-generic-password');
    expect(r.stderr).not.toContain('extra stderr line');
    expect(r.stderr).not.toContain(TEST_TOKEN);
  });

  it('a token with a line break leaves no part of itself in the error line', async () => {
    const token = 'tok-first-part\nsecond-part-123456';
    const r = await run(['auth', 'whoami'], {
      env: { LABELGRID_API_TOKEN: token },
      createClient: () => {
        throw new Error(`refused for ${token}`);
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNEXPECTED_ERROR:');
    expect(r.stderr).not.toContain('tok-first-part');
  });

  it('the env token is still masked when the environment changed while the command ran', async () => {
    const env: NodeJS.ProcessEnv = { LABELGRID_API_TOKEN: TEST_TOKEN };
    const { client } = makeStubClient();
    const r = await run(['auth', 'whoami'], {
      env,
      createClient: () =>
        ({
          ...client,
          get: async () => {
            Reflect.deleteProperty(env, 'LABELGRID_API_TOKEN');
            throw new Error(`refused for ${TEST_TOKEN}`);
          },
        }) as typeof client,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNEXPECTED_ERROR:');
    expect(r.stderr).not.toContain(TEST_TOKEN);
  });

  it('redacts a --token value from an unexpected error message', async () => {
    for (const given of [secret, ` ${secret} `]) {
      const r = await run(['auth', 'whoami', '--token', given], {
        env: {},
        createClient: () => {
          throw new Error(`connection to ${secret} refused`);
        },
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('UNEXPECTED_ERROR:');
      expect(r.stderr).toContain('[redacted]');
      expect(r.stderr).not.toContain(secret);
    }
  });

  it('reports an error instead of rejecting when the token store cannot be read', async () => {
    const store = {
      ...memoryStore(),
      load(): string | null {
        throw new Error(`store unreadable near ${secret}`);
      },
    };
    const a = await run(['auth', 'whoami', '--token', secret], { env: {}, store });
    expect(a.code).toBe(1);
    expect(a.stderr).toContain('UNEXPECTED_ERROR:');
    expect(a.stderr).not.toContain(secret);

    const b = await run(['frobnicate'], { env: {}, store });
    expect(b.code).toBe(2);
    expect(b.stderr).toContain('frobnicate');
  });

  it('masks the stored token the command used when the store changes afterwards', async () => {
    let loads = 0;
    const store = {
      ...memoryStore(),
      load(): string | null {
        loads += 1;
        return loads === 1 ? secret : null;
      },
    };
    const r = await run(['auth', 'whoami'], {
      env: {},
      store,
      createClient: () => {
        throw new Error(`connection to ${secret} refused`);
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('UNEXPECTED_ERROR:');
    expect(r.stderr).toContain('[redacted]');
    expect(r.stderr).not.toContain(secret);
  });

  it('knownTokens lists every spelling and reads nothing', () => {
    const tokens = knownTokens(
      ['--token', ' a-b ', '--token=c-d', '--token', ''],
      { LABELGRID_API_TOKEN: ' e-f ' },
      ['g-h'],
    );
    for (const value of [' a-b ', 'a-b', 'c-d', ' e-f ', 'e-f', 'g-h']) {
      expect(tokens).toContain(value);
    }
    expect(tokens).not.toContain('');
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('leaves a structured API error unchanged (no [redacted] mask)', async () => {
    const r = await run(['auth', 'whoami'], {
      clientCfg: {
        result: { error: { code: 'NOT_FOUND', message: 'nope', status: 404 } },
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('NOT_FOUND: nope');
    expect(r.stderr).not.toContain('[redacted]');
    expect(r.stderr).not.toContain('UNEXPECTED_ERROR');
  });

  it('an unexpected error ends with exit 1 when stderr cannot be written', async () => {
    const code = runCli(['auth', 'whoami'], {
      env: { LABELGRID_API_TOKEN: TEST_TOKEN },
      stdout: new Buf(),
      stderr: {
        write() {
          throw new Error('EIO');
        },
      },
      tokenStore: memoryStore(),
      createClient: () => {
        throw new Error('boom');
      },
      readLine: async () => '',
      stdinIsTTY: false,
      readSecret: async () => '',
      resendSignal: () => {},
    });
    await expect(code).resolves.toBe(1);
  });
});
