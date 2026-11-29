import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script without type declarations.
import * as drift from '../../../../scripts/lib/constraint-drift.mjs';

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
    toolLimits: { minItems: 'one or more', maxItems: 'every section' },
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
  toolLocal?: Record<string, string>;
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
      bindings: [{ ...BINDINGS[0], toolLimits: { minItems: 'one or more' } }, ...BINDINGS.slice(1)],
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

// ── forms the extractor must read, or refuse ────────────────────────────────

const { operationInputs, toolShapeDigest } = drift as {
  operationInputs: (spec: unknown, found: unknown) => Map<string, unknown>;
  toolShapeDigest: (inputSchema: unknown, field: string) => string;
};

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
    const declaredItems = { ...idsBinding, toolLimits: { items: 'ids are positive' } };
    const ok = run({
      spec: s,
      props: { ...TOOL_PROPS, ids },
      bindings: [...BINDINGS, declaredItems],
    });
    expect(ok.failures).toEqual([]);
    expect(ok.declared.join('\n')).toContain('get_analytics.ids item bounds (ids are positive)');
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
    const local = run({
      props: { ...TOOL_PROPS, ref: union },
      toolLocal: { 'get_analytics.ref': 'validated locally' },
    });
    expect(local.failures).toEqual([]);
    expect(local.declared.join('\n')).toContain('get_analytics.ref');
    const unlisted = run({ props: { ...TOOL_PROPS, ref: union } });
    expect(unlisted.failures.join('\n')).toContain(
      'get_analytics.ref: tool schema: unsupported form',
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

// ── the CLI entry point: exit status ────────────────────────────────────────

const ROOT = resolve(__dirname, '../../../..');
const SCRIPT = join(ROOT, 'scripts/check-api-coverage.mjs');
const BUILT = existsSync(join(ROOT, 'packages/mcp/dist/coverage.js'));
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lg-drift-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function cli(doc: unknown) {
  const p = join(dir, `doc-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, OPENAPI_FIXTURE: p },
    encoding: 'utf8',
  });
}

describe.skipIf(!BUILT)('check-api-coverage exit status (built catalog)', () => {
  it('exits 2 (sample unavailable) for a document with no paths or unreadable JSON', () => {
    expect(cli({ paths: {} }).status).toBe(2);
    expect(cli('{ not json').status).toBe(2);
  });

  it('exits 2, not a false drift report, for a malformed paths map', () => {
    expect(cli({ paths: ['bad'] }).status).toBe(2);
    expect(cli({ paths: { '/x': 'not an object' } }).status).toBe(2);
  });

  it('exits 1 (drift) for a document with an endpoint no tool covers', () => {
    const r = cli({ paths: { '/brand-new': { get: {} } } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GET /brand-new');
  });
});
