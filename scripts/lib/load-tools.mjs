/**
 * Load the built tool catalog the way an MCP client sees it: every toolset
 * selected and every gate armed, listed over an in-memory transport. Returns
 * each tool's name and JSON input schema. No network request is made.
 *
 * Build first (`npm run build`) so `dist/` exists.
 */

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';

// fileURLToPath decodes the URL, so a checkout path with spaces resolves correctly.
const PACKAGES = fileURLToPath(new URL('../../packages/', import.meta.url));

export async function importDist(pkg, rel) {
  const url = pathToFileURL(resolve(PACKAGES, pkg, 'dist', rel)).href;
  return import(url);
}

/**
 * Strips the two no-op JSON Schema keywords Zod v4's `z.toJSONSchema()` stamps
 * onto every integer (`maximum: Number.MAX_SAFE_INTEGER`, `minimum:
 * Number.MIN_SAFE_INTEGER`) and every `z.record(z.string(), ...)`
 * (`propertyNames: { type: 'string' }`). Any authored bound or constrained
 * `propertyNames` (for example with `pattern` or `minLength`) is preserved.
 */
function stripZodV4Boilerplate(node) {
  if (Array.isArray(node)) return node.map(stripZodV4Boilerplate);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  const isInt =
    node.type === 'integer' || (Array.isArray(node.type) && node.type.includes('integer'));
  for (const [k, v] of Object.entries(node)) {
    if (isInt && k === 'maximum' && v === Number.MAX_SAFE_INTEGER) continue;
    if (isInt && k === 'minimum' && v === Number.MIN_SAFE_INTEGER) continue;
    if (
      k === 'propertyNames' &&
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v).length === 1 &&
      v.type === 'string'
    ) {
      continue;
    }
    out[k] = stripZodV4Boilerplate(v);
  }
  return out;
}

/** @returns {Promise<Array<{ name: string, inputSchema: object }>>} */
export async function loadToolSchemas() {
  const { allTools } = await importDist('mcp', 'tools/all.js');
  const { buildServer } = await importDist('mcp', 'server.js');
  const { LabelGridClient } = await importDist('core', 'index.js');
  const { KNOWN_TOOLSETS } = await importDist('mcp', 'config.js');

  const tools = allTools();
  const config = {
    baseUrl: 'https://api.invalid/api/public',
    token: 'schema-only',
    setupMode: false,
    writes: true,
    fullWrites: true,
    expenseCommits: true,
    toolsets: new Set(KNOWN_TOOLSETS),
  };
  const apiClient = new LabelGridClient({
    baseUrl: config.baseUrl,
    token: config.token,
    version: 'schema',
  });
  const server = buildServer(config, apiClient, tools);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'load-tools', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = (await client.listTools()).tools;
  await client.close();
  if (listed.length !== tools.length) {
    throw new Error(
      `expected the full catalog (${tools.length} tools) to register, got ${listed.length}`,
    );
  }
  return listed.map((t) => ({
    name: t.name,
    inputSchema: stripZodV4Boilerplate(t.inputSchema ?? {}),
  }));
}
