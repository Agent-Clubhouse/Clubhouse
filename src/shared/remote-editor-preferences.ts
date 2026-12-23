/** External editor preferences only. Command text is inert data, never executable or a resolved path. */
import { EDITOR_SETTINGS } from './settings-definitions';
import { isRecord } from './records';
import { exactKeys, isSavedPreference, isUnavailablePreferences, type SavedPreference, type UnavailablePreferences } from './remote-saved-preference';
export const EDITOR_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 32 * 1024, commandChars: 4096, nameChars: 512 } as const;
export type EditorTextPreference = SavedPreference<string>;
export interface EditorPreferencesView {
  version: 1; state: 'recorded'; scope: 'preferences'; editorObserved: false; commandTreatment: 'text';
  editorCommand: EditorTextPreference;
  editorName: EditorTextPreference;
}
export type EditorPreferencesSnapshot = EditorPreferencesView | UnavailablePreferences;
/** No trimming, shell parsing, expansion, executable lookup or path normalization. */
export const isEditorPreferenceText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !/[\ud800-\udfff]/u.test(v)
  && [...v].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
const preference = (v: unknown, fallback: string, max: number): v is EditorTextPreference =>
  isSavedPreference(v, (value): value is string => isEditorPreferenceText(value, max)) && v.default === fallback;
export function isEditorPreferencesSnapshot(v: unknown): v is EditorPreferencesSnapshot {
  if (!isRecord(v) || v.version !== 1) return false;
  return isUnavailablePreferences(v) || exactKeys(v, ['version', 'state', 'scope', 'editorObserved', 'commandTreatment', 'editorCommand', 'editorName']) && v.state === 'recorded' && v.scope === 'preferences' && v.editorObserved === false && v.commandTreatment === 'text'
    && preference(v.editorCommand, EDITOR_SETTINGS.defaults.editorCommand, EDITOR_PREFERENCES_LIMITS.commandChars)
    && preference(v.editorName, EDITOR_SETTINGS.defaults.editorName, EDITOR_PREFERENCES_LIMITS.nameChars)
    && new TextEncoder().encode(JSON.stringify(v)).length <= EDITOR_PREFERENCES_LIMITS.responseBytes;
}
