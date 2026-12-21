import { afterEach, describe, expect, it, vi } from 'vitest';

const secret = 'tok-secret-value-123456';

const state = vi.hoisted(() => ({ failure: new Error('unset') as unknown }));

vi.mock('../../src/program.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/program.js')>();
  return {
    ...actual,
    runCli: async () => {
      throw state.failure;
    },
  };
});

/** Imports the bin entry afresh and waits until it has written to stderr. */
async function runEntry(write: ReturnType<typeof vi.spyOn>): Promise<void> {
  vi.resetModules();
  await import('../../src/index.js');
  for (let i = 0; i < 100 && write.mock.calls.length === 0; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('the bin entry', () => {
  it('the last-resort line carries no error text', async () => {
    state.failure = new Error(`boom ${secret}`);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await runEntry(write);
    const text = write.mock.calls.map((call) => String(call[0])).join('');
    write.mockRestore();
    expect(text).toBe('UNEXPECTED_ERROR: the command ended without reporting its error.\n');
    expect(process.exitCode).toBe(1);
  });

  it('the exit code is set even when stderr cannot be written', async () => {
    state.failure = new Error(`boom ${secret}`);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('EIO');
    });
    await runEntry(write);
    const calls = write.mock.calls.length;
    write.mockRestore();
    expect(calls).toBeGreaterThan(0);
    expect(process.exitCode).toBe(1);
  });
});
