import { describe, expect, it } from 'vitest';
import { DURABLE_CONFIG_LOCK_CODES } from '../../shared/durable-config-result';
import {
  DurableConfigValidationError,
  durableConfigFailure,
  noteFailureStage,
  validatingField,
} from './agent-config-failures';

describe('durable config validation', () => {
  it('keeps the plain Error name while identifying the field and telemetry event', () => {
    const error = new DurableConfigValidationError('model', 'unsupported model');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('Error');
    expect(error.telemetryName).toBe('DurableConfigValidationError');
    expect(error.field).toBe('model');
    expect(error.message).toBe('unsupported model');
    expect(durableConfigFailure(error)).toStrictEqual({
      ok: false, kind: 'validation', field: 'model', message: 'unsupported model',
    });
  });

  it('uses the validation class, even when other errors share its fields', () => {
    const typed = Object.assign(new DurableConfigValidationError('name', 'invalid'), { code: 'EBUSY' });
    const plain = Object.assign(new Error('invalid'), { field: 'name' });
    expect(durableConfigFailure(typed)).toStrictEqual({
      ok: false, kind: 'validation', field: 'name', message: 'invalid',
    });
    expect(durableConfigFailure(plain)).toStrictEqual({ ok: false, kind: 'unclassified', message: 'invalid' });
  });

  it('runs a successful check exactly once', () => {
    let calls = 0;
    validatingField('model', () => { calls++; });
    expect(calls).toBe(1);
  });

  it.each([
    [new TypeError('missing name'), 'missing name'],
    [42, '42'],
    [undefined, 'undefined'],
    ['invalid', 'invalid'],
  ] as const)('wraps %s with the update field and only the message', (thrown, message) => {
    const check = () => validatingField('name', () => { throw thrown; });
    expect(check).toThrow(DurableConfigValidationError);
    expect(check).toThrow(expect.objectContaining({ field: 'name', message }));
  });
});

describe('durable config write failures', () => {
  it('keeps the first stage per object, even for identical errors', () => {
    const first = Object.assign(new Error('denied'), { code: 'EACCES' });
    const second = Object.assign(new Error('denied'), { code: 'EACCES' });
    expect(noteFailureStage(first, 'before_cache')).toBe(first);
    expect(noteFailureStage(first, 'flush')).toBe(first);
    expect(noteFailureStage(second, 'flush')).toBe(second);
    const common = { ok: false, kind: 'operational', cause: 'io', code: 'EACCES', message: 'denied' };
    expect(durableConfigFailure(first)).toStrictEqual({ ...common, stage: 'before_cache' });
    expect(durableConfigFailure(second)).toStrictEqual({ ...common, stage: 'flush' });
  });

  it.each([null, undefined, 0, false, 'failed', Symbol('reason')])('passes through %s unchanged', value => {
    expect(noteFailureStage(value, 'flush')).toBe(value);
    expect(durableConfigFailure(value)).toStrictEqual({ ok: false, kind: 'unclassified', message: String(value) });
  });

  it.each([...DURABLE_CONFIG_LOCK_CODES])('classifies %s as a lock without guessing a stage', code => {
    const error = Object.assign(new Error('busy'), { code });
    expect(durableConfigFailure(error)).toStrictEqual({
      ok: false, kind: 'operational', cause: 'lock', code, stage: 'unknown', message: 'busy',
    });
  });

  it.each(['ENOENT', 'EACCES', 'E123', 'E0'])('classifies %s as an I/O failure', code => {
    const error = Object.assign(new Error('write failed'), { code });
    expect(durableConfigFailure(error)).toStrictEqual({
      ok: false, kind: 'operational', cause: 'io', code, stage: 'unknown', message: 'write failed',
    });
  });

  it('uses the code and stage of a plain object but stringifies the object for its message', () => {
    const error = { code: 'EIO', message: 'not an Error' };
    expect(noteFailureStage(error, 'flush')).toBe(error);
    expect(durableConfigFailure(error)).toStrictEqual({
      ok: false, kind: 'operational', cause: 'io', code: 'EIO', stage: 'flush', message: '[object Object]',
    });
  });

  it('does not coerce a non-string code that looks like an errno when stringified', () => {
    const error = Object.assign(new Error('failed'), { code: ['EIO'] });
    expect(durableConfigFailure(error)).toStrictEqual({ ok: false, kind: 'unclassified', message: 'failed' });
  });

  it.each(['eio', 'Eio', 'ENO_ENT', 'ERR_FS', 'E', 'IO', 'EIO!', 123, undefined])(
    'leaves an Error with code %s unclassified', code => {
      const error = Object.assign(new Error('failed'), { code });
      expect(durableConfigFailure(error)).toStrictEqual({ ok: false, kind: 'unclassified', message: 'failed' });
    },
  );
});
