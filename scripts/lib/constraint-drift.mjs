/**
 * Constraint drift between the public API document and the built tool schemas.
 *
 * Pure: no I/O. `compareConstraints` takes the API document, the tools' JSON
 * input schemas, the coverage manifest and the constraint manifest, and returns
 * what it compared and every failure it found.
 *
 * A "constraint" is `enum` (on a value, or on an array's items), `minimum` /
 * `maximum` (and their exclusive forms for non-integers) and `minItems` /
 * `maxItems`. String constraints (length, pattern, format) are out of scope.
 * A constrained form this module cannot compare (a multi-branch union holding a
 * constraint, bounds on array items, an enum of whole arrays) is reported as a
 * failure, never skipped.
 *
 * An input is named `<in>:<name>` for a parameter (`query:metrics[]`,
 * `path:release`, `query:filter[status]` for a deepObject member) and
 * `body(<media type>):<property path>` for a request-body property
 * (`body(application/json):type`, `body(multipart/form-data):files[].type`,
 * `body(application/json):$` for the body root).
 */

import { createHash } from 'node:crypto';

export const CONSTRAINT_KEYS = [
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
];
const TOOL_UPPER_KEYS = ['enum', 'maximum', 'exclusiveMaximum', 'maxItems'];
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const LOWER = ['minimum', 'exclusiveMinimum', 'minItems'];
const UPPER = ['maximum', 'exclusiveMaximum', 'maxItems'];
const ANNOTATIONS = new Set(['description', 'title', 'examples', 'example', '$schema']);

// ── schema helpers ──────────────────────────────────────────────────────────

function lookup(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  let target = root;
  for (const part of ref.slice(2).split('/')) {
    target = target?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  if (target === undefined) throw new Error(`unresolved $ref ${ref}`);
  return target;
}

/**
 * Follow `$ref`. Keywords beside a `$ref` (allowed in OpenAPI 3.1) apply as
 * well as the target, so they are intersected with it.
 */
function deref(root, node, seen = new Set()) {
  if (!node || typeof node !== 'object' || typeof node.$ref !== 'string') return node;
  if (seen.has(node.$ref)) throw new Error(`circular $ref ${node.$ref}`);
  seen.add(node.$ref);
  const { $ref, ...siblings } = node;
  const target = deref(root, lookup(root, $ref), seen);
  const constraining = Object.keys(siblings).filter((k) => !ANNOTATIONS.has(k));
  return constraining.length ? { allOf: [target, siblings] } : target;
}

/**
 * Follow a `$ref` to a parameter or request-body object. These are not
 * schemas: siblings such as `summary` describe the reference and must not turn
 * the object into an `allOf` (which would lose its `name`, `in` or `content`).
 */
function follow(root, node, seen = new Set()) {
  let cur = node;
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') {
    if (seen.has(cur.$ref)) throw new Error(`circular $ref ${cur.$ref}`);
    seen.add(cur.$ref);
    cur = lookup(root, cur.$ref);
  }
  return cur;
}

/**
 * Merge `allOf` branches as an intersection, independent of branch order:
 * enums are intersected, the tightest bound wins, and a property named in more
 * than one branch is intersected too. An empty enum intersection is kept as
 * `enum: []` and reported by `constraintsOf`.
 */
function mergeAllOf(root, s, stack) {
  const { allOf, ...merged } = s;
  for (const part of allOf) {
    const r = resolveSchema(root, part, stack) ?? {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'properties') {
        const props = { ...(merged.properties ?? {}) };
        for (const [name, schema] of Object.entries(v)) {
          props[name] = name in props ? { allOf: [props[name], schema] } : schema;
        }
        merged.properties = props;
      } else if (k === 'required') merged.required = [...(merged.required ?? []), ...v];
      else if (k === 'enum' && Array.isArray(v)) {
        merged.enum = Array.isArray(merged.enum)
          ? merged.enum.filter((x) => v.some((y) => JSON.stringify(y) === JSON.stringify(x)))
          : [...v];
      } else if (LOWER.includes(k) && typeof v === 'number') {
        merged[k] = typeof merged[k] === 'number' ? Math.max(merged[k], v) : v;
      } else if (UPPER.includes(k) && typeof v === 'number') {
        merged[k] = typeof merged[k] === 'number' ? Math.min(merged[k], v) : v;
      } else if (k === 'items' && merged.items !== undefined) {
        merged.items = { allOf: [merged.items, v] };
      } else if (!(k in merged)) merged[k] = v;
    }
  }
  return merged;
}

/**
 * Resolve `$ref`, intersect `allOf`, and unwrap a single non-null `anyOf` /
 * `oneOf` branch. `stack` holds the schemas on the current path; a schema that
 * refers back to one of them resolves to an empty schema (a recursive shape is
 * walked once, not forever).
 */
export function resolveSchema(root, node, stack = new Set()) {
  if (!node || typeof node !== 'object') return node;
  if (stack.has(node)) return {};
  const inner = new Set(stack).add(node);
  let s = deref(root, node);
  if (!s || typeof s !== 'object') return s;
  if (Array.isArray(s.allOf)) s = mergeAllOf(root, s, inner);
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[key])) {
      const branches = s[key]
        .map((b) => resolveSchema(root, b, inner))
        .filter((b) => b?.type !== 'null');
      if (branches.length === 1) {
        const { [key]: _, ...rest } = s;
        s = { ...branches[0], ...rest };
      }
    }
  }
  return s;
}

function isInteger(s) {
  return s?.type === 'integer' || (Array.isArray(s?.type) && s.type.includes('integer'));
}

/** True when a schema, or anything nested in it, carries a constraint. */
function holdsConstraint(root, node, stack = new Set()) {
  if (!node || typeof node !== 'object' || stack.has(node)) return false;
  const inner = new Set(stack).add(node);
  const s = resolveSchema(root, node, stack);
  if (!s || typeof s !== 'object') return false;
  if (
    Array.isArray(s.enum) ||
    [...LOWER, ...UPPER].some((k) => typeof s[k] === 'number' || s[k] === true)
  ) {
    return true;
  }
  const children = [
    ...Object.values(s.properties ?? {}),
    ...(s.items ? [s.items] : []),
    ...(s.anyOf ?? []),
    ...(s.oneOf ?? []),
    ...(s.additionalProperties && typeof s.additionalProperties === 'object'
      ? [s.additionalProperties]
      : []),
  ];
  return children.some((c) => holdsConstraint(root, c, inner));
}

/** Canonical form of one enum value: its JSON text, so `1` and `"1"` differ. */
const canon = (v) => JSON.stringify(v);
/** Display form: a string enum value without its quotes. */
const show = (c) => {
  const v = JSON.parse(c);
  return typeof v === 'string' ? v : c;
};

/** The effective bound from an inclusive and an exclusive keyword. */
function effectiveBound(s, inclusive, exclusive, int, lower) {
  const candidates = [];
  if (typeof s[inclusive] === 'number') {
    const boolExclusive = s[exclusive] === true;
    candidates.push({ value: s[inclusive], exclusive: boolExclusive });
  }
  if (typeof s[exclusive] === 'number') candidates.push({ value: s[exclusive], exclusive: true });
  if (candidates.length === 0) return undefined;
  if (int) {
    // Integers: every bound becomes inclusive, and the tightest wins.
    const values = candidates.map((c) => (c.exclusive ? c.value + (lower ? 1 : -1) : c.value));
    return { key: inclusive, value: lower ? Math.max(...values) : Math.min(...values) };
  }
  // Non-integers: the tightest bound wins; an exclusive bound beats an equal inclusive one.
  candidates.sort((a, b) =>
    a.value === b.value ? (a.exclusive ? -1 : 1) : lower ? b.value - a.value : a.value - b.value,
  );
  const best = candidates[0];
  return { key: best.exclusive ? exclusive : inclusive, value: best.value };
}

/**
 * The constraints a resolved schema carries. Integer exclusive bounds are
 * normalised to inclusive ones (`exclusiveMinimum: 0` → `minimum: 1`), in both
 * the numeric (2020-12) and the boolean (draft-4 / OpenAPI 3.0) forms.
 * Enum values are kept in canonical JSON form. Returns `{ constraints, problems }`.
 */
export function constraintsOf(root, node) {
  const out = {};
  const problems = [];
  const s = resolveSchema(root, node);
  if (!s || typeof s !== 'object') return { constraints: out, problems };
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[key]) && s[key].some((b) => holdsConstraint(root, b))) {
      problems.push(`unsupported form: a constraint inside a multi-branch ${key}`);
    }
  }
  const items = s.items !== undefined ? resolveSchema(root, s.items) : undefined;

  let own = Array.isArray(s.enum) ? s.enum : undefined;
  if (own?.some((v) => v !== null && typeof v === 'object')) {
    problems.push('unsupported form: an enum of whole arrays or objects');
    own = undefined;
  }
  const inner = Array.isArray(items?.enum) ? items.enum : undefined;
  if (own && inner && !sameSet(own.map(canon), inner.map(canon))) {
    problems.push('the array and its items carry different enums');
  }
  const values = inner ?? own;
  if (values) {
    if (values.length === 0) problems.push('the enum is empty (an allOf with no common value)');
    out.enum = [...new Set(values.map(canon))].sort();
  }

  if (
    s.additionalProperties &&
    typeof s.additionalProperties === 'object' &&
    holdsConstraint(root, s.additionalProperties)
  ) {
    problems.push('unsupported form: a constraint under additionalProperties');
  }
  if (items && typeof items === 'object') {
    if ([...LOWER, ...UPPER].some((k) => typeof items[k] === 'number' || items[k] === true)) {
      problems.push('unsupported form: numeric bounds on array items');
    }
    for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(items[key]) && items[key].some((b) => holdsConstraint(root, b))) {
        problems.push(`unsupported form: a constraint inside a multi-branch ${key} in array items`);
      }
    }
    if (items.type === 'array' || items.items !== undefined) {
      if (holdsConstraint(root, items.items)) {
        problems.push('unsupported form: a constraint inside nested arrays');
      }
    }
  }

  const numeric = s.type === 'array' || items ? undefined : s;
  if (numeric) {
    const int = isInteger(numeric);
    const low = effectiveBound(numeric, 'minimum', 'exclusiveMinimum', int, true);
    const high = effectiveBound(numeric, 'maximum', 'exclusiveMaximum', int, false);
    if (low) out[low.key] = low.value;
    if (high) out[high.key] = high.value;
  }
  if (typeof s.minItems === 'number') out.minItems = s.minItems;
  if (typeof s.maxItems === 'number') out.maxItems = s.maxItems;
  return { constraints: out, problems };
}

function sameSet(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((v) => sb.has(v));
}

function hasAny(c) {
  return Object.keys(c).length > 0;
}

// ── API document side ───────────────────────────────────────────────────────

/** Find an operation (`'GET /path'`) in the document. */
export function findOperation(spec, op) {
  const space = op.indexOf(' ');
  const method = op.slice(0, space).toLowerCase();
  const path = op.slice(space + 1);
  const item = spec.paths?.[path];
  if (!item || typeof item !== 'object' || !HTTP_METHODS.has(method)) return undefined;
  const operation = item[method];
  return operation && typeof operation === 'object' ? { item, operation } : undefined;
}

/**
 * Walk a schema, recording every reachable property under `name(prefix)`.
 * `join(prefix, key)` builds a child name; array items use `prefix[]`.
 */
function walkSchema(root, schema, prefix, record, join, stack = new Set()) {
  if (!schema || typeof schema !== 'object' || stack.has(schema)) return;
  const inner = new Set(stack).add(schema);
  const s = resolveSchema(root, schema, stack);
  if (!s || typeof s !== 'object') return;
  record(prefix, s);
  for (const [k, v] of Object.entries(s.properties ?? {})) {
    walkSchema(root, v, join(prefix, k), record, join, inner);
  }
  if (s.items) {
    const items = resolveSchema(root, s.items, inner);
    for (const [k, v] of Object.entries(items?.properties ?? {})) {
      walkSchema(root, v, join(`${prefix}[]`, k), record, join, inner);
    }
  }
}

/** Every input of an operation: Map<inputName, schema>. */
export function operationInputs(spec, found) {
  const out = new Map();
  // Operation-level parameters override path-item ones with the same name and location.
  const params = new Map();
  for (const p of [...(found.item.parameters ?? []), ...(found.operation.parameters ?? [])]) {
    const param = follow(spec, p);
    // A parameter that cannot be named cannot be accounted for: refuse it, never skip it.
    if (!param?.name || !param.in) throw new Error('a parameter has no name or in');
    params.set(`${param.in}:${param.name}`, param);
  }
  for (const [key, param] of params) {
    const contentSchema = Object.values(param.content ?? {}).find((m) => m?.schema)?.schema;
    const schema = param.schema ?? contentSchema ?? {};
    const deep = param.style === 'deepObject';
    walkSchema(
      spec,
      schema,
      key,
      (name, s) => out.set(name, s),
      (prefix, k) => (deep ? `${prefix}[${k}]` : `${prefix}.${k}`),
    );
    if (!out.has(key)) out.set(key, schema);
  }
  const body = found.operation.requestBody ? follow(spec, found.operation.requestBody) : undefined;
  for (const [mediaType, media] of Object.entries(body?.content ?? {})) {
    if (!media?.schema) continue;
    const base = `body(${mediaType}):`;
    walkSchema(
      spec,
      media.schema,
      '',
      (name, s) => out.set(`${base}${name === '' ? '$' : name}`, s),
      (prefix, k) => (prefix === '' ? k : prefix === '[]' ? `[].${k}` : `${prefix}.${k}`),
    );
  }
  return out;
}

// ── tool side ───────────────────────────────────────────────────────────────

/** Resolve a tool field path (`metrics`, `filters.status`, `files[].type`) in its input schema. */
export function toolField(inputSchema, field) {
  let cur = resolveSchema(inputSchema, inputSchema);
  for (const part of field.split('.')) {
    const isItems = part.endsWith('[]');
    const name = isItems ? part.slice(0, -2) : part;
    if (name) {
      cur = cur?.properties?.[name];
      if (cur === undefined) return undefined;
      cur = resolveSchema(inputSchema, cur);
    }
    if (isItems) {
      if (!cur?.items) return undefined;
      cur = resolveSchema(inputSchema, cur.items);
    }
  }
  return cur;
}

/**
 * Every tool field carrying an upper bound or an enum, and every tool field in
 * a form `constraintsOf` cannot compare: Array<{ tool, field, problems }>.
 */
export function toolConstrainedFields(tools) {
  const out = [];
  for (const t of tools) {
    walkSchema(
      t.inputSchema,
      t.inputSchema,
      '',
      (path, s) => {
        if (!path) return;
        const { constraints, problems } = constraintsOf(t.inputSchema, s);
        if (problems.length || TOOL_UPPER_KEYS.some((k) => k in constraints)) {
          out.push({ tool: t.name, field: path, problems });
        }
      },
      (prefix, k) => (prefix === '' ? k : prefix === '[]' ? `[].${k}` : `${prefix}.${k}`),
    );
  }
  return out;
}

/**
 * A digest of a tool field's whole schema shape (annotations removed, keys
 * sorted), so any tool-side change, nested ones included, reopens the review
 * of a forwarded exemption.
 */
export function toolShapeDigest(inputSchema, field) {
  // `inMap` marks a `properties` map: its keys are field names (a field may be
  // called `title` or `description`), so they are kept, not stripped.
  const strip = (v, stack = new Set(), inMap = false) => {
    if (Array.isArray(v)) return v.map((x) => strip(x, stack));
    if (!v || typeof v !== 'object') return v;
    if (stack.has(v)) return '[cycle]';
    const inner = new Set(stack).add(v);
    const o = {};
    for (const k of Object.keys(v).sort()) {
      if (!inMap && ANNOTATIONS.has(k)) continue;
      o[k] = strip(v[k], inner, !inMap && (k === 'properties' || k === 'patternProperties'));
    }
    return o;
  };
  const schema = toolField(inputSchema, field);
  return digestOf(strip(schema ?? null));
}

// ── comparison ──────────────────────────────────────────────────────────────

/**
 * @param {object} spec        the API document
 * @param {Array<{name: string, inputSchema: object}>} tools
 * @param {{ COVERAGE: Record<string,string>, PENDING_DOCS?: Record<string,string> }} coverage
 * @param {{ bindings: object[], unpinned: Record<string, object>, toolLocal: Record<string,string> }} manifest
 */
export function compareConstraints(spec, tools, coverage, manifest) {
  const failures = [];
  const declared = [];
  const unaccounted = [];
  const exemptionDigests = {};
  let compared = 0;
  let exempted = 0;
  const fail = (where, msg) => failures.push(`${where}: ${msg}`);
  // A schema this module cannot read is drift to look at, not a reason to stop:
  // it is reported against its input and the comparison carries on.
  const guard = (where, fn) => {
    try {
      return fn();
    } catch (err) {
      fail(where, `could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  if (
    !spec ||
    typeof spec.paths !== 'object' ||
    spec.paths === null ||
    Array.isArray(spec.paths) ||
    Object.keys(spec.paths).length === 0
  ) {
    return {
      compared,
      exempted,
      declared,
      unaccounted,
      exemptionDigests: {},
      failures: ['the API document has no paths'],
    };
  }
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const pending = coverage.PENDING_DOCS ?? {};
  const bindings = manifest.bindings ?? [];
  const unpinned = manifest.unpinned ?? {};
  const toolLocal = manifest.toolLocal ?? {};
  const accountedInputs = new Set();
  const accountedFields = new Set();
  // Tool fields whose schema problems a binding or exemption already reported.
  const reportedFields = new Set();

  const docInput = (op, input, where) => {
    if (op in pending) {
      // Pending operations are never compared: binding one would let it pass
      // while absent and again if it disappears after being published.
      fail(where, `operation ${op} is pending documentation and cannot be bound or exempted`);
      return {};
    }
    const found = findOperation(spec, op);
    if (!found) {
      fail(where, `operation ${op} is not in the API document`);
      return {};
    }
    const inputs = guard(where, () => operationInputs(spec, found));
    if (!inputs) return {};
    const schema = inputs.get(input);
    if (schema === undefined) {
      fail(where, `input ${input} is not in the API document`);
      return {};
    }
    const result = guard(where, () => constraintsOf(spec, schema));
    if (!result) return {};
    for (const p of result.problems) fail(where, `API document: ${p}`);
    return { constraints: result.constraints };
  };

  const resolveTool = (op, tool, field, where) => {
    if (coverage.COVERAGE[op] !== tool) {
      fail(
        where,
        `names tool ${tool}, but ${op} is covered by ${coverage.COVERAGE[op] ?? 'nothing'}`,
      );
      return undefined;
    }
    const t = toolByName.get(tool);
    if (!t) {
      fail(where, `tool ${tool} is not in the built catalog`);
      return undefined;
    }
    const schema = guard(where, () => toolField(t.inputSchema, field));
    if (schema === undefined) {
      fail(where, `tool field ${tool}.${field} does not exist`);
      return undefined;
    }
    const result = guard(where, () => constraintsOf(t.inputSchema, schema));
    if (!result) return undefined;
    // Problems are returned, not failed here: a binding may declare item-level
    // bounds the tool applies on its own (toolLimits.items).
    return {
      constraints: result.constraints,
      inputSchema: t.inputSchema,
      problems: result.problems,
    };
  };
  const ITEM_BOUNDS = 'unsupported form: numeric bounds on array items';

  // 1. Bindings.
  for (const b of bindings) {
    const where = `${b.op} ${b.input} → ${b.tool}.${b.field}`;
    accountedInputs.add(`${b.op} ${b.input}`);
    accountedFields.add(`${b.tool}.${b.field}`);
    const expect = new Set(b.expect ?? []);
    if (expect.size === 0) fail(where, 'binding expects no constraint');
    for (const k of expect) {
      if (!CONSTRAINT_KEYS.includes(k)) fail(where, `unknown constraint ${k}`);
    }
    const inputName = b.input.slice(b.input.indexOf(':') + 1);
    if (b.wire !== inputName) {
      fail(where, `wire key ${b.wire ?? '(none)'} does not match the API input ${inputName}`);
    }
    const doc = docInput(b.op, b.input, where);
    if (!doc.constraints) continue;
    const resolved = resolveTool(b.op, b.tool, b.field, where);
    if (!resolved) continue;
    const tool = resolved.constraints;
    const toolLimits = b.toolLimits ?? {};
    reportedFields.add(`${b.tool}.${b.field}`);
    for (const p of resolved.problems) {
      if (p === ITEM_BOUNDS && 'items' in toolLimits) {
        declared.push(`${b.tool}.${b.field} item bounds (${toolLimits.items})`);
      } else {
        fail(where, `tool schema: ${p}`);
      }
    }
    if ('items' in toolLimits && !resolved.problems.includes(ITEM_BOUNDS)) {
      fail(where, 'declared tool limit items, but the tool sets no bounds on array items');
    }

    for (const k of expect) {
      if (!(k in doc.constraints)) fail(where, `expected ${k} is missing from the API document`);
      if (!(k in tool)) fail(where, `expected ${k} is missing from the tool schema`);
    }
    for (const k of Object.keys(doc.constraints)) {
      if (!expect.has(k)) fail(where, `the API document now carries ${k}; add it to expect`);
    }
    for (const k of Object.keys(tool)) {
      if (expect.has(k)) continue;
      if (k in doc.constraints) continue; // already failed above as a document-side gain
      if (k in toolLimits) {
        declared.push(`${b.tool}.${b.field} ${k}=${fmt(tool[k])} (${toolLimits[k]})`);
      } else {
        fail(where, `the tool sets ${k} with no API counterpart and no declaration`);
      }
    }
    for (const k of Object.keys(toolLimits)) {
      if (k !== 'items' && !(k in tool)) {
        fail(where, `declared tool limit ${k} is not set on the tool`);
      }
    }

    if (expect.has('enum') && doc.constraints.enum && tool.enum) {
      const toolOnly = new Set((b.toolOnly ?? []).map(canon));
      for (const v of toolOnly) {
        if (doc.constraints.enum.includes(v)) {
          fail(where, `toolOnly value ${show(v)} is now in the API enum; remove it from toolOnly`);
        }
        if (!tool.enum.includes(v)) {
          fail(where, `toolOnly value ${show(v)} is no longer offered by the tool`);
        }
      }
      const t = tool.enum.filter((v) => !toolOnly.has(v));
      const missing = doc.constraints.enum.filter((v) => !t.includes(v));
      const extra = t.filter((v) => !doc.constraints.enum.includes(v));
      if (missing.length) {
        fail(where, `the API accepts values the tool does not: ${missing.map(show).join(', ')}`);
      }
      if (extra.length) {
        fail(
          where,
          `the tool offers values the API does not accept: ${extra.map(show).join(', ')}`,
        );
      }
    }
    for (const k of CONSTRAINT_KEYS) {
      if (k === 'enum') continue;
      if (expect.has(k) && k in doc.constraints && k in tool && doc.constraints[k] !== tool[k]) {
        fail(where, `${k}: API ${doc.constraints[k]}, tool ${tool[k]}`);
      }
    }
    compared++;
  }

  // 2. Exemptions: an input the tool deliberately does not pin. The API
  // constraint and the tool field's whole schema shape are pinned as reviewed;
  // a change on either side reopens the review.
  for (const [key, e] of Object.entries(unpinned)) {
    const space = key.indexOf(' ', key.indexOf(' ') + 1);
    const op = key.slice(0, space);
    const input = key.slice(space + 1);
    const where = `exemption ${key}`;
    accountedInputs.add(key);
    if (!e.reason) fail(where, 'has no reason');
    if (e.mode !== 'forwarded' && e.mode !== 'not-sent') fail(where, `unknown mode ${e.mode}`);
    const doc = docInput(op, input, where);
    if (!doc.constraints) continue;
    const current = { reviewed: constraintDigest(doc.constraints) };
    let ok = true;
    if (e.mode === 'forwarded') {
      if (!e.field) {
        fail(where, 'a forwarded exemption must name its tool field');
        continue;
      }
      const resolved = resolveTool(op, e.tool, e.field, where);
      if (resolved === undefined) continue;
      accountedFields.add(`${e.tool}.${e.field}`);
      reportedFields.add(`${e.tool}.${e.field}`);
      for (const p of resolved.problems) fail(where, `tool schema: ${p}`);
      current.reviewedTool = toolShapeDigest(resolved.inputSchema, e.field);
      if (e.reviewedTool !== current.reviewedTool) {
        ok = false;
        fail(
          where,
          `the tool field changed since it was reviewed: reviewedTool is now ${current.reviewedTool} ${summarise(resolved.constraints)}`,
        );
      }
    } else {
      if (e.field) fail(where, 'a not-sent exemption names no tool field');
      if (coverage.COVERAGE[op] !== e.tool) {
        fail(
          where,
          `names tool ${e.tool}, but ${op} is covered by ${coverage.COVERAGE[op] ?? 'nothing'}`,
        );
        continue;
      }
    }
    exemptionDigests[key] = current;
    if (e.reviewed !== current.reviewed) {
      ok = false;
      fail(
        where,
        `the API constraint changed since it was reviewed: reviewed is now ${current.reviewed} ${summarise(doc.constraints)}`,
      );
    }
    if (ok) exempted++;
  }

  // 3. Tool-local fields.
  for (const [key, reason] of Object.entries(toolLocal)) {
    const dot = key.indexOf('.');
    const tool = toolByName.get(key.slice(0, dot));
    const where = `tool-local ${key}`;
    if (!reason) fail(where, 'has no reason');
    if (!tool) {
      fail(where, 'tool is not in the built catalog');
      continue;
    }
    const schema = toolField(tool.inputSchema, key.slice(dot + 1));
    if (schema === undefined) fail(where, 'field does not exist');
    if (accountedFields.has(key)) fail(where, 'is also bound or exempted; remove one');
    accountedFields.add(key);
  }

  // 4. Discovery, API document side: every constrained input of every covered operation.
  for (const op of Object.keys(coverage.COVERAGE)) {
    const found = findOperation(spec, op);
    if (!found) continue;
    const inputs = guard(op, () => operationInputs(spec, found));
    if (!inputs) continue;
    for (const [input, schema] of inputs) {
      const where = `${op} ${input}`;
      const result = guard(where, () => constraintsOf(spec, schema));
      if (!result) continue;
      if (!accountedInputs.has(where)) {
        for (const p of result.problems) fail(where, `API document: ${p}`);
      }
      if (hasAny(result.constraints) && !accountedInputs.has(where)) {
        unaccounted.push({
          key: where,
          tool: coverage.COVERAGE[op],
          reviewed: constraintDigest(result.constraints),
          constraints: summarise(result.constraints),
        });
        fail(
          where,
          `constrained input (${Object.keys(result.constraints).join(', ')}) has no binding or exemption`,
        );
      }
    }
  }

  // 5. Discovery, tool side: every tool field with an upper bound or enum, or
  // in a form that cannot be compared.
  for (const { tool, field, problems } of guard('tool catalog', () =>
    toolConstrainedFields(tools),
  ) ?? []) {
    const key = `${tool}.${field}`;
    for (const p of problems) {
      // A tool-local field owns its validation; an uncomparable shape there is
      // listed with the entry's reason, not failed. Bound fields report their
      // problems through the binding above.
      if (key in toolLocal) declared.push(`${key} ${p} (tool-local: ${toolLocal[key]})`);
      else if (!reportedFields.has(key)) fail(key, `tool schema: ${p}`);
    }
    if (!accountedFields.has(key)) {
      fail(
        `${tool}.${field}`,
        'constrained tool field has no binding, exemption or tool-local entry',
      );
    }
  }

  if (compared === 0) failures.push('no binding was compared');
  return { compared, exempted, declared, unaccounted, exemptionDigests, failures };
}

function digestOf(value) {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)}`;
}

/**
 * A short, stable digest of a constraint set: sha256 over its canonical JSON
 * (keys sorted; enum values in canonical JSON form, de-duplicated and sorted,
 * so `1` and `"1"` differ). An exemption pins the digest it was reviewed
 * against, so a change reopens the review without storing every enum value in
 * the manifest.
 */
export function constraintDigest(c) {
  const n = {};
  for (const k of Object.keys(c).sort()) {
    n[k] = k === 'enum' ? [...new Set(c[k])].sort() : c[k];
  }
  return digestOf(n);
}

function summarise(c) {
  const parts = Object.keys(c)
    .sort()
    .map((k) => {
      if (k !== 'enum') return `${k}=${c[k]}`;
      const v = c[k].map(show);
      return `enum(${v.length})=[${v.slice(0, 6).join(', ')}${v.length > 6 ? ', …' : ''}]`;
    });
  return `{ ${parts.join('; ')} }`;
}

function fmt(v) {
  return Array.isArray(v) ? `[${v.length} values]` : String(v);
}
