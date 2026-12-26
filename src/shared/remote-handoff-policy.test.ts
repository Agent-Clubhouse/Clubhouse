import { assert, describe, expect, it } from 'vitest';
import { HandoffManifestError, isSafeHandoffPath } from './handoff-manifest';
import { HANDOFF_SECRET_MAX_PATHS, HANDOFF_SECRET_MAX_SETTING_BYTES } from './handoff-secret-settings';
import {
  HANDOFF_POLICY_FEATURE,
  parseHandoffPolicyChange,
  parseHandoffPolicyIntent,
  parseHandoffPolicyView,
  policyKeys,
  policyProjectId,
} from './remote-handoff-policy';

const intent = { epoch: 'abcd1234-5678-90ab-cdef-000000000001', id: 'abcd1234-5678-90ab-cdef-000000000002' };
const bounds = { totalBytes: 4096, perFileBytes: 1024, maxFiles: 8 };
const invalid = /^invalid_handoff_policy$/;

describe('policyKeys', () => {
  it('requires a record even when the enumerable keys match', () => {
    for (const value of [null, undefined, true, 1, '']) {
      expect(() => policyKeys(value, [])).toThrow(invalid);
    }
    expect(() => policyKeys(Object.assign([], { a: 1 }), ['a'])).toThrow(invalid);
  });

  it('rejects missing, extra and substituted keys even when some required keys match', () => {
    expect(() => policyKeys({}, ['a'])).toThrow(invalid);
    expect(() => policyKeys({ a: 1, b: 2 }, ['a'])).toThrow(invalid);
    expect(() => policyKeys({ a: 1, c: 2 }, ['a', 'b'])).toThrow(invalid);
  });

  it('checks ownership even when the input shadows hasOwnProperty', () => {
    expect(() => policyKeys(Object.create({ a: 1 }), ['a'])).toThrow(invalid);
    const inherited = Object.assign(Object.create({ a: 1 }), { b: 2 });
    expect(() => policyKeys(inherited, ['a'])).toThrow(invalid);
    expect(() => policyKeys({ a: undefined, hasOwnProperty: 1 }, ['hasOwnProperty', 'a'])).not.toThrow();
  });
});

describe('policyProjectId', () => {
  it('preserves ids from 1 through 128 characters verbatim', () => {
    for (const id of ['A', ' Team ', 'x'.repeat(128)]) expect(policyProjectId(id)).toBe(id);
  });

  it('rejects other types, empty or oversized ids and reserved keys', () => {
    for (const id of [null, 1, true, ['x'], {}, '', 'x'.repeat(129), '__proto__', 'constructor', 'prototype']) {
      expect(() => policyProjectId(id)).toThrow(invalid);
    }
  });
});

describe('parseHandoffPolicyIntent', () => {
  it('accepts two distinct 36-character tokens made of lowercase hex digits and hyphens', () => {
    expect(parseHandoffPolicyIntent(intent)).toStrictEqual(intent);
    const ungrouped = { epoch: 'a'.repeat(36), id: '9'.repeat(36) };
    expect(parseHandoffPolicyIntent(ungrouped)).toStrictEqual(ungrouped);
  });

  it.each(['id', 'epoch'] as const)('checks the type, alphabet and full length of %s', key => {
    const token = 'a'.repeat(35);
    for (const value of [null, 1, [intent.id], token, token + '00', token + 'A', token + 'g', '!' + intent.id, intent.id + '!']) {
      expect(() => parseHandoffPolicyIntent({ ...intent, [key]: value })).toThrow(invalid);
    }
  });

  it('rejects missing and extra fields', () => {
    expect(() => parseHandoffPolicyIntent({ epoch: intent.epoch })).toThrow(invalid);
    expect(() => parseHandoffPolicyIntent({ id: intent.id })).toThrow(invalid);
    expect(() => parseHandoffPolicyIntent({ ...intent, extra: true })).toThrow(invalid);
  });
});

const notSecret = (paths: unknown) => parseHandoffPolicyChange({ kind: 'not-secret', paths });

describe('parseHandoffPolicyChange', () => {
  it('requires a known kind with exactly its own payload', () => {
    for (const raw of [
      null, 'bounds', {}, { kind: 'unknown', paths: [] },
      { kind: 'bounds' }, { kind: 'bounds', bounds, paths: [] },
      { kind: 'not-secret' }, { kind: 'not-secret', paths: [], bounds },
    ]) {
      expect(() => parseHandoffPolicyChange(raw)).toThrow(invalid);
    }
  });

  it('returns validated transfer bounds and propagates manifest errors', () => {
    const change = { kind: 'bounds', bounds };
    const result = parseHandoffPolicyChange(change);
    expect(result).toStrictEqual(change);
    expect(result).not.toBe(change);
    for (const value of [null, { ...bounds, perFileBytes: 4097 }, { ...bounds, maxFiles: 0 }, { ...bounds, extra: 1 }]) {
      expect(() => parseHandoffPolicyChange({ kind: 'bounds', bounds: value })).toThrow(HandoffManifestError);
    }
  });

  it('returns a fresh sorted array of exact paths without changing the input', () => {
    const paths = ['z/file', 'a', 'Z/file'];
    const result = notSecret(paths);
    assert(result.kind === 'not-secret');
    expect(result.paths).toStrictEqual(['Z/file', 'a', 'z/file']);
    expect(paths).toStrictEqual(['z/file', 'a', 'Z/file']);
    expect(result.paths).not.toBe(paths);
  });

  it('accepts empty and full arrays but rejects one more than the path limit', () => {
    const paths = Array.from({ length: HANDOFF_SECRET_MAX_PATHS }, (_, i) => `file-${i}`);
    expect(notSecret([])).toStrictEqual({ kind: 'not-secret', paths: [] });
    expect(notSecret(paths)).toStrictEqual({ kind: 'not-secret', paths: [...paths].sort() });
    expect(() => notSecret([...paths, 'extra'])).toThrow(invalid);
  });

  it('rejects non-arrays, unsafe paths anywhere in the list and non-adjacent duplicates', () => {
    for (const value of [null, 'file', {}, ['a', 'b', 'a']]) {
      expect(() => notSecret(value)).toThrow(invalid);
    }
    for (const path of [1, '', '../file', '/file', 'dir/.git/config', 'dir\\file', 'NUL.txt']) {
      expect(() => notSecret(['safe', path])).toThrow(invalid);
    }
  });

  it('limits the serialized array in UTF-8 bytes, including quotes and separators', () => {
    // Leave room for one ASCII path so we can adjust the byte count by exactly one.
    const paths = Array.from({ length: 16 }, (_, i) => i + 'é'.repeat(1000));
    const bytes = (items: string[]) => new TextEncoder().encode(JSON.stringify(items)).byteLength;
    const padding = 'x'.repeat(HANDOFF_SECRET_MAX_SETTING_BYTES - bytes([...paths, '']));
    const full = [...paths, padding];
    const over = [...paths, padding + 'x'];
    expect(bytes(full)).toBe(HANDOFF_SECRET_MAX_SETTING_BYTES);
    expect(bytes(over)).toBe(HANDOFF_SECRET_MAX_SETTING_BYTES + 1);
    expect(over.every(isSafeHandoffPath)).toBe(true);
    expect(JSON.stringify(over).length).toBeLessThan(HANDOFF_SECRET_MAX_SETTING_BYTES);
    expect(() => notSecret(full)).not.toThrow();
    expect(() => notSecret(over)).toThrow(invalid);
  });
});

function view() {
  return {
    feature: 'project-handoff-policy',
    intent,
    projectId: 'Project-1',
    projectName: ' Project ',
    bounds,
    notSecretPaths: ['z', 'a'],
    historyActionIds: ['handoff-secret:2', 'handoff-secret:1'],
  };
}

describe('parseHandoffPolicyView', () => {
  it('preserves the feature and history order and sorts a copy of the exceptions', () => {
    expect(HANDOFF_POLICY_FEATURE).toBe('project-handoff-policy');
    const raw = view();
    const result = parseHandoffPolicyView(raw);
    expect(result).toStrictEqual({ ...view(), notSecretPaths: ['a', 'z'] });
    expect(raw.notSecretPaths).toEqual(['z', 'a']);
    expect(result.intent).not.toBe(raw.intent);
    expect(result.bounds).not.toBe(raw.bounds);
    expect(result.notSecretPaths).not.toBe(raw.notSecretPaths);
    expect(result.historyActionIds).not.toBe(raw.historyActionIds);
  });

  it('requires all seven fields and the exact feature', () => {
    const raw = view();
    for (const key of Object.keys(raw)) {
      const partial: Record<string, unknown> = { ...raw };
      delete partial[key];
      expect(() => parseHandoffPolicyView(partial)).toThrow(invalid);
    }
    expect(() => parseHandoffPolicyView({ ...raw, extra: 1 })).toThrow(invalid);
    expect(() => parseHandoffPolicyView({ ...raw, feature: 'other' })).toThrow(invalid);
  });

  it('accepts project names from empty through 1024 characters and rejects other types and lengths', () => {
    for (const projectName of ['', 'x'.repeat(1024)]) {
      expect(parseHandoffPolicyView({ ...view(), projectName }).projectName).toBe(projectName);
    }
    for (const projectName of [123, 'x'.repeat(1025)]) {
      expect(() => parseHandoffPolicyView({ ...view(), projectName })).toThrow(invalid);
    }
  });

  it('accepts up to 20 history entries of up to 256 characters', () => {
    const prefix = 'handoff-secret:';
    const longest = prefix.padEnd(256, 'x');
    const full = Array.from({ length: 20 }, (_, i) => i === 0 ? longest : prefix + i);
    for (const historyActionIds of [[], full]) {
      expect(parseHandoffPolicyView({ ...view(), historyActionIds }).historyActionIds).toEqual(historyActionIds);
    }
    for (const historyActionIds of [null, prefix, [...full, prefix + 'extra']]) {
      expect(() => parseHandoffPolicyView({ ...view(), historyActionIds })).toThrow(invalid);
    }
    for (const id of [1, 'other', 'other-' + prefix, 'HANDOFF-SECRET:1', 'handoff-secret', longest + 'x']) {
      expect(() => parseHandoffPolicyView({ ...view(), historyActionIds: [prefix + '1', id] })).toThrow(invalid);
    }
  });

  it('validates nested intent, project id, bounds and path exceptions', () => {
    for (const change of [
      { intent: { ...intent, id: 'bad' } }, { projectId: 'constructor' },
      { notSecretPaths: ['../file'] }, { notSecretPaths: ['x', 'x'] },
    ]) {
      expect(() => parseHandoffPolicyView({ ...view(), ...change })).toThrow(invalid);
    }
    expect(() => parseHandoffPolicyView({ ...view(), bounds: { ...bounds, maxFiles: 0 } })).toThrow(HandoffManifestError);
  });
});
