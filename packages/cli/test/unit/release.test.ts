import { describe, expect, it } from 'vitest';
import { run, runReal } from '../helpers.js';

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
        method: 'post',
        args: ['/releases/12/distribute', undefined, { idempotency: true, idempotencyKey: 'k-1' }],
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

  it('short-url posts the release id to the short-url endpoint', async () => {
    const r = await run(['release', 'short-url', '12']);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      { method: 'post', args: ['/releases/short-url', { release_id: 12 }, undefined] },
    ]);
  });
});
