import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiResult, LabelGridClient } from '../../src/api/http.js';

const BASE = 'https://api.example.test/api/public';
const VERSION = '9.9.9';

function jsonResponse(status: number, body?: unknown, headers?: Record<string, string>): Response {
  const init: ResponseInit = { status, headers };
  if (body === undefined) {
    return new Response(null, init);
  }
  return new Response(JSON.stringify(body), init);
}

function makeClient(fetchFn: typeof fetch) {
  return new LabelGridClient({ baseUrl: BASE, token: 'tok-123', fetchFn, version: VERSION });
}

function lastInit(fetchFn: ReturnType<typeof vi.fn>): RequestInit {
  return fetchFn.mock.calls[fetchFn.mock.calls.length - 1][1] as RequestInit;
}
function lastUrl(fetchFn: ReturnType<typeof vi.fn>): string {
  return String(fetchFn.mock.calls[fetchFn.mock.calls.length - 1][0]);
}
function headerOf(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string>)[name];
}

function isOk<T>(r: ApiResult<T>): r is { data: T } {
  return 'data' in r;
}

describe('LabelGridClient headers', () => {
  it('sends Authorization, Accept and versioned User-Agent on every request', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    await makeClient(fetchFn as unknown as typeof fetch).get('/me');
    const init = lastInit(fetchFn);
    expect(headerOf(init, 'Authorization')).toBe('Bearer tok-123');
    expect(headerOf(init, 'Accept')).toBe('application/json');
    expect(headerOf(init, 'User-Agent')).toBe(`labelgrid-mcp/${VERSION}`);
  });

  it('honors a caller-supplied userAgent verbatim', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok-123',
      fetchFn: fetchFn as unknown as typeof fetch,
      version: VERSION,
      userAgent: `labelgrid-cli/${VERSION}`,
    });
    await client.get('/me');
    expect(headerOf(lastInit(fetchFn), 'User-Agent')).toBe(`labelgrid-cli/${VERSION}`);
  });
});

describe('LabelGridClient query serialization', () => {
  it('serializes nested filter[...] objects and array[] values', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, []));
    await makeClient(fetchFn as unknown as typeof fetch).get('/releases', {
      filter: { label_id: 5 },
      metrics: ['streams', 'saves'],
      page: 2,
      skip: undefined,
    });
    const url = decodeURIComponent(lastUrl(fetchFn));
    expect(url).toContain('filter[label_id]=5');
    expect(url).toContain('metrics[]=streams');
    expect(url).toContain('metrics[]=saves');
    expect(url).toContain('page=2');
    expect(url).not.toContain('skip');
  });
});

describe('LabelGridClient idempotency', () => {
  it('adds an Idempotency-Key when idempotency:true', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    await makeClient(fetchFn as unknown as typeof fetch).post(
      '/releases',
      { title: 'x' },
      {
        idempotency: true,
      },
    );
    const key = headerOf(lastInit(fetchFn), 'Idempotency-Key');
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('generates a fresh key per idempotent call', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const c = makeClient(fetchFn as unknown as typeof fetch);
    await c.post('/releases', {}, { idempotency: true });
    const k1 = headerOf(lastInit(fetchFn), 'Idempotency-Key');
    await c.post('/releases', {}, { idempotency: true });
    const k2 = headerOf(lastInit(fetchFn), 'Idempotency-Key');
    expect(k1).toBeTruthy();
    expect(k2).toBeTruthy();
    expect(k1).not.toBe(k2);
  });

  it('omits the Idempotency-Key when not requested', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    await makeClient(fetchFn as unknown as typeof fetch).post('/labels', { name: 'x' });
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toBeUndefined();
  });

  it('uses a caller-supplied idempotency key verbatim', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    await makeClient(fetchFn as unknown as typeof fetch).post(
      '/releases',
      {},
      { idempotency: true, idempotencyKey: 'my-fixed-key-123' },
    );
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toBe('my-fixed-key-123');
  });
});

describe('LabelGridClient success bodies', () => {
  it('returns { data } for a 2xx JSON body', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { id: 42 }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get<{ id: number }>(
      '/releases/42',
    );
    expect(isOk(r)).toBe(true);
    if (isOk(r)) expect(r.data.id).toBe(42);
  });

  it('returns { data: null } for an empty 204 body', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(204));
    const r = await makeClient(fetchFn as unknown as typeof fetch).delete('/labels/1');
    expect(isOk(r)).toBe(true);
    if (isOk(r)) expect(r.data).toBeNull();
  });
});

describe('LabelGridClient replayed response without a record', () => {
  const post = (res: Response) =>
    makeClient(vi.fn(async () => res) as unknown as typeof fetch).post('/x', {});

  it.each([['true'], ['TRUE'], ['True']])(
    'a 201 with an empty body and Idempotency-Response-Unavailable: %s is marked',
    async (value) => {
      const r = await post(
        new Response(null, { status: 201, headers: { 'Idempotency-Response-Unavailable': value } }),
      );
      expect(r).toEqual({ data: null, replayUnavailable: true });
    },
  );

  it('the header name is matched case-insensitively', async () => {
    const r = await post(
      new Response('', { status: 201, headers: { 'idempotency-response-unavailable': 'true' } }),
    );
    expect(r).toEqual({ data: null, replayUnavailable: true });
  });

  it.each([
    ['a 201 empty body without the header', () => new Response(null, { status: 201 })],
    [
      'a 202 empty body with the header',
      () =>
        new Response(null, {
          status: 202,
          headers: { 'Idempotency-Response-Unavailable': 'true' },
        }),
    ],
    ['a 204', () => new Response(null, { status: 204 })],
    [
      'a 201 JSON null body with the header',
      () =>
        new Response('null', {
          status: 201,
          headers: { 'Idempotency-Response-Unavailable': 'true' },
        }),
    ],
    [
      'a 201 empty body with the header set to false',
      () =>
        new Response(null, {
          status: 201,
          headers: { 'Idempotency-Response-Unavailable': 'false' },
        }),
    ],
    [
      'a 201 whose body is only a UTF-8 BOM, with the header',
      () =>
        new Response(new Uint8Array([0xef, 0xbb, 0xbf]), {
          status: 201,
          headers: { 'Idempotency-Response-Unavailable': 'true' },
        }),
    ],
  ])('%s is not marked', async (_name, make) => {
    const r = await post(make());
    expect(r).toEqual({ data: null });
    expect('replayUnavailable' in r).toBe(false);
  });

  it('types a marked replay as its own member, whose data is null', () => {
    // Checked by the compiler, never run: on a marked replay `data` is null.
    const read = (r: ApiResult<{ id: number }>): number | undefined => {
      if (!('data' in r)) return undefined;
      if (r.replayUnavailable === true) {
        // @ts-expect-error a marked replay carries no record
        return r.data.id;
      }
      return r.data.id;
    };
    expect(typeof read).toBe('function');
  });
});

describe('LabelGridClient error normalization', () => {
  it('maps 401 to TOKEN_INVALID with a token suggestion and never throws', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(401, { message: 'Unauthenticated.' }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/me');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) {
      expect(r.error.code).toBe('TOKEN_INVALID');
      expect(r.error.status).toBe(401);
      expect(r.error.suggestion).toContain('LABELGRID_API_TOKEN');
    }
  });

  it('passes through a server code on 403', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(403, {
        error: { code: 'RELEASE_LOCKED_FIELDS', message: 'Some fields are locked' },
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).patch('/releases/1', {});
    if (!isOk(r)) {
      expect(r.error.code).toBe('RELEASE_LOCKED_FIELDS');
      expect(r.error.message).toBe('Some fields are locked');
    }
  });

  it('falls back to FORBIDDEN on 403 without a code', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(403, { message: 'Your plan does not allow this' }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/x');
    if (!isOk(r)) {
      expect(r.error.code).toBe('FORBIDDEN');
      expect(r.error.message).toBe('Your plan does not allow this');
    }
  });

  it('maps 404 to NOT_FOUND', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(404, { message: 'Not found' }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/releases/999');
    if (!isOk(r)) expect(r.error.code).toBe('NOT_FOUND');
  });

  it('passes through the public delivery status error code and details on 404', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(404, {
        message: 'The release is not accessible.',
        error_code: 'RELEASE_NOT_ACCESSIBLE',
        details: [],
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).get(
      '/releases/999/delivery-status',
    );
    if (!isOk(r)) {
      expect(r.error).toMatchObject({
        code: 'RELEASE_NOT_ACCESSIBLE',
        message: 'The release is not accessible.',
        status: 404,
        details: [],
      });
    }
  });

  it('passes through a server code on 409', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(409, { error: { code: 'IDEMPOTENCY_IN_FLIGHT', message: 'in flight' } }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).post(
      '/releases',
      {},
      { idempotency: true },
    );
    if (!isOk(r)) expect(r.error.code).toBe('IDEMPOTENCY_IN_FLIGHT');
  });

  it('passes through blocking review issues on 409', async () => {
    const blockingIssues = [
      { id: 17, code: 'release_title_format' },
      { id: 23, code: 'cover_art_text' },
    ];
    const fetchFn = vi.fn(async () =>
      jsonResponse(409, {
        message: 'Resolve the blocking issues before confirming review.',
        error_code: 'blocking_issues_open',
        blocking_issues: blockingIssues,
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).post(
      '/releases/9/confirm-review',
    );
    if (!isOk(r)) {
      expect(r.error).toMatchObject({
        code: 'blocking_issues_open',
        status: 409,
        blocking_issues: blockingIssues,
      });
    }
  });

  describe('a 422 proof refusal', () => {
    const message = 'This release still needs supporting documents before it can be resubmitted.';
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

    it('passes through the send-back time and requirements of a 422 proof refusal', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, {
          message,
          error_code: 'proof_documents_required',
          details,
          sendback_at: sentBackAt,
          requirements,
        }),
      );
      const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases/9/distribute');
      expect(isOk(r)).toBe(false);
      if (!isOk(r)) {
        expect(r.error).toMatchObject({
          code: 'proof_documents_required',
          status: 422,
          details,
          sendback_at: sentBackAt,
        });
        // Entries arrive whole, including a key this client does not know.
        expect(r.error.requirements).toEqual(requirements);
      }
    });

    it('passes them through on the nested error shape too', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, {
          error: { code: 'proof_documents_required', message },
          details,
          sendback_at: sentBackAt,
          requirements,
        }),
      );
      const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases/9/distribute');
      expect(isOk(r)).toBe(false);
      if (!isOk(r)) {
        expect(r.error).toMatchObject({
          code: 'proof_documents_required',
          status: 422,
          message,
          details,
          sendback_at: sentBackAt,
        });
        expect(r.error.requirements).toEqual(requirements);
      }
    });

    it('adds neither key to an error that does not carry them', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, { message: 'The given data was invalid.', errors: { title: ['x'] } }),
      );
      const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases', {});
      expect(isOk(r)).toBe(false);
      if (!isOk(r)) {
        expect('sendback_at' in r.error).toBe(false);
        expect('requirements' in r.error).toBe(false);
      }
    });
  });

  it('maps 422 to VALIDATION_FAILED with errors and errors_structured passthrough', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(422, {
        message: 'The given data was invalid.',
        errors: { title: ['required'] },
        errors_structured: [{ field: 'title', code: 'required' }],
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases', {});
    if (!isOk(r)) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.errors).toEqual({ title: ['required'] });
      expect(r.error.errors_structured).toEqual([{ field: 'title', code: 'required' }]);
    }
  });

  it('passes a 422 server `code` through instead of VALIDATION_FAILED', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(422, { message: 'The file is compressed audio.', code: 'wav_compressed_audio' }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).post('/tracks/1/files', {});
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) {
      expect(r.error.code).toBe('wav_compressed_audio');
      expect(r.error.status).toBe(422);
    }
  });

  it('keeps VALIDATION_FAILED for a field-validation 422 the server labels validation_failed', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(422, {
        message: 'The s3 key field is required.',
        errors: { s3_key: ['required'] },
        code: 'validation_failed',
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).put(
      '/tracks/1/files/stereo',
      {},
    );
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.errors).toEqual({ s3_key: ['required'] });
    }
  });

  it('passes a 422 server `error_code` through instead of VALIDATION_FAILED', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(422, {
        message: 'The label allowance is reached.',
        error_code: 'active_label_cap_exceeded',
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases/9/distribute');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) {
      expect(r.error.code).toBe('active_label_cap_exceeded');
    }
  });

  it('maps 429 to RATE_LIMITED with retry_after_seconds from Retry-After', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(429, { message: 'Too Many Requests' }, { 'Retry-After': '37' }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/analytics/summary');
    if (!isOk(r)) {
      expect(r.error.code).toBe('RATE_LIMITED');
      expect(r.error.retry_after_seconds).toBe(37);
    }
  });

  it('maps 5xx to SERVER_ERROR', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(503, { message: 'boom' }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/me');
    if (!isOk(r)) expect(r.error.code).toBe('SERVER_ERROR');
  });

  it('passes through the public delivery status error code on 5xx', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(500, {
        message: 'The delivery status could not be processed.',
        error_code: 'PROCESSING_ERROR',
        details: [],
      }),
    );
    const r = await makeClient(fetchFn as unknown as typeof fetch).get(
      '/releases/1/delivery-status',
    );
    if (!isOk(r)) {
      expect(r.error).toMatchObject({
        code: 'PROCESSING_ERROR',
        message: 'The delivery status could not be processed.',
        status: 500,
        details: [],
      });
    }
  });

  it('understands all four backend error body shapes', async () => {
    const shapes: Array<[unknown, string]> = [
      [{ message: 'plain message' }, 'plain message'],
      [{ error: 'string error' }, 'string error'],
      [{ errors: { field: ['bad'] } }, 'bad'],
      [{ error: { code: 'X_CODE', message: 'nested message' } }, 'nested message'],
    ];
    for (const [body, needle] of shapes) {
      const fetchFn = vi.fn(async () => jsonResponse(400, body));
      const r = await makeClient(fetchFn as unknown as typeof fetch).get('/x');
      expect(isOk(r)).toBe(false);
      if (!isOk(r)) {
        expect(typeof r.error.message).toBe('string');
        expect(JSON.stringify(r.error)).toContain(needle);
      }
    }
  });

  it('maps a fetch rejection to NETWORK_ERROR without throwing', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/me');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('NETWORK_ERROR');
  });
});

describe('LabelGridClient HTTP methods', () => {
  it('uses the correct method for patch/put/delete', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    const c = makeClient(fetchFn as unknown as typeof fetch);
    await c.patch('/labels/1', { name: 'x' });
    expect(lastInit(fetchFn).method).toBe('PATCH');
    await c.put('/releases/1/landing-config', { action_list: [] });
    expect(lastInit(fetchFn).method).toBe('PUT');
    await c.delete('/labels/1');
    expect(lastInit(fetchFn).method).toBe('DELETE');
  });

  it('serializes a delete query, and sends no query string at all without one', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(204));
    const c = makeClient(fetchFn as unknown as typeof fetch);
    await c.delete('/writers/9');
    expect(lastUrl(fetchFn)).toBe(`${BASE}/writers/9`);
    await c.delete('/writers/9', { replace_with: 4 });
    expect(lastUrl(fetchFn)).toBe(`${BASE}/writers/9?replace_with=4`);
    // An explicitly-undefined value is dropped, not spelled as an empty parameter.
    await c.delete('/writers/9', { replace_with: undefined });
    expect(lastUrl(fetchFn)).toBe(`${BASE}/writers/9`);
  });

  it('supports idempotency on put', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    await makeClient(fetchFn as unknown as typeof fetch).put('/x', {}, { idempotency: true });
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toBeTruthy();
  });

  it('raw() never sends the Authorization header (presigned PUT)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, {}));
    await makeClient(fetchFn as unknown as typeof fetch).raw('https://s3.example/put-here', {
      method: 'PUT',
      body: 'bytes',
    });
    const init = lastInit(fetchFn);
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(init.method).toBe('PUT');
  });
});

describe('LabelGridClient.postMultipart', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgmcp-http-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('sets the Blob media type from the file extension', async () => {
    const jpg = join(dir, 'cover.jpg');
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart('/x', jpg, 'file');
    const form = lastInit(fetchFn).body as FormData;
    const file = form.get('file') as File;
    expect(file.type).toBe('image/jpeg');
  });

  it('arms the raw transfer timeout (not the short JSON timeout) on the multipart path', async () => {
    // A large multipart upload on a slow uplink must not abort at the 60s JSON
    // deadline: a raw-body request uses rawTimeoutMs. With a tiny timeoutMs but a
    // generous rawTimeoutMs, a fetch that takes ~40ms times out for a JSON GET
    // but completes for a multipart POST.
    const tiff = join(dir, 'art.tiff');
    writeFileSync(tiff, Buffer.from([0x49, 0x49, 0x2a, 0x00]));
    const slowFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(jsonResponse(200, { ok: true })), 40);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(init.signal?.reason);
        });
      })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: slowFetch,
      version: VERSION,
      timeoutMs: 5,
      rawTimeoutMs: 10_000,
    });
    // The JSON path uses the 5ms timeout and aborts.
    const jsonResult = await client.get('/me');
    expect('error' in jsonResult && jsonResult.error.code).toBe('TIMEOUT');
    // The multipart path uses the 10s raw timeout and completes.
    const uploadResult = await client.postMultipart('/x', tiff, 'file');
    expect('data' in uploadResult).toBe(true);
  });

  it('sends a caller-supplied Idempotency-Key verbatim', async () => {
    const pdf = join(dir, 'proof.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => jsonResponse(201, { data: {} }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart(
      '/x',
      pdf,
      'file',
      undefined,
      { idempotency: true, idempotencyKey: 'retry-key-0001' },
    );
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toBe('retry-key-0001');
  });

  it('sends an explicit idempotencyKey even without idempotency: true', async () => {
    const pdf = join(dir, 'proof-key-only.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => jsonResponse(201, { data: {} }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart(
      '/x',
      pdf,
      'file',
      undefined,
      { idempotencyKey: 'key-only-0001' },
    );
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toBe('key-only-0001');
  });

  it('generates an Idempotency-Key when idempotency is on and no key is given', async () => {
    const pdf = join(dir, 'proof-gen.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => jsonResponse(201, { data: {} }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart(
      '/x',
      pdf,
      'file',
      undefined,
      { idempotency: true },
    );
    expect(headerOf(lastInit(fetchFn), 'Idempotency-Key')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it('appends one bare-key[] part per value for an array extra, in order', async () => {
    const pdf = join(dir, 'proof-tracks.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => jsonResponse(201, { data: {} }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart('/x', pdf, 'file', {
      type: 'rights_proof',
      track_ids: ['3', '10', '7'],
    });
    const form = lastInit(fetchFn).body as FormData;
    expect(form.getAll('track_ids[]')).toEqual(['3', '10', '7']);
    expect(form.has('track_ids[][]')).toBe(false);
    expect(form.has('track_ids')).toBe(false);
    expect([...form.keys()]).toEqual(['file', 'type', 'track_ids[]', 'track_ids[]', 'track_ids[]']);
  });

  it('leaves an existing-style call unchanged: string extras, no Idempotency-Key', async () => {
    const pdf = join(dir, 'license.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    await makeClient(fetchFn as unknown as typeof fetch).postMultipart(
      '/tracks/4/licenses',
      pdf,
      'file',
      { type: 'cover', license_id: 'REF-1' },
    );
    const init = lastInit(fetchFn);
    expect(lastUrl(fetchFn)).toBe(`${BASE}/tracks/4/licenses`);
    expect(init.method).toBe('POST');
    expect(headerOf(init, 'Idempotency-Key')).toBeUndefined();
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(['file', 'type', 'license_id']);
    expect(form.get('type')).toBe('cover');
    expect((form.get('file') as File).name).toBe('license.pdf');
  });

  async function keyedUpload(response: () => Response) {
    const pdf = join(dir, 'proof-replay.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4'));
    const fetchFn = vi.fn(async () => response());
    return makeClient(fetchFn as unknown as typeof fetch).postMultipart(
      '/x',
      pdf,
      'file',
      undefined,
      { idempotencyKey: 'retry-key-0001' },
    );
  }

  it('marks a replayed success', async () => {
    const r = await keyedUpload(() =>
      jsonResponse(201, { id: 3 }, { 'Idempotency-Replayed': 'true' }),
    );
    expect(r).toStrictEqual({ data: { id: 3 }, replayed: true });
  });

  it('marks a replay whose response was not kept', async () => {
    const r = await keyedUpload(() =>
      jsonResponse(201, undefined, {
        'Idempotency-Response-Unavailable': 'true',
        'Idempotency-Replayed': 'true',
      }),
    );
    expect(r).toStrictEqual({ data: null, replayUnavailable: true, replayed: true });
  });

  it.each([
    ['no replay header', undefined],
    ['a replay header of false', { 'Idempotency-Replayed': 'false' }],
  ])('adds nothing to a success that is not a replay: %s', async (_what, headers) => {
    const r = await keyedUpload(() => jsonResponse(201, { id: 3 }, headers));
    expect(r).toStrictEqual({ data: { id: 3 } });
  });

  it('does not mark an error', async () => {
    const r = await keyedUpload(() =>
      jsonResponse(422, { message: 'no' }, { 'Idempotency-Replayed': 'true' }),
    );
    expect('error' in r).toBe(true);
    expect('replayed' in r).toBe(false);
  });
});

describe('LabelGridClient response-size bounds', () => {
  const MAX = 10_000_000;
  function fakeRes(over: { contentLength?: string; text: string }): Response {
    return {
      ok: true,
      status: 200,
      headers: new Headers(over.contentLength ? { 'Content-Length': over.contentLength } : {}),
      text: async () => over.text,
    } as unknown as Response;
  }

  it('rejects a response whose Content-Length exceeds the limit before reading', async () => {
    const fetchFn = vi.fn(async () => fakeRes({ contentLength: String(MAX + 1), text: 'small' }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/big');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
  });

  it('rejects a chunked response whose body exceeds the limit after reading', async () => {
    const fetchFn = vi.fn(async () => fakeRes({ text: 'x'.repeat(MAX + 1) }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/big');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
  });

  it('aborts a streamed body the moment it crosses the byte limit (cancels the reader)', async () => {
    const chunk = new Uint8Array(6_000_000);
    let reads = 0;
    let cancelled = false;
    const body = {
      getReader() {
        let i = 0;
        return {
          read: async () => {
            if (i < 2) {
              i += 1;
              reads += 1;
              return { done: false, value: chunk };
            }
            return { done: true, value: undefined };
          },
          cancel: async () => {
            cancelled = true;
          },
        };
      },
    };
    const res = { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
    const fetchFn = vi.fn(async () => res);
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/big');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
    // Two 6MB chunks cross the 10MB ceiling on the second read; the reader is
    // cancelled and the stream is never drained to completion (no 3rd read).
    expect(cancelled).toBe(true);
    expect(reads).toBe(2);
  });

  it('returns RESPONSE_TOO_LARGE even when cancelling the oversized stream rejects', async () => {
    const chunk = new Uint8Array(6_000_000);
    const body = {
      getReader() {
        let i = 0;
        return {
          read: async () => {
            if (i < 2) {
              i += 1;
              return { done: false, value: chunk };
            }
            return { done: true, value: undefined };
          },
          // A cancel() that rejects must not mask the size bound.
          cancel: async () => {
            throw new Error('cancel failed');
          },
        };
      },
    };
    const res = { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
    const fetchFn = vi.fn(async () => res);
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/big');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
  });

  it('rejects a multi-byte body over the BYTE limit even when under the char limit', async () => {
    // '€' is 3 UTF-8 bytes but one UTF-16 code unit: 3.4M chars = 10.2M bytes.
    // The old text.length check (3.4M < 10M) would have let this through.
    const multibyte = '€'.repeat(3_400_000);
    expect(multibyte.length).toBeLessThan(MAX);
    expect(Buffer.byteLength(multibyte, 'utf8')).toBeGreaterThan(MAX);
    const fetchFn = vi.fn(async () => fakeRes({ text: multibyte }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).get('/big');
    expect(isOk(r)).toBe(false);
    if (!isOk(r)) expect(r.error.code).toBe('RESPONSE_TOO_LARGE');
  });
});

describe('LabelGridClient.getRaw', () => {
  it('returns the live Response on success and sends the auth headers', async () => {
    const fetchFn = vi.fn(async () => new Response('a,b\n1,2', { status: 200 }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).getRaw('/statements/INV-1/csv');
    expect(r.ok).toBe(true);
    if (r.ok) expect(await r.res.text()).toBe('a,b\n1,2');
    const init = lastInit(fetchFn);
    expect(headerOf(init, 'Authorization')).toBe('Bearer tok-123');
    expect(headerOf(init, 'User-Agent')).toBe(`labelgrid-mcp/${VERSION}`);
    expect(lastUrl(fetchFn)).toBe(`${BASE}/statements/INV-1/csv`);
  });

  it('serializes a query object via buildQuery', async () => {
    const fetchFn = vi.fn(async () => new Response('ok', { status: 200 }));
    await makeClient(fetchFn as unknown as typeof fetch).getRaw('/statements/export/csv', {
      start_date: '2026-01-01',
      end_date: undefined,
    });
    expect(lastUrl(fetchFn)).toBe(`${BASE}/statements/export/csv?start_date=2026-01-01`);
  });

  it('normalizes a non-2xx into the same structured error as the JSON path', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(404, { message: 'gone' }));
    const r = await makeClient(fetchFn as unknown as typeof fetch).getRaw('/statements/X/invoice');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('NOT_FOUND');
      expect(r.error.message).toBe('gone');
      expect(r.error.status).toBe(404);
    }
  });

  it('maps a timed-out download to a structured TIMEOUT error', async () => {
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: hangingFetch,
      version: VERSION,
      rawTimeoutMs: 20,
    });
    const r = await client.getRaw('/statements/X/invoice');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('TIMEOUT');
  });
});

describe('request timeouts', () => {
  it('maps a timed-out API request to a structured TIMEOUT error', async () => {
    // A stub that honors the abort signal like real fetch: rejects on abort.
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: 'tok',
      fetchFn: hangingFetch,
      version: '0.0.0-test',
      timeoutMs: 25,
    });
    const result = await client.get('/me');
    expect('error' in result && result.error.code).toBe('TIMEOUT');
    expect('error' in result && result.error.message).toContain('timed out');
  });

  it('passes an abort signal to raw transfers', async () => {
    let sawSignal = false;
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      sawSignal = init?.signal instanceof AbortSignal;
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: 'tok',
      fetchFn,
      version: '0.0.0-test',
    });
    await client.raw('https://storage.example.test/presigned', { method: 'PUT', body: 'x' });
    expect(sawSignal).toBe(true);
  });

  it('raw() composes a caller signal with the timeout instead of replacing it', async () => {
    // A caller-supplied signal must NOT disable the transfer timeout. With a tiny
    // rawTimeoutMs and a never-aborting caller signal, the fetch still times out.
    let seenSignal: AbortSignal | undefined;
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: 'tok',
      fetchFn: hangingFetch,
      version: '0.0.0-test',
      rawTimeoutMs: 20,
    });
    const callerSignal = new AbortController().signal; // never aborts on its own
    await expect(
      client.raw('https://storage.example.test/presigned', {
        method: 'GET',
        signal: callerSignal,
      }),
    ).rejects.toBeDefined();
    // The signal handed to fetch is the composed one, not the caller's verbatim.
    expect(seenSignal).not.toBe(callerSignal);
    expect(seenSignal?.aborted).toBe(true);
  });

  it('maps a timeout that fires mid-stream to a structured TIMEOUT error', async () => {
    const stallingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
      pull() {
        return new Promise<void>((_resolve, reject) => {
          setTimeout(
            () => reject(new DOMException('The operation timed out.', 'TimeoutError')),
            10,
          );
        });
      },
    });
    const fetchFn = (async () =>
      new Response(stallingBody, { status: 200 })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: 'https://api.example.test/api/public',
      token: 'tok',
      fetchFn,
      version: '0.0.0-test',
    });
    const result = await client.get('/me');
    expect('error' in result && result.error.code).toBe('TIMEOUT');
    expect('error' in result && result.error.message).toContain('reading the response');
  });
});

describe('LabelGridClient exchange', () => {
  it('exchange returns the result, the HTTP status and the replay marker', async () => {
    const ok = makeClient(
      vi.fn(async () => jsonResponse(200, { id: 1 })) as unknown as typeof fetch,
    );
    expect(await ok.exchange('GET', '/x')).toEqual({
      result: { data: { id: 1 } },
      status: 200,
      replayed: false,
    });

    const replay = makeClient(
      vi.fn(async () =>
        jsonResponse(201, { id: 2 }, { 'Idempotency-Replayed': 'true' }),
      ) as unknown as typeof fetch,
    );
    expect(await replay.exchange('POST', '/x', { body: {} })).toEqual({
      result: { data: { id: 2 } },
      status: 201,
      replayed: true,
    });

    const empty = makeClient(vi.fn(async () => jsonResponse(204)) as unknown as typeof fetch);
    expect(await empty.exchange('DELETE', '/x')).toEqual({
      result: { data: null },
      status: 204,
      replayed: false,
    });

    const lost = makeClient(
      vi.fn(async () => {
        throw new TypeError('socket hang up');
      }) as unknown as typeof fetch,
    );
    const out = await lost.exchange('POST', '/x', { body: {} });
    expect(out.status).toBe(0);
    expect(out.replayed).toBe(false);
    expect('error' in out.result && out.result.error.code).toBe('NETWORK_ERROR');
  });

  it.each([
    [500, { message: 'Server Error' }, 'SERVER_ERROR'],
    [422, { message: 'The amount may not be zero.' }, 'VALIDATION_FAILED'],
  ])('exchange marks a replayed %i error as a replay', async (status, body, code) => {
    const client = makeClient(
      vi.fn(async () =>
        jsonResponse(status, body, { 'Idempotency-Replayed': 'true' }),
      ) as unknown as typeof fetch,
    );
    const out = await client.exchange('POST', '/x', { body: {} });
    expect(out.status).toBe(status);
    expect(out.replayed).toBe(true);
    expect('error' in out.result && out.result.error.code).toBe(code);
  });

  it('exchange does not mark an error without the replay header', async () => {
    const client = makeClient(
      vi.fn(async () => jsonResponse(500, { message: 'Server Error' })) as unknown as typeof fetch,
    );
    const out = await client.exchange('POST', '/x', { body: {} });
    expect(out.status).toBe(500);
    expect(out.replayed).toBe(false);
  });

  it('exchange sends a key given without the idempotency flag', async () => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(201, { id: 4 }),
    );
    const client = makeClient(fetchFn as unknown as typeof fetch);
    await client.exchange('POST', '/x', { body: {}, idempotencyKey: 'abcd1234' });
    const init = fetchFn.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('abcd1234');
  });

  it('the verbs return exactly what they returned before', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: 3 }, { 'Idempotency-Replayed': 'true' }),
    );
    const client = makeClient(fetchFn as unknown as typeof fetch);
    for (const result of [
      await client.get('/x'),
      await client.post('/x', {}),
      await client.patch('/x', {}),
      await client.delete('/x'),
    ]) {
      expect(result).toStrictEqual({ data: { id: 3 } });
    }
  });
});

describe('mutation-safe errors, getRaw redirects, and caller cancellation', () => {
  it('uses write-safe TIMEOUT wording on mutations and never prints 0 seconds for sub-second timeouts', async () => {
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const client = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: hangingFetch,
      version: VERSION,
      timeoutMs: 25,
    });
    const read = await client.get('/releases');
    expect('error' in read && read.error.code).toBe('TIMEOUT');
    if ('error' in read) {
      expect(read.error.message).toContain('25ms');
      expect(read.error.message).not.toContain('0 seconds');
      expect(read.error.message).toContain('Try again');
    }

    const write = await client.post('/releases/1/distribute');
    expect('error' in write && write.error.code).toBe('TIMEOUT');
    if ('error' in write) {
      expect(write.error.message).toContain('25ms');
      expect(write.error.message).not.toContain('0 seconds');
      expect(write.error.message).not.toContain('Try again');
      expect(write.error.message).toContain('may already have completed');
    }
  });

  it('uses write-safe RESPONSE_TOO_LARGE wording on mutations and cancels the Content-Length body', async () => {
    let cancelled = false;
    const body = {
      cancel: async () => {
        cancelled = true;
      },
    };
    const res = {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': '10000001' }),
      body,
    } as unknown as Response;
    const fetchFn = vi.fn(async () => res);
    const r = await makeClient(fetchFn as unknown as typeof fetch).post('/releases/1/distribute');
    expect(cancelled).toBe(true);
    expect('error' in r && r.error.code).toBe('RESPONSE_TOO_LARGE');
    if ('error' in r) {
      expect(r.error.message).toContain('may already have completed');
      expect(r.error.message).toContain('status 200');
    }
  });

  it('getRaw sends redirect: manual and refuses 3xx redirects as DOWNLOAD_FAILED without leaking Location', async () => {
    let cancelled = false;
    const res = {
      ok: false,
      status: 302,
      type: 'default',
      headers: new Headers({ Location: 'https://login.example.test/signin?secret=abc' }),
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
    } as unknown as Response;
    const fetchFn = vi.fn(async () => res);
    const r = await makeClient(fetchFn as unknown as typeof fetch).getRaw(
      '/statements/INV-1/invoice',
    );
    expect(lastInit(fetchFn).redirect).toBe('manual');
    expect(cancelled).toBe(true);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('DOWNLOAD_FAILED');
      expect(r.error.status).toBe(302);
      expect(r.error.message).not.toContain('signin');
      expect(r.error.message).not.toContain('secret=abc');
    }
  });

  it('withSignal propagates caller abort to get, post, getRaw, and raw', async () => {
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const base = new LabelGridClient({
      baseUrl: BASE,
      token: 'tok',
      fetchFn: hangingFetch,
      version: VERSION,
      timeoutMs: 30_000,
      rawTimeoutMs: 30_000,
    });

    const c1 = new AbortController();
    const getPromise = base.withSignal(c1.signal).get('/me');
    c1.abort(new DOMException('cancelled', 'AbortError'));
    const getResult = await getPromise;
    expect('error' in getResult && getResult.error.code).toBe('CANCELLED');

    const c2 = new AbortController();
    const postPromise = base.withSignal(c2.signal).post('/releases/1/distribute');
    c2.abort(new DOMException('cancelled', 'AbortError'));
    const postResult = await postPromise;
    expect('error' in postResult && postResult.error.code).toBe('CANCELLED');
    if ('error' in postResult) {
      expect(postResult.error.message).toContain('may already have completed');
    }

    const c3 = new AbortController();
    const rawGetPromise = base.withSignal(c3.signal).getRaw('/statements/1/invoice');
    c3.abort(new DOMException('cancelled', 'AbortError'));
    const rawGetResult = await rawGetPromise;
    expect(rawGetResult.ok).toBe(false);
    if (!rawGetResult.ok) expect(rawGetResult.error.code).toBe('CANCELLED');

    const c4 = new AbortController();
    const rawPromise = base
      .withSignal(c4.signal)
      .raw('https://storage.example.test/put', { method: 'PUT', body: 'x' });
    c4.abort(new DOMException('cancelled', 'AbortError'));
    await expect(rawPromise).rejects.toBeDefined();
  });

  it.skipIf(process.platform === 'win32')(
    'postMultipart refuses /dev/null even when maxBytes and expectIdentity are omitted',
    async () => {
      const fetchFn = vi.fn(async () => jsonResponse(201, { ok: true }));
      const r = await makeClient(fetchFn as unknown as typeof fetch).postMultipart(
        '/x',
        '/dev/null',
        'file',
      );
      expect('error' in r && r.error.code).toBe('FILE_NOT_FOUND');
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it('composes caller cancellation and timeout even when AbortSignal.any is unavailable (Node 20.0-20.2)', async () => {
    const originalAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const hangingFetch = ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as unknown as typeof fetch;

      const c1 = new AbortController();
      const base = new LabelGridClient({
        baseUrl: BASE,
        token: 'tok',
        fetchFn: hangingFetch,
        version: VERSION,
        timeoutMs: 30_000,
      });
      const cancelPromise = base.withSignal(c1.signal).get('/me');
      c1.abort(new DOMException('cancelled', 'AbortError'));
      const cancelResult = await cancelPromise;
      expect('error' in cancelResult && cancelResult.error.code).toBe('CANCELLED');

      const c2 = new AbortController();
      const fastTimeout = new LabelGridClient({
        baseUrl: BASE,
        token: 'tok',
        fetchFn: hangingFetch,
        version: VERSION,
        timeoutMs: 20,
      });
      const timeoutResult = await fastTimeout.withSignal(c2.signal).get('/me');
      expect('error' in timeoutResult && timeoutResult.error.code).toBe('TIMEOUT');
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }
  });

  it('detaches fallback abort listeners after completed scopes that never cancel (Node 20.0-20.2)', async () => {
    const originalAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, 'any', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const defaultController = new AbortController();
      const defaultAdd = vi.spyOn(defaultController.signal, 'addEventListener');
      const defaultRemove = vi.spyOn(defaultController.signal, 'removeEventListener');

      const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
      const client = new LabelGridClient({
        baseUrl: BASE,
        token: 'tok',
        fetchFn: fetchFn as unknown as typeof fetch,
        version: VERSION,
        timeoutMs: 30_000,
        signal: defaultController.signal,
      });

      // Creating scoped views without sending requests attaches no listeners.
      const unusedScope = new AbortController();
      const unusedAdd = vi.spyOn(unusedScope.signal, 'addEventListener');
      client.withSignal(unusedScope.signal);
      expect(defaultAdd).not.toHaveBeenCalled();
      expect(unusedAdd).not.toHaveBeenCalled();

      // Repeated completed scopes that never abort remove every listener on completion.
      for (let i = 0; i < 3; i += 1) {
        const scopeController = new AbortController();
        const scopeAdd = vi.spyOn(scopeController.signal, 'addEventListener');
        const scopeRemove = vi.spyOn(scopeController.signal, 'removeEventListener');
        const result = await client.withSignal(scopeController.signal).get('/me');
        expect(isOk(result)).toBe(true);
        expect(scopeAdd).toHaveBeenCalledTimes(1);
        expect(scopeRemove).toHaveBeenCalledTimes(1);
      }

      expect(defaultAdd).toHaveBeenCalledTimes(3);
      expect(defaultRemove).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }
  });
});
