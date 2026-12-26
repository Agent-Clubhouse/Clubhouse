import { describe, expect, it } from 'vitest';
import { cleanPerProvider, forProvider, isProviderId, withProvider } from './per-provider';

describe('isProviderId', () => {
  it('accepts 1 to 64 lowercase ASCII letters, digits, underscores or hyphens', () => {
    for (const value of ['a', 'voice_1-us', 'z'.repeat(64)]) expect(isProviderId(value)).toBe(true);
  });

  it('rejects invalid characters, lengths and non-strings without coercion', () => {
    for (const value of ['', 'a'.repeat(65), 'VOICE', 'a b', 'a.b', 'x/', '/x', 1, null, undefined, ['a']]) {
      expect(isProviderId(value)).toBe(false);
    }
  });
});

describe('cleanPerProvider', () => {
  it('ignores non-maps without visiting any entries', () => {
    for (const raw of [null, undefined, 1, false, 'voice', ['value']]) {
      expect(cleanPerProvider(raw, () => { throw new Error('unexpected entry'); })).toStrictEqual({});
    }
  });

  it('cleans only valid IDs and omits only null results', () => {
    const visited: string[] = [];
    const saved = cleanPerProvider({ a: 1, 'bad.id': 2, b: 3, c: 4, d: 5 }, (value, id) => {
      visited.push(id);
      if (id === 'a') return Number(value) - 1;
      if (id === 'b') return false;
      if (id === 'c') return '';
      return null;
    });
    expect(visited).toEqual(['a', 'b', 'c', 'd']);
    expect(saved).toStrictEqual({ a: 0, b: false, c: '' });
  });

  it('keeps an own entry when its cleaned value is undefined', () => {
    const saved = cleanPerProvider({ voice: 1 }, (): undefined => undefined);
    expect(Object.hasOwn(saved, 'voice')).toBe(true);
    expect(saved.voice).toBeUndefined();
  });

  it('counts rejected keys against the input limit', () => {
    const entries = Array.from({ length: 16 }, (_, i) => [`bad.${i}`, i]);
    const raw = { ...Object.fromEntries(entries), late: 'outside the limit' };
    expect(cleanPerProvider(raw, () => { throw new Error('unexpected entry'); })).toStrictEqual({});
  });

  it('visits only the first 16 entries in order', () => {
    const entries = Array.from({ length: 18 }, (_, i) => [`voice-${i}`, i] as const);
    const visited: string[] = [];
    const saved = cleanPerProvider(Object.fromEntries(entries), (value, id) => {
      visited.push(id);
      return value;
    });
    expect(visited).toEqual(entries.slice(0, 16).map(([id]) => id));
    expect(Object.entries(saved)).toEqual(entries.slice(0, 16));
  });
});

describe('forProvider', () => {
  it('returns the matching own entry and never inherited values', () => {
    const saved = { first: 1, second: 0 };
    expect(forProvider(saved, 'second')).toBe(0);
    expect(forProvider(undefined, 'missing')).toBeUndefined();
    for (const id of ['missing', 'constructor', 'toString', '__proto__']) {
      expect(forProvider(saved, id)).toBeUndefined();
    }
    expect(forProvider({ constructor: 'mine' }, 'constructor')).toBe('mine');
  });
});

describe('withProvider', () => {
  it('starts a new map and appends to an existing one', () => {
    const first = withProvider(undefined, 'first', 1);
    expect(first).toStrictEqual({ first: 1 });
    expect(Object.entries(withProvider(first, 'next', 2))).toEqual([['first', 1], ['next', 2]]);
    expect(first).toStrictEqual({ first: 1 });
  });

  it('moves the updated provider to the end without changing the original map', () => {
    const saved = { a: 1, b: 2, c: 3 };
    expect(Object.entries(withProvider(saved, 'b', 0))).toEqual([['a', 1], ['c', 3], ['b', 0]]);
    expect(Object.entries(saved)).toEqual([['a', 1], ['b', 2], ['c', 3]]);
  });
});
