import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FULL_WRITES_ACK,
  KNOWN_TOOLSETS,
  defaultExcludedToolsets,
  loadConfig,
} from '../../src/config.js';

const TOKEN = 'lg_test_token';

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { LABELGRID_API_TOKEN: TOKEN, ...extra };
}

describe('loadConfig without a token (setup mode)', () => {
  it('enters setup mode instead of throwing when the token is missing', () => {
    const c = loadConfig({});
    expect(c.setupMode).toBe(true);
    expect(c.token).toBeNull();
    expect(c.writes).toBe(false);
    expect(c.fullWrites).toBe(false);
    expect(c.toolsets).toBeNull();
    expect(c.baseUrl).toBe('https://api.labelgrid.com/api/public');
  });

  it('enters setup mode when the token is empty/whitespace', () => {
    const c = loadConfig({ LABELGRID_API_TOKEN: '   ' });
    expect(c.setupMode).toBe(true);
    expect(c.token).toBeNull();
    expect(c.writes).toBe(false);
    expect(c.fullWrites).toBe(false);
  });
});

describe('loadConfig base url + token', () => {
  it('defaults the base url to production and carries the token, setupMode off', () => {
    const c = loadConfig(baseEnv());
    expect(c.token).toBe(TOKEN);
    expect(c.setupMode).toBe(false);
    expect(c.baseUrl).toBe('https://api.labelgrid.com/api/public');
  });

  it('overrides the base url from LABELGRID_API_URL', () => {
    const c = loadConfig(baseEnv({ LABELGRID_API_URL: 'https://api-sandbox.example/api/public' }));
    expect(c.baseUrl).toBe('https://api-sandbox.example/api/public');
  });
});

describe('loadConfig timeouts', () => {
  it('leaves both timeouts undefined when the env vars are unset (client default)', () => {
    const c = loadConfig(baseEnv());
    expect(c.timeoutMs).toBeUndefined();
    expect(c.rawTimeoutMs).toBeUndefined();
  });

  it('parses positive-integer timeout env vars', () => {
    const c = loadConfig(
      baseEnv({ LABELGRID_TIMEOUT_MS: '30000', LABELGRID_TRANSFER_TIMEOUT_MS: '900000' }),
    );
    expect(c.timeoutMs).toBe(30000);
    expect(c.rawTimeoutMs).toBe(900000);
  });

  it('ignores garbage and warns once, falling back to the client default (undefined)', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    let c: ReturnType<typeof loadConfig>;
    try {
      c = loadConfig(
        baseEnv({ LABELGRID_TIMEOUT_MS: 'soon', LABELGRID_TRANSFER_TIMEOUT_MS: '-5' }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(c.timeoutMs).toBeUndefined();
    expect(c.rawTimeoutMs).toBeUndefined();
    const logged = writes.join('');
    expect(logged).toContain('LABELGRID_TIMEOUT_MS');
    expect(logged).toContain('LABELGRID_TRANSFER_TIMEOUT_MS');
  });

  it('rejects a non-integer or zero value', () => {
    expect(loadConfig(baseEnv({ LABELGRID_TIMEOUT_MS: '12.5' })).timeoutMs).toBeUndefined();
    expect(loadConfig(baseEnv({ LABELGRID_TIMEOUT_MS: '0' })).timeoutMs).toBeUndefined();
  });

  it('ignores a timeout above 2147483647 ms with a warning', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    let c: ReturnType<typeof loadConfig>;
    try {
      c = loadConfig(baseEnv({ LABELGRID_TIMEOUT_MS: '2147483648' }));
    } finally {
      spy.mockRestore();
    }
    expect(c.timeoutMs).toBeUndefined();
    expect(writes.join('')).toContain('LABELGRID_TIMEOUT_MS');
  });

  it('uses the largest timeout', () => {
    expect(loadConfig(baseEnv({ LABELGRID_TIMEOUT_MS: '2147483647' })).timeoutMs).toBe(2147483647);
  });

  it('a timeout variable set to the token warns without it', () => {
    const secret = 'tok_secret_value_9f3a';
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    let c: ReturnType<typeof loadConfig>;
    try {
      c = loadConfig({
        LABELGRID_API_TOKEN: secret,
        LABELGRID_TIMEOUT_MS: secret,
        LABELGRID_TRANSFER_TIMEOUT_MS: ` ${secret} `,
      });
    } finally {
      spy.mockRestore();
    }
    const written = writes.join('\n');
    expect(written).toContain('LABELGRID_TIMEOUT_MS');
    expect(written).toContain('LABELGRID_TRANSFER_TIMEOUT_MS');
    expect(written).toContain('[redacted]');
    expect(written).not.toContain(secret);
    expect(c.timeoutMs).toBeUndefined();
    expect(c.rawTimeoutMs).toBeUndefined();
  });
});

describe('loadConfig download directory', () => {
  it('uses LABELGRID_DOWNLOAD_DIR when it points at a real directory', () => {
    const c = loadConfig(baseEnv({ LABELGRID_DOWNLOAD_DIR: tmpdir() }));
    expect(c.downloadDir).toBe(realpathSync(tmpdir()));
  });

  it('falls back to a real path (cwd or ~/Downloads) when the env var is unset', () => {
    const c = loadConfig(baseEnv());
    expect(typeof c.downloadDir).toBe('string');
    expect((c.downloadDir as string).length).toBeGreaterThan(0);
  });
});

describe('loadConfig writes flags', () => {
  it('defaults writes to true', () => {
    expect(loadConfig(baseEnv()).writes).toBe(true);
  });

  it('disables writes when LABELGRID_ENABLE_WRITES=false', () => {
    expect(loadConfig(baseEnv({ LABELGRID_ENABLE_WRITES: 'false' })).writes).toBe(false);
  });

  it('LABELGRID_READ_ONLY=true forces writes and fullWrites off, winning over enable flags', () => {
    const c = loadConfig(
      baseEnv({
        LABELGRID_ENABLE_WRITES: 'true',
        LABELGRID_ENABLE_FULL_WRITES: 'true',
        LABELGRID_FULL_WRITES_ACK: FULL_WRITES_ACK,
        LABELGRID_READ_ONLY: 'true',
      }),
    );
    expect(c.writes).toBe(false);
    expect(c.fullWrites).toBe(false);
  });
});

describe('loadConfig fullWrites gating', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enables fullWrites only with the flag AND the exact ack sentence', () => {
    const c = loadConfig(
      baseEnv({
        LABELGRID_ENABLE_FULL_WRITES: 'true',
        LABELGRID_FULL_WRITES_ACK: FULL_WRITES_ACK,
      }),
    );
    expect(c.fullWrites).toBe(true);
  });

  it('keeps fullWrites false and warns with the exact ack string when the ack is wrong', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(
      baseEnv({
        LABELGRID_ENABLE_FULL_WRITES: 'true',
        LABELGRID_FULL_WRITES_ACK: 'I promise to be careful',
      }),
    );
    expect(c.fullWrites).toBe(false);
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain(FULL_WRITES_ACK);
  });

  it('keeps fullWrites false when the flag is set but no ack is provided', () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(baseEnv({ LABELGRID_ENABLE_FULL_WRITES: 'true' }));
    expect(c.fullWrites).toBe(false);
  });

  it('defaults fullWrites to false', () => {
    expect(loadConfig(baseEnv()).fullWrites).toBe(false);
  });
});

describe('loadConfig expenseCommits', () => {
  afterEach(() => vi.restoreAllMocks());
  const armed = {
    LABELGRID_ENABLE_FULL_WRITES: 'true',
    LABELGRID_FULL_WRITES_ACK: FULL_WRITES_ACK,
  };

  it('is false by default', () => {
    expect(loadConfig(baseEnv()).expenseCommits).toBe(false);
    expect(loadConfig(baseEnv(armed)).expenseCommits).toBe(false);
    expect(loadConfig({}).expenseCommits).toBe(false);
  });

  it('stays false with only the flag, and warns once', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(baseEnv({ LABELGRID_ENABLE_EXPENSE_COMMITS: 'true' }));
    expect(c.expenseCommits).toBe(false);
    const warnings = err.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('LABELGRID_ENABLE_EXPENSE_COMMITS'));
    expect(warnings).toHaveLength(1);
  });

  it('is true with full writes armed and the flag', () => {
    const c = loadConfig(baseEnv({ ...armed, LABELGRID_ENABLE_EXPENSE_COMMITS: 'true' }));
    expect(c.fullWrites).toBe(true);
    expect(c.expenseCommits).toBe(true);
  });

  it('is false under LABELGRID_READ_ONLY', () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(
      baseEnv({ ...armed, LABELGRID_ENABLE_EXPENSE_COMMITS: 'true', LABELGRID_READ_ONLY: 'true' }),
    );
    expect(c.expenseCommits).toBe(false);
  });

  it('the accounting alias warning says finance holds write tools and names LABELGRID_READ_ONLY', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    loadConfig(baseEnv({ LABELGRID_TOOLSETS: 'accounting' }));
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('manage_artist_expense');
    expect(written).toContain('commit_artist_expense');
    expect(written).toContain('LABELGRID_READ_ONLY=true');
    expect(written).not.toContain('LABELGRID_ENABLE_WRITES=false');
  });
});

describe('loadConfig toolsets', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is null (all toolsets) when LABELGRID_TOOLSETS is unset', () => {
    expect(loadConfig(baseEnv()).toolsets).toBeNull();
  });

  it('is null when LABELGRID_TOOLSETS is blank', () => {
    expect(loadConfig(baseEnv({ LABELGRID_TOOLSETS: '  ' })).toolsets).toBeNull();
  });

  it('parses a trimmed comma-separated list', () => {
    const c = loadConfig(baseEnv({ LABELGRID_TOOLSETS: 'catalog, releases ,insights' }));
    expect(c.toolsets).not.toBeNull();
    expect([...(c.toolsets as Set<string>)].sort()).toEqual(['catalog', 'insights', 'releases']);
  });

  it('warns on stderr for an unknown toolset name without throwing', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(baseEnv({ LABELGRID_TOOLSETS: 'catalog,bogus' }));
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    expect(written).toContain('bogus');
    expect(c.toolsets?.has('catalog')).toBe(true);
  });

  it('a toolset list that holds the token warns without it, whole or split at a comma', () => {
    const secret = 'tok_secret_value_9f3a';
    const cases: Array<[string, string]> = [
      [secret, `catalog,${secret}`],
      ['tokpart1,tokpart2', 'catalog,tokpart1,tokpart2'],
    ];
    for (const [token, toolsets] of cases) {
      const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const c = loadConfig({ LABELGRID_API_TOKEN: token, LABELGRID_TOOLSETS: toolsets });
      const written = err.mock.calls.map((call) => String(call[0])).join('\n');
      err.mockRestore();
      expect(written, toolsets).toContain('Unknown toolset in LABELGRID_TOOLSETS');
      expect(written, toolsets).not.toContain(secret);
      expect(written, toolsets).not.toContain('tokpart1');
      expect(written, toolsets).not.toContain('tokpart2');
      expect(c.toolsets?.has('catalog'), toolsets).toBe(true);
    }
  });

  it('translates legacy toolset names to their current toolset', () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = loadConfig(
      baseEnv({ LABELGRID_TOOLSETS: 'identity,review,delivery,analytics,accounting' }),
    );
    expect([...(c.toolsets as Set<string>)].sort()).toEqual([
      'account',
      'finance',
      'insights',
      'releases',
    ]);
  });

  it('warns loudly for every legacy toolset name, naming the toolset it maps to', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    loadConfig(baseEnv({ LABELGRID_TOOLSETS: 'identity,analytics,accounting' }));
    const written = err.mock.calls.map((call) => String(call[0])).join('\n');
    // Each legacy name is called out with the current toolset it maps to.
    expect(written).toContain('identity');
    expect(written).toContain('account');
    expect(written).toContain('analytics');
    expect(written).toContain('insights');
    expect(written).toContain('accounting');
    expect(written).toContain('finance');
  });

  it('the review/delivery warning names the read-only mitigation (releases has write tools)', () => {
    for (const legacy of ['review', 'delivery']) {
      const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      loadConfig(baseEnv({ LABELGRID_TOOLSETS: legacy }));
      const written = err.mock.calls.map((call) => String(call[0])).join('\n');
      expect(written).toContain(legacy);
      expect(written).toContain('releases');
      // The warning must name the write tools and both read-only mitigations.
      expect(written).toContain('run_release_checks');
      expect(written).toContain('manage_release_links');
      expect(written).toContain('add_review_issue_note');
      expect(written).toContain('the full-write upload_review_document');
      // The read-only guidance: READ_ONLY alone, or ENABLE_WRITES=false only with full writes off.
      expect(written).toContain(
        'set LABELGRID_READ_ONLY=true, or LABELGRID_ENABLE_WRITES=false with full writes left off, to keep a read-only surface',
      );
      expect(written).toContain('LABELGRID_READ_ONLY=true');
      expect(written).toContain('LABELGRID_ENABLE_WRITES=false');
      vi.restoreAllMocks();
    }
  });

  it('accepts the current eight toolset names without warning', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const names = [...KNOWN_TOOLSETS];
    const c = loadConfig(baseEnv({ LABELGRID_TOOLSETS: names.join(',') }));
    expect([...(c.toolsets as Set<string>)].sort()).toEqual([...names].sort());
    expect(err).not.toHaveBeenCalled();
  });

  it('names webhooks in the default exclusion set', () => {
    expect([...defaultExcludedToolsets]).toEqual(['webhooks']);
  });

  it('naming webhooks explicitly puts it in the selected toolsets', () => {
    const c = loadConfig(baseEnv({ LABELGRID_TOOLSETS: 'webhooks' }));
    expect(c.toolsets?.has('webhooks')).toBe(true);
  });
});
