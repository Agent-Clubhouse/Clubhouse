import { isUpdatePreferencesSnapshot, type UpdatePreferencesSnapshot } from './remote-update-preferences';
import { isClipboardSecurityPreferencesSnapshot, type ClipboardSecurityPreferencesSnapshot } from './remote-clipboard-security-preferences';
import { isEditorPreferencesSnapshot, type EditorPreferencesSnapshot } from './remote-editor-preferences';
export const OTHER_APP_PREFERENCES_LIMITS = { responseBytes: 48 * 1024 } as const;
/** Three independent saved-file sources. No runtime observation or mutation authority is added. */
export interface OtherAppPreferences {
  version: 1;
  update: UpdatePreferencesSnapshot;
  clipboard: ClipboardSecurityPreferencesSnapshot;
  editor: EditorPreferencesSnapshot;
}
export function isOtherAppPreferences(v: unknown): v is OtherAppPreferences {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const value = v as Record<string, unknown>;
  return Object.keys(value).length === 4 && Object.keys(value).every(k => ['version', 'update', 'clipboard', 'editor'].includes(k)) && value.version === 1
    && isUpdatePreferencesSnapshot(value.update) && isClipboardSecurityPreferencesSnapshot(value.clipboard) && isEditorPreferencesSnapshot(value.editor)
    && new TextEncoder().encode(JSON.stringify(value)).length <= OTHER_APP_PREFERENCES_LIMITS.responseBytes;
}
