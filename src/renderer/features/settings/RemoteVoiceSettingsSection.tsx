/**
 * Dispatcher settings > Voice for a paired computer (#5643): the same switches
 * as the local Voice section, through that computer's /api/v1/app/settings
 * catalog. "Allow calls from paired devices" is shown read-only there: it is a
 * permission for paired devices, so only that computer changes it. The voice
 * provider and voice are chosen on that computer. A host from before v1.0
 * has no voice rows, and the section is left out.
 */
import { REMOTE_CALLS_LABEL, VOICE_SWITCH_HELP, VOICE_SWITCH_LABEL } from './DispatcherVoiceSection';
import { SettingsSection, settingsHelp } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';

export function RemoteVoiceSettingsSection({ fingerprint, hostName, connected, generation }: { fingerprint: string; hostName: string; connected: boolean; generation: number }) {
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, generation);
  const voiceRow = controller.settings?.catalog?.find((row) => row.key === 'experimental.voiceDispatcher');
  // A host from before voice left Experimental has no voice rows here.
  if (controller.settings && !voiceRow) return null;
  const voiceOn = voiceRow?.effective === true;
  return (
    <SettingsSection title="Voice">
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />
      <RemoteCatalogField settingKey="experimental.voiceDispatcher" labelOverride={VOICE_SWITCH_LABEL} helpOverride={VOICE_SWITCH_HELP} hostName={hostName} controller={controller} connected={connected} />
      {voiceOn && (
        <>
          <RemoteCatalogField settingKey="experimental.voiceRemoteCalls" labelOverride={REMOTE_CALLS_LABEL} hostName={hostName} controller={controller} connected={connected} />
          <p className={settingsHelp} data-testid="remote-voice-provider-note">The voice provider and voice are chosen on {hostName}.</p>
        </>
      )}
    </SettingsSection>
  );
}
