/**
 * Load the built tool catalog the way an MCP client sees it: every toolset
 * selected and every gate armed, listed over an in-memory transport. Returns
 * each tool's name and JSON input schema. No network request is made.
 *
 * Build first (`npm run build`) so `dist/` exists.
 */

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// fileURLToPath decodes the URL, so a checkout path with spaces resolves correctly.
const PACKAGES = fileURLToPath(new URL('../../packages/', import.meta.url));

export async function importDist(pkg, rel) {
  const url = pathToFileURL(resolve(PACKAGES, pkg, 'dist', rel)).href;
  return import(url);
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
  return listed.map((t) => ({ name: t.name, inputSchema: t.inputSchema ?? {} }));
}
