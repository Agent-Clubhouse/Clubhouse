import { describe, expect, it } from 'vitest';
import {
  exactKeys, isSavedPreference, isUnavailable, isUnavailablePreferences, isUnobserved,
} from './remote-saved-preference';

const unavailable = { state: 'unavailable', reason: 'invalid' };
const effective = { state: 'unavailable', reason: 'host-cache-unobserved' };

describe('exactKeys', () => {
  it('requires every named own key, regardless of order or value', () => {
    const keys = ['a', 'b'];
    expect(exactKeys({ b: false, a: 0 }, keys)).toBe(true);
    expect(exactKeys(Object.assign(Object.create(null), { a: 1, b: 2 }), keys)).toBe(true);
    expect(exactKeys({ a: 1 }, keys)).toBe(false);
    expect(exactKeys({ a: 1, b: 2, c: 3 }, keys)).toBe(false);
    // Keep the count equal so that the ownership check decides.
    const inherited = Object.assign(Object.create({ b: 2 }), { a: 1, c: 3 });
    expect(exactKeys(inherited, keys)).toBe(false);
  });
});

describe('unavailable settings', () => {
  it.each(['unreadable', 'invalid', 'limit', 'changed'])('recognizes %s for both shapes', reason => {
    expect(isUnavailable({ ...unavailable, reason })).toBe(true);
    expect(isUnavailablePreferences({ ...unavailable, reason, version: 1 })).toBe(true);
  });

  it('requires the version key only on the file envelope and leaves its value to the caller', () => {
    expect(isUnavailablePreferences(unavailable)).toBe(false);
    expect(isUnavailablePreferences({ ...unavailable, version: 2 })).toBe(true);
    expect(isUnavailable({ ...unavailable, version: 1 })).toBe(false);
  });

  it.each([
    { ...unavailable, state: 'resolved' },
    { ...unavailable, value: false },
    { ...unavailable, reason: 'unknown' },
    effective,
  ])('rejects malformed file and field states %j', value => {
    expect(isUnavailable(value)).toBe(false);
    expect(isUnavailablePreferences({ ...value, version: 1 })).toBe(false);
  });

  it('reserves a separate exact state and reason for the unobserved host cache', () => {
    expect(isUnobserved(effective)).toBe(true);
    expect(isUnobserved(unavailable)).toBe(false);
    expect(isUnobserved({ ...effective, state: 'resolved' })).toBe(false);
    expect(isUnobserved({ ...effective, value: false })).toBe(false);
  });
});

const stored = { state: 'stored', value: true };
const resolved = { state: 'resolved', source: 'stored', value: true };
const saved = { stored, default: false, resolved, effective };
const absent = { state: 'absent', source: 'field' };
const fallback = { state: 'resolved', source: 'default', value: false };
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const valid = (value: unknown) => isSavedPreference(value, isBoolean);

describe('isSavedPreference', () => {
  it('resolves a stored value even when it differs from the default', () => {
    expect(valid(saved)).toBe(true);
    expect(valid({ ...saved, resolved: { ...resolved, source: 'default' } })).toBe(false);
    expect(valid({ ...saved, resolved: { ...resolved, value: false } })).toBe(false);
  });

  it('checks both values independently even when they compare equal', () => {
    // A numeric preference can disallow -0 even though -0 === 0.
    const check = (v: unknown): v is number => typeof v === 'number' && !Object.is(v, -0);
    const numeric = (a: number, b: number) => isSavedPreference({
      stored: { ...stored, value: a }, default: 1, resolved: { ...resolved, value: b }, effective,
    }, check);
    expect(numeric(0, 0)).toBe(true);
    expect(numeric(-0, 0)).toBe(false);
    expect(numeric(0, -0)).toBe(false);
  });

  it('does not coerce different values accepted by the same predicate', () => {
    const check = (v: unknown): v is boolean | number => isBoolean(v) || typeof v === 'number';
    expect(isSavedPreference({ ...saved, resolved: { ...resolved, value: 1 } }, check)).toBe(false);
    expect(isSavedPreference({ ...saved, stored: absent, resolved: { ...fallback, value: 0 } }, check)).toBe(false);
  });

  it.each(['missing', 'field'])('resolves an absent %s value only from the default', source => {
    const value = { ...saved, stored: { ...absent, source }, resolved: fallback };
    expect(valid(value)).toBe(true);
    expect(valid({ ...value, resolved: { ...fallback, source: 'stored' } })).toBe(false);
    expect(valid({ ...value, resolved: { ...fallback, value: true } })).toBe(false);
  });

  it('keeps an unavailable value unknown, even when the default is false', () => {
    const value = { ...saved, stored: unavailable, resolved: unavailable };
    expect(valid(value)).toBe(true);
    expect(valid({ ...value, resolved: fallback })).toBe(false);
    expect(valid({ ...value, resolved })).toBe(false);
    expect(valid({ ...value, resolved: { ...unavailable, reason: 'changed' } })).toBe(false);
    expect(valid({ ...value, resolved: { ...unavailable, value: false } })).toBe(false);
    expect(valid({ ...value, stored: { ...unavailable, value: false } })).toBe(false);
  });

  it('rejects arrays even if they carry all expected fields', () => {
    expect(valid(Object.assign([], saved))).toBe(false);
    for (const key of ['stored', 'resolved', 'effective'] as const) {
      expect(valid({ ...saved, [key]: Object.assign([], saved[key]) })).toBe(false);
    }
  });

  it.each([
    { stored: { ...stored, extra: 1 } },
    { stored: { ...absent, extra: 1 }, resolved: fallback },
    { stored: { ...absent, state: 'unknown' }, resolved: fallback },
    { stored: { ...absent, source: 'unknown' }, resolved: fallback },
    { resolved: { ...resolved, state: 'stored' } },
    { resolved: { ...resolved, extra: 1 } },
    { effective: unavailable },
    { extra: 1 },
    { default: 'false' },
    { stored: { ...stored, value: 1 }, resolved: { ...resolved, value: 1 } },
  ])('rejects inconsistent or malformed fields %j', change => {
    expect(valid({ ...saved, ...change })).toBe(false);
  });

  it.each([[null], [undefined], [0], ['stored'], [[]]])('rejects non-records (%j) at every level', value => {
    expect(valid(value)).toBe(false);
    for (const key of ['stored', 'resolved', 'effective']) {
      expect(valid({ ...saved, [key]: value })).toBe(false);
    }
  });
});
