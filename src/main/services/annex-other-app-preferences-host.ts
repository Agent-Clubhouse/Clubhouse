import { captureUpdatePreferences } from './remote-update-preferences-source';
import { captureClipboardSecurityPreferences } from './remote-clipboard-security-preferences-source';
import { captureEditorPreferences } from './remote-editor-preferences-source';
import { isOtherAppPreferences, type OtherAppPreferences } from '../../shared/remote-other-app-preferences';
const defaults = { update: captureUpdatePreferences, clipboard: captureClipboardSecurityPreferences, editor: captureEditorPreferences };
/** All recorded sources remain witnessed through the final private publication; unavailable stays unknown. */
export function createAnnexOtherAppPreferencesRead(overrides: Partial<typeof defaults> = {}) {
  const deps = { ...defaults, ...overrides };
  return (authorized: () => void) => {
    authorized();
    const update = deps.update(), clipboard = deps.clipboard(), editor = deps.editor();
    const data: OtherAppPreferences = structuredClone({ version: 1, update: update.snapshot(), clipboard: clipboard.snapshot(), editor: editor.snapshot() });
    if (!isOtherAppPreferences(data)) throw new Error('other_app_preferences_unavailable');
    const current = () => {
      authorized();
      if (data.update.state === 'recorded' && !update.current() || data.clipboard.state === 'recorded' && !clipboard.current() || data.editor.state === 'recorded' && !editor.current()) throw new Error('other_app_preferences_changed');
    };
    current(); return { data, assertRecoveryCurrent: current };
  };
}
