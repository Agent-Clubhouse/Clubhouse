import { describe, expect, it } from 'vitest';
import { EDITOR_SETTINGS } from './settings-definitions';
import { EDITOR_PREFERENCES_LIMITS as LIMIT, isEditorPreferenceText, isEditorPreferencesSnapshot } from './remote-editor-preferences';
const pref = (value: string) => ({ stored: { state: 'absent', source: 'missing' }, default: value, resolved: { state: 'resolved', value, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
const view = () => ({ version: 1, state: 'recorded', scope: 'preferences', editorObserved: false, commandTreatment: 'text', editorCommand: pref(EDITOR_SETTINGS.defaults.editorCommand), editorName: pref(EDITOR_SETTINGS.defaults.editorName) });
const saved = (fallback: string, value: string) => ({ ...pref(fallback), stored: { state: 'stored', value }, resolved: { state: 'resolved', value, source: 'stored' } });
describe('inert editor preference text contract', () => {
  it('preserves literal shell/path-like data without interpreting, expanding or trimming it', () => {
    expect(isEditorPreferencesSnapshot(view())).toBe(true);
    for (const text of ['  $(touch PRIVATE); `echo x` & ~/$HOME/editor --wait  ', 'C:\\Program Files\\Editor\\editor.exe', '/missing/private/editor', '', '界💛']) {
      expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: saved('code', text) })).toBe(true);
    }
  });
  it('bounds both fields and the UTF-8 reply without truncating or normalizing text', () => {
    const command = '界'.repeat(LIMIT.commandChars), name = '界'.repeat(LIMIT.nameChars);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: saved('code', command), editorName: saved('VS Code', name) })).toBe(true);
    for (const text of ['\u0000', '\n', '\r', '\t', '\u007f', '\ud800', '\udfff']) expect(isEditorPreferenceText(text, LIMIT.commandChars)).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: saved('code', `${command}x`) })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorName: saved('VS Code', `${name}x`) })).toBe(false);
  });
  it('keeps unavailable evidence separate from defaults and never invents an observed executable', () => {
    const unknown = { ...pref('code'), stored: { state: 'unavailable', reason: 'unreadable' }, resolved: { state: 'unavailable', reason: 'unreadable' } };
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: unknown })).toBe(true);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: { ...unknown, resolved: pref('code').resolved } })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: { ...pref('code'), resolved: { state: 'resolved', value: 'vim', source: 'default' } } })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: { ...pref('code'), effective: { state: 'observed', value: '/bin/code', source: 'primary' } } })).toBe(false);
  });
  it('rejects unknown fields, executable/path receipts and expanded authority', () => {
    for (const extra of [{ resolvedPath: '/bin/code' }, { executable: true }, { args: [] }, { grant: true }, { cwd: '/PRIVATE' }]) expect(isEditorPreferencesSnapshot({ ...view(), ...extra })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), commandTreatment: 'executable' })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorObserved: true })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: { ...pref('code'), raw: 'PRIVATE' } })).toBe(false);
    expect(isEditorPreferencesSnapshot({ ...view(), editorCommand: { ...pref('code'), stored: { state: 'absent', source: 'missing', path: '/PRIVATE' } } })).toBe(false);
    expect(isEditorPreferencesSnapshot({ version: 1, state: 'unavailable', reason: 'PRIVATE_ERROR' })).toBe(false);
  });
});
