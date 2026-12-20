import { readFileSync } from 'node:fs';
import { LabelGridClient } from '@labelgrid/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Config, FULL_WRITES_ACK, loadConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
import { accountTools } from '../../src/tools/account.js';
import { allTools } from '../../src/tools/all.js';
import type { ToolDef } from '../../src/tools/types.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    baseUrl: 'https://api.example.test/api/public',
    token: 'tok',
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
        LABELGRID_API_TOKEN: 'tok',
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
    const inputShape = { note: z.string(), filters: z.record(z.string()) };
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

  it('errors when calling a gated-off tool and never invokes its handler', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const client = await connect(config({ writes: false }), fetchFn as unknown as typeof fetch);
    // A tool that failed the gate is not registered: the SDK returns an
    // isError result ("Tool not found"), and the handler (and thus fetch) never runs.
    const result = await client.callTool({ name: 'revoke_api_token', arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0].text).toContain('not found');
    expect(fetchFn).not.toHaveBeenCalled();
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
      LABELGRID_API_TOKEN: 'tok',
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
    const call = await client.callTool({
      name: 'commit_artist_expense',
      arguments: { expense_id: 7 },
    });
    expect(call.isError).toBe(true);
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

    const call = await client.callTool({
      name: 'commit_artist_expense',
      arguments: { expense_id: 7 },
    });
    expect(call.isError).toBeFalsy();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(new URL(url).pathname).toBe('/api/public/artist-royalties/expenses/7');
    expect(init.body).toBe('{"commit":true}');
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
      ['commit_artist_expense', { expense_id: Number.MAX_SAFE_INTEGER + 2 }, undefined],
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
    expect(pkg.dependencies['@modelcontextprotocol/sdk']).toBe('^1.29.0');
    expect(pkg.dependencies.zod).toBe('^3.25.76');
  });
});
