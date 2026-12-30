import { LabelGridClient } from '@labelgrid/core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { CONSTRAINT_BINDINGS } from '../../src/coverage.js';
import { insightsTools } from '../../src/tools/insights.js';
import type { ToolContext, ToolDef } from '../../src/tools/types.js';

function harness(payload: unknown = { ok: true }) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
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
    expenseCommits: false,
    toolsets: null,
  };
  return { fetchFn, ctx: { client, config } as ToolContext };
}
function byName(name: string): ToolDef {
  const t = insightsTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}
function lastUrl(fetchFn: ReturnType<typeof vi.fn>): string {
  return decodeURIComponent(String(fetchFn.mock.calls[fetchFn.mock.calls.length - 1][0]));
}
function lastInit(fetchFn: ReturnType<typeof vi.fn>): RequestInit {
  return fetchFn.mock.calls[fetchFn.mock.calls.length - 1][1] as RequestInit;
}

describe('insights toolset shape', () => {
  it('exports the four read-only insights tools', () => {
    expect(insightsTools.map((t) => t.name)).toEqual([
      'get_analytics',
      'get_analytics_availability',
      'get_analytics_rankings',
      'query_artificial_streaming',
    ]);
    for (const t of insightsTools) {
      expect(t.toolset).toBe('insights');
      expect(t.gate).toBe('read');
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });
});

describe('get_analytics', () => {
  it('requires start_date, end_date and metrics via zod', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ start_date: '2026-01-01' }).success).toBe(false);
    // metrics[] is required by the server — omitting it must fail.
    expect(schema.safeParse({ start_date: '2026-01-01', end_date: '2026-01-31' }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ start_date: '2026-01-01', end_date: '2026-01-31', metrics: ['streams'] })
        .success,
    ).toBe(true);
  });

  it('bounds metrics to 1..all section keys via zod', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const base = { start_date: '2026-01-01', end_date: '2026-01-31' };
    expect(schema.safeParse({ ...base, metrics: [] }).success).toBe(false);
    const thirteen = [
      'streams',
      'listeners',
      'saves',
      'skips',
      'shares',
      'completion-rate',
      'lyrics-view-rate',
      'canvas-view-rate',
      'device-split',
      'source-split',
      'saves-by-tier',
      'streams-by-country',
      'streams-by-gender',
    ];
    expect(thirteen).toHaveLength(13);
    // The server accepts every section in one request; the old 12-key cap is gone.
    expect(schema.safeParse({ ...base, metrics: thirteen }).success).toBe(true);
    // The enum holds 49 distinct section keys, and all of them fit one request.
    const shape = byName('get_analytics').inputShape.metrics as z.ZodArray<
      z.ZodEnum<[string, ...string[]]>
    >;
    const all = shape.element.options;
    expect(new Set(all).size).toBe(49);
    expect(all).toEqual(expect.arrayContaining(['downloads', 'tiktok-engagement']));
    expect(schema.safeParse({ ...base, metrics: all }).success).toBe(true);
    expect(schema.safeParse({ ...base, metrics: [...all, 'streams'] }).success).toBe(false);
  });

  it('accepts the downloads section and sends it as metrics[]=downloads', async () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const args = {
      start_date: '2026-01-01',
      end_date: '2026-01-31',
      metrics: ['downloads'],
      platform: 'AMAZON',
    };
    expect(schema.safeParse(args).success).toBe(true);
    const { fetchFn, ctx } = harness();
    await byName('get_analytics').handler(args, ctx);
    expect(lastUrl(fetchFn)).toContain('metrics[]=downloads');
  });

  it('accepts the expanded section keys and platforms', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const base = { start_date: '2026-01-01', end_date: '2026-01-31' };
    for (const metric of [
      'library-adds',
      'shazams',
      'playlist-adds',
      'source-split-detailed',
      'discovery-rate',
      'repeat-rate',
      'listener-plan-mix',
      'listeners-by-region',
      'apple-streams-by-city',
      'apple-discovery-cohorts',
      'avg-listen-time',
      'hour-of-day',
      'shazams-by-city',
      'shazams-by-state',
    ]) {
      expect(schema.safeParse({ ...base, metrics: [metric] }).success).toBe(true);
    }
    for (const platform of [
      'DEEZER',
      'BOOMPLAY',
      'AWA',
      'AUDIOMACK',
      'AMAZON',
      'KUGOU',
      'KUWO',
      'QQMUSIC',
    ]) {
      expect(schema.safeParse({ ...base, metrics: ['streams'], platform }).success).toBe(true);
    }
  });

  it('accepts the social and UGC section keys', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const base = { start_date: '2026-01-01', end_date: '2026-01-31' };
    const social = [
      'social-usage-over-time',
      'social-reach-over-time',
      'social-platform-mix',
      'social-top-tracks',
      'social-territory',
      'social-artist-reach',
      'social-artist-reach-daily',
      'soundcloud-engagement',
      'tiktok-engagement',
    ];
    expect(social).toHaveLength(9);
    for (const metric of social) {
      expect(schema.safeParse({ ...base, metrics: [metric] }).success).toBe(true);
    }
    // The whole family fits one request.
    expect(schema.safeParse({ ...base, metrics: social }).success).toBe(true);
  });

  it('accepts every ugc_platform token and rejects a streaming platform in its place', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const base = {
      start_date: '2026-01-01',
      end_date: '2026-01-31',
      metrics: ['social-territory'],
    };
    for (const ugc of [
      'snapchat',
      'instagram',
      'facebook',
      'soundcloud',
      'tiktok',
      'whatsapp',
      'threads',
      'messenger',
    ]) {
      expect(schema.safeParse({ ...base, ugc_platform: ugc }).success).toBe(true);
    }
    // The two axes are disjoint: a DSP token is not a UGC token, and vice versa.
    expect(schema.safeParse({ ...base, ugc_platform: 'SPOTIFY' }).success).toBe(false);
    expect(schema.safeParse({ ...base, platform: 'instagram' }).success).toBe(false);
  });

  it('serializes ugc_platform under filter[...] alongside the streaming filters', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics').handler(
      {
        start_date: '2026-01-01',
        end_date: '2026-01-31',
        metrics: ['social-usage-over-time'],
        ugc_platform: 'snapchat',
      },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/analytics/summary');
    expect(url).toContain('filter[ugc_platform]=snapchat');
    expect(url).toContain('metrics[]=social-usage-over-time');
    // ugc_platform must not leak onto the streaming platform axis.
    expect(url).not.toContain('filter[platform]=');
  });

  it('→ GET /analytics/summary with the window and filters under filter[...]', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics').handler(
      {
        start_date: '2026-01-01',
        end_date: '2026-01-31',
        metrics: ['streams'],
        platform: 'SPOTIFY',
        isrc: 'USRC17607839',
        artist_names: ['Maya'],
      },
      ctx,
    );
    expect(lastInit(fetchFn).method).toBe('GET');
    const url = lastUrl(fetchFn);
    expect(url).toContain('/analytics/summary');
    expect(url).toContain('filter[start_date]=2026-01-01');
    expect(url).toContain('filter[end_date]=2026-01-31');
    expect(url).toContain('filter[platform]=SPOTIFY');
    expect(url).toContain('filter[isrc]=USRC17607839');
    expect(url).toContain('filter[artist_names][]=Maya');
  });

  it('sends metrics as a repeated top-level array param', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics').handler(
      { start_date: '2026-01-01', end_date: '2026-01-31', metrics: ['streams', 'listeners'] },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('metrics[]=streams');
    expect(url).toContain('metrics[]=listeners');
  });

  it('rejects an unknown metric and platform via zod', () => {
    const schema = z.object(byName('get_analytics').inputShape);
    const base = { start_date: '2026-01-01', end_date: '2026-01-31' };
    expect(schema.safeParse({ ...base, metrics: ['not-a-section'] }).success).toBe(false);
    // Valid metrics included so the failure isolates the platform enum — without
    // them the parse fails on the missing required field and TIDAL is never tested.
    expect(schema.safeParse({ ...base, metrics: ['streams'], platform: 'TIDAL' }).success).toBe(
      false,
    );
    expect(schema.safeParse({ ...base, metrics: ['streams'], platform: 'KUGOU' }).success).toBe(
      true,
    );
  });

  it('carries the 730-day window, over-90-day pacing and rate-limit caveats in the description', () => {
    const desc = byName('get_analytics').description;
    expect(desc).toContain('730 days');
    expect(desc).not.toContain('400 days');
    expect(desc).toContain('90 days');
    expect(desc).toContain('429');
    expect(desc).not.toMatch(/\b30 days\b/);
  });
});

describe('get_analytics_availability', () => {
  it('→ GET /analytics/availability with no parameters', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics_availability').handler({}, ctx);
    expect(lastInit(fetchFn).method).toBe('GET');
    expect(lastUrl(fetchFn)).toContain('/analytics/availability');
  });

  it('takes no inputs', () => {
    expect(Object.keys(byName('get_analytics_availability').inputShape)).toEqual([]);
  });

  it('names the cadence map and the availability matrix in the description', () => {
    const desc = byName('get_analytics_availability').description;
    expect(desc).toContain('platform_cadence');
    expect(desc).toContain('availability');
  });

  it('points get_analytics callers to it first', () => {
    expect(byName('get_analytics_availability').description).toContain(
      'Read it before get_analytics so an unreported section',
    );
  });
});

describe('get_analytics_rankings', () => {
  const base = { start_date: '2026-01-01', end_date: '2026-01-31' };

  it('requires view and the window via zod, and bounds limit to 50', () => {
    const schema = z.object(byName('get_analytics_rankings').inputShape);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ view: 'leaderboards' }).success).toBe(false);
    expect(schema.safeParse({ ...base, view: 'placements' }).success).toBe(true);
    expect(schema.safeParse({ ...base, view: 'top_tracks' }).success).toBe(false);
    expect(schema.safeParse({ ...base, view: 'leaderboards', type: 'singles' }).success).toBe(
      false,
    );
    expect(schema.safeParse({ ...base, view: 'placements', limit: 50 }).success).toBe(true);
    expect(schema.safeParse({ ...base, view: 'placements', limit: 51 }).success).toBe(false);
  });

  it('accepts every leaderboard type and shares the streaming/UGC platform axes', () => {
    const schema = z.object(byName('get_analytics_rankings').inputShape);
    for (const type of ['artists', 'tracks', 'albums', 'all']) {
      expect(schema.safeParse({ ...base, view: 'leaderboards', type }).success).toBe(true);
    }
    expect(schema.safeParse({ ...base, view: 'placements', platform: 'KUGOU' }).success).toBe(true);
    expect(schema.safeParse({ ...base, view: 'placements', platform: 'TIDAL' }).success).toBe(
      false,
    );
    expect(schema.safeParse({ ...base, view: 'placements', ugc_platform: 'tiktok' }).success).toBe(
      true,
    );
    expect(schema.safeParse({ ...base, view: 'placements', ugc_platform: 'SPOTIFY' }).success).toBe(
      false,
    );
  });

  it('view=leaderboards → GET /analytics/leaderboards with the scope filters, type and limit', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics_rankings').handler(
      {
        ...base,
        view: 'leaderboards',
        type: 'tracks',
        platform: 'SPOTIFY',
        release_id: 12,
        isrc: 'USRC17607839',
        upc: '0123456789012',
        artist_names: ['Maya'],
        label_id: 3508,
        limit: 25,
      },
      ctx,
    );
    expect(lastInit(fetchFn).method).toBe('GET');
    const url = lastUrl(fetchFn);
    expect(url).toContain('/analytics/leaderboards');
    expect(url).toContain('filter[start_date]=2026-01-01');
    expect(url).toContain('filter[end_date]=2026-01-31');
    expect(url).toContain('filter[platform]=SPOTIFY');
    expect(url).toContain('filter[release_id]=12');
    expect(url).toContain('filter[isrc]=USRC17607839');
    expect(url).toContain('filter[upc]=0123456789012');
    expect(url).toContain('filter[artist_names][]=Maya');
    expect(url).toContain('filter[label_id]=3508');
    expect(url).toContain('type=tracks');
    expect(url).toContain('limit=25');
  });

  it('view=placements → GET /analytics/placements and never sends the leaderboards-only type', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_analytics_rankings').handler(
      { ...base, view: 'placements', type: 'artists', ugc_platform: 'soundcloud' },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/analytics/placements');
    expect(url).not.toContain('/analytics/leaderboards');
    expect(url).toContain('filter[ugc_platform]=soundcloud');
    expect(url).not.toContain('type=');
  });

  it('view=leaderboards without type → INVALID_SELECTOR naming type, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('get_analytics_rankings').handler(
      { ...base, view: 'leaderboards' },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
    expect('error' in r && r.error.message).toContain('type');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns the ranking payload verbatim, availability sibling included', async () => {
    const payload = { data: [{ name: 'Weekly Picks', streams: 900 }], availability: 'available' };
    const { ctx } = harness(payload);
    const r = await byName('get_analytics_rankings').handler({ ...base, view: 'placements' }, ctx);
    expect('data' in r && r.data).toEqual(payload);
  });

  it('passes an API error through as a structured error', async () => {
    const fetchFn = vi.fn(
      async () => new Response('{"message":"No such release."}', { status: 404 }),
    );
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
      expenseCommits: false,
      toolsets: null,
    };
    const r = await byName('get_analytics_rankings').handler(
      { ...base, view: 'leaderboards', type: 'all', release_id: 999999 },
      { client, config } as ToolContext,
    );
    expect('error' in r && r.error.status).toBe(404);
    expect('error' in r && r.error.message).toContain('No such release');
  });

  it('names both views and the availability signal in the description', () => {
    const desc = byName('get_analytics_rankings').description;
    expect(desc).toContain('leaderboards');
    expect(desc).toContain('placements');
    expect(desc).toContain('not_available_for_platform');
  });
});

describe('query_artificial_streaming', () => {
  it('rejects an unknown view via zod', () => {
    const schema = z.object(byName('query_artificial_streaming').inputShape);
    expect(schema.safeParse({ view: 'summary' }).success).toBe(false);
    expect(schema.safeParse({ view: 'flags' }).success).toBe(true);
  });

  it('view=flags → GET /stream-radar/flags with filter[...] + pagination', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_artificial_streaming').handler(
      {
        view: 'flags',
        page: 2,
        per_page: 25,
        filters: { status: 'open', severity: 'high', release_id: 9, detected_from: '2026-06-01' },
      },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/stream-radar/flags');
    expect(url).toContain('page=2');
    expect(url).toContain('per_page=25');
    expect(url).toContain('filter[status]=open');
    expect(url).toContain('filter[severity]=high');
    expect(url).toContain('filter[release_id]=9');
    expect(url).toContain('filter[detected_from]=2026-06-01');
  });

  it('preserves a digits-only release ULID in the flags query', async () => {
    const { fetchFn, ctx } = harness();
    const tool = byName('query_artificial_streaming');
    const reference = '00000000000000000000000009';
    const args = z.object(tool.inputShape).parse({
      view: 'flags',
      filters: { release_id: reference },
    });
    await tool.handler(args, ctx);
    expect(lastUrl(fetchFn)).toContain(`filter[release_id]=${reference}`);
  });

  it('view=flag_detail → GET /stream-radar/flags/{flag_id}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_artificial_streaming').handler({ view: 'flag_detail', flag_id: 55 }, ctx);
    expect(lastUrl(fetchFn)).toContain('/stream-radar/flags/55');
  });

  it('view=flag_detail without flag_id → INVALID_SELECTOR naming flag_id, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('query_artificial_streaming').handler({ view: 'flag_detail' }, ctx);
    expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
    expect('error' in r && r.error.message).toContain('flag_id');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('view=records → GET /royalties/artificial-streams with top-level params', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_artificial_streaming').handler(
      { view: 'records', filters: { dsp: 'spotify', release_id: 7 }, cursor: 'abc', per_page: 50 },
      ctx,
    );
    const url = lastUrl(fetchFn);
    expect(url).toContain('/royalties/artificial-streams');
    expect(url).toContain('dsp=spotify');
    expect(url).toContain('release_id=7');
    expect(url).toContain('cursor=abc');
    expect(url).toContain('per_page=50');
    expect(url).not.toContain('filter[');
  });

  it('view=fee_breakdown → GET /artificial-streaming-fee/{period}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('query_artificial_streaming').handler(
      { view: 'fee_breakdown', period: '2026-01' },
      ctx,
    );
    expect(lastUrl(fetchFn)).toContain('/artificial-streaming-fee/2026-01');
  });

  it('view=fee_breakdown without period → INVALID_SELECTOR naming period, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('query_artificial_streaming').handler({ view: 'fee_breakdown' }, ctx);
    expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
    expect('error' in r && r.error.message).toContain('period');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('carries the add-on 403 caveat in the description', () => {
    const desc = byName('query_artificial_streaming').description;
    expect(desc).toContain('optional add-on');
    expect(desc).toContain('403');
  });

  it('projects concise by default: allowlisted fields + ids survive', async () => {
    const payload = {
      data: [{ id: 3, isrc: 'USRC17607839', severity: 'high', analyzer_blob: 'drop me' }],
    };
    const { ctx } = harness(payload);
    const r = await byName('query_artificial_streaming').handler({ view: 'flags' }, ctx);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data._projection).toBe('concise');
    expect(data.data).toEqual([{ id: 3, isrc: 'USRC17607839', severity: 'high' }]);
  });

  it("response_format='detailed' returns the verbatim response", async () => {
    const payload = { data: [{ id: 3, analyzer_blob: 'kept' }] };
    const { ctx } = harness(payload);
    const r = await byName('query_artificial_streaming').handler(
      { view: 'flags', response_format: 'detailed' },
      ctx,
    );
    expect('data' in r && r.data).toEqual(payload);
  });
});

describe('constraint bindings send each field under its wire key', () => {
  // Every bound field carries a distinct sentinel, so a binding that names the
  // wrong field, or the wrong wire key, reads another field's value.
  const SENTINEL: Record<string, unknown> = {
    metrics: ['downloads'],
    platform: 'DEEZER',
    ugc_platform: 'snapchat',
    type: 'albums',
    limit: 41,
    release_id: 42,
    label_id: 43,
    page: 44,
  };
  const insightsBindings = CONSTRAINT_BINDINGS.filter((b) =>
    insightsTools.some((t) => t.name === b.tool),
  );

  async function sentParams(b: (typeof CONSTRAINT_BINDINGS)[number]): Promise<URL> {
    const path = b.op.slice(b.op.indexOf(' ') + 1);
    const args: Record<string, unknown> = {
      start_date: '2026-01-01',
      end_date: '2026-01-31',
      metrics: ['streams'],
    };
    if (b.tool === 'get_analytics_rankings') {
      args.view = path.endsWith('/leaderboards') ? 'leaderboards' : 'placements';
      args.type = 'tracks';
    }
    if (b.tool === 'query_artificial_streaming') {
      args.view = 'flags';
      args.per_page = 25;
    }
    for (const [field, value] of Object.entries(SENTINEL)) {
      if (field !== 'metrics' && field in byName(b.tool).inputShape) args[field] = value;
    }
    args[b.field] = SENTINEL[b.field];
    const { fetchFn, ctx } = harness();
    await byName(b.tool).handler(args, ctx);
    const url = new URL(String(fetchFn.mock.calls[fetchFn.mock.calls.length - 1][0]));
    expect(url.pathname).toBe(`/api/public${path}`);
    return url;
  }

  const expected = (field: string) => {
    const v = SENTINEL[field];
    return Array.isArray(v) ? v.map(String) : [String(v)];
  };

  it('covers every insights binding', () => {
    expect(insightsBindings.length).toBeGreaterThanOrEqual(16);
    for (const b of insightsBindings) expect(b.field in SENTINEL).toBe(true);
  });

  for (const b of insightsBindings) {
    it(`${b.op} ${b.input} ← ${b.tool}.${b.field}`, async () => {
      const url = await sentParams(b);
      expect(url.searchParams.getAll(b.wire)).toEqual(expected(b.field));
    });
  }

  it('the per-binding check fails a binding whose field is swapped with another field', async () => {
    const b = insightsBindings.find(
      (x) => x.tool === 'get_analytics_rankings' && x.field === 'release_id',
    );
    if (!b) throw new Error('release_id binding not found');
    const swapped = { ...b, field: 'label_id' };
    const url = await sentParams(swapped);
    // The wire key carries release_id's sentinel, not the swapped field's.
    expect(url.searchParams.getAll(swapped.wire)).not.toEqual(expected(swapped.field));
    expect(url.searchParams.getAll(swapped.wire)).toEqual(expected('release_id'));
  });
});
