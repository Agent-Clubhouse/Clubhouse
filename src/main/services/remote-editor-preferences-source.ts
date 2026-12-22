/** Fixed editor metadata only: no process launch, executable discovery, path expansion or settings-store load. */
import * as path from 'path';
import { EDITOR_SETTINGS } from '../../shared/settings-definitions';
import { capturePassivePreferences, passiveField, passiveKey, passivePreference, readPassiveJsonFile, type PassiveJson } from './passive-json-file';
import { EDITOR_PREFERENCES_LIMITS, isEditorPreferenceText, isEditorPreferencesSnapshot, type EditorPreferencesSnapshot, type EditorPreferencesView } from '../../shared/remote-editor-preferences';

const preference = (file: PassiveJson, key: 'editorCommand' | 'editorName', maximum: number) => passivePreference(passiveField<string>(file, key, value =>
  isEditorPreferenceText(value, maximum) ? undefined : typeof value === 'string' && value.length > maximum ? 'limit' : 'invalid'), EDITOR_SETTINGS.defaults[key]);
function capture(root: string) {
  const file = readPassiveJsonFile([root], path.join(root, EDITOR_SETTINGS.filename), EDITOR_PREFERENCES_LIMITS.primaryBytes);
  const view: EditorPreferencesView = { version: 1, state: 'recorded', scope: 'preferences', editorObserved: false, commandTreatment: 'text',
    editorCommand: preference(file, 'editorCommand', EDITOR_PREFERENCES_LIMITS.commandChars), editorName: preference(file, 'editorName', EDITOR_PREFERENCES_LIMITS.nameChars) };
  if (!isEditorPreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: passiveKey([root, file.key, EDITOR_SETTINGS.defaults]), view };
}
/** Future transport must bind its original human/window/pair receipt. Command text grants no executable authority. */
export const captureEditorPreferences = (): { current(): boolean; snapshot(): EditorPreferencesSnapshot } => capturePassivePreferences(capture);
