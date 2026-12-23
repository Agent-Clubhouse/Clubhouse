import { describe, it, expect } from 'vitest';
import { stringArg, booleanArg, nullableArg } from './validation';

describe('booleanArg', () => {
  it('rejects non-boolean values', () => {
    const validator = booleanArg();
    expect(() => validator('true', 'test')).toThrow('must be a boolean');
    expect(() => validator(1, 'test')).toThrow('must be a boolean');
    expect(() => validator(null, 'test')).toThrow('must be a boolean');
  });

  it('accepts boolean values', () => {
    const validator = booleanArg();
    expect(validator(true, 'test')).toBe(true);
    expect(validator(false, 'test')).toBe(false);
  });

  it('allows undefined when optional', () => {
    const validator = booleanArg({ optional: true });
    expect(validator(undefined, 'test')).toBeUndefined();
    expect(validator(true, 'test')).toBe(true);
  });

  it('rejects undefined when not optional', () => {
    const validator = booleanArg();
    expect(() => validator(undefined, 'test')).toThrow('must be a boolean');
  });
});

describe('stringArg', () => {
  it('rejects non-string values', () => {
    const validator = stringArg();
    expect(() => validator(123, 'test')).toThrow('must be a string');
    expect(() => validator(null, 'test')).toThrow('must be a string');
  });

  it('enforces minLength', () => {
    const validator = stringArg({ minLength: 3 });
    expect(() => validator('ab', 'test')).toThrow('must be at least 3 characters');
    expect(validator('abc', 'test')).toBe('abc');
  });

  it('enforces maxLength', () => {
    const validator = stringArg({ minLength: 0, maxLength: 10 });
    expect(() => validator('x'.repeat(11), 'test')).toThrow('must be at most 10 characters');
    expect(validator('x'.repeat(10), 'test')).toBe('x'.repeat(10));
  });

  it('allows empty string when minLength is 0', () => {
    const validator = stringArg({ minLength: 0 });
    expect(validator('', 'test')).toBe('');
  });

  it('maxLength and minLength work together', () => {
    const validator = stringArg({ minLength: 2, maxLength: 5 });
    expect(() => validator('a', 'test')).toThrow('must be at least 2');
    expect(() => validator('abcdef', 'test')).toThrow('must be at most 5');
    expect(validator('abc', 'test')).toBe('abc');
  });
});

describe('nullableArg', () => {
  const validator = nullableArg(stringArg({ maxLength: 4 }));

  it('passes null and what the inner validator accepts', () => {
    expect(validator(null, 'name')).toBeNull();
    expect(validator('Name', 'name')).toBe('Name');
  });

  it('refuses what the inner validator refuses', () => {
    expect(() => validator(undefined, 'name')).toThrow('name must be a string, received undefined');
    expect(() => validator('Too long', 'name')).toThrow('name must be at most 4 characters');
  });
});
