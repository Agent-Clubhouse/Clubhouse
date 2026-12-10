import { useEffect, useRef, useState } from 'react';
import { Toggle } from '../../components/Toggle';
import { SettingsPage, SettingsSection, SettingsField, settingsError, settingsHelp, SETTING_NOT_SAVED_TEXT } from './SettingsLayout';
import { Button } from '../../components/Button';
import { DISPATCHER_DEBUG_FLAG, useDispatcherDebugStore } from '../dispatcher/dispatcherDebug';
import { openDispatcherSettings } from '../dispatcher/dispatcherNav';
import { ANTIGRAVITY_EXPERIMENTAL_FLAG } from '../../../shared/providers/antigravity';
import { VOICE_AZURE_FLAG, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG } from '../../../shared/voice';
import { VOICE_GROUP_CALLS_FLAG } from '../../../shared/voice-group';

const REMOTE_CALLS_LABEL = 'Allow calls from paired devices';
const REMOTE_CALLS_HELP = 'A paired phone or computer can talk with this computer\'s Dispatcher by voice, with the access it already has here. This computer starts each call with its own OpenAI key, which never leaves it; the caller\'s audio goes to OpenAI directly. Voice never approves anything: approvals are tapped on the device, under this computer\'s rules. Off by default.';

/** Feature definitions for the experimental settings page. */
export const EXPERIMENTAL_FEATURES: Array<{
  id: string;
  label: string;
  description: string;
}> = [
  {
    id: 'goobers',
    label: 'Goobers',
    description: 'Monitor and control a local Goobers instance from an app-level panel. Not available on Windows. Requires app restart.',
  },
  {
    id: DISPATCHER_DEBUG_FLAG,
    label: 'Dispatcher debug view',
    description: 'Adds a sidebar row for the Dispatcher\'s controller, whose chat opens read-only, and shows the tool calls, Clubhouse updates and agents\' raw news the Dispatcher\'s chat hides, marked as debug. Changes nothing the Dispatcher does.',
  },
  {
    id: ANTIGRAVITY_EXPERIMENTAL_FLAG,
    label: 'Antigravity CLI',
    description: 'Lists Google\'s Antigravity CLI (agy) under CLIs in Agents & CLIs, where you can turn it on. Its agents run in Chat or Terminal view. Clubhouse never turns it on or picks it for you. Requires app restart.',
  },
  {
    id: VOICE_DISPATCHER_FLAG,
    label: 'Voice with the Dispatcher',
    description: 'Experimental. Talk with the Dispatcher by voice through OpenAI, using OPENAI_API_KEY from your environment. Your audio and conversation are sent to OpenAI, and the microphone is used only during a call.',
  },
  {
    id: VOICE_AZURE_FLAG,
    label: 'Azure Voice Live',
    description: 'Experimental. Adds Microsoft Azure Voice Live as a voice provider in Dispatcher settings when Voice with the Dispatcher is on. Uses your own Foundry resource endpoint and existing Azure CLI sign-in (no API keys). Your audio goes to Microsoft Azure. Paired-device (phone) calls are not available for Azure.',
  },
  {
    id: VOICE_GROUP_CALLS_FLAG,
    label: 'Group voice calls',
    description: 'Experimental. Talk with two Dispatchers in one call when Voice with the Dispatcher is on: during a call, tap Add. Each Dispatcher uses its own computer\'s voice provider and voice, and you confirm where your audio goes before another one joins. One Dispatcher speaks at a time. Voice never approves anything.',
  },
];

export function ExperimentalSettingsView() {
  const [settings, setSettings] = useState<Record<string, boolean>>({});
  const [loaded, setLoaded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    window.clubhouse.app.getExperimentalSettings().then((s) => {
      setSettings(s);
      setLoaded(true);
    });
  }, []);

  const handleToggle = async (id: string, enabled: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    let previous = settings;
    const updated = { ...settings, [id]: enabled };
    setSettings(updated);
    setSaveFailed(false);
    try {
      previous = await window.clubhouse.app.getExperimentalSettings();
      const next = { ...previous, [id]: enabled };
      await window.clubhouse.app.saveExperimentalSettings(next);
      setSettings(next);
      // Shown at once, no restart.
      if (id === DISPATCHER_DEBUG_FLAG) useDispatcherDebugStore.getState().setOn(enabled);
    } catch {
      // telemetry-exempt: shown to the user, and the switch goes back to what's saved.
      setSettings(previous);
      setSaveFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const handleRestart = () => {
    window.clubhouse.app.restart();
  };

  if (!loaded) return null;

  return (
    <SettingsPage
      title="Experimental"
      description="These features are unstable and may be buggy. Use at your own risk."
    >
      <p className="text-xs text-ctp-overlay1 mt-3">
        Experimental features may change or go away in future releases. Turning one on or off may need a restart to take full effect.
      </p>

      {saveFailed && <p className={`${settingsError} mt-3`} role="alert">{SETTING_NOT_SAVED_TEXT}</p>}

      <SettingsSection title="Features">
        {EXPERIMENTAL_FEATURES.map(({ id, label, description }) => (
          <SettingsField key={id} label={label} help={description}>
            <Toggle
              aria-label={label}
              checked={!!settings[id]}
              disabled={saving}
              onChange={(enabled) => handleToggle(id, enabled)}
            />
          </SettingsField>
        ))}
      </SettingsSection>

      {settings[VOICE_DISPATCHER_FLAG] && (
        <p className={`${settingsHelp} mt-3`} data-testid="voice-settings-pointer">
          Voice&apos;s provider, key and voice are in Dispatcher settings.{' '}
          <Button kind="ghost" onClick={openDispatcherSettings}>Open Dispatcher settings</Button>
        </p>
      )}

      {settings[VOICE_DISPATCHER_FLAG] && (
        <SettingsSection title="Calls from paired devices">
          <SettingsField label={REMOTE_CALLS_LABEL} help={REMOTE_CALLS_HELP}>
            <Toggle
              aria-label={REMOTE_CALLS_LABEL}
              checked={!!settings[VOICE_REMOTE_CALLS_FLAG]}
              disabled={saving}
              onChange={(enabled) => handleToggle(VOICE_REMOTE_CALLS_FLAG, enabled)}
            />
          </SettingsField>
        </SettingsSection>
      )}

      <SettingsSection title="Apply changes">
        <SettingsField label="Restart Clubhouse" help="Restart Clubhouse to apply experimental feature changes.">
          <Button onClick={handleRestart} kind="ghost">
            Restart
          </Button>
        </SettingsField>
      </SettingsSection>
    </SettingsPage>
  );
}
