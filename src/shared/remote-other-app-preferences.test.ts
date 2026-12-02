import { expect, it } from 'vitest';
import { isOtherAppPreferences, OTHER_APP_PREFERENCES_LIMITS } from './remote-other-app-preferences';
import { otherPreferencesFixture, otherPreferencesUnavailable } from '../../test/other-app-preferences-fixture';
it('preserves three independently validated sources without inventing effective state', () => {
  expect(isOtherAppPreferences(otherPreferencesFixture())).toBe(true);
  expect(isOtherAppPreferences(otherPreferencesUnavailable())).toBe(true);
  const mixed = otherPreferencesFixture(); mixed.update = otherPreferencesUnavailable().update; expect(isOtherAppPreferences(mixed)).toBe(true);
});
it('rejects missing/extra fields, retired security keys, executable receipts and unknown source versions', () => {
  const value = otherPreferencesFixture();
  for (const candidate of [{ ...value, path: '/PRIVATE' }, { ...value, version: 2 }, { ...value, editor: undefined }, { ...value, clipboard: { ...value.clipboard, allowLocalFileWebviews: true } }, { ...value, editor: { ...value.editor, resolvedPath: '/PRIVATE' } }]) expect(isOtherAppPreferences(candidate)).toBe(false);
});
it('bounds the complete UTF-8 envelope while preserving literal command text', () => {
  const value = otherPreferencesFixture(); if (value.editor.state !== 'recorded') throw new Error('fixture');
  const command = '界'.repeat(4096); value.editor.editorCommand.stored = { state: 'stored', value: command }; value.editor.editorCommand.resolved = { state: 'resolved', value: command, source: 'stored' };
  expect(isOtherAppPreferences(value)).toBe(true); expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(OTHER_APP_PREFERENCES_LIMITS.responseBytes);
  value.editor.editorCommand.stored.value += 'x'; expect(isOtherAppPreferences(value)).toBe(false);
});
