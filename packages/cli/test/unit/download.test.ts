import {
  closeSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { streamDownload } from '../../src/downloads.js';
import { TEST_TOKEN, makeStubClient, run, runReal } from '../helpers.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lg-cli-download-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The canonical (realpath-resolved parent) form of a path, as reported. */
function canonical(p: string): string {
  return join(realpathSync(dirname(p)), basename(p));
}

function trackStub(bytes = 'audio-bytes') {
  return makeStubClient({
    resultFor: (method, path) =>
      method === 'get' && path.endsWith('/download-url')
        ? { data: { download_url: 'https://cdn.example.test/signed-file', expires_in: 600 } }
        : undefined,
    rawResponse: () => new Response(bytes, { status: 200 }),
  });
}

describe('download --track', () => {
  it('mints the signed URL, fetches it with NO auth header, and writes --out', async () => {
    const out = join(dir, 'master.wav');
    const stub = trackStub();
    const r = await run(['download', '--track', '4', '--type', 'audio_24', '--out', out], { stub });
    expect(r.code).toBe(0);
    expect(r.calls[0]).toEqual({
      method: 'get',
      args: ['/tracks/4/files/audio_24/download-url', undefined],
    });
    expect(r.calls[1].method).toBe('raw');
    expect(r.calls[1].args[0]).toBe('https://cdn.example.test/signed-file');
    const rawInit = r.calls[1].args[1] as RequestInit;
    expect(rawInit.headers).toBeUndefined();
    expect(readFileSync(out, 'utf8')).toBe('audio-bytes');
    // saved_to is reported as the realpath-resolved canonical path.
    expect(r.stdout).toContain(canonical(out));
  });

  it('streams a large binary body to disk byte-identically (no full buffering)', async () => {
    const out = join(dir, 'big.wav');
    // A multi-MB binary payload generated at test time (never committed).
    const payload = Buffer.alloc(5 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 256;
    const stub = makeStubClient({
      resultFor: (method, path) =>
        method === 'get' && path.endsWith('/download-url')
          ? { data: { download_url: 'https://cdn.example.test/signed-file' } }
          : undefined,
      rawResponse: () => new Response(payload, { status: 200 }),
    });
    const r = await run(['download', '--track', '4', '--type', 'audio_24', '--out', out], { stub });
    expect(r.code).toBe(0);
    expect(readFileSync(out).equals(payload)).toBe(true);
    expect(r.stdout).toContain(String(payload.length));
  });

  it('maps the preview aliases onto the API asset names', async () => {
    const stub = trackStub();
    const r = await run(
      ['download', '--track', '4', '--type', 'preview_clip', '--out', join(dir, 'clip.mp3')],
      { stub },
    );
    expect(r.code).toBe(0);
    expect(r.calls[0].args[0]).toBe('/tracks/4/files/audio_preview_clip/download-url');
  });

  it('never overwrites an existing file without --force', async () => {
    const out = join(dir, 'existing.wav');
    writeFileSync(out, 'original');
    const r = await run(['download', '--track', '4', '--type', 'audio_16', '--out', out], {
      stub: trackStub('new-bytes'),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('FILE_EXISTS');
    expect(readFileSync(out, 'utf8')).toBe('original');
  });

  it('--force overwrites the existing file', async () => {
    const out = join(dir, 'existing2.wav');
    writeFileSync(out, 'original');
    const r = await run(
      ['download', '--track', '4', '--type', 'audio_16', '--out', out, '--force'],
      { stub: trackStub('new-bytes') },
    );
    expect(r.code).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('new-bytes');
  });

  function failingBodyStub() {
    return makeStubClient({
      resultFor: (method, path) =>
        method === 'get' && path.endsWith('/download-url')
          ? { data: { download_url: 'https://cdn.example.test/signed-file' } }
          : undefined,
      rawResponse: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error('connection reset mid-stream'));
            },
          }),
          { status: 200 },
        ),
    });
  }

  it('a mid-stream failure leaves NO file and NO temp sibling at --out', async () => {
    const failDir = mkdtempSync(join(dir, 'midfail-'));
    const out = join(failDir, 'broken.wav');
    const r = await run(['download', '--track', '4', '--type', 'audio_24', '--out', out], {
      stub: failingBodyStub(),
    });
    expect(r.code).toBe(1);
    // A source-stream failure names the transfer, with fixed text, not the disk.
    expect(r.stderr).toContain(
      'DOWNLOAD_FAILED: The transfer from storage stopped before the file was complete.',
    );
    expect(r.stderr).not.toContain('connection reset');
    expect(r.stderr).not.toContain('WRITE_FAILED');
    expect(existsSync(out)).toBe(false);
    // No `.partial-*` temp sibling remains.
    expect(readdirSync(failDir)).toEqual([]);
  });

  it('--force keeps the ORIGINAL file intact when the transfer fails mid-stream', async () => {
    const failDir = mkdtempSync(join(dir, 'forcefail-'));
    const out = join(failDir, 'keepme.wav');
    writeFileSync(out, 'original-good-bytes');
    const r = await run(
      ['download', '--track', '4', '--type', 'audio_24', '--out', out, '--force'],
      { stub: failingBodyStub() },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    // The pre-existing good file is untouched (temp+atomic-rename never truncated it).
    expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
    // Only the original file remains — no temp sibling.
    expect(readdirSync(failDir)).toEqual(['keepme.wav']);
  });

  function storageStub(response: () => Response) {
    return makeStubClient({
      resultFor: (method, path) =>
        method === 'get' && path.endsWith('/download-url')
          ? { data: { download_url: 'https://cdn.example.test/signed-file' } }
          : undefined,
      rawResponse: response,
    });
  }

  it('a 204 from storage is an error and --force keeps the original file', async () => {
    const d = mkdtempSync(join(dir, 'status204-'));
    const out = join(d, 'keepme.wav');
    writeFileSync(out, 'original-good-bytes');
    const r = await run(
      ['download', '--track', '4', '--type', 'audio_24', '--out', out, '--force'],
      { stub: storageStub(() => new Response(null, { status: 204 })) },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
    expect(readdirSync(d)).toEqual(['keepme.wav']);
  });

  it('an empty 200 from storage is EMPTY_DOWNLOAD and writes no file', async () => {
    const d = mkdtempSync(join(dir, 'empty200-'));
    const out = join(d, 'empty.wav');
    const r = await run(['download', '--track', '4', '--type', 'audio_24', '--out', out], {
      stub: storageStub(() => new Response(null, { status: 200 })),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('EMPTY_DOWNLOAD');
    expect(readdirSync(d)).toEqual([]);
  });

  it('the storage fetch does not follow redirects, and a 302 is DOWNLOAD_FAILED', async () => {
    const d = mkdtempSync(join(dir, 'status302-'));
    const out = join(d, 'keepme.wav');
    writeFileSync(out, 'original-good-bytes');
    const r = await run(
      ['download', '--track', '4', '--type', 'audio_24', '--out', out, '--force'],
      {
        stub: storageStub(
          () =>
            new Response('<html>sign in</html>', {
              status: 302,
              headers: { Location: 'https://login.example.test/' },
            }),
        ),
      },
    );
    expect(r.code).toBe(1);
    expect((r.calls[1].args[1] as RequestInit).redirect).toBe('manual');
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(readFileSync(out, 'utf8')).toBe('original-good-bytes');
    expect(readdirSync(d)).toEqual(['keepme.wav']);
  });

  const SIGNED = 'https://cdn.example.test/signed-file?X-Amz-Signature=SIGdl99qq';
  const thrown: Array<[string, string, () => Error]> = [
    [
      'a network error naming the URL',
      'NETWORK_ERROR',
      () => new TypeError(`fetch failed: ${SIGNED}`),
    ],
    ['a timeout', 'TIMEOUT', () => new DOMException(`timed out: ${SIGNED}`, 'TimeoutError')],
  ];

  for (const [name, code, error] of thrown) {
    it(`a storage fetch that rejects with ${name} is ${code} and leaks no URL`, async () => {
      const d = mkdtempSync(join(dir, 'throw-'));
      const stub = makeStubClient({
        resultFor: (method, path) =>
          method === 'get' && path.endsWith('/download-url')
            ? { data: { download_url: SIGNED } }
            : undefined,
        rawResponse: () => {
          throw error();
        },
      });
      for (const flags of [[], ['--json']]) {
        const r = await run(
          [...flags, 'download', '--track', '4', '--type', 'audio_24', '--out', join(d, 'x.wav')],
          { stub },
        );
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(code);
        for (const text of [r.stdout, r.stderr]) {
          expect(text).not.toContain('SIGdl99qq');
          expect(text).not.toContain('cdn.example.test');
        }
      }
      expect(readdirSync(d)).toEqual([]);
    });
  }

  it('a download_url that is not http(s) is DOWNLOAD_URL_INVALID and is not fetched', async () => {
    const d = mkdtempSync(join(dir, 'badurl-'));
    const stub = makeStubClient({
      resultFor: (method, path) =>
        method === 'get' && path.endsWith('/download-url')
          ? { data: { download_url: 'file:///etc/passwd' } }
          : undefined,
    });
    const r = await run(
      ['download', '--track', '4', '--type', 'audio_24', '--out', join(d, 'x.wav')],
      { stub },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_URL_INVALID');
    expect(r.calls.map((c) => c.method)).toEqual(['get']);
  });

  it('a dot-segment --track is a usage error and makes no call', async () => {
    for (const bad of ['..', '.', '4/..', 'abc', '0']) {
      const r = await run([
        'download',
        '--track',
        bad,
        '--type',
        'audio_16',
        '--out',
        join(dir, 'dot.wav'),
      ]);
      expect(r.code).toBe(2);
      expect(r.calls).toHaveLength(0);
    }
  });

  it('a track public id (a ULID) reaches the route', async () => {
    const ulid = '01JD3X5Y7Z9ABCDEFGHJKMNPQR';
    const r = await run(
      ['download', '--track', ulid, '--type', 'audio_16', '--out', join(dir, 'ulid.wav')],
      { stub: trackStub() },
    );
    expect(r.code).toBe(0);
    expect(r.calls[0].args[0]).toBe(`/tracks/${ulid}/files/audio_16/download-url`);
  });

  it('a write failure during a signed-URL download stays WRITE_FAILED', async () => {
    const d = mkdtempSync(join(dir, 'writefail-'));
    const out = join(d, 'x.wav');
    let pulls = 0;
    // The body delivers one chunk and then waits: only the write side can fail.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
        return new Promise(() => {});
      },
    });
    const sink = (fd: number) =>
      new Writable({
        write(_chunk, _enc, cb) {
          cb(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
        },
        destroy(err, cb) {
          closeSync(fd);
          cb(err);
        },
      });
    const result = await streamDownload(out, body, false, undefined, {
      requireBytes: true,
      sourceError: { code: 'DOWNLOAD_FAILED', message: 'stopped', status: 0 },
      openSink: sink,
    });
    expect('error' in result && result.error.code).toBe('WRITE_FAILED');
    expect(readdirSync(d)).toEqual([]);
  });

  it('a relative --out is rejected before any call (exit 1, INVALID_PATH)', async () => {
    const r = await run(['download', '--track', '4', '--type', 'audio_16', '--out', 'rel.wav']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('INVALID_PATH');
    expect(r.calls).toHaveLength(0);
  });

  it('a missing parent directory is rejected (exit 1)', async () => {
    const r = await run([
      'download',
      '--track',
      '4',
      '--type',
      'audio_16',
      '--out',
      join(dir, 'nope', 'file.wav'),
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('INVALID_PATH');
    expect(r.calls).toHaveLength(0);
  });

  it('an invalid track type is a usage error (exit 2)', async () => {
    const r = await run(['download', '--track', '4', '--type', 'csv', '--out', join(dir, 'x.csv')]);
    expect(r.code).toBe(2);
  });
});

/** A small structurally valid PDF: a catalog, its pages, one page and an xref table. */
function minimalPdf(): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ];
  let body = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) body += `${String(at).padStart(10, '0')} 00000 n \n`;
  return `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

function typed(body: BodyInit | null, contentType: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

const CSV_ENV = {
  LABELGRID_API_TOKEN: TEST_TOKEN,
  LABELGRID_API_URL: 'https://api.example.test/api/public',
};
/** The envelope of a ZIP: its signature, a few bytes and an end record. */
const ZIP = Buffer.concat([
  Buffer.from('PK\x03\x04', 'latin1'),
  Buffer.from('test entry'),
  Buffer.from('PK\x05\x06', 'latin1'),
  Buffer.alloc(18),
]);
const ZIP_END = ZIP.subarray(ZIP.length - 22);
const LINK = 'https://files.example.test/export.zip?signature=signed-value';
const PENDING_MESSAGE = 'The statement export is not ready yet; nothing was written.';
const PENDING_SUGGESTION =
  'An export can take more than 15 minutes. Run the same command again every few minutes. If it is still pending 30 minutes after the first run, or after the last reported failure, stop polling: the export has not finished. It is waiting or running, or it stopped without reporting a failure. The same command later saves the file, reports a failure or is pending again; if the export has not started within six hours, that run can queue a new one. If a run made 6 to 24 hours after the first is still pending, stop and contact support.';
const FAILED_MESSAGE =
  'The previous statement export failed and produced no file. A new export is queued; nothing was written.';
const FAILED_SUGGESTION =
  'If an earlier run already reported a failure for this export, stop and contact support. Otherwise run the same command again every few minutes. If it reports a failure again, stop and contact support. If it is still pending 30 minutes from now, stop polling: the new export has not finished. It is waiting or running, or it stopped without reporting a failure. The same command later saves the file, reports a failure or is pending again; if the export has not started within six hours, that run can queue a new one. If a run made 6 to 24 hours from now is still pending, stop and contact support.';

/** The API's answer once an export is finished. */
function ready(uri: string = LINK): Response {
  return typed(JSON.stringify({ filename: 'a.zip', uri, context: 'cached' }), 'application/json');
}

function isStorage(url: string): boolean {
  return new URL(url).host === 'files.example.test';
}

/** A body that fails before it delivers a byte. */
function failingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('connection reset'));
    },
  });
}

/** Whether a partial download in `caseDir` holds bytes, waiting up to two seconds for it. */
async function partialHasBytes(caseDir: string): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    const partial = readdirSync(caseDir).find((f) => f.includes('.partial-'));
    if (partial !== undefined && statSync(join(caseDir, partial)).size > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

describe('download --statement', () => {
  const INVOICE = '00000000-0000-4000-8000-000000000001';

  /** Runs a forced download over an existing file in a directory of its own. */
  async function forcedOver(type: string, answer: () => Response) {
    const caseDir = mkdtempSync(join(dir, 'case-'));
    const out = join(caseDir, 'statement');
    writeFileSync(out, 'old statement');
    const r = await run(
      ['download', '--statement', INVOICE, '--type', type, '--out', out, '--force'],
      { stub: makeStubClient({ rawResponse: answer }) },
    );
    return { r, out, caseDir };
  }

  it.each<[string, string, () => Response]>([
    ['a 204', 'DOWNLOAD_FAILED', () => new Response(null, { status: 204 })],
    ['a 206 PDF', 'DOWNLOAD_FAILED', () => typed(minimalPdf(), 'application/pdf', 206)],
    ['a PDF sent as text/plain', 'DOWNLOAD_FAILED', () => typed(minimalPdf(), 'text/plain')],
    [
      'a PDF with no media type',
      'DOWNLOAD_FAILED',
      () => new Response(new TextEncoder().encode(minimalPdf())),
    ],
    ['a null body', 'EMPTY_DOWNLOAD', () => typed(null, 'application/pdf')],
    ['an empty body', 'EMPTY_DOWNLOAD', () => typed('', 'application/pdf')],
    ['an HTML page', 'DOWNLOAD_FAILED', () => typed('<html>sign in</html>', 'text/html')],
    [
      'a JSON body',
      'DOWNLOAD_FAILED',
      () => typed('{"error":"Statement not found"}', 'application/json'),
    ],
    [
      'bytes without the PDF signature',
      'DOWNLOAD_FAILED',
      () => typed('<html>sign in</html>\n%%EOF\n', 'application/pdf'),
    ],
    [
      'a PDF without its end marker',
      'DOWNLOAD_FAILED',
      () => typed('%PDF-1.7\ncut', 'application/pdf'),
    ],
  ])(
    'a forced invoice download that fails the PDF checks keeps the existing file: %s',
    async (_what, code, answer) => {
      const { r, out, caseDir } = await forcedOver('invoice', answer);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(code);
      expect(readFileSync(out, 'utf8')).toBe('old statement');
      expect(readdirSync(caseDir)).toEqual([basename(out)]);
      expect(r.stdout).not.toContain('saved_to');
    },
  );

  it('an invoice transfer that stops mid-stream keeps the existing file', async () => {
    const { r, out, caseDir } = await forcedOver(
      'invoice',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('%PDF-1.7\n'));
              controller.error(new Error('connection reset mid-stream'));
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/pdf' } },
        ),
    );
    expect(r.code).toBe(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(r.stderr).toContain('The transfer from storage stopped before the file was complete.');
  });

  it('a statement download without --force and with no existing file writes nothing when the answer fails the checks', async () => {
    const caseDir = mkdtempSync(join(dir, 'case-'));
    const out = join(caseDir, 'statement');
    const r = await run(['download', '--statement', INVOICE, '--type', 'invoice', '--out', out], {
      stub: makeStubClient({ rawResponse: () => typed('{"error":"x"}', 'application/json') }),
    });
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(caseDir)).toEqual([]);
  });

  it('a forced invoice download of a PDF replaces the file', async () => {
    const { r, out, caseDir } = await forcedOver('invoice', () =>
      typed(minimalPdf(), 'application/pdf; charset=binary'),
    );
    expect(r.code).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(minimalPdf());
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
    expect(r.stdout).toContain('saved_to');
    expect(r.stdout).toContain('bytes');
  });

  it('invoice routes to the invoice PDF endpoint', async () => {
    const out = join(dir, 'invoice.pdf');
    const stub = makeStubClient({ rawResponse: () => typed(minimalPdf(), 'application/pdf') });
    const r = await run(['download', '--statement', 'INV-42', '--type', 'invoice', '--out', out], {
      stub,
    });
    expect(r.code).toBe(0);
    expect(String(r.calls[0].args[0])).toContain('/statements/INV-42/invoice');
    expect(readFileSync(out, 'utf8')).toBe(minimalPdf());
  });

  /** Runs a csv download against the real client; storage answers with the ZIP by default. */
  function csvRun(
    out: string,
    flags: string[],
    api: () => Response,
    storage: () => Response | Promise<Response> = () => new Response(ZIP),
  ) {
    return runReal(
      [...['download', '--statement', INVOICE, '--type', 'csv', '--out', out], ...flags],
      { env: CSV_ENV, fetch: (url) => (isStorage(url) ? storage() : api()) },
    );
  }

  /** Runs a forced csv download over an existing file in a directory of its own. */
  async function csvOver(
    api: () => Response,
    storage?: (caseDir: string) => Response | Promise<Response>,
    flags: string[] = [],
  ) {
    const caseDir = mkdtempSync(join(dir, 'case-'));
    const out = join(caseDir, 'statement.zip');
    writeFileSync(out, 'old statement');
    const r = await csvRun(
      out,
      ['--force', ...flags],
      api,
      storage === undefined ? undefined : () => storage(caseDir),
    );
    return { r, out, caseDir, fetches: r.fetches };
  }

  it('a finished csv export is saved as the ZIP, and the link gets no auth header', async () => {
    const out = join(mkdtempSync(join(dir, 'case-')), 'statement.zip');
    const r = await csvRun(out, [], () => ready());
    expect(r.fetches).toHaveLength(2);
    expect(r.code).toBe(0);
    const [api, storage] = r.fetches;
    expect(new URL(api.url).pathname.endsWith(`/statements/${INVOICE}/csv`)).toBe(true);
    expect(new Headers(api.init.headers).get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    expect(storage.url).toBe(LINK);
    expect(storage.init.headers).toBeUndefined();
    expect(storage.init.redirect).toBe('manual');
    expect(readFileSync(out).equals(ZIP)).toBe(true);
    expect(r.stdout).toContain('saved_to');
    for (const text of [r.stdout, r.stderr]) {
      expect(text).not.toContain('signed-value');
      expect(text).not.toContain('a.zip');
      expect(text).not.toContain(TEST_TOKEN);
    }
  });

  it('--force replaces an existing file with the finished csv export', async () => {
    const { r, out, caseDir } = await csvOver(() => ready());
    expect(r.code).toBe(0);
    expect(readFileSync(out).equals(ZIP)).toBe(true);
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
  });

  const notReady: [string, number, () => Response][] = [
    [
      'a queued export',
      202,
      () => typed('{"message":"server text","lockname":"lock-value"}', 'application/json', 202),
    ],
    [
      'an export that is already running',
      409,
      () => typed('{"message":"server text"}', 'application/json', 409),
    ],
  ];

  it.each(notReady)(
    'a csv export that is not ready is EXPORT_PENDING and keeps the file: %s',
    async (_what, _status, answer) => {
      const { r, out, fetches } = await csvOver(answer);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('EXPORT_PENDING');
      expect(r.stderr).toContain(PENDING_SUGGESTION);
      for (const text of [r.stdout, r.stderr]) {
        expect(text).not.toContain('server text');
        expect(text).not.toContain('lock-value');
      }
      expect(fetches).toHaveLength(1);
      expect(readFileSync(out, 'utf8')).toBe('old statement');
    },
  );

  it.each(notReady)(
    'under --json a csv export that is not ready carries its status and suggestion: %s',
    async (_what, status, answer) => {
      const { r } = await csvOver(answer, undefined, ['--json']);
      expect(r.code).toBe(1);
      const { error } = JSON.parse(r.stdout) as { error: Record<string, unknown> };
      expect(error.code).toBe('EXPORT_PENDING');
      expect(error.status).toBe(status);
      expect(error.suggestion).toBe(PENDING_SUGGESTION);
    },
  );

  const afterFailure = () =>
    typed(
      '{"message":"server text","lockname":"lock-value","context":"previous_export_failed"}',
      'application/json',
      202,
    );

  it('a csv export queued after a failed one says so and keeps the file', async () => {
    const { r, out, fetches } = await csvOver(afterFailure);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`EXPORT_PENDING: ${FAILED_MESSAGE}`);
    expect(r.stderr).toContain(FAILED_SUGGESTION);
    for (const text of [r.stdout, r.stderr]) {
      expect(text).not.toContain('server text');
      expect(text).not.toContain('lock-value');
      expect(text).not.toContain('previous_export_failed');
    }
    expect(fetches).toHaveLength(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it('under --json a csv export queued after a failed one carries the failure in details', async () => {
    const { r, out, fetches } = await csvOver(afterFailure, undefined, ['--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({
      error: {
        code: 'EXPORT_PENDING',
        message: FAILED_MESSAGE,
        status: 202,
        suggestion: FAILED_SUGGESTION,
        details: { previous_export_failed: true },
      },
    });
    expect(fetches).toHaveLength(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it.each<[string, number, string, string]>([
    ['another context', 202, '{"context":"cached"}', 'application/json'],
    ['a different case', 202, '{"context":"PREVIOUS_EXPORT_FAILED"}', 'application/json'],
    ['a trailing space', 202, '{"context":"previous_export_failed "}', 'application/json'],
    ['a context of true', 202, '{"context":true}', 'application/json'],
    ['a context of null', 202, '{"context":null}', 'application/json'],
    ['a list with the value', 202, '{"context":["previous_export_failed"]}', 'application/json'],
    ['a nested value', 202, '{"data":{"context":"previous_export_failed"}}', 'application/json'],
    ['only the message', 202, '{"message":"previous_export_failed"}', 'application/json'],
    ['a JSON string', 202, '"previous_export_failed"', 'application/json'],
    ['a JSON list', 202, '[{"context":"previous_export_failed"}]', 'application/json'],
    ['a text body', 202, 'previous_export_failed', 'text/plain'],
    ['an empty body', 202, '', 'application/json'],
    ['a JSON null', 202, 'null', 'application/json'],
    ['a running export', 409, '{"context":"previous_export_failed"}', 'application/json'],
  ])(
    'a csv export is plainly pending unless a 202 reports the failure: %s',
    async (_what, status, body, type) => {
      const { r, out, fetches } = await csvOver(() => typed(body, type, status), undefined, [
        '--json',
      ]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({
        error: {
          code: 'EXPORT_PENDING',
          message: PENDING_MESSAGE,
          status,
          suggestion: PENDING_SUGGESTION,
        },
      });
      expect(fetches).toHaveLength(1);
      expect(readFileSync(out, 'utf8')).toBe('old statement');
    },
  );

  it('a finished csv export is saved whatever its context says', async () => {
    const { r, out } = await csvOver(
      () =>
        typed(JSON.stringify({ uri: LINK, context: 'previous_export_failed' }), 'application/json'),
      undefined,
      ['--json'],
    );
    expect(r.code).toBe(0);
    expect(readFileSync(out).equals(ZIP)).toBe(true);
    expect(r.stdout + r.stderr).not.toContain('previous_export_failed');
  });

  it.each<[string, () => Response]>([
    ['no fields', () => typed('{}', 'application/json')],
    ['a uri that is not text', () => typed('{"uri":5}', 'application/json')],
    ['an ftp uri', () => ready('ftp://files.example.test/signed-value')],
    ['an http uri', () => ready(LINK.replace('https:', 'http:'))],
    ['a uri with a user name', () => ready('https://user:signed-value@files.example.test/a.zip')],
    [
      'the link in another field',
      () => typed(JSON.stringify({ download_url: LINK }), 'application/json'),
    ],
    ['an empty body', () => typed('', 'application/json')],
    ['a text/csv body', () => typed('a,b', 'text/csv')],
    [
      'JSON cut inside the link',
      () => typed(`{"filename":"a.zip","uri":"${LINK}`, 'application/json'),
    ],
  ])('a csv answer without a usable link is DOWNLOAD_URL_INVALID: %s', async (_what, answer) => {
    const { r, out, fetches } = await csvOver(answer);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_URL_INVALID');
    expect(r.stderr).toMatch(/\buri\b/);
    expect(r.stdout + r.stderr).not.toContain('signed-value');
    expect(fetches).toHaveLength(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it.each<[string, string, () => Response]>([
    ['an expired link', 'DOWNLOAD_FAILED', () => new Response('expired', { status: 403 })],
    [
      'a redirect',
      'DOWNLOAD_FAILED',
      () => new Response(null, { status: 302, headers: { Location: `${LINK}&next=1` } }),
    ],
    ['part of the file', 'DOWNLOAD_FAILED', () => new Response(ZIP, { status: 206 })],
    ['no bytes', 'EMPTY_DOWNLOAD', () => new Response('')],
    [
      'the wrong start',
      'DOWNLOAD_FAILED',
      () => new Response(Buffer.concat([Buffer.from('<html>'), ZIP_END])),
    ],
    [
      'no end record',
      'DOWNLOAD_FAILED',
      () => new Response(ZIP.subarray(0, ZIP.length - ZIP_END.length)),
    ],
    [
      'a request that fails',
      'NETWORK_ERROR',
      () => {
        throw new TypeError(`fetch failed for ${LINK}`);
      },
    ],
    [
      'a request that times out',
      'TIMEOUT',
      () => {
        throw new DOMException(`timed out: ${LINK}`, 'TimeoutError');
      },
    ],
  ])('a storage answer that is not a whole ZIP keeps the file: %s', async (_what, code, answer) => {
    const { r, out, caseDir, fetches } = await csvOver(() => ready(), answer);
    expect(fetches).toHaveLength(2);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(code);
    expect(r.stdout + r.stderr).not.toContain('signed-value');
    expect(readFileSync(out, 'utf8')).toBe('old statement');
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
  });

  it('a csv --out that does not end in .zip is refused before any request', async () => {
    const out = join(mkdtempSync(join(dir, 'case-')), 'statement.csv');
    const r = await csvRun(out, [], () => ready());
    expect(r.fetches).toHaveLength(0);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('INVALID_PATH');
    expect(r.stderr).toContain('.zip');
    expect(existsSync(out)).toBe(false);
  });

  it('a csv --out ending in .ZIP is accepted', async () => {
    const out = join(mkdtempSync(join(dir, 'case-')), 'STATEMENT.ZIP');
    const r = await csvRun(out, [], () => ready());
    expect(r.code).toBe(0);
    expect(readFileSync(out).equals(ZIP)).toBe(true);
  });

  it('a 204 csv answer is an error and keeps the file', async () => {
    const { r, out } = await csvOver(() => new Response(null, { status: 204 }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it.each<[string, string, () => Response]>([
    [
      'the body fails after a 202',
      'NETWORK_ERROR',
      () => new Response(failingBody(), { status: 202 }),
    ],
    [
      'the body fails after a 409',
      'NETWORK_ERROR',
      () => new Response(failingBody(), { status: 409 }),
    ],
    [
      'an oversized 409',
      'RESPONSE_TOO_LARGE',
      () =>
        new Response('{"message":"server text"}', {
          status: 409,
          headers: { 'Content-Length': '10000001' },
        }),
    ],
  ])('a csv answer that could not be read keeps its own error: %s', async (_what, code, answer) => {
    const { r, out, fetches } = await csvOver(answer);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(code);
    expect(r.stderr).not.toContain('EXPORT_PENDING');
    expect(fetches).toHaveLength(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it('a 409 with its own error code is that error, not pending', async () => {
    const { r, out, fetches } = await csvOver(() =>
      typed('{"error_code":"EXPORT_UNAVAILABLE","message":"server text"}', 'application/json', 409),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('EXPORT_UNAVAILABLE');
    expect(r.stderr).not.toContain('EXPORT_PENDING');
    expect(fetches).toHaveLength(1);
    expect(readFileSync(out, 'utf8')).toBe('old statement');
  });

  it('a transfer that stops after bytes were written keeps the file', async () => {
    let sawBytes = false;
    let pulls = 0;
    const { r, out, caseDir } = await csvOver(
      () => ready(),
      (current) =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new Uint8Array(ZIP.subarray(0, 8)));
                return;
              }
              sawBytes = await partialHasBytes(current);
              controller.error(new Error(`connection reset for ${LINK}`));
            },
          }),
        ),
    );
    expect(sawBytes).toBe(true);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('DOWNLOAD_FAILED');
    expect(r.stdout + r.stderr).not.toContain('signed-value');
    expect(readFileSync(out, 'utf8')).toBe('old statement');
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
  });

  it('a second csv save to the same path is refused without a request', async () => {
    const out = join(mkdtempSync(join(dir, 'case-')), 'statement.zip');
    const first = await csvRun(out, [], () => ready());
    expect(first.code).toBe(0);
    const second = await csvRun(out, [], () => ready());
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('FILE_EXISTS');
    expect(second.fetches).toHaveLength(0);
    expect(readFileSync(out).equals(ZIP)).toBe(true);
  });

  it('a csv path taken during the transfer is FILE_EXISTS and is kept', async () => {
    const caseDir = mkdtempSync(join(dir, 'case-'));
    const out = join(caseDir, 'statement.zip');
    const r = await csvRun(
      out,
      [],
      () => ready(),
      () => {
        writeFileSync(out, 'written meanwhile');
        return new Response(ZIP);
      },
    );
    expect(r.fetches).toHaveLength(2);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('FILE_EXISTS');
    expect(readFileSync(out, 'utf8')).toBe('written meanwhile');
    expect(readdirSync(caseDir)).toEqual([basename(out)]);
  });

  it('an HTTP error surfaces as a structured error (exit 1)', async () => {
    const out = join(mkdtempSync(join(dir, 'case-')), 'nf.zip');
    const r = await csvRun(out, [], () =>
      typed('{"error":"No statement found"}', 'application/json', 404),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('NOT_FOUND');
  });

  it('an invalid statement type is a usage error (exit 2)', async () => {
    const r = await run([
      'download',
      '--statement',
      'INV-1',
      '--type',
      'audio_16',
      '--out',
      join(dir, 'x'),
    ]);
    expect(r.code).toBe(2);
  });
});

describe('download — mode selection', () => {
  it('rejects both --track and --statement (exit 2)', async () => {
    const r = await run([
      'download',
      '--track',
      '4',
      '--statement',
      'INV-1',
      '--type',
      'csv',
      '--out',
      join(dir, 'x'),
    ]);
    expect(r.code).toBe(2);
  });

  it('rejects neither (exit 2)', async () => {
    const r = await run(['download', '--type', 'csv', '--out', join(dir, 'x')]);
    expect(r.code).toBe(2);
  });
});
