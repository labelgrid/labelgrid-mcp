import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script without type declarations.
import * as drift from '../../../../scripts/lib/constraint-drift.mjs';
import * as coverage from '../../src/coverage.js';
import { CONSTRAINT_BINDINGS } from '../../src/coverage.js';

const { compareConstraints, constraintDigest, constraintsOf } = drift as {
  compareConstraints: (
    spec: unknown,
    tools: unknown,
    coverage: unknown,
    manifest: unknown,
  ) => {
    compared: number;
    exempted: number;
    declared: string[];
    unaccounted: Array<{ key: string; reviewed: string }>;
    failures: string[];
  };
  constraintDigest: (c: Record<string, unknown>) => string;
  constraintsOf: (
    root: unknown,
    node: unknown,
  ) => { constraints: Record<string, unknown>; problems: string[] };
};
const { operationInputs, toolShapeDigest, toolPropertiesDigest, unionShape } = drift as {
  operationInputs: (spec: unknown, found: unknown) => Map<string, unknown>;
  toolShapeDigest: (inputSchema: unknown, field: string) => string;
  toolPropertiesDigest: (inputSchema: unknown) => string;
  unionShape: (root: unknown, schema: unknown) => { digest: string } | undefined;
};

// ── fixtures shaped like the generated API document ─────────────────────────

const SECTIONS = ['streams', 'listeners', 'downloads'];
const PLATFORMS = ['SPOTIFY', 'ITUNES'];

function summaryOp(overrides: Record<string, unknown> = {}) {
  return {
    parameters: [
      {
        name: 'metrics[]',
        in: 'query',
        schema: { type: 'array', enum: SECTIONS, items: { type: 'string', enum: SECTIONS } },
      },
      { name: 'filter[platform]', in: 'query', schema: { type: 'string', enum: PLATFORMS } },
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } },
      ...((overrides.extraParams as unknown[]) ?? []),
    ],
  };
}

function spec(op: Record<string, unknown> = summaryOp()) {
  return { openapi: '3.1.0', paths: { '/analytics/summary': { get: op } } };
}

function tool(props: Record<string, unknown>) {
  return { name: 'get_analytics', inputSchema: { type: 'object', properties: props } };
}

const TOOL_PROPS = {
  metrics: {
    type: 'array',
    items: { type: 'string', enum: SECTIONS },
    minItems: 1,
    maxItems: SECTIONS.length,
  },
  platform: { type: 'string', enum: [...PLATFORMS, 'APPLE_MUSIC'] },
  limit: { type: 'integer', exclusiveMinimum: 0, maximum: 50 },
};

const COVERAGE = { COVERAGE: { 'GET /analytics/summary': 'get_analytics' }, PENDING_DOCS: {} };

const BINDINGS = [
  {
    op: 'GET /analytics/summary',
    input: 'query:metrics[]',
    tool: 'get_analytics',
    field: 'metrics',
    wire: 'metrics[]',
    expect: ['enum'],
    toolLimits: {
      minItems: { value: 1, reason: 'one or more' },
      maxItems: { value: SECTIONS.length, reason: 'every section' },
    },
  },
  {
    op: 'GET /analytics/summary',
    input: 'query:filter[platform]',
    tool: 'get_analytics',
    field: 'platform',
    wire: 'filter[platform]',
    expect: ['enum'],
    toolOnly: ['APPLE_MUSIC'],
  },
  {
    op: 'GET /analytics/summary',
    input: 'query:limit',
    tool: 'get_analytics',
    field: 'limit',
    wire: 'limit',
    expect: ['minimum', 'maximum'],
  },
];

function run(opts: {
  spec?: unknown;
  props?: Record<string, unknown>;
  bindings?: unknown[];
  unpinned?: Record<string, unknown>;
  toolLocal?: Record<string, unknown>;
  coverage?: unknown;
}) {
  return compareConstraints(
    opts.spec ?? spec(),
    [tool(opts.props ?? TOOL_PROPS)],
    opts.coverage ?? COVERAGE,
    {
      bindings: opts.bindings ?? BINDINGS,
      unpinned: opts.unpinned ?? {},
      toolLocal: opts.toolLocal ?? {},
    },
  );
}

const withSpecParam = (name: string, schema: unknown) =>
  spec({
    parameters: summaryOp().parameters.map((p) =>
      (p as { name: string }).name === name ? { ...(p as object), schema } : p,
    ),
  });

describe('constraint drift: baseline', () => {
  it('passes when the document and the tool agree, and lists the declared limits', () => {
    const r = run({});
    expect(r.failures).toEqual([]);
    expect(r.compared).toBe(3);
    expect(r.declared).toHaveLength(2);
  });

  it('normalises a tool .positive() integer (exclusiveMinimum 0) to minimum 1', () => {
    expect(constraintsOf({}, { type: 'integer', exclusiveMinimum: 0 }).constraints).toEqual({
      minimum: 1,
    });
    expect(run({}).failures).toEqual([]);
    // A document minimum of 2 no longer matches.
    const r = run({ spec: withSpecParam('limit', { type: 'integer', minimum: 2, maximum: 50 }) });
    expect(r.failures.join('\n')).toContain('minimum: API 2, tool 1');
  });
});

describe('constraint drift: enum changes', () => {
  it('fails, naming the value, when the API gains an enum value', () => {
    const more = [...SECTIONS, 'tiktok-engagement'];
    const r = run({
      spec: withSpecParam('metrics[]', {
        type: 'array',
        enum: more,
        items: { type: 'string', enum: more },
      }),
    });
    expect(r.failures.join('\n')).toContain(
      'the API accepts values the tool does not: tiktok-engagement',
    );
  });

  it('fails when the API loses an enum value the tool still offers', () => {
    const fewer = ['streams', 'listeners'];
    const r = run({
      spec: withSpecParam('metrics[]', { type: 'array', items: { type: 'string', enum: fewer } }),
    });
    expect(r.failures.join('\n')).toContain(
      'the tool offers values the API does not accept: downloads',
    );
  });

  it('fails when an expected enum disappears from the document', () => {
    const r = run({ spec: withSpecParam('filter[platform]', { type: 'string' }) });
    expect(r.failures.join('\n')).toContain('expected enum is missing from the API document');
  });

  it('fails when a toolOnly alias appears in the API enum', () => {
    const r = run({
      spec: withSpecParam('filter[platform]', {
        type: 'string',
        enum: [...PLATFORMS, 'APPLE_MUSIC'],
      }),
    });
    expect(r.failures.join('\n')).toContain('toolOnly value APPLE_MUSIC is now in the API enum');
  });

  it('fails when the tool drops a declared toolOnly alias', () => {
    const r = run({ props: { ...TOOL_PROPS, platform: { type: 'string', enum: PLATFORMS } } });
    expect(r.failures.join('\n')).toContain('toolOnly value APPLE_MUSIC is no longer offered');
  });

  it('fails when array-level and item-level enums disagree', () => {
    const r = run({
      spec: withSpecParam('metrics[]', {
        type: 'array',
        enum: ['streams'],
        items: { type: 'string', enum: SECTIONS },
      }),
    });
    expect(r.failures.join('\n')).toContain('different enums');
  });
});

describe('constraint drift: bounds', () => {
  it('fails on a changed maximum alone (tool 49, API 50)', () => {
    const r = run({
      props: { ...TOOL_PROPS, limit: { type: 'integer', exclusiveMinimum: 0, maximum: 49 } },
    });
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toContain('maximum: API 50, tool 49');
  });

  it('fails when an expected maximum disappears from the document', () => {
    const r = run({ spec: withSpecParam('limit', { type: 'integer', minimum: 1 }) });
    expect(r.failures.join('\n')).toContain('expected maximum is missing from the API document');
  });

  it('fails when a bound input gains a keyword outside expect (the cap appears)', () => {
    const r = run({
      spec: withSpecParam('metrics[]', {
        type: 'array',
        maxItems: 20,
        items: { type: 'string', enum: SECTIONS },
      }),
    });
    expect(r.failures.join('\n')).toContain('the API document now carries maxItems');
  });

  it('fails when the tool sets a bound with no API counterpart and no declaration', () => {
    const r = run({
      bindings: [
        { ...BINDINGS[0], toolLimits: { minItems: { value: 1, reason: 'one or more' } } },
        ...BINDINGS.slice(1),
      ],
    });
    expect(r.failures.join('\n')).toContain('the tool sets maxItems with no API counterpart');
  });

  it('takes the tightest allOf bound regardless of branch order', () => {
    for (const allOf of [
      [{ maximum: 20 }, { maximum: 50 }],
      [{ maximum: 50 }, { maximum: 20 }],
    ]) {
      expect(constraintsOf({}, { type: 'integer', allOf }).constraints.maximum).toBe(20);
    }
    const empty = constraintsOf({}, { allOf: [{ enum: ['a'] }, { enum: ['b'] }] });
    expect(empty.problems.join('\n')).toContain('the enum is empty');
  });
});

describe('constraint drift: identity and discovery', () => {
  it('fails a binding that names another tool than the operation is covered by', () => {
    const r = run({
      bindings: [{ ...BINDINGS[2], tool: 'get_analytics_rankings' }, ...BINDINGS.slice(0, 2)],
    });
    expect(r.failures.join('\n')).toContain('is covered by get_analytics');
  });

  it('fails a binding whose wire key differs from the API input', () => {
    const r = run({
      bindings: [{ ...BINDINGS[2], wire: 'filter[limit]' }, ...BINDINGS.slice(0, 2)],
    });
    expect(r.failures.join('\n')).toContain(
      'wire key filter[limit] does not match the API input limit',
    );
  });

  it('fails an unbound constrained input on a covered operation, and lists it', () => {
    const s = spec(
      summaryOp({
        extraParams: [
          { name: 'filter[label_id]', in: 'query', schema: { type: 'integer', minimum: 1 } },
        ],
      }),
    );
    const r = run({ spec: s });
    expect(r.failures.join('\n')).toContain('query:filter[label_id]: constrained input (minimum)');
    expect(r.unaccounted.map((u) => u.key)).toEqual([
      'GET /analytics/summary query:filter[label_id]',
    ]);
  });

  it('treats the same name in query and body as two inputs, and walks multipart and $ref bodies', () => {
    const s = {
      paths: {
        '/analytics/summary': {
          get: summaryOp(),
          post: {
            parameters: [{ name: 'type', in: 'query', schema: { type: 'string', enum: ['x'] } }],
            requestBody: {
              content: {
                'multipart/form-data': { schema: { $ref: '#/components/schemas/Form' } },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Form: {
            allOf: [{ properties: { type: { type: 'string', enum: ['cover', 'sample'] } } }],
          },
        },
      },
    };
    const r = run({
      spec: s,
      coverage: {
        COVERAGE: {
          'GET /analytics/summary': 'get_analytics',
          'POST /analytics/summary': 'get_analytics',
        },
        PENDING_DOCS: {},
      },
    });
    const keys = r.unaccounted.map((u) => u.key);
    expect(keys).toContain('POST /analytics/summary query:type');
    expect(keys).toContain('POST /analytics/summary body(multipart/form-data):type');
  });

  it('fails an unaccounted constrained tool field, and accepts a tool-local entry', () => {
    const props = { ...TOOL_PROPS, view: { type: 'string', enum: ['a', 'b'] } };
    expect(run({ props }).failures.join('\n')).toContain(
      'get_analytics.view: constrained tool field',
    );
    expect(
      run({ props, toolLocal: { 'get_analytics.view': 'selects the endpoint' } }).failures,
    ).toEqual([]);
  });

  it('refuses a binding on an operation pending documentation', () => {
    const r = run({
      coverage: { ...COVERAGE, PENDING_DOCS: { 'GET /analytics/summary': 'get_analytics' } },
    });
    expect(r.failures.join('\n')).toContain('pending documentation and cannot be bound');
  });

  it('fails when nothing was compared, and on a document with no paths', () => {
    expect(run({ bindings: [] }).failures).toContain('no binding was compared');
    expect(run({ spec: { paths: {} } }).failures).toEqual(['the API document has no paths']);
  });
});

describe('constraint drift: exemptions', () => {
  const s = spec(
    summaryOp({
      extraParams: [
        { name: 'filter[label_id]', in: 'query', schema: { type: 'integer', minimum: 1 } },
      ],
    }),
  );
  const notSent = {
    'GET /analytics/summary query:filter[label_id]': {
      tool: 'get_analytics',
      mode: 'not-sent',
      reviewed: constraintDigest({ minimum: 1 }),
      reviewedTool: toolPropertiesDigest(tool(TOOL_PROPS).inputSchema),
      reason: 'not sent',
    },
  };

  it('accepts a reviewed exemption and counts it', () => {
    const r = run({ spec: s, unpinned: notSent });
    expect(r.failures).toEqual([]);
    expect(r.exempted).toBe(1);
  });

  it('fails an exemption whose API constraint changed since review', () => {
    const changed = spec(
      summaryOp({
        extraParams: [
          { name: 'filter[label_id]', in: 'query', schema: { type: 'integer', minimum: 2 } },
        ],
      }),
    );
    const r = run({ spec: changed, unpinned: notSent });
    expect(r.failures.join('\n')).toContain('the API constraint changed since it was reviewed');
  });

  it('accepts a forwarded exemption as reviewed, and fails it when the tool field goes or changes', () => {
    const reviewedProps = { ...TOOL_PROPS, label_id: { type: 'integer', exclusiveMinimum: 0 } };
    const forwarded = {
      'GET /analytics/summary query:filter[label_id]': {
        tool: 'get_analytics',
        field: 'label_id',
        mode: 'forwarded',
        reviewed: constraintDigest({ minimum: 1 }),
        reviewedTool: toolShapeDigest(tool(reviewedProps).inputSchema, 'label_id'),
        reason: 'forwarded',
      },
    };
    const ok = run({ spec: s, props: reviewedProps, unpinned: forwarded });
    expect(ok.failures).toEqual([]);
    expect(ok.exempted).toBe(1);
    const gone = run({ spec: s, unpinned: forwarded });
    expect(gone.failures.join('\n')).toContain('tool field get_analytics.label_id does not exist');
    const props = { ...TOOL_PROPS, label_id: { type: 'integer', exclusiveMinimum: 0, maximum: 9 } };
    const changed = run({ spec: s, props, unpinned: forwarded });
    expect(changed.failures.join('\n')).toContain('the tool field changed since it was reviewed');
  });
});

describe('constraint drift: null the API accepts and the tool does not offer', () => {
  const platform = (schema: unknown) => withSpecParam('filter[platform]', schema);
  const NULLABLE = { type: ['string', 'null'], enum: [...PLATFORMS, null] };
  const declare = (apiNull: unknown, extra: Record<string, unknown> = {}) =>
    BINDINGS.map((b) => (b.input === 'query:filter[platform]' ? { ...b, ...extra, apiNull } : b));
  const bindings = declare('the same as leaving the filter out');
  const text = (r: { failures: string[] }) => r.failures.join('\n');

  it('accepts a declared null, and fails an undeclared one', () => {
    expect(run({ spec: platform(NULLABLE), bindings }).failures).toEqual([]);
    expect(text(run({ spec: platform(NULLABLE) }))).toContain(
      'the API accepts values the tool does not: null',
    );
  });

  it.each([
    ['TIDAL', 'TIDAL'],
    ['the text "null"', 'null'],
  ])('still fails %s when the API adds it, and names only that value', (_label, value) => {
    const s = platform({ ...NULLABLE, enum: [...PLATFORMS, value, null] });
    const r = run({ spec: s, bindings });
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0].endsWith(`the API accepts values the tool does not: ${value}`)).toBe(true);
  });

  it.each([
    ['left the enum', { type: ['string', 'null'], enum: PLATFORMS }],
    ['left the type but not the enum', { type: 'string', enum: [...PLATFORMS, null] }],
    ['is refused by an allOf branch', { ...NULLABLE, allOf: [{ type: 'string' }] }],
  ])('fails once null %s', (_label, schema) => {
    expect(text(run({ spec: platform(schema), bindings }))).toContain(
      'apiNull: the API no longer accepts null',
    );
  });

  const offered = [...PLATFORMS, 'APPLE_MUSIC'];
  it.each([
    ['in its enum', { type: ['string', 'null'], enum: [...offered, null] }],
    ['as a union branch', { anyOf: [{ type: 'string', enum: offered }, { type: 'null' }] }],
  ])('fails once the tool offers null %s', (_label, field) => {
    const r = run({
      spec: platform(NULLABLE),
      props: { ...TOOL_PROPS, platform: field },
      bindings,
    });
    expect(text(r)).toContain('apiNull: the tool now offers null');
  });

  it.each([[''], ['  '], [true], [null]])('fails the reason %j', (reason) => {
    expect(text(run({ spec: platform(NULLABLE), bindings: declare(reason) }))).toContain(
      'apiNull has no reason',
    );
  });

  it('fails on a binding that does not compare the enum', () => {
    const r = run({ spec: platform(NULLABLE), bindings: declare('x', { expect: ['minimum'] }) });
    expect(text(r)).toContain('apiNull needs a binding that expects enum');
  });

  it.each([
    ['refuses', { type: 'string', enum: SECTIONS }],
    ['offers', { type: ['string', 'null'], enum: [...SECTIONS, null] }],
  ])('never covers a null array item, when the tool %s it', (_label, items) => {
    const r = run({
      spec: withSpecParam('metrics[]', {
        type: ['array', 'null'],
        items: { type: ['string', 'null'], enum: [...SECTIONS, null] },
      }),
      props: { ...TOOL_PROPS, metrics: { ...TOOL_PROPS.metrics, items } },
      bindings: BINDINGS.map((b) => (b.input === 'query:metrics[]' ? { ...b, apiNull: 'x' } : b)),
    });
    expect(text(r)).toContain('apiNull covers a null value, not a null array item');
  });
});

describe('constraint drift: exemptions on an input that is a union with an enum', () => {
  const KEY = 'GET /analytics/summary query:kind';
  const EMPTY = constraintDigest({});
  const doc = (schema: unknown, kinds: unknown[] = ['Single', 'Album']) => ({
    ...spec(summaryOp({ extraParams: [{ name: 'kind', in: 'query', schema }] })),
    components: { schemas: { Kind: { type: 'string', enum: kinds } } },
  });
  const REF = { $ref: '#/components/schemas/Kind' };
  const union = { anyOf: [REF, { type: 'string' }] };
  const entry = (pins: Record<string, unknown>) => ({
    [KEY]: {
      tool: 'get_analytics',
      mode: 'not-sent',
      reviewedTool: toolPropertiesDigest(tool(TOOL_PROPS).inputSchema),
      reason: 'not sent',
      ...pins,
    },
  });
  const digest = (d: unknown, schema: unknown) => {
    const shape = unionShape(d, schema);
    if (!shape) throw new Error('not a supported union');
    return shape.digest;
  };
  const pinned = () => entry({ reviewedShape: digest(doc(union), union) });
  const text = (r: { failures: string[] }) => r.failures.join('\n');

  it('accepts the reviewed shape, in any branch or value order, and counts it', () => {
    const reordered = { anyOf: [{ type: 'string', description: 'free text' }, REF] };
    for (const d of [doc(union), doc(reordered, ['Album', 'Single'])]) {
      const r = run({ spec: d, unpinned: pinned() });
      expect(r.failures).toEqual([]);
      expect(r.exempted).toBe(1);
    }
  });

  it('fails a value added behind a reference, and prints the new digest and values', () => {
    const changed = doc(union, ['Single', 'Album', 'Mixtape']);
    const r = run({ spec: changed, unpinned: pinned() });
    expect(r.exempted).toBe(0);
    expect(text(r)).toContain('the API schema changed since it was reviewed');
    expect(text(r)).toContain(digest(changed, union));
    expect(text(r)).toContain('Mixtape');
  });

  it.each([
    ['another free type', { anyOf: [REF, { type: 'integer' }] }],
    ['a null branch', { anyOf: [REF, { type: 'string' }, { type: 'null' }] }],
    ['a nullable branch', { anyOf: [REF, { type: ['string', 'null'] }] }],
  ])('fails %s', (_label, schema) => {
    expect(text(run({ spec: doc(schema), unpinned: pinned() }))).toContain(
      'the API schema changed since it was reviewed',
    );
  });

  // Each of these can read the same as the reviewed union once resolved, or
  // hides a part that cannot be read: none of them may be pinned.
  it.each([
    ['a union inside the union', { anyOf: [union, { type: 'null' }] }],
    ['an allOf around the union', { allOf: [union, false] }],
    ['a conflicting allOf in a branch', { anyOf: [REF, { allOf: [{ type: 'integer' }, REF] }] }],
    ['a keyword beside the union', { ...union, minItems: 2 }],
    ['a keyword beside a reference', { anyOf: [{ ...REF, maxLength: 3 }, { type: 'string' }] }],
    ['a length limit in a branch', { anyOf: [REF, { type: 'string', maxLength: 9 }] }],
    ['an object value', { anyOf: [{ enum: [{ title: 'A' }] }, { type: 'string' }] }],
    ['oneOf', { oneOf: union.anyOf }],
  ])('refuses %s', (_label, schema) => {
    const d = doc(schema);
    expect(unionShape(d, schema)).toBeUndefined();
    const r = run({ spec: d, unpinned: pinned() });
    expect(text(r)).toContain('reviewedShape does not cover this form');
    expect(r.exempted).toBe(0);
  });

  it('fails with both digests, and with neither', () => {
    const reviewedShape = digest(doc(union), union);
    for (const pins of [{ reviewed: EMPTY, reviewedShape }, {}]) {
      expect(text(run({ spec: doc(union), unpinned: entry(pins) }))).toContain(
        'takes exactly one of reviewed and reviewedShape',
      );
    }
  });

  it('fails once the input can be compared again', () => {
    const r = run({ spec: doc(REF), unpinned: pinned() });
    expect(text(r)).toContain('can be compared again; pin it with reviewed');
  });

  it('never suggests or accepts a constraint digest for a union, the empty one included', () => {
    for (const reviewed of [EMPTY, 'sha256:0000000000000000']) {
      const r = run({ spec: doc(union), unpinned: entry({ reviewed }) });
      expect(text(r)).toContain('a constraint inside a multi-branch anyOf');
      expect(text(r)).toContain(`reviewedShape would be ${digest(doc(union), union)}`);
      expect(text(r)).not.toContain(`reviewed is now ${EMPTY}`);
      expect(r.exempted).toBe(0);
    }
  });

  it('fails an exemption that pins no constraint, on an input without one', () => {
    const r = run({ spec: doc({ type: 'string' }), unpinned: entry({ reviewed: EMPTY }) });
    expect(text(r)).toContain('pins nothing');
  });

  it('still watches the tool field of a forwarded exemption', () => {
    const props = { ...TOOL_PROPS, fields: { type: 'object' } };
    const forwarded = (field: string) => ({
      [KEY]: {
        ...pinned()[KEY],
        mode: 'forwarded',
        field,
        reviewedTool: toolShapeDigest(tool(props).inputSchema, 'fields'),
      },
    });
    const s = doc(union);
    expect(run({ spec: s, props, unpinned: forwarded('fields') }).failures).toEqual([]);
    const changed = { ...TOOL_PROPS, fields: { type: 'object', required: ['kind'] } };
    expect(text(run({ spec: s, props: changed, unpinned: forwarded('fields') }))).toContain(
      'the tool field changed since it was reviewed',
    );
    expect(text(run({ spec: s, props, unpinned: forwarded('gone') }))).toContain('does not exist');
  });
});

describe('constraint drift: the shipped manifest', () => {
  const rows = CONSTRAINT_BINDINGS as unknown as Array<Record<string, unknown>>;

  it('compares the metrics item bounds instead of declaring them', () => {
    const row = rows.find((b) => b.input === 'query:metrics[]');
    expect(row?.expect).toEqual(['enum', 'minItems', 'maxItems']);
    expect(row?.toolLimits).toBeUndefined();
  });

  it('declares null on exactly the three inputs whose tool does not offer it', () => {
    const declaring = rows.filter((b) => b.apiNull !== undefined);
    expect(declaring.map((b) => `${b.op} ${b.input}`).sort()).toEqual([
      'GET /artist-royalties/expenses query:filter[committed_status]',
      'POST /tracks/{track}/licenses body(multipart/form-data):license_provider',
      'POST /tracks/{track}/licenses/{trackLicense} body(multipart/form-data):license_provider',
    ]);
  });

  it('never pins the digest of an empty constraint set', () => {
    for (const e of Object.values(coverage.CONSTRAINT_UNPINNED)) {
      expect((e as { reviewed?: string }).reviewed).not.toBe(constraintDigest({}));
    }
  });
});

// ── forms the extractor must read, or refuse ────────────────────────────────

const bodyOp = (schema: unknown, extra: Record<string, unknown> = {}) => ({
  paths: {
    '/analytics/summary': {
      get: summaryOp(),
      post: { requestBody: { content: { 'application/json': { schema } } } },
    },
  },
  ...extra,
});
const BOTH = {
  COVERAGE: {
    'GET /analytics/summary': 'get_analytics',
    'POST /analytics/summary': 'get_analytics',
  },
  PENDING_DOCS: {},
};

describe('constraint drift: tool-side bounds a binding or tool-local entry declares', () => {
  const ids = { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 200 };
  const s = spec(
    summaryOp({
      extraParams: [{ name: 'ids[]', in: 'query', schema: { type: 'array', maxItems: 200 } }],
    }),
  );
  const idsBinding = {
    op: 'GET /analytics/summary',
    input: 'query:ids[]',
    tool: 'get_analytics',
    field: 'ids',
    wire: 'ids[]',
    expect: ['maxItems'],
  };

  it('fails tool item bounds a binding does not declare', () => {
    const r = run({ spec: s, props: { ...TOOL_PROPS, ids }, bindings: [...BINDINGS, idsBinding] });
    expect(r.failures.join('\n')).toContain('numeric bounds on array items');
  });

  it('lists tool item bounds declared as toolLimits.items, and fails a stale declaration', () => {
    const declaredItems = {
      ...idsBinding,
      toolLimits: { items: { value: { minimum: 1 }, reason: 'ids are positive' } },
    };
    const ok = run({
      spec: s,
      props: { ...TOOL_PROPS, ids },
      bindings: [...BINDINGS, declaredItems],
    });
    expect(ok.failures).toEqual([]);
    expect(ok.declared.join('\n')).toContain(
      'get_analytics.ids item bounds { minimum=1 } (ids are positive)',
    );
    const plain = { ...ids, items: { type: 'integer' } };
    const stale = run({
      spec: s,
      props: { ...TOOL_PROPS, ids: plain },
      bindings: [...BINDINGS, declaredItems],
    });
    expect(stale.failures.join('\n')).toContain('the tool sets no bounds on array items');
  });

  it('lists an uncomparable tool shape on a tool-local field, and fails it on an unlisted one', () => {
    const union = {
      anyOf: [
        { type: 'string', pattern: '^[0-9]+$' },
        { type: 'integer', minimum: 1, maximum: 9 },
      ],
    };
    const props = { ...TOOL_PROPS, ref: union };
    const pinned = {
      'get_analytics.ref': {
        reason: 'validated locally',
        reviewedTool: toolShapeDigest(tool(props).inputSchema, 'ref'),
      },
    };
    const local = run({ props, toolLocal: pinned });
    expect(local.failures).toEqual([]);
    expect(local.declared.join('\n')).toContain('get_analytics.ref');
    const unlisted = run({ props });
    expect(unlisted.failures.join('\n')).toContain(
      'get_analytics.ref: tool schema: unsupported form',
    );
  });

  it('fails a tool-local entry on an uncomparable field unless it pins the reviewed shape', () => {
    const union = {
      anyOf: [
        { type: 'string', pattern: '^[0-9]+$' },
        { type: 'integer', minimum: 1, maximum: 9 },
      ],
    };
    const props = { ...TOOL_PROPS, ref: union };
    const plain = run({ props, toolLocal: { 'get_analytics.ref': 'validated locally' } });
    expect(plain.failures.join('\n')).toContain(
      'a tool-local entry on a field in this form takes { reason, reviewedTool }',
    );
    const pinned = {
      'get_analytics.ref': {
        reason: 'validated locally',
        reviewedTool: toolShapeDigest(tool(props).inputSchema, 'ref'),
      },
    };
    const widened = {
      ...TOOL_PROPS,
      ref: { anyOf: [...union.anyOf, { type: 'string', enum: ['latest'] }] },
    };
    const changed = run({ props: widened, toolLocal: pinned });
    expect(changed.failures.join('\n')).toContain(
      'tool-local get_analytics.ref: the tool field changed since it was reviewed',
    );
  });

  it('leaves every other item problem failing when item bounds are declared', () => {
    const mixed = {
      type: 'array',
      maxItems: 200,
      items: { minimum: 1, anyOf: [{ type: 'integer' }, { type: 'string', enum: ['x'] }] },
    };
    const r = run({
      spec: s,
      props: { ...TOOL_PROPS, ids: mixed },
      bindings: [
        ...BINDINGS,
        { ...idsBinding, toolLimits: { items: { value: { minimum: 1 }, reason: 'positive' } } },
      ],
    });
    expect(r.failures.join('\n')).toContain(
      'tool schema: unsupported form: a constraint inside a multi-branch anyOf in array items',
    );
  });

  it('fails a forwarded exemption on a field with item bounds', () => {
    const props = { ...TOOL_PROPS, ids };
    const forwarded = {
      'GET /analytics/summary query:ids[]': {
        tool: 'get_analytics',
        field: 'ids',
        mode: 'forwarded',
        reviewed: constraintDigest({ maxItems: 200 }),
        reviewedTool: toolShapeDigest(tool(props).inputSchema, 'ids'),
        reason: 'forwarded',
      },
    };
    const r = run({ spec: s, props, unpinned: forwarded });
    expect(r.failures.join('\n')).toContain(
      'exemption GET /analytics/summary query:ids[]: tool schema: unsupported form: numeric bounds on array items',
    );
  });

  it('compares a declared tool limit with its reviewed value', () => {
    const fewer = { ...TOOL_PROPS, metrics: { ...TOOL_PROPS.metrics, maxItems: 2 } };
    expect(run({ props: fewer }).failures.join('\n')).toContain(
      'declared tool limit maxItems: reviewed 3, tool 2',
    );
    const loose = run({
      bindings: [
        {
          ...BINDINGS[0],
          toolLimits: { minItems: 'one or more', maxItems: { value: 3, reason: 'all' } },
        },
        ...BINDINGS.slice(1),
      ],
    });
    expect(loose.failures.join('\n')).toContain(
      'declared tool limit minItems must be { value, reason }',
    );
  });

  it('fails declared item bounds that gain a maximum', () => {
    const capped = { ...ids, items: { type: 'integer', minimum: 1, maximum: 1000 } };
    const r = run({
      spec: s,
      props: { ...TOOL_PROPS, ids: capped },
      bindings: [
        ...BINDINGS,
        { ...idsBinding, toolLimits: { items: { value: { minimum: 1 }, reason: 'positive' } } },
      ],
    });
    expect(r.failures.join('\n')).toContain(
      'declared tool limit items: reviewed { minimum=1 }, tool { maximum=1000; minimum=1 }',
    );
  });
});

describe('constraint drift: references to parameters and bodies, maps and item unions', () => {
  it('follows a parameter $ref with a summary beside it, keeping its name', () => {
    const s = {
      paths: {
        '/analytics/summary': {
          get: {
            parameters: [
              ...summaryOp().parameters,
              { $ref: '#/components/parameters/Mode', summary: 'the read mode' },
            ],
          },
        },
      },
      components: {
        parameters: {
          Mode: { name: 'mode', in: 'query', schema: { type: 'string', enum: ['a'] } },
        },
      },
    };
    expect(run({ spec: s }).unaccounted.map((u) => u.key)).toContain(
      'GET /analytics/summary query:mode',
    );
  });

  it('follows a request-body $ref with a description beside it, keeping its content', () => {
    const s = {
      paths: {
        '/analytics/summary': {
          get: summaryOp(),
          post: { requestBody: { $ref: '#/components/requestBodies/B', description: 'x' } },
        },
      },
      components: {
        requestBodies: {
          B: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { k: { type: 'string', enum: ['a'] } } },
              },
            },
          },
        },
      },
    };
    expect(run({ spec: s, coverage: BOTH }).unaccounted.map((u) => u.key)).toContain(
      'POST /analytics/summary body(application/json):k',
    );
  });

  it('refuses a parameter with no name instead of skipping it', () => {
    const s = spec({
      parameters: [...summaryOp().parameters, { in: 'query', schema: { enum: ['a'] } }],
    });
    expect(run({ spec: s }).failures.join('\n')).toContain('a parameter has no name or in');
  });

  it('fails a constraint under additionalProperties and a union inside array items', () => {
    const map = bodyOp({ type: 'object', additionalProperties: { enum: ['a'] } });
    expect(run({ spec: map, coverage: BOTH }).failures.join('\n')).toContain(
      'a constraint under additionalProperties',
    );
    const items = bodyOp({
      type: 'object',
      properties: {
        list: {
          type: 'array',
          items: { oneOf: [{ enum: ['a'] }, { type: 'integer', maximum: 3 }] },
        },
      },
    });
    expect(run({ spec: items, coverage: BOTH }).failures.join('\n')).toContain(
      'multi-branch oneOf in array items',
    );
  });

  it('keeps a tool property named title or description in the shape digest', () => {
    const a = tool({
      fields: { type: 'object', properties: { title: { type: 'string', enum: ['a'] } } },
    }).inputSchema;
    const b = tool({
      fields: { type: 'object', properties: { title: { type: 'string', enum: ['b'] } } },
    }).inputSchema;
    expect(toolShapeDigest(a, 'fields')).not.toBe(toolShapeDigest(b, 'fields'));
  });
});

describe('constraint drift: unsupported and composite forms fail loudly', () => {
  it('fails a constraint nested inside a multi-branch oneOf (it cannot be compared)', () => {
    const s = bodyOp({
      oneOf: [
        { type: 'object', properties: { m: { enum: ['a'] } } },
        { type: 'object', properties: { k: { maximum: 3 } } },
      ],
    });
    const r = run({ spec: s, coverage: BOTH });
    expect(r.failures.join('\n')).toContain('a constraint inside a multi-branch oneOf');
  });

  it('fails numeric bounds on array items, and a root body array cap is discovered', () => {
    const s = bodyOp({ type: 'array', maxItems: 5, items: { type: 'integer', maximum: 9 } });
    const r = run({ spec: s, coverage: BOTH });
    const text = r.failures.join('\n');
    expect(text).toContain('numeric bounds on array items');
    expect(r.unaccounted.map((u) => u.key)).toContain(
      'POST /analytics/summary body(application/json):$',
    );
  });

  it('reports a recursive body schema as drift instead of throwing', () => {
    const s = bodyOp(
      { $ref: '#/components/schemas/Node' },
      {
        components: {
          schemas: {
            Node: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['a', 'b'] },
                children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
              },
            },
          },
        },
      },
    );
    const r = run({ spec: s, coverage: BOTH });
    expect(r.unaccounted.map((u) => u.key)).toContain(
      'POST /analytics/summary body(application/json):kind',
    );
  });

  it('reports an unresolvable $ref against its input and keeps comparing', () => {
    const s = bodyOp({ $ref: '#/components/schemas/Missing' });
    const r = run({ spec: s, coverage: BOTH });
    expect(r.failures.join('\n')).toContain('could not be read: unresolved $ref');
    expect(r.compared).toBe(3);
  });

  it('intersects keywords beside a $ref, and repeated allOf properties, in either order', () => {
    const root = { components: { schemas: { L: { type: 'integer', maximum: 50 } } } };
    expect(
      constraintsOf(root, { $ref: '#/components/schemas/L', maximum: 10 }).constraints.maximum,
    ).toBe(10);
    for (const allOf of [
      [{ properties: { n: { maximum: 5 } } }, { properties: { n: { type: 'integer' } } }],
      [{ properties: { n: { type: 'integer' } } }, { properties: { n: { maximum: 5 } } }],
    ]) {
      const inputs = operationInputs(bodyOp({ allOf }), {
        item: {},
        operation: { requestBody: { content: { 'application/json': { schema: { allOf } } } } },
      });
      const n = inputs.get('body(application/json):n');
      expect(constraintsOf({}, n).constraints.maximum).toBe(5);
    }
  });

  it('keeps the tighter of an inclusive and an exclusive bound', () => {
    expect(
      constraintsOf({}, { type: 'number', minimum: 10, exclusiveMinimum: 0 }).constraints,
    ).toEqual({ minimum: 10 });
    expect(
      constraintsOf({}, { type: 'number', minimum: 0, exclusiveMinimum: 0 }).constraints,
    ).toEqual({ exclusiveMinimum: 0 });
    expect(
      constraintsOf({}, { type: 'integer', minimum: 3, exclusiveMinimum: 5 }).constraints,
    ).toEqual({ minimum: 6 });
  });

  it('distinguishes enum values by JSON type, so 1 and "1" differ', () => {
    const num = constraintsOf({}, { enum: [0, 1] }).constraints;
    const str = constraintsOf({}, { enum: ['0', '1'] }).constraints;
    expect(constraintDigest(num)).not.toBe(constraintDigest(str));
  });

  it('reads parameters given as content, deepObject members, and operation overrides', () => {
    const s = {
      paths: {
        '/analytics/summary': {
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: 9 } }],
          get: {
            parameters: [
              ...summaryOp().parameters.filter((p) => (p as { name: string }).name !== 'limit'),
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } },
              {
                name: 'q',
                in: 'query',
                content: { 'application/json': { schema: { type: 'string', enum: ['x'] } } },
              },
              {
                name: 'filter',
                in: 'query',
                style: 'deepObject',
                schema: {
                  type: 'object',
                  properties: { status: { type: 'string', enum: ['on'] } },
                },
              },
              { name: 'X-Mode', in: 'header', schema: { type: 'string', enum: ['fast'] } },
            ],
          },
        },
      },
    };
    const r = run({ spec: s });
    // The operation-level limit (max 50) overrides the path-item one (max 9).
    expect(r.failures.join('\n')).not.toContain('maximum: API 9');
    const keys = r.unaccounted.map((u) => u.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'GET /analytics/summary query:q',
        'GET /analytics/summary query:filter[status]',
        'GET /analytics/summary header:X-Mode',
      ]),
    );
  });

  it('fails a tool field in a form it cannot compare, and discovers a tool exclusiveMaximum', () => {
    const union = {
      anyOf: [
        { type: 'string', enum: ['a'] },
        { type: 'integer', maximum: 3 },
      ],
    };
    expect(run({ props: { ...TOOL_PROPS, mode: union } }).failures.join('\n')).toContain(
      'get_analytics.mode: tool schema: unsupported form',
    );
    const ratio = { type: 'number', exclusiveMaximum: 0.5 };
    expect(run({ props: { ...TOOL_PROPS, ratio } }).failures.join('\n')).toContain(
      'get_analytics.ratio: constrained tool field has no binding',
    );
  });

  it('fails a field listed as tool-local and also bound', () => {
    const r = run({ toolLocal: { 'get_analytics.platform': 'selector' } });
    expect(r.failures.join('\n')).toContain('is also bound or exempted');
  });

  it('pins the whole forwarded tool field shape, nested members included', () => {
    const before = tool({ fields: { type: 'object', additionalProperties: {} } }).inputSchema;
    const after = tool({
      fields: { type: 'object', additionalProperties: { type: 'number', minimum: 99 } },
    }).inputSchema;
    expect(toolShapeDigest(before, 'fields')).not.toBe(toolShapeDigest(after, 'fields'));
    const described = tool({
      fields: { type: 'object', additionalProperties: {}, description: 'reworded' },
    }).inputSchema;
    expect(toolShapeDigest(described, 'fields')).toBe(toolShapeDigest(before, 'fields'));
  });
});

describe('constraint drift: a keyword the comparator does not read fails (default-deny)', () => {
  const field = (schema: unknown) =>
    run({
      spec: bodyOp({ type: 'object', properties: { f: schema } }),
      coverage: BOTH,
    }).failures.join('\n');

  it('reads const as a one-value enum', () => {
    expect(constraintsOf({}, { type: 'string', const: 'a' }).constraints).toEqual({
      enum: ['"a"'],
    });
    expect(field({ type: 'string', const: 'a' })).toContain(
      'body(application/json):f: constrained input (enum)',
    );
  });

  it('fails patternProperties, prefixItems, if/then and not', () => {
    expect(field({ type: 'object', patternProperties: { '^a': { enum: ['z'] } } })).toContain(
      'unsupported form: keyword patternProperties',
    );
    expect(field({ type: 'array', prefixItems: [{ enum: ['z'] }] })).toContain(
      'unsupported form: keyword prefixItems',
    );
    const conditional = field({
      type: 'string',
      if: { const: 'x' },
      // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a thenable.
      then: { enum: ['x'] },
      not: { enum: ['q'] },
    });
    for (const k of ['if', 'then', 'not']) {
      expect(conditional).toContain(`unsupported form: keyword ${k}`);
    }
  });

  it('fails a cap published under then on a covered request body', () => {
    const s = bodyOp({
      type: 'object',
      properties: { amount: { type: 'integer' } },
      if: { required: ['amount'] },
      // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a thenable.
      then: { properties: { amount: { maximum: 10 } } },
    });
    expect(run({ spec: s, coverage: BOTH }).failures.join('\n')).toContain(
      'POST /analytics/summary body(application/json):$: API document: unsupported form: keyword then',
    );
  });

  it('fails a constraint under additionalProperties in array items', () => {
    expect(
      field({ type: 'array', items: { type: 'object', additionalProperties: { enum: ['z'] } } }),
    ).toContain('unsupported form: a constraint under additionalProperties in array items');
  });

  it('fails allOf branches that carry different anyOf, in either order', () => {
    const a = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
    const b = { anyOf: [{ enum: ['z'] }, { type: 'boolean' }] };
    for (const allOf of [
      [a, b],
      [b, a],
    ]) {
      expect(constraintsOf({}, { allOf }).problems.join('\n')).toContain(
        'unsupported form: allOf branches carry different anyOf',
      );
    }
  });

  it('fails allOf branches that carry different additionalProperties, in either order', () => {
    const open = { type: 'object', additionalProperties: {} };
    const valued = { type: 'object', additionalProperties: { enum: ['v'] } };
    for (const allOf of [
      [open, valued],
      [valued, open],
    ]) {
      expect(run({ spec: bodyOp({ allOf }), coverage: BOTH }).failures.join('\n')).toContain(
        'unsupported form: allOf branches carry different additionalProperties',
      );
    }
  });

  it('accepts the keywords reviewed as carrying no enum and no bound', () => {
    const plain = {
      type: 'string',
      format: 'date',
      pattern: '^x',
      minLength: 1,
      maxLength: 9,
      description: 'd',
      title: 't',
      default: 'x',
      examples: ['x'],
      deprecated: true,
      nullable: true,
      readOnly: false,
      writeOnly: false,
      contentMediaType: 'image/png',
      externalDocs: { url: 'https://example.invalid' },
      xml: { name: 'x' },
      $comment: 'c',
      'x-enum-descriptions': { a: 'the a value' },
    };
    expect(constraintsOf({}, plain).problems).toEqual([]);
  });
});

describe('constraint drift: final round', () => {
  it('reports a known constraint keyword whose value has the wrong type', () => {
    expect(constraintsOf({}, { type: 'integer', maximum: '10' }).problems).toContain(
      'unsupported form: maximum is not a number',
    );
    expect(
      constraintsOf({}, { type: 'array', items: { type: 'string' }, maxItems: '10' }).problems,
    ).toContain('unsupported form: maxItems is not a number');
    expect(constraintsOf({}, { type: 'string', enum: { a: 1 } }).problems).toContain(
      'unsupported form: enum is not an array',
    );
    expect(
      constraintsOf({}, { type: 'array', items: { type: 'integer', maximum: '9' } }).problems,
    ).toContain('unsupported form: maximum is not a number in array items');
    const s = spec(
      summaryOp({
        extraParams: [{ name: 'n', in: 'query', schema: { type: 'integer', maximum: '10' } }],
      }),
    );
    expect(run({ spec: s }).failures.join('\n')).toContain(
      'GET /analytics/summary query:n: API document: unsupported form: maximum is not a number',
    );
    // Inside a union branch the same shape counts as a constraint.
    const union = { anyOf: [{ type: 'integer', maximum: '3' }, { type: 'string' }] };
    expect(constraintsOf({}, union).problems).toContain(
      'unsupported form: a constraint inside a multi-branch anyOf',
    );
  });

  it('keeps a bound input with a vendor extension clean', () => {
    const r = run({
      spec: withSpecParam('filter[platform]', {
        type: 'string',
        enum: PLATFORMS,
        'x-enum-descriptions': { SPOTIFY: 's' },
      }),
    });
    expect(r.failures).toEqual([]);
  });

  it('pins nested tool field paths on a not-sent exemption', () => {
    const s = spec(
      summaryOp({
        extraParams: [
          { name: 'filter[label_id]', in: 'query', schema: { type: 'integer', minimum: 1 } },
        ],
      }),
    );
    const props = {
      ...TOOL_PROPS,
      filters: { type: 'object', properties: { x: { type: 'string' } } },
    };
    const key = 'GET /analytics/summary query:filter[label_id]';
    const entry = {
      tool: 'get_analytics',
      mode: 'not-sent',
      reviewed: constraintDigest({ minimum: 1 }),
      reviewedTool: toolPropertiesDigest(tool(props).inputSchema),
      reason: 'not sent',
    };
    expect(run({ spec: s, props, unpinned: { [key]: entry } }).failures).toEqual([]);
    const nested = {
      ...props,
      filters: {
        type: 'object',
        properties: { x: { type: 'string' }, label_id: { type: 'integer' } },
      },
    };
    expect(
      run({ spec: s, props: nested, unpinned: { [key]: entry } }).failures.join('\n'),
    ).toContain("the tool's fields changed since it was reviewed");
  });

  it('fails a declared tool limit that is also expected from the API', () => {
    const s = withSpecParam('metrics[]', {
      type: 'array',
      maxItems: 3,
      items: { type: 'string', enum: SECTIONS },
    });
    const r = run({
      spec: s,
      bindings: [
        {
          ...BINDINGS[0],
          expect: ['enum', 'maxItems'],
          toolLimits: {
            minItems: { value: 1, reason: 'one or more' },
            maxItems: { value: 999, reason: 'stale' },
          },
        },
        ...BINDINGS.slice(1),
      ],
    });
    expect(r.failures.join('\n')).toContain(
      'declared tool limit maxItems is also expected from the API; remove one',
    );
  });

  it('applies the keyword checks to the tool schema root', () => {
    const t = {
      name: 'get_analytics',
      inputSchema: {
        type: 'object',
        properties: TOOL_PROPS,
        anyOf: [
          { properties: { q: { type: 'integer', maximum: 5 } } },
          { properties: { r: { enum: ['x'] } } },
        ],
      },
    };
    const r = compareConstraints(spec(), [t], COVERAGE, {
      bindings: BINDINGS,
      unpinned: {},
      toolLocal: {},
    });
    expect(r.failures.join('\n')).toContain(
      'get_analytics.$: tool schema: unsupported form: a constraint inside a multi-branch anyOf',
    );
  });

  it('keeps a draft-4 exclusive flag on the bound of its own allOf branch', () => {
    const merged = {
      allOf: [{ type: 'integer', maximum: 20, exclusiveMaximum: true }, { maximum: 10 }],
    };
    expect(constraintsOf({}, merged).constraints).toEqual({ maximum: 10 });
    expect(
      constraintsOf({}, { type: 'integer', maximum: 5, exclusiveMaximum: true }).constraints,
    ).toEqual({ maximum: 4 });
    expect(
      constraintsOf({}, { type: 'integer', minimum: 1, exclusiveMinimum: false }).constraints,
    ).toEqual({ minimum: 1 });
  });
});

describe('constraint drift: unions, integer bounds and where an enum applies', () => {
  it('intersects a nullable anyOf branch with the keywords beside it', () => {
    for (const s of [
      { anyOf: [{ type: 'integer', maximum: 10 }, { type: 'null' }], maximum: 50 },
      { anyOf: [{ type: 'integer', maximum: 50 }, { type: 'null' }], maximum: 10 },
    ]) {
      expect(constraintsOf({}, s).constraints.maximum).toBe(10);
    }
  });

  it('rounds integer bounds to the values they admit', () => {
    expect(constraintsOf({}, { type: 'integer', exclusiveMaximum: 5.5 }).constraints).toEqual({
      maximum: 5,
    });
    expect(constraintsOf({}, { type: 'integer', exclusiveMinimum: 0.5 }).constraints).toEqual({
      minimum: 1,
    });
    expect(constraintsOf({}, { type: 'integer', minimum: 1.5, maximum: 9.5 }).constraints).toEqual({
      minimum: 2,
      maximum: 9,
    });
    expect(constraintsOf({}, { type: 'integer', exclusiveMaximum: 5 }).constraints).toEqual({
      maximum: 4,
    });
  });

  it('fails a binding whose API enum moves from the array items to the value', () => {
    const r = run({ spec: withSpecParam('metrics[]', { type: 'string', enum: SECTIONS }) });
    expect(r.failures.join('\n')).toContain(
      'the enum applies to the value in the API document but to each array item in the tool schema',
    );
  });

  it('gives an item enum and a value enum different review digests', () => {
    const digestOf = (schema: unknown) =>
      run({
        spec: spec(summaryOp({ extraParams: [{ name: 'x', in: 'query', schema }] })),
      }).unaccounted.find((u) => u.key === 'GET /analytics/summary query:x')?.reviewed;
    const value = digestOf({ type: 'string', enum: ['a'] });
    const items = digestOf({ type: 'array', items: { type: 'string', enum: ['a'] } });
    expect(value).toBeDefined();
    expect(items).toBeDefined();
    expect(items).not.toBe(value);
  });

  it('follows a nested $ref when digesting a tool field, and stops at a cycle', () => {
    const shape = (min: number) => ({
      type: 'object',
      properties: { g: { type: 'object', properties: { n: { $ref: '#/$defs/N' } } } },
      $defs: { N: { type: 'integer', minimum: min } },
    });
    expect(toolShapeDigest(shape(1), 'g')).not.toBe(toolShapeDigest(shape(3), 'g'));
    const loop = {
      type: 'object',
      properties: { g: { $ref: '#/$defs/T' } },
      $defs: { T: { type: 'object', properties: { next: { $ref: '#/$defs/T' } } } },
    };
    expect(toolShapeDigest(loop, 'g')).toMatch(/^sha256:/);
  });
});

describe('constraint drift: a not-sent exemption pins the tool fields', () => {
  const s = spec(
    summaryOp({
      extraParams: [
        { name: 'filter[label_id]', in: 'query', schema: { type: 'integer', minimum: 1 } },
      ],
    }),
  );
  const key = 'GET /analytics/summary query:filter[label_id]';
  const entry = {
    tool: 'get_analytics',
    mode: 'not-sent',
    reviewed: constraintDigest({ minimum: 1 }),
    reviewedTool: toolPropertiesDigest(tool(TOOL_PROPS).inputSchema),
    reason: 'not sent',
  };

  it('fails when the tool gains a field', () => {
    const props = { ...TOOL_PROPS, label_id: { type: 'integer', exclusiveMinimum: 0 } };
    const r = run({ spec: s, props, unpinned: { [key]: entry } });
    expect(r.failures.join('\n')).toContain(
      `exemption ${key}: the tool's fields changed since it was reviewed`,
    );
  });

  it('fails when the entry pins no tool fields', () => {
    const { reviewedTool: _, ...bare } = entry;
    const r = run({ spec: s, unpinned: { [key]: bare } });
    expect(r.failures.join('\n')).toContain(
      `exemption ${key}: the tool's fields changed since it was reviewed`,
    );
  });
});

// ── the CLI entry point: exit status ────────────────────────────────────────

const ROOT = resolve(__dirname, '../../../..');
const SCRIPT = join(ROOT, 'scripts/check-api-coverage.mjs');
const BUILT = existsSync(join(ROOT, 'packages/mcp/dist/coverage.js'));
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lg-drift-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function cli(doc: unknown, script = SCRIPT) {
  const p = join(dir, `doc-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return spawnSync(process.execPath, [script], {
    env: { ...process.env, OPENAPI_FIXTURE: p },
    encoding: 'utf8',
  });
}

/**
 * A copy of the repository layout around the check script: the scripts are
 * copied, the built packages are linked, and `packages/mcp/dist/coverage.js` is
 * the given manifest. Without `tools`, the built tool catalog is left out.
 * Returns the path of the copied script.
 */
function fixtureTree(coverageSource: string, opts: { tools?: boolean; brokenLib?: boolean } = {}) {
  const root = mkdtempSync(join(dir, 'tree-'));
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
  mkdirSync(join(root, 'scripts/lib'), { recursive: true });
  for (const f of ['check-api-coverage.mjs', 'lib/constraint-drift.mjs', 'lib/load-tools.mjs']) {
    copyFileSync(join(ROOT, 'scripts', f), join(root, 'scripts', f));
  }
  // A library that does not parse: with static imports Node itself exits 1.
  if (opts.brokenLib)
    writeFileSync(join(root, 'scripts/lib/constraint-drift.mjs'), 'export const x = ;\n');
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'));
  mkdirSync(join(root, 'packages/mcp/dist'), { recursive: true });
  symlinkSync(join(ROOT, 'packages/core'), join(root, 'packages/core'));
  for (const entry of readdirSync(join(ROOT, 'packages/mcp/dist'))) {
    if (entry.startsWith('coverage.')) continue;
    if (entry === 'tools' && opts.tools === false) continue;
    symlinkSync(join(ROOT, 'packages/mcp/dist', entry), join(root, 'packages/mcp/dist', entry));
  }
  writeFileSync(join(root, 'packages/mcp/dist/coverage.js'), coverageSource);
  return join(root, 'scripts/check-api-coverage.mjs');
}

/** The built catalog's constrained fields, read in a child process. */
function catalogFields(): {
  fields: Array<{ key: string; problems: string[]; digest: string }>;
  platform: { enum: string[] };
} {
  const lib = (f: string) => JSON.stringify(pathToFileURL(join(ROOT, 'scripts/lib', f)).href);
  const source = [
    `const d = await import(${lib('constraint-drift.mjs')});`,
    `const { loadToolSchemas } = await import(${lib('load-tools.mjs')});`,
    'const tools = await loadToolSchemas();',
    'const byName = new Map(tools.map((t) => [t.name, t]));',
    'const fields = d.toolConstrainedFields(tools).map((f) => ({',
    '  key: `${f.tool}.${f.field}`,',
    '  problems: f.problems,',
    '  digest: d.toolShapeDigest(byName.get(f.tool).inputSchema, f.field),',
    '}));',
    "const platform = d.toolField(byName.get('get_analytics').inputSchema, 'platform');",
    'console.log(JSON.stringify({ fields, platform }));',
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`could not read the built catalog: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

describe('check-api-coverage exit status (built catalog)', () => {
  beforeAll(() => {
    // Fail, never skip: a missing build would otherwise report these as green.
    if (!BUILT) {
      throw new Error('packages/mcp/dist/coverage.js is missing: run `npm run build` first');
    }
  });

  it('exits 2 (sample unavailable) for a document with no paths or unreadable JSON', () => {
    expect(cli({ paths: {} }).status).toBe(2);
    expect(cli('{ not json').status).toBe(2);
  });

  it('exits 2, not a false drift report, for a malformed paths map', () => {
    expect(cli({ paths: ['bad'] }).status).toBe(2);
    expect(cli({ paths: { '/x': 'not an object' } }).status).toBe(2);
  });

  it('exits 2, not a new endpoint, for an operation that is null or an array', () => {
    for (const get of [null, []]) {
      const r = cli({ paths: { '/x': { get } } });
      expect(r.status).toBe(2);
      expect(r.stderr).not.toContain('not covered by a tool');
    }
  });

  it('exits 1 (drift) for a document with an endpoint no tool covers', () => {
    const r = cli({ paths: { '/brand-new': { get: {} } } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GET /brand-new');
  });

  describe('against a one-operation manifest over the built catalog', () => {
    const op = 'GET /analytics/summary';
    let script: string;
    let source: string;
    let apiPlatforms: string[];
    const doc = (platforms: string[]) => ({
      openapi: '3.1.0',
      paths: {
        '/analytics/summary': {
          get: {
            parameters: [
              {
                name: 'filter[platform]',
                in: 'query',
                schema: { type: 'string', enum: platforms },
              },
            ],
          },
        },
      },
    });

    beforeAll(() => {
      const binding = CONSTRAINT_BINDINGS.find(
        (b) => b.op === op && b.input === 'query:filter[platform]',
      );
      if (!binding) throw new Error('the summary platform binding is missing');
      const { fields, platform } = catalogFields();
      const toolOnly = new Set(binding.toolOnly ?? []);
      apiPlatforms = platform.enum.filter((v) => !toolOnly.has(v));
      const toolLocal: Record<string, unknown> = {};
      for (const f of fields) {
        if (f.key === `${binding.tool}.${binding.field}`) continue;
        toolLocal[f.key] = f.problems.length
          ? { reason: 'fixture', reviewedTool: f.digest }
          : 'fixture';
      }
      const manifest = {
        COVERAGE: { [op]: binding.tool },
        EXCLUDED: {},
        PENDING_DOCS: {},
        CONSTRAINT_BINDINGS: [binding],
        CONSTRAINT_UNPINNED: {},
        TOOL_LOCAL_FIELDS: toolLocal,
        SERVED_BY: {},
        FIXED_PAYLOADS: [],
      };
      source = Object.entries(manifest)
        .map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`)
        .join('\n');
      script = fixtureTree(source);
    });

    it('exits 0 when the document and the tools agree', () => {
      const r = cli(doc(apiPlatforms), script);
      expect(r.stderr).toContain('check-api-coverage: clean — 1 endpoints');
      expect(r.status).toBe(0);
    });

    it('exits 1, naming the value, when the only fault is constraint drift', () => {
      const r = cli(doc([...apiPlatforms, 'NEW_STORE']), script);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the API accepts values the tool does not: NEW_STORE');
      expect(r.stderr).not.toContain('not covered by a tool');
      expect(r.stderr).not.toContain('no longer in the API document');
    });

    it('exits 3 (internal error), not 1 or 2, when the tool catalog cannot be loaded', () => {
      const r = cli(doc(apiPlatforms), fixtureTree(source, { tools: false }));
      expect(r.stderr).toContain('check-api-coverage: error');
      expect(r.status).toBe(3);
    });

    it('exits 3, not Node’s own 1, when a library does not load', () => {
      const r = cli(doc(apiPlatforms), fixtureTree(source, { brokenLib: true }));
      expect(r.stderr).toContain('check-api-coverage: error');
      expect(r.status).toBe(3);
    });
  });

  describe('artist royalties manifest against the published operation shapes', () => {
    const FLAT = 'GET /artist-royalties/transactions';
    const AR_TOOLS = new Set([
      'query_artist_royalties',
      'manage_artist_expense',
      'commit_artist_expense',
      'download_statement',
    ]);
    const isArtist = (s: string) => s.includes('/artist-royalties/');
    const pick = <T>(rec: Record<string, T>, keep: (k: string, v: T) => boolean) =>
      Object.fromEntries(Object.entries(rec).filter(([k, v]) => keep(k, v)));
    type Doc = {
      paths: Record<string, Record<string, { parameters?: Array<Record<string, unknown>> }>>;
      components: { schemas: Record<string, Record<string, unknown>> };
    } & Record<string, unknown>;
    type Manifest = Record<string, unknown> & {
      EXCLUDED: Record<string, string>;
      TOOL_LOCAL_FIELDS: Record<string, unknown>;
      SERVED_BY: Record<string, { op: string; reviewed: string }>;
    };

    const nullable = (type: string, extra: Record<string, unknown> = {}) => ({
      type: [type, 'null'],
      ...extra,
    });
    const query = (name: string, schema: Record<string, unknown>) => ({
      name,
      in: 'query',
      schema,
    });
    const path = (name: string) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    });
    const page = () => query('page', nullable('integer', { minimum: 1 }));
    const perPage = () => query('per_page', nullable('integer', { minimum: 1, maximum: 1000 }));
    const search = () => query('filter[search]', nullable('string', { maxLength: 255 }));
    const uuid = (name: string) => query(name, nullable('string', { format: 'uuid' }));
    const date = (name: string) => query(name, nullable('string', { format: 'date' }));
    const json = (schema: unknown) => ({
      description: '',
      content: { 'application/json': { schema } },
    });
    const body = (ref: string) => ({
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } },
    });
    const TX_PAGE = { $ref: '#/components/schemas/ArtistTransactionPage' };

    /** The twelve operations as published: parameters, request bodies, and the two list responses. */
    const arDoc = (): Doc => ({
      openapi: '3.1.0',
      paths: {
        '/artist-royalties/accounts': { get: { parameters: [search(), page(), perPage()] } },
        '/artist-royalties/accounts/{account}': { get: { parameters: [path('account')] } },
        '/artist-royalties/expenses': {
          get: {
            parameters: [
              uuid('filter[account_id]'),
              search(),
              date('filter[start_date]'),
              date('filter[end_date]'),
              query(
                'filter[committed_status]',
                nullable('string', { enum: ['committed', 'uncommitted', null] }),
              ),
              page(),
              perPage(),
            ],
          },
          post: { requestBody: { required: true, ...body('StoreArtistExpenseRequest') } },
        },
        '/artist-royalties/expenses/{expense}': {
          get: { parameters: [path('expense')] },
          patch: { parameters: [path('expense')], requestBody: body('UpdateArtistExpenseRequest') },
          delete: { parameters: [path('expense')] },
        },
        '/artist-royalties/statements': {
          get: {
            parameters: [
              uuid('filter[account_id]'),
              query('filter[type]', nullable('string', { enum: ['month', 'quarter', null] })),
              query('filter[period]', nullable('string')),
              search(),
              page(),
              perPage(),
            ],
          },
        },
        '/artist-royalties/accounts/{account}/statements/{period}': {
          get: { parameters: [path('account'), path('period')] },
        },
        '/artist-royalties/accounts/{account}/statements/{period}/pdf': {
          get: { parameters: [path('account'), path('period')] },
        },
        '/artist-royalties/transactions': {
          get: {
            parameters: [
              {
                name: 'account_id',
                in: 'query',
                required: true,
                schema: { type: 'string', format: 'uuid' },
              },
              date('filter[start_date]'),
              date('filter[end_date]'),
              page(),
              perPage(),
            ],
            responses: { '200': json(TX_PAGE) },
          },
        },
        '/artist-royalties/accounts/{account}/statements/periods': {
          get: {
            parameters: [path('account')],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/artist-royalties/accounts/{account}/transactions': {
          get: {
            parameters: [
              path('account'),
              date('filter[start_date]'),
              date('filter[end_date]'),
              page(),
              perPage(),
            ],
            responses: { '200': json(TX_PAGE) },
          },
        },
      },
      components: {
        schemas: {
          StoreArtistExpenseRequest: {
            type: 'object',
            properties: {
              date: { type: 'string', format: 'date-time' },
              category: {
                type: 'string',
                enum: [
                  'Royalty Payment',
                  'Expense',
                  'Adjustment',
                  'Advance',
                  'Mastering',
                  'Marketing',
                ],
              },
              amount: { type: 'number', minimum: -99999999.99, maximum: 99999999.99 },
              account_id: nullable('string', { format: 'uuid' }),
              release_id: nullable('string', { maxLength: 64 }),
              artist_split_percentage: nullable('number', { minimum: 0, maximum: 100 }),
              description: nullable('string', { maxLength: 16000 }),
            },
            required: ['date', 'category', 'amount'],
          },
          UpdateArtistExpenseRequest: {
            type: 'object',
            properties: {
              commit: { type: 'boolean' },
              date: { type: 'string', format: 'date-time' },
              category: { type: 'string' },
              amount: { type: 'number' },
              description: nullable('string', { maxLength: 16000 }),
              artist_split_percentage: nullable('number', { minimum: 0, maximum: 100 }),
              account_id: nullable('string', { format: 'uuid' }),
              release_id: nullable('string', { maxLength: 64 }),
            },
          },
          ArtistTransactionPage: {
            type: 'object',
            properties: { data: { type: 'array', items: { type: 'object' } } },
            required: ['data'],
          },
        },
      },
    });

    const params = (doc: Doc, p: string) =>
      doc.paths[p].get.parameters as Array<Record<string, unknown>>;
    const param = (doc: Doc, p: string, name: string) => {
      const found = params(doc, p).find((x) => x.name === name);
      if (!found) throw new Error(`fixture has no ${name} on ${p}`);
      return found as { schema: Record<string, unknown> };
    };

    let manifest: Manifest;
    const source = (m: Manifest) =>
      Object.entries(m)
        .map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`)
        .join('\n');
    const real = coverage as unknown as Record<string, unknown>;

    beforeAll(() => {
      const { fields } = catalogFields();
      const toolLocal: Record<string, unknown> = pick(
        real.TOOL_LOCAL_FIELDS as Record<string, unknown>,
        (k) => AR_TOOLS.has(k.slice(0, k.indexOf('.'))),
      );
      for (const f of fields) {
        if (AR_TOOLS.has(f.key.slice(0, f.key.indexOf('.')))) continue;
        toolLocal[f.key] = f.problems.length
          ? { reason: 'fixture', reviewedTool: f.digest }
          : 'fixture';
      }
      manifest = {
        COVERAGE: pick(real.COVERAGE as Record<string, string>, (k) => isArtist(k)),
        EXCLUDED: pick(real.EXCLUDED as Record<string, string>, (k) => isArtist(k)),
        PENDING_DOCS: {},
        CONSTRAINT_BINDINGS: (real.CONSTRAINT_BINDINGS as Array<{ op: string }>).filter((b) =>
          isArtist(b.op),
        ),
        CONSTRAINT_UNPINNED: pick(real.CONSTRAINT_UNPINNED as Record<string, unknown>, (k) =>
          isArtist(k),
        ),
        TOOL_LOCAL_FIELDS: toolLocal,
        SERVED_BY: (real.SERVED_BY ?? {}) as Manifest['SERVED_BY'],
        FIXED_PAYLOADS: real.FIXED_PAYLOADS,
      };
    });

    const FIXED_ENTRY = {
      op: 'PATCH /artist-royalties/expenses/{expense}',
      tool: 'commit_artist_expense',
      input: 'body(application/json):commit',
      type: 'boolean',
    };
    const DATE_ENTRY = { ...FIXED_ENTRY, input: 'body(application/json):date', type: 'string' };
    const TOOL_LIST = [...AR_TOOLS].map((name) => ({ name }));
    const updateBody = (doc: Doc) =>
      doc.components.schemas.UpdateArtistExpenseRequest as {
        properties: Record<string, Record<string, unknown>>;
      };

    it('a parameter required on the served route but optional on the flat one fails and changes the digest', () => {
      const before = drift.compareServedBy(arDoc(), real.SERVED_BY, real);
      expect(before.failures).toEqual([]);
      const doc = arDoc();
      (
        param(doc, '/artist-royalties/accounts/{account}/transactions', 'filter[start_date]') as {
          required?: boolean;
        }
      ).required = true;
      const after = drift.compareServedBy(doc, real.SERVED_BY, real);
      expect(after.failures).toContainEqual(
        `served-by ${FLAT}: query:filter[start_date] is optional here and required on GET /artist-royalties/accounts/{account}/transactions`,
      );
      expect(after.digests[FLAT]).not.toBe(before.digests[FLAT]);
    });

    it('a missing SERVED_BY export is a failure', () => {
      expect(drift.compareServedBy(arDoc(), undefined, real).failures).toHaveLength(1);
      expect(drift.compareServedBy(arDoc(), [], real).failures).toHaveLength(1);
    });

    it('the commit payload is drift-checked', () => {
      expect(real.FIXED_PAYLOADS).toEqual([FIXED_ENTRY]);
      expect(drift.compareFixedPayloads(arDoc(), [FIXED_ENTRY], TOOL_LIST).failures).toEqual([]);

      const removed = arDoc();
      const { commit: _commit, ...rest } = updateBody(removed).properties;
      updateBody(removed).properties = rest;
      const r1 = drift.compareFixedPayloads(removed, [FIXED_ENTRY], TOOL_LIST).failures;
      expect(r1).toHaveLength(1);
      expect(r1[0]).toContain('commit');

      const retyped = arDoc();
      updateBody(retyped).properties.commit = { type: 'string' };
      const r2 = drift.compareFixedPayloads(retyped, [FIXED_ENTRY], TOOL_LIST).failures;
      expect(r2).toHaveLength(1);
      expect(r2[0]).toContain('string');

      const r3 = check(removed);
      expect(r3.status).toBe(1);
      expect(r3.stderr).toContain('body(application/json):commit');
    });

    it('a fixed payload entry without a type is a failure', () => {
      const untyped = arDoc();
      updateBody(untyped).properties.commit = {};
      const noType = { op: FIXED_ENTRY.op, tool: FIXED_ENTRY.tool, input: FIXED_ENTRY.input };
      const r1 = drift.compareFixedPayloads(untyped, [noType], TOOL_LIST).failures;
      expect(r1).toHaveLength(1);
      expect(r1[0]).toContain('input and type');

      const noInput = { op: FIXED_ENTRY.op, tool: FIXED_ENTRY.tool, type: FIXED_ENTRY.type };
      const r2 = drift.compareFixedPayloads(arDoc(), [noInput], TOOL_LIST).failures;
      expect(r2).toHaveLength(1);
      expect(r2[0]).toContain('input and type');
    });

    it('the commit payload fails when the body requires a field the tool does not send', () => {
      const doc = arDoc();
      (updateBody(doc) as { required?: string[] }).required = ['commit', 'date'];
      const failures = drift.compareFixedPayloads(doc, [FIXED_ENTRY], TOOL_LIST).failures;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('the API requires date, which the tool does not send');
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the API requires date, which the tool does not send');

      const commitOnly = arDoc();
      (updateBody(commitOnly) as { required?: string[] }).required = ['commit'];
      expect(drift.compareFixedPayloads(commitOnly, [FIXED_ENTRY], TOOL_LIST).failures).toEqual([]);
    });

    const requireOf = (doc: Doc, required: string[]) => {
      (updateBody(doc) as { required?: string[] }).required = required;
    };

    it('a body is checked against every entry its tool has for it', () => {
      const doc = arDoc();
      requireOf(doc, ['commit', 'date']);
      const list = [FIXED_ENTRY, DATE_ENTRY];
      expect(drift.compareFixedPayloads(doc, list, TOOL_LIST).failures).toEqual([]);
    });

    it('a body with two entries is reported once', () => {
      const doc = arDoc();
      requireOf(doc, ['commit', 'date', 'amount']);
      const list = [FIXED_ENTRY, DATE_ENTRY];
      const failures = drift.compareFixedPayloads(doc, list, TOOL_LIST).failures;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('the API requires amount, which the tool does not send');
    });

    it.each([
      {
        name: 'an object property',
        top: 'meta',
        schema: { type: 'object', properties: { note: { type: 'string' } } },
        input: 'body(application/json):meta.note',
      },
      {
        name: "a property of an array's items",
        top: 'lines',
        schema: {
          type: 'array',
          items: { type: 'object', properties: { note: { type: 'string' } } },
        },
        input: 'body(application/json):lines[].note',
      },
    ])(
      'an entry for a nested input sends its top-level property: $name',
      ({ top, schema, input }) => {
        const doc = arDoc();
        updateBody(doc).properties[top] = schema;
        requireOf(doc, ['commit', top]);
        const list = [FIXED_ENTRY, { ...FIXED_ENTRY, input, type: 'string' }];
        expect(drift.compareFixedPayloads(doc, list, TOOL_LIST).failures).toEqual([]);
      },
    );

    it('each tool is held to the body it sends on its own', () => {
      const doc = arDoc();
      requireOf(doc, ['commit', 'date']);
      const list = [FIXED_ENTRY, { ...DATE_ENTRY, tool: 'manage_artist_expense' }];
      const failures = drift.compareFixedPayloads(doc, list, TOOL_LIST).failures;
      expect(failures).toHaveLength(2);
      expect(failures[0]).toContain(
        '(commit_artist_expense): the API requires date, which the tool does not send',
      );
      expect(failures[1]).toContain(
        '(manage_artist_expense): the API requires commit, which the tool does not send',
      );
    });

    it('each operation is held to the body its tool sends to it', () => {
      const doc = arDoc();
      requireOf(doc, ['commit', 'date']);
      const list = [FIXED_ENTRY, { ...DATE_ENTRY, op: 'POST /artist-royalties/expenses' }];
      const failures = drift.compareFixedPayloads(doc, list, TOOL_LIST).failures;
      expect(failures).toHaveLength(2);
      expect(failures[0]).toContain(
        'PATCH /artist-royalties/expenses/{expense} body(application/json) (commit_artist_expense): the API requires date, which the tool does not send',
      );
      expect(failures[1]).toContain(
        'POST /artist-royalties/expenses body(application/json) (commit_artist_expense): the API requires category, amount, which the tool does not send',
      );
    });

    it('a later entry for the same body still has its own type checked', () => {
      const doc = arDoc();
      requireOf(doc, ['commit', 'date']);
      const list = [FIXED_ENTRY, { ...DATE_ENTRY, type: 'boolean' }];
      const failures = drift.compareFixedPayloads(doc, list, TOOL_LIST).failures;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(
        'body(application/json):date (commit_artist_expense): the API types it "string", not boolean',
      );
    });

    it('a fixed payload entry must name a registered tool', () => {
      const unknown = drift.compareFixedPayloads(
        arDoc(),
        [{ ...FIXED_ENTRY, tool: 'no_such_tool' }],
        TOOL_LIST,
      ).failures;
      expect(unknown).toHaveLength(1);
      expect(unknown[0]).toContain('the tool is not registered');

      const noList = drift.compareFixedPayloads(arDoc(), [FIXED_ENTRY]).failures;
      expect(noList).toHaveLength(1);
      expect(noList[0]).toContain('the tool list is not an array');
    });

    it('a parameter of a served-by pair moved from schema to content fails and changes the digest', () => {
      const before = drift.compareServedBy(arDoc(), real.SERVED_BY, real);
      const toContent = (doc: Doc, route: string) => {
        const p = param(doc, route, 'filter[start_date]') as Record<string, unknown>;
        p.content = { 'application/json': { schema: p.schema } };
        Reflect.deleteProperty(p, 'schema');
      };

      const one = arDoc();
      toContent(one, '/artist-royalties/transactions');
      const after = drift.compareServedBy(one, real.SERVED_BY, real);
      expect(
        after.failures.some((f: string) =>
          f.startsWith(
            `served-by ${FLAT}: query:filter[start_date] is sent differently: content ["application/json"] here, null on`,
          ),
        ),
      ).toBe(true);
      expect(after.digests[FLAT]).not.toBe(before.digests[FLAT]);

      const both = arDoc();
      toContent(both, '/artist-royalties/transactions');
      toContent(both, '/artist-royalties/accounts/{account}/transactions');
      const moved = drift.compareServedBy(both, real.SERVED_BY, real);
      expect(moved.failures).toContainEqual(
        `served-by ${FLAT}: the inputs changed since they were reviewed (now ${moved.digests[FLAT]})`,
      );
      expect(moved.digests[FLAT]).not.toBe(before.digests[FLAT]);
      expect(moved.failures.some((f: string) => f.includes('is sent differently'))).toBe(false);
    });

    it('the commit payload fails when the body carries a rule the check does not read', () => {
      const doc = arDoc();
      (updateBody(doc) as { anyOf?: unknown[] }).anyOf = [
        { required: ['amount'] },
        { required: ['date'] },
      ];
      const failures = drift.compareFixedPayloads(doc, [FIXED_ENTRY], TOOL_LIST).failures;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('the request body has anyOf, which this check does not read');
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the request body has anyOf, which this check does not read');
    });

    it.each([
      { keyword: 'oneOf', value: [{ required: ['amount'] }, { required: ['date'] }] },
      { keyword: 'minProperties', value: 2 },
    ])(
      'the commit payload fails when the body carries $keyword, which the check does not read',
      ({ keyword, value }) => {
        const doc = arDoc();
        (updateBody(doc) as Record<string, unknown>)[keyword] = value;
        const failures = drift.compareFixedPayloads(doc, [FIXED_ENTRY], TOOL_LIST).failures;
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(
          `the request body has ${keyword}, which this check does not read`,
        );
      },
    );

    const check = (doc: Doc, m: Manifest = manifest) => cli(doc, fixtureTree(source(m)));

    it('exits 0 and reports 13 endpoints', () => {
      const r = check(arDoc());
      expect(r.stderr).not.toContain('not covered by a tool');
      expect(r.stderr).toContain('check-api-coverage: clean — 13 endpoints');
      expect(r.status).toBe(0);
    });

    it("fails, naming both values, when a list's per_page maximum changes", () => {
      const doc = arDoc();
      param(doc, '/artist-royalties/accounts', 'per_page').schema.maximum = 500;
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        'GET /artist-royalties/accounts query:per_page → query_artist_royalties.per_page: maximum: API 500, tool 1000',
      );
    });

    it('fails, naming the value, when the API gains an expense category', () => {
      const doc = arDoc();
      const store = doc.components.schemas.StoreArtistExpenseRequest as {
        properties: { category: { enum: string[] } };
      };
      store.properties.category.enum.push('Touring');
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('the API accepts values the tool does not: Touring');
    });

    it('reopens the filter[type] exemption when its enum changes', () => {
      const doc = arDoc();
      (param(doc, '/artist-royalties/statements', 'filter[type]').schema.enum as string[]).push(
        'year',
      );
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        'exemption GET /artist-royalties/statements query:filter[type]: the API constraint changed since it was reviewed',
      );
    });

    it('fails when a required artist tool-local entry is missing', () => {
      const { 'query_artist_royalties.view': _, ...rest } = manifest.TOOL_LOCAL_FIELDS;
      const r = check(arDoc(), { ...manifest, TOOL_LOCAL_FIELDS: rest });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        'query_artist_royalties.view: constrained tool field has no binding, exemption or tool-local entry',
      );
    });

    it('fails when the flat transactions route gains an input the served route does not take', () => {
      const doc = arDoc();
      params(doc, '/artist-royalties/transactions').push(
        query('filter[category]', nullable('string')),
      );
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        `served-by ${FLAT}: query:filter[category] is an input of ${FLAT} that GET /artist-royalties/accounts/{account}/transactions does not take`,
      );
    });

    it("fails when the flat route's per_page limit or its response schema differs", () => {
      const limit = arDoc();
      param(limit, '/artist-royalties/transactions', 'per_page').schema.maximum = 100;
      const r1 = check(limit);
      expect(r1.status).toBe(1);
      expect(r1.stderr).toContain(`served-by ${FLAT}: query:per_page differs`);

      const response = arDoc();
      (response.paths['/artist-royalties/transactions'].get as Record<string, unknown>).responses =
        { '200': json({ type: 'object', properties: { data: { type: 'array' } } }) };
      const r2 = check(response);
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain(
        `served-by ${FLAT}: the 200 application/json response schemas differ`,
      );
    });

    it('fails when BOTH routes gain the same filter', () => {
      const doc = arDoc();
      for (const p of [
        '/artist-royalties/transactions',
        '/artist-royalties/accounts/{account}/transactions',
      ]) {
        params(doc, p).push(query('filter[type]', { type: 'string' }));
      }
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`served-by ${FLAT}: the inputs changed since they were reviewed`);
    });

    it("fails when the flat route's account_id changes type", () => {
      const doc = arDoc();
      param(doc, '/artist-royalties/transactions', 'account_id').schema = { type: 'integer' };
      const r = check(doc);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`served-by ${FLAT}: the inputs changed since they were reviewed`);
    });

    it('fails when a SERVED_BY key is not excluded or its target is not covered', () => {
      const { [FLAT]: _, ...excluded } = manifest.EXCLUDED;
      const r1 = check(arDoc(), { ...manifest, EXCLUDED: excluded });
      expect(r1.status).toBe(1);
      expect(r1.stderr).toContain(`served-by ${FLAT}: is not in EXCLUDED`);

      const elsewhere = {
        [FLAT]: { ...manifest.SERVED_BY[FLAT], op: 'GET /artist-royalties/elsewhere' },
      };
      const r2 = check(arDoc(), { ...manifest, SERVED_BY: elsewhere });
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain(
        `served-by ${FLAT}: its target GET /artist-royalties/elsewhere is not in COVERAGE`,
      );
    });
  });
});

// ── the scheduled job's shell helpers ──────────────────────────────────────

describe('scheduled drift job helpers', () => {
  const sh = (script: string, args: string[]) =>
    spawnSync('bash', [join(ROOT, 'scripts/ci', script), ...args], { encoding: 'utf8' });
  const log = (text: string | Buffer) => {
    const p = join(dir, `log-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(p, text);
    return p;
  };
  const outcome = (rc: string, text: string) =>
    /^outcome=(.*)$/m.exec(sh('classify-drift-log.sh', [rc, log(text)]).stdout)?.[1];

  const DRIFT = [
    'check-api-coverage: declared tool limit (not drift-checked): x',
    'check-api-coverage: FAILED — constraint drift (packages/mcp/src/coverage.ts):',
    '  GET /a query:b: the API accepts values the tool does not: z',
    '',
  ].join('\n');
  const CRASH = [
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@modelcontextprotocol/sdk'",
    '    at finalizeResolution (node:internal/modules/esm/resolve:283:11)',
    '',
  ].join('\n');

  it('classifies drift, a crash with exit 1, an unreadable document and a clean run', () => {
    expect(outcome('1', DRIFT)).toBe('drift');
    expect(outcome('1', CRASH)).toBe('internal');
    expect(outcome('3', CRASH)).toBe('internal');
    expect(outcome('2', CRASH)).toBe('unavailable');
    expect(outcome('0', 'check-api-coverage: clean — 1 endpoints\n')).toBe('clean');
  });

  it('gives drift a digest of its failure lines', () => {
    const r = sh('classify-drift-log.sh', ['1', log(DRIFT)]);
    expect(r.stdout).toMatch(/^digest=[0-9a-f]{12}$/m);
  });

  it('sizes the fence past the longest backtick run, even in a log with a NUL byte', () => {
    const fence = (text: string | Buffer) => sh('log-fence.sh', [log(text)]).stdout.trim();
    expect(fence('no backticks\n')).toBe('```');
    expect(fence('a ````` b\n')).toBe('``````');
    expect(fence(Buffer.from('a\u0000b\n````\nc\n'))).toBe('`````');
  });
});
