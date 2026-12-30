import { describe, expect, it } from 'vitest';
import * as timeouts from '../../src/timeouts.js';

describe('parseTimeoutMs', () => {
  it('accepts the largest delay a timer takes', () => {
    expect(timeouts.parseTimeoutMs('2147483647')).toEqual({ value: 2147483647, invalid: false });
  });

  it.each(['2147483648', '1e21'])('rejects %s, which is above it', (raw) => {
    expect(timeouts.parseTimeoutMs(raw)).toEqual({ value: undefined, invalid: true });
  });

  it('exports the bound', () => {
    expect(timeouts.MAX_TIMEOUT_MS).toBe(2147483647);
  });
});
