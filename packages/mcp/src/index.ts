#!/usr/bin/env node
/**
 * Entrypoint: env → config → client → server → stdio.
 *
 * A configuration problem (missing token, etc.) prints an actionable message
 * to stderr and exits 1. Otherwise the server connects over the stdio
 * transport; stdout carries the MCP protocol only, all logging goes to stderr.
 */

import { LabelGridClient, log } from '@labelgrid/core';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { type Config, ConfigError, loadConfig } from './config.js';
import { isToolEnabled } from './gating.js';
import { FULL_WRITES_NOTICE, LEGAL_SUMMARY } from './legal.js';
import { maskText, tokenSpellings } from './mask.js';
import { buildServer } from './server.js';
import { allTools } from './tools/all.js';
import { VERSION } from './version.js';

// The token is read once, before anything runs, so a line written later is
// masked with the token the server started with.
const secrets = tokenSpellings(process.env.LABELGRID_API_TOKEN);

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      log('error', maskText(err.message, secrets));
      process.exit(1);
    }
    throw err;
  }

  // In setup mode the token is null and never used; the placeholder keeps the
  // client type intact while no API calls are possible.
  const client = new LabelGridClient({
    baseUrl: config.baseUrl,
    token: config.token ?? '',
    version: VERSION,
    timeoutMs: config.timeoutMs,
    rawTimeoutMs: config.rawTimeoutMs,
  });

  if (config.setupMode) {
    const server = buildServer(config, client, allTools());
    log(
      'info',
      `labelgrid-mcp v${VERSION} — setup mode (no API token configured); call the "setup" tool for guided setup`,
    );
    log('info', LEGAL_SUMMARY);
    await server.connect(new StdioServerTransport());
    return;
  }

  const tools = allTools();
  const server = buildServer(config, client, tools);
  const enabled = tools.filter((t) => isToolEnabled(t, config)).length;

  log(
    'info',
    `labelgrid-mcp v${VERSION} — ${enabled} tools enabled (writes: ${config.writes ? 'on' : 'off'}, full-writes: ${config.fullWrites ? 'on' : 'off'})`,
  );
  log('info', LEGAL_SUMMARY);
  if (config.fullWrites) {
    log('warn', FULL_WRITES_NOTICE);
  }

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  log('error', 'fatal error starting labelgrid-mcp', {
    message: maskText(err instanceof Error ? err.message : String(err), secrets),
  });
  process.exit(1);
});
