/**
 * The commander program: global flags, every command group, and the exit-code
 * contract. `runCli` is the testable entry — it takes argv plus injectable
 * dependencies and RETURNS the exit code (0 success, 1 API/structured error,
 * 2 usage) instead of exiting, so unit tests drive the real wiring against a
 * stubbed core client with no live network.
 *
 * A program holds one list of the tokens it has seen, which only grows: the
 * env token (read when the program is built, when each parse starts and when
 * an error is masked), every `--token` value in the argv given to `parse` /
 * `parseAsync`, the token each command resolved, and every token the store
 * returned or was given.
 * Commander's usage errors, the usage error a parse rejects with
 * and the last line of `runCli` are masked with that list.
 */

import { maskValues } from '@labelgrid/core';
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
import type { CliDeps, Resolved } from './context.js';
import { resolveDeps } from './context.js';
import type { TokenStore } from './credentials.js';
import { CliError, scrubErrorMessage } from './errors.js';
import { tokenSpellings } from './output.js';
import { VERSION } from './version.js';

/** The mask in commander's usage errors and in the error a parse rejects with. */
const USAGE_MASK = '[redacted]';

/** The values given, without duplicates or values that are empty after trimming. */
function distinct(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.trim().length > 0))];
}

/**
 * Every value given to `--token` in argv, as `--token <v>` or `--token=<v>`,
 * both as typed and trimmed (the value sent is trimmed).
 */
function argvTokens(argv: readonly string[]): string[] {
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
 * The program. `argvSecrets` are values masked besides the tokens the program
 * collects itself (a `--token` given on the command line).
 */
export function buildProgram(deps: CliDeps = {}, argvSecrets: string[] = []): Command {
  return assembleProgram(deps, argvSecrets).program;
}

/**
 * Builds the program together with `secrets`, the spellings of every token it
 * holds. The list behind it only grows, so a second parse on the same program
 * still masks the first parse's tokens. It takes the env token as it is when
 * each parse starts and when an error is masked, and the token each command
 * resolved, so a change to the env after the build is masked too.
 */
function assembleProgram(
  deps: CliDeps,
  argvSecrets: readonly string[],
): { program: Command; secrets: () => string[] } {
  const base = resolveDeps(deps);
  const envToken = base.env.LABELGRID_API_TOKEN;
  const held: string[] = [...(envToken === undefined ? [] : [envToken]), ...argvSecrets];
  const secrets = (): string[] => tokenSpellings(held);
  const hold = (token: string | undefined): void => {
    if (token !== undefined && !held.includes(token)) held.push(token);
  };
  const resolved: Resolved = {
    ...base,
    tokenStore: recordingStore(base.tokenStore, held),
    secrets,
    hold,
  };
  // Commander's usage errors also mask the stored token. It is read on the
  // first error write only, so the happy path stays store-read-free.
  let storeRead = false;
  const mask = (text: string): string => {
    if (!storeRead) {
      storeRead = true;
      try {
        resolved.tokenStore.load();
      } catch {
        // A store that cannot be read holds nothing to mask; the usage error stays one.
      }
    }
    hold(base.env.LABELGRID_API_TOKEN);
    return maskValues(text, secrets(), USAGE_MASK);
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
    .exitOverride((err) => {
      if (err.code === 'commander.executeSubCommandAsync') return;
      // Help and version exit with 0 and a fixed message: nothing to mask, the store is not read.
      if (err.exitCode === 0) throw err;
      throw new CommanderError(err.exitCode, err.code, mask(err.message));
    })
    .configureOutput({
      writeOut: (s) => resolved.stdout.write(s),
      writeErr: (s) => resolved.stderr.write(mask(s)),
    });

  // Every `--token` in the argv a parse is given (or process.argv) is held
  // before commander sees it.
  const parse = program.parse.bind(program);
  const parseAsync = program.parseAsync.bind(program);
  program.parse = ((argv?: readonly string[], options?: Parameters<Command['parse']>[1]) => {
    hold(base.env.LABELGRID_API_TOKEN);
    held.push(...argvTokens(argv ?? process.argv));
    return parse(argv, options);
  }) as Command['parse'];
  program.parseAsync = ((
    argv?: readonly string[],
    options?: Parameters<Command['parseAsync']>[1],
  ) => {
    hold(base.env.LABELGRID_API_TOKEN);
    held.push(...argvTokens(argv ?? process.argv));
    return parseAsync(argv, options);
  }) as Command['parseAsync'];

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

  return { program, secrets };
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
  // Read before anything runs, so a change to the environment while the
  // command runs cannot drop a token from the mask.
  const held = knownTokens(argv, deps.env ?? process.env);
  let secrets = (): string[] => [];
  try {
    const assembled = assembleProgram(deps, argvTokens(argv));
    secrets = assembled.secrets;
    await assembled.program.parseAsync(argv, { from: 'user' });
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
    const line = `UNEXPECTED_ERROR: ${scrubErrorMessage(message, [...held, ...secrets()])}\n`;
    try {
      (deps.stderr ?? process.stderr).write(line);
    } catch {
      // The exit code still reports the failure.
    }
    return 1;
  }
}
