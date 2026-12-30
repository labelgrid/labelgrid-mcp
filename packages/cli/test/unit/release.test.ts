import { describe, expect, it } from 'vitest';
import { type RealRunResult, run, runReal } from '../helpers.js';

describe('a refused release distribute', () => {
  it('prints the send-back time and requirements under --json', async () => {
    const requirements = [
      {
        code: 9001,
        issue_ids: [9012],
        missing: ['review_document'],
        document_types: ['rights_proof'],
      },
    ];
    const body = {
      message: 'This release still needs supporting documents before it can be resubmitted.',
      error_code: 'proof_documents_required',
      details: { '9001': ['review_document'] },
      sendback_at: '2026-12-01T10:00:00+00:00',
      requirements,
    };
    const r = await runReal(['release', 'distribute', '9', '--yes', '--json'], {
      fetch: () =>
        new Response(JSON.stringify(body), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(r.code).toBe(1);
    const printed = JSON.parse(r.stdout).error;
    expect(printed.sendback_at).toBe('2026-12-01T10:00:00+00:00');
    expect(printed.requirements).toEqual(requirements);
  });
});

describe('release lifecycle commands', () => {
  it('validate posts to the validate endpoint without any confirmation', async () => {
    const r = await run(['release', 'validate', '12']);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('confirm');
    expect(r.calls).toEqual([
      { method: 'post', args: ['/releases/12/validate', undefined, undefined] },
    ]);
  });

  it('distribute is confirm-gated and carries the idempotency option', async () => {
    const blocked = await run(['release', 'distribute', '12'], { answer: '' });
    expect(blocked.code).toBe(1);
    expect(blocked.calls).toHaveLength(0);

    const r = await run(['release', 'distribute', '12', '--yes', '--idempotency-key', 'k-1']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      {
        method: 'exchange',
        args: [
          'POST',
          '/releases/12/distribute',
          { body: undefined, idempotency: true, idempotencyKey: 'k-1' },
        ],
      },
    ]);
  });

  it('takedown is confirm-gated and routes to takedown-all', async () => {
    const blocked = await run(['release', 'takedown', '12'], { answer: 'no thanks' });
    expect(blocked.code).toBe(1);
    expect(blocked.calls).toHaveLength(0);

    const r = await run(['release', 'takedown', '12', '--yes']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      { method: 'post', args: ['/releases/12/takedown-all', undefined, undefined] },
    ]);
  });

  it('confirm-review is confirm-gated like the other final actions', async () => {
    const blocked = await run(['release', 'confirm-review', '12'], { answer: '' });
    expect(blocked.code).toBe(1);
    expect(blocked.calls).toHaveLength(0);

    const r = await run(['release', 'confirm-review', '12', '--yes']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      { method: 'post', args: ['/releases/12/confirm-review', undefined, undefined] },
    ]);
  });

  it('landing-config reads the smart-link configuration', async () => {
    const r = await run(['release', 'landing-config', '12']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ method: 'get', args: ['/releases/12/landing-config', undefined] }]);
  });

  it.each([
    ['12', 12],
    ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['00000000000000000000000012', '00000000000000000000000012'],
  ] as const)('short-url posts %s without changing its identifier type', async (id, expected) => {
    const result = await run(['release', 'short-url', id]);
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      { method: 'post', args: ['/releases/short-url', { release_id: expected }, undefined] },
    ]);
  });

  it.each(['0', '1.5', '1e3', '9007199254740993', '81ARZ3NDEKTSV4RRFFQ69G5FAV'])(
    'short-url rejects invalid or unsafe release id %s before sending',
    async (id) => {
      const result = await run(['release', 'short-url', id]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('ULID');
      expect(result.calls).toHaveLength(0);
    },
  );
});

describe('a repeated distribute', () => {
  const KEY = 'retry-key-1';
  const submitted = { message: 'Release submitted for distribution.', status: 'pending_review' };
  const note =
    'An earlier distribute call for this release with this idempotency key succeeded, and this call submitted nothing new. data is the response to that earlier call, or null when no copy was kept. The release may have changed since, for example been sent back: read its review_status and preflight_hold with `labelgrid catalog get 12 --type release`. Do not repeat the call with a new key only because of this answer: a new idempotency key makes a new submission.';
  const args = (...flags: string[]): string[] => [
    'release',
    'distribute',
    '12',
    '--idempotency-key',
    KEY,
    '--yes',
    ...flags,
  ];
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers });
  const REPLAYED = { 'Idempotency-Replayed': 'true' };
  const expectOneSubmission = (r: RealRunResult): void => {
    expect(r.fetches).toHaveLength(1);
    const { url, init } = r.fetches[0];
    expect(init.method).toBe('POST');
    expect(url).toBe('https://api.labelgrid.com/api/public/releases/12/distribute');
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(KEY);
    expect(init.body).toBeUndefined();
  };

  it('a replayed distribute says nothing new was submitted (--json)', async () => {
    const seen = new Set<string | null>();
    const fetch = (_url: string, init: RequestInit): Response => {
      const key = new Headers(init.headers).get('Idempotency-Key');
      const replayed = seen.has(key);
      seen.add(key);
      return answer(200, submitted, replayed ? REPLAYED : {});
    };
    const first = await runReal(args('--json'), { fetch });
    const second = await runReal(args('--json'), { fetch });
    for (const r of [first, second]) {
      expect(r.code).toBe(0);
      expectOneSubmission(r);
    }
    expect(JSON.parse(first.stdout)).toStrictEqual(submitted);
    expect(JSON.parse(second.stdout)).toStrictEqual({ replayed: true, note, data: submitted });
  });

  it('a replayed distribute is marked in human output', async () => {
    const r = await runReal(args(), { fetch: () => answer(200, submitted, REPLAYED) });
    expect(r.code).toBe(0);
    expectOneSubmission(r);
    expect(r.stdout).toContain('replayed: true\n');
    expect(r.stdout).toContain(`note: ${note}\n`);
  });

  it('an empty distribute replay is reported, not printed as null', async () => {
    const r = await runReal(args('--json'), {
      fetch: () => answer(200, null, { ...REPLAYED, 'Idempotency-Response-Unavailable': 'true' }),
    });
    expect(r.code).toBe(0);
    expectOneSubmission(r);
    expect(JSON.parse(r.stdout)).toStrictEqual({ replayed: true, note, data: null });
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('an idempotency key that is %s is refused before the prompt', async (_name, key) => {
    let prompted = false;
    const r = await runReal(['release', 'distribute', '12', '--idempotency-key', key], {
      readLine: async () => {
        prompted = true;
        return 'y';
      },
      fetch: () => answer(200, submitted),
    });
    expect(r.fetches).toHaveLength(0);
    expect(prompted).toBe(false);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--idempotency-key must not be blank.');
  });

  it('a fresh distribute prints exactly the API body, in both modes', async () => {
    const fetch = () => answer(200, submitted);
    const human = await runReal(args(), { fetch });
    expect(human.code).toBe(0);
    expect(human.stdout).toBe(
      'message: Release submitted for distribution.\nstatus: pending_review\n',
    );
    const json = await runReal(args('--json'), { fetch });
    expect(json.code).toBe(0);
    expect(json.stdout).toBe(`${JSON.stringify(submitted, null, 2)}\n`);
  });

  it('an empty success without a replay header is unchanged', async () => {
    const r = await runReal(args('--json'), { fetch: () => answer(200, null) });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('null\n');
  });

  it.each([409, 422])('a %i with the replay header stays the same error', async (status) => {
    const refusal = {
      message: 'The release cannot be submitted.',
      error_code: 'submission_refused',
      details: { reason: ['not ready'] },
    };
    const plain = await runReal(args('--json'), { fetch: () => answer(status, refusal) });
    const marked = await runReal(args('--json'), {
      fetch: () => answer(status, refusal, REPLAYED),
    });
    expect(marked.code).toBe(1);
    expectOneSubmission(marked);
    expect(marked.stdout).toBe(plain.stdout);
    expect(marked.stderr).toBe(plain.stderr);
    expect(JSON.parse(marked.stdout).error).toMatchObject({
      status,
      message: refusal.message,
      details: refusal.details,
    });
  });
});
