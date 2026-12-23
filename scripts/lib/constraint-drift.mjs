/**
 * Constraint drift between the public API document and the built tool schemas.
 *
 * Pure: no I/O. `compareConstraints` takes the API document, the tools' JSON
 * input schemas, the coverage manifest and the constraint manifest, and returns
 * what it compared and every failure it found.
 *
 * A "constraint" is `enum` (on a value, or on an array's items; `const` is a
 * one-value enum), `minimum` / `maximum` (and their exclusive forms for
 * non-integers) and `minItems` / `maxItems`. String constraints (length,
 * pattern, format) are out of scope. A constrained form this module cannot
 * compare (a multi-branch union holding a constraint, bounds on array items, an
 * enum of whole arrays, allOf branches that cannot be intersected) is reported
 * as a failure, never skipped. So is any keyword outside `KNOWN_KEYWORDS`
 * (`if` / `then`, `not`, `patternProperties`, `prefixItems`, ...): a keyword the
 * module does not read could carry a constraint it would miss.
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
const ANNOTATIONS = new Set([
  'description',
  'title',
  'examples',
  'example',
  '$schema',
  '$comment',
  'externalDocs',
  'xml',
]);
/**
 * Keywords this module reads, and keywords reviewed as carrying no enum and no
 * numeric or item-count bound. Any other keyword on an input is reported as a
 * form the check cannot compare (default-deny).
 */
const KNOWN_KEYWORDS = new Set([
  ...CONSTRAINT_KEYS,
  ...ANNOTATIONS,
  'const',
  'type',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'uniqueItems',
  'contentMediaType',
  'contentEncoding',
  'properties',
  'required',
  'items',
  'additionalProperties',
  'anyOf',
  'oneOf',
  'allOf',
  '$ref',
  'nullable',
  'deprecated',
  'readOnly',
  'writeOnly',
  'default',
]);
/** Keywords allOf cannot intersect: branches that carry different values are reported. */
const UNMERGEABLE = new Set(['anyOf', 'oneOf', 'not', 'type', 'additionalProperties']);
/** Problems found while resolving a schema, carried on the resolved object. */
const PROBLEMS = Symbol('problems');

// ── schema helpers ──────────────────────────────────────────────────────────

/** JSON with object keys sorted, so equal schemas compare equal in any key order. */
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, stable(v[k])]),
  );
}
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

/** Unknown keywords; a vendor extension (`x-...`) is an annotation and is not one. */
function unknownKeywords(s) {
  return Object.keys(s).filter((k) => !KNOWN_KEYWORDS.has(k) && !k.startsWith('x-'));
}

/** A known constraint keyword whose value has the wrong type is reported, never ignored. */
function wrongTypes(s) {
  const out = [];
  for (const k of [...LOWER, ...UPPER]) {
    if (Object.hasOwn(s, k) && typeof s[k] !== 'number') {
      out.push(`unsupported form: ${k} is not a number`);
    }
  }
  if (Object.hasOwn(s, 'enum') && !Array.isArray(s.enum)) {
    out.push('unsupported form: enum is not an array');
  }
  return out;
}

/**
 * The draft-4 / OpenAPI 3.0 boolean form (`maximum: 20, exclusiveMaximum:
 * true`) as the numeric form (`exclusiveMaximum: 20`), on each schema before
 * allOf branches are merged, so a flag stays with the bound it qualifies.
 */
function numericExclusive(s) {
  let out = s;
  for (const [inclusive, exclusive] of [
    ['minimum', 'exclusiveMinimum'],
    ['maximum', 'exclusiveMaximum'],
  ]) {
    if (out[exclusive] === false) {
      const { [exclusive]: _, ...rest } = out;
      out = rest;
    } else if (out[exclusive] === true && typeof out[inclusive] === 'number') {
      const { [inclusive]: bound, [exclusive]: _, ...rest } = out;
      out = { ...rest, [exclusive]: bound };
    }
  }
  return out;
}

/** `const: x` is `enum: [x]`; beside an `enum`, the two are intersected. */
function constAsEnum(s) {
  if (!Object.hasOwn(s, 'const')) return s;
  const { const: value, ...rest } = s;
  const values = Array.isArray(rest.enum) ? rest.enum.filter((x) => same(x, value)) : [value];
  return { ...rest, enum: values };
}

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
 * `enum: []` and reported by `constraintsOf`. A keyword in `UNMERGEABLE` that
 * two branches carry with different values is reported, in either order.
 */
function mergeAllOf(root, s, stack) {
  const { allOf, ...merged } = s;
  const problems = [...(merged[PROBLEMS] ?? [])];
  for (const part of allOf) {
    const r = resolveSchema(root, part, stack) ?? {};
    problems.push(...(r[PROBLEMS] ?? []));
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
      else if (UNMERGEABLE.has(k) && !same(merged[k], v)) {
        problems.push(`unsupported form: allOf branches carry different ${k}`);
      }
    }
  }
  if (problems.length) merged[PROBLEMS] = [...new Set(problems)];
  return merged;
}

/**
 * Resolve `$ref`, read `const` as a one-value enum, intersect `allOf`, and
 * unwrap a single non-null `anyOf` / `oneOf` branch (intersected with the
 * keywords beside the union). `stack` holds the schemas on the current path; a
 * schema that refers back to one of them resolves to an empty schema (a
 * recursive shape is walked once, not forever).
 */
export function resolveSchema(root, node, stack = new Set()) {
  if (!node || typeof node !== 'object') return node;
  if (stack.has(node)) return {};
  const inner = new Set(stack).add(node);
  let s = deref(root, node);
  if (!s || typeof s !== 'object') return s;
  s = numericExclusive(constAsEnum(s));
  if (Array.isArray(s.allOf)) s = mergeAllOf(root, s, inner);
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[key])) {
      const branches = s[key]
        .map((b) => resolveSchema(root, b, inner))
        .filter((b) => b?.type !== 'null');
      if (branches.length === 1) {
        const { [key]: _, ...rest } = s;
        s = mergeAllOf(root, { ...rest, allOf: [branches[0]] }, inner);
      }
    }
  }
  return s;
}

function isInteger(s) {
  return s?.type === 'integer' || (Array.isArray(s?.type) && s.type.includes('integer'));
}

/**
 * True when a schema, or anything nested in it, carries a constraint, a keyword
 * this module does not read, or a form it could not resolve.
 */
function holdsConstraint(root, node, stack = new Set()) {
  if (!node || typeof node !== 'object' || stack.has(node)) return false;
  const inner = new Set(stack).add(node);
  const s = resolveSchema(root, node, stack);
  if (!s || typeof s !== 'object') return false;
  if (
    [...LOWER, ...UPPER].some((k) => Object.hasOwn(s, k)) ||
    Object.hasOwn(s, 'enum') ||
    s[PROBLEMS]?.length ||
    unknownKeywords(s).length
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
  // The boolean exclusive form is already numeric here (numericExclusive).
  if (typeof s[inclusive] === 'number') candidates.push({ value: s[inclusive], exclusive: false });
  if (typeof s[exclusive] === 'number') candidates.push({ value: s[exclusive], exclusive: true });
  if (candidates.length === 0) return undefined;
  if (int) {
    // Integers: every bound becomes the inclusive integer bound it admits
    // (exclusiveMaximum 5.5 admits 5; minimum 1.5 admits 2), and the tightest wins.
    const values = candidates.map((c) => {
      if (lower) return c.exclusive ? Math.floor(c.value) + 1 : Math.ceil(c.value);
      return c.exclusive ? Math.ceil(c.value) - 1 : Math.floor(c.value);
    });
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
 * the numeric (2020-12) and the boolean (draft-4 / OpenAPI 3.0) forms. A bound
 * that is not a number, or an enum that is not an array, is a problem.
 * Enum values are kept in canonical JSON form. Returns `{ constraints, problems,
 * enumOn }`, where `enumOn` says whether an enum applies to the value itself
 * (`'value'`) or to each array item (`'items'`).
 */
export function constraintsOf(root, node) {
  const out = {};
  const problems = [];
  let enumOn;
  const s = resolveSchema(root, node);
  if (!s || typeof s !== 'object') return { constraints: out, problems, enumOn };
  problems.push(...(s[PROBLEMS] ?? []), ...wrongTypes(s));
  for (const k of unknownKeywords(s)) problems.push(`unsupported form: keyword ${k}`);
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
    enumOn = items || s.type === 'array' ? 'items' : 'value';
  }

  if (
    s.additionalProperties &&
    typeof s.additionalProperties === 'object' &&
    holdsConstraint(root, s.additionalProperties)
  ) {
    problems.push('unsupported form: a constraint under additionalProperties');
  }
  if (items && typeof items === 'object') {
    for (const p of [...(items[PROBLEMS] ?? []), ...wrongTypes(items)]) {
      problems.push(`${p} in array items`);
    }
    for (const k of unknownKeywords(items)) {
      problems.push(`unsupported form: keyword ${k} in array items`);
    }
    if (
      items.additionalProperties &&
      typeof items.additionalProperties === 'object' &&
      holdsConstraint(root, items.additionalProperties)
    ) {
      problems.push('unsupported form: a constraint under additionalProperties in array items');
    }
    if ([...LOWER, ...UPPER].some((k) => typeof items[k] === 'number')) {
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
  return { constraints: out, problems, enumOn };
}

/**
 * Whether a schema, as written, accepts null. Resolving a schema unwraps a union
 * with one non-null branch, so this reads the unresolved form.
 */
export function acceptsNull(root, node, stack = new Set()) {
  if (typeof node === 'boolean') return node;
  const s = deref(root, node);
  if (!s || typeof s !== 'object') return typeof s === 'boolean' ? s : true;
  if (stack.has(s)) throw new Error('recursive schema');
  const inner = new Set(stack).add(s);
  if ('type' in s && ![s.type].flat().includes('null') && s.nullable !== true) return false;
  if (Array.isArray(s.enum) && !s.enum.includes(null)) return false;
  if ('const' in s && s.const !== null) return false;
  const accepts = (b) => acceptsNull(root, b, inner);
  if (Array.isArray(s.allOf) && !s.allOf.every(accepts)) return false;
  if (Array.isArray(s.anyOf) && !s.anyOf.some(accepts)) return false;
  if (Array.isArray(s.oneOf) && s.oneOf.filter(accepts).length !== 1) return false;
  return true;
}

/**
 * The one union form an exemption can pin: a flat `anyOf` whose branches carry
 * only a `type` and, in at least one, an `enum` of scalar values (a reference
 * to such a branch included). It is read from the schema as written, and any
 * other keyword, nesting or value returns undefined, so nothing is left out of
 * the digest unseen. Branch and value order do not matter.
 */
export function unionShape(root, node) {
  const keys = (v) => Object.keys(v).filter((k) => !ANNOTATIONS.has(k) && !k.startsWith('x-'));
  const s = deref(root, node);
  if (!s || typeof s !== 'object' || keys(s).join() !== 'anyOf' || !Array.isArray(s.anyOf)) {
    return undefined;
  }
  const branches = [];
  for (const b of s.anyOf) {
    const branch = deref(root, b);
    if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return undefined;
    const has = keys(branch);
    if (has.length === 0 || has.some((k) => k !== 'type' && k !== 'enum')) return undefined;
    const out = {};
    if (has.includes('type')) {
      const types = [branch.type].flat();
      if (types.length === 0 || types.some((t) => typeof t !== 'string')) return undefined;
      out.type = [...new Set(types)].sort();
    }
    if (has.includes('enum')) {
      if (!Array.isArray(branch.enum) || branch.enum.length === 0) return undefined;
      if (branch.enum.some((v) => v !== null && typeof v === 'object')) return undefined;
      out.enum = [...new Set(branch.enum.map(canon))].sort();
    }
    branches.push(JSON.stringify(out));
  }
  if (!branches.some((b) => 'enum' in JSON.parse(b))) return undefined;
  const text = `anyOf [${[...new Set(branches)].sort().join(', ')}]`;
  return { digest: digestOf(text), text };
}

const ENUM_ON = { value: 'the value', items: 'each array item' };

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
 * `join(prefix, key)` builds a child name; array items use `prefix[]`. `record`
 * is given the resolved schema and the schema as written.
 */
function walkSchema(root, schema, prefix, record, join, stack = new Set()) {
  if (!schema || typeof schema !== 'object' || stack.has(schema)) return;
  const inner = new Set(stack).add(schema);
  const s = resolveSchema(root, schema, stack);
  if (!s || typeof s !== 'object') return;
  record(prefix, s, schema);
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

/**
 * Every input of an operation: Map<inputName, schema>. `written`, when given, is
 * filled with the same names and each schema as written, before it is resolved.
 */
export function operationInputs(spec, found, written = new Map()) {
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
      (name, s, w) => {
        out.set(name, s);
        written.set(name, w);
      },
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
      (name, s, w) => {
        out.set(`${base}${name === '' ? '$' : name}`, s);
        written.set(`${base}${name === '' ? '$' : name}`, w);
      },
      (prefix, k) => (prefix === '' ? k : prefix === '[]' ? `[].${k}` : `${prefix}.${k}`),
    );
  }
  return out;
}

/**
 * How each parameter of an operation is sent: Map<`<in>:<name>`, { required,
 * style, explode, and content (its media types) when it is given as one }>,
 * merged as {@link operationInputs} merges them.
 */
export function parameterMeta(spec, found) {
  const out = new Map();
  for (const p of [...(found.item.parameters ?? []), ...(found.operation.parameters ?? [])]) {
    const param = follow(spec, p);
    if (!param?.name || !param.in) throw new Error('a parameter has no name or in');
    const content =
      param.content && typeof param.content === 'object'
        ? { content: Object.keys(param.content).sort() }
        : {};
    out.set(`${param.in}:${param.name}`, {
      required: param.required === true,
      style: param.style ?? null,
      explode: param.explode ?? null,
      ...content,
    });
  }
  return out;
}

/** The top-level property a body input names: `a` for `a`, `a.b` and `a[].b`. */
const topProperty = (path) => path.split(/[.[]/, 1)[0];

/**
 * Fixed payloads: a value a tool always sends as is, recorded in the manifest
 * (`FIXED_PAYLOADS`) with the operation, the input and the type the API must
 * accept for it. A body entry is the whole body its tool sends: the body may
 * require nothing the tool's entries leave out and carry no rule this check
 * does not read. The tool must be one of `tools` (each `{ name }`).
 *
 * @returns {{ failures: string[] }}
 */
export function compareFixedPayloads(spec, list, tools) {
  const failures = [];
  if (!Array.isArray(list)) {
    return { failures: ['fixed payloads: FIXED_PAYLOADS is not an array export'] };
  }
  if (!Array.isArray(tools)) {
    return { failures: ['fixed payloads: the tool list is not an array'] };
  }
  const bodiesChecked = new Set();
  for (const entry of list) {
    const label = `fixed payload ${entry?.op ?? '(no op)'} ${entry?.input ?? '(no input)'} (${entry?.tool ?? 'no tool'})`;
    if (typeof entry?.input !== 'string' || typeof entry?.type !== 'string') {
      failures.push(`${label}: the manifest entry needs a string input and type`);
      continue;
    }
    if (!tools.some((t) => t?.name === entry.tool)) {
      failures.push(`${label}: the tool is not registered`);
      continue;
    }
    const found = typeof entry?.op === 'string' ? findOperation(spec, entry.op) : undefined;
    if (!found) {
      failures.push(`${label}: the operation is not in the API document`);
      continue;
    }
    let inputs;
    try {
      inputs = operationInputs(spec, found);
    } catch (err) {
      failures.push(
        `${label}: could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const schema = inputs.get(entry.input);
    if (schema === undefined) {
      failures.push(`${label}: the operation no longer takes this input`);
      continue;
    }
    const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
    if (!types.includes(entry.type)) {
      failures.push(
        `${label}: the API types it ${JSON.stringify(schema?.type ?? null)}, not ${entry.type}`,
      );
    }
    const body = /^body\(([^)]*)\):(.+)$/.exec(entry.input);
    if (!body) continue;
    const media = body[1];
    const bodyKey = `${entry.op}\n${entry.tool}\n${media}`;
    if (bodiesChecked.has(bodyKey)) continue;
    bodiesChecked.add(bodyKey);
    const where = `fixed payload ${entry.op} body(${media}) (${entry.tool})`;
    // The resolved body root, its allOf branches already merged with their required lists.
    const root = inputs.get(`body(${media}):$`);
    const required = Array.isArray(root?.required) ? root.required : [];
    const prefix = `body(${media}):`;
    const sent = new Set(
      list
        .filter(
          (e) =>
            e?.op === entry.op &&
            e?.tool === entry.tool &&
            typeof e?.input === 'string' &&
            e.input.startsWith(prefix),
        )
        .map((e) => topProperty(e.input.slice(prefix.length))),
    );
    const missing = required.filter((name) => !sent.has(name));
    if (missing.length) {
      failures.push(
        `${where}: the API requires ${missing.join(', ')}, which the tool does not send`,
      );
    }
    // A union resolveSchema could unwrap is no longer on the root; what is left
    // has two or more branches, and fails closed like any form not compared.
    if (root && typeof root === 'object') {
      const unread = [
        ...['anyOf', 'oneOf'].filter((k) => Array.isArray(root[k])),
        ...unknownKeywords(root),
      ];
      if (unread.length) {
        failures.push(
          `${where}: the request body has ${unread.join(', ')}, which this check does not read, so it cannot tell that the API accepts the payload`,
        );
      }
    }
  }
  return { failures };
}

// ── tool side ───────────────────────────────────────────────────────────────

/** Resolve a tool field path (`metrics`, `filters.status`, `files[].type`) in its input schema. */
export function toolField(inputSchema, field) {
  return toolFieldForms(inputSchema, field)?.resolved;
}

/** The same field, resolved and as written. */
function toolFieldForms(inputSchema, field) {
  let written = inputSchema;
  let cur = resolveSchema(inputSchema, inputSchema);
  for (const part of field.split('.')) {
    const isItems = part.endsWith('[]');
    const name = isItems ? part.slice(0, -2) : part;
    if (name) {
      written = cur?.properties?.[name];
      if (written === undefined) return undefined;
      cur = resolveSchema(inputSchema, written);
    }
    if (isItems) {
      if (!cur?.items) return undefined;
      written = cur.items;
      cur = resolveSchema(inputSchema, written);
    }
  }
  return { resolved: cur, written };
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
        const { constraints, problems } = constraintsOf(t.inputSchema, s);
        if (!path) {
          // The root is no field, but a form there (a union, an unknown
          // keyword) can hold fields the walk never reaches; it is reported as `$`.
          if (problems.length) out.push({ tool: t.name, field: '$', problems, root: true });
          return;
        }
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
      if (!inMap && k === '$ref' && typeof v[k] === 'string') {
        // The target is digested in place of the reference, so a change to it
        // reopens the review; a reference back to the path is a cycle.
        o[k] = strip(lookup(inputSchema, v[k]), inner);
        continue;
      }
      o[k] = strip(v[k], inner, !inMap && (k === 'properties' || k === 'patternProperties'));
    }
    return o;
  };
  const schema = toolField(inputSchema, field);
  return digestOf(strip(schema ?? null));
}

/**
 * Every field path of a tool schema (`filters`, `filters.status`, `files[]`,
 * `files[].type`), nested objects, array items and union branches included.
 */
export function toolFieldPaths(inputSchema) {
  const paths = new Set();
  const join = (prefix, k) => (prefix ? `${prefix}.${k}` : k);
  const visit = (node, prefix, stack) => {
    if (!node || typeof node !== 'object' || stack.has(node)) return;
    const inner = new Set(stack).add(node);
    const s = resolveSchema(inputSchema, node, stack);
    if (!s || typeof s !== 'object') return;
    if (prefix) paths.add(prefix);
    for (const [k, v] of Object.entries(s.properties ?? {})) visit(v, join(prefix, k), inner);
    if (s.items && typeof s.items === 'object') visit(s.items, `${prefix}[]`, inner);
    for (const b of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) visit(b, prefix, inner);
  };
  visit(inputSchema, '', new Set());
  return [...paths].sort();
}

/**
 * A digest of every field path of a tool (sorted), so adding or removing a
 * field at any depth reopens the review of a `not-sent` exemption.
 */
export function toolPropertiesDigest(inputSchema) {
  return digestOf(toolFieldPaths(inputSchema));
}

// ── comparison ──────────────────────────────────────────────────────────────

/**
 * @param {object} spec        the API document
 * @param {Array<{name: string, inputSchema: object}>} tools
 * @param {{ COVERAGE: Record<string,string>, PENDING_DOCS?: Record<string,string> }} coverage
 * @param {{ bindings: object[], unpinned: Record<string, object>, toolLocal: Record<string, string | { reason: string, reviewedTool: string }> }} manifest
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

  const docInput = (op, input, where, union = false) => {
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
    const forms = new Map();
    const inputs = guard(where, () => operationInputs(spec, found, forms));
    if (!inputs) return {};
    const schema = inputs.get(input);
    if (schema === undefined) {
      fail(where, `input ${input} is not in the API document`);
      return {};
    }
    const result = guard(where, () => constraintsOf(spec, schema));
    if (!result) return {};
    const written = forms.get(input) ?? schema;
    // `union`: the caller pins the whole union, which accounts for every problem
    // in it, as `unionShape` takes no form it cannot read in full.
    const shape = result.problems.length
      ? guard(where, () => unionShape(spec, written))
      : undefined;
    if (!(union && shape)) for (const p of result.problems) fail(where, `API document: ${p}`);
    return { ...result, written, shape };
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
    const forms = guard(where, () => toolFieldForms(t.inputSchema, field));
    if (forms?.resolved === undefined) {
      fail(where, `tool field ${tool}.${field} does not exist`);
      return undefined;
    }
    const schema = forms.resolved;
    const result = guard(where, () => constraintsOf(t.inputSchema, schema));
    if (!result) return undefined;
    // Problems are returned, not failed here: a binding may declare item-level
    // bounds the tool applies on its own (toolLimits.items).
    return {
      constraints: result.constraints,
      enumOn: result.enumOn,
      inputSchema: t.inputSchema,
      written: forms.written,
      problems: result.problems,
    };
  };
  const ITEM_BOUNDS = 'unsupported form: numeric bounds on array items';
  const shapeDigest = (where, inputSchema, field) =>
    guard(where, () => toolShapeDigest(inputSchema, field));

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
    // A declared tool limit carries the value it was reviewed at, so a change
    // to the tool's own bound fails instead of being listed under an old reason.
    const toolLimits = b.toolLimits ?? {};
    const limit = (k) => {
      const d = toolLimits[k];
      return d && typeof d === 'object' && 'value' in d && d.reason ? d : undefined;
    };
    for (const k of Object.keys(toolLimits)) {
      if (!limit(k)) fail(where, `declared tool limit ${k} must be { value, reason }`);
      // An expected key is compared with the API; a declaration beside it is never read.
      if (k !== 'items' && expect.has(k)) {
        fail(where, `declared tool limit ${k} is also expected from the API; remove one`);
      }
    }
    reportedFields.add(`${b.tool}.${b.field}`);
    for (const p of resolved.problems) {
      if (p === ITEM_BOUNDS && 'items' in toolLimits) {
        const d = limit('items');
        const items = guard(
          where,
          () =>
            constraintsOf(resolved.inputSchema, toolField(resolved.inputSchema, `${b.field}[]`))
              .constraints,
        );
        if (!d || !items) continue;
        const reviewed = asConstraints(d.value);
        if (constraintDigest(items) !== constraintDigest(reviewed)) {
          fail(
            where,
            `declared tool limit items: reviewed ${summarise(reviewed)}, tool ${summarise(items)}`,
          );
        } else {
          declared.push(`${b.tool}.${b.field} item bounds ${summarise(items)} (${d.reason})`);
        }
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
        const d = limit(k);
        if (!d) continue; // already failed above as malformed
        if (!same(d.value, tool[k])) {
          fail(where, `declared tool limit ${k}: reviewed ${fmt(d.value)}, tool ${fmt(tool[k])}`);
        } else {
          declared.push(`${b.tool}.${b.field} ${k}=${fmt(tool[k])} (${d.reason})`);
        }
      } else {
        fail(where, `the tool sets ${k} with no API counterpart and no declaration`);
      }
    }
    for (const k of Object.keys(toolLimits)) {
      if (k !== 'items' && !(k in tool)) {
        fail(where, `declared tool limit ${k} is not set on the tool`);
      }
    }

    if (expect.has('enum') && doc.constraints.enum && tool.enum && doc.enumOn !== resolved.enumOn) {
      fail(
        where,
        `the enum applies to ${ENUM_ON[doc.enumOn]} in the API document but to ${ENUM_ON[resolved.enumOn]} in the tool schema`,
      );
    }
    if (b.apiNull !== undefined) {
      if (typeof b.apiNull !== 'string' || !b.apiNull.trim()) fail(where, 'apiNull has no reason');
      if (!expect.has('enum')) fail(where, 'apiNull needs a binding that expects enum');
      // Null acceptance is read on the input itself, so it says nothing about a null item.
      if (doc.enumOn === 'items' || resolved.enumOn === 'items') {
        fail(where, 'apiNull covers a null value, not a null array item');
      }
      if (guard(where, () => acceptsNull(spec, doc.written)) === false) {
        fail(where, 'apiNull: the API no longer accepts null; remove it');
      }
      if (guard(where, () => acceptsNull(resolved.inputSchema, resolved.written)) === true) {
        fail(where, 'apiNull: the tool now offers null; remove it');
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
      const missing = doc.constraints.enum.filter(
        (v) => !t.includes(v) && !(v === 'null' && b.apiNull !== undefined),
      );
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
  // constraint is pinned as reviewed, and so is the tool side: the field's
  // whole schema shape (forwarded) or the tool's field names (not-sent). A
  // change on either side reopens the review. An input that is a union with an
  // enum has no constraint set to pin; `reviewedShape` pins the union itself.
  for (const [key, e] of Object.entries(unpinned)) {
    const space = key.indexOf(' ', key.indexOf(' ') + 1);
    const op = key.slice(0, space);
    const input = key.slice(space + 1);
    const where = `exemption ${key}`;
    accountedInputs.add(key);
    if (!e.reason) fail(where, 'has no reason');
    if (e.mode !== 'forwarded' && e.mode !== 'not-sent') fail(where, `unknown mode ${e.mode}`);
    const union = e.reviewedShape !== undefined;
    if (union === (e.reviewed !== undefined)) {
      fail(where, 'takes exactly one of reviewed and reviewedShape');
      continue;
    }
    if (e.reviewed === constraintDigest({})) {
      fail(where, 'reviewed is the digest of no constraint at all; it pins nothing');
    }
    const doc = docInput(op, input, where, union);
    if (!doc.constraints) continue;
    if (union && !doc.problems.length) {
      fail(where, 'the input can be compared again; pin it with reviewed');
    } else if (union && !doc.shape) {
      fail(where, `reviewedShape does not cover this form: ${written(doc.written)}`);
    } else if (!union && doc.problems.length) {
      // No constraint digest is offered here: it would leave the unread part out.
      fail(
        where,
        doc.shape
          ? `reviewedShape would be ${doc.shape.digest} for ${doc.shape.text}`
          : `the input is now ${written(doc.written)}`,
      );
    }
    const current = doc.problems.length
      ? { reviewedShape: doc.shape?.digest }
      : { reviewed: constraintDigest(doc.constraints, doc.enumOn) };
    // Both sides must be in the same form to be compared below.
    let ok = union === 'reviewedShape' in current && (!union || doc.shape !== undefined);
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
      current.reviewedTool = shapeDigest(where, resolved.inputSchema, e.field);
      if (current.reviewedTool === undefined) continue;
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
      const t = toolByName.get(e.tool);
      if (!t) {
        fail(where, `tool ${e.tool} is not in the built catalog`);
        continue;
      }
      // Pinned so a tool that starts sending the input (a new field) reopens the review.
      current.reviewedTool = toolPropertiesDigest(t.inputSchema);
      if (e.reviewedTool !== current.reviewedTool) {
        ok = false;
        fail(
          where,
          `the tool's fields changed since it was reviewed: reviewedTool is now ${current.reviewedTool}`,
        );
      }
    }
    exemptionDigests[key] = current;
    if (union && doc.shape && e.reviewedShape !== doc.shape.digest) {
      ok = false;
      fail(
        where,
        `the API schema changed since it was reviewed: reviewedShape is now ${doc.shape.digest} for ${doc.shape.text}`,
      );
    }
    if (!union && 'reviewed' in current && e.reviewed !== current.reviewed) {
      ok = false;
      fail(
        where,
        `the API constraint changed since it was reviewed: reviewed is now ${current.reviewed} ${summarise(doc.constraints)}`,
      );
    }
    if (ok) exempted++;
  }

  // 3. Tool-local fields. An entry is a reason, or `{ reason, reviewedTool }`
  // pinning the field's whole schema shape (required on a field in a form the
  // module cannot compare; see 5).
  for (const [key, entry] of Object.entries(toolLocal)) {
    const dot = key.indexOf('.');
    const tool = toolByName.get(key.slice(0, dot));
    const where = `tool-local ${key}`;
    if (!localReason(entry)) fail(where, 'has no reason');
    if (!tool) {
      fail(where, 'tool is not in the built catalog');
      continue;
    }
    const field = key.slice(dot + 1);
    const schema = guard(where, () => toolField(tool.inputSchema, field));
    if (schema === undefined) fail(where, 'field does not exist');
    else if (entry && typeof entry === 'object') {
      const now = shapeDigest(where, tool.inputSchema, field);
      if (now !== undefined && entry.reviewedTool !== now) {
        fail(where, `the tool field changed since it was reviewed: reviewedTool is now ${now}`);
      }
    }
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
          reviewed: constraintDigest(result.constraints, result.enumOn),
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
  for (const { tool, field, problems, root } of guard('tool catalog', () =>
    toolConstrainedFields(tools),
  ) ?? []) {
    const key = `${tool}.${field}`;
    if (root) {
      // No manifest entry accounts for a tool schema root: its problems always fail.
      for (const p of problems) fail(key, `tool schema: ${p}`);
      continue;
    }
    if (problems.length && key in toolLocal) {
      // A tool-local field owns its validation; an uncomparable shape there is
      // listed with the entry's reason once its reviewed shape is pinned (3), so
      // a later change to it fails.
      const entry = toolLocal[key];
      if (entry && typeof entry === 'object') {
        for (const p of problems) declared.push(`${key} ${p} (tool-local: ${entry.reason})`);
      } else {
        const now = shapeDigest(key, toolByName.get(tool).inputSchema, field);
        fail(
          key,
          `tool schema: ${problems.join('; ')}; a tool-local entry on a field in this form takes { reason, reviewedTool } (reviewedTool is now ${now})`,
        );
      }
    } else if (!reportedFields.has(key)) {
      // Bound and exempted fields report their problems through 1 and 2.
      for (const p of problems) fail(key, `tool schema: ${p}`);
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

/**
 * A schema with its annotations removed at every depth (property names kept)
 * and its keys sorted, for a digest that changes only with what it accepts.
 */
function bare(v, inMap = false) {
  if (Array.isArray(v)) return v.map((x) => bare(x));
  if (!v || typeof v !== 'object') return v;
  const o = {};
  for (const k of Object.keys(v).sort()) {
    if (!inMap && ANNOTATIONS.has(k)) continue;
    o[k] = bare(v[k], !inMap && (k === 'properties' || k === 'patternProperties'));
  }
  return o;
}

/** The `200` `application/json` response schema of an operation, its top-level `$ref` followed. */
function okJsonSchema(spec, found) {
  const response = follow(spec, found.operation.responses?.['200']);
  const schema = response?.content?.['application/json']?.schema;
  return schema === undefined ? undefined : deref(spec, schema);
}

/**
 * Served-by comparison: an excluded operation recorded as served by a covered
 * one (`SERVED_BY` in the manifest) must stay interchangeable with it.
 *
 * For each entry `{ op, selectors?, reviewed }` keyed by the excluded
 * operation: the key is in `EXCLUDED` and `op` in `COVERAGE`; both are in the
 * document; every input of the key operation is an input of `op` with an
 * equal constraint set, except a `selectors` input, which `op` takes under the
 * mapped name; the two `200` `application/json` response schemas are equal;
 * and `reviewed` is the digest of both operations' inputs (each input's name
 * and whole schema, annotations removed), so any change to either list, the
 * same change to both included, reopens the entry.
 *
 * @returns {{ failures: string[], digests: Record<string, string> }}
 */
export function compareServedBy(spec, servedBy, coverage) {
  const failures = [];
  const digests = {};
  if (servedBy === null || typeof servedBy !== 'object' || Array.isArray(servedBy)) {
    return { failures: ['served-by: SERVED_BY is not an object export'], digests };
  }
  for (const [key, entry] of Object.entries(servedBy)) {
    const fail = (msg) => failures.push(`served-by ${key}: ${msg}`);
    if (!(key in (coverage.EXCLUDED ?? {}))) fail('is not in EXCLUDED');
    const op = entry?.op;
    if (typeof op !== 'string' || !(op in (coverage.COVERAGE ?? {}))) {
      fail(`its target ${op ?? '(none)'} is not in COVERAGE`);
      continue;
    }
    const from = findOperation(spec, key);
    const to = findOperation(spec, op);
    if (!from) fail('is not in the API document');
    if (!to) fail(`its target ${op} is not in the API document`);
    if (!from || !to) continue;
    try {
      const mine = operationInputs(spec, from);
      const theirs = operationInputs(spec, to);
      const selectors = entry.selectors ?? {};
      for (const [input, schema] of mine) {
        if (input in selectors) {
          if (!theirs.has(selectors[input])) {
            fail(`the selector ${input} maps to ${selectors[input]}, which ${op} does not take`);
          }
          continue;
        }
        if (!theirs.has(input)) {
          fail(`${input} is an input of ${key} that ${op} does not take`);
          continue;
        }
        const a = constraintsOf(spec, schema);
        const b = constraintsOf(spec, theirs.get(input));
        for (const p of [...a.problems, ...b.problems]) fail(`${input}: API document: ${p}`);
        if (
          constraintDigest(a.constraints, a.enumOn) !== constraintDigest(b.constraints, b.enumOn)
        ) {
          fail(
            `${input} differs: ${summarise(a.constraints)} here, ${summarise(b.constraints)} on ${op}`,
          );
        }
      }
      const mineMeta = parameterMeta(spec, from);
      const theirsMeta = parameterMeta(spec, to);
      for (const [input, a] of mineMeta) {
        // A selector maps to another parameter (a path one is always required).
        if (input in selectors) continue;
        const b = theirsMeta.get(input);
        if (b === undefined) continue;
        if (a.required !== b.required) {
          fail(
            a.required
              ? `${input} is required here and optional on ${op}`
              : `${input} is optional here and required on ${op}`,
          );
        }
        if (a.style !== b.style || a.explode !== b.explode) {
          fail(
            `${input} is sent differently: style ${a.style}, explode ${a.explode} here, style ${b.style}, explode ${b.explode} on ${op}`,
          );
        }
        if (JSON.stringify(a.content ?? null) !== JSON.stringify(b.content ?? null)) {
          fail(
            `${input} is sent differently: content ${JSON.stringify(a.content ?? null)} here, ${JSON.stringify(b.content ?? null)} on ${op}`,
          );
        }
      }
      const mineOk = okJsonSchema(spec, from);
      const theirsOk = okJsonSchema(spec, to);
      if (mineOk === undefined || theirsOk === undefined || !same(mineOk, theirsOk)) {
        fail('the 200 application/json response schemas differ');
      }
      const list = (inputs, meta) =>
        [...inputs.keys()]
          .sort()
          .map((name) => [name, bare(inputs.get(name)), meta.get(name) ?? null]);
      const now = digestOf({ [key]: list(mine, mineMeta), [op]: list(theirs, theirsMeta) });
      digests[key] = now;
      if (entry.reviewed !== now) {
        fail(`the inputs changed since they were reviewed (now ${now})`);
      }
    } catch (err) {
      fail(`could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { failures, digests };
}

function digestOf(value) {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)}`;
}

/**
 * A short, stable digest of a constraint set: sha256 over its canonical JSON
 * (keys sorted; enum values in canonical JSON form, de-duplicated and sorted,
 * so `1` and `"1"` differ). An exemption pins the digest it was reviewed
 * against, so a change reopens the review without storing every enum value in
 * the manifest. An enum on each array item (`enumOn: 'items'`) digests apart
 * from the same enum on the value, so moving it between the two reopens the review.
 */
export function constraintDigest(c, enumOn) {
  const n = {};
  for (const k of Object.keys(c).sort()) {
    n[k] = k === 'enum' ? [...new Set(c[k])].sort() : c[k];
  }
  if (enumOn === 'items' && 'enum' in c) n.enumOn = 'items';
  return digestOf(n);
}

/** A reviewed constraint set as written in the manifest, with enum values in canonical form. */
function asConstraints(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = { ...value };
  if (Array.isArray(out.enum)) out.enum = [...new Set(out.enum.map(canon))].sort();
  return out;
}

function localReason(entry) {
  return typeof entry === 'string' ? entry : entry?.reason;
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

/** A schema as written, for a failure message; long ones are cut. */
function written(schema) {
  const text = JSON.stringify(schema);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

function fmt(v) {
  return Array.isArray(v) ? `[${v.length} values]` : String(v);
}
