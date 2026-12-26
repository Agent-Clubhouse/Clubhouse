import { describe, expect, it } from 'vitest';
import {
  type HostAvailability, type HostAvailabilityChange,
  isHostAvailability, parseHostAvailabilityChange, parseHostAvailabilityTarget,
} from './host-availability';

const revision = '0123456789abcdef'.repeat(4);
const change: HostAvailabilityChange = { version: 1, expectedRevision: revision, key: 'keepAwake', value: true };
const state: HostAvailability = {
  version: 1, revision, platform: 'linux',
  keepAwake: { supported: true, requested: false, active: false },
  startAtLogin: { supported: true, openAtLogin: true, effective: false, status: 'requires-approval' },
};

describe('host availability protocol', () => {
  it('rejects functions carrying otherwise valid protocol fields', () => {
    expect(parseHostAvailabilityTarget(Object.assign(() => {}, { kind: 'local' }))).toBeNull();
    expect(parseHostAvailabilityChange(Object.assign(() => {}, change))).toBeNull();
    expect(isHostAvailability(Object.assign(() => {}, state))).toBe(false);
  });

  it('rejects arrays even when their own keys look like a target or change', () => {
    expect(parseHostAvailabilityTarget(Object.assign([], { kind: 'local' }))).toBeNull();
    expect(parseHostAvailabilityChange(Object.assign([], change))).toBeNull();
  });

  it.each([null, undefined, false, 1, 'local', {}])('rejects malformed input %j', (input) => {
    expect(parseHostAvailabilityTarget(input)).toBeNull();
    expect(parseHostAvailabilityChange(input)).toBeNull();
    expect(isHostAvailability(input)).toBe(false);
  });

  it.each([0, 2, '1'])('requires numeric version 1 (received %j)', (version) => {
    expect(parseHostAvailabilityChange({ ...change, version })).toBeNull();
    expect(isHostAvailability({ ...state, version })).toBe(false);
  });

  it.each([
    ['63 digits', revision.slice(1)], ['65 digits', revision + '0'], ['uppercase', revision.toUpperCase()],
    ['non-hex', 'g'.repeat(64)], ['array coercible to valid hex', [revision]],
  ] as const)('rejects invalid revisions (%s)', (_, input) => {
    expect(parseHostAvailabilityChange({ ...change, expectedRevision: input })).toBeNull();
    expect(isHostAvailability({ ...state, revision: input })).toBe(false);
  });
});

describe('parseHostAvailabilityTarget', () => {
  it('requires an explicit local selection', () => {
    expect(parseHostAvailabilityTarget({ kind: 'local' })).toStrictEqual({ kind: 'local' });
    expect(parseHostAvailabilityTarget({ kind: 'local', fingerprint: 'other' })).toBeNull();
    expect(parseHostAvailabilityTarget({ kind: 'unknown' })).toBeNull();
  });

  it.each([1, 256])('preserves a remote fingerprint of length %i verbatim', (length) => {
    const fingerprint = 'x'.padStart(length, ' ');
    const target = { kind: 'remote', fingerprint };
    expect(parseHostAvailabilityTarget(target)).toStrictEqual(target);
  });

  it.each([
    ['missing fingerprint', { kind: 'remote' }],
    ['empty fingerprint', { kind: 'remote', fingerprint: '' }],
    ['257 characters', { kind: 'remote', fingerprint: 'a'.repeat(257) }],
    ['non-string fingerprint', { kind: 'remote', fingerprint: ['x'] }],
    ['extra key', { kind: 'remote', fingerprint: 'x', extra: true }],
    ['unknown kind', { kind: 'unknown', fingerprint: 'x' }],
  ] as const)('rejects malformed remote targets (%s)', (_, input) => {
    expect(parseHostAvailabilityTarget(input)).toBeNull();
  });
});

describe('parseHostAvailabilityChange', () => {
  it('requires all four fields as own keys even if an inherited value would validate', () => {
    const inherited = Object.assign(Object.create({ value: true }), {
      version: 1, expectedRevision: revision, key: 'keepAwake',
    });
    expect(parseHostAvailabilityChange(inherited)).toBeNull();
    expect(parseHostAvailabilityChange(Object.assign(inherited, { extra: true }))).toBeNull();
  });

  it.each([change, { ...change, key: 'startAtLogin', value: false }])('preserves $key and its boolean value', (input) => {
    expect(parseHostAvailabilityChange(input)).toStrictEqual(input);
  });

  it.each([
    ['extra key', { ...change, extra: true }],
    ['missing revision', { version: 1, key: 'keepAwake', value: true }],
    ['unknown setting', { ...change, key: 'active' }],
    ['numeric value', { ...change, value: 1 }],
    ['string value', { ...change, value: 'false' }],
  ] as const)('rejects malformed changes (%s)', (_, input) => {
    expect(parseHostAvailabilityChange(input)).toBeNull();
  });
});

describe('isHostAvailability', () => {
  it.each(['darwin', 'win32', 'linux', 'unsupported'])('recognizes platform %s', (platform) => {
    expect(isHostAvailability({ ...state, platform })).toBe(true);
  });

  it.each(['enabled', 'disabled', 'requires-approval', 'not-found', 'unknown', 'unavailable', 'unsupported'])(
    'recognizes login status %s', (status) => {
      expect(isHostAvailability({ ...state, startAtLogin: { ...state.startAtLogin, status } })).toBe(true);
    },
  );

  it.each([true, false, null])('allows OS observations to be %j independently of support', (observed) => {
    expect(isHostAvailability({
      ...state,
      keepAwake: { supported: false, requested: true, active: observed },
      startAtLogin: { supported: false, openAtLogin: observed, effective: observed, status: 'unsupported' },
    })).toBe(true);
  });

  it('requires a known platform and both settings', () => {
    expect(isHostAvailability({ ...state, platform: 'android' })).toBe(false);
    expect(isHostAvailability({ ...state, keepAwake: undefined })).toBe(false);
    expect(isHostAvailability({ ...state, startAtLogin: null })).toBe(false);
  });

  it.each([
    { supported: null }, { requested: null }, { active: 0 }, { active: undefined },
  ])('rejects invalid keep-awake fields %j', (fields) => {
    expect(isHostAvailability({ ...state, keepAwake: { ...state.keepAwake, ...fields } })).toBe(false);
  });

  it.each([
    { supported: null }, { openAtLogin: 1 }, { effective: 'true' }, { status: 'pending' },
  ])('rejects invalid login fields %j', (fields) => {
    expect(isHostAvailability({ ...state, startAtLogin: { ...state.startAtLogin, ...fields } })).toBe(false);
  });
});
