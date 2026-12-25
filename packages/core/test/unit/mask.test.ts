import { describe, expect, it } from 'vitest';
import { maskDeep, maskFields, maskValues } from '../../src/index.js';

describe('maskValues', () => {
  it('masks two values that partly overlap as one span', () => {
    expect(maskValues('ACCTTOKENXabcdefghij', ['ACCTTOKENX', 'Xabcdefghij'], '[m]')).toBe('[m]');
  });

  it('masks a value inside a longer value once', () => {
    expect(maskValues('see tok-abcxyz.', ['tok-abc', 'tok-abcxyz'], '[m]')).toBe('see [m].');
  });

  it('masks separate and touching occurrences each on their own', () => {
    expect(maskValues('a tok b tok', ['tok'], '[m]')).toBe('a [m] b [m]');
    expect(maskValues('toktok', ['tok'], '[m]')).toBe('[m][m]');
  });

  it('masks a value that overlaps itself', () => {
    expect(maskValues('aaa', ['aa'], '[m]')).toBe('[m]');
  });

  it('ignores empty values and an empty list, and does not rescan the mask', () => {
    expect(maskValues('x', ['', 'x'], '[x]')).toBe('[x]');
    expect(maskValues('x', [], '[m]')).toBe('x');
  });

  it('stays fast on a long text made only of matches', () => {
    const started = Date.now();
    expect(maskValues('ab'.repeat(1_000_000), ['ab'], 'm')).toBe('m'.repeat(1_000_000));
    expect(maskValues('a'.repeat(2_000_000), ['aa'], 'm')).toBe('m');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('maskDeep', () => {
  it('masks strings, keys and nested values and leaves the input as it was', () => {
    const input = {
      note: 'see tok-abc',
      'k-tok-abc': [{ inner: 'tok-abc' }],
      n: 5,
      ok: true,
      none: null,
    };
    const copy = structuredClone(input);
    expect(maskDeep(input, ['tok-abc'], '[m]')).toEqual({
      note: 'see [m]',
      'k-[m]': [{ inner: '[m]' }],
      n: 5,
      ok: true,
      none: null,
    });
    expect(input).toEqual(copy);
  });

  it('keeps both fields when two keys mask to the same name', () => {
    const masked = maskDeep({ 'tok-abc': 1, '[m]': 2 }, ['tok-abc'], '[m]') as Record<
      string,
      number
    >;
    expect(Object.keys(masked).sort()).toEqual(['[m]', '[m] (2)']);
    expect(Object.values(masked).sort()).toEqual([1, 2]);
  });

  it('replaces a number whose digits hold a value', () => {
    expect(maskDeep({ id: 987654, total: 1987654, n: 5 }, ['987654'], '[m]')).toEqual({
      id: '[m]',
      total: '[m]',
      n: 5,
    });
  });

  it('returns its input when there is nothing to mask for', () => {
    const input = { note: 'see tok-abc' };
    expect(maskDeep(input, [], '[m]')).toBe(input);
  });
});

describe('maskFields', () => {
  it('keeps the field names of the record and masks its values', () => {
    expect(
      maskFields({ code: 'X', message: 'bad message-1', status: 422 }, ['message'], '[m]'),
    ).toEqual({ code: 'X', message: 'bad [m]-1', status: 422 });
  });

  it('keeps a field named __proto__ as a field of the copy', () => {
    const record = JSON.parse('{"code":"X","__proto__":"see tok-abc"}') as Record<string, unknown>;
    const out = maskFields(record, ['tok-abc'], '[m]');
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('see [m]');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.code).toBe('X');
  });
});
