/** A paired computer's editor and keyboard shortcut choices, which can only be read from here. */
import type { ClipboardPreference } from '../../../shared/remote-clipboard-security-preferences';
import type { EditorTextPreference } from '../../../shared/remote-editor-preferences';
import { isOtherAppPreferences, type OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { answerOf, useRemoteRead } from '../../hooks/useRemoteRead';
import { SettingsBlock, SettingsField, settingsHelp, SettingsPage, SettingsSection } from './SettingsLayout';
import { remoteControlReason } from './remoteCapabilityReasons';
import { lastAnswer, type RemotePageProps, Status } from './remotePageParts';

function formatPrefValue(v: string | boolean): string {
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  return v === '' ? 'Empty' : v;
}

function describePreference(pref: EditorTextPreference | ClipboardPreference): string {
  if (pref.resolved.state === 'resolved') return formatPrefValue(pref.resolved.value);
  if (pref.stored.state === 'stored') return formatPrefValue(pref.stored.value);
  return 'Unavailable';
}

function useOtherAppPreferences(page: RemotePageProps, failed: string) {
  const read = useRemoteRead(page, () => answerOf<OtherAppPreferences>(
    window.clubhouse.annexClient.getOtherAppPreferences(page.fingerprint), isOtherAppPreferences,
  ), failed);
  return { ...read, value: lastAnswer(read) };
}

export function RemoteEditorSettingsView(page: RemotePageProps) {
  const { hostName, connected } = page;
  const { value, error, loading, reload } = useOtherAppPreferences(page, `Could not read editor preferences on ${hostName}. It may be offline or need a newer Clubhouse.`);

  return (
    <SettingsPage
      title="External editor"
      description="Read-only external editor preferences from this computer."
      actions={<Button kind="ghost" disabled={!connected} onClick={() => void reload()}>Refresh</Button>}
      testId="remote-editor-settings"
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to read its editor preferences.</p>}
      {loading && <p role="status" className={`${settingsHelp} mt-3`}>Reading editor preferences from {hostName}…</p>}
      {error && <p role="status" className={`${settingsHelp} mt-3`}>{error}</p>}

      <SettingsSection title="Editor">
        {value?.editor.state === 'unavailable' ? (
          <SettingsBlock>
            <Status>Editor preferences on {hostName} are unavailable ({value.editor.reason}).</Status>
          </SettingsBlock>
        ) : value ? (
          <>
            <SettingsField label="Editor name" help={remoteControlReason('app.editor.preset', hostName)}>
              <span className={textRole.caption}>{describePreference(value.editor.editorName)}</span>
            </SettingsField>
            <SettingsField label="Editor command" help={remoteControlReason('app.editor.custom-command', hostName)}>
              <span className={`${textRole.caption} font-mono break-all`}>{describePreference(value.editor.editorCommand)}</span>
            </SettingsField>
          </>
        ) : (
          <SettingsField label="External editor" help={remoteControlReason('app.editor.preset', hostName)} disabled />
        )}
      </SettingsSection>

      <SettingsSection title="HTML previews">
        <SettingsField
          label="Remembered remote content choices"
          help={remoteControlReason('app.editor.html-preview-choices', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

export function RemoteKeyboardShortcutsSettingsView(page: RemotePageProps) {
  const { hostName, connected } = page;
  const { value, error, loading, reload } = useOtherAppPreferences(page, `Could not read clipboard preference on ${hostName}.`);
  const clipboard = value?.clipboard;
  const status = !connected ? `Reconnect to ${hostName} to read its clipboard preference.`
    : loading ? `Reading clipboard preference from ${hostName}…`
      : error ?? (clipboard?.state === 'unavailable' ? `Clipboard preference on ${hostName} is unavailable (${clipboard.reason}).` : null);

  return (
    <SettingsPage
      title="Keyboard shortcuts"
      description="Keyboard bindings and clipboard compatibility."
      actions={<Button kind="ghost" disabled={!connected} onClick={() => void reload()}>Refresh</Button>}
      testId="remote-keyboard-shortcuts-settings"
    >
      <SettingsSection title="Clipboard">
        {status && <SettingsBlock><Status>{status}</Status></SettingsBlock>}
        {clipboard?.state === 'recorded' && (
          <SettingsField label="Clipboard compatibility" help={remoteControlReason('app.keyboard-shortcuts.clipboard-compat', hostName)}>
            <span className={textRole.caption}>{describePreference(clipboard.clipboardCompat)}</span>
          </SettingsField>
        )}
      </SettingsSection>

      <SettingsSection title="Shortcuts">
        <SettingsField
          label="App and plugin shortcuts"
          help={remoteControlReason('app.keyboard-shortcuts.app-binding', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}
