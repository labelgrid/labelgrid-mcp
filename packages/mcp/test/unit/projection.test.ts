import { describe, expect, it } from 'vitest';
import {
  CONCISE_ALLOWLISTS,
  RELEASE_REVIEW_FIELDS,
  applyCatalogProjection,
  applyProjection,
  projectConcise,
} from '../../src/projection.js';

describe('projectConcise', () => {
  it('keeps allowlisted keys and drops everything else', () => {
    const out = projectConcise({ title: 'Night Drive', bio_full: 'long text', foo: 1 }, [
      'title',
    ]) as Record<string, unknown>;
    expect(out.title).toBe('Night Drive');
    expect(out).not.toHaveProperty('bio_full');
    expect(out).not.toHaveProperty('foo');
  });

  it('ALWAYS keeps id and any key ending _id, even when not allowlisted', () => {
    const out = projectConcise({ id: 7, label_id: 3, primary_genre_id: 12, discarded: 'x' }, [
      'title',
    ]) as Record<string, unknown>;
    expect(out.id).toBe(7);
    expect(out.label_id).toBe(3);
    expect(out.primary_genre_id).toBe(12);
    expect(out).not.toHaveProperty('discarded');
  });

  it('appends the _projection marker at the top level only', () => {
    const out = projectConcise(
      { id: 1, nested: { id: 2, junk: true }, items: [{ id: 3 }] },
      [],
    ) as Record<string, unknown>;
    expect(out._projection).toBe('concise');
    expect((out.nested as Record<string, unknown>)._projection).toBeUndefined();
    expect((out.items as Record<string, unknown>[])[0]._projection).toBeUndefined();
  });

  it('preserves meta/links pagination envelopes verbatim while filtering data rows', () => {
    const out = projectConcise(
      {
        data: [
          { id: 1, title: 'A', internal_note: 'drop me' },
          { id: 2, title: 'B', internal_note: 'drop me too' },
        ],
        links: { next: 'https://api.test/next', prev: 'https://api.test/prev' },
        meta: { current_page: 1, total: 50, per_page: 25 },
      },
      ['title'],
    ) as Record<string, unknown>;
    // Data rows are still filtered to the allowlist (+ ids).
    expect(out.data).toEqual([
      { id: 1, title: 'A' },
      { id: 2, title: 'B' },
    ]);
    // meta and links keep EVERY field verbatim — no allowlist filtering.
    expect(out.links).toEqual({ next: 'https://api.test/next', prev: 'https://api.test/prev' });
    expect(out.meta).toEqual({ current_page: 1, total: 50, per_page: 25 });
  });

  it('preserves a nested meta/links subtree verbatim at any depth', () => {
    const out = projectConcise(
      { result: { data: [{ id: 1, junk: 'x' }], meta: { total: 3, per_page: 1 } } },
      [],
    ) as Record<string, unknown>;
    const result = out.result as Record<string, unknown>;
    expect(result.data).toEqual([{ id: 1 }]);
    expect(result.meta).toEqual({ total: 3, per_page: 1 });
  });

  it('preserves top-level primitive cursor keys (next_cursor/prev_cursor/cursor)', () => {
    const out = projectConcise(
      {
        data: [{ id: 1, title: 'A', junk: 'x' }],
        next_cursor: 'abc',
        prev_cursor: 'zyx',
        cursor: 'here',
      },
      ['title'],
    ) as Record<string, unknown>;
    expect(out.next_cursor).toBe('abc');
    expect(out.prev_cursor).toBe('zyx');
    expect(out.cursor).toBe('here');
    expect(out.data).toEqual([{ id: 1, title: 'A' }]);
  });

  it('projects a top-level array element-wise without a marker', () => {
    const out = projectConcise([{ id: 1, junk: 'x' }], []) as unknown[];
    expect(Array.isArray(out)).toBe(true);
    expect(out).toEqual([{ id: 1 }]);
  });

  it('passes primitives and null through untouched', () => {
    expect(projectConcise(null, ['title'])).toBeNull();
    expect(projectConcise('plain', ['title'])).toBe('plain');
    expect(projectConcise(42, ['title'])).toBe(42);
  });

  it('keeps the account credit and every payout fee field on a statements payload', () => {
    const out = projectConcise(
      {
        data: [
          {
            id: 7,
            invoice_number: 'INV202601',
            gross_usd: 120,
            credit_amount: 12.34,
            labelgrid_fee: 18,
            labelgrid_rate: 0.1,
            labelgrid_ugc_rate: 0.3,
            platform_fee_usd: 12,
            ugc_fee_usd: 6,
            memo_blob: 'drop me',
          },
        ],
      },
      CONCISE_ALLOWLISTS.query_financials,
    ) as Record<string, unknown>;
    expect(out.data).toEqual([
      {
        id: 7,
        invoice_number: 'INV202601',
        gross_usd: 120,
        credit_amount: 12.34,
        labelgrid_fee: 18,
        labelgrid_rate: 0.1,
        labelgrid_ugc_rate: 0.3,
        platform_fee_usd: 12,
        ugc_fee_usd: 6,
      },
    ]);
  });

  it('keeps the fee-breakdown nulls on a statement that predates the breakdown', () => {
    const out = projectConcise(
      {
        data: [
          {
            id: 8,
            invoice_number: 'INV202412',
            gross_usd: 80,
            credit_amount: 0,
            labelgrid_fee: 8,
            labelgrid_rate: 0.1,
            labelgrid_ugc_rate: null,
            platform_fee_usd: null,
            ugc_fee_usd: null,
            memo_blob: 'drop me',
          },
        ],
      },
      CONCISE_ALLOWLISTS.query_financials,
    ) as Record<string, unknown>;
    // The three breakdown fields survive as explicit nulls — the total stays authoritative.
    expect(out.data).toEqual([
      {
        id: 8,
        invoice_number: 'INV202412',
        gross_usd: 80,
        credit_amount: 0,
        labelgrid_fee: 8,
        labelgrid_rate: 0.1,
        labelgrid_ugc_rate: null,
        platform_fee_usd: null,
        ugc_fee_usd: null,
      },
    ]);
  });

  it('keeps an explicit null account credit on a scoped financial row', () => {
    const out = projectConcise(
      {
        data: [
          {
            scope: 'label',
            period: '2026-01',
            credit_amount: null,
            memo_blob: 'drop me',
          },
        ],
      },
      CONCISE_ALLOWLISTS.query_financials,
    ) as Record<string, unknown>;

    expect(out.data).toEqual([
      {
        scope: 'label',
        period: '2026-01',
        credit_amount: null,
      },
    ]);
  });

  it('never transforms values — kept values are verbatim', () => {
    const out = projectConcise({ title: '  spaced  ', status: 0, isrc: 'US1234500001', id: 9 }, [
      'title',
      'status',
      'isrc',
    ]) as Record<string, unknown>;
    expect(out.title).toBe('  spaced  ');
    expect(out.status).toBe(0);
    expect(out.isrc).toBe('US1234500001');
  });
});

describe('per-tool allowlists', () => {
  it('declares the catalog allowlist for search_catalog and get_catalog_item', () => {
    const expected = [
      'title',
      'name',
      'artist_name',
      'full_name',
      'first_name',
      'last_name',
      'display_credits',
      'status',
      'review_status',
      'preflight_hold',
      'locked',
      'locked_reason',
      'is_live',
      'barcode_number',
      'cat',
      'isrc',
      'release_date',
      'created_at',
      'updated_at',
      'email',
      'ipi',
      'pro',
    ];
    expect([...CONCISE_ALLOWLISTS.search_catalog]).toEqual(expected);
    expect([...CONCISE_ALLOWLISTS.get_catalog_item]).toEqual(expected);
  });

  it('declares the release review fields', () => {
    expect(RELEASE_REVIEW_FIELDS).toEqual({
      customer_review: ['state', 'attention_owner', 'post_approval_ask'],
      post_approval_ask: ['issue_id', 'due_at', 'answered', 'message', 'revision', 'opened_at'],
    });
  });

  it('declares the other [proj] tool allowlists from the build contract', () => {
    expect([...CONCISE_ALLOWLISTS.get_release_review]).toEqual([
      'code',
      'title',
      'severity',
      'status',
      'requires_feedback',
      'message',
      'created_at',
      'level',
      'custom_description',
      'verdict',
      'awaiting_explanation',
      'customer_reason',
      'allow_user_note',
      'is_blocking',
      'accepts_document',
      'accepted_document_types',
      'answer_only',
      'fix_submitted_awaiting_reverify',
      'author_role',
      'text',
      'submitted_at',
      'generated_at',
      'checks_in_progress',
      'stale',
      'hold',
      'review_status',
      'release_status',
      'name',
      'version',
    ]);
    expect([...CONCISE_ALLOWLISTS.get_delivery_queue]).toEqual([
      'state',
      'currently_live',
      'ever_submitted',
      'ever_delivered',
      'outlet',
      'operation',
      'queue_id',
      'updated_at',
      'error_code',
      'latest_success',
      'completed_at',
    ]);
    expect([...CONCISE_ALLOWLISTS.query_artificial_streaming]).toEqual([
      'dsp',
      'country',
      'quantity',
      'period',
      'date',
      'date_reported',
      'activity_date',
      'status',
      'severity',
      'isrc',
      'upc',
      'total_amount',
      'amount',
      'currency',
      'track_name',
      'artist_name',
      'album_name',
      'penalty_fee_suspended',
    ]);
    expect([...CONCISE_ALLOWLISTS.query_financials]).toEqual([
      'period',
      'status',
      'currency',
      'gross_usd',
      'credit_amount',
      'labelgrid_fee',
      'platform_fee_usd',
      'ugc_fee_usd',
      'labelgrid_rate',
      'labelgrid_ugc_rate',
      'net_usd',
      'amount',
      'total_due_usd',
      'invoice_number',
      'transaction_type',
      'scope',
      'date_paid',
      'created_at',
      'dsp',
      'dsp_name',
      'territory',
      'isrc',
      'report_type',
      'adjustment',
    ]);
  });
});

describe('applyProjection', () => {
  const data = { id: 1, title: 'A', internal_note: 'drop' };

  it('projects when response_format is absent (concise is the default)', () => {
    const r = applyProjection({ data }, 'search_catalog', undefined);
    expect('data' in r && r.data).toEqual({ id: 1, title: 'A', _projection: 'concise' });
  });

  it("projects when response_format is 'concise'", () => {
    const r = applyProjection({ data }, 'search_catalog', 'concise');
    expect('data' in r && r.data).toEqual({ id: 1, title: 'A', _projection: 'concise' });
  });

  it("'detailed' bypasses projection and returns the verbatim response", () => {
    const r = applyProjection({ data }, 'search_catalog', 'detailed');
    expect('data' in r && r.data).toBe(data);
  });

  it.each([true, false])(
    'keeps preflight_hold=%s on a concise get_catalog_item release',
    (hold) => {
      const release = {
        id: 7,
        title: 'R',
        review_status: 'to_review',
        preflight_hold: hold,
        internal_note: 'drop',
      };
      const r = applyProjection({ data: release }, 'get_catalog_item', undefined);
      expect('data' in r && r.data).toEqual({
        id: 7,
        title: 'R',
        review_status: 'to_review',
        preflight_hold: hold,
        _projection: 'concise',
      });
    },
  );

  it('keeps preflight_hold on every concise search_catalog row', () => {
    const r = applyProjection(
      {
        data: {
          data: [
            { id: 1, review_status: 'to_review', preflight_hold: true, internal_note: 'drop' },
            { id: 2, review_status: 'to_review', preflight_hold: false, internal_note: 'drop' },
          ],
          meta: { current_page: 1, total: 2, per_page: 25 },
        },
      },
      'search_catalog',
      undefined,
    );
    const rows = ('data' in r && (r.data as { data: unknown[] }).data) || [];
    expect(rows).toEqual([
      { id: 1, review_status: 'to_review', preflight_hold: true },
      { id: 2, review_status: 'to_review', preflight_hold: false },
    ]);
  });

  it('passes error results through untouched', () => {
    const error = { code: 'NOT_FOUND', message: 'nope', status: 404 };
    const r = applyProjection({ error }, 'search_catalog', undefined);
    expect('error' in r && r.error).toBe(error);
  });
});

describe('applyCatalogProjection', () => {
  const unanswered = () => ({
    id: 7,
    title: 'R',
    review_status: 'approved',
    customer_review: {
      state: 'approved',
      attention_owner: 'none',
      internal_flag: true,
      post_approval_ask: {
        issue_id: '9012',
        due_at: '2026-12-28T00:00:00+00:00',
        answered: false,
        message: null,
        revision: 1,
        opened_at: '2026-12-21T00:00:00+00:00',
        internal_ref: 'x',
      },
    },
    internal_note: 'drop',
  });
  const unansweredProjected = {
    id: 7,
    title: 'R',
    review_status: 'approved',
    customer_review: {
      state: 'approved',
      attention_owner: 'none',
      post_approval_ask: {
        issue_id: '9012',
        due_at: '2026-12-28T00:00:00+00:00',
        answered: false,
        message: null,
        revision: 1,
        opened_at: '2026-12-21T00:00:00+00:00',
      },
    },
  };

  it("keeps the documented fields of a release's customer_review on a concise get_catalog_item", () => {
    const r = applyCatalogProjection(
      { data: unanswered() },
      'get_catalog_item',
      'release',
      undefined,
    );
    expect('data' in r && r.data).toEqual({ ...unansweredProjected, _projection: 'concise' });
  });

  it('adds no keys to a request the API sends without revision and opened_at', () => {
    const row = {
      id: 7,
      customer_review: {
        state: 'approved',
        attention_owner: 'none',
        post_approval_ask: {
          issue_id: '9012',
          due_at: '2026-12-28T00:00:00+00:00',
          answered: false,
          message: null,
          internal_ref: 'x',
        },
      },
    };
    const r = applyCatalogProjection({ data: row }, 'get_catalog_item', 'release', undefined);
    const data = ('data' in r ? r.data : null) as typeof row;
    expect(Object.keys(data.customer_review.post_approval_ask)).toEqual([
      'issue_id',
      'due_at',
      'answered',
      'message',
    ]);
  });

  it('keeps an explicit null post_approval_ask', () => {
    const review = { state: 'in_review', attention_owner: 'labelgrid', post_approval_ask: null };
    const r = applyCatalogProjection(
      { data: { id: 8, customer_review: review } },
      'get_catalog_item',
      'release',
      'concise',
    );
    expect('data' in r && r.data).toEqual({
      id: 8,
      customer_review: review,
      _projection: 'concise',
    });
  });

  it('keeps customer_review on every concise search_catalog release row', () => {
    const answered = {
      id: 9,
      customer_review: {
        state: 'approved',
        attention_owner: 'none',
        post_approval_ask: {
          issue_id: '9013',
          due_at: '2026-12-28T00:00:00+00:00',
          answered: true,
          message: 'Thank you. We are reviewing your answer.',
        },
      },
    };
    const answeredAtOpen = {
      id: 11,
      customer_review: {
        state: 'approved',
        attention_owner: 'none',
        post_approval_ask: {
          issue_id: '9014',
          due_at: '2026-12-28T00:00:00+00:00',
          answered: true,
          message: 'Thank you. We are reviewing your answer.',
          revision: 0,
          opened_at: '2026-12-21T00:00:00+00:00',
        },
      },
    };
    const none = {
      id: 10,
      customer_review: { state: 'approved', attention_owner: 'none', post_approval_ask: null },
    };
    const meta = { current_page: 1, total: 4, per_page: 25 };
    const r = applyCatalogProjection(
      { data: { data: [unanswered(), answered, answeredAtOpen, none], meta } },
      'search_catalog',
      'release',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      data: [unansweredProjected, answered, answeredAtOpen, none],
      meta,
      _projection: 'concise',
    });
  });

  it("does not print a writer's address state in the concise view", () => {
    const r = applyCatalogProjection(
      { data: { id: 3, ipi: '00000000000', pro: 'ASCAP', state: 'CA', city: 'Los Angeles' } },
      'get_catalog_item',
      'writer',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      id: 3,
      ipi: '00000000000',
      pro: 'ASCAP',
      _projection: 'concise',
    });
  });

  it('does not treat a same-named object outside a release row as review status', () => {
    const r = applyCatalogProjection(
      {
        data: {
          id: 5,
          title: 'T',
          customer_review: { state: 'x' },
          release: {
            id: 7,
            title: 'R',
            customer_review: {
              state: 'approved',
              attention_owner: 'none',
              post_approval_ask: null,
            },
          },
        },
      },
      'get_catalog_item',
      'track',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      id: 5,
      title: 'T',
      customer_review: {},
      release: { id: 7, title: 'R', customer_review: {} },
      _projection: 'concise',
    });
  });

  it('does not pick a customer_review nested below a release row', () => {
    const r = applyCatalogProjection(
      { data: { id: 7, tracks: [{ id: 5, customer_review: { state: 'x' } }] } },
      'get_catalog_item',
      'release',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      id: 7,
      tracks: [{ id: 5, customer_review: {} }],
      _projection: 'concise',
    });
  });

  it('leaves a non-object customer_review to the generic walk', () => {
    const r = applyCatalogProjection(
      { data: { id: 7, title: 'R', customer_review: 'approved' } },
      'get_catalog_item',
      'release',
      undefined,
    );
    expect('data' in r && r.data).toEqual({ id: 7, title: 'R', _projection: 'concise' });
  });

  it('returns the verbatim response in detailed mode', () => {
    const data = unanswered();
    const r = applyCatalogProjection({ data }, 'get_catalog_item', 'release', 'detailed');
    expect('data' in r && r.data).toBe(data);
  });

  it('passes errors through', () => {
    const error = { code: 'NOT_FOUND', message: 'nope', status: 404 };
    const r = applyCatalogProjection({ error }, 'get_catalog_item', 'release', undefined);
    expect('error' in r && r.error).toBe(error);
  });

  describe('store rows in a concise release read', () => {
    const meta = { current_page: 1, per_page: 2, total: 2 };
    const offByGenre = () => ({
      distro_outlet_id: 'store-a',
      enabled: false,
      rights_claim_behavior: 0,
      exclusive_period: null,
      last_ineligibility_reason_code: 'genre_not_allowed',
      ineligibility_detail: {
        genre_id: 12,
        genre_name: 'Comedy',
        suggested_genres: [
          { id: 3, name: 'Pop', parent: 'x' },
          { id: 4, name: 'Dance' },
        ],
        internal_ref: 'drop',
      },
    });
    const on = () => ({
      distro_outlet_id: 'store-b',
      enabled: true,
      exclusive_period: '4',
      last_ineligibility_reason_code: null,
      ineligibility_detail: null,
    });
    const onWithReason = () => ({
      distro_outlet_id: 'store-c',
      enabled: true,
      last_ineligibility_reason_code: 'spoken_word_duration_unavailable',
      ineligibility_detail: null,
    });
    const offNoReason = () => ({
      distro_outlet_id: 'store-d',
      enabled: false,
      last_ineligibility_reason_code: null,
      ineligibility_detail: null,
    });
    const notMapped = () => ({
      distro_outlet_id: 'store-e',
      enabled: false,
      last_ineligibility_reason_code: 'genre_not_mapped',
      ineligibility_detail: {
        genre_id: 31,
        genre_name: 'Audiobook',
        suggested_genres: [{ id: 5, name: 'Spoken' }],
      },
    });
    const nullGenre = () => ({
      distro_outlet_id: 'store-f',
      enabled: false,
      last_ineligibility_reason_code: 'genre_not_allowed',
      ineligibility_detail: { genre_id: null, genre_name: null, suggested_genres: [] },
    });

    const offProjected = {
      distro_outlet_id: 'store-a',
      enabled: false,
      last_ineligibility_reason_code: 'genre_not_allowed',
      ineligibility_detail: {
        genre_id: 12,
        genre_name: 'Comedy',
        suggested_genres: [
          { id: 3, name: 'Pop' },
          { id: 4, name: 'Dance' },
        ],
      },
    };
    const onProjected = {
      distro_outlet_id: 'store-b',
      enabled: true,
      last_ineligibility_reason_code: null,
      ineligibility_detail: null,
    };
    const onWithReasonProjected = {
      distro_outlet_id: 'store-c',
      enabled: true,
      last_ineligibility_reason_code: 'spoken_word_duration_unavailable',
      ineligibility_detail: null,
    };
    const offNoReasonProjected = {
      distro_outlet_id: 'store-d',
      enabled: false,
      last_ineligibility_reason_code: null,
      ineligibility_detail: null,
    };
    const notMappedProjected = {
      distro_outlet_id: 'store-e',
      enabled: false,
      last_ineligibility_reason_code: 'genre_not_mapped',
      ineligibility_detail: {
        genre_id: 31,
        genre_name: 'Audiobook',
        suggested_genres: [{ id: 5, name: 'Spoken' }],
      },
    };
    const nullGenreProjected = {
      distro_outlet_id: 'store-f',
      enabled: false,
      last_ineligibility_reason_code: 'genre_not_allowed',
      ineligibility_detail: { genre_id: null, genre_name: null, suggested_genres: [] },
    };

    /** What the generic walk alone leaves of the first two store rows. */
    const offWalked = {
      distro_outlet_id: 'store-a',
      ineligibility_detail: {
        genre_id: 12,
        suggested_genres: [
          { id: 3, name: 'Pop' },
          { id: 4, name: 'Dance' },
        ],
      },
    };
    const onWalked = { distro_outlet_id: 'store-b' };

    it("keeps each store row's switch, reason and genre detail on a concise get_catalog_item", () => {
      const r = applyCatalogProjection(
        {
          data: {
            id: 7,
            title: 'R',
            dsp_configs: [
              offByGenre(),
              on(),
              onWithReason(),
              offNoReason(),
              notMapped(),
              nullGenre(),
            ],
          },
        },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in r && r.data).toEqual({
        id: 7,
        title: 'R',
        dsp_configs: [
          offProjected,
          onProjected,
          onWithReasonProjected,
          offNoReasonProjected,
          notMappedProjected,
          nullGenreProjected,
        ],
        _projection: 'concise',
      });
    });

    it("leaves each concise search_catalog release row's store rows as the generic walk leaves them", () => {
      const r = applyCatalogProjection(
        {
          data: {
            data: [
              { id: 7, dsp_configs: [offByGenre()] },
              { id: 8, dsp_configs: [on()] },
            ],
            meta,
          },
        },
        'search_catalog',
        'release',
        undefined,
      );
      expect('data' in r && r.data).toEqual({
        data: [
          { id: 7, dsp_configs: [offWalked] },
          { id: 8, dsp_configs: [onWalked] },
        ],
        meta,
        _projection: 'concise',
      });
    });

    it('keeps the store rows and the review status of one release row together', () => {
      const r = applyCatalogProjection(
        { data: { ...unanswered(), dsp_configs: [offByGenre()] } },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in r && r.data).toEqual({
        ...unansweredProjected,
        dsp_configs: [offProjected],
        _projection: 'concise',
      });
    });

    it('does not pick dsp_configs nested under another row', () => {
      const onTrack = applyCatalogProjection(
        { data: { id: 5, title: 'T', release: { id: 7, dsp_configs: [offByGenre()] } } },
        'get_catalog_item',
        'track',
        undefined,
      );
      expect('data' in onTrack && onTrack.data).toEqual({
        id: 5,
        title: 'T',
        release: { id: 7, dsp_configs: [offWalked] },
        _projection: 'concise',
      });
      const underTracks = applyCatalogProjection(
        { data: { id: 7, tracks: [{ id: 5, dsp_configs: [offByGenre()] }] } },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in underTracks && underTracks.data).toEqual({
        id: 7,
        tracks: [{ id: 5, dsp_configs: [offWalked] }],
        _projection: 'concise',
      });
    });

    it("a non-release entity's own top-level dsp_configs keeps the generic projection", () => {
      for (const entity of ['track', 'label']) {
        const r = applyCatalogProjection(
          { data: { id: 5, title: 'T', dsp_configs: [offByGenre(), on()] } },
          'get_catalog_item',
          entity,
          undefined,
        );
        expect('data' in r && r.data).toEqual({
          id: 5,
          title: 'T',
          dsp_configs: [offWalked, onWalked],
          _projection: 'concise',
        });
      }
    });

    it('a non-object store row stays as it is and a non-object detail is dropped', () => {
      const r = applyCatalogProjection(
        {
          data: {
            id: 7,
            dsp_configs: [
              'store-x',
              { distro_outlet_id: 'store-y', enabled: false, ineligibility_detail: 'x' },
            ],
          },
        },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in r && r.data).toEqual({
        id: 7,
        dsp_configs: ['store-x', { distro_outlet_id: 'store-y', enabled: false }],
        _projection: 'concise',
      });
    });

    it('keeps only the object items of suggested_genres and drops a suggested_genres that is not a list', () => {
      const row = (id: string, suggested: unknown) => ({
        distro_outlet_id: id,
        enabled: false,
        last_ineligibility_reason_code: 'genre_not_allowed',
        ineligibility_detail: { genre_id: 1, genre_name: 'Comedy', suggested_genres: suggested },
      });
      const r = applyCatalogProjection(
        {
          data: {
            id: 7,
            dsp_configs: [
              row('store-a', [null, 'x', 7, { id: 2, name: 'Pop', extra: 1 }]),
              row('store-b', 'x'),
            ],
          },
        },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in r && r.data).toEqual({
        id: 7,
        dsp_configs: [
          {
            distro_outlet_id: 'store-a',
            enabled: false,
            last_ineligibility_reason_code: 'genre_not_allowed',
            ineligibility_detail: {
              genre_id: 1,
              genre_name: 'Comedy',
              suggested_genres: [{ id: 2, name: 'Pop' }],
            },
          },
          {
            distro_outlet_id: 'store-b',
            enabled: false,
            last_ineligibility_reason_code: 'genre_not_allowed',
            ineligibility_detail: { genre_id: 1, genre_name: 'Comedy' },
          },
        ],
        _projection: 'concise',
      });
    });

    it('detailed mode returns the store rows verbatim', () => {
      const data = { id: 7, title: 'R', dsp_configs: [offByGenre(), on()] };
      const r = applyCatalogProjection({ data }, 'get_catalog_item', 'release', 'detailed');
      expect('data' in r && r.data).toBe(data);
    });

    it('an empty or absent dsp_configs stays as it is', () => {
      const empty = applyCatalogProjection(
        { data: { id: 7, dsp_configs: [] } },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in empty && empty.data).toEqual({
        id: 7,
        dsp_configs: [],
        _projection: 'concise',
      });
      const absent = applyCatalogProjection(
        { data: { id: 7, title: 'R' } },
        'get_catalog_item',
        'release',
        undefined,
      );
      expect('data' in absent && absent.data).toEqual({
        id: 7,
        title: 'R',
        _projection: 'concise',
      });
      expect('data' in absent && absent.data).not.toHaveProperty('dsp_configs');
    });
  });
});

describe('concise projection OpenAPI-shaped views', () => {
  it('keeps writer identity and release lock fields in concise catalog reads', () => {
    const writer = applyCatalogProjection(
      {
        data: {
          id: 3,
          first_name: 'Ada',
          last_name: 'Lovelace',
          display_credits: 'A. Lovelace',
          email: 'ada@example.test',
          ipi: '00000000000',
          pro: 'ASCAP',
          state: 'CA',
          city: 'Los Angeles',
        },
      },
      'get_catalog_item',
      'writer',
      undefined,
    );
    expect('data' in writer && writer.data).toEqual({
      id: 3,
      first_name: 'Ada',
      last_name: 'Lovelace',
      display_credits: 'A. Lovelace',
      email: 'ada@example.test',
      ipi: '00000000000',
      pro: 'ASCAP',
      _projection: 'concise',
    });

    const release = applyCatalogProjection(
      {
        data: {
          id: 7,
          title: 'Night Drive',
          locked: true,
          locked_reason: 'in_review',
          internal_notes: 'drop',
        },
      },
      'get_catalog_item',
      'release',
      undefined,
    );
    expect('data' in release && release.data).toEqual({
      id: 7,
      title: 'Night Drive',
      locked: true,
      locked_reason: 'in_review',
      _projection: 'concise',
    });
  });

  it('keeps quality_report status, hold, and profile fields on get_release_review', () => {
    const r = applyProjection(
      {
        data: {
          data: {
            release_id: 42,
            report: {
              generated_at: '2026-12-29T00:00:00Z',
              checks_in_progress: false,
              stale: false,
              hold: true,
              review_status: 'to_review',
              release_status: 'submitted',
              profile: { name: 'default', version: '2026.1', internal_weight: 99 },
              raw_payload: 'drop',
            },
          },
        },
      },
      'get_release_review',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      data: {
        release_id: 42,
        report: {
          generated_at: '2026-12-29T00:00:00Z',
          checks_in_progress: false,
          stale: false,
          hold: true,
          review_status: 'to_review',
          release_status: 'submitted',
          profile: { name: 'default', version: '2026.1' },
        },
      },
      _projection: 'concise',
    });
  });

  it('keeps blocking flags, answer flags, and note fields on get_release_review issues', () => {
    const r = applyProjection(
      {
        data: {
          data: [
            {
              id: '9007199254740993',
              code: 'rights.proof-required',
              severity: 'error',
              level: 'blocking',
              is_blocking: true,
              allow_user_note: true,
              accepts_document: true,
              accepted_document_types: ['rights_proof', 'split_sheet'],
              answer_only: false,
              fix_submitted_awaiting_reverify: false,
              notes: [
                {
                  id: 11,
                  author_role: 'customer',
                  text: 'Uploaded license agreement',
                  verdict: 'pending',
                  submitted_at: '2026-12-29T01:00:00Z',
                  internal_audit_blob: 'drop',
                },
              ],
            },
            {
              id: '12',
              code: 'artwork.low-resolution',
              accepts_document: false,
              accepted_document_types: [],
            },
          ],
        },
      },
      'get_release_review',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      data: [
        {
          id: '9007199254740993',
          code: 'rights.proof-required',
          severity: 'error',
          level: 'blocking',
          is_blocking: true,
          allow_user_note: true,
          accepts_document: true,
          accepted_document_types: ['rights_proof', 'split_sheet'],
          answer_only: false,
          fix_submitted_awaiting_reverify: false,
          notes: [
            {
              id: 11,
              author_role: 'customer',
              text: 'Uploaded license agreement',
              verdict: 'pending',
              submitted_at: '2026-12-29T01:00:00Z',
            },
          ],
        },
        {
          id: '12',
          code: 'artwork.low-resolution',
          accepts_document: false,
          accepted_document_types: [],
        },
      ],
      _projection: 'concise',
    });
  });

  it('keeps grouping dimensions on query_financials royalty_breakdown', () => {
    const r = applyProjection(
      {
        data: {
          data: [
            {
              release_id: 42,
              period: '2026-11',
              currency: 'USD',
              gross_usd: 150.25,
              dsp: 'spotify',
              dsp_name: 'Spotify',
              territory: 'US',
              isrc: 'USRC17607839',
              report_type: 'streaming',
              adjustment: false,
              internal_batch_hash: 'drop',
            },
          ],
        },
      },
      'query_financials',
      undefined,
    );
    expect('data' in r && r.data).toEqual({
      data: [
        {
          release_id: 42,
          period: '2026-11',
          currency: 'USD',
          gross_usd: 150.25,
          dsp: 'spotify',
          dsp_name: 'Spotify',
          territory: 'US',
          isrc: 'USRC17607839',
          report_type: 'streaming',
          adjustment: false,
        },
      ],
      _projection: 'concise',
    });
  });

  it('keeps amounts, names, and dates on query_artificial_streaming fee_breakdown and records', () => {
    const breakdown = applyProjection(
      {
        data: {
          account_id: 9,
          period: '2026-11',
          total_amount: 45.0,
          currency: 'USD',
          penalty_fee_suspended: false,
          lines: [
            {
              release_id: 42,
              isrc: 'USRC17607839',
              upc: '012345678905',
              amount: 45.0,
              track_name: 'Midnight',
              artist_name: 'Nova',
              album_name: 'Night Drive',
              date_reported: '2026-12-01',
              activity_date: '2026-11-15',
              internal_trace: 'drop',
            },
          ],
        },
      },
      'query_artificial_streaming',
      undefined,
    );
    expect('data' in breakdown && breakdown.data).toEqual({
      account_id: 9,
      period: '2026-11',
      total_amount: 45.0,
      currency: 'USD',
      penalty_fee_suspended: false,
      lines: [
        {
          release_id: 42,
          isrc: 'USRC17607839',
          upc: '012345678905',
          amount: 45.0,
          track_name: 'Midnight',
          artist_name: 'Nova',
          album_name: 'Night Drive',
          date_reported: '2026-12-01',
          activity_date: '2026-11-15',
        },
      ],
      _projection: 'concise',
    });
  });
});
