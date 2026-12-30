import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type ApiResult, LabelGridClient } from '@labelgrid/core';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Config, FULL_WRITES_ACK, loadConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
import { accountTools } from '../../src/tools/account.js';
import { allTools } from '../../src/tools/all.js';
import type { ToolDef } from '../../src/tools/types.js';

const TOKEN = 'tok-test-value-abc123';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    baseUrl: 'https://api.example.test/api/public',
    token: TOKEN,
    setupMode: false,
    writes: true,
    fullWrites: false,
    expenseCommits: false,
    toolsets: null,
    ...overrides,
  };
}

const openHarnesses: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (openHarnesses.length > 0) {
    const close = openHarnesses.pop();
    if (close) await close();
  }
  vi.restoreAllMocks();
});

async function connectWithTools(cfg: Config, fetchFn: typeof fetch, tools: ToolDef[]) {
  const apiClient = new LabelGridClient({
    baseUrl: cfg.baseUrl,
    token: cfg.token,
    fetchFn,
    version: '0.0.0-test',
  });
  const server = buildServer(cfg, apiClient, tools);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  openHarnesses.push(async () => await client.close());
  return client;
}

async function connect(cfg: Config, fetchFn: typeof fetch) {
  return connectWithTools(cfg, fetchFn, accountTools);
}

describe('buildServer registration', () => {
  it('always lists get_account and includes revoke_api_token when writes are on', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config({ writes: true }), fetchFn as unknown as typeof fetch);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('get_account');
    expect(names).toContain('revoke_api_token');
  });

  it('hides revoke_api_token when writes are off but still lists get_account', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config({ writes: false }), fetchFn as unknown as typeof fetch);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('get_account');
    expect(names).not.toContain('revoke_api_token');
  });

  it('marks get_account as read-only in its annotations', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config(), fetchFn as unknown as typeof fetch);
    const { tools } = await client.listTools();
    const getAccount = tools.find((t) => t.name === 'get_account');
    expect(getAccount?.annotations?.readOnlyHint).toBe(true);
  });
});

describe('buildServer default connected surface', () => {
  it('exposes EXACTLY 27 tools by default (no webhooks, no full writes)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, allTools());
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toHaveLength(27);
    // Webhooks are default-off; full writes are unarmed.
    expect(names).not.toContain('list_webhooks');
    expect(names).not.toContain('manage_webhook');
    expect(names).not.toContain('distribute_release');
    expect(names).not.toContain('upload_asset');
    // The consolidated families are present.
    expect(names).toContain('get_account');
    expect(names).toContain('search_catalog');
    expect(names).toContain('get_release_review');
    expect(names).toContain('query_financials');
  });

  it('exposes the webhook pair when LABELGRID_TOOLSETS names webhooks', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ toolsets: new Set(['webhooks']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(['list_webhooks', 'manage_webhook']);
  });

  it('lists upload_review_document only when full writes are armed', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {})) as unknown as typeof fetch;
    const env = (extra: Record<string, string> = {}) =>
      loadConfig({
        LABELGRID_API_TOKEN: TOKEN,
        LABELGRID_API_URL: 'https://api.example.test/api/public',
        ...extra,
      });
    const armed = {
      LABELGRID_ENABLE_FULL_WRITES: 'true',
      LABELGRID_FULL_WRITES_ACK: FULL_WRITES_ACK,
    };
    const surfaces: Array<[Config, boolean]> = [
      // The default configuration.
      [env(), false],
      // Read-only wins even over armed full writes.
      [env({ ...armed, LABELGRID_READ_ONLY: 'true' }), false],
      [env({ LABELGRID_TOOLSETS: 'releases' }), false],
      // The full-write configuration.
      [env(armed), true],
      [env({ ...armed, LABELGRID_TOOLSETS: 'releases' }), true],
    ];
    for (const [cfg, listed] of surfaces) {
      const client = await connectWithTools(cfg, fetchFn, allTools());
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names.includes('upload_review_document')).toBe(listed);
      // The read views stay on every surface that has the releases toolset.
      expect(names).toContain('get_release_review');
    }
  });

  it('exposes all 37 tools when every toolset is named and full writes are armed', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({
        fullWrites: true,
        toolsets: new Set([
          'account',
          'reference',
          'catalog',
          'releases',
          'insights',
          'finance',
          'webhooks',
          'distribution',
        ]),
      }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(37);
  });

  it('registers the nine reference resources', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, allTools());
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(9);
    for (const r of resources) {
      expect(r.uri).toMatch(/^labelgrid:\/\/reference\//);
    }
  });
});

describe('buildServer reference resources honor the toolset gate', () => {
  it('registers the nine resources when reference is named explicitly', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ toolsets: new Set(['reference']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(9);
  });

  it('registers no reference resources when an explicit selection omits reference', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ toolsets: new Set(['account']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    // Reference disabled → nothing registered, so the server never advertises
    // the resources capability and resources/list is effectively empty.
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });

  it('setup mode (default toolsets) still registers the nine resources, but inert', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ setupMode: true, token: null, writes: false }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(9);
    // Inert: a read returns NOT_CONNECTED guidance and never touches the network.
    const read = await client.readResource({ uri: 'labelgrid://reference/genres' });
    const body = JSON.parse((read.contents[0] as { text: string }).text) as {
      error?: { code?: string };
    };
    expect(body.error?.code).toBe('NOT_CONNECTED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('setup mode with an explicit selection omitting reference registers no resources', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ setupMode: true, token: null, writes: false, toolsets: new Set(['account']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });
});

describe('get_catalog_item release lookups', () => {
  const publicId = '01AbcDEfghJKMnpqrsTVwxyZ12';
  const release = { id: 42, public_id: publicId, title: 'Night Drive', description: 'Single' };
  const payload = (result: { content: unknown }) =>
    JSON.parse((result.content as Array<{ text: string }>)[0].text);

  it.each([42, publicId, publicId.toLowerCase(), '00000000000000000000000042'])(
    'sends %s unchanged in one GET and keeps both identifiers by default',
    async (id) => {
      const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, release));
      const client = await connectWithTools(config(), fetchFn, allTools());
      const result = await client.callTool({
        name: 'get_catalog_item',
        arguments: { entity: 'release', id },
      });
      expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
        `${config().baseUrl}/releases/${id}`,
        expect.objectContaining({ method: 'GET' }),
      );
      expect(result.isError).toBeFalsy();
      expect(payload(result)).toEqual({
        id: 42,
        public_id: publicId,
        title: release.title,
        _projection: 'concise',
      });
    },
  );

  it('uses the public_id from concise search to fetch a detailed release', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, { data: [release] }))
      .mockResolvedValueOnce(jsonResponse(200, release));
    const client = await connectWithTools(config(), fetchFn, allTools());
    const search = await client.callTool({
      name: 'search_catalog',
      arguments: { entity: 'release' },
    });
    const [row] = payload(search).data;
    expect(row).toEqual({ id: 42, public_id: publicId, title: release.title });
    const detail = await client.callTool({
      name: 'get_catalog_item',
      arguments: { entity: 'release', id: row.public_id, response_format: 'detailed' },
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenLastCalledWith(
      `${config().baseUrl}/releases/${publicId}`,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(detail.isError).toBeFalsy();
    expect(payload(detail)).toEqual(release);
  });

  it.each([
    [401, 'TOKEN_INVALID'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ] as const)('keeps the HTTP %i error mapping for public IDs', async (status, code) => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(status, { message: 'Denied' }));
    const client = await connectWithTools(config(), fetchFn, allTools());
    const result = await client.callTool({
      name: 'get_catalog_item',
      arguments: { entity: 'release', id: publicId },
    });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ error: { code, status, message: 'Denied' } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects release ULIDs for every other entity before sending a request', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn, allTools());
    for (const entity of ['label', 'artist', 'writer', 'publisher', 'track']) {
      const result = await client.callTool({
        name: 'get_catalog_item',
        arguments: { entity, id: publicId },
      });
      expect(result.isError, entity).toBe(true);
      expect(payload(result)).toMatchObject({
        error: { code: 'INVALID_SELECTOR', status: 0 },
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects malformed release IDs before sending a request', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn, allTools());
    for (const id of [
      0,
      -1,
      1.5,
      '42',
      publicId.slice(1),
      `${publicId}0`,
      `8${publicId.slice(1)}`,
      `${publicId.slice(0, 25)}I`,
      `${publicId}/tracks`,
    ]) {
      const result = await client.callTool({
        name: 'get_catalog_item',
        arguments: { entity: 'release', id },
      });
      expect(result.isError, String(id)).toBe(true);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('keeps release updates and deletes numeric-only', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn, allTools());
    const lookup = { entity: 'release', id: publicId };
    for (const call of [
      { name: 'update_catalog_item', arguments: { ...lookup, fields: { title: 'Day' } } },
      { name: 'delete_catalog_item', arguments: lookup },
    ]) {
      expect((await client.callTool(call)).isError, call.name).toBe(true);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('buildServer tool invocation', () => {
  it('returns the JSON payload from a successful get_account call', async () => {
    const account = { id: 8675309, name: 'sandbox account' };
    const fetchFn = vi.fn(async () => jsonResponse(200, account));
    const client = await connect(config(), fetchFn as unknown as typeof fetch);
    const result = await client.callTool({ name: 'get_account', arguments: { view: 'profile' } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text)).toEqual(account);
  });

  it('returns an isError result carrying TOKEN_INVALID on a 401', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(401, { message: 'Unauthenticated.' }));
    const client = await connect(config(), fetchFn as unknown as typeof fetch);
    const result = await client.callTool({ name: 'get_account', arguments: { view: 'profile' } });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0].text).toContain('TOKEN_INVALID');
  });

  it.each([200, 400])(
    'returns bounded JSON for an oversized HTTP %i response without replay',
    async (status) => {
      const huge = '"\\\u0000'.repeat(500_000);
      const fetchFn = vi.fn(async () =>
        jsonResponse(status, status === 200 ? { blob: huge } : { message: huge }),
      );
      const client = await connect(config(), fetchFn as unknown as typeof fetch);
      const result = await client.callTool({
        name: 'revoke_api_token',
        arguments: { token_id: 123 },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text.length).toBeLessThanOrEqual(400_000);
      const parsed = JSON.parse(text);
      if (status === 200) {
        expect(parsed.error.code).toBe('RESULT_TOO_LARGE');
        expect(parsed.error.suggestion).toContain('may already have completed');
        expect(parsed.error.suggestion).toContain('before retrying');
      } else {
        expect(parsed.error.status).toBe(400);
        expect(parsed.error.message).toContain('[truncated]');
      }
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it('bounds oversized SDK/Zod validation errors on get_analytics in both connected and setup mode', async () => {
    for (const cfg of [config(), config({ setupMode: true, token: null, writes: false })]) {
      const fetchFn = vi.fn(async () => jsonResponse(200, {}));
      const client = await connectWithTools(cfg, fetchFn as unknown as typeof fetch, allTools());
      const result = await client.callTool({
        name: 'get_analytics',
        arguments: {
          start_date: '2026-01-01',
          end_date: '2026-01-31',
          metrics: Array.from({ length: 49 }, () => 'bad_metric'),
        },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text.length).toBeLessThanOrEqual(16_000);
      expect(text).toContain('[truncated]');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('propagates client notifications/cancelled to abort an in-flight upstream request', async () => {
    let upstreamAborted = false;
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const slowFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          startedResolve?.();
          init?.signal?.addEventListener('abort', () => {
            upstreamAborted = true;
            reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const client = await connect(config(), slowFetch as unknown as typeof fetch);
    const controller = new AbortController();
    const callPromise = client.callTool(
      { name: 'get_account', arguments: { view: 'profile' } },
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    await expect(callPromise).rejects.toBeDefined();
    // Wait a tick for the notification to reach the server and fire the fetch signal.
    await new Promise((r) => setTimeout(r, 50));
    expect(upstreamAborted).toBe(true);
  });

  it('masks the configured API token in every result text, returned or thrown', async () => {
    const secret = 'tok_secret_value_9f3a';
    const base = accountTools[0];
    const echo: ToolDef = {
      ...base,
      name: 'echo_token',
      inputShape: {},
      handler: async () => ({
        error: { code: 'VALIDATION_FAILED', message: `bad value ${secret} here`, status: 422 },
      }),
    };
    const thrower: ToolDef = {
      ...base,
      name: 'throw_token',
      inputShape: {},
      handler: async () => {
        throw new Error(`boom ${secret}`);
      },
    };
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: secret }),
      fetchFn as unknown as typeof fetch,
      [echo, thrower],
    );
    for (const name of ['echo_token', 'throw_token']) {
      const result = await client.callTool({ name, arguments: {} });
      const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
      expect(text, name).not.toContain(secret);
      expect(text, name).toContain('[redacted]');
    }
  });

  it('the log line for a tool that throws does not hold the configured token', async () => {
    const secret = 'tok_secret_value_9f3a';
    const thrower: ToolDef = {
      ...accountTools[0],
      name: 'throw_token',
      inputShape: {},
      handler: async () => {
        throw new Error(`boom ${secret}`);
      },
    };
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: secret }),
      fetchFn as unknown as typeof fetch,
      [thrower],
    );
    const result = await client.callTool({ name: 'throw_token', arguments: {} });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool throw_token threw');
    expect(written).toContain('[redacted]');
    expect(written).not.toContain(secret);
    const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
    expect(text).not.toContain(secret);
  });

  it('the log line for a tool call does not hold the configured token in an argument key or value', async () => {
    const secret = 'tok_secret_value_9f3a';
    const inputShape = { note: z.string(), filters: z.record(z.string(), z.string()) };
    const ok: ToolDef = {
      ...accountTools[0],
      name: 'note_ok',
      inputShape,
      handler: async () => ({ data: { ok: true } }),
    };
    const refused: ToolDef = {
      ...accountTools[0],
      name: 'note_refused',
      inputShape,
      handler: async () => ({
        error: { code: 'VALIDATION_FAILED', message: 'The note is not accepted.', status: 422 },
      }),
    };
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: secret }),
      fetchFn as unknown as typeof fetch,
      [ok, refused],
    );
    for (const name of ['note_ok', 'note_refused']) {
      err.mockClear();
      await client.callTool({
        name,
        arguments: { note: `see ${secret}`, filters: { [`k${secret}`]: 'v' } },
      });
      const written = err.mock.calls.map((call) => String(call[0])).join('\n');
      expect(written, name).toContain(`tool ${name}`);
      expect(written, name).toContain('[redacted]');
      expect(written, name).not.toContain(secret);
    }
  });

  it('the log line keeps hiding a value under a secret-named argument', async () => {
    const tool: ToolDef = {
      ...accountTools[0],
      name: 'takes_token_id',
      inputShape: { token_id: z.number() },
      handler: async () => ({ data: { ok: true } }),
    };
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, [tool]);
    await client.callTool({ name: 'takes_token_id', arguments: { token_id: 987654 } });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool takes_token_id');
    expect(written).not.toContain('987654');
  });

  const noteBeforeUrl: ToolDef = {
    ...accountTools[0],
    name: 'note_before_url',
    inputShape: { note: z.string() },
    handler: async () => ({ data: { ok: true } }),
  };

  it('the log line does not hold a token glued in front of a URL', async () => {
    const secret = 'tok_secret_value_9f3a';
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: secret }),
      fetchFn as unknown as typeof fetch,
      [noteBeforeUrl],
    );
    await client.callTool({
      name: 'note_before_url',
      arguments: { note: `${secret}https://api.example.test/x` },
    });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool note_before_url');
    expect(written).toContain('[redacted]');
    expect(written).not.toContain('tok_secret_value_');
    expect(written).not.toContain('api.example.test');
  });

  it('the log line does not hold a numeric argument equal to the token', async () => {
    const tool: ToolDef = {
      ...accountTools[0],
      name: 'takes_number',
      inputShape: { expense_id: z.number() },
      handler: async () => ({ data: { ok: true } }),
    };
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: '987654' }),
      fetchFn as unknown as typeof fetch,
      [tool],
    );
    await client.callTool({ name: 'takes_number', arguments: { expense_id: 987654 } });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool takes_number');
    expect(written).not.toContain('987654');
  });

  it('the log line holds neither a token that ends in a URL scheme nor the URL after it', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ token: 'xyz_value_https' }),
      fetchFn as unknown as typeof fetch,
      [noteBeforeUrl],
    );
    await client.callTool({
      name: 'note_before_url',
      arguments: { note: 'see xyz_value_https://files.example.test/a?sig=signed-part-123' },
    });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool note_before_url');
    expect(written).not.toContain('xyz_value_');
    expect(written).not.toContain('files.example.test');
    expect(written).not.toContain('signed-part-123');
  });

  it('the log line for a tool that throws holds neither a token that ends in a URL scheme nor the URL after it', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const tool: ToolDef = {
      ...accountTools[0],
      name: 'throw_before_url',
      inputShape: {},
      handler: async () => {
        throw new Error('see xyz_value_https://files.example.test/a?sig=signed-part-123');
      },
    };
    const client = await connectWithTools(
      config({ token: 'xyz_value_https' }),
      fetchFn as unknown as typeof fetch,
      [tool],
    );
    await client.callTool({ name: 'throw_before_url', arguments: {} });
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool throw_before_url threw');
    expect(written).not.toContain('xyz_value_');
    expect(written).not.toContain('files.example.test');
    expect(written).not.toContain('signed-part-123');
  });

  it('errors when calling a gated-off tool and never invokes its handler', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config({ writes: false }), fetchFn as unknown as typeof fetch);
    // A tool that failed the gate is not registered: SDK v2 rejects the call
    // with a protocol error ("Tool ... not found"), and the handler (and thus
    // fetch) never runs.
    await expect(client.callTool({ name: 'revoke_api_token', arguments: {} })).rejects.toThrow(
      /not found/,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('what the server sends has the token masked', () => {
  const secret = 'tok_secret_value_9f3a';

  const texts = (result: { content?: unknown }) =>
    (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');

  const returning = (name: string, value: ApiResult<unknown>, calls?: { n: number }): ToolDef => ({
    ...accountTools[0],
    name,
    inputShape: {},
    handler: async () => {
      if (calls) calls.n++;
      return value;
    },
  });

  /** A fetch that answers each call with the next response in the list. */
  const answering = (...responses: Array<[number, unknown]>) => {
    let i = 0;
    return vi.fn(async () => {
      const [status, body] = responses[Math.min(i++, responses.length - 1)];
      return jsonResponse(status, body);
    }) as unknown as typeof fetch;
  };

  const resourceText = (read: { contents: unknown[] }) =>
    (read.contents[0] as { text: string }).text;

  it('a resource read does not hold the token: data, an API error, an unknown URI', async () => {
    const client = await connectWithTools(
      config({ token: secret }),
      answering([200, [{ id: 1, name: `House ${secret}` }]], [422, { message: `bad ${secret}` }]),
      accountTools,
    );
    for (const label of ['data', 'error']) {
      const text = resourceText(await client.readResource({ uri: 'labelgrid://reference/genres' }));
      expect(() => JSON.parse(text), label).not.toThrow();
      expect(text, label).toContain('[redacted]');
      expect(text, label).not.toContain(secret);
    }
    const caught = await client.readResource({ uri: `labelgrid://reference/${secret}` }).then(
      () => undefined,
      (error: unknown) => error as { code: unknown; message: string },
    );
    expect(caught).toBeDefined();
    expect(caught?.code).toBe(-32602);
    expect(caught?.message).toContain('[redacted]');
    expect(caught?.message).not.toContain(secret);
  });

  it('an unknown URI that holds a token with a space and a quote is masked in its encoded form', async () => {
    const token = 'tok secret "value" 9f3a';
    const client = await connectWithTools(config({ token }), answering([200, []]), accountTools);
    const caught = await client.readResource({ uri: `labelgrid://reference/${token}` }).then(
      () => undefined,
      (error: unknown) => error as { message: string },
    );
    expect(caught).toBeDefined();
    expect(caught?.message).toContain('[redacted]');
    expect(caught?.message).not.toContain('tok%20secret');
    expect(caught?.message).not.toContain(token);
  });

  const unknownUriError = async (token: string, uri: string) => {
    const client = await connectWithTools(config({ token }), answering([200, []]), accountTools);
    const caught = await client.readResource({ uri }).then(
      () => undefined,
      (error: unknown) => error as { code: unknown; message: string },
    );
    expect(caught).toBeDefined();
    expect(caught?.code).toBe(-32602);
    expect(caught?.message).toContain('[redacted]');
    return caught?.message ?? '';
  };

  it.each([
    'tok-first-part\nsecond-part-123456',
    'tok-first-part\rsecond-part-123456',
    'tok-first-part\tsecond-part-123456',
  ])(
    'an unknown URI that holds a token with a line break, a carriage return or a tab is masked (%j)',
    async (token) => {
      const message = await unknownUriError(token, `labelgrid://reference/${token}`);
      expect(message).not.toContain('tok-first-part');
      expect(message).not.toContain('second-part-123456');
    },
  );

  it('an unknown URI that holds a token with a literal percent escape next to a space is masked', async () => {
    const token = 'tok%41 value-123456';
    const message = await unknownUriError(token, `labelgrid://reference/${token}`);
    expect(message).not.toContain('value-123456');
  });

  it('an unknown URI whose scheme is the token is masked', async () => {
    const token = 'TokScheme9f3a';
    const message = await unknownUriError(token, `${token}://reference/genres`);
    expect(message).not.toContain('tokscheme9f3a');
    expect(message).not.toContain('TokScheme9f3a');
  });

  it('an unknown URI whose host is the token with a literal percent escape is masked', async () => {
    const token = 'Tok%41Host9f3a';
    const message = await unknownUriError(token, `https://${token}.test/genres`);
    expect(message).not.toContain('tokahost9f3a');
    expect(message).not.toContain('TokAHost9f3a');
    expect(message).not.toContain('Tok%41Host9f3a');
  });

  it('a call refused before its handler runs does not hold the token', async () => {
    const client = await connectWithTools(
      config({ token: secret }),
      answering([200, {}]),
      allTools(),
    );
    const validationCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [
      { name: 'manage_artist_expense', arguments: { action: 'create', [`k${secret}`]: 1 } },
      { name: 'get_account', arguments: { view: secret } },
    ];
    for (const call of validationCalls) {
      const result = await client.callTool(call);
      expect(result.isError, call.name).toBe(true);
      expect(texts(result), call.name).not.toContain(secret);
    }
    let unknownErr: unknown;
    try {
      await client.callTool({ name: secret });
    } catch (err) {
      unknownErr = err;
    }
    expect(unknownErr).toBeInstanceOf(Error);
    expect(String(unknownErr)).not.toContain(secret);
    expect(String(unknownErr)).toContain('[redacted]');
  });

  it('a token with a quote and a backslash is absent from the decoded value', async () => {
    const odd = 'tok"q\\b_value_9f3a';
    const escaped = JSON.stringify(odd).slice(1, -1);
    const client = await connectWithTools(
      config({ token: odd }),
      answering([200, [{ name: `see ${odd}` }]]),
      [returning('echo_note', { data: { note: `see ${odd}` } })],
    );
    const tool = texts(await client.callTool({ name: 'echo_note', arguments: {} }));
    expect(JSON.parse(tool).note).toBe('see [redacted]');
    expect(tool).not.toContain(escaped);
    const resource = resourceText(
      await client.readResource({ uri: 'labelgrid://reference/genres' }),
    );
    expect(JSON.parse(resource)[0].name).toBe('see [redacted]');
    expect(resource).not.toContain(escaped);
  });

  it('a token across the 8,000-character cut of an oversized error leaves no part of it', async () => {
    const message = `${'x'.repeat(7_990)}${secret}${'y'.repeat(400_000)}`;
    const client = await connectWithTools(config({ token: secret }), answering([200, {}]), [
      returning('long_error', { error: { code: 'VALIDATION_FAILED', message, status: 422 } }),
    ]);
    const result = await client.callTool({ name: 'long_error', arguments: {} });
    expect(result.isError).toBe(true);
    const text = texts(result);
    expect(text.length).toBeLessThanOrEqual(400_000);
    const parsed = JSON.parse(text) as { error: { code: string; status: number; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_FAILED');
    expect(parsed.error.status).toBe(422);
    expect(parsed.error.message.startsWith(`${'x'.repeat(7_990)}[redacted]`)).toBe(true);
    expect(parsed.error.message.endsWith('[truncated]')).toBe(true);
    expect(text).not.toContain('tok_secret');
  });

  it('a numeric token leaves data and resource text valid JSON', async () => {
    const client = await connectWithTools(
      config({ token: '987654' }),
      answering([200, [{ id: 987654, name: 'x' }]]),
      [returning('numbers', { data: { id: 987654, total: 1987654, n: 5 } })],
    );
    const result = await client.callTool({ name: 'numbers', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(texts(result))).toEqual({ id: '[redacted]', total: '[redacted]', n: 5 });
    const resource = resourceText(
      await client.readResource({ uri: 'labelgrid://reference/genres' }),
    );
    expect(JSON.parse(resource)[0].id).toBe('[redacted]');
  });

  it('two keys that mask to the same name are both kept', async () => {
    const client = await connectWithTools(config({ token: secret }), answering([200, {}]), [
      returning('two_keys', { data: { [secret]: 1, '[redacted]': 2 } }),
    ]);
    const result = await client.callTool({ name: 'two_keys', arguments: {} });
    const parsed = JSON.parse(texts(result)) as Record<string, number>;
    expect(Object.keys(parsed)).toHaveLength(2);
    expect(Object.values(parsed).sort()).toEqual([1, 2]);
  });

  it('an error result whose text holds percent escapes stays valid JSON', async () => {
    const message = 'bad tok%5Fsecret_value_9f3a near %22x%22';
    const client = await connectWithTools(config({ token: secret }), answering([200, {}]), [
      returning('encoded_error', { error: { code: 'VALIDATION_FAILED', message, status: 422 } }),
    ]);
    const result = await client.callTool({ name: 'encoded_error', arguments: {} });
    expect(result.isError).toBe(true);
    let parsed: { error: { code: string; message: string } } | undefined;
    expect(() => {
      parsed = JSON.parse(texts(result)) as { error: { code: string; message: string } };
    }).not.toThrow();
    expect(parsed?.error.code).toBe('VALIDATION_FAILED');
    expect(parsed?.error.message).toContain('%22x%22');
  });

  it('the reply on a stdio transport does not hold the token', async () => {
    const apiClient = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: secret,
      fetchFn: answering([200, {}]),
      version: '0.0.0-test',
    });
    const server = buildServer(config({ token: secret }), apiClient, allTools());
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (chunk) => {
      written += String(chunk);
    });
    await server.connect(new StdioServerTransport(input, output));
    openHarnesses.push(async () => await server.close());
    const frames = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: secret, arguments: {} } },
    ];
    for (const frame of frames) input.write(`${JSON.stringify(frame)}\n`);
    const replies = () =>
      written
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { id?: unknown; error?: { message?: string } });
    for (let i = 0; i < 200 && !replies().some((m) => m.id === 2); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    expect(written).not.toContain(secret);
    const reply = replies().find((m) => m.id === 2);
    expect(reply).toBeDefined();
    expect(reply?.error?.message).toContain('[redacted]');
  });

  it('a call through the inner server is masked too', async () => {
    const apiClient = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: secret,
      fetchFn: answering([200, {}]),
      version: '0.0.0-test',
    });
    const server = buildServer(config({ token: secret }), apiClient, accountTools);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
    openHarnesses.push(async () => await client.close());
    let err: unknown;
    try {
      await client.callTool({ name: secret });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(secret);
    expect(String(err)).toContain('[redacted]');
  });

  it('a token that is a word of a tool name leaves the listing as it is', async () => {
    const client = await connectWithTools(
      config({ token: 'token' }),
      answering([200, {}]),
      accountTools,
    );
    const { tools } = await client.listTools();
    const revoke = tools.find((t) => t.name === 'revoke_api_token');
    expect(revoke).toBeDefined();
    expect(Object.keys(revoke?.inputSchema.properties ?? {})).toContain('token_id');
  });

  it('a token that is the word data does not turn a success into an error', async () => {
    const calls = { n: 0 };
    const client = await connectWithTools(config({ token: 'data' }), answering([200, {}]), [
      returning('plain_ok', { data: { id: 7, ok: true } }, calls),
    ]);
    const result = await client.callTool({ name: 'plain_ok', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(texts(result))).toEqual({ id: 7, ok: true });
    expect(calls.n).toBe(1);
  });

  it('a refused second connect leaves that transport as it was', async () => {
    const apiClient = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: secret,
      fetchFn: answering([200, {}]),
      version: '0.0.0-test',
    });
    const server = buildServer(config({ token: secret }), apiClient, accountTools);
    const [clientA, serverA] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverA), client.connect(clientA)]);
    openHarnesses.push(async () => await client.close());
    const [, transportB] = InMemoryTransport.createLinkedPair();
    const before = transportB.send;
    await expect(server.connect(transportB)).rejects.toThrow();
    expect(transportB.send).toBe(before);
  });

  it('a refused connect does not remove the mask a second server put on the same transport', async () => {
    const otherToken = 'tok_other_value_7c2d';
    const serverFor = (token: string) =>
      buildServer(
        config({ token }),
        new LabelGridClient({
          baseUrl: 'https://api.example.test/api/public',
          token,
          fetchFn: answering([200, {}]),
          version: '0.0.0-test',
        }),
        accountTools,
      );
    const one = serverFor(secret);
    const [clientA, serverA] = InMemoryTransport.createLinkedPair();
    const clientOne = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([one.connect(serverA), clientOne.connect(clientA)]);
    openHarnesses.push(async () => await clientOne.close());
    const two = serverFor(otherToken);
    const clientTwo = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientB, serverB] = InMemoryTransport.createLinkedPair();
    const refused = one.connect(serverB).then(
      () => 'connected',
      () => 'refused',
    );
    await Promise.all([two.connect(serverB), clientTwo.connect(clientB)]);
    openHarnesses.push(async () => await clientTwo.close());
    expect(await refused).toBe('refused');
    const caught = await clientTwo
      .readResource({ uri: `labelgrid://reference/${otherToken}` })
      .then(
        () => undefined,
        (error: unknown) => error as { code: unknown; message: string },
      );
    expect(caught).toBeDefined();
    expect(caught?.code).toBe(-32602);
    expect(caught?.message).toContain('[redacted]');
    expect(caught?.message).not.toContain(otherToken);
  });
});

describe('buildServer legal disclosure instructions', () => {
  it('carries the AS-IS legal summary in the initialize instructions', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config(), fetchFn as unknown as typeof fetch);
    const instructions = client.getInstructions();
    expect(instructions).toBeDefined();
    expect(instructions).toContain('AS-IS');
    expect(instructions).toContain('without warranty');
    expect(instructions).toContain('Terms of Service');
  });

  it('includes the full-writes notice in instructions only when full writes are armed', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const off = await connect(config({ fullWrites: false }), fetchFn as unknown as typeof fetch);
    expect(off.getInstructions()).not.toContain('Full writes are enabled');

    const on = await connect(config({ fullWrites: true }), fetchFn as unknown as typeof fetch);
    const instructions = on.getInstructions();
    expect(instructions).toContain('Full writes are enabled');
    expect(instructions).toContain('LABELGRID_FULL_WRITES_ACK');
  });
});

describe('buildServer setup mode', () => {
  const setupCfg = () => config({ setupMode: true, token: null, writes: false });

  it('lists the setup helper plus the 36-tool default catalog (webhooks excluded)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      setupCfg(),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    // The setup helper leads, and the catalog is visible to introspection
    // (write gates do not hide tools here — nothing can execute without a
    // token). The webhooks default-off exclusion applies to the listing too,
    // so the advertised surface matches reality: 36 catalog tools + setup.
    expect(names).toContain('setup');
    expect(names).toContain('get_account');
    expect(names).toContain('create_catalog_item');
    expect(names).toContain('distribute_release');
    expect(names).not.toContain('list_webhooks');
    expect(names).not.toContain('manage_webhook');
    expect(names).toHaveLength(37);
  });

  it('lists the webhook pair in setup mode when webhooks is named explicitly', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ setupMode: true, token: null, writes: false, toolsets: new Set(['webhooks']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('setup');
    expect(names).toContain('list_webhooks');
    expect(names).toContain('manage_webhook');
  });

  it('catalog tools refuse with setup guidance and never touch the network', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      setupCfg(),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    for (const name of ['get_account', 'distribute_release']) {
      const result = await client.callTool({
        name,
        arguments: name === 'get_account' ? { view: 'profile' } : { release_id: 1 },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('NOT_CONNECTED');
      expect(text).toContain('setup');
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('setup mode honors an explicit toolset narrowing in the listing', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(
      config({ setupMode: true, token: null, writes: false, toolsets: new Set(['account']) }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('setup');
    expect(names).toContain('get_account');
    expect(names).not.toContain('create_catalog_item');
  });

  it('returns the connection guide without making any API call', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(setupCfg(), fetchFn as unknown as typeof fetch);
    const result = await client.callTool({ name: 'setup', arguments: {} });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    const guide = JSON.parse(content[0].text) as {
      security_note?: string;
      steps?: string[];
    };
    // The dashboard token page is named in the guide.
    expect(content[0].text).toContain('app.labelgrid.com/user/profile/api-tokens');
    // The placeholder is the only token-like content — never a real token.
    expect(content[0].text).toContain('your-token-here');
    expect(content[0].text).not.toMatch(/\blg_[A-Za-z0-9]{8,}\b/);
    expect(guide.security_note).toBeDefined();
    // No API call is ever made from setup mode.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('names the current toolsets and the webhooks opt-in in the optional settings', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(setupCfg(), fetchFn as unknown as typeof fetch);
    const result = await client.callTool({ name: 'setup', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('account, reference, catalog, releases, insights, finance');
    expect(text).toContain('webhooks');
    expect(text).toContain('off by default');
    expect(text).toContain('aliases');
  });

  it('points the instructions at the setup tool and carries the AS-IS legal text', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(setupCfg(), fetchFn as unknown as typeof fetch);
    const instructions = client.getInstructions();
    expect(instructions).toContain('setup');
    expect(instructions).toContain('not connected');
    expect(instructions).toContain('AS-IS');
    expect(instructions).toContain('without warranty');
  });

  it('never registers the setup tool in normal mode', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config(), fetchFn as unknown as typeof fetch);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain('setup');
  });
});

describe('buildServer handler exception safety', () => {
  const throwingTool: ToolDef = {
    name: 'boom',
    toolset: 'account',
    gate: 'read',
    title: 'Boom',
    description: 'A tool whose handler throws, to exercise the wrapper safety net.',
    inputShape: {},
    annotations: { readOnlyHint: true },
    handler: async () => {
      throw new Error('kaboom internal detail');
    },
  };

  it('returns an UNEXPECTED_ERROR isError result when a handler throws', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, [
      throwingTool,
    ]);
    const result = await client.callTool({ name: 'boom', arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe('UNEXPECTED_ERROR');
    expect(parsed.error.message).toBe('kaboom internal detail');
    // The message carries no stack trace — only the error message string.
    expect(content[0].text).not.toContain('at ');
  });

  const secret = 'tok_secret_value_9f3a';

  const getterThrows = () => {
    const err = new Error('x');
    Object.defineProperty(err, 'message', {
      get() {
        throw new Error('getter failed');
      },
    });
    return err;
  };

  it.each([
    {
      shape: 'an object',
      token: secret,
      thrown: () => Object.assign(new Error('x'), { message: { note: secret } }),
    },
    {
      shape: 'a number',
      token: '987654',
      thrown: () => Object.assign(new Error('x'), { message: 987654 }),
    },
    { shape: 'a getter that throws', token: secret, thrown: getterThrows },
    {
      shape: 'a value whose prototype cannot be read',
      token: secret,
      thrown: () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error('trap failed');
            },
          },
        ),
    },
  ])(
    'a thrown value whose message cannot be read as text still returns the masked error result ($shape)',
    async ({ token, thrown }) => {
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const handler = vi.fn(async () => {
        throw thrown();
      });
      const client = await connectWithTools(
        config({ token }),
        vi.fn(async () => jsonResponse(200, {})) as unknown as typeof fetch,
        [{ ...throwingTool, handler }],
      );
      const result = await client.callTool({ name: 'boom', arguments: {} });
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(result.isError).toBe(true);
      let parsed: unknown;
      expect(() => {
        parsed = JSON.parse(text);
      }).not.toThrow();
      expect(parsed).toEqual({
        error: { code: 'UNEXPECTED_ERROR', message: 'An unexpected error occurred.', status: 0 },
      });
      expect(text).not.toContain(token);
      const written = spy.mock.calls.map((c) => String(c[0])).join('');
      expect(written).toContain('tool boom threw');
      expect(written).not.toContain(token);
      expect(handler).toHaveBeenCalledTimes(1);
    },
  );

  it('a thrown error whose message changes between reads is read once', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const handler = vi.fn(async () => {
      const err = new Error('x');
      let reads = 0;
      Object.defineProperty(err, 'message', {
        get() {
          reads++;
          return reads === 1 ? 'first read' : { note: secret };
        },
      });
      throw err;
    });
    const client = await connectWithTools(
      config({ token: secret }),
      vi.fn(async () => jsonResponse(200, {})) as unknown as typeof fetch,
      [{ ...throwingTool, handler }],
    );
    const result = await client.callTool({ name: 'boom', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(result.isError).toBe(true);
    expect(JSON.parse(text).error.message).toBe('first read');
    expect(text).not.toContain(secret);
  });

  it('bounds a thrown-handler error without replaying the handler', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const handler = vi.fn(async () => {
      throw new Error('"'.repeat(500_000));
    });
    const fetchFn = vi.fn();
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, [
      { ...throwingTool, handler },
    ]);
    const result = await client.callTool({ name: 'boom', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(result.isError).toBe(true);
    expect(text.length).toBeLessThanOrEqual(400_000);
    expect(JSON.parse(text).error).toMatchObject({
      code: 'UNEXPECTED_ERROR',
      status: 0,
      message: expect.stringContaining('[truncated]'),
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('keeps the server working for subsequent calls after a handler throws', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connectWithTools(config(), fetchFn as unknown as typeof fetch, [
      throwingTool,
      ...accountTools,
    ]);
    await client.callTool({ name: 'boom', arguments: {} });
    const ok = await client.callTool({ name: 'get_account', arguments: { view: 'profile' } });
    expect(ok.isError).toBeFalsy();
  });
});

describe('upload_review_document replay', () => {
  let dir: string;
  let pdf: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-upload-replay-'));
    pdf = join(dir, 'rights.pdf');
    writeFileSync(pdf, '%PDF-1.4 proof');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('the same key twice returns the record, then a marked replay', async () => {
    const body = {
      data: { id: 31, type: 'rights_proof', review_issue_id: '901', whole_release: false },
    };
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const seen = new Set<string | null>();
    const keyOf = (init: RequestInit) => new Headers(init.headers).get('Idempotency-Key');
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const key = keyOf(init);
      const headers: Record<string, string> = seen.has(key)
        ? { 'Idempotency-Replayed': 'true' }
        : {};
      seen.add(key);
      return new Response(JSON.stringify(body), { status: 201, headers });
    };
    const client = await connectWithTools(
      config({ fullWrites: true }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const upload = () =>
      client.callTool({
        name: 'upload_review_document',
        arguments: {
          release_id: 55,
          file_path: pdf,
          type: 'rights_proof',
          review_issue_id: '901',
          track_ids: [3, 7, 12],
          idempotency_key: 'retry-key-0001',
        },
      });
    const first = await upload();
    const second = await upload();
    expect(calls).toHaveLength(2);
    for (const { url, init } of calls) {
      expect(url).toBe('https://api.example.test/api/public/releases/55/review-documents');
      expect(keyOf(init)).toBe('retry-key-0001');
      const form = init.body as FormData;
      expect(form.get('type')).toBe('rights_proof');
      expect(form.get('review_issue_id')).toBe('901');
      expect(form.getAll('track_ids[]')).toEqual(['3', '7', '12']);
      const file = form.get('file') as File;
      expect(file.name).toBe('rights.pdf');
      expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF-1.4 proof');
    }
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    const parsed = (r: unknown): unknown =>
      JSON.parse((r as { content: Array<{ text: string }> }).content[0].text);
    expect(parsed(first)).toStrictEqual(body);
    expect(parsed(second)).toStrictEqual({
      replayed: true,
      note: "The API returned the response it stored for an earlier upload with this idempotency_key: that upload was stored, and this one stored nothing new. The document may have changed or been removed since; look for it with get_release_review view documents. If it was sent to answer a request, read the request's state with get_release_review view issues: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new idempotency_key.",
      data: body.data,
    });
  });
});

describe('a repeated distribute_release or create_catalog_item', () => {
  const KEY = 'retry-key-1';
  const REPLAYED = { 'Idempotency-Replayed': 'true' };
  const UNAVAILABLE = { 'Idempotency-Response-Unavailable': 'true' };
  const submitted = { message: 'Release submitted for distribution.', status: 'pending_review' };
  const record = { id: 77, cat: 'C1', state: 'draft' };
  type Write = {
    label: string;
    name: string;
    args: Record<string, unknown>;
    path: string;
    /** The JSON body sent, or undefined for a request without one. */
    sent: unknown;
    status: number;
    body: unknown;
    note: string;
  };
  const distribute: Write = {
    label: 'distribute_release',
    name: 'distribute_release',
    args: { release_id: 12 },
    path: '/releases/12/distribute',
    sent: undefined,
    status: 200,
    body: submitted,
    note: 'An earlier distribute call for this release with this idempotency_key succeeded, and this call submitted nothing new. data is the response to that earlier call, or null when no copy was kept. The release may have changed since, for example been sent back: read its review_status and preflight_hold with get_catalog_item (entity release, id 12). Do not repeat the call with a new key only because of this answer: a new idempotency_key makes a new submission.',
  };
  const creates: Write[] = [
    {
      label: 'create_catalog_item release',
      name: 'create_catalog_item',
      args: { entity: 'release', fields: { cat: 'C1' } },
      path: '/releases',
      sent: { cat: 'C1' },
      status: 201,
      body: record,
      note: 'An earlier create with this idempotency_key succeeded, and this call created nothing new. data is the release as it was then, or null when no copy was kept. It may have been changed or deleted since: read it with get_catalog_item (entity release, id from data.id). When data is null, look for it with search_catalog (entity release) by the values you sent, and use a record only when exactly one matches. A new idempotency_key creates another release.',
    },
    {
      label: 'create_catalog_item track',
      name: 'create_catalog_item',
      args: { entity: 'track', fields: { cat: 'C1' } },
      path: '/tracks',
      sent: { cat: 'C1' },
      status: 201,
      body: record,
      note: 'An earlier create with this idempotency_key succeeded, and this call created nothing new. data is the track as it was then, or null when no copy was kept. It may have been changed or deleted since: read it with get_catalog_item (entity track, id from data.id). When data is null, look for it with search_catalog (entity track) by the values you sent, and use a record only when exactly one matches. A new idempotency_key creates another track.',
    },
  ];
  const writes = [distribute, ...creates];

  const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers });
  const connected = async (respond: (init: RequestInit) => Response) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond(init);
    };
    const client = await connectWithTools(
      config({ fullWrites: true }),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
    return { calls, call };
  };
  const expectSent = (
    calls: Array<{ url: string; init: RequestInit }>,
    count: number,
    write: Pick<Write, 'path' | 'sent'>,
    key: string | null = KEY,
  ): void => {
    expect(calls).toHaveLength(count);
    for (const { url, init } of calls) {
      expect(init.method).toBe('POST');
      expect(url).toBe(`https://api.example.test/api/public${write.path}`);
      expect(new Headers(init.headers).get('Idempotency-Key')).toBe(key);
      expect(init.body).toBe(write.sent === undefined ? undefined : JSON.stringify(write.sent));
    }
  };

  it.each(writes)('$label marks a replay', async (write) => {
    const seen = new Set<string | null>();
    const { calls, call } = await connected((init) => {
      const key = new Headers(init.headers).get('Idempotency-Key');
      const replayed = seen.has(key);
      seen.add(key);
      return answer(write.status, write.body, replayed ? REPLAYED : {});
    });
    const args = { ...write.args, idempotency_key: KEY };
    const first = await call(write.name, args);
    expectSent(calls, 1, write);
    const second = await call(write.name, args);
    expectSent(calls, 2, write);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(JSON.parse(first.content[0].text)).toStrictEqual(write.body);
    expect(JSON.parse(second.content[0].text)).toStrictEqual({
      replayed: true,
      note: write.note,
      data: write.body,
    });
  });

  it.each(writes)('$label reports an empty replay', async (write) => {
    const { calls, call } = await connected(() =>
      answer(write.status, null, { ...REPLAYED, ...UNAVAILABLE }),
    );
    const r = await call(write.name, { ...write.args, idempotency_key: KEY });
    expectSent(calls, 1, write);
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toStrictEqual({
      replayed: true,
      note: write.note,
      data: null,
    });
  });

  it.each(creates)(
    '$label reports an empty answer marked only as response unavailable',
    async (write) => {
      const { calls, call } = await connected(() => answer(201, null, UNAVAILABLE));
      const r = await call(write.name, { ...write.args, idempotency_key: KEY });
      expectSent(calls, 1, write);
      expect(r.isError).toBeUndefined();
      expect(JSON.parse(r.content[0].text)).toStrictEqual({
        replayed: true,
        note: write.note,
        data: null,
      });
    },
  );

  it.each(writes)('$label refuses an idempotency_key of eight spaces', async (write) => {
    const { calls, call } = await connected(() => answer(write.status, write.body));
    const r = await call(write.name, { ...write.args, idempotency_key: ' '.repeat(8) });
    expect(calls).toHaveLength(0);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('idempotency_key');
  });

  it.each(writes)('$label returns exactly the API body of a fresh success', async (write) => {
    const { calls, call } = await connected(() => answer(write.status, write.body));
    const r = await call(write.name, { ...write.args, idempotency_key: KEY });
    expectSent(calls, 1, write);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toBe(JSON.stringify(write.body, null, 2));
  });

  it.each(writes)('$label leaves an empty success with neither header unchanged', async (write) => {
    const { call } = await connected(() => answer(write.status, null));
    const r = await call(write.name, { ...write.args, idempotency_key: KEY });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toBe('null');
  });

  it.each(writes)('$label keeps a refusal that carries the replay header', async (write) => {
    for (const status of [409, 422]) {
      const refusal = {
        message: 'The request was refused.',
        error_code: 'write_refused',
        details: { reason: ['not ready'] },
      };
      const args = { ...write.args, idempotency_key: KEY };
      const plain = await connected(() => answer(status, refusal));
      const marked = await connected(() => answer(status, refusal, REPLAYED));
      const expected = await plain.call(write.name, args);
      const r = await marked.call(write.name, args);
      expectSent(marked.calls, 1, write);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe(expected.content[0].text);
      expect(JSON.parse(r.content[0].text).error).toMatchObject({
        status,
        message: refusal.message,
        details: refusal.details,
      });
    }
  });

  it('a label create sends no key and ignores a replay header', async () => {
    const { calls, call } = await connected(() => answer(201, record, REPLAYED));
    const r = await call('create_catalog_item', {
      entity: 'label',
      fields: { name: 'X' },
      idempotency_key: KEY,
    });
    expectSent(calls, 1, { path: '/labels', sent: { name: 'X' } }, null);
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toStrictEqual(record);
  });
});

describe('artist royalty tools on the configured surface', () => {
  const ACCOUNT = '5b8e2f1c-3d4a-4b6c-8e9f-1a2b3c4d5e6f';
  const EVERY_TOOLSET = 'account,reference,catalog,releases,insights,finance,webhooks,distribution';
  const armed = {
    LABELGRID_ENABLE_FULL_WRITES: 'true',
    LABELGRID_FULL_WRITES_ACK: FULL_WRITES_ACK,
  };
  const commits = { ...armed, LABELGRID_ENABLE_EXPENSE_COMMITS: 'true' };
  const env = (extra: Record<string, string> = {}) =>
    loadConfig({
      LABELGRID_API_TOKEN: TOKEN,
      LABELGRID_API_URL: 'https://api.example.test/api/public',
      ...extra,
    });
  const quietEnv = (extra: Record<string, string> = {}) => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    return env(extra);
  };
  const committed = { id: 7, committed: true, amount: 120.5, category: 'Expense' };
  const listed = async (cfg: Config, fetchFn: typeof fetch = vi.fn() as unknown as typeof fetch) =>
    (await (await connectWithTools(cfg, fetchFn, allTools())).listTools()).tools.map((t) => t.name);

  it('the three flags together: full writes list the commit even with LABELGRID_ENABLE_WRITES=false', async () => {
    const off = await listed(quietEnv({ ...commits, LABELGRID_ENABLE_WRITES: 'false' }));
    expect(off).not.toContain('manage_artist_expense');
    expect(off).toContain('commit_artist_expense');
    expect(off).toContain('query_artist_royalties');
    const readOnly = await listed(
      quietEnv({ ...commits, LABELGRID_ENABLE_WRITES: 'false', LABELGRID_READ_ONLY: 'true' }),
    );
    expect(readOnly).not.toContain('manage_artist_expense');
    expect(readOnly).not.toContain('commit_artist_expense');
  });

  it('an environment that armed full writes before this version does not get commit_artist_expense', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, committed));
    const client = await connectWithTools(
      env(armed),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(35);
    expect(names).not.toContain('commit_artist_expense');
    await expect(
      client.callTool({
        name: 'commit_artist_expense',
        arguments: { expense_id: 7 },
      }),
    ).rejects.toThrow(/not found/);
    expect(fetchFn).not.toHaveBeenCalled();
    const every = await listed(env({ ...armed, LABELGRID_TOOLSETS: EVERY_TOOLSET }));
    expect(every).toHaveLength(37);
    expect(every).not.toContain('commit_artist_expense');
  });

  it('the same environments plus LABELGRID_ENABLE_EXPENSE_COMMITS list it, and a commit reaches the API', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, committed));
    const client = await connectWithTools(
      env(commits),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(36);
    expect(names).toContain('commit_artist_expense');
    const every = await listed(env({ ...commits, LABELGRID_TOOLSETS: EVERY_TOOLSET }));
    expect(every).toHaveLength(38);
    expect(every).toContain('commit_artist_expense');

    const untagged = await client.callTool({
      name: 'commit_artist_expense',
      arguments: { expense_id: 7 },
    });
    expect(untagged.isError).toBe(true);
    expect((untagged.content as Array<{ text: string }>)[0].text).toContain('view expense');
    expect(fetchFn).not.toHaveBeenCalled();

    const etag = `"${'0a'.repeat(32)}"`;
    const call = await client.callTool({
      name: 'commit_artist_expense',
      arguments: { expense_id: 7, etag },
    });
    expect(call.isError).toBeFalsy();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(new URL(url).pathname).toBe('/api/public/artist-royalties/expenses/7');
    expect(init.body).toBe('{"commit":true}');
    expect(new Headers(init.headers).get('If-Match')).toBe(etag);
    const text = (call.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text)).toEqual(committed);
  });

  it('LABELGRID_TOOLSETS=accounting maps to finance, warns that finance holds write tools, and lists manage_artist_expense', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const names = await listed(env({ LABELGRID_TOOLSETS: 'accounting' }));
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('"finance"');
    expect(written).toContain('manage_artist_expense');
    expect(written).toContain('LABELGRID_READ_ONLY=true');
    expect(names).toContain('manage_artist_expense');
    expect(names).toContain('query_artist_royalties');
    const readOnly = await listed(
      env({ LABELGRID_TOOLSETS: 'accounting', LABELGRID_READ_ONLY: 'true' }),
    );
    expect(readOnly).not.toContain('manage_artist_expense');
    expect(readOnly).toContain('query_artist_royalties');
  });

  it('hides manage_artist_expense when writes are off and keeps query_artist_royalties', async () => {
    const names = await listed(env({ LABELGRID_ENABLE_WRITES: 'false' }));
    expect(names).not.toContain('manage_artist_expense');
    expect(names).not.toContain('commit_artist_expense');
    expect(names).toContain('query_artist_royalties');
  });

  it('refuses unknown keys and bad ids before any request, through the real client', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, committed));
    const client = await connectWithTools(
      env(commits),
      fetchFn as unknown as typeof fetch,
      allTools(),
    );
    const cases: Array<[string, Record<string, unknown>, string | undefined]> = [
      ['commit_artist_expense', { expense_id: 7, amount: 1 }, 'amount'],
      [
        'manage_artist_expense',
        { action: 'update', expense_id: 7, amount: 5, commit: true },
        'commit',
      ],
      ['manage_artist_expense', { action: 'update', expense_id: 7, commit: true }, 'commit'],
      [
        'manage_artist_expense',
        { action: 'delete', expense_id: 7, account_id: ACCOUNT },
        'account_id',
      ],
      ['query_artist_royalties', { view: 'accounts', account_id: ACCOUNT }, 'account_id'],
      ['query_artist_royalties', { view: 'account', account_id: '42' }, 'account_number'],
      [
        'commit_artist_expense',
        { expense_id: Number.MAX_SAFE_INTEGER + 2, etag: `"${'0a'.repeat(32)}"` },
        'expense_id',
      ],
    ];
    for (const [name, args, named] of cases) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      if (named !== undefined) {
        expect((result.content as Array<{ text: string }>)[0].text).toContain(named);
      }
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('expense arguments are not written to the log', async () => {
    const description = 'Distinctive studio rental note';
    const amount = 4321.98;
    const account = '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
    const created = {
      id: 11,
      date: '2026-02-03 00:00:00',
      amount,
      category: 'Expense',
      account_id: account,
      release_id: null,
      release: null,
      description,
      committed: false,
    };
    const fetchFn = vi.fn(async () => jsonResponse(201, created));
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const client = await connectWithTools(env(), fetchFn as unknown as typeof fetch, allTools());
    const base = {
      action: 'create',
      date: '2026-02-03',
      category: 'Expense',
      amount,
      description,
      idempotency_key: 'expense-create-key-1',
    };
    const ok = await client.callTool({
      name: 'manage_artist_expense',
      arguments: { ...base, account_id: account },
    });
    expect(ok.isError).toBeFalsy();
    // Refused by the handler: neither account_id nor release_id.
    const refused = await client.callTool({ name: 'manage_artist_expense', arguments: base });
    expect(refused.isError).toBe(true);
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('tool manage_artist_expense');
    expect(written).toContain('"action":"create"');
    expect(written).not.toContain(description);
    expect(written).not.toContain(String(amount));
    expect(written).not.toContain(account);
  });

  it('the README tool table lists every catalog tool', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    const names = allTools().map((t) => t.name);
    expect(names).toHaveLength(38);
    for (const name of names) expect(readme).toContain(`| \`${name}\` |`);
    expect(readme).toContain('_38 tools across');
  });

  it("the package's dependency floors are the verified versions", () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@modelcontextprotocol/server']).toBe('^2.6.0');
    expect(pkg.dependencies.zod).toBe('^4.6.7');
  });
});
