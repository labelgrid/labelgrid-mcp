import { describe, expect, it } from 'vitest';
import { type RealRunResult, run, runReal } from '../helpers.js';

describe('catalog search/get', () => {
  it('search routes to the entity collection with verbatim filters and paging', async () => {
    const r = await run([
      'catalog',
      'search',
      '--type',
      'release',
      '--filter',
      'label_id=5',
      '--filter',
      'is_live=1',
      '--page',
      '2',
      '--per-page',
      '50',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'get',
        args: ['/releases', { page: '2', per_page: '50', filter: { label_id: '5', is_live: '1' } }],
      },
    ]);
  });

  it('search without filters omits the filter object', async () => {
    const r = await run(['catalog', 'search', '--type', 'label']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'get',
        args: ['/labels', { page: undefined, per_page: undefined, filter: undefined }],
      },
    ]);
  });

  it('a malformed --filter pair is a usage error (exit 2)', async () => {
    const r = await run(['catalog', 'search', '--type', 'label', '--filter', 'nopair']);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it('get routes to the entity item endpoint', async () => {
    const r = await run(['catalog', 'get', '7', '--type', 'track']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'get', args: ['/tracks/7', undefined] }]);
  });

  it('an unknown --type is a usage error (exit 2)', async () => {
    const r = await run(['catalog', 'get', '7', '--type', 'playlist']);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });
});

describe('catalog create/update', () => {
  it('create posts the JSON fields to the collection (no idempotency for labels)', async () => {
    const r = await run(['catalog', 'create', '--type', 'label', '--fields', '{"name":"X"}']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'post', args: ['/labels', { name: 'X' }, undefined] }]);
  });

  it('release/track creates carry the idempotency option', async () => {
    const r = await run([
      'catalog',
      'create',
      '--type',
      'release',
      '--fields',
      '{"cat":"C1"}',
      '--idempotency-key',
      'retry-key-1',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'exchange',
        args: [
          'POST',
          '/releases',
          { body: { cat: 'C1' }, idempotency: true, idempotencyKey: 'retry-key-1' },
        ],
      },
    ]);
  });

  it('create with invalid JSON is a usage error (exit 2)', async () => {
    const r = await run(['catalog', 'create', '--type', 'label', '--fields', '{nope']);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it('create without --fields or --fields-file is a usage error (exit 2)', async () => {
    const r = await run(['catalog', 'create', '--type', 'label']);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it('update patches the item endpoint', async () => {
    const r = await run([
      'catalog',
      'update',
      '9',
      '--type',
      'artist',
      '--fields',
      '{"artist_name":"Y"}',
    ]);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'patch', args: ['/artists/9', { artist_name: 'Y' }] }]);
  });
});

describe('catalog delete (destructive)', () => {
  it('is blocked without --yes when the confirmation is declined', async () => {
    const r = await run(['catalog', 'delete', '3', '--type', 'artist'], { answer: 'n' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Aborted');
    expect(r.calls).toHaveLength(0);
  });

  it('proceeds with --yes', async () => {
    const r = await run(['catalog', 'delete', '3', '--type', 'artist', '--yes']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'delete', args: ['/artists/3'] }]);
  });
});

describe('track alias guidance', () => {
  it('points at the catalog group and exits 0 without any API call', async () => {
    const r = await run(['track']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('catalog');
    expect(r.stdout).toContain('--type track');
    expect(r.calls).toHaveLength(0);
  });
});

describe('a repeated release or track create', () => {
  const KEY = 'retry-key-1';
  const REPLAYED = { 'Idempotency-Replayed': 'true' };
  const UNAVAILABLE = { 'Idempotency-Response-Unavailable': 'true' };
  const fields = { cat: 'C1' };
  const record = { id: 77, cat: 'C1', state: 'draft' };
  const NOTES: Record<string, string> = {
    release:
      'An earlier create with this idempotency key succeeded, and this call created nothing new. data is the release as it was then, or null when no copy was kept. It may have been changed or deleted since: read it with `labelgrid catalog get <id> --type release`, where <id> is data.id. When data is null, look for it with `labelgrid catalog search --type release` by the values you sent, and use a record only when exactly one matches. A new idempotency key creates another release.',
    track:
      'An earlier create with this idempotency key succeeded, and this call created nothing new. data is the track as it was then, or null when no copy was kept. It may have been changed or deleted since: read it with `labelgrid catalog get <id> --type track`, where <id> is data.id. When data is null, look for it with `labelgrid catalog search --type track` by the values you sent, and use a record only when exactly one matches. A new idempotency key creates another track.',
  };
  const KINDS = [
    ['release', '/releases'],
    ['track', '/tracks'],
  ];
  const args = (type: string, ...flags: string[]): string[] => [
    'catalog',
    'create',
    '--type',
    type,
    '--fields',
    JSON.stringify(fields),
    '--idempotency-key',
    KEY,
    ...flags,
  ];
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers });
  const expectOneCreate = (r: RealRunResult, path: string, key: string | null = KEY): void => {
    expect(r.fetches).toHaveLength(1);
    const { url, init } = r.fetches[0];
    expect(init.method).toBe('POST');
    expect(url).toBe(`https://api.labelgrid.com/api/public${path}`);
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(key);
    expect(JSON.parse(String(init.body))).toStrictEqual(fields);
  };

  it.each(KINDS)('a replayed %s create is marked', async (type, path) => {
    const seen = new Set<string | null>();
    const fetch = (_url: string, init: RequestInit): Response => {
      const key = new Headers(init.headers).get('Idempotency-Key');
      const replayed = seen.has(key);
      seen.add(key);
      return answer(201, record, replayed ? REPLAYED : {});
    };
    const first = await runReal(args(type, '--json'), { fetch });
    const second = await runReal(args(type, '--json'), { fetch });
    for (const r of [first, second]) {
      expect(r.code).toBe(0);
      expectOneCreate(r, path);
    }
    const created = JSON.parse(first.stdout);
    const repeated = JSON.parse(second.stdout);
    expect(created).toStrictEqual(record);
    expect(repeated).toStrictEqual({ replayed: true, note: NOTES[type], data: record });
    expect(repeated.data.id).toBe(created.id);
  });

  it.each(KINDS)('an empty %s create replay is reported', async (type, path) => {
    const r = await runReal(args(type, '--json'), {
      fetch: () => answer(201, null, { ...REPLAYED, ...UNAVAILABLE }),
    });
    expect(r.code).toBe(0);
    expectOneCreate(r, path);
    expect(JSON.parse(r.stdout)).toStrictEqual({ replayed: true, note: NOTES[type], data: null });
  });

  it.each(KINDS)(
    'an empty %s create marked only as response unavailable is reported',
    async (type, path) => {
      const r = await runReal(args(type, '--json'), {
        fetch: () => answer(201, null, UNAVAILABLE),
      });
      expect(r.code).toBe(0);
      expectOneCreate(r, path);
      expect(JSON.parse(r.stdout)).toStrictEqual({
        replayed: true,
        note: NOTES[type],
        data: null,
      });
    },
  );

  it.each([
    ['release', 'empty', ''],
    ['release', 'whitespace-only', '   '],
    ['track', 'empty', ''],
    ['track', 'whitespace-only', '   '],
  ])('a %s create refuses an idempotency key that is %s', async (type, _name, key) => {
    const r = await runReal(
      ['catalog', 'create', '--type', type, '--fields', '{"cat":"C1"}', '--idempotency-key', key],
      { fetch: () => answer(201, record) },
    );
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--idempotency-key must not be blank.');
  });

  it.each(KINDS)('a fresh %s create prints exactly the API body, in both modes', async (type) => {
    const fetch = () => answer(201, record);
    const human = await runReal(args(type), { fetch });
    expect(human.code).toBe(0);
    expect(human.stdout).toBe('id: 77\ncat: C1\nstate: draft\n');
    const json = await runReal(args(type, '--json'), { fetch });
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify(record, null, 2)}\n`);
  });

  it.each(KINDS)('an empty %s success with neither header is unchanged', async (type) => {
    const r = await runReal(args(type, '--json'), { fetch: () => answer(201, null) });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('null\n');
  });

  it.each([
    ['release', '/releases', 409],
    ['release', '/releases', 422],
    ['track', '/tracks', 409],
    ['track', '/tracks', 422],
  ] as const)(
    'a refused %s create (%s, %i) with the replay header stays the same error',
    async (type, path, status) => {
      const refusal = {
        message: 'The record cannot be created.',
        error_code: 'create_refused',
        details: { cat: ['already used'] },
      };
      const plain = await runReal(args(type, '--json'), { fetch: () => answer(status, refusal) });
      const marked = await runReal(args(type, '--json'), {
        fetch: () => answer(status, refusal, REPLAYED),
      });
      expect(marked.code).toBe(1);
      expectOneCreate(marked, path);
      expect(marked.stdout).toBe(plain.stdout);
      expect(marked.stderr).toBe(plain.stderr);
      expect(JSON.parse(marked.stdout).error).toMatchObject({
        status,
        message: refusal.message,
        details: refusal.details,
      });
    },
  );

  it('a label create sends no key and ignores a replay header', async () => {
    const r = await runReal(args('label', '--json'), {
      fetch: () => answer(201, record, REPLAYED),
    });
    expect(r.code).toBe(0);
    expectOneCreate(r, '/labels', null);
    expect(JSON.parse(r.stdout)).toStrictEqual(record);
  });
});
