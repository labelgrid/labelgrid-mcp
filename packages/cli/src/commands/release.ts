/**
 * `labelgrid release` — the release lifecycle actions: validate (safe,
 * repeatable), distribute and takedown (final, confirmed), confirm-review
 * (accept a Preflight-QC hold), landing-config (read the smart-link config)
 * and short-url (create/return the smart-link short URL).
 */

import type { Command } from 'commander';
import { confirmOrAbort } from '../confirm.js';
import type { GlobalOpts, Resolved } from '../context.js';
import { buildContext } from '../context.js';
import { refuseBlankKey, runApi, runKeyedPost } from '../run.js';

function shortUrlReleaseId(cmd: Command, id: string): string | number {
  if (/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(id)) return id;
  const numericId = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(numericId) || numericId < 1) {
    cmd.error('Pass a release public_id (ULID) or a positive, safe integer id.');
  }
  return numericId;
}

export function registerRelease(program: Command, resolved: Resolved): void {
  const release = program
    .command('release')
    .description('Release lifecycle: validate, distribute, takedown, review, smart links');

  release
    .command('validate <id>')
    .description('Run the pre-distribution validation (changes nothing; safe to repeat)')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await runApi(ctx, ctx.client.post(`/releases/${encodeURIComponent(id)}/validate`));
    });

  release
    .command('distribute <id>')
    .description('Submit the release for distribution to the stores (FINAL action)')
    .option('--idempotency-key <key>', 'dedupe key — reuse the SAME key when retrying')
    .action(async (id: string, opts: { idempotencyKey?: string }, cmd: Command) => {
      refuseBlankKey(cmd, opts.idempotencyKey);
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await confirmOrAbort(
        ctx.out,
        `distribute release ${id} to the stores`,
        ctx.yes,
        ctx.readLine,
      );
      await runKeyedPost(
        ctx,
        `/releases/${encodeURIComponent(id)}/distribute`,
        undefined,
        opts.idempotencyKey,
        `An earlier distribute call for this release with this idempotency key succeeded, and this call submitted nothing new. data is the response to that earlier call, or null when no copy was kept. The release may have changed since, for example been sent back: read its review_status and preflight_hold with \`labelgrid catalog get ${id} --type release\`. Do not repeat the call with a new key only because of this answer: a new idempotency key makes a new submission.`,
      );
    });

  release
    .command('takedown <id>')
    .description('Take the release down from ALL outlets/stores (FINAL action)')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await confirmOrAbort(
        ctx.out,
        `take release ${id} down from ALL outlets`,
        ctx.yes,
        ctx.readLine,
      );
      await runApi(ctx, ctx.client.post(`/releases/${encodeURIComponent(id)}/takedown-all`));
    });

  release
    .command('confirm-review <id>')
    .description('Confirm a Preflight-QC-held release into distribution review (FINAL action)')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await confirmOrAbort(
        ctx.out,
        `confirm release ${id} out of its quality-report hold and into distribution review`,
        ctx.yes,
        ctx.readLine,
      );
      await runApi(ctx, ctx.client.post(`/releases/${encodeURIComponent(id)}/confirm-review`));
    });

  release
    .command('landing-config <id>')
    .description('Read the smart-link landing-page configuration')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await runApi(ctx, ctx.client.get(`/releases/${encodeURIComponent(id)}/landing-config`));
    });

  release
    .command('short-url <id>')
    .description('Create or reuse a smart-link short URL by release public_id (ULID) or numeric id')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const releaseId = shortUrlReleaseId(cmd, id);
      const ctx = buildContext(resolved, cmd.optsWithGlobals<GlobalOpts>());
      await runApi(ctx, ctx.client.post('/releases/short-url', { release_id: releaseId }));
    });
}
