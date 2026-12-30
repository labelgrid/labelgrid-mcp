import { afterEach, describe, expect, it, vi } from 'vitest';

const secret = 'tok_secret_value_9f3a';

vi.mock('../../src/server.js', () => ({
  buildServer: () => {
    Reflect.deleteProperty(process.env, 'LABELGRID_API_TOKEN');
    throw new Error(`boom ${secret}`);
  },
}));

const savedToken = process.env.LABELGRID_API_TOKEN;

afterEach(() => {
  vi.restoreAllMocks();
  if (savedToken === undefined) Reflect.deleteProperty(process.env, 'LABELGRID_API_TOKEN');
  else process.env.LABELGRID_API_TOKEN = savedToken;
});

describe('the server entry', () => {
  it('the fatal startup line does not hold the token, also when the environment changed after start', async () => {
    process.env.LABELGRID_API_TOKEN = secret;
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const written = () => write.mock.calls.map((call) => String(call[0])).join('\n');
    vi.resetModules();
    await import('../../src/index.js');
    for (let i = 0; i < 100 && exit.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const text = written();
    write.mockRestore();
    expect(text).toContain('fatal error starting labelgrid-mcp');
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(secret);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
