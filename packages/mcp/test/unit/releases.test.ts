import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LabelGridClient } from '@labelgrid/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { COVERAGE, PENDING_DOCS } from '../../src/coverage.js';
import { releaseTools } from '../../src/tools/releases.js';
import { toToolResult } from '../../src/tools/types.js';
import type { ToolContext, ToolDef } from '../../src/tools/types.js';

function harness(payload: unknown = { ok: true }, status = 200) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(payload), { status }));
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
  const t = releaseTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}
function lastUrl(fetchFn: ReturnType<typeof vi.fn>): string {
  return decodeURIComponent(String(fetchFn.mock.calls[fetchFn.mock.calls.length - 1][0]));
}
function lastInit(fetchFn: ReturnType<typeof vi.fn>): RequestInit {
  return fetchFn.mock.calls[fetchFn.mock.calls.length - 1][1] as RequestInit;
}
function lastBody(fetchFn: ReturnType<typeof vi.fn>): unknown {
  const b = lastInit(fetchFn).body;
  return typeof b === 'string' ? JSON.parse(b) : b;
}
function header(fetchFn: ReturnType<typeof vi.fn>, name: string): string | undefined {
  return (lastInit(fetchFn).headers as Record<string, string>)[name];
}

describe('releases toolset shape', () => {
  it('exports the seven consolidated release tools with the contracted gates', () => {
    expect(releaseTools.map((t) => t.name)).toEqual([
      'get_release_review',
      'get_delivery_queue',
      'get_release_profile_protection',
      'get_landing_config',
      'list_track_licenses',
      'run_release_checks',
      'manage_release_links',
      'add_review_issue_note',
      'upload_review_document',
    ]);
    for (const t of releaseTools) expect(t.toolset).toBe('releases');
    expect(byName('upload_review_document').gate).toBe('full_write');
    expect(byName('upload_review_document').annotations).toEqual({ destructiveHint: false });
    for (const name of [
      'get_release_review',
      'get_delivery_queue',
      'get_release_profile_protection',
      'get_landing_config',
      'list_track_licenses',
    ]) {
      expect(byName(name).gate).toBe('read');
      expect(byName(name).annotations.readOnlyHint).toBe(true);
    }
    for (const name of ['run_release_checks', 'manage_release_links', 'add_review_issue_note']) {
      expect(byName(name).gate).toBe('safe_write');
    }
    expect(byName('run_release_checks').annotations.idempotentHint).toBe(true);
  });
});

describe('get_release_review', () => {
  it('requires release_id and view via zod', () => {
    const schema = z.object(byName('get_release_review').inputShape);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ release_id: 1 }).success).toBe(false);
    expect(schema.safeParse({ release_id: 1, view: 'issues' }).success).toBe(true);
    expect(schema.safeParse({ release_id: 1, view: 'summary' }).success).toBe(false);
  });

  it('view=issues → GET /review-issues with release_id as a query param', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_release_review').handler({ release_id: 77, view: 'issues' }, ctx);
    expect(lastInit(fetchFn).method).toBe('GET');
    const url = lastUrl(fetchFn);
    expect(url).toContain('/review-issues');
    expect(url).toContain('release_id=77');
  });

  it('view=quality_report → GET /releases/{id}/quality-report', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_release_review').handler({ release_id: 33, view: 'quality_report' }, ctx);
    expect(lastUrl(fetchFn)).toContain('/releases/33/quality-report');
  });

  it.each([
    ['issues', '/review-issues?release_id=01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['quality_report', '/releases/01ARZ3NDEKTSV4RRFFQ69G5FAV/quality-report'],
    ['documents', '/releases/01ARZ3NDEKTSV4RRFFQ69G5FAV/review-documents?view=summary'],
    ['document_download', '/releases/01ARZ3NDEKTSV4RRFFQ69G5FAV/review-documents/42/download'],
  ])('passes the public release ID unchanged for %s', async (view, path) => {
    const tool = byName('get_release_review');
    const args = z.object(tool.inputShape).parse({
      release_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      view,
      review_document_id: view === 'document_download' ? 42 : undefined,
    });
    const { fetchFn, ctx } = harness({ data: [] });
    await tool.handler(args, ctx);
    expect(lastUrl(fetchFn)).toBe(`https://api.example.test/api/public${path}`);
  });

  it('carries the Preflight QC add-on 403 caveat in the description', () => {
    const desc = byName('get_release_review').description;
    expect(desc).toContain('optional add-on');
    expect(desc).toContain('403');
  });

  it('projects concise by default: allowlisted issue fields + ids survive', async () => {
    const payload = {
      data: [{ id: 4, code: 'artwork_low_res', severity: 'error', internal_blob: 'x'.repeat(50) }],
    };
    const { ctx } = harness(payload);
    const r = await byName('get_release_review').handler({ release_id: 77, view: 'issues' }, ctx);
    expect('data' in r).toBe(true);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data._projection).toBe('concise');
    expect(data.data).toEqual([{ id: 4, code: 'artwork_low_res', severity: 'error' }]);
  });

  it("keeps level, the request text and each note's verdict fields in the concise issues view", async () => {
    const reason =
      'The uploaded document could not be read. Please re-upload it as a PDF or a high-resolution image.';
    const note = (id: number, extra: Record<string, unknown>) => ({
      id,
      author_role: 'customer',
      text: 'See the attached licence.',
      submitted_at: '2026-12-05T09:00:00+00:00',
      ...extra,
    });
    const payload = {
      data: [
        {
          id: '4',
          code: 'artwork_low_res',
          level: 'blocking',
          requires_feedback: true,
          custom_description: 'Please send the licence for track 2.',
          internal_blob: 'x',
          affected_tracks: [{ id: 501, title: 'T', mix_version: 'Original' }],
          notes: [],
        },
        {
          id: '5',
          code: 'artwork_low_res',
          level: 'answered',
          requires_feedback: true,
          custom_description: null,
          notes: [
            note(1, { verdict: 'rejected', awaiting_explanation: false, customer_reason: reason }),
            note(2, { verdict: null, awaiting_explanation: true, customer_reason: reason }),
            note(3, { verdict: null, awaiting_explanation: false, customer_reason: null }),
          ],
        },
      ],
    };
    const { ctx } = harness(payload);
    const r = await byName('get_release_review').handler({ release_id: 77, view: 'issues' }, ctx);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data.data).toEqual([
      {
        id: '4',
        code: 'artwork_low_res',
        level: 'blocking',
        requires_feedback: true,
        custom_description: 'Please send the licence for track 2.',
        affected_tracks: [{ id: 501, title: 'T' }],
        notes: [],
      },
      {
        id: '5',
        code: 'artwork_low_res',
        level: 'answered',
        requires_feedback: true,
        custom_description: null,
        notes: [
          {
            id: 1,
            author_role: 'customer',
            text: 'See the attached licence.',
            submitted_at: '2026-12-05T09:00:00+00:00',
            verdict: 'rejected',
            awaiting_explanation: false,
            customer_reason: reason,
          },
          {
            id: 2,
            author_role: 'customer',
            text: 'See the attached licence.',
            submitted_at: '2026-12-05T09:00:00+00:00',
            verdict: null,
            awaiting_explanation: true,
            customer_reason: reason,
          },
          {
            id: 3,
            author_role: 'customer',
            text: 'See the attached licence.',
            submitted_at: '2026-12-05T09:00:00+00:00',
            verdict: null,
            awaiting_explanation: false,
            customer_reason: null,
          },
        ],
      },
    ]);
  });

  it('keeps allow_user_note on every issue in the concise issues and quality_report views', async () => {
    const issues = () => [
      {
        id: '4',
        code: 'metadata.ai-disclosure-understated',
        level: 'blocking',
        requires_feedback: false,
        allow_user_note: true,
      },
      {
        id: '5',
        code: 'artwork.low-resolution',
        level: 'blocking',
        requires_feedback: true,
        allow_user_note: false,
      },
    ];
    const issuesView = await byName('get_release_review').handler(
      { release_id: 77, view: 'issues' },
      harness({ data: issues() }).ctx,
    );
    const list = ('data' in issuesView ? issuesView.data : null) as {
      data: Record<string, unknown>[];
    };
    expect(list.data[0]).toHaveProperty('allow_user_note', true);
    expect(list.data[1]).toHaveProperty('allow_user_note', false);

    const reportView = await byName('get_release_review').handler(
      { release_id: 77, view: 'quality_report' },
      harness({ data: { issues: issues() } }).ctx,
    );
    const report = ('data' in reportView ? reportView.data : null) as {
      data: { issues: Record<string, unknown>[] };
    };
    expect(report.data.issues[0]).toHaveProperty('allow_user_note', true);
    expect(report.data.issues[1]).toHaveProperty('allow_user_note', false);
  });

  it('get_release_review explains level', () => {
    const desc = byName('get_release_review').description;
    expect(desc).toMatch(
      /`level`: blocking \(fix or answer it\), answered \(waiting on LabelGrid; do not answer again\), requires_feedback \(answer it; a note only when `allow_user_note` is true\), informational/,
    );
    expect(desc).not.toContain('reply with a note');
  });

  it('get_release_review names the document fields and excludes answered issues', () => {
    const desc = byName('get_release_review').description;
    expect(desc).toContain(
      '`accepts_document` true: unless answered, it takes a document of a type in `accepted_document_types` (upload_review_document); it stays true after an upload.',
    );
    expect(desc).toContain('its issues carry the same fields');
  });

  it("response_format='detailed' returns the verbatim response", async () => {
    const payload = { data: [{ id: 4, internal_blob: 'kept' }] };
    const { ctx } = harness(payload);
    const r = await byName('get_release_review').handler(
      { release_id: 77, view: 'issues', response_format: 'detailed' },
      ctx,
    );
    expect('data' in r && r.data).toEqual(payload);
  });

  it('keeps checks_in_progress, stale and hold in both detailed and concise quality reports', async () => {
    const body = () => ({
      data: {
        issues: [{ id: '4', code: 'artwork.low-resolution', level: 'blocking' }],
        report: {
          checks_in_progress: false,
          stale: false,
          hold: true,
          internal_blob: 'drop',
        },
      },
    });
    const detailed = await byName('get_release_review').handler(
      { release_id: 77, view: 'quality_report', response_format: 'detailed' },
      harness(body()).ctx,
    );
    const full = ('data' in detailed ? detailed.data : null) as {
      data: { issues: Record<string, unknown>[]; report: Record<string, unknown> };
    };
    expect(full.data.report).toEqual(body().data.report);
    expect(full.data.issues[0]).toMatchObject({
      id: '4',
      code: 'artwork.low-resolution',
      level: 'blocking',
    });

    const concise = await byName('get_release_review').handler(
      { release_id: 77, view: 'quality_report' },
      harness(body()).ctx,
    );
    const short = ('data' in concise ? concise.data : null) as {
      data: { issues: Record<string, unknown>[]; report?: Record<string, unknown> };
    };
    expect(short.data.issues[0]).toMatchObject({
      id: '4',
      code: 'artwork.low-resolution',
      level: 'blocking',
    });
    expect(short.data.report).toEqual({
      checks_in_progress: false,
      stale: false,
      hold: true,
    });
  });
});

describe('get_release_review view documents', () => {
  const upload = {
    can_upload: false,
    blocked_reason: 'locked',
    max_documents: 50,
    max_file_bytes: 20971520,
    documents_this_round: 1,
    answerable_issue_ids: ['901'],
    answerable_issues: [{ id: '901', accepted_types: ['rights_proof'], scope: 'track' }],
  };
  function doc(id: number, trackCount: number) {
    return {
      id,
      type: 'rights_proof',
      review_issue_id: '901',
      original_filename: `proof-${id}.pdf`,
      mime_type: 'application/pdf',
      size_bytes: 1234,
      whole_release: false,
      tracks: Array.from({ length: trackCount }, (_, i) => ({
        id: 1000 + i,
        title: `A fairly long track title number ${i} for size`,
        mix_version: 'Original Mix',
      })),
      uploaded_at: '2026-11-27T10:00:00+00:00',
    };
  }

  it('→ GET /releases/{id}/review-documents?view=summary', async () => {
    const { fetchFn, ctx } = harness({ data: [], upload });
    await byName('get_release_review').handler({ release_id: 55, view: 'documents' }, ctx);
    expect(lastInit(fetchFn).method).toBe('GET');
    expect(lastUrl(fetchFn)).toBe(
      'https://api.example.test/api/public/releases/55/review-documents?view=summary',
    );
  });

  it('the other views send no view parameter', async () => {
    for (const args of [
      { release_id: 55, view: 'issues' },
      { release_id: 55, view: 'quality_report' },
      { release_id: 55, view: 'document_download', review_document_id: 7 },
    ]) {
      const { fetchFn, ctx } = harness();
      await byName('get_release_review').handler(args, ctx);
      expect(lastUrl(fetchFn)).not.toContain('view=');
    }
  });

  it('keeps a summary row (track_ids, no tracks) as sent', async () => {
    const { tracks: _tracks, ...rest } = doc(9, 0);
    const row = { ...rest, track_ids: [1000, 1001] };
    const { ctx } = harness({ data: [row], upload });
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'documents' },
      ctx,
    );
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data.data).toEqual([row]);
  });

  it('the documents view keeps verdict, verdict_reason and track_ids of each document', async () => {
    const { tracks: _tracks, ...rest } = doc(9, 0);
    const row = {
      ...rest,
      track_ids: [1000],
      verdict: 'insufficient',
      verdict_reason: 'unsigned',
    };
    const wholeRelease = {
      ...rest,
      id: 10,
      whole_release: true,
      track_ids: [],
      verdict: 'insufficient',
      verdict_reason: 'unsigned',
    };
    const { ctx } = harness({ data: [row, wholeRelease], upload });
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'documents' },
      ctx,
    );
    const data = ('data' in r ? r.data : null) as { data: Record<string, unknown>[] };
    expect(data.data[0]).toMatchObject({
      verdict: 'insufficient',
      verdict_reason: 'unsigned',
      track_ids: [1000],
    });
    expect(data.data[1]).toMatchObject({
      id: 10,
      whole_release: true,
      track_ids: [],
      verdict: 'insufficient',
      verdict_reason: 'unsigned',
    });
  });

  it('keeps 20 summary documents of 200 track ids each under the result limit', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => {
      const { tracks: _tracks, ...rest } = doc(i + 1, 0);
      return { ...rest, track_ids: Array.from({ length: 200 }, (_, t) => 1_000_000_000 + t) };
    });
    const { ctx } = harness({ data: rows, upload: { ...upload, max_documents: 20 } });
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'documents' },
      ctx,
    );
    const result = toToolResult(r);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text.length).toBeLessThan(400_000);
    // Every row, with all 200 track ids, comes through unchanged.
    expect(JSON.parse(result.content[0].text).data).toEqual(rows);
  });

  it('a 204 or a body without a data array is INVALID_RESPONSE, never an empty list', async () => {
    for (const make of [
      () => new Response(null, { status: 204 }),
      () => new Response(JSON.stringify({}), { status: 200 }),
      () => new Response(JSON.stringify({ upload }), { status: 200 }),
      () => new Response(JSON.stringify({ data: 'not a list', upload }), { status: 200 }),
    ]) {
      const fetchFn = vi.fn(async () => make());
      const ctx = {
        ...harness().ctx,
        client: new LabelGridClient({
          baseUrl: 'https://api.example.test/api/public',
          token: 'tok',
          fetchFn: fetchFn as unknown as typeof fetch,
          version: 't',
        }),
      };
      const r = await byName('get_release_review').handler(
        { release_id: 55, view: 'documents' },
        ctx,
      );
      expect('error' in r && r.error.code).toBe('INVALID_RESPONSE');
      expect(toToolResult(r).isError).toBe(true);
    }
  });

  it('by default keeps upload whole and reduces each document tracks to track_ids', async () => {
    const { ctx } = harness({ data: [doc(7, 2)], upload });
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'documents' },
      ctx,
    );
    expect('data' in r).toBe(true);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data.upload).toEqual(upload);
    expect(data._projection).toBeUndefined();
    const docs = data.data as Array<Record<string, unknown>>;
    expect(docs[0].track_ids).toEqual([1000, 1001]);
    expect(docs[0].tracks).toBeUndefined();
    expect(docs[0].id).toBe(7);
    expect(docs[0].review_issue_id).toBe('901');
    expect(docs[0].original_filename).toBe('proof-7.pdf');
  });

  it('keeps 50 documents of 200 tracks each a normal result with upload present', async () => {
    const payload = { data: Array.from({ length: 50 }, (_, i) => doc(i + 1, 200)), upload };
    const { ctx } = harness(payload);
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'documents' },
      ctx,
    );
    const result = toToolResult(r);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(parsed.upload).toEqual(upload);
    expect((parsed.data as unknown[]).length).toBe(50);
  });
});

describe('get_release_review view document_download', () => {
  it('without review_document_id → INVALID_SELECTOR and no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'document_download' },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
    expect('error' in r && r.error.message).toContain('review_document_id');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('with an id → GET …/review-documents/{id}/download, the link returned as sent', async () => {
    const link = {
      download_url: 'https://files.example.test/doc.pdf?sig=abc',
      filename: 'proof.pdf',
      expires_at: '2026-11-28T10:20:00+00:00',
    };
    const { fetchFn, ctx } = harness(link);
    const r = await byName('get_release_review').handler(
      { release_id: 55, view: 'document_download', review_document_id: 7 },
      ctx,
    );
    expect(lastUrl(fetchFn)).toBe(
      'https://api.example.test/api/public/releases/55/review-documents/7/download',
    );
    expect('data' in r && r.data).toEqual(link);
  });

  it('accepts review_document_id only as a positive integer (documents list ids as numbers)', () => {
    const schema = z.object(byName('get_release_review').inputShape);
    const base = { release_id: 1, view: 'document_download' };
    expect(schema.safeParse({ ...base, review_document_id: 7 }).success).toBe(true);
    expect(schema.safeParse({ ...base, review_document_id: '7/../x' }).success).toBe(false);
    expect(schema.safeParse({ ...base, review_document_id: 0 }).success).toBe(false);
    expect(schema.safeParse({ ...base, review_document_id: 1.5 }).success).toBe(false);
  });

  it('describes the documents views and the scope of response_format', () => {
    const desc = byName('get_release_review').description;
    expect(desc).toContain('documents');
    expect(desc).toContain('document_download');
    expect(desc.toLowerCase()).toContain('without');
    expect(desc).toMatch(/response_format/);
  });
});

describe('upload_review_document', () => {
  let dir: string;
  let pdf: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-review-doc-'));
    pdf = join(dir, 'rights.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4 proof'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const KEY = 'retry-key-0001';
  const tool = () => byName('upload_review_document');
  const schema = () => z.object(tool().inputShape);

  it('POSTs the exact multipart parts and the Idempotency-Key', async () => {
    const { fetchFn, ctx } = harness({ data: { id: 3 } }, 201);
    const r = await tool().handler(
      {
        release_id: 55,
        file_path: pdf,
        type: 'rights_proof',
        review_issue_id: '901',
        track_ids: [30, 4, 30, 12],
        idempotency_key: KEY,
      },
      ctx,
    );
    expect('data' in r).toBe(true);
    const init = lastInit(fetchFn);
    expect(init.method).toBe('POST');
    expect(lastUrl(fetchFn)).toBe(
      'https://api.example.test/api/public/releases/55/review-documents',
    );
    expect(header(fetchFn, 'Idempotency-Key')).toBe(KEY);
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual([
      'file',
      'type',
      'review_issue_id',
      'track_ids[]',
      'track_ids[]',
      'track_ids[]',
    ]);
    expect((form.get('file') as File).name).toBe('rights.pdf');
    expect((form.get('file') as File).type).toBe('application/pdf');
    expect(form.get('type')).toBe('rights_proof');
    expect(form.get('review_issue_id')).toBe('901');
    expect(form.getAll('track_ids[]')).toEqual(['4', '12', '30']);
  });

  it('sends a general upload (no review_issue_id, no track_ids) as file and type only', async () => {
    const { fetchFn, ctx } = harness({ data: { id: 4 } }, 201);
    await tool().handler(
      { release_id: 55, file_path: pdf, type: 'split_sheet', idempotency_key: KEY },
      ctx,
    );
    const form = lastInit(fetchFn).body as FormData;
    expect([...form.keys()]).toEqual(['file', 'type']);
  });

  it('accepts a string review_issue_id taken from a list response and sends it unchanged', async () => {
    const listed = { answerable_issue_ids: ['123456789012'] };
    const args = {
      release_id: 55,
      file_path: pdf,
      type: 'artist_authorization',
      review_issue_id: listed.answerable_issue_ids[0],
      idempotency_key: KEY,
    };
    expect(schema().safeParse(args).success).toBe(true);
    const { fetchFn, ctx } = harness({ data: { id: 5 } }, 201);
    await tool().handler(args, ctx);
    expect((lastInit(fetchFn).body as FormData).get('review_issue_id')).toBe('123456789012');
  });

  it('sends a numeric review_issue_id as its decimal string', async () => {
    const { fetchFn, ctx } = harness({ data: { id: 6 } }, 201);
    await tool().handler(
      {
        release_id: 55,
        file_path: pdf,
        type: 'rights_proof',
        review_issue_id: 901,
        idempotency_key: KEY,
      },
      ctx,
    );
    expect((lastInit(fetchFn).body as FormData).get('review_issue_id')).toBe('901');
  });

  it('accepts only safe integers as a numeric review_issue_id; a larger id goes as a string', async () => {
    const ok = { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY };
    // JSON 9007199254740993 cannot be held exactly as a number: it is refused.
    const unsafe = JSON.parse('9007199254740993') as number;
    expect(schema().safeParse({ ...ok, review_issue_id: unsafe }).success).toBe(false);
    expect(schema().safeParse({ ...ok, review_issue_id: Number.MAX_SAFE_INTEGER }).success).toBe(
      true,
    );
    const args = { ...ok, review_issue_id: '9007199254740993' };
    expect(schema().safeParse(args).success).toBe(true);
    const { fetchFn, ctx } = harness({ data: { id: 7 } }, 201);
    await tool().handler(args, ctx);
    expect((lastInit(fetchFn).body as FormData).get('review_issue_id')).toBe('9007199254740993');
  });

  it('binds the upload to the identity of the file it checked', async () => {
    const { ctx } = harness({ data: { id: 8 } }, 201);
    const spy = vi.spyOn(ctx.client, 'postMultipart');
    await tool().handler(
      { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    const real = realpathSync(pdf);
    const { dev, ino } = statSync(real, { bigint: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0];
    expect(call[1]).toBe(real);
    expect(call[4]).toEqual({
      idempotency: true,
      idempotencyKey: KEY,
      maxBytes: 20 * 1024 * 1024,
      expectIdentity: { dev, ino },
    });
  });

  it('validates its inputs via zod', () => {
    const ok = { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY };
    expect(schema().safeParse(ok).success).toBe(true);
    // idempotency_key is required and well-formed.
    expect(schema().safeParse({ ...ok, idempotency_key: undefined }).success).toBe(false);
    expect(schema().safeParse({ ...ok, idempotency_key: 'short' }).success).toBe(false);
    expect(schema().safeParse({ ...ok, idempotency_key: 'has space in it' }).success).toBe(false);
    expect(schema().safeParse({ ...ok, idempotency_key: 'k'.repeat(129) }).success).toBe(false);
    expect(schema().safeParse({ ...ok, idempotency_key: 'k'.repeat(128) }).success).toBe(true);
    // type is the five-value enum.
    for (const type of [
      'ai_statement',
      'rights_proof',
      'artist_authorization',
      'split_sheet',
      'remix_authorization',
    ]) {
      expect(schema().safeParse({ ...ok, type }).success).toBe(true);
    }
    expect(schema().safeParse({ ...ok, type: 'invoice' }).success).toBe(false);
    // track_ids: 1–200 positive ids.
    expect(schema().safeParse({ ...ok, track_ids: [] }).success).toBe(false);
    expect(schema().safeParse({ ...ok, track_ids: [1] }).success).toBe(true);
    const many = Array.from({ length: 201 }, (_, i) => i + 1);
    expect(schema().safeParse({ ...ok, track_ids: many.slice(0, 200) }).success).toBe(true);
    expect(schema().safeParse({ ...ok, track_ids: many }).success).toBe(false);
    // review_issue_id: a positive decimal, as a string or a number.
    expect(schema().safeParse({ ...ok, review_issue_id: '901' }).success).toBe(true);
    expect(schema().safeParse({ ...ok, review_issue_id: 901 }).success).toBe(true);
    for (const bad of ['0', '012', '9x', '1e3', ' 9', '-1', '', 0, -3, 1.5]) {
      expect(schema().safeParse({ ...ok, review_issue_id: bad }).success).toBe(false);
    }
  });

  it('refuses a disallowed extension with no HTTP call', async () => {
    const exe = join(dir, 'proof.exe');
    writeFileSync(exe, Buffer.from([0x4d, 0x5a]));
    const { fetchFn, ctx } = harness();
    const r = await tool().handler(
      { release_id: 55, file_path: exe, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses a .pdf symlink to a disallowed file with no HTTP call', async () => {
    const target = join(dir, 'payload.sh');
    writeFileSync(target, 'echo hi');
    const link = join(dir, 'alias.pdf');
    symlinkSync(target, link);
    const { fetchFn, ctx } = harness();
    const r = await tool().handler(
      { release_id: 55, file_path: link, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    [
      422,
      { message: 'Not accepted.', error_code: 'DOCUMENT_TYPE_NOT_ACCEPTED' },
      'DOCUMENT_TYPE_NOT_ACCEPTED',
    ],
    [
      422,
      { message: 'Too large.', error_code: 'DOCUMENT_FILE_TOO_LARGE' },
      'DOCUMENT_FILE_TOO_LARGE',
    ],
    [422, { message: 'Reused.', error_code: 'idempotency_key_reused' }, 'idempotency_key_reused'],
    [
      409,
      { message: 'Processing.', error_code: 'idempotency_key_processing' },
      'idempotency_key_processing',
    ],
    [
      400,
      { message: 'Bad key.', error_code: 'invalid_idempotency_key' },
      'invalid_idempotency_key',
    ],
    [423, { message: 'Locked.', error_code: 'ENTITY_LOCKED' }, 'ENTITY_LOCKED'],
    [403, { message: 'This release cannot take documents.' }, 'FORBIDDEN'],
    [403, { message: 'Forbidden.', error_code: 'RELEASE_NOT_EDITABLE' }, 'RELEASE_NOT_EDITABLE'],
    [429, { message: 'Too many attempts.' }, 'RATE_LIMITED'],
  ])('passes a %i refusal through with its code', async (status, body, code) => {
    const { ctx } = harness(body, status);
    const r = await tool().handler(
      { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect('error' in r && r.error.code).toBe(code);
    expect('error' in r && r.error.status).toBe(status);
  });

  function rawCtx(make: () => Response): ToolContext {
    const fetchFn = vi.fn(async () => make());
    return {
      ...harness().ctx,
      client: new LabelGridClient({
        baseUrl: 'https://api.example.test/api/public',
        token: 'tok',
        fetchFn: fetchFn as unknown as typeof fetch,
        version: 't',
      }),
    };
  }

  it('a marked empty 201 → a stored receipt naming the release and the list', async () => {
    const ctx = rawCtx(
      () =>
        new Response(null, {
          status: 201,
          headers: { 'Idempotency-Response-Unavailable': 'true' },
        }),
    );
    const r = await tool().handler(
      { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect('data' in r).toBe(true);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual([
      'note',
      'record_unavailable',
      'release_id',
      'stored',
    ]);
    expect(data.stored).toBe(true);
    expect(data.record_unavailable).toBe(true);
    expect(data.release_id).toBe(55);
    expect(data.note).toContain('get_release_review view documents');
    expect(toToolResult(r).isError).toBeUndefined();
  });

  it('any other empty success → UNKNOWN_OUTCOME pointing to the document list', async () => {
    for (const status of [201, 200, 204]) {
      const ctx = rawCtx(() => new Response(null, { status }));
      const r = await tool().handler(
        { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
        ctx,
      );
      expect('error' in r && r.error.code).toBe('UNKNOWN_OUTCOME');
      expect('error' in r && r.error.message).toContain('get_release_review view documents');
      expect(toToolResult(r).isError).toBe(true);
    }
  });

  it('a success without a document id → UNKNOWN_OUTCOME', async () => {
    for (const body of ['null', '{"data":null}', '{}', '{"data":{}}', '{"data":{"id":""}}']) {
      const ctx = rawCtx(() => new Response(body, { status: 201 }));
      const r = await tool().handler(
        { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
        ctx,
      );
      expect('error' in r && r.error.code).toBe('UNKNOWN_OUTCOME');
      expect('error' in r && r.error.message).toContain('get_release_review view documents');
    }
  });

  it('a replay whose record was not kept says that nothing new was stored', async () => {
    const ctx = rawCtx(
      () =>
        new Response(null, {
          status: 201,
          headers: { 'Idempotency-Response-Unavailable': 'true', 'Idempotency-Replayed': 'true' },
        }),
    );
    const r = await tool().handler(
      { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect(r).toStrictEqual({
      data: {
        stored: true,
        record_unavailable: true,
        release_id: 55,
        replayed: true,
        note: "An earlier upload with this idempotency_key was stored, but the API did not return its record; this upload stored nothing new. The document may have changed or been removed since; look for it with get_release_review view documents. If it was sent to answer a request, read the request's state with get_release_review view issues: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new idempotency_key.",
      },
    });
    expect(toToolResult(r).isError).toBeUndefined();
  });

  it('a replay without a document id is UNKNOWN_OUTCOME', async () => {
    const ctx = rawCtx(
      () => new Response('{}', { status: 201, headers: { 'Idempotency-Replayed': 'true' } }),
    );
    const r = await tool().handler(
      { release_id: 55, file_path: pdf, type: 'rights_proof', idempotency_key: KEY },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('UNKNOWN_OUTCOME');
    expect(toToolResult(r).isError).toBe(true);
  });

  it('describes the retry rule, a 409 idempotency_key_processing and the 30-minute check', () => {
    const desc = tool().description;
    expect(desc).toContain('Retry with the same token, key, file and arguments;');
    expect(desc).toContain('on 409 idempotency_key_processing, wait and retry (can take 15+ min).');
    expect(desc).toContain('After 30 min, check view documents first.');
  });

  it('a changed file needs a new key', () => {
    expect(tool().description).toContain(
      'After 30 min, check view documents first. A changed file needs a new key.',
    );
  });

  it('a document refusal reaches the result as error.code, whatever its message', async () => {
    const { ctx } = harness(
      { message: 'Something unrelated went wrong.', error_code: 'DOCUMENT_ISSUE_NOT_ACCEPTING' },
      422,
    );
    const r = await tool().handler(
      {
        release_id: 55,
        file_path: pdf,
        type: 'rights_proof',
        review_issue_id: '901',
        idempotency_key: KEY,
      },
      ctx,
    );
    const out = toToolResult(r);
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.content[0].text);
    expect(body.error.code).toBe('DOCUMENT_ISSUE_NOT_ACCEPTING');
    expect(body.error.message).toBe('Something unrelated went wrong.');
    expect(body.error).not.toHaveProperty('error_code');
  });

  it('describes answering a request, a general upload, the retry rule and the limits', () => {
    const desc = tool().description;
    expect(desc).toContain('review_issue_id');
    expect(desc).toContain('answerable_issues');
    expect(desc).toContain('track_ids');
    expect(desc.toLowerCase()).toContain('general');
    expect(desc.toLowerCase()).toContain('same token, key, file and arguments');
    expect(desc).toMatch(/PDF/);
    expect(desc).toContain('20 MB');
  });

  it('upload_review_document names the source of each argument', () => {
    const desc = tool().description;
    expect(desc).toMatch(
      /track_ids: the tracks the file covers, from the issue’s affected_tracks, never from another document’s track_ids; a request with scope track is refused without them; otherwise omit only when the file covers the whole release/,
    );
    expect(desc).toMatch(
      /a proof_documents_required refusal lists issue_ids and document_types for requests that view may omit/,
    );
    expect(desc).toMatch(/Never drop review_issue_id to get an upload through/);
    expect(desc).toContain(
      'pass its review_issue_id and a type in its accepted_document_types: get_release_review view issues (view quality_report during a hold) shows both',
    );
    expect(desc).toContain('answerable_issues (requests an upload can answer now, scope)');
  });

  it('upload_review_document says an upload during a hold does not clear a blocker', () => {
    expect(tool().description).toContain(
      'During a hold an upload starts no new check and does not by itself clear a blocker.',
    );
  });
});

describe('review-document coverage', () => {
  const ops = {
    'GET /releases/{release}/review-documents': 'get_release_review',
    'POST /releases/{release}/review-documents': 'upload_review_document',
    'GET /releases/{release}/review-documents/{reviewDocument}/download': 'get_release_review',
  };
  it('maps the three operations in COVERAGE; they are published, so none is pending', () => {
    for (const [op, toolName] of Object.entries(ops)) {
      expect(COVERAGE[op]).toBe(toolName);
      // Published in the API document: a missing route must fail the live check again.
      expect(PENDING_DOCS[op]).toBeUndefined();
    }
  });
});

describe('get_delivery_queue', () => {
  it('requires release_id and rejects the retired raw-queue selectors', () => {
    const schema = z.object(byName('get_delivery_queue').inputShape).strict();
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ release_id: 21 }).success).toBe(true);
    expect(schema.safeParse({ release_id: 21, outlet_id: 4 }).success).toBe(false);
    expect(schema.safeParse({ release_id: 21, status: 'complete' }).success).toBe(false);
  });

  it.each([
    21,
    '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    '01arz3ndektsv4rrffq69g5fav',
    '00000000000000000000000021',
  ])('passes release identifier %s unchanged to delivery status', async (releaseId) => {
    const tool = byName('get_delivery_queue');
    const args = z.object(tool.inputShape).parse({ release_id: releaseId });
    const { fetchFn, ctx } = harness();
    await tool.handler(args, ctx);
    expect(lastUrl(fetchFn)).toBe(
      `https://api.example.test/api/public/releases/${releaseId}/delivery-status`,
    );
  });

  it('rejects invalid IDs before requesting delivery status', () => {
    const schema = z.object(byName('get_delivery_queue').inputShape);
    for (const invalid of [
      0,
      -1,
      1.5,
      '21e0',
      '21/other',
      '81ARZ3NDEKTSV4RRFFQ69G5FAV',
      '01ARZ3NDEKTSV4RRFFQ69G5FAI',
    ]) {
      expect(schema.safeParse({ release_id: invalid }).success).toBe(false);
    }
  });

  it('projects the shared canonical fixture without changing its semantics', async () => {
    const payload = JSON.parse(
      readFileSync(new URL('../fixtures/delivery-status/live.json', import.meta.url), 'utf8'),
    );
    const { ctx } = harness(payload);
    const r = await byName('get_delivery_queue').handler({ release_id: 123 }, ctx);
    const data = ('data' in r ? r.data : null) as Record<string, unknown>;
    expect(data._projection).toBe('concise');
    expect(data).toEqual({ ...payload, _projection: 'concise' });
  });

  it("response_format='detailed' returns the verbatim response", async () => {
    const payload = { release_id: 1, state: 'not_submitted', outlets: [] };
    const { ctx } = harness(payload);
    const r = await byName('get_delivery_queue').handler(
      { release_id: 1, response_format: 'detailed' },
      ctx,
    );
    expect('data' in r && r.data).toEqual(payload);
  });

  it('preserves the shared canonical error fixtures', async () => {
    const fixtures = JSON.parse(
      readFileSync(new URL('../fixtures/delivery-status/errors.json', import.meta.url), 'utf8'),
    ) as Record<string, { status: number; body: Record<string, unknown> }>;

    for (const fixture of Object.values(fixtures)) {
      const { ctx } = harness(fixture.body, fixture.status);
      const result = await byName('get_delivery_queue').handler({ release_id: 123 }, ctx);

      expect(result).toEqual({
        error: {
          code: fixture.body.error_code,
          message: fixture.body.message,
          status: fixture.status,
          details: fixture.body.details,
        },
      });
    }
  });
});

describe('get_release_profile_protection', () => {
  it('→ GET /releases/{id}/profile-protection', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_release_profile_protection').handler({ release_id: 21 }, ctx);
    expect(lastInit(fetchFn).method).toBe('GET');
    expect(lastUrl(fetchFn)).toContain('/releases/21/profile-protection');
  });
});

describe('get_landing_config', () => {
  it('→ GET /releases/{id}/landing-config', async () => {
    const { fetchFn, ctx } = harness();
    await byName('get_landing_config').handler({ release_id: 21 }, ctx);
    expect(lastInit(fetchFn).method).toBe('GET');
    expect(lastUrl(fetchFn)).toContain('/releases/21/landing-config');
  });
});

describe('list_track_licenses', () => {
  it('without license_id → GET /tracks/{id}/licenses with pagination', async () => {
    const { fetchFn, ctx } = harness();
    await byName('list_track_licenses').handler({ track_id: 8, page: 1, per_page: 20 }, ctx);
    const url = lastUrl(fetchFn);
    expect(url).toContain('/tracks/8/licenses');
    expect(url).not.toContain('/licenses/');
    expect(url).toContain('per_page=20');
  });

  it('with license_id → GET /tracks/{id}/licenses/{licenseId}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('list_track_licenses').handler({ track_id: 8, license_id: 3 }, ctx);
    expect(lastUrl(fetchFn)).toContain('/tracks/8/licenses/3');
  });
});

describe('run_release_checks', () => {
  it('rejects an unknown check via its zod enum', () => {
    const schema = z.object(byName('run_release_checks').inputShape);
    expect(schema.safeParse({ release_id: 1, check: 'lint' }).success).toBe(false);
    expect(schema.safeParse({ release_id: 1, check: 'validate' }).success).toBe(true);
  });

  it('check=validate → POST /releases/{id}/validate WITHOUT an auto Idempotency-Key', async () => {
    const { fetchFn, ctx } = harness();
    await byName('run_release_checks').handler({ release_id: 5, check: 'validate' }, ctx);
    expect(lastInit(fetchFn).method).toBe('POST');
    expect(lastUrl(fetchFn)).toContain('/releases/5/validate');
    expect(header(fetchFn, 'Idempotency-Key')).toBeUndefined();
  });

  it('check=refresh_quality_report → POST /releases/{id}/quality-report/refresh', async () => {
    const { fetchFn, ctx } = harness();
    await byName('run_release_checks').handler(
      { release_id: 5, check: 'refresh_quality_report' },
      ctx,
    );
    expect(lastInit(fetchFn).method).toBe('POST');
    expect(lastUrl(fetchFn)).toContain('/releases/5/quality-report/refresh');
  });

  it('carries the near-read and hourly-budget caveats in the description', () => {
    const desc = byName('run_release_checks').description;
    expect(desc).toContain('changes nothing');
    expect(desc).toContain('hourly refresh budget');
    expect(desc).toContain('errors_structured');
  });
});

describe('manage_release_links', () => {
  it.each([5, '01ARZ3NDEKTSV4RRFFQ69G5FAV'])(
    'puts only the config in the landing-config body for release %s',
    async (releaseId) => {
      const tool = byName('manage_release_links');
      const args = z.object(tool.inputShape).parse({
        release_id: releaseId,
        action: 'update_landing_config',
        config: { config_mode: 'custom', actions: [{ type: 'link' }] },
      });
      const { fetchFn, ctx } = harness();
      await tool.handler(args, ctx);
      expect(lastInit(fetchFn).method).toBe('PUT');
      expect(lastUrl(fetchFn)).toContain(`/releases/${releaseId}/landing-config`);
      expect(lastBody(fetchFn)).toEqual({ config_mode: 'custom', actions: [{ type: 'link' }] });
    },
  );

  it('action=update_landing_config without config → INVALID_SELECTOR naming config, no HTTP call', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('manage_release_links').handler(
      { release_id: 5, action: 'update_landing_config' },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
    expect('error' in r && r.error.message).toContain('config');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([5, '01ARZ3NDEKTSV4RRFFQ69G5FAV', '00000000000000000000000005'])(
    'posts release_id %s unchanged to the short-url endpoint',
    async (releaseId) => {
      const tool = byName('manage_release_links');
      const args = z.object(tool.inputShape).parse({
        release_id: releaseId,
        action: 'create_short_url',
      });
      const { fetchFn, ctx } = harness();
      await tool.handler(args, ctx);
      expect(lastInit(fetchFn).method).toBe('POST');
      expect(lastUrl(fetchFn)).toContain('/releases/short-url');
      expect(lastBody(fetchFn)).toEqual({ release_id: releaseId });
    },
  );

  it.each([0, -1, 1.5, '5', 'not-a-release', '01ARZ3NDEKTSV4RRFFQ69G5FAI'])(
    'rejects invalid release_id %s',
    (releaseId) => {
      const schema = z.object(byName('manage_release_links').inputShape);
      const result = schema.safeParse({ release_id: releaseId, action: 'create_short_url' });
      expect(result.success).toBe(false);
    },
  );

  it('carries the v2 action-list caveat in the description', () => {
    const desc = byName('manage_release_links').description;
    expect(desc).toContain('v2');
    expect(desc).toContain('action-list');
  });
});

describe('add_review_issue_note', () => {
  it('→ POST /review-issues/{id}/notes with note body', async () => {
    const { fetchFn, ctx } = harness();
    await byName('add_review_issue_note').handler({ review_issue_id: 12, note: 'fixed it' }, ctx);
    expect(lastInit(fetchFn).method).toBe('POST');
    expect(lastUrl(fetchFn)).toContain('/review-issues/12/notes');
    expect(lastBody(fetchFn)).toEqual({ note: 'fixed it' });
  });

  it('routes the understated AI disclosure issue to a note', () => {
    const desc = byName('add_review_issue_note').description;
    expect(desc).toMatch(/code metadata\.ai-disclosure-understated takes a note, never a document/);
    expect(desc).not.toContain('DOCUMENT_ISSUE_NOT_ACCEPTING');
  });

  it('takes a note only for an issue whose allow_user_note is true, and names the id source during a hold', () => {
    const desc = byName('add_review_issue_note').description;
    expect(desc).toMatch(/Only if `allow_user_note` is true; else 422 ISSUE_NOTES_NOT_ALLOWED/);
    expect(desc).toContain(
      'comes from get_release_review view issues (view quality_report during a hold).',
    );
  });

  it('a note refusal reaches the result as error.code, whatever its message', async () => {
    const { ctx } = harness(
      { message: 'Something unrelated went wrong.', error_code: 'ISSUE_NOTES_NOT_ALLOWED' },
      422,
    );
    const r = await byName('add_review_issue_note').handler(
      { review_issue_id: '5', note: 'explaining the fix here' },
      ctx,
    );
    const out = toToolResult(r);
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.content[0].text);
    expect(body.error.code).toBe('ISSUE_NOTES_NOT_ALLOWED');
    expect(body.error.message).toBe('Something unrelated went wrong.');
    expect(body.error).not.toHaveProperty('error_code');
  });

  it('accepts the decimal-string id the reads return, through validation and into the URL', async () => {
    const schema = z.object(byName('add_review_issue_note').inputShape);
    const note = 'The sample is cleared for this release.';
    const parsed = schema.safeParse({ review_issue_id: '9007199254740993', note });
    expect(parsed.success).toBe(true);
    const { fetchFn, ctx } = harness();
    await byName('add_review_issue_note').handler(
      (parsed.data ?? {}) as Record<string, unknown>,
      ctx,
    );
    const path = new URL(lastUrl(fetchFn)).pathname;
    expect(path.endsWith('/review-issues/9007199254740993/notes')).toBe(true);
    expect(lastBody(fetchFn)).toEqual({ note });
    expect(schema.safeParse({ review_issue_id: 12, note }).success).toBe(true);
    for (const bad of ['012', '1.5', '', '9012/notes', 0, -1, 1.5]) {
      expect(schema.safeParse({ review_issue_id: bad, note }).success).toBe(false);
    }
  });

  it('says a note call appends and how to reconcile an unobserved one', () => {
    const tool = byName('add_review_issue_note');
    expect(tool.description).toMatch(
      /Each call appends a note and cannot be deduplicated: after an unobserved call, compare get_release_review view issues \(response_format detailed\) with the notes seen before it, and do not resend if unsure/,
    );
    expect(tool.inputShape.note.description).toBe('The note text, 10 to 2,000 characters.');
  });

  it('during a hold counts an unobserved note as in only when the issue level changed to answered', () => {
    const desc = byName('add_review_issue_note').description;
    expect(desc).toContain(
      'During a hold no read lists notes: the note is in only if the issue level changed to answered after the call.',
    );
    expect(desc).toMatch(/do not resend if unsure\. During a hold no read lists notes/);
  });
});
