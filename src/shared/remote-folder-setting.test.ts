import { describe, expect, it } from 'vitest';
import { HOST_OPERATION_LIMITS } from './remote-host-operation';
import {
  FOLDER_SETTING_ERROR_PREFIX, FOLDER_SETTING_LIMITS, isFolderSettingAdmission, isFolderSettingReceipt,
  isFolderSettingsView, isFolderSettingTarget, isFolderSettingValue, sameFolderSettingTarget, withoutGoobersFolder,
  type FolderSettingRow,
} from './remote-folder-setting';

const target = { kind: 'plugin.directory', pluginId: 'notes', scope: 'app', key: 'root' } as const;
const reordered = { key: 'root', scope: 'app', pluginId: 'notes', kind: 'plugin.directory' } as const;
const revision = 'ab'.repeat(32);
const operation = 'a7b33333-1234-4321-8888-aabbccddeeff';
const row = { target, label: 'Directory', scope: 'App', value: '/host/path', revision };
const view = { version: 1, settings: [row], truncated: false };

describe('folder setting protocol', () => {
  it('pins wire budgets, error family and the shared host record cap', () => {
    expect(FOLDER_SETTING_LIMITS).toStrictEqual({
      pathChars: 4096, rows: 200, bodyBytes: 16384, responseBytes: 262144, records: HOST_OPERATION_LIMITS.records,
    });
    expect(FOLDER_SETTING_ERROR_PREFIX).toBe('folder_setting');
  });

  it('requires a closed plugin directory target', () => {
    expect(isFolderSettingTarget(target)).toBe(true);
    expect(isFolderSettingTarget({ ...target, kind: 'plugin.file' })).toBe(false);
    expect(isFolderSettingTarget({ ...target, path: '/extra' })).toBe(false);
    expect(isFolderSettingTarget(null)).toBe(false);
  });

  it.each(['pluginId', 'scope', 'key'] as const)('bounds %s to a single non-traversal segment', field => {
    for (const good of ['x', 'A_z-0.', 'x'.repeat(200)]) {
      expect(isFolderSettingTarget({ ...target, [field]: good })).toBe(true);
    }
    for (const bad of ['.', '..', '', 'a/b', 'a b', 'x'.repeat(201), 1, undefined]) {
      expect(isFolderSettingTarget({ ...target, [field]: bad }), String(bad)).toBe(false);
    }
  });

  it('allows clearing or a single line of up to 4096 characters without interpreting the host path', () => {
    for (const value of ['', 'C:\\My Documents', '/tmp/a b', 'a'.repeat(4096)]) expect(isFolderSettingValue(value)).toBe(true);
    for (const value of [null, 0, 'a'.repeat(4097), 'a\nb', 'a\rb', 'a\tb', 'a\0b', 'a\x7fb']) {
      expect(isFolderSettingValue(value)).toBe(false);
    }
  });

  it('compares the target fields independently of insertion order', () => {
    expect(sameFolderSettingTarget(target, reordered)).toBe(true);
    for (const field of ['kind', 'pluginId', 'scope', 'key']) {
      expect(sameFolderSettingTarget(target, { ...target, [field]: 'different' })).toBe(false);
    }
  });
});

describe('folder settings views', () => {
  it('passes malformed envelopes through and filters only obsolete Goobers rows, without mutating the input', () => {
    for (const input of [null, 0, [], {}, { settings: {} }]) expect(withoutGoobersFolder(input)).toBe(input);
    const obsolete = { target: { kind: 'goobers.instanceRoot' } };
    const kept = [row, null, 4, {}, { target: null }, { target: { kind: 'goobers.other' } }];
    const input = { ...view, settings: [obsolete, ...kept, obsolete], extra: true };
    expect(withoutGoobersFolder(input)).toStrictEqual({ ...view, settings: kept, extra: true });
    expect(input.settings).toEqual([obsolete, ...kept, obsolete]);
    expect(isFolderSettingsView(withoutGoobersFolder({ ...view, settings: [obsolete, row] }))).toBe(true);
  });

  it('allows 200 distinct rows, including repeated keys across scopes', () => {
    const settings = Array.from({ length: 201 }, (_, i) => ({ ...row, target: { ...target, scope: String(i) } }));
    expect(isFolderSettingsView({ ...view, settings: settings.slice(0, 200), truncated: true })).toBe(true);
    expect(isFolderSettingsView({ ...view, settings })).toBe(false);
    expect(isFolderSettingsView({ ...view, settings: [] })).toBe(true);
  });

  it('rejects a repeated canonical target even with a different property order and value', () => {
    expect(isFolderSettingsView({ ...view, settings: [row, { ...row, target: reordered, value: '' }] })).toBe(false);
  });

  it('keeps the v1 envelope closed and requires a boolean truncation flag', () => {
    for (const invalid of [{ version: 2 }, { extra: 1 }, { truncated: 0 }, { truncated: undefined }, { settings: {} }]) {
      expect(isFolderSettingsView({ ...view, ...invalid })).toBe(false);
    }
  });

  it('checks bounded display fields, target, revision and path while allowing new row fields', () => {
    const fits = (fields: Partial<FolderSettingRow> & { extra?: boolean }) =>
      isFolderSettingsView({ ...view, settings: [{ ...row, ...fields }] });
    expect(fits({ extra: true, description: 'd'.repeat(1000), label: 'l'.repeat(300), scope: 's'.repeat(300) })).toBe(true);
    for (const invalid of [
      { description: 'd'.repeat(1001) }, { label: '' }, { scope: '' }, { label: 'l'.repeat(301) }, { scope: 's'.repeat(301) },
      { target: { ...target, key: '..' } }, { value: 'a\nb' }, { revision: 'z'.repeat(64) },
    ]) expect(fits(invalid)).toBe(false);
  });
});

describe('folder reviews and receipts', () => {
  const change = { target, revision, expected: '/old', value: '/new/../path' };
  const admission = { operation, admission: revision, summary: { value: '/path' } };
  const receipt = { operation, subject: reordered, state: 'settled', applied: true };

  it.each([
    ['/new/../path', '/path', true], ['', '', true], ['', '/path', false], ['/path', '', false],
  ] as const)('reviews %j as %j only if both are clears or both paths', (value, reviewed, ok) => {
    expect(isFolderSettingAdmission({ ...admission, summary: { value: reviewed } }, { ...change, value })).toBe(ok);
  });

  it('requires a valid admission with exactly one checked summary value', () => {
    for (const invalid of [
      { summary: {} }, { summary: { value: '/path', extra: true } }, { summary: { value: 'a\nb' } },
      { admission: 'bad' }, { operation: 'bad' }, { extra: true },
    ]) expect(isFolderSettingAdmission({ ...admission, ...invalid }, change)).toBe(false);
  });

  it('binds receipts to the reviewed operation and exact target, without a result field', () => {
    expect(isFolderSettingReceipt(receipt, target, operation)).toBe(true);
    for (const invalid of [
      { operation: 'b'.repeat(36) }, { subject: { ...target, key: 'other' } }, { subject: { ...target, extra: 1 } },
      { result: undefined }, { result: {} }, { state: 'pending' }, { extra: true },
    ]) expect(isFolderSettingReceipt({ ...receipt, ...invalid }, target, operation)).toBe(false);
  });

  it('accepts pending receipts and only the folder setting error family on failure', () => {
    expect(isFolderSettingReceipt({ ...receipt, state: 'pending', applied: null }, target, operation)).toBe(true);
    const refused = { ...receipt, applied: false, error: 'folder_setting_unreadable' };
    expect(isFolderSettingReceipt(refused, target, operation)).toBe(true);
    expect(isFolderSettingReceipt({ ...refused, error: 'folder_unreadable' }, target, operation)).toBe(false);
  });
});
