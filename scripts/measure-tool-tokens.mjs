#!/usr/bin/env node
/**
 * Tool-catalog token budget gate.
 *
 * Registers the FULL compiled catalog (every toolset, full writes armed) on an
 * in-memory server, lists it through a real MCP client, and estimates the
 * context cost a client pays to hold the catalog: for every tool it serializes
 * name + title + description + JSON input schema (exactly what listing returns)
 * and estimates tokens as ceil(chars / 4). The constant `$schema` draft URI the
 * SDK stamps onto every tool's schema is dropped before measuring — it is
 * identical protocol boilerplate on all tools, not authored catalog content.
 * Prints a per-toolset breakdown and the total; exits 1 when the full catalog
 * exceeds the budget.
 *
 * Build first (`npm run build`) so `dist/` exists.
 *
 * Run: `npm run measure-tokens`
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';

// The catalog had grown to ~7997 against the previous 8000, so no tool could gain
// a documented parameter without the gate refusing it: the delete tool's
// `replace_with` costs ~108 tokens at its tightest, and trimming that far would
// have meant cutting documentation from unrelated tools to pay for it. Raised to
// keep the gate tight (~200 tokens of headroom) rather than to clear the way.
// Raised again from 8300 when the catalog sat at ~8299: `enable_beatport` sent
// no request body, so every call was refused, and its required fields cost
// ~103 tokens. Same rule: ~200 tokens of headroom, not more.
// Raised again from 8600 for the review-document tools: the upload tool's
// required input schema alone is ~155 tokens, and with the new views the
// catalog sits at ~8763 after trimming the new text. Same rule again.
// Raised again from 8950 for the review guidance (which argument comes from
// which read, what an upload and a note need), which measures ~9165, and for
// the tool family in the same release.
// Raised again from 10050 for the artist royalties tools, which bring the
// catalog to ~10157 tokens across 38 tools.
// Raised from 10350 after upgrading to Zod v4 + MCP SDK v2: Zod v4's
// z.toJSONSchema() emits safe-integer `maximum` on integers, `propertyNames`
// on records, and explicit UUID regex patterns, adding ~245 tokens to the wire
// catalog (~10590 tokens across 38 tools). Same ~160–200 token headroom rule.
// Trim before raising this again.
const BUDGET_TOKENS = 10750;

const PACKAGES = resolve(new URL('.', import.meta.url).pathname, '../packages');

async function importDist(pkg, rel) {
  const url = pathToFileURL(resolve(PACKAGES, pkg, 'dist', rel)).href;
  try {
    return await import(url);
  } catch {
    console.error(
      `measure-tool-tokens: could not import packages/${pkg}/dist/${rel} — run \`npm run build\` first.`,
    );
    process.exit(1);
  }
}

async function main() {
  const { allTools } = await importDist('mcp', 'tools/all.js');
  const { buildServer } = await importDist('mcp', 'server.js');
  const { LabelGridClient } = await importDist('core', 'index.js');
  const { KNOWN_TOOLSETS } = await importDist('mcp', 'config.js');

  const tools = allTools();
  // Full catalog: every toolset selected explicitly (so default-off toolsets
  // register too) and every gate armed.
  const config = {
    baseUrl: 'https://api.invalid/api/public',
    token: 'measure-only',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: true,
    toolsets: new Set(KNOWN_TOOLSETS),
  };
  const apiClient = new LabelGridClient({
    baseUrl: config.baseUrl,
    token: config.token,
    version: 'measure',
  });
  const server = buildServer(config, apiClient, tools);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'measure-tool-tokens', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = (await client.listTools()).tools;
  await client.close();

  if (listed.length !== tools.length) {
    console.error(
      `measure-tool-tokens: expected the full catalog (${tools.length} tools) to register, got ${listed.length}.`,
    );
    process.exit(1);
  }

  const toolsetOf = new Map(tools.map((t) => [t.name, t.toolset]));
  const perToolset = new Map();
  let total = 0;
  for (const t of listed) {
    // Drop the constant per-tool `$schema` draft URI (protocol boilerplate).
    const { $schema: _, ...inputSchema } = t.inputSchema ?? {};
    const serialized = JSON.stringify({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema,
    });
    const tokens = Math.ceil(serialized.length / 4);
    total += tokens;
    const toolset = toolsetOf.get(t.name) ?? 'unknown';
    perToolset.set(toolset, (perToolset.get(toolset) ?? 0) + tokens);
  }

  for (const [toolset, tokens] of perToolset) {
    console.error(`measure-tool-tokens: ${toolset.padEnd(14)} ~${tokens} tokens`);
  }
  console.error(
    `measure-tool-tokens: TOTAL ~${total} estimated tokens for ${listed.length} tools (budget ${BUDGET_TOKENS}).`,
  );
  if (total > BUDGET_TOKENS) {
    console.error(
      `measure-tool-tokens: FAILED — the full catalog exceeds the ${BUDGET_TOKENS}-token budget. Trim tool descriptions/schemas.`,
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`measure-tool-tokens: error — ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
