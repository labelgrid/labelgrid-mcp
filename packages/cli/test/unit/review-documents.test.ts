import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/program.js';
import { TEST_TOKEN, runReal } from '../helpers.js';

const API = 'https://api.example.test/api/public';
const ENV = { LABELGRID_API_TOKEN: TEST_TOKEN, LABELGRID_API_URL: API };
const SIGNATURE = 'SIGzq81xkPq7Vt3';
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
    expect(r.fetches[0].url).toBe(`${API}/releases/55/review-documents`);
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

  it('an invalid --release is a usage error and makes no fetch', async () => {
    for (const bad of ['abc', '0', '012', '-3', '5.5', '']) {
      const r = await runReal(['review', 'documents', '--release', bad], {
        env: ENV,
        fetch: () => json(payload),
      });
      expect(r.code).toBe(2);
      expect(r.fetches).toHaveLength(0);
    }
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

    it('a file rewritten in place while the prompt is open', async () => {
      const p = join(dir, 'rewritten.pdf');
      writeFileSync(p, '%PDF original');
      const r = await refused([...base, p, '--type', 'rights_proof'], async () => {
        writeFileSync(p, '%PDF rewritten with other content');
        return 'y';
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_CHANGED');
    });

    it('a same-size rewrite while the prompt is open (mtime moves)', async () => {
      const p = join(dir, 'same-size.pdf');
      writeFileSync(p, '%PDF aaaa');
      const r = await refused([...base, p, '--type', 'rights_proof'], async () => {
        writeFileSync(p, '%PDF bbbb');
        const later = new Date(Date.now() + 60_000);
        utimesSync(p, later, later);
        return 'y';
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_CHANGED');
    });

    it('a file replaced while the prompt is open', async () => {
      const p = join(dir, 'replaced.pdf');
      const other = join(dir, 'replacement.pdf');
      writeFileSync(p, '%PDF one');
      const r = await refused([...base, p, '--type', 'rights_proof'], async () => {
        writeFileSync(other, '%PDF two');
        renameSync(other, p);
        return 'y';
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('FILE_CHANGED');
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
            code: 'DOCUMENT_TYPE_NOT_ACCEPTED',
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

  const broken: Array<[string, () => Response]> = [
    ['204', () => new Response(null, { status: 204 })],
    ['an unsolicited 206', () => new Response('partial', { status: 206 })],
    ['an empty 200', () => new Response('', { status: 200 })],
    [
      'a mid-stream failure',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error('connection reset mid-stream'));
            },
          }),
          { status: 200 },
        ),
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
        { env: ENV, fetch: server(storage) },
      );
      expect(r.code).toBe(1);
      expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
      expect(readdirSync(d)).toEqual(['keep.pdf']);
      noSignature(r);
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
