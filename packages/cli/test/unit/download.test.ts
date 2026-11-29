import {
  closeSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { streamDownload } from '../../src/downloads.js';
import { TEST_TOKEN, makeStubClient, run } from '../helpers.js';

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
    // saved_to is reported as the realpath-resolved canonical path (F3).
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

describe('download --statement', () => {
  it('csv fetches the statement CSV with an authed raw GET and writes --out', async () => {
    const out = join(dir, 'statement.csv');
    const stub = makeStubClient({ rawResponse: () => new Response('a,b\n1,2', { status: 200 }) });
    const r = await run(['download', '--statement', 'INV-42', '--type', 'csv', '--out', out], {
      stub,
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    // The authed raw GET now goes through the core client's getRaw (which injects
    // the auth headers), so the CLI passes only the path.
    expect(r.calls[0].method).toBe('getRaw');
    expect(String(r.calls[0].args[0])).toContain('/statements/INV-42/csv');
    expect(readFileSync(out, 'utf8')).toBe('a,b\n1,2');
    // The token flows into the request header but never into the output.
    expect(r.stdout).not.toContain(TEST_TOKEN);
    expect(r.stderr).not.toContain(TEST_TOKEN);
  });

  it('invoice routes to the invoice PDF endpoint', async () => {
    const out = join(dir, 'invoice.pdf');
    const stub = makeStubClient({ rawResponse: () => new Response('%PDF', { status: 200 }) });
    const r = await run(['download', '--statement', 'INV-42', '--type', 'invoice', '--out', out], {
      stub,
    });
    expect(r.code).toBe(0);
    expect(String(r.calls[0].args[0])).toContain('/statements/INV-42/invoice');
    expect(readFileSync(out, 'utf8')).toBe('%PDF');
  });

  it('an HTTP error surfaces as a structured error (exit 1)', async () => {
    const stub = makeStubClient({
      rawResponse: () => new Response(JSON.stringify({ message: 'not found' }), { status: 404 }),
    });
    const r = await run(
      ['download', '--statement', 'INV-99', '--type', 'csv', '--out', join(dir, 'nf.csv')],
      { stub },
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
