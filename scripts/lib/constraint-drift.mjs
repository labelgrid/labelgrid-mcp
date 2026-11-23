/**
 * Constraint drift between the public API document and the built tool schemas.
 *
 * Pure: no I/O. `compareConstraints` takes the API document, the tools' JSON
 * input schemas, the coverage manifest and the constraint manifest, and returns
 * what it compared and every failure it found.
 *
 * A "constraint" is `enum` (on a value, or on an array's items), `minimum` /
 * `maximum` and `minItems` / `maxItems`. String constraints (length, pattern,
 * format) are out of scope.
 *
 * An input is named `<in>:<name>` for a query or path parameter
 * (`query:metrics[]`, `path:release`) and `body(<media type>):<property path>`
 * for a request-body property (`body(application/json):type`,
 * `body(multipart/form-data):files[].type`).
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
const TOOL_UPPER_KEYS = ['enum', 'maximum', 'maxItems'];
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

// ── schema helpers ──────────────────────────────────────────────────────────

function deref(root, node, seen = new Set()) {
  let cur = node;
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') {
    if (seen.has(cur.$ref)) throw new Error(`circular $ref ${cur.$ref}`);
    seen.add(cur.$ref);
    if (!cur.$ref.startsWith('#/')) throw new Error(`unsupported $ref ${cur.$ref}`);
    let target = root;
    for (const part of cur.$ref.slice(2).split('/')) {
      target = target?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (target === undefined) throw new Error(`unresolved $ref ${cur.$ref}`);
    cur = target;
  }
  return cur;
}

const LOWER = ['minimum', 'exclusiveMinimum', 'minItems'];
const UPPER = ['maximum', 'exclusiveMaximum', 'maxItems'];

/**
 * Merge `allOf` branches as an intersection, independent of branch order:
 * enums are intersected, the tightest bound wins, and properties merge.
 * An empty enum intersection is kept as `enum: []` and reported by
 * `constraintsOf`.
 */
function mergeAllOf(root, s) {
  const { allOf, ...merged } = s;
  for (const part of allOf) {
    const r = resolveSchema(root, part) ?? {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'properties') merged.properties = { ...(merged.properties ?? {}), ...v };
      else if (k === 'required') merged.required = [...(merged.required ?? []), ...v];
      else if (k === 'enum' && Array.isArray(v)) {
        merged.enum = Array.isArray(merged.enum)
          ? merged.enum.filter((x) => v.some((y) => JSON.stringify(y) === JSON.stringify(x)))
          : [...v];
      } else if (LOWER.includes(k) && typeof v === 'number') {
        merged[k] = typeof merged[k] === 'number' ? Math.max(merged[k], v) : v;
      } else if (UPPER.includes(k) && typeof v === 'number') {
        merged[k] = typeof merged[k] === 'number' ? Math.min(merged[k], v) : v;
      } else if (k === 'items' && merged.items !== undefined) {
        merged.items = mergeAllOf(root, { allOf: [merged.items, v] });
      } else if (!(k in merged)) merged[k] = v;
    }
  }
  return merged;
}

/** Resolve `$ref`, intersect `allOf`, and unwrap a single non-null `anyOf`/`oneOf` branch. */
export function resolveSchema(root, node) {
  let s = deref(root, node);
  if (!s || typeof s !== 'object') return s;
  if (Array.isArray(s.allOf)) s = mergeAllOf(root, s);
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[key])) {
      const branches = s[key].map((b) => resolveSchema(root, b)).filter((b) => b?.type !== 'null');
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

/**
 * The constraints a resolved schema carries. Integer exclusive bounds are
 * normalised to inclusive ones (`exclusiveMinimum: 0` → `minimum: 1`), in both
 * the numeric (2020-12) and the boolean (draft-4 / OpenAPI 3.0) forms.
 * Returns `{ constraints, problems }`.
 */
export function constraintsOf(root, node) {
  const s = resolveSchema(root, node);
  const out = {};
  const problems = [];
  if (!s || typeof s !== 'object') return { constraints: out, problems };
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(s[key]) && s[key].some((b) => hasAny(constraintsOf(root, b).constraints))) {
      problems.push(`unsupported form: constraints inside a multi-branch ${key}`);
    }
  }
  const items = s.items !== undefined ? resolveSchema(root, s.items) : undefined;

  let own = Array.isArray(s.enum) ? s.enum : undefined;
  if (own?.some((v) => Array.isArray(v) || (v !== null && typeof v === 'object'))) {
    problems.push('unsupported form: an enum of whole arrays or objects');
    own = undefined;
  }
  const inner = Array.isArray(items?.enum) ? items.enum : undefined;
  if (own && inner && !sameSet(own, inner)) {
    problems.push('the array and its items carry different enums');
  }
  const values = inner ?? own;
  if (values) {
    if (values.length === 0) problems.push('the enum is empty (an allOf with no common value)');
    out.enum = [...new Set(values.map(String))].sort();
  }

  const numeric = items && s.type === 'array' ? undefined : s;
  if (numeric) {
    const int = isInteger(numeric);
    const lows = [];
    const highs = [];
    if (typeof numeric.minimum === 'number') {
      lows.push(numeric.exclusiveMinimum === true && int ? numeric.minimum + 1 : numeric.minimum);
      if (numeric.exclusiveMinimum === true && !int) out.exclusiveMinimum = numeric.minimum;
    }
    if (typeof numeric.exclusiveMinimum === 'number') {
      if (int) lows.push(numeric.exclusiveMinimum + 1);
      else out.exclusiveMinimum = numeric.exclusiveMinimum;
    }
    if (typeof numeric.maximum === 'number') {
      highs.push(numeric.exclusiveMaximum === true && int ? numeric.maximum - 1 : numeric.maximum);
      if (numeric.exclusiveMaximum === true && !int) out.exclusiveMaximum = numeric.maximum;
    }
    if (typeof numeric.exclusiveMaximum === 'number') {
      if (int) highs.push(numeric.exclusiveMaximum - 1);
      else out.exclusiveMaximum = numeric.exclusiveMaximum;
    }
    if (lows.length && !('exclusiveMinimum' in out && !int)) out.minimum = Math.max(...lows);
    if (highs.length && !('exclusiveMaximum' in out && !int)) out.maximum = Math.min(...highs);
  }
  if (typeof s.minItems === 'number') out.minItems = s.minItems;
  if (typeof s.maxItems === 'number') out.maxItems = s.maxItems;
  return { constraints: out, problems };
}

function sameSet(a, b) {
  const sa = new Set(a.map(String));
  const sb = new Set(b.map(String));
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
  if (!item || !HTTP_METHODS.has(method)) return undefined;
  return item[method] ? { item, operation: item[method] } : undefined;
}

function walkBody(root, schema, prefix, mediaType, out) {
  const s = resolveSchema(root, schema);
  if (!s || typeof s !== 'object') return;
  if (prefix) out.set(`body(${mediaType}):${prefix}`, s);
  if (s.properties) {
    for (const [k, v] of Object.entries(s.properties)) {
      walkBody(root, v, prefix ? `${prefix}.${k}` : k, mediaType, out);
    }
  }
  if (s.items) {
    const items = resolveSchema(root, s.items);
    if (items?.properties) {
      for (const [k, v] of Object.entries(items.properties)) {
        walkBody(root, v, prefix ? `${prefix}[].${k}` : `[].${k}`, mediaType, out);
      }
    }
  }
}

/** Every input of an operation: Map<inputName, schema>. */
export function operationInputs(spec, found) {
  const out = new Map();
  const params = [...(found.item.parameters ?? []), ...(found.operation.parameters ?? [])];
  for (const p of params) {
    const param = deref(spec, p);
    if (!param?.name || !param.in) continue;
    out.set(`${param.in}:${param.name}`, param.schema ?? {});
  }
  const body = found.operation.requestBody ? deref(spec, found.operation.requestBody) : undefined;
  for (const [mediaType, media] of Object.entries(body?.content ?? {})) {
    if (media?.schema) walkBody(spec, media.schema, '', mediaType, out);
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

/** Every tool field carrying an enum, maximum or maxItems: Array<{ tool, field }>. */
export function toolUpperBoundFields(tools) {
  const out = [];
  for (const t of tools) {
    const walk = (schema, path) => {
      const s = resolveSchema(t.inputSchema, schema);
      if (!s || typeof s !== 'object') return;
      if (path) {
        const { constraints } = constraintsOf(t.inputSchema, s);
        if (TOOL_UPPER_KEYS.some((k) => k in constraints)) out.push({ tool: t.name, field: path });
      }
      for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, path ? `${path}.${k}` : k);
      const items = s.items ? resolveSchema(t.inputSchema, s.items) : undefined;
      for (const [k, v] of Object.entries(items?.properties ?? {})) {
        walk(v, path ? `${path}[].${k}` : `[].${k}`);
      }
    };
    walk(t.inputSchema, '');
  }
  return out;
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
  let compared = 0;
  let exempted = 0;
  const fail = (where, msg) => failures.push(`${where}: ${msg}`);

  if (!spec || typeof spec.paths !== 'object' || Object.keys(spec.paths).length === 0) {
    return {
      compared,
      exempted,
      declared,
      unaccounted: [],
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
    const schema = operationInputs(spec, found).get(input);
    if (schema === undefined) {
      fail(where, `input ${input} is not in the API document`);
      return {};
    }
    const { constraints, problems } = constraintsOf(spec, schema);
    for (const p of problems) fail(where, `API document: ${p}`);
    return { constraints };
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
    const schema = toolField(t.inputSchema, field);
    if (schema === undefined) {
      fail(where, `tool field ${tool}.${field} does not exist`);
      return undefined;
    }
    return constraintsOf(t.inputSchema, schema).constraints;
  };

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
    const tool = resolveTool(b.op, b.tool, b.field, where);
    if (!tool) continue;
    const toolLimits = b.toolLimits ?? {};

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
      if (!(k in tool)) fail(where, `declared tool limit ${k} is not set on the tool`);
    }

    if (expect.has('enum') && doc.constraints.enum && tool.enum) {
      const toolOnly = new Set((b.toolOnly ?? []).map(String));
      for (const v of toolOnly) {
        if (doc.constraints.enum.includes(v)) {
          fail(where, `toolOnly value ${v} is now in the API enum; remove it from toolOnly`);
        }
        if (!tool.enum.includes(v))
          fail(where, `toolOnly value ${v} is no longer offered by the tool`);
      }
      const t = tool.enum.filter((v) => !toolOnly.has(v));
      const missing = doc.constraints.enum.filter((v) => !t.includes(v));
      const extra = t.filter((v) => !doc.constraints.enum.includes(v));
      if (missing.length)
        fail(where, `the API accepts values the tool does not: ${missing.join(', ')}`);
      if (extra.length)
        fail(where, `the tool offers values the API does not accept: ${extra.join(', ')}`);
    }
    for (const k of CONSTRAINT_KEYS) {
      if (k === 'enum') continue;
      if (expect.has(k) && k in doc.constraints && k in tool && doc.constraints[k] !== tool[k]) {
        fail(where, `${k}: API ${doc.constraints[k]}, tool ${tool[k]}`);
      }
    }
    compared++;
  }

  // 2. Exemptions: an input the tool deliberately does not pin. Both the API
  // constraint and the tool-side shape are recorded as reviewed; a change on
  // either side reopens the review.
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
    if (e.mode === 'forwarded') {
      if (!e.field) {
        fail(where, 'a forwarded exemption must name its tool field');
        continue;
      }
      const tool = resolveTool(op, e.tool, e.field, where);
      if (tool === undefined) continue;
      accountedFields.add(`${e.tool}.${e.field}`);
      if (e.reviewedTool !== constraintDigest(tool)) {
        fail(
          where,
          `the tool field changed since it was reviewed: reviewedTool is now ${constraintDigest(tool)} ${summarise(tool)}`,
        );
        continue;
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
    if (e.reviewed !== constraintDigest(doc.constraints)) {
      fail(
        where,
        `the API constraint changed since it was reviewed: reviewed is now ${constraintDigest(doc.constraints)} ${summarise(doc.constraints)}`,
      );
      continue;
    }
    exempted++;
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
    accountedFields.add(key);
  }

  // 4. Discovery, API document side: every constrained input of every covered operation.
  for (const op of Object.keys(coverage.COVERAGE)) {
    const found = findOperation(spec, op);
    if (!found) continue;
    for (const [input, schema] of operationInputs(spec, found)) {
      const { constraints, problems } = constraintsOf(spec, schema);
      for (const p of problems) fail(`${op} ${input}`, `API document: ${p}`);
      if (hasAny(constraints) && !accountedInputs.has(`${op} ${input}`)) {
        unaccounted.push({
          key: `${op} ${input}`,
          tool: coverage.COVERAGE[op],
          reviewed: constraintDigest(constraints),
          constraints: summarise(constraints),
        });
        fail(
          `${op} ${input}`,
          `constrained input (${Object.keys(constraints).join(', ')}) has no binding or exemption`,
        );
      }
    }
  }

  // 5. Discovery, tool side: every tool field with an enum, maximum or maxItems.
  for (const { tool, field } of toolUpperBoundFields(tools)) {
    if (!accountedFields.has(`${tool}.${field}`)) {
      fail(
        `${tool}.${field}`,
        'constrained tool field has no binding, exemption or tool-local entry',
      );
    }
  }

  if (compared === 0) failures.push('no binding was compared');
  return { compared, exempted, declared, unaccounted, failures };
}

/**
 * A short, stable digest of a constraint set: sha256 over its canonical
 * JSON (keys sorted, enum values de-duplicated and sorted). An exemption pins
 * the digest it was reviewed against, so a change on either side reopens
 * the review without storing every enum value in the manifest.
 */
export function constraintDigest(c) {
  const n = {};
  for (const k of Object.keys(c).sort()) {
    n[k] = k === 'enum' ? [...new Set(c[k].map(String))].sort() : c[k];
  }
  return `sha256:${createHash('sha256').update(JSON.stringify(n)).digest('hex').slice(0, 16)}`;
}

function summarise(c) {
  const parts = Object.keys(c)
    .sort()
    .map((k) => {
      if (k !== 'enum') return `${k}=${c[k]}`;
      const v = c[k];
      return `enum(${v.length})=[${v.slice(0, 6).join(', ')}${v.length > 6 ? ', …' : ''}]`;
    });
  return `{ ${parts.join('; ')} }`;
}

function fmt(v) {
  return Array.isArray(v) ? `[${v.length} values]` : String(v);
}
