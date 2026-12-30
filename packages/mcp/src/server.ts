/**
 * MCP server construction and gated tool registration.
 *
 * Only tools that pass {@link isToolEnabled} are registered. Each handler is
 * wrapped so it: (1) re-checks its gate at call time (defense in depth — the
 * registration filter is the first line), (2) runs the one-call handler, (3)
 * logs the tool name, redacted args (or the subset a tool names) and duration to stderr, with the
 * configured token masked in every logged key, value and error message, and (4) masks the
 * token in the result's data or error, then shapes it via {@link toToolResult} (API errors
 * become isError results, never protocol errors). Text the SDK builds itself is masked as it
 * is sent (see `maskOutgoing`).
 */

import { type ApiResult, type LabelGridClient, log } from '@labelgrid/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type Config, defaultExcludedToolsets } from './config.js';
import { isToolEnabled } from './gating.js';
import { DATA_HANDLING_NOTE, FULL_WRITES_NOTICE, LEGAL_SUMMARY } from './legal.js';
import {
  boundOutgoing,
  logMeta,
  maskOutgoing,
  maskResult,
  maskText,
  tokenSpellings,
} from './mask.js';
import { registerReferenceResources } from './resources.js';
import { setupTools } from './tools/setup.js';
import { type ToolDef, toToolResult } from './tools/types.js';
import { VERSION } from './version.js';

/**
 * The MCP-native disclosure channel: a concise usage + legal text delivered in
 * the initialize result's `instructions` field, which clients surface to users.
 * In setup mode it points the client at the `setup` tool instead.
 */
function buildInstructions(config: Config): string {
  if (config.setupMode) {
    return [
      'No LabelGrid API token is configured, so the account is not connected yet. ' +
        'Call the `setup` tool for step-by-step instructions to connect. The full ' +
        'tool catalog is listed so you can see what the server offers, but no ' +
        'account data can be accessed in this state — every tool returns setup ' +
        'guidance until a token is configured.',
      LEGAL_SUMMARY,
    ].join('\n\n');
  }
  const parts = [
    'Official LabelGrid MCP server — your AI client can read and manage this LabelGrid ' +
      'account via the public API.',
    LEGAL_SUMMARY,
    DATA_HANDLING_NOTE,
  ];
  if (config.fullWrites) parts.push(FULL_WRITES_NOTICE);
  return parts.join('\n\n');
}

/**
 * The message of a thrown `Error`, read once, when it is text; for any other
 * thrown value, a message that is not text, or a read that throws, a fixed text.
 */
function thrownMessage(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message: unknown = err.message;
      if (typeof message === 'string') return message;
    }
  } catch {
    // A getter or a proxy trap that throws gives the fixed text below.
  }
  return 'An unexpected error occurred.';
}

export function buildServer(config: Config, client: LabelGridClient, tools: ToolDef[]): McpServer {
  const server = new McpServer(
    { name: 'labelgrid-mcp', version: VERSION },
    { instructions: buildInstructions(config) },
  );
  const secrets = tokenSpellings(config.token);

  // Every connect (through this server or its inner one) first patches the
  // transport so SDK-built error text is masked first (when a token is set)
  // and then bounded before hitting the wire; a refused connect restores the
  // transport's earlier send.
  const inner = server.server;
  const connect = inner.connect.bind(inner);
  inner.connect = async (transport: Transport) => {
    const restoreBound = boundOutgoing(transport);
    const restoreMask = maskOutgoing(transport, secrets);
    try {
      return await connect(transport);
    } catch (err) {
      restoreMask();
      restoreBound();
      throw err;
    }
  };

  // In setup mode the setup helper leads, and the full catalog stays LISTED so
  // introspection shows what the server offers — but every catalog tool is
  // inert: without a token no API call is possible, so invoking one returns
  // setup guidance instead of executing.
  const registered = config.setupMode ? [...setupTools, ...tools] : tools;

  for (const tool of registered) {
    const isSetupHelper = tool.toolset === 'setup';
    // Listing rule: connected mode applies the full gate matrix; setup mode
    // lists the whole catalog (honoring an explicit toolset narrowing, and
    // otherwise the same default exclusion the connected surface applies — so
    // the advertised surface matches reality), because nothing can execute
    // without a token anyway.
    const listable = config.setupMode
      ? config.toolsets === null
        ? !defaultExcludedToolsets.has(tool.toolset)
        : config.toolsets.has(tool.toolset)
      : isToolEnabled(tool, config);
    if (!isSetupHelper && !listable) continue;

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // A strict tool refuses an unknown key instead of dropping it.
        inputSchema: tool.strictInput ? z.object(tool.inputShape).strict() : tool.inputShape,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: Record<string, unknown>, extra): Promise<CallToolResult> => {
        // Not connected: every catalog tool refuses with setup guidance.
        if (config.setupMode && !isSetupHelper) {
          return toToolResult({
            error: {
              code: 'NOT_CONNECTED',
              message:
                'No LabelGrid API token is configured, so this tool cannot run yet. ' +
                'Call the `setup` tool for step-by-step instructions to connect your account.',
              status: 0,
            },
          }) as CallToolResult;
        }
        // Defense in depth: even a registered tool re-verifies its gate.
        if (!isSetupHelper && !isToolEnabled(tool, config)) {
          return toToolResult({
            error: {
              code: 'TOOL_DISABLED',
              message: `Tool "${tool.name}" is not enabled in the current configuration.`,
              status: 0,
            },
          }) as CallToolResult;
        }
        const startedAt = Date.now();
        let result: ApiResult<unknown>;
        try {
          const scopedClient = client.withSignal(extra?.signal);
          result = await tool.handler(args ?? {}, {
            client: scopedClient,
            config,
            signal: extra?.signal,
          });
        } catch (err) {
          const raw = thrownMessage(err);
          log('error', `tool ${tool.name} threw`, logMeta({ message: raw }, secrets));
          return toToolResult({
            error: { code: 'UNEXPECTED_ERROR', message: maskText(raw, secrets), status: 0 },
          }) as CallToolResult;
        }
        const logged = tool.logArgs ? tool.logArgs(args ?? {}) : (args ?? {});
        log(
          'info',
          `tool ${tool.name}`,
          logMeta({ args: logged, duration_ms: Date.now() - startedAt }, secrets),
        );
        return toToolResult(maskResult(result, secrets)) as CallToolResult;
      },
    );
  }

  // The nine labelgrid://reference/{type} resources follow the SAME listing
  // rule as the reference tools: they are registered only when the `reference`
  // toolset is enabled. Reference is not default-excluded, so an unset
  // LABELGRID_TOOLSETS (or one naming `reference`) registers them; an explicit
  // selection omitting `reference` disables them. Setup mode keeps them
  // registered-but-inert under the same rule (reads return NOT_CONNECTED).
  const referenceEnabled = config.setupMode
    ? config.toolsets === null
      ? !defaultExcludedToolsets.has('reference')
      : config.toolsets.has('reference')
    : isToolEnabled({ gate: 'read', toolset: 'reference' }, config);
  if (referenceEnabled) {
    registerReferenceResources(server, config, client);
  }

  return server;
}
