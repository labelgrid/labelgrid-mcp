import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultResendSignal } from '../../src/context.js';
import { WRITE_ACK_TIMEOUT_MS } from '../../src/output.js';
import { buildProgram } from '../../src/program.js';
import { Buf, TEST_TOKEN, makeStubClient, run, runReal } from '../helpers.js';

const API = 'https://api.example.test/api/public';
const ENV = { LABELGRID_API_TOKEN: TEST_TOKEN, LABELGRID_API_URL: API };
const SIGNATURE = 'SIGzq81xkPq7Vt3';
/** A release public id: a 26-character ULID. */
const ULID = '01JD3X5Y7Z9ABCDEFGHJKMNPQR';
const SIGNED_URL = `https://storage.example.test/rd/proof.pdf?X-Amz-Expires=1200&X-Amz-Signature=${SIGNATURE}`;

let dir: string;
let pdfPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lg-cli-review-docs-'));
  pdfPath = join(dir, 'proof.pdf');
  writeFileSync(pdfPath, '%PDF-1.4 proof bytes');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function header(init: RequestInit, name: string): string | null {
  return new Headers(init.headers as HeadersInit | undefined).get(name);
}

/**
 * Points os.tmpdir() at a fresh directory for the duration of `fn`, so a test
 * can see the private copy an upload makes and prove it is removed.
 */
async function withPrivateTmp(fn: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = mkdtempSync(join(dir, 'tmproot-'));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    await fn(tmp);
  } finally {
    // Assigning undefined would store the string "undefined".
    if (saved === undefined) Reflect.deleteProperty(process.env, 'TMPDIR');
    else process.env.TMPDIR = saved;
  }
}

/** Polls until `check` holds or about two seconds pass; returns whether it held. */
async function waitFor(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

/** Lets the event loop turn `n` times. */
async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const created = {
  data: {
    id: 31,
    type: 'rights_proof',
    review_issue_id: '901',
    original_filename: 'proof.pdf',
    whole_release: false,
  },
};

describe('review documents', () => {
  const payload = {
    data: [],
    upload: {
      can_upload: false,
      blocked_reason: 'locked',
      max_documents: 50,
      max_file_bytes: 20971520,
      documents_this_round: 0,
      answerable_issue_ids: ['901', '902'],
      answerable_issues: [
        { id: '901', accepted_types: ['rights_proof', 'artist_authorization'], scope: 'track' },
        { id: '902', accepted_types: ['split_sheet'], scope: 'release' },
      ],
    },
  };

  it('renders the empty list, can_upload and each answerable issue in human mode', async () => {
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(payload),
    });
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0].url).toBe(`${API}/releases/55/review-documents?view=summary`);
    expect(r.fetches[0].init.method).toBe('GET');
    expect(r.stdout).toContain('(no rows)');
    expect(r.stdout).toContain('can_upload: false');
    expect(r.stdout).toMatch(/review issue 901/);
    expect(r.stdout).toContain('rights_proof, artist_authorization');
    expect(r.stdout).toMatch(/901[^\n]*track/);
    expect(r.stdout).toMatch(/review issue 902[^\n]*split_sheet[^\n]*whole release/);
  });

  it('--json prints the full response unchanged', async () => {
    const withExtra = { ...payload, extra_field: { kept: true } };
    const r = await runReal(['--json', 'review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(withExtra),
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(withExtra);
  });

  it('renders each document row in human mode', async () => {
    const rows = {
      ...payload,
      data: [
        {
          id: 31,
          type: 'rights_proof',
          review_issue_id: '901',
          original_filename: 'proof.pdf',
          size_bytes: 52_431,
          whole_release: false,
          tracks: [{ id: 7, title: 'A', mix_version: '' }],
          uploaded_at: '2026-11-29T10:00:00+00:00',
        },
        {
          id: 32,
          type: 'split_sheet',
          review_issue_id: null,
          original_filename: 'splits.png',
          size_bytes: 1200,
          whole_release: true,
          tracks: [],
          uploaded_at: '2026-11-29T11:00:00+00:00',
        },
      ],
    };
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(rows),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain('(no rows)');
    expect(r.stdout).toMatch(/31\s+rights_proof\s+901\s+proof\.pdf\s+52431\s+7\s+2026-11-29T10/);
    expect(r.stdout).toMatch(
      /32\s+split_sheet\s+splits\.png\s+1200\s+whole release\s+2026-11-29T11/,
    );
  });

  it('escapes control characters in a filename shown in the table', async () => {
    const evil = {
      ...payload,
      data: [
        {
          id: 33,
          type: 'rights_proof',
          original_filename: 'a\nfake row\u001b[2J\u009b.pdf',
          size_bytes: 10,
          whole_release: true,
        },
      ],
    };
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(evil),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('a\\x0afake row\\x1b[2J\\x9b.pdf');
    expect(r.stdout).not.toContain('\u001b');
    expect(r.stdout).not.toContain('\u009b');
    expect(r.stdout).not.toContain('a\nfake row');
  });

  it('escapes format characters, line separators and a literal backslash in the table', async () => {
    const tricky = {
      ...payload,
      data: [
        {
          id: 34,
          type: 'rights_proof',
          original_filename: 'proof‮fdp.exe ⁦.pdf',
          size_bytes: 10,
          whole_release: true,
        },
        {
          id: 35,
          type: 'rights_proof',
          original_filename: 'lit\\x0a.pdf',
          size_bytes: 10,
          whole_release: true,
        },
      ],
    };
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(tricky),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('proof\\u{202e}fdp.exe\\u{2028}\\u{2066}.pdf');
    expect(r.stdout).not.toContain('‮');
    expect(r.stdout).not.toContain(' ');
    expect(r.stdout).not.toContain('⁦');
    // A literal backslash is doubled, so it never reads as an escape.
    expect(r.stdout).toContain('lit\\\\x0a.pdf');
  });

  it('prints max_file_bytes when the response gives it', async () => {
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json({ ...payload, upload: { ...payload.upload, max_file_bytes: 8388608 } }),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('max file size: 8388608 bytes');
  });

  it('says when an --issue upload is accepted and where the affected tracks are shown', async () => {
    const rule =
      'an upload with --issue <id> is accepted when its type is listed and it covers a track the request is about, or the whole release for a whole-release request';
    const pointer =
      '`labelgrid review issues --release 55 --json` lists the tracks a request is about (affected_tracks); if it lists none, confirm the tracks before uploading';
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(payload),
    });
    expect(r.stdout).toContain(
      `  answerable requests (${rule}, even though can_upload is false; ${pointer}):\n`,
    );
    const open = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json({ ...payload, upload: { ...payload.upload, can_upload: true } }),
    });
    expect(open.stdout).toContain(`  answerable requests (${rule}; ${pointer}):\n`);
  });

  it('the help no longer says "returned in full" and says each document lists its track ids', () => {
    const review = buildProgram().commands.find((c) => c.name() === 'review');
    const docs = review?.commands.find((c) => c.name() === 'documents');
    const desc = docs?.description() ?? '';
    expect(desc).not.toContain('returned in full');
    expect(desc).toContain('the ids of the tracks it covers');
  });

  it('a 204 or a body without a data array is an error, in both modes', async () => {
    const bodies: Array<() => Response> = [
      () => new Response(null, { status: 204 }),
      () => json({ upload: payload.upload }),
      () => json({ data: 'not a list', upload: payload.upload }),
    ];
    for (const body of bodies) {
      for (const flags of [[], ['--json']]) {
        const r = await runReal([...flags, 'review', 'documents', '--release', '55'], {
          env: ENV,
          fetch: body,
        });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('INVALID_RESPONSE');
        expect(r.stdout).not.toContain('(no rows)');
        expect(r.stdout).not.toContain('answerable requests: none');
      }
    }
  });

  it('an invalid --release is a usage error and makes no fetch', async () => {
    for (const bad of ['abc', '0', '012', '-3', '5.5', '', '..', '.', '12/..', `${ULID}X`]) {
      const r = await runReal(['review', 'documents', '--release', bad], {
        env: ENV,
        fetch: () => json(payload),
      });
      expect(r.code).toBe(2);
      expect(r.fetches).toHaveLength(0);
    }
  });

  it('a release public id (a ULID) reaches the route', async () => {
    const r = await runReal(['review', 'documents', '--release', ULID], {
      env: ENV,
      fetch: () => json(payload),
    });
    expect(r.code).toBe(0);
    expect(r.fetches[0].url).toBe(`${API}/releases/${ULID}/review-documents?view=summary`);
  });

  it('renders the track column from a summary row (track_ids); an empty list is not whole release', async () => {
    const rows = {
      ...payload,
      data: [
        {
          id: 41,
          type: 'rights_proof',
          review_issue_id: '901',
          original_filename: 'proof.pdf',
          size_bytes: 500,
          whole_release: false,
          track_ids: [7, 8],
          uploaded_at: '2026-11-29T10:00:00+00:00',
        },
        {
          id: 42,
          type: 'rights_proof',
          review_issue_id: '901',
          original_filename: 'other.pdf',
          size_bytes: 600,
          whole_release: false,
          track_ids: [],
          uploaded_at: '2026-11-29T12:00:00+00:00',
        },
      ],
    };
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(rows),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/41\s+rights_proof\s+901\s+proof\.pdf\s+500\s+7, 8\s+2026-11-29T10/);
    expect(r.stdout).toMatch(/42\s+rights_proof\s+901\s+other\.pdf\s+600\s+2026-11-29T12/);
    expect(r.stdout).not.toMatch(/42[^\n]*whole release/);
  });

  it('prints the release count against the limit, the round count, and the at-limit rule', async () => {
    const twenty = {
      data: Array.from({ length: 20 }, (_, i) => ({
        id: 100 + i,
        type: 'rights_proof',
        review_issue_id: null,
        original_filename: `doc-${i}.pdf`,
        size_bytes: 10,
        whole_release: true,
        track_ids: [],
        uploaded_at: '2026-11-29T10:00:00+00:00',
      })),
      upload: { ...payload.upload, max_documents: 20, documents_this_round: 2 },
    };
    const r = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json(twenty),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('  documents on the release: 20 of 20\n');
    expect(r.stdout).toContain('  documents this round: 2\n');
    expect(r.stdout).not.toContain('documents this round: 2 of');
    expect(r.stdout).toContain(
      '  at the limit: only an upload answering a listed request is accepted.\n',
    );
    const below = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json({ ...twenty, data: twenty.data.slice(0, 19) }),
    });
    expect(below.stdout).toContain('  documents on the release: 19 of 20\n');
    expect(below.stdout).not.toContain('at the limit');
    // A release can hold more than the limit; it is still at the limit.
    const over = await runReal(['review', 'documents', '--release', '55'], {
      env: ENV,
      fetch: () => json({ ...twenty, data: [...twenty.data, { ...twenty.data[0], id: 999 }] }),
    });
    expect(over.stdout).toContain('  documents on the release: 21 of 20\n');
    expect(over.stdout).toContain(
      '  at the limit: only an upload answering a listed request is accepted.\n',
    );
  });
});

describe('review upload-document', () => {
  const base = ['review', 'upload-document', '--release', '55', '--file'];

  it('--yes: the key is on stderr before the send, and header and parts match', async () => {
    let stderrAtFetch = '';
    const r = await runReal(
      [
        '--yes',
        ...base,
        pdfPath,
        '--type',
        'rights_proof',
        '--issue',
        '901',
        '--tracks',
        '12, 3,12,7',
      ],
      {
        env: ENV,
        fetch: (_url, _init, io) => {
          stderrAtFetch = io.stderr.text;
          return json(created, 201);
        },
      },
    );
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    const { url, init } = r.fetches[0];
    expect(url).toBe(`${API}/releases/55/review-documents`);
    expect(init.method).toBe('POST');
    const key = header(init, 'Idempotency-Key');
    expect(key).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(stderrAtFetch).toContain(`idempotency key: ${key}`);
    expect(stderrAtFetch).toContain('--idempotency-key');
    const form = init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get('file') as File;
    expect(file.name).toBe('proof.pdf');
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF-1.4 proof bytes');
    expect(form.get('type')).toBe('rights_proof');
    expect(form.get('review_issue_id')).toBe('901');
    expect(form.getAll('track_ids[]')).toEqual(['3', '7', '12']);
  });

  it('two runs without --idempotency-key send different keys', async () => {
    const argv = ['--yes', ...base, pdfPath, '--type', 'rights_proof'];
    const first = await runReal(argv, { env: ENV, fetch: () => json(created, 201) });
    const second = await runReal(argv, { env: ENV, fetch: () => json(created, 201) });
    const a = header(first.fetches[0].init, 'Idempotency-Key');
    const b = header(second.fetches[0].init, 'Idempotency-Key');
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(a).not.toBe(b);
  });

  it('the stderr guidance gives the retry rule, the 409 wait and the 30-minute check', async () => {
    const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof'], {
      env: ENV,
      fetch: () => json(created, 201),
    });
    expect(r.stderr).toContain(
      "If this upload's outcome is unclear, retry with the same --idempotency-key, token, file and arguments.",
    );
    expect(r.stderr).toContain(
      'A 409 `idempotency_key_processing` means the first attempt is still running or its outcome is still being settled, which can take 15 minutes or more: wait and retry the same way.',
    );
    expect(r.stderr).toContain(
      'A retry more than 30 minutes after the first attempt can run as a new upload, so check `labelgrid review documents --release 55` first.',
    );
  });

  it.each([
    ['equal to the token', 'upload_key-0001x', 'upload_key-0001x'],
    ['holding the token', 'pre_upload_key-0001x_post', 'upload_key-0001x'],
  ])(
    'a key the token would mask is refused before the prompt and the request: %s',
    async (_what, key, token) => {
      await withPrivateTmp(async (tmp) => {
        const r = await runReal(
          [...base, pdfPath, '--type', 'rights_proof', '--idempotency-key', key],
          {
            env: { LABELGRID_API_TOKEN: token, LABELGRID_API_URL: API },
            answer: 'y',
            fetch: () => json(created, 201),
          },
        );
        expect(r.code).toBe(1);
        expect(r.fetches).toHaveLength(0);
        expect(r.stderr).toContain('KEY_NOT_SHOWN');
        expect(r.stderr).toContain('so this run sent nothing');
        expect(r.stderr).toContain('labelgrid review documents --release 55');
        expect(r.stderr).not.toContain('Type y to confirm');
        expect(r.stderr).not.toContain('upload_key-0001x');
        expect(readdirSync(tmp)).toEqual([]);
      });
    },
  );

  it.each(['released', 'rejected', 'never'] as const)(
    'the request waits for stderr to confirm the key line: %s',
    async (outcome) => {
      type Done = (err?: Error | null) => void;
      let held: Done | undefined;
      const stderr = new Buf();
      stderr.write = (chunk: string, done?: Done): boolean => {
        stderr.chunks.push(chunk);
        if (chunk.startsWith('idempotency key:')) held = done;
        else done?.();
        return true;
      };
      const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
      await withPrivateTmp(async (tmp) => {
        const before = signals.map((s) => process.listenerCount(s));
        let sent = 0;
        const start = () =>
          runReal(['--json', '--yes', ...base, pdfPath, '--type', 'rights_proof'], {
            env: ENV,
            stderr,
            fetch: () => {
              sent++;
              return json(created, 201);
            },
          });
        let r: Awaited<ReturnType<typeof start>>;
        if (outcome === 'never') {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          try {
            const running = start();
            for (let i = 0; i < 1000 && held === undefined; i++) await turns(1);
            expect(held).toBeDefined();
            expect(sent).toBe(0);
            await vi.advanceTimersByTimeAsync(WRITE_ACK_TIMEOUT_MS);
            r = await running;
          } finally {
            vi.useRealTimers();
          }
        } else {
          const running = start();
          expect(await waitFor(() => held !== undefined)).toBe(true);
          expect(sent).toBe(0);
          held?.(outcome === 'rejected' ? new Error('EPIPE') : undefined);
          r = await running;
        }
        if (outcome === 'released') {
          expect(r.code).toBe(0);
          expect(r.fetches).toHaveLength(1);
        } else {
          expect(r.code).toBe(1);
          expect(JSON.parse(r.stdout).error.code).toBe('KEY_NOT_SHOWN');
          expect(r.fetches).toHaveLength(0);
        }
        expect(readdirSync(tmp)).toEqual([]);
        expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
      });
    },
  );

  it('a KEY_NOT_SHOWN refusal reaches stdout under --json when stderr throws', async () => {
    const stderr = new Buf();
    stderr.write = (): boolean => {
      throw new Error('EPIPE');
    };
    const r = await runReal(['--json', '--yes', ...base, pdfPath, '--type', 'rights_proof'], {
      env: ENV,
      stderr,
      fetch: () => json(created, 201),
    });
    expect(r.code).toBe(1);
    expect(r.fetches).toHaveLength(0);
    expect(r.stdout).not.toBe('');
    expect(JSON.parse(r.stdout).error.code).toBe('KEY_NOT_SHOWN');
  });

  describe('an empty success', () => {
    const marked = () =>
      new Response(null, {
        status: 201,
        headers: { 'Idempotency-Response-Unavailable': 'true' },
      });
    const stored =
      "stored; record not returned. List the release's documents with `labelgrid review documents --release 55`, and check the request's state before treating it as answered.\n";

    it('a marked empty 201 prints the stored text, never null, and exits 0', async () => {
      const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof'], {
        env: ENV,
        fetch: marked,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(stored);
      expect(r.stdout).not.toContain('null');
    });

    it('--json: a marked empty 201 prints the receipt', async () => {
      const r = await runReal(['--json', '--yes', ...base, pdfPath, '--type', 'rights_proof'], {
        env: ENV,
        fetch: marked,
      });
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({
        stored: true,
        record_unavailable: true,
        release_id: '55',
      });
    });

    it('any other success without a document id is UNKNOWN_OUTCOME and exits 1, in both modes', async () => {
      const responses: Array<() => Response> = [
        () => new Response(null, { status: 201 }),
        () => new Response(null, { status: 200 }),
        () => new Response(null, { status: 204 }),
        () => new Response('null', { status: 201 }),
        () => json({ data: null }, 201),
        () => json({}, 201),
        () => json({ data: { type: 'rights_proof' } }, 201),
      ];
      for (const make of responses) {
        for (const flags of [[], ['--json']]) {
          const r = await runReal([...flags, '--yes', ...base, pdfPath, '--type', 'rights_proof'], {
            env: ENV,
            fetch: make,
          });
          expect(r.code).toBe(1);
          expect(r.stderr).toContain('UNKNOWN_OUTCOME');
          expect(r.stderr).toContain('`labelgrid review documents --release 55`');
          if (flags.length > 0) {
            expect(JSON.parse(r.stdout).error.code).toBe('UNKNOWN_OUTCOME');
          } else {
            expect(r.stdout).toBe('');
          }
        }
      }
    });
  });

  // A regression guard: the error path printed this before the empty-success handling too.
  it('--json: a 409 idempotency_key_processing is a parseable error with its code and status', async () => {
    const r = await runReal(['--json', '--yes', ...base, pdfPath, '--type', 'rights_proof'], {
      env: ENV,
      fetch: () => json({ message: 'Processing.', error_code: 'idempotency_key_processing' }, 409),
    });
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout) as { error: { code: string; status: number } };
    expect(parsed.error.code).toBe('idempotency_key_processing');
    expect(parsed.error.status).toBe(409);
  });

  it('passes the key, the 20 MiB limit and the identity of the file it sends to core', async () => {
    // The client's result carries the API body, `{ data: { id, … } }`.
    const stub = makeStubClient({ result: { data: created } });
    const record = stub.client.postMultipart.bind(stub.client);
    let atCall: { dev: bigint; ino: bigint; bytes: string } | undefined;
    stub.client.postMultipart = (async (
      path: string,
      filePath: string,
      field: string,
      extra?: Record<string, string | string[]>,
      opts?: Parameters<typeof record>[4],
    ) => {
      const s = statSync(filePath, { bigint: true });
      atCall = { dev: s.dev, ino: s.ino, bytes: readFileSync(filePath, 'utf8') };
      return record(path, filePath, field, extra, opts);
    }) as typeof stub.client.postMultipart;
    const r = await run(['--yes', ...base, pdfPath, '--type', 'rights_proof'], { stub });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    const [path, sentPath, field, , opts] = r.calls[0].args as [
      string,
      string,
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(path).toBe('/releases/55/review-documents');
    expect(field).toBe('file');
    // A private copy under the original basename, not the user's file.
    expect(sentPath).not.toBe(pdfPath);
    expect(basename(sentPath)).toBe('proof.pdf');
    expect(atCall?.bytes).toBe('%PDF-1.4 proof bytes');
    const key = /idempotency key: ([A-Za-z0-9_-]+)/.exec(r.stderr)?.[1];
    expect(opts).toEqual({
      idempotencyKey: key,
      maxBytes: 20971520,
      expectIdentity: { dev: atCall?.dev, ino: atCall?.ino },
    });
    expect(typeof (opts.expectIdentity as { dev: unknown }).dev).toBe('bigint');
    expect(existsSync(dirname(sentPath))).toBe(false);
  });

  it('escapes control characters in the prompt and sends the filename unchanged', async () => {
    const name = 'evil\nAbout to upload safe.pdf\u001b[2J\u009b.pdf';
    const p = join(dir, name);
    writeFileSync(p, '%PDF evil');
    const r = await runReal([...base, p, '--type', 'rights_proof'], {
      env: ENV,
      answer: 'y',
      fetch: () => json(created, 201),
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('evil\\x0aAbout to upload safe.pdf\\x1b[2J\\x9b.pdf');
    expect(r.stderr).not.toContain('\u001b');
    expect(r.stderr).not.toContain('\u009b');
    expect(r.stderr).not.toContain('evil\nAbout');
    const file = (r.fetches[0].init.body as FormData).get('file') as File;
    expect(file.name).toBe(name);
  });

  it('escapes a bidi override and a literal backslash in the prompt; the name sent is unchanged', async () => {
    const name = 'lit\\x0a‮fdp.exe.pdf';
    const p = join(dir, name);
    writeFileSync(p, '%PDF bidi');
    const r = await runReal([...base, p, '--type', 'rights_proof'], {
      env: ENV,
      answer: 'y',
      fetch: () => json(created, 201),
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('lit\\\\x0a\\u{202e}fdp.exe.pdf');
    expect(r.stderr).not.toContain('‮');
    const file = (r.fetches[0].init.body as FormData).get('file') as File;
    expect(file.name).toBe(name);
  });

  it('a release public id (a ULID) reaches the upload route', async () => {
    const r = await runReal(
      [
        '--yes',
        'review',
        'upload-document',
        '--release',
        ULID,
        '--file',
        pdfPath,
        '--type',
        'rights_proof',
      ],
      { env: ENV, fetch: () => json(created, 201) },
    );
    expect(r.code).toBe(0);
    expect(r.fetches[0].url).toBe(`${API}/releases/${ULID}/review-documents`);
  });

  it('--issue and --tracks stay decimal: a ULID there is a usage error', async () => {
    for (const extra of [
      ['--issue', ULID],
      ['--tracks', ULID],
    ]) {
      const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof', ...extra], {
        env: ENV,
        fetch: () => json(created, 201),
      });
      expect(r.code).toBe(2);
      expect(r.fetches).toHaveLength(0);
    }
  });

  it('a file of exactly 20 MiB is sent', async () => {
    const edge = join(dir, 'edge.pdf');
    writeFileSync(edge, '');
    truncateSync(edge, 20 * 1024 * 1024);
    const r = await runReal(['--yes', ...base, edge, '--type', 'rights_proof'], {
      env: ENV,
      fetch: () => json(created, 201),
    });
    expect(r.code).toBe(0);
    expect(r.fetches).toHaveLength(1);
    const file = (r.fetches[0].init.body as FormData).get('file') as File;
    expect(file.size).toBe(20 * 1024 * 1024);
  });

  describe('a replayed upload', () => {
    const KEY = 'retry-key-0001';
    const recordNote =
      "The API returned the response it stored for an earlier upload with this key: that upload was stored, and this one stored nothing new. The document may have changed or been removed since; look for it with `labelgrid review documents --release 55`. If it was sent to answer a request, read the request's state with `labelgrid review issues --release 55`: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new key.";
    const receiptNote =
      "An earlier upload with this key was stored, but the API did not return its record; this upload stored nothing new. The document may have changed or been removed since; look for it with `labelgrid review documents --release 55`. If it was sent to answer a request, read the request's state with `labelgrid review issues --release 55`: a document in the list does not by itself answer a request. A new upload, such as one answering a later send-back, needs a new key.";
    const args = (): string[] => [
      '--yes',
      ...base,
      pdfPath,
      '--type',
      'rights_proof',
      '--issue',
      '901',
      '--tracks',
      '3,7,12',
      '--idempotency-key',
      KEY,
    ];
    const replay = (body: unknown = created) =>
      new Response(JSON.stringify(body), {
        status: 201,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Replayed': 'true' },
      });
    const replayWithoutRecord = () =>
      new Response(null, {
        status: 201,
        headers: { 'Idempotency-Response-Unavailable': 'true', 'Idempotency-Replayed': 'true' },
      });

    it('--json: the same key twice prints the record, then a marked replay', async () => {
      const seen = new Set<string | null>();
      const fetch = (_url: string, init: RequestInit): Response => {
        const key = header(init, 'Idempotency-Key');
        if (seen.has(key)) return replay();
        seen.add(key);
        return json(created, 201);
      };
      const first = await runReal(['--json', ...args()], { env: ENV, fetch });
      const second = await runReal(['--json', ...args()], { env: ENV, fetch });
      for (const r of [first, second]) {
        expect(r.code).toBe(0);
        expect(r.fetches).toHaveLength(1);
        const { url, init } = r.fetches[0];
        expect(url).toBe(`${API}/releases/55/review-documents`);
        expect(header(init, 'Idempotency-Key')).toBe(KEY);
        const form = init.body as FormData;
        expect(form.get('type')).toBe('rights_proof');
        expect(form.get('review_issue_id')).toBe('901');
        expect(form.getAll('track_ids[]')).toEqual(['3', '7', '12']);
        const file = form.get('file') as File;
        expect(file.name).toBe('proof.pdf');
        expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF-1.4 proof bytes');
      }
      expect(JSON.parse(first.stdout)).toStrictEqual(created);
      expect(JSON.parse(second.stdout)).toStrictEqual({
        replayed: true,
        note: recordNote,
        data: created.data,
      });
    });

    it('a replay in human output says that nothing new was stored', async () => {
      const general = { data: { ...created.data, review_issue_id: null, whole_release: true } };
      const r = await runReal(
        ['--yes', ...base, pdfPath, '--type', 'rights_proof', '--idempotency-key', KEY],
        { env: ENV, fetch: () => replay(general) },
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('replayed: true\n');
      expect(r.stdout).toContain(`note: ${recordNote}\n`);
      expect(r.stdout).toContain('"id":31');
    });

    it('a fresh upload shows no replay marker, in both modes', async () => {
      for (const flags of [[], ['--json']]) {
        const r = await runReal([...flags, ...args()], {
          env: ENV,
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(0);
        expect(r.stdout).toContain('rights_proof');
        expect(r.stdout).not.toContain('replayed');
        expect(r.stdout).not.toContain('note');
      }
    });

    it('a replay whose record was not kept says that nothing new was stored', async () => {
      const r = await runReal(args(), { env: ENV, fetch: replayWithoutRecord });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(`stored; record not returned. ${receiptNote}\n`);
    });

    it('--json: a replay whose record was not kept says that nothing new was stored', async () => {
      const r = await runReal(['--json', ...args()], { env: ENV, fetch: replayWithoutRecord });
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toStrictEqual({
        stored: true,
        record_unavailable: true,
        release_id: '55',
        replayed: true,
        note: receiptNote,
      });
    });

    it('a replay without a document id is UNKNOWN_OUTCOME, in both modes', async () => {
      for (const flags of [[], ['--json']]) {
        const r = await runReal([...flags, ...args()], { env: ENV, fetch: () => replay({}) });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('UNKNOWN_OUTCOME');
      }
    });
  });

  describe('the bytes sent are the bytes confirmed', () => {
    it('an in-place rewrite while the prompt is open still sends the original bytes', async () => {
      const p = join(dir, 'rewritten.pdf');
      writeFileSync(p, '%PDF original');
      await withPrivateTmp(async (tmp) => {
        let during: string[] = [];
        let dirMode = 0;
        let fileMode = 0;
        const r = await runReal([...base, p, '--type', 'rights_proof'], {
          env: ENV,
          readLine: async () => {
            during = readdirSync(tmp);
            if (during.length === 1) {
              dirMode = statSync(join(tmp, during[0])).mode & 0o777;
              fileMode = statSync(join(tmp, during[0], 'rewritten.pdf')).mode & 0o777;
            }
            writeFileSync(p, '%PDF rewritten with other content');
            return 'y';
          },
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(0);
        expect(r.fetches).toHaveLength(1);
        const file = (r.fetches[0].init.body as FormData).get('file') as File;
        expect(file.name).toBe('rewritten.pdf');
        expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF original');
        expect(during).toHaveLength(1);
        expect(dirMode).toBe(0o700);
        expect(fileMode).toBe(0o600);
        expect(readdirSync(tmp)).toEqual([]);
      });
    });

    it('a file replaced while the prompt is open still sends the original bytes', async () => {
      const p = join(dir, 'replaced.pdf');
      const other = join(dir, 'replacement.pdf');
      writeFileSync(p, '%PDF one');
      await withPrivateTmp(async (tmp) => {
        const r = await runReal([...base, p, '--type', 'rights_proof'], {
          env: ENV,
          readLine: async () => {
            writeFileSync(other, '%PDF two');
            renameSync(other, p);
            return 'y';
          },
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(0);
        const file = (r.fetches[0].init.body as FormData).get('file') as File;
        expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF one');
        expect(readdirSync(tmp)).toEqual([]);
      });
    });

    it('a decline removes the private copy and sends nothing', async () => {
      await withPrivateTmp(async (tmp) => {
        let during: string[] = [];
        const r = await runReal([...base, pdfPath, '--type', 'rights_proof'], {
          env: ENV,
          readLine: async () => {
            during = readdirSync(tmp);
            return 'n';
          },
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(1);
        expect(r.fetches).toHaveLength(0);
        expect(during).toHaveLength(1);
        expect(readdirSync(tmp)).toEqual([]);
      });
    });

    it('an API error removes the private copy', async () => {
      await withPrivateTmp(async (tmp) => {
        const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof'], {
          env: ENV,
          fetch: () => json({ message: 'down' }, 500),
        });
        expect(r.code).toBe(1);
        expect(readdirSync(tmp)).toEqual([]);
      });
    });
  });

  describe('the private copy', () => {
    const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

    for (const signal of SIGNALS) {
      it(`${signal} at the prompt removes the copy and re-sends the signal`, async () => {
        await withPrivateTmp(async (tmp) => {
          const before = SIGNALS.map((s) => process.listeners(s));
          const resent: NodeJS.Signals[] = [];
          let countsAtResend: number[] = [];
          let added = 0;
          let afterHandler: string[] = ['not run'];
          const r = await runReal([...base, pdfPath, '--type', 'rights_proof'], {
            env: ENV,
            resendSignal: (s) => {
              // The re-sent signal must take its default action: no handler of
              // ours may still be registered at this moment.
              countsAtResend = SIGNALS.map((x) => process.listeners(x).length);
              resent.push(s);
            },
            readLine: async () => {
              const mine = process
                .listeners(signal)
                .filter((l) => !before[SIGNALS.indexOf(signal)].includes(l));
              added = mine.length;
              for (const l of mine) (l as (s: NodeJS.Signals) => void)(signal);
              afterHandler = readdirSync(tmp);
              return 'n';
            },
            fetch: () => json(created, 201),
          });
          expect(added).toBe(1);
          expect(afterHandler).toEqual([]);
          expect(resent).toEqual([signal]);
          expect(countsAtResend).toEqual(before.map((l) => l.length));
          expect(r.fetches).toHaveLength(0);
          // Every handler is gone once the command ends.
          SIGNALS.forEach((s, i) => expect(process.listeners(s)).toEqual(before[i]));
        });
      });
    }

    it('handlers are removed after a normal upload', async () => {
      const before = SIGNALS.map((s) => process.listeners(s).length);
      const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof'], {
        env: ENV,
        fetch: () => json(created, 201),
      });
      expect(r.code).toBe(0);
      expect(SIGNALS.map((s) => process.listeners(s).length)).toEqual(before);
    });

    for (const [platform, kill, signal] of [
      ['win32', 'not called', 'SIGHUP'],
      ['darwin', 'throws', 'SIGINT'],
      ['linux', 'returns', 'SIGTERM'],
    ] as const) {
      it(`the default re-send exits 128 + the signal number on ${platform} when kill ${kill}`, () => {
        const kills: string[] = [];
        const exits: number[] = [];
        defaultResendSignal(signal, {
          platform,
          kill: (_pid, s) => {
            kills.push(String(s));
            if (kill === 'throws')
              throw Object.assign(new Error('kill ENOSYS'), { code: 'ENOSYS' });
            return true;
          },
          exit: (code) => {
            exits.push(code);
          },
        });
        expect(kills).toEqual(kill === 'not called' ? [] : [signal]);
        expect(exits).toEqual([128 + osConstants.signals[signal]]);
      });
    }

    it('an unreadable --file names the file escaped in the error', async () => {
      const name = 'pi\npe‮\u001b[2K.pdf';
      const fifo = join(dir, name);
      execFileSync('mkfifo', [fifo]);
      const r = await runReal(['--yes', ...base, fifo, '--type', 'rights_proof'], {
        env: ENV,
        fetch: () => json(created, 201),
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_NOT_FOUND');
      expect(r.stderr).toContain('pi\\x0ape\\u{202e}\\x1b[2K.pdf');
      expect(r.stderr).not.toContain('‮');
      expect(r.stderr).not.toContain('\u001b');
      expect(r.stderr).not.toContain('pi\npe');
    });

    it('a temp-copy failure escapes the names in its reason', async () => {
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, 'no-such‮tmp\n');
      try {
        const r = await runReal(['--yes', ...base, pdfPath, '--type', 'rights_proof'], {
          env: ENV,
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('TEMP_COPY_FAILED');
        expect(r.stderr).toContain('no-such\\u{202e}tmp');
        expect(r.stderr).not.toContain('‮');
        expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);
      } finally {
        if (saved === undefined) Reflect.deleteProperty(process.env, 'TMPDIR');
        else process.env.TMPDIR = saved;
      }
    });

    // As root the directory mode does not stop the removal, so the case cannot be set up.
    it.skipIf(process.getuid?.() === 0)(
      'a copy that cannot be removed is reported on stderr and keeps the real outcome',
      async () => {
        await withPrivateTmp(async (tmp) => {
          try {
            const r = await runReal([...base, pdfPath, '--type', 'rights_proof'], {
              env: ENV,
              readLine: async () => {
                chmodSync(tmp, 0o500); // the private directory can no longer be removed
                return 'y';
              },
              fetch: () => json(created, 201),
            });
            expect(r.code).toBe(0);
            expect(r.fetches).toHaveLength(1);
            expect(r.stderr).toContain('could not remove the private copy at');
            expect(r.stderr).toContain('remove it by hand');
            expect(r.stderr).not.toContain('UNEXPECTED_ERROR');
          } finally {
            chmodSync(tmp, 0o700);
          }
        });
      },
    );

    it('a FIFO with an allowed name is refused without hanging', async () => {
      const fifo = join(dir, 'pipe.pdf');
      execFileSync('mkfifo', [fifo]);
      const r = await runReal(['--yes', ...base, fifo, '--type', 'rights_proof'], {
        env: ENV,
        fetch: () => json(created, 201),
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_NOT_FOUND');
      expect(r.fetches).toHaveLength(0);
    });

    it('the copy is a new 0600 file, whatever the source mode', async () => {
      const p = join(dir, 'readonly.pdf');
      writeFileSync(p, '%PDF read only', { mode: 0o444 });
      await withPrivateTmp(async (tmp) => {
        let mode = 0;
        const r = await runReal([...base, p, '--type', 'rights_proof'], {
          env: ENV,
          readLine: async () => {
            const [sub] = readdirSync(tmp);
            mode = statSync(join(tmp, sub, 'readonly.pdf')).mode & 0o777;
            return 'y';
          },
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(0);
        expect(mode).toBe(0o600);
      });
    });

    it.skipIf(process.platform !== 'darwin')(
      'the copy carries no extended attributes of the source',
      async () => {
        const p = join(dir, 'tagged.pdf');
        writeFileSync(p, '%PDF tagged');
        execFileSync('xattr', ['-w', 'org.example.test', 'kept', p]);
        await withPrivateTmp(async (tmp) => {
          let attrs = 'not read';
          const r = await runReal([...base, p, '--type', 'rights_proof'], {
            env: ENV,
            readLine: async () => {
              const [sub] = readdirSync(tmp);
              attrs = execFileSync('xattr', [join(tmp, sub, 'tagged.pdf')]).toString();
              return 'y';
            },
            fetch: () => json(created, 201),
          });
          expect(r.code).toBe(0);
          expect(attrs).toBe('');
        });
      },
    );

    it('a temp directory that cannot be used is TEMP_COPY_FAILED, in both modes', async () => {
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, 'no-such-tmp');
      try {
        for (const flags of [['--yes'], ['--yes', '--json']]) {
          const r = await runReal([...flags, ...base, pdfPath, '--type', 'rights_proof'], {
            env: ENV,
            fetch: () => json(created, 201),
          });
          expect(r.code).toBe(1);
          expect(r.stderr).toContain('TEMP_COPY_FAILED');
          expect(r.stderr).not.toContain('UNEXPECTED_ERROR');
          expect(r.fetches).toHaveLength(0);
          if (flags.includes('--json')) {
            expect(JSON.parse(r.stdout).error.code).toBe('TEMP_COPY_FAILED');
          }
        }
      } finally {
        if (saved === undefined) Reflect.deleteProperty(process.env, 'TMPDIR');
        else process.env.TMPDIR = saved;
      }
    });
  });

  it('--idempotency-key given: the header uses it', async () => {
    const r = await runReal(
      ['--yes', ...base, pdfPath, '--type', 'ai_statement', '--idempotency-key', 'retry_key-0001'],
      { env: ENV, fetch: () => json(created, 201) },
    );
    expect(r.code).toBe(0);
    expect(header(r.fetches[0].init, 'Idempotency-Key')).toBe('retry_key-0001');
    expect(r.stderr).toContain('idempotency key: retry_key-0001');
  });

  it('without --issue and --tracks those parts are absent', async () => {
    const r = await runReal(['--yes', ...base, pdfPath, '--type', 'split_sheet'], {
      env: ENV,
      fetch: () => json(created, 201),
    });
    expect(r.code).toBe(0);
    const form = r.fetches[0].init.body as FormData;
    expect(form.get('type')).toBe('split_sheet');
    expect(form.has('review_issue_id')).toBe(false);
    expect(form.has('track_ids[]')).toBe(false);
    expect(form.has('track_ids')).toBe(false);
  });

  describe('confirmation', () => {
    // Built per test: pdfPath is set in beforeAll, after this block is collected.
    const argv = () => [
      ...base,
      pdfPath,
      '--type',
      'rights_proof',
      '--issue',
      '901',
      '--tracks',
      '7,3',
    ];

    it('an affirmative answer sends exactly one request', async () => {
      const r = await runReal(argv(), { env: ENV, answer: 'y', fetch: () => json(created, 201) });
      expect(r.code).toBe(0);
      expect(r.fetches).toHaveLength(1);
    });

    it('a decline sends nothing and exits 1', async () => {
      const r = await runReal(argv(), { env: ENV, answer: 'n', fetch: () => json(created, 201) });
      expect(r.code).toBe(1);
      expect(r.fetches).toHaveLength(0);
      expect(r.stderr).toContain('Type y to confirm');
      expect(r.stderr).toContain('Aborted.');
    });

    it('EOF on the prompt sends nothing', async () => {
      const r = await runReal(argv(), {
        env: ENV,
        readLine: async () => '',
        fetch: () => json(created, 201),
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('Aborted.');
      expect(r.fetches).toHaveLength(0);
    });

    it('the prompt names the file, the issue and the tracks', async () => {
      const r = await runReal(argv(), { env: ENV, answer: 'n', fetch: () => json(created, 201) });
      expect(r.stderr).toContain('proof.pdf');
      expect(r.stderr).toContain('rights_proof');
      expect(r.stderr).toContain('release 55');
      expect(r.stderr).toContain('answering review issue 901');
      expect(r.stderr).toContain('for tracks 3, 7');
    });

    it.each([
      { token: '12345,67890', tracks: '12345,67890', absent: ['12345', '67890'] },
      { token: '12345,67890', tracks: '67890,12345', absent: ['12345', '67890'] },
      { token: '67890,12345', tracks: '67890,12345', absent: ['12345', '67890'] },
      { token: '12345,12345', tracks: '12345,12345', absent: ['12345'] },
      { token: '12345,67890', tracks: '5,12345,67890', absent: ['12345', '67890'] },
      { token: '345,678', tracks: '12345,67890', absent: ['345, 678', '345,678'] },
      { token: '67890,12345', tracks: '67890, 12345', absent: ['12345', '67890'] },
      { token: '12345,12345', tracks: '12345, 12345', absent: ['12345'] },
    ])(
      'the track list in the prompt does not hold a token made of track ids (token $token, tracks $tracks)',
      async ({ token, tracks, absent }) => {
        const r = await runReal([...base, pdfPath, '--type', 'rights_proof', '--tracks', tracks], {
          env: { LABELGRID_API_TOKEN: token, LABELGRID_API_URL: API },
          answer: 'n',
          fetch: () => json(created, 201),
        });
        expect(r.code).toBe(1);
        expect(r.fetches).toHaveLength(0);
        expect(r.stderr).toContain('Type y to confirm');
        expect(r.stderr).toContain('***REDACTED***');
        for (const text of absent) expect(r.stderr).not.toContain(text);
        if (tracks === '5,12345,67890') expect(r.stderr).toContain('for tracks 5,***REDACTED***');
      },
    );

    it('the prompt names a general upload for the whole release', async () => {
      const r = await runReal([...base, pdfPath, '--type', 'rights_proof'], {
        env: ENV,
        answer: 'n',
        fetch: () => json(created, 201),
      });
      expect(r.stderr).toContain('as a general upload');
      expect(r.stderr).toContain('for the whole release');
    });
  });

  describe('refusals that never reach fetch', () => {
    async function refused(argv: string[], readLine?: () => Promise<string>) {
      const r = await runReal(argv, {
        env: ENV,
        readLine: readLine ?? (async () => 'y'),
        fetch: () => json(created, 201),
      });
      expect(r.code).not.toBe(0);
      expect(r.fetches).toHaveLength(0);
      return r;
    }

    it('a bad --type', async () => {
      const r = await refused(['--yes', ...base, pdfPath, '--type', 'passport']);
      expect(r.code).toBe(2);
    });

    it('a bad --idempotency-key', async () => {
      for (const key of ['short', 'has space here', 'x'.repeat(129), 'semi;colon-key']) {
        const r = await refused([
          '--yes',
          ...base,
          pdfPath,
          '--type',
          'rights_proof',
          '--idempotency-key',
          key,
        ]);
        expect(r.code).toBe(2);
      }
    });

    it('--tracks with a blank entry, a non-integer, 0, or 201 ids', async () => {
      const many = Array.from({ length: 201 }, (_, i) => String(i + 1)).join(',');
      for (const tracks of ['3,,7', '3, ', '', '3,x', '3.5', '0', '07', many]) {
        const r = await refused([
          '--yes',
          ...base,
          pdfPath,
          '--type',
          'rights_proof',
          '--tracks',
          tracks,
        ]);
        expect(r.code).toBe(2);
      }
    });

    it('a --tracks value that holds a token with a comma is masked whole', async () => {
      const token = 'tokpart1,tokpart2';
      const r = await runReal(
        ['--yes', ...base, pdfPath, '--type', 'rights_proof', '--tracks', token],
        {
          env: { LABELGRID_API_TOKEN: token, LABELGRID_API_URL: API },
          readLine: async () => 'y',
          fetch: () => json(created, 201),
        },
      );
      expect(r.code).toBe(2);
      expect(r.fetches).toHaveLength(0);
      expect(r.stderr).toContain('--tracks');
      expect(r.stderr).toContain('[redacted]');
      expect(r.stderr).not.toContain('tokpart1');
      expect(r.stderr).not.toContain('tokpart2');
    });

    it('a non-decimal --issue', async () => {
      for (const issue of ['abc', '0', '9e3', '0x10', '-1']) {
        const r = await refused([
          '--yes',
          ...base,
          pdfPath,
          '--type',
          'rights_proof',
          '--issue',
          issue,
        ]);
        expect(r.code).toBe(2);
      }
    });

    it('a disallowed extension', async () => {
      const doc = join(dir, 'proof.docx');
      writeFileSync(doc, 'docx bytes');
      const r = await refused(['--yes', ...base, doc, '--type', 'rights_proof']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_TYPE_NOT_ALLOWED');
    });

    it('a file over 20 MiB, before the prompt', async () => {
      const big = join(dir, 'big.pdf');
      writeFileSync(big, '');
      truncateSync(big, 20 * 1024 * 1024 + 1);
      let prompted = false;
      const r = await refused([...base, big, '--type', 'rights_proof'], async () => {
        prompted = true;
        return 'y';
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_TOO_LARGE');
      expect(prompted).toBe(false);
    });
  });

  it('track ids beyond Number.MAX_SAFE_INTEGER that differ by 1 both survive, in order', async () => {
    const r = await runReal(
      [
        '--yes',
        ...base,
        pdfPath,
        '--type',
        'rights_proof',
        '--tracks',
        '9007199254740993,9007199254740992,10',
      ],
      { env: ENV, fetch: () => json(created, 201) },
    );
    expect(r.code).toBe(0);
    const form = r.fetches[0].init.body as FormData;
    expect(form.getAll('track_ids[]')).toEqual(['10', '9007199254740992', '9007199254740993']);
  });

  it('a 422 refusal carries the server code to stderr and exits 1', async () => {
    const r = await runReal(['--yes', ...base, pdfPath, '--type', 'remix_authorization'], {
      env: ENV,
      fetch: () =>
        json(
          {
            message: 'This request does not accept that document type.',
            error_code: 'DOCUMENT_TYPE_NOT_ACCEPTED',
            errors: { type: ['This request does not accept that document type.'] },
          },
          422,
        ),
    });
    expect(r.code).toBe(1);
    expect(r.fetches).toHaveLength(1);
    expect(r.stderr).toContain('DOCUMENT_TYPE_NOT_ACCEPTED');
  });
});

describe('review download-document', () => {
  const mintPath = `${API}/releases/55/review-documents/31/download`;
  const link = {
    download_url: SIGNED_URL,
    filename: 'proof.pdf',
    expires_at: '2026-11-29T12:20:00+00:00',
  };

  function server(storage: () => Response) {
    return (url: string): Response => {
      if (url === mintPath) return json(link);
      if (url === SIGNED_URL) return storage();
      return json({ message: 'unexpected' }, 500);
    };
  }

  function storageCalls(r: { fetches: { url: string }[] }) {
    return r.fetches.filter((f) => f.url === SIGNED_URL);
  }

  function noSignature(r: { stdout: string; stderr: string }) {
    expect(r.stdout).not.toContain(SIGNATURE);
    expect(r.stderr).not.toContain(SIGNATURE);
    expect(r.stdout).not.toContain('storage.example.test');
    expect(r.stderr).not.toContain('storage.example.test');
  }

  it('--out: no auth header on storage, bytes match, the URL is never printed', async () => {
    const out = join(mkdtempSync(join(dir, 'dl-ok-')), 'proof.pdf');
    const r = await runReal(
      ['review', 'download-document', '--release', '55', '--document', '31', '--out', out],
      { env: ENV, fetch: server(() => new Response('%PDF stored bytes', { status: 200 })) },
    );
    expect(r.code).toBe(0);
    expect(r.fetches.map((f) => f.url)).toEqual([mintPath, SIGNED_URL]);
    expect(header(r.fetches[0].init, 'Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    expect(header(storageCalls(r)[0].init, 'Authorization')).toBeNull();
    expect(storageCalls(r)[0].init.redirect).toBe('manual');
    expect(readFileSync(out, 'utf8')).toBe('%PDF stored bytes');
    expect(r.stdout).toContain('proof.pdf');
    expect(r.stdout).toContain(String('%PDF stored bytes'.length));
    noSignature(r);
  });

  it('a storage failure (500) exits 1, leaks no signature and leaves no file', async () => {
    const d = mkdtempSync(join(dir, 'dl-500-'));
    const out = join(d, 'proof.pdf');
    const r = await runReal(
      ['review', 'download-document', '--release', '55', '--document', '31', '--out', out],
      { env: ENV, fetch: server(() => new Response('denied', { status: 500 })) },
    );
    expect(r.code).toBe(1);
    noSignature(r);
    expect(readdirSync(d)).toEqual([]);
  });

  /** True once a `.partial-*` temp in `d` holds at least `n` bytes. */
  function partialHolds(d: string, n: number): boolean {
    return readdirSync(d).some((f) => f.includes('.partial-') && statSync(join(d, f)).size >= n);
  }

  /**
   * A 200 whose body fails only after its first bytes reached the temp file,
   * so the test sees a partial write being cleaned up.
   */
  function failsAfterBytes(d: string, seen: { bytes: boolean }, message: string): Response {
    let pulls = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            return;
          }
          seen.bytes = await waitFor(() => partialHolds(d, 3));
          controller.error(new Error(message));
        },
      }),
      { status: 200 },
    );
  }

  const broken: Array<[string, (d: string) => Response]> = [
    ['204', () => new Response(null, { status: 204 })],
    ['an unsolicited 206', () => new Response('partial', { status: 206 })],
    ['an empty 200', () => new Response('', { status: 200 })],
    [
      'a 302 to a sign-in page',
      () =>
        new Response(null, { status: 302, headers: { Location: 'https://login.example.test/' } }),
    ],
  ];

  for (const [name, storage] of broken) {
    it(`${name} with --force keeps the original bytes and leaves no partial`, async () => {
      const d = mkdtempSync(join(dir, 'dl-broken-'));
      const out = join(d, 'keep.pdf');
      writeFileSync(out, 'original-good-bytes');
      const r = await runReal(
        [
          'review',
          'download-document',
          '--release',
          '55',
          '--document',
          '31',
          '--out',
          out,
          '--force',
        ],
        { env: ENV, fetch: server(() => storage(d)) },
      );
      expect(r.code).toBe(1);
      expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
      expect(readdirSync(d)).toEqual(['keep.pdf']);
      noSignature(r);
    });
  }

  it('a 302 from storage is DOWNLOAD_FAILED', async () => {
    const d = mkdtempSync(join(dir, 'dl-302-'));
    const r = await runReal(
      [
        'review',
        'download-document',
        '--release',
        '55',
        '--document',
        '31',
        '--out',
        join(d, 'x.pdf'),
      ],
      {
        env: ENV,
        fetch: server(
          () =>
            new Response('<html>sign in</html>', {
              status: 302,
              headers: { Location: 'https://login.example.test/' },
            }),
        ),
      },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(readdirSync(d)).toEqual([]);
  });

  it('a failure after bytes reached the temp file: --force keeps the original, DOWNLOAD_FAILED with fixed text', async () => {
    const d = mkdtempSync(join(dir, 'dl-midstream-'));
    const out = join(d, 'keep.pdf');
    writeFileSync(out, 'original-good-bytes');
    const seen = { bytes: false };
    const r = await runReal(
      [
        'review',
        'download-document',
        '--release',
        '55',
        '--document',
        '31',
        '--out',
        out,
        '--force',
      ],
      {
        env: ENV,
        fetch: server(() => failsAfterBytes(d, seen, `terminated while reading ${SIGNED_URL}`)),
      },
    );
    expect(seen.bytes).toBe(true);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      'DOWNLOAD_FAILED: The transfer from storage stopped before the file was complete.',
    );
    expect(r.stderr).not.toContain('terminated');
    expect(r.stderr).not.toContain('WRITE_FAILED');
    expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
    expect(readdirSync(d)).toEqual(['keep.pdf']);
    noSignature(r);
  });

  const thrown: Array<[string, string, () => Error]> = [
    [
      'a network error naming the URL',
      'NETWORK_ERROR',
      () => new TypeError(`fetch failed: ${SIGNED_URL}`),
    ],
    ['a timeout', 'TIMEOUT', () => new DOMException(`timed out: ${SIGNED_URL}`, 'TimeoutError')],
  ];

  for (const [name, code, error] of thrown) {
    it(`a storage fetch that rejects with ${name} is ${code}, leaks no URL and leaves no file`, async () => {
      const d = mkdtempSync(join(dir, 'dl-throw-'));
      const r = await runReal(
        [
          'review',
          'download-document',
          '--release',
          '55',
          '--document',
          '31',
          '--out',
          join(d, 'x.pdf'),
        ],
        {
          env: ENV,
          fetch: server(() => {
            throw error();
          }),
        },
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(code);
      noSignature(r);
      expect(readdirSync(d)).toEqual([]);
    });
  }

  const unusable: Array<[string, () => Response]> = [
    ['a 204', () => new Response(null, { status: 204 })],
    ['no download_url', () => json({ filename: 'proof.pdf' })],
    ['a non-string download_url', () => json({ download_url: 42 })],
    ['a non-http(s) download_url', () => json({ download_url: 'file:///etc/passwd' })],
    ['an unparseable download_url', () => json({ download_url: 'not a url' })],
  ];

  for (const [name, mint] of unusable) {
    it(`a mint response with ${name} is DOWNLOAD_URL_INVALID, with and without --out`, async () => {
      const d = mkdtempSync(join(dir, 'dl-mint-'));
      const fetch = (url: string): Response => {
        if (url === mintPath) return mint();
        return new Response('%PDF', { status: 200 });
      };
      for (const extra of [[], ['--out', join(d, 'x.pdf')]]) {
        const r = await runReal(
          ['review', 'download-document', '--release', '55', '--document', '31', ...extra],
          { env: ENV, fetch },
        );
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('DOWNLOAD_URL_INVALID');
        expect(r.stdout).toBe('');
        expect(r.fetches.map((f) => f.url)).toEqual([mintPath]);
      }
      expect(readdirSync(d)).toEqual([]);
    });
  }

  it('an existing --out without --force is refused with no storage fetch', async () => {
    const d = mkdtempSync(join(dir, 'dl-exists-'));
    const out = join(d, 'there.pdf');
    writeFileSync(out, 'already here');
    const r = await runReal(
      ['review', 'download-document', '--release', '55', '--document', '31', '--out', out],
      { env: ENV, fetch: server(() => new Response('%PDF new', { status: 200 })) },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('FILE_EXISTS');
    expect(storageCalls(r)).toHaveLength(0);
    expect(readFileSync(out, 'utf8')).toBe('already here');
  });

  it('without --out prints parseable link JSON and makes no storage fetch', async () => {
    const r = await runReal(
      ['review', 'download-document', '--release', '55', '--document', '31'],
      { env: ENV, fetch: server(() => new Response('%PDF', { status: 200 })) },
    );
    expect(r.code).toBe(0);
    expect(storageCalls(r)).toHaveLength(0);
    expect(JSON.parse(r.stdout)).toEqual(link);
  });

  it('an invalid --document is a usage error and makes no fetch', async () => {
    const r = await runReal(
      ['review', 'download-document', '--release', '55', '--document', '3a'],
      { env: ENV, fetch: server(() => new Response('%PDF', { status: 200 })) },
    );
    expect(r.code).toBe(2);
    expect(r.fetches).toHaveLength(0);
  });

  it('--document stays decimal; --release takes a public id (a ULID)', async () => {
    const refused = await runReal(
      ['review', 'download-document', '--release', '55', '--document', ULID],
      { env: ENV, fetch: server(() => new Response('%PDF', { status: 200 })) },
    );
    expect(refused.code).toBe(2);
    expect(refused.fetches).toHaveLength(0);
    for (const bad of ['..', '.', '12/..', 'abc', '0']) {
      const r = await runReal(
        ['review', 'download-document', '--release', bad, '--document', '31'],
        { env: ENV, fetch: server(() => new Response('%PDF', { status: 200 })) },
      );
      expect(r.code).toBe(2);
      expect(r.fetches).toHaveLength(0);
    }
    const r = await runReal(
      ['review', 'download-document', '--release', ULID, '--document', '31'],
      { env: ENV, fetch: () => json(link) },
    );
    expect(r.code).toBe(0);
    expect(r.fetches[0].url).toBe(`${API}/releases/${ULID}/review-documents/31/download`);
  });
});

describe('program', () => {
  it('registers the three review-document subcommands under review', () => {
    const review = buildProgram().commands.find((c) => c.name() === 'review');
    const names = review?.commands.map((c) => c.name()) ?? [];
    expect(names).toEqual(
      expect.arrayContaining(['documents', 'upload-document', 'download-document']),
    );
  });
});
