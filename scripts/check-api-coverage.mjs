#!/usr/bin/env node
/**
 * API-coverage and constraint drift check.
 *
 * 1. Endpoint coverage: compares the public API document against this server's
 *    coverage manifest (packages/mcp/src/coverage.ts → packages/mcp/dist/coverage.js).
 *    It fails when the API grows an endpoint we neither expose as a tool nor
 *    explicitly exclude, and flags manifest entries that no longer exist in
 *    the API (stale coverage or stale exclusions).
 * 2. Constraint drift: compares the enums and numeric / item-count bounds the
 *    API document carries on the inputs of covered operations with the built
 *    tool schemas, through the bindings in the same manifest
 *    (scripts/lib/constraint-drift.mjs).
 * 3. Served-by drift: an excluded endpoint recorded in `SERVED_BY` as served by
 *    a covered one must keep the same inputs, constraints and response schema
 *    as that endpoint, and inputs matching the reviewed digest.
 * 4. Fixed payloads: a value a tool always sends as is (`FIXED_PAYLOADS`) must
 *    stay an input of its operation with the stated type, the request body
 *    must require nothing the tool does not send and carry no rule the check
 *    does not read, and the tool must be registered.
 *
 * The document is resolved at RUN TIME and is never vendored into this
 * repository:
 *   - Default (and in CI): fetched from the production API document.
 *   - Override the URL with LABELGRID_OPENAPI_URL to check another environment.
 *   - OPENAPI_FIXTURE=<path> reads a local copy instead, for offline work. Keep
 *     any such copy OUT of the repository — `openapi.json` is gitignored.
 *
 * Exit status:
 *   0  clean
 *   1  drift found (an endpoint or constraint difference, including a schema
 *      form the check cannot compare)
 *   2  the document could not be read: the fetch failed, or the response is
 *      not a readable document (a sample failure, not drift)
 *   3  internal error: anything else, such as a missing build or a tool
 *      catalog that cannot be loaded
 * Node itself exits 1 when this file cannot even be loaded, so a caller treats
 * exit 1 as drift only when the output carries a FAILED section.
 *
 * Run: `node scripts/check-api-coverage.mjs` (after `npm run build`).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const DEFAULT_URL = 'https://api.labelgrid.com/docs/api.json';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 30000;

const EXIT_DRIFT = 1;
const EXIT_UNAVAILABLE = 2;
const EXIT_INTERNAL = 3;

async function loadCoverage() {
  const distUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/mcp/dist/coverage.js')).href;
  try {
    return await import(distUrl);
  } catch (err) {
    console.error(
      `check-api-coverage: error — packages/mcp/dist/coverage.js could not be loaded; run \`npm run build\` first (this check reads the compiled manifest): ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(EXIT_INTERNAL);
  }
}

function unavailable(message) {
  console.error(`check-api-coverage: UNAVAILABLE — ${message}`);
  process.exit(EXIT_UNAVAILABLE);
}

async function loadSpec() {
  const localCopy = process.env.OPENAPI_FIXTURE;
  if (localCopy) {
    console.error(`check-api-coverage: reading the local API document at ${localCopy}.`);
    try {
      return JSON.parse(readFileSync(resolve(localCopy), 'utf8'));
    } catch (err) {
      unavailable(`could not read ${localCopy}: ${err instanceof Error ? err.message : err}`);
    }
  }
  const url = process.env.LABELGRID_OPENAPI_URL ?? DEFAULT_URL;
  let last = '';
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) return await res.json();
      last = `${res.status} ${res.statusText}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (attempt < FETCH_ATTEMPTS) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  unavailable(`fetch failed after ${FETCH_ATTEMPTS} attempts: ${last} (${url})`);
}

function specEntries(spec) {
  const entries = [];
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const method of Object.keys(ops)) {
      if (HTTP_METHODS.has(method.toLowerCase())) {
        entries.push(`${method.toUpperCase()} ${path}`);
      }
    }
  }
  return entries;
}

async function main() {
  // Loaded here, not statically, so a library that cannot be loaded is an
  // internal error (exit 3) rather than Node's own exit 1, which reads as drift.
  const { compareConstraints, compareFixedPayloads, compareServedBy } = await import(
    './lib/constraint-drift.mjs'
  );
  const { loadToolSchemas } = await import('./lib/load-tools.mjs');
  const coverage = await loadCoverage();
  const { COVERAGE, EXCLUDED, PENDING_DOCS } = coverage;
  const spec = await loadSpec();
  // A malformed sample is not drift: without a paths map of operation objects,
  // every covered endpoint would look removed, and a method whose operation is
  // not an object would look like a new endpoint.
  const paths = spec?.paths;
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.keys(paths).length) {
    unavailable('the API document has no paths');
  }
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      unavailable(`the API document's path ${path} is not an object`);
    }
    for (const [method, operation] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
        unavailable(
          `the API document's ${method.toUpperCase()} ${path} is not an operation object`,
        );
      }
    }
  }
  const entries = specEntries(spec);
  const specSet = new Set(entries);

  const uncovered = entries.filter((e) => !(e in COVERAGE) && !(e in EXCLUDED));
  const staleCoverage = Object.keys(COVERAGE).filter(
    (e) => !specSet.has(e) && !(e in PENDING_DOCS),
  );
  const staleExclusions = Object.keys(EXCLUDED).filter((e) => !specSet.has(e));

  let failed = false;
  if (uncovered.length > 0) {
    failed = true;
    console.error('check-api-coverage: FAILED — public endpoints not covered by a tool:');
    for (const e of uncovered) {
      console.error(`  ${e}  — add a tool, or add it to EXCLUDED in packages/mcp/src/coverage.ts`);
    }
  }
  if (staleCoverage.length > 0) {
    failed = true;
    console.error('check-api-coverage: FAILED — COVERAGE entries no longer in the API document:');
    for (const e of staleCoverage) {
      console.error(
        `  ${e}  — the endpoint changed or was removed; update packages/mcp/src/coverage.ts`,
      );
    }
  }
  if (staleExclusions.length > 0) {
    failed = true;
    console.error('check-api-coverage: FAILED — EXCLUDED entries no longer in the API document:');
    for (const e of staleExclusions) {
      console.error(`  ${e}  — remove the stale exclusion from packages/mcp/src/coverage.ts`);
    }
  }

  const tools = await loadToolSchemas();
  const drift = compareConstraints(spec, tools, coverage, {
    bindings: coverage.CONSTRAINT_BINDINGS ?? [],
    unpinned: coverage.CONSTRAINT_UNPINNED ?? {},
    toolLocal: coverage.TOOL_LOCAL_FIELDS ?? {},
  });
  const servedBy = compareServedBy(spec, coverage.SERVED_BY, coverage);
  const fixedPayloads = compareFixedPayloads(spec, coverage.FIXED_PAYLOADS, tools);
  if (process.argv.includes('--report-unaccounted')) {
    // Maintainer aid: one JSON line per constrained API input with no binding or
    // exemption, carrying the digest to review. Each entry is still added
    // to the manifest by hand, with its own reason.
    for (const u of drift.unaccounted) console.log(JSON.stringify(u));
  }
  if (process.argv.includes('--report-exemptions')) {
    // Maintainer aid: the current digests of every exemption, to copy into the
    // manifest after re-reviewing an exemption the check reports as changed.
    for (const [key, d] of Object.entries(drift.exemptionDigests)) {
      console.log(JSON.stringify({ key, ...d }));
    }
    for (const [key, reviewed] of Object.entries(servedBy.digests)) {
      console.log(JSON.stringify({ key, servedBy: true, reviewed }));
    }
  }
  for (const d of drift.declared) {
    console.error(`check-api-coverage: declared tool limit (not drift-checked): ${d}`);
  }
  const driftFailures = [...drift.failures, ...servedBy.failures, ...fixedPayloads.failures];
  if (driftFailures.length > 0) {
    failed = true;
    console.error('check-api-coverage: FAILED — constraint drift (packages/mcp/src/coverage.ts):');
    for (const f of driftFailures) console.error(`  ${f}`);
  }

  if (failed) process.exit(EXIT_DRIFT);

  console.error(
    `check-api-coverage: clean — ${entries.length} endpoints, ` +
      `${Object.keys(COVERAGE).length} covered, ${Object.keys(EXCLUDED).length} excluded; ` +
      `constraints: ${drift.compared} compared, ${drift.exempted} exempted, ` +
      `${drift.declared.length} declared.`,
  );
}

main().catch((err) => {
  console.error(`check-api-coverage: error — ${err instanceof Error ? err.message : String(err)}`);
  process.exit(EXIT_INTERNAL);
});
