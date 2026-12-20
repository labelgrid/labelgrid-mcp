#!/usr/bin/env node
/** The `labelgrid` bin entry: run the CLI and exit with its code. */

import { runCli } from './program.js';

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    // runCli reports its own errors; this line cannot know which tokens the
    // command held, so it repeats no error text.
    process.exitCode = 1;
    try {
      process.stderr.write('UNEXPECTED_ERROR: the command ended without reporting its error.\n');
    } catch {
      // The exit code still reports the failure.
    }
  },
);
