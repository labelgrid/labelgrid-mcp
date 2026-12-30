import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LabelGridClient } from '@labelgrid/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { distributionTools } from '../../src/tools/distribution.js';
import { toToolResult } from '../../src/tools/types.js';
import type { ToolContext, ToolDef } from '../../src/tools/types.js';

const BASE = 'https://api.example.test/api/public';
const PRESIGNED = 'https://storage.example.test/upload/target?sig=abc';

function harness() {
  const fetchFn = vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith('/upload-url')) {
      return new Response(
        JSON.stringify({ upload_url: PRESIGNED, key: 'abc/asset.wav', expires_in: 900 }),
        { status: 200 },
      );
    }
    if (u.startsWith('https://storage.example.test')) {
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const client = new LabelGridClient({
    baseUrl: BASE,
    token: 'tok',
    fetchFn: fetchFn as unknown as typeof fetch,
    version: 't',
  });
  const config: Config = {
    baseUrl: BASE,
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
  const t = distributionTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}
function calls(fetchFn: ReturnType<typeof vi.fn>): Array<{ url: string; init: RequestInit }> {
  return fetchFn.mock.calls.map((c) => ({
    url: decodeURIComponent(String(c[0])),
    init: (c[1] ?? {}) as RequestInit,
  }));
}
function last(fetchFn: ReturnType<typeof vi.fn>): { url: string; init: RequestInit } {
  const all = calls(fetchFn);
  return all[all.length - 1];
}

describe('distribution toolset shape', () => {
  it('exports the 7 consolidated distribution tools, every one gated full_write', () => {
    expect(distributionTools.map((t) => t.name)).toEqual([
      'upload_asset',
      'delete_asset',
      'manage_track_license',
      'distribute_release',
      'takedown_release',
      'confirm_review',
      'enable_beatport',
    ]);
    for (const t of distributionTools) {
      expect(t.toolset).toBe('distribution');
      expect(t.gate).toBe('full_write');
    }
  });

  it('marks the destructive tools with destructiveHint; confirm_review is both destructive and idempotent', () => {
    for (const name of [
      'delete_asset',
      'manage_track_license',
      'distribute_release',
      'takedown_release',
      'enable_beatport',
    ]) {
      expect(byName(name).annotations.destructiveHint).toBe(true);
    }
    // confirm_review has an irreversible consequence (destructiveHint) AND is
    // safe to repeat (idempotentHint) — both true.
    expect(byName('confirm_review').annotations.destructiveHint).toBe(true);
    expect(byName('confirm_review').annotations.idempotentHint).toBe(true);
  });

  it('states the consequential nature of distribute, takedown and enable_beatport', () => {
    expect(byName('distribute_release').description.toLowerCase()).toContain('final');
    expect(byName('distribute_release').description.toLowerCase()).toContain('weekly');
    expect(byName('takedown_release').description.toLowerCase()).toMatch(/final|all|remove/);
    expect(byName('enable_beatport').description.toLowerCase()).toContain('confirm the label');
  });

  it('explains a proof_documents_required refusal from its requirements', () => {
    const desc = byName('distribute_release').description;
    expect(desc).toMatch(
      /proof_documents_required carries sendback_at \(latest send-back\) and requirements, one per request code: \{code, issue_code, issue_ids, missing, document_types, insufficient_reasons\}/,
    );
    expect(desc).toMatch(/issue_code \(may be absent\) matches code in view issues/);
    expect(desc).toMatch(
      /insufficient_reasons \(may be absent or empty\): why sent files did not count; if any, check verdicts in view documents and upload a corrected file under a new idempotency_key/,
    );
    expect(desc).toMatch(
      /add new proof covering every track the request is about \(affected_tracks of each issue in get_release_review view issues; if none are listed, ask, do not guess\)/,
    );
    expect(desc).toMatch(
      /upload_review_document with review_issue_id from issue_ids, a type from document_types \(empty: no document answers it\) and track_ids of the tracks the file covers/,
    );
    expect(desc).toMatch(/if missing lists track_license, manage_track_license on each such track/);
    expect(desc).toMatch(/Branch on error code and requirements, not message/);
    expect(desc).not.toContain('any one listed proof');
    expect(desc).not.toContain('any track');
    // The documents view lists files already uploaded; it is not the source of track ids.
    expect(desc).not.toMatch(/track_ids per get_release_review view documents/);
    expect(desc).not.toMatch(/after sendback_at|uploaded after|before the latest/i);
    expect(desc).not.toMatch(/\b\d{4}\b/);
  });

  it('distribute_release says the reasons also count licenses and copies, and when a license is replaced', () => {
    const desc = byName('distribute_release').description;
    expect(desc).toContain(
      'Reasons also count track licenses (no read shows their verdict) and copies of an insufficient file: if no document on that request’s tracks or whole_release is insufficient, ask for a corrected file; replace a license (manage_track_license action update) only if missing lists track_license.',
    );
    expect(desc).toMatch(
      /upload a corrected file under a new idempotency_key\. Reasons also count track licenses/,
    );
    expect(desc).toMatch(
      /only if missing lists track_license\. For each, add new proof covering every track the request is about/,
    );
  });

  it('manage_track_license states what an upload needs', () => {
    const desc = byName('manage_track_license').description;
    expect(desc).toMatch(
      /`upload` attaches a new license — `file_path` and `type` \(cover\/sample\) required; a cover also needs `original_track_link`/,
    );
    expect(desc).toMatch(
      /a track holds one cover: if the upload is refused because one exists, read list_track_licenses and use `update` only to replace that file/,
    );
  });

  it('carries the immutability caveats in the upload/delete descriptions', () => {
    expect(byName('upload_asset').description).toContain('immutable');
    expect(byName('delete_asset').description).toContain('draft');
  });

  it('keeps the draft-only, cover-art and immutability rules in the asset descriptions', () => {
    const del = byName('delete_asset').description;
    expect(del).toContain('Allowed only while the parent release is an editable draft');
    expect(del).toContain('Cover art cannot be deleted');
    expect(byName('upload_asset').description).toContain(
      'All assets become immutable once the release is distributed',
    );
  });
});

describe('upload_asset', () => {
  let dir: string;
  let wav: string;
  let mp4: string;
  let jpg: string;
  let txtPath: string;
  let badSymlink: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-dist-'));
    wav = join(dir, 'song.wav');
    mp4 = join(dir, 'cover.mp4');
    jpg = join(dir, 'cover.jpg');
    txtPath = join(dir, 'notes.txt');
    badSymlink = join(dir, 'art.png');
    writeFileSync(wav, Buffer.from([0x52, 0x49, 0x46, 0x46]));
    writeFileSync(mp4, Buffer.from([0x00, 0x00, 0x00, 0x18]));
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(txtPath, Buffer.from('hello'));
    // A symlink NAMED like an image that points at a non-image file.
    symlinkSync(txtPath, badSymlink);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('target=track_stereo runs the presigned flow against the track file endpoints', async () => {
    const { fetchFn, ctx } = harness();
    await byName('upload_asset').handler({ target: 'track_stereo', id: 42, file_path: wav }, ctx);
    const urls = calls(fetchFn).map((c) => c.url);
    expect(urls[0]).toContain('/tracks/42/files/stereo/upload-url');
    expect(urls).toContain(PRESIGNED);
    expect(urls[urls.length - 1]).toContain('/tracks/42/files/stereo');
  });

  it('target=track_dolby and track_lyrics route to their fileType endpoints', async () => {
    const lrc = join(dir, 'lyrics.lrc');
    writeFileSync(lrc, Buffer.from('[00:01.00] la'));
    const cases: Array<[string, string, string]> = [
      ['track_dolby', wav, '/tracks/7/files/dolby'],
      ['track_lyrics', lrc, '/tracks/7/files/lyrics'],
    ];
    for (const [target, file, path] of cases) {
      const { fetchFn, ctx } = harness();
      await byName('upload_asset').handler({ target, id: 7, file_path: file }, ctx);
      const urls = calls(fetchFn).map((c) => c.url);
      expect(urls[0]).toContain(`${path}/upload-url`);
      expect(urls[urls.length - 1]).toContain(path);
    }
  });

  it('target=release_motion_* runs the presigned flow against the release file endpoints', async () => {
    const cases: Array<[string, string]> = [
      ['release_motion_square', '/releases/42/files/square'],
      ['release_motion_tall', '/releases/42/files/tall'],
    ];
    for (const [target, path] of cases) {
      const { fetchFn, ctx } = harness();
      await byName('upload_asset').handler({ target, id: 42, file_path: mp4 }, ctx);
      const urls = calls(fetchFn).map((c) => c.url);
      expect(urls[0]).toContain(`${path}/upload-url`);
      expect(urls).toContain(PRESIGNED);
      expect(urls[urls.length - 1]).toContain(path);
    }
  });

  it('target=release_cover_art → multipart POST /releases/{r}/photo with the file field', async () => {
    const { fetchFn, ctx } = harness();
    await byName('upload_asset').handler(
      { target: 'release_cover_art', id: 7, file_path: jpg },
      ctx,
    );
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/releases/7/photo');
    const form = last(fetchFn).init.body as FormData;
    expect(form instanceof FormData).toBe(true);
    expect(form.get('file')).toBeTruthy();
  });

  it('rejects a disallowed extension per target, making no HTTP call', async () => {
    const mp3 = join(dir, 'x.mp3');
    writeFileSync(mp3, Buffer.from([0x49, 0x44, 0x33]));
    const flac = join(dir, 'x.flac');
    writeFileSync(flac, Buffer.from([0x66, 0x4c, 0x61, 0x43]));
    const pdf = join(dir, 'x.pdf');
    writeFileSync(pdf, Buffer.from([0x25, 0x50, 0x44, 0x46]));
    const aiff = join(dir, 'x.aiff');
    writeFileSync(aiff, Buffer.from([0x46, 0x4f, 0x52, 0x4d]));
    const cases: Array<[string, string]> = [
      // audio: a .mp3 is not an accepted stereo master.
      ['track_stereo', mp3],
      // the API accepts WAV and FLAC stereo masters only — an AIFF is refused.
      ['track_stereo', aiff],
      // dolby accepts WAV only — a .flac must be rejected.
      ['track_dolby', flac],
      // lyrics: a .wav is not a lyrics file.
      ['track_lyrics', wav],
      // animated cover: a .wav is not a video.
      ['release_motion_square', wav],
      // static artwork: a .pdf is not an image.
      ['release_cover_art', pdf],
    ];
    for (const [target, file] of cases) {
      const { fetchFn, ctx } = harness();
      const r = await byName('upload_asset').handler({ target, id: 42, file_path: file }, ctx);
      expect('error' in r && r.error.code).toBe('FILE_TYPE_NOT_ALLOWED');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('rejects an image-named symlink that resolves to a non-image file (symlink resolution)', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('upload_asset').handler(
      { target: 'release_cover_art', id: 7, file_path: badSymlink },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns FILE_NOT_FOUND without any HTTP call for a missing file', async () => {
    const { fetchFn, ctx } = harness();
    const r = await byName('upload_asset').handler(
      { target: 'track_stereo', id: 42, file_path: join(dir, 'missing.wav') },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_NOT_FOUND');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects an unknown target via its zod enum', () => {
    const schema = z.object(byName('upload_asset').inputShape);
    expect(schema.safeParse({ target: 'track_video', id: 1, file_path: 'x.mp4' }).success).toBe(
      false,
    );
  });
});

describe('delete_asset', () => {
  it('track targets → DELETE /tracks/{t}/files/{type}', async () => {
    const cases: Array<[string, string]> = [
      ['track_stereo', '/tracks/5/files/stereo'],
      ['track_dolby', '/tracks/5/files/dolby'],
      ['track_lyrics', '/tracks/5/files/lyrics'],
    ];
    for (const [target, path] of cases) {
      const { fetchFn, ctx } = harness();
      await byName('delete_asset').handler({ target, id: 5 }, ctx);
      expect(last(fetchFn).init.method).toBe('DELETE');
      expect(last(fetchFn).url).toContain(path);
    }
  });

  it('release motion targets → DELETE /releases/{r}/files/{assetType}', async () => {
    const cases: Array<[string, string]> = [
      ['release_motion_square', '/releases/5/files/square'],
      ['release_motion_tall', '/releases/5/files/tall'],
    ];
    for (const [target, path] of cases) {
      const { fetchFn, ctx } = harness();
      await byName('delete_asset').handler({ target, id: 5 }, ctx);
      expect(last(fetchFn).init.method).toBe('DELETE');
      expect(last(fetchFn).url).toContain(path);
    }
  });

  it('does not offer cover art (no delete endpoint) — rejected by the zod enum', () => {
    const schema = z.object(byName('delete_asset').inputShape);
    expect(schema.safeParse({ target: 'release_cover_art', id: 1 }).success).toBe(false);
  });
});

describe('manage_track_license', () => {
  let dir: string;
  let pdf: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-lic-'));
    pdf = join(dir, 'license.pdf');
    writeFileSync(pdf, Buffer.from([0x25, 0x50, 0x44, 0x46]));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('action=upload → multipart POST /tracks/{t}/licenses with the type field', async () => {
    const { fetchFn, ctx } = harness();
    await byName('manage_track_license').handler(
      {
        action: 'upload',
        track_id: 5,
        file_path: pdf,
        type: 'cover',
        license_id: 'LIC-42',
        license_provider: 'licensing_agency',
      },
      ctx,
    );
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/tracks/5/licenses');
    const form = last(fetchFn).init.body as FormData;
    expect(form instanceof FormData).toBe(true);
    expect(form.get('file')).toBeTruthy();
    expect(form.get('type')).toBe('cover');
    expect(form.get('license_id')).toBe('LIC-42');
    expect(form.get('license_provider')).toBe('licensing_agency');
  });

  it('action=update → multipart POST /tracks/{t}/licenses/{id}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('manage_track_license').handler(
      {
        action: 'update',
        track_id: 5,
        track_license_id: 8,
        file_path: pdf,
        license_provider: 'direct_from_publisher',
      },
      ctx,
    );
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/tracks/5/licenses/8');
    const form = last(fetchFn).init.body as FormData;
    expect(form instanceof FormData).toBe(true);
    expect(form.get('license_provider')).toBe('direct_from_publisher');
  });

  it('action=delete → DELETE /tracks/{t}/licenses/{id}', async () => {
    const { fetchFn, ctx } = harness();
    await byName('manage_track_license').handler(
      { action: 'delete', track_id: 5, track_license_id: 8 },
      ctx,
    );
    expect(last(fetchFn).init.method).toBe('DELETE');
    expect(last(fetchFn).url).toContain('/tracks/5/licenses/8');
  });

  it('update/delete without track_license_id → INVALID_SELECTOR naming it, no HTTP call', async () => {
    for (const action of ['update', 'delete']) {
      const { fetchFn, ctx } = harness();
      const r = await byName('manage_track_license').handler(
        { action, track_id: 5, file_path: pdf },
        ctx,
      );
      expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
      expect('error' in r && r.error.message).toContain('track_license_id');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('upload/update without file_path → INVALID_SELECTOR naming it, no HTTP call', async () => {
    const cases: Array<Record<string, unknown>> = [
      { action: 'upload', track_id: 5, type: 'cover' },
      { action: 'update', track_id: 5, track_license_id: 8 },
    ];
    for (const args of cases) {
      const { fetchFn, ctx } = harness();
      const r = await byName('manage_track_license').handler(args, ctx);
      expect('error' in r && r.error.code).toBe('INVALID_SELECTOR');
      expect('error' in r && r.error.message).toContain('file_path');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it('rejects a non-license extension with FILE_TYPE_NOT_ALLOWED and no HTTP call', async () => {
    const wav = join(dir, 'x.wav');
    writeFileSync(wav, Buffer.from([0x52, 0x49, 0x46, 0x46]));
    const { fetchFn, ctx } = harness();
    const r = await byName('manage_track_license').handler(
      { action: 'upload', track_id: 5, file_path: wav, type: 'cover' },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('standalone distribution actions', () => {
  it('distribute_release → POST /releases/{r}/distribute with an idempotency key', async () => {
    const { fetchFn, ctx } = harness();
    await byName('distribute_release').handler({ release_id: 9 }, ctx);
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/releases/9/distribute');
    expect(new Headers(last(fetchFn).init.headers).get('idempotency-key')).toBeTruthy();
  });

  it('distribute_release forwards a caller-supplied idempotency_key verbatim', async () => {
    const { fetchFn, ctx } = harness();
    await byName('distribute_release').handler(
      { release_id: 9, idempotency_key: 'reuse-this-key' },
      ctx,
    );
    expect(new Headers(last(fetchFn).init.headers).get('idempotency-key')).toBe('reuse-this-key');
  });

  it('takedown_release → POST /releases/{r}/takedown-all', async () => {
    const { fetchFn, ctx } = harness();
    await byName('takedown_release').handler({ release_id: 9 }, ctx);
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/releases/9/takedown-all');
  });

  it('confirm_review → POST /releases/{r}/confirm-review', async () => {
    const { fetchFn, ctx } = harness();
    await byName('confirm_review').handler({ release_id: 9 }, ctx);
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/releases/9/confirm-review');
  });

  it('confirm_review preserves blocking issues returned by the API', async () => {
    const blockingIssues = [
      { id: 17, code: 'release_title_format' },
      { id: 23, code: 'cover_art_text' },
    ];
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: 'Resolve the blocking issues before confirming review.',
            error_code: 'blocking_issues_open',
            blocking_issues: blockingIssues,
          }),
          { status: 409 },
        ),
    );
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: fetchFn as unknown as typeof fetch,
      version: 't',
    });
    const { ctx } = harness();
    const result = await byName('confirm_review').handler({ release_id: 9 }, { ...ctx, client });

    expect(result).toEqual({
      error: expect.objectContaining({
        code: 'blocking_issues_open',
        status: 409,
        blocking_issues: blockingIssues,
      }),
    });
  });

  it('confirm_review finds a blocker by id, refreshes after a fix and matches it again by code', () => {
    const desc = byName('confirm_review').description;
    expect(desc).toMatch(
      /blocking_issues_open lists each blocker's id and code: find it by id in get_release_review view quality_report; answer with a note only if its requires_feedback and allow_user_note are both true, else fix it/,
    );
    expect(desc).not.toContain('answer with a review-issue note before retrying');
    expect(desc).toContain('Re-read before retrying; stop if still blocking.');
    expect(desc).toContain(
      'else fix it, run refresh_quality_report (refused: stop), then read the report detailed (hold false: stop) until checks_in_progress and stale are false and match the blocker by code (its id can change; none with that code: cleared). Re-read before retrying; stop if still blocking.',
    );
    expect(desc).not.toContain('then run refresh_quality_report. Re-read');
    expect(desc).toContain(
      'A document (accepts_document true) does not by itself clear a blocker.',
    );
  });

  it('a blocking_issues_open refusal reaches the result with each blocker as id and code only', async () => {
    const blockingIssues = [
      { id: '17', code: 'release_title_format' },
      { id: '23', code: 'cover_art_text' },
    ];
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: 'Resolve the blocking issues before confirming review.',
            error_code: 'blocking_issues_open',
            blocking_issues: blockingIssues,
          }),
          { status: 409 },
        ),
    );
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: fetchFn as unknown as typeof fetch,
      version: 't',
    });
    const { ctx } = harness();
    const result = await byName('confirm_review').handler({ release_id: 9 }, { ...ctx, client });
    const out = toToolResult(result);
    expect(out.isError).toBe(true);
    const body = JSON.parse(out.content[0].text);
    expect(body.error.code).toBe('blocking_issues_open');
    expect(body.error.blocking_issues).toEqual(blockingIssues);
    for (const entry of body.error.blocking_issues) {
      expect(Object.keys(entry)).toEqual(['id', 'code']);
    }
  });

  it('distribute_release returns the send-back time and requirements of a proof refusal', async () => {
    const details = { '9001': ['track_license', 'review_document'] };
    const sentBackAt = '2026-12-03T10:15:00+00:00';
    const requirements = [
      {
        code: 9001,
        issue_ids: [9012, 9013],
        missing: ['track_license', 'review_document'],
        document_types: ['rights_proof'],
        extra: ['kept'],
      },
    ];
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: 'This release still needs supporting documents before it can be resubmitted.',
            error_code: 'proof_documents_required',
            details,
            sendback_at: sentBackAt,
            requirements,
          }),
          { status: 422 },
        ),
    );
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: fetchFn as unknown as typeof fetch,
      version: 't',
    });
    const { ctx } = harness();
    const result = await byName('distribute_release').handler(
      { release_id: 9 },
      { ...ctx, client },
    );

    expect(result).toEqual({
      error: expect.objectContaining({
        code: 'proof_documents_required',
        status: 422,
        details,
        sendback_at: sentBackAt,
        requirements,
      }),
    });
  });

  it('distribute_release returns issue_code and insufficient_reasons of each requirement unchanged', async () => {
    const requirements = [
      {
        code: 9001,
        issue_code: 'distribution.territory-conflict',
        issue_ids: [9012],
        missing: ['review_document'],
        document_types: ['rights_proof'],
        insufficient_reasons: ['unsigned', 'track_not_named'],
      },
      { code: 9002, issue_ids: [9013], missing: ['track_license'], document_types: [] },
      {
        code: 9003,
        issue_ids: [9014],
        missing: ['review_document'],
        document_types: ['rights_proof'],
        insufficient_reasons: [],
      },
      {
        code: 9004,
        issue_code: 'distribution.missing-licence',
        issue_ids: [9015],
        missing: ['track_license'],
        document_types: [],
      },
    ];
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: 'This release still needs supporting documents before it can be resubmitted.',
            error_code: 'proof_documents_required',
            sendback_at: '2026-12-03T10:15:00+00:00',
            requirements,
          }),
          { status: 422 },
        ),
    );
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: fetchFn as unknown as typeof fetch,
      version: 't',
    });
    const { ctx } = harness();
    const result = await byName('distribute_release').handler(
      { release_id: 9 },
      { ...ctx, client },
    );
    expect('error' in result && (result.error as Record<string, unknown>).requirements).toEqual(
      requirements,
    );
  });

  it('enable_beatport → POST /labels/{id}/enable-beatport with the onboarding body', async () => {
    const { fetchFn, ctx } = harness();
    await byName('enable_beatport').handler(
      {
        label_id: 3,
        is_label_listed_on_beatport: true,
        record_label_name: 'Night Shift',
        beatport_genres: ['House', 'Techno'],
      },
      ctx,
    );
    expect(last(fetchFn).init.method).toBe('POST');
    expect(last(fetchFn).url).toContain('/labels/3/enable-beatport');
    expect(JSON.parse(String(last(fetchFn).init.body))).toEqual({
      is_label_listed_on_beatport: true,
      record_label_name: 'Night Shift',
      beatport_genres: ['House', 'Techno'],
    });
  });

  it('enable_beatport requires the listing flag and at least one genre via zod', () => {
    const schema = z.object(byName('enable_beatport').inputShape);
    // Only the flag is missing, so its requiredness alone decides the result.
    expect(schema.safeParse({ label_id: 3, beatport_genres: ['House'] }).success).toBe(false);
    expect(
      schema.safeParse({ label_id: 3, is_label_listed_on_beatport: false, beatport_genres: [] })
        .success,
    ).toBe(false);
    expect(
      schema.safeParse({ label_id: 3, is_label_listed_on_beatport: false, beatport_genres: ['  '] })
        .success,
    ).toBe(false);
    expect(
      schema.safeParse({
        label_id: 3,
        is_label_listed_on_beatport: false,
        beatport_genres: ['House'],
      }).success,
    ).toBe(true);
  });

  it('enable_beatport refuses a listed label with no name before any request', async () => {
    for (const record_label_name of [undefined, '   ']) {
      const { fetchFn, ctx } = harness();
      const r = await byName('enable_beatport').handler(
        {
          label_id: 3,
          is_label_listed_on_beatport: true,
          record_label_name,
          beatport_genres: ['House'],
        },
        ctx,
      );
      expect('error' in r && r.error.message).toContain('record_label_name');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });
});

describe('multipart upload bounds and FIFO safety', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-dist-bounds-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO immediately on release_cover_art and manage_track_license without hanging',
    async () => {
      const fifoArt = join(dir, 'hang.jpg');
      const fifoPdf = join(dir, 'hang.pdf');
      execFileSync('mkfifo', [fifoArt]);
      execFileSync('mkfifo', [fifoPdf]);

      const { fetchFn: fetchArt, ctx: ctxArt } = harness();
      const artRes = await byName('upload_asset').handler(
        { target: 'release_cover_art', id: 7, file_path: fifoArt },
        ctxArt,
      );
      expect('error' in artRes && artRes.error.code).toBe('FILE_NOT_FOUND');
      expect(fetchArt).not.toHaveBeenCalled();

      const { fetchFn: fetchLic, ctx: ctxLic } = harness();
      const licRes = await byName('manage_track_license').handler(
        { action: 'upload', track_id: 5, file_path: fifoPdf, type: 'sample' },
        ctxLic,
      );
      expect('error' in licRes && licRes.error.code).toBe('FILE_NOT_FOUND');
      expect(fetchLic).not.toHaveBeenCalled();
    },
  );

  it('rejects a track license file over the 10 MiB API limit with FILE_TOO_LARGE and no HTTP call', async () => {
    const bigPdf = join(dir, 'over-10mb.pdf');
    writeFileSync(bigPdf, Buffer.alloc(10 * 1024 * 1024 + 1, 0x25));
    const { fetchFn, ctx } = harness();
    const r = await byName('manage_track_license').handler(
      { action: 'upload', track_id: 5, file_path: bigPdf, type: 'sample' },
      ctx,
    );
    expect('error' in r && r.error.code).toBe('FILE_TOO_LARGE');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
