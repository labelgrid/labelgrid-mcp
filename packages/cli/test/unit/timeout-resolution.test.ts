import { describe, expect, it } from 'vitest';
import { TEST_TOKEN, run } from '../helpers.js';

const TOK = { LABELGRID_API_TOKEN: 'tok' };

describe('timeout resolution (--timeout / --transfer-timeout and env vars)', () => {
  it('leaves both timeouts undefined by default (the client default applies)', async () => {
    const r = await run(['auth', 'whoami'], { env: TOK });
    expect(r.code).toBe(0);
    expect(r.clientOpts[0].timeoutMs).toBeUndefined();
    expect(r.clientOpts[0].rawTimeoutMs).toBeUndefined();
  });

  it('reads the env vars', async () => {
    const r = await run(['auth', 'whoami'], {
      env: { ...TOK, LABELGRID_TIMEOUT_MS: '15000', LABELGRID_TRANSFER_TIMEOUT_MS: '120000' },
    });
    expect(r.clientOpts[0].timeoutMs).toBe(15000);
    expect(r.clientOpts[0].rawTimeoutMs).toBe(120000);
  });

  it('the flags win over the env vars', async () => {
    const r = await run(['auth', 'whoami', '--timeout', '5000', '--transfer-timeout', '60000'], {
      env: { ...TOK, LABELGRID_TIMEOUT_MS: '15000', LABELGRID_TRANSFER_TIMEOUT_MS: '120000' },
    });
    expect(r.clientOpts[0].timeoutMs).toBe(5000);
    expect(r.clientOpts[0].rawTimeoutMs).toBe(60000);
  });

  it('ignores a garbage flag value, warns once, and falls back to the default (undefined)', async () => {
    const r = await run(['auth', 'whoami', '--timeout', 'later'], { env: TOK });
    expect(r.code).toBe(0);
    expect(r.clientOpts[0].timeoutMs).toBeUndefined();
    expect(r.stderr).toContain('--timeout');
  });

  it('ignores a garbage env value and warns', async () => {
    const r = await run(['auth', 'whoami'], {
      env: { ...TOK, LABELGRID_TRANSFER_TIMEOUT_MS: '-1' },
    });
    expect(r.clientOpts[0].rawTimeoutMs).toBeUndefined();
    expect(r.stderr).toContain('LABELGRID_TRANSFER_TIMEOUT_MS');
  });

  describe('a timeout above 2147483647 ms is ignored with a warning and never used', () => {
    const warnings = (stderr: string): number =>
      stderr.split('must be a whole number of milliseconds').length - 1;

    it('from the flag', async () => {
      const r = await run(['auth', 'whoami', '--timeout', '2147483648'], { env: TOK });
      expect(r.code).toBe(0);
      expect(r.clientOpts[0].timeoutMs).toBeUndefined();
      expect(r.stderr).toContain('--timeout');
      expect(r.stderr).toContain('2147483647');
    });

    it('from the env var', async () => {
      const r = await run(['auth', 'whoami'], {
        env: { ...TOK, LABELGRID_TRANSFER_TIMEOUT_MS: '9007199254740993' },
      });
      expect(r.clientOpts[0].rawTimeoutMs).toBeUndefined();
      expect(r.stderr).toContain('LABELGRID_TRANSFER_TIMEOUT_MS');
    });

    it('from the flag, with a valid env var that is used instead', async () => {
      const r = await run(['auth', 'whoami', '--timeout', '2147483648'], {
        env: { ...TOK, LABELGRID_TIMEOUT_MS: '15000' },
      });
      expect(r.clientOpts[0].timeoutMs).toBe(15000);
      expect(warnings(r.stderr)).toBe(1);
      expect(r.stderr).toContain('--timeout');
    });

    it('from both the flag and the env var', async () => {
      const r = await run(['auth', 'whoami', '--timeout', '2147483648'], {
        env: { ...TOK, LABELGRID_TIMEOUT_MS: '2147483648' },
      });
      expect(r.clientOpts[0].timeoutMs).toBeUndefined();
      expect(warnings(r.stderr)).toBe(2);
    });
  });

  it('the largest timeout is used', async () => {
    const r = await run(['auth', 'whoami', '--timeout', '2147483647'], { env: TOK });
    expect(r.code).toBe(0);
    expect(r.clientOpts[0].timeoutMs).toBe(2147483647);
    expect(r.stderr).toBe('');
  });

  it('a timeout flag or variable set to a token warns without it', async () => {
    const fromFlag = await run(['auth', 'whoami', '--timeout', TEST_TOKEN]);
    expect(fromFlag.code).toBe(0);
    expect(fromFlag.clientOpts[0].timeoutMs).toBeUndefined();
    expect(fromFlag.stderr).toContain('--timeout');
    expect(fromFlag.stderr).not.toContain(TEST_TOKEN);

    const fromEnv = await run(['auth', 'whoami'], {
      env: { LABELGRID_API_TOKEN: TEST_TOKEN, LABELGRID_TRANSFER_TIMEOUT_MS: TEST_TOKEN },
    });
    expect(fromEnv.code).toBe(0);
    expect(fromEnv.clientOpts[0].rawTimeoutMs).toBeUndefined();
    expect(fromEnv.stderr).toContain('LABELGRID_TRANSFER_TIMEOUT_MS');
    expect(fromEnv.stderr).not.toContain(TEST_TOKEN);

    const outranked = await run(
      ['auth', 'whoami', '--token', 'flag-credential-02', '--timeout', 'flag-credential-02'],
      { env: { LABELGRID_API_TOKEN: TEST_TOKEN } },
    );
    expect(outranked.code).toBe(0);
    expect(outranked.clientOpts[0].timeoutMs).toBeUndefined();
    expect(outranked.stderr).toContain('--timeout');
    expect(outranked.stderr).not.toContain('flag-credential-02');
    expect(outranked.stderr).not.toContain(TEST_TOKEN);
  });
});
