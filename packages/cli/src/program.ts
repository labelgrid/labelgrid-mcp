/**
 * The commander program: global flags, every command group, and the exit-code
 * contract. `runCli` is the testable entry — it takes argv plus injectable
 * dependencies and RETURNS the exit code (0 success, 1 API/structured error,
 * 2 usage) instead of exiting, so unit tests drive the real wiring against a
 * stubbed core client with no live network.
 */

import { Command, CommanderError, Option } from 'commander';
import { registerAnalytics } from './commands/analytics.js';
import { registerArtistRoyalties } from './commands/artist-royalties.js';
import { registerAsset } from './commands/asset.js';
import { registerAuth } from './commands/auth.js';
import { registerCatalog, registerTrack } from './commands/catalog.js';
import { registerDownload } from './commands/download.js';
import { registerRoyalties, registerStatement, registerTransactions } from './commands/finance.js';
import { registerLicense } from './commands/license.js';
import { registerRelease } from './commands/release.js';
import { registerBeatport, registerReview } from './commands/review.js';
import { registerUpload } from './commands/upload.js';
import { registerWebhook } from './commands/webhook.js';
import type { CliDeps } from './context.js';
import { resolveDeps, resolveToken } from './context.js';
import type { TokenStore } from './credentials.js';
import { CliError, redactToken, scrubErrorMessage } from './errors.js';
import { VERSION } from './version.js';

/** The values given, without empty strings or duplicates. */
function distinct(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

/**
 * Every value given to `--token` in argv, as `--token <v>` or `--token=<v>`,
 * both as typed and trimmed (the value sent is trimmed).
 */
function argvTokens(argv: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--token' && i + 1 < argv.length) values.push(argv[i + 1]);
    else if (arg.startsWith('--token=')) values.push(arg.slice('--token='.length));
  }
  return distinct(values.flatMap((v) => [v, v.trim()]));
}

/**
 * The token values an invocation holds: each `--token` value and the env token,
 * as typed and trimmed, and `recorded` (what the token store returned or was
 * given). Reads nothing, so it cannot fail.
 */
export function knownTokens(
  argv: string[],
  env: NodeJS.ProcessEnv,
  recorded: readonly string[] = [],
): string[] {
  const fromEnv = env.LABELGRID_API_TOKEN;
  return distinct([
    ...argvTokens(argv),
    ...(fromEnv === undefined ? [] : [fromEnv, fromEnv.trim()]),
    ...recorded,
  ]);
}

/** The store, recording every token it returns or is given into `seen`. */
function recordingStore(store: TokenStore, seen: string[]): TokenStore {
  return {
    save(token: string): string {
      seen.push(token);
      return store.save(token);
    },
    load(): string | null {
      const token = store.load();
      if (token !== null) seen.push(token);
      return token;
    },
    clear: () => store.clear(),
    describe: () => store.describe(),
  };
}

/**
 * The program. `argvSecrets` are values masked from commander's own error
 * output, besides the resolved token (a `--token` given on the command line).
 */
export function buildProgram(deps: CliDeps = {}, argvSecrets: string[] = []): Command {
  const resolved = resolveDeps(deps);
  // The token to redact from commander's own error output. Resolved lazily on
  // first error write (env + stored token) so the happy path stays store-read-free.
  let cached: { value: string | undefined } | undefined;
  const redactionToken = (): string | undefined => {
    if (cached === undefined) {
      let value: string | undefined;
      try {
        value = resolveToken(resolved.env, resolved.tokenStore, undefined)?.token;
      } catch {
        // A store that cannot be read holds nothing to mask; the usage error stays one.
        value = undefined;
      }
      cached = { value };
    }
    return cached.value;
  };
  const program = new Command('labelgrid');
  program
    .description('The official LabelGrid CLI')
    .version(VERSION)
    .option('--json', 'print the raw API response as JSON')
    .option('--token <token>', 'API token (lowest precedence: env > stored > --token)')
    .option('--api-url <url>', 'API base URL override')
    .option('--yes', 'skip confirmation prompts on destructive commands')
    .option(
      '--timeout <ms>',
      'JSON request timeout in milliseconds (overrides LABELGRID_TIMEOUT_MS)',
    )
    .option(
      '--transfer-timeout <ms>',
      'upload/download transfer timeout in milliseconds (overrides LABELGRID_TRANSFER_TIMEOUT_MS)',
    )
    .exitOverride()
    .configureOutput({
      writeOut: (s) => resolved.stdout.write(s),
      writeErr: (s) =>
        resolved.stderr.write(
          [redactionToken(), ...argvSecrets]
            .filter((secret): secret is string => secret !== undefined && secret !== '')
            .sort((a, b) => b.length - a.length)
            .reduce((text, secret) => redactToken(text, secret), s),
        ),
    });

  registerAuth(program, resolved);
  registerCatalog(program, resolved);
  registerRelease(program, resolved);
  registerTrack(program, resolved);
  registerUpload(program, resolved);
  registerDownload(program, resolved);
  registerAsset(program, resolved);
  registerLicense(program, resolved);
  registerStatement(program, resolved);
  registerTransactions(program, resolved);
  registerRoyalties(program, resolved);
  registerArtistRoyalties(program, resolved);
  registerAnalytics(program, resolved);
  registerWebhook(program, resolved);
  registerReview(program, resolved);
  registerBeatport(program, resolved);

  // Commander does not inherit root options into subcommands, so an option
  // written AFTER the subcommand ("labelgrid auth whoami --json") would be
  // rejected. Register hidden copies of the global flags on every subcommand;
  // optsWithGlobals() then sees the flag wherever the user put it.
  addGlobalFlags(program);

  return program;
}

function addGlobalFlags(cmd: Command): void {
  for (const sub of cmd.commands) {
    for (const flags of [
      ['--json', 'print the raw API response as JSON'],
      ['--token <token>', 'API token (lowest precedence: env > stored > --token)'],
      ['--api-url <url>', 'API base URL override'],
      ['--yes', 'skip confirmation prompts on destructive commands'],
      ['--timeout <ms>', 'JSON request timeout in milliseconds'],
      ['--transfer-timeout <ms>', 'upload/download transfer timeout in milliseconds'],
    ] as const) {
      sub.addOption(new Option(flags[0], flags[1]).hideHelp());
    }
    addGlobalFlags(sub as Command);
  }
}

/**
 * Parses and runs one invocation. `argv` is the user portion only (no node/
 * script prefix). Returns the process exit code.
 */
export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const recorded: string[] = [];
  try {
    const resolved = resolveDeps(deps);
    const tokenStore = recordingStore(resolved.tokenStore, recorded);
    const program = buildProgram({ ...deps, tokenStore }, argvTokens(argv));
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      return err.exitCode;
    }
    if (err instanceof CommanderError) {
      // Help/version display exits 0; every other commander error is usage (2).
      return err.exitCode === 0 ? 0 : 2;
    }
    // Masks the tokens this invocation held; nothing is read again here.
    const message = err instanceof Error ? err.message : 'Unexpected error.';
    const line = `UNEXPECTED_ERROR: ${scrubErrorMessage(message, knownTokens(argv, env, recorded))}\n`;
    try {
      (deps.stderr ?? process.stderr).write(line);
    } catch {
      // The exit code still reports the failure.
    }
    return 1;
  }
}
