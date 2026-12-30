import { useThemeStore } from '../../stores/themeStore';
import { useEffect, useRef, useState } from 'react';
import { SettingsPage, SettingsSection, SettingsField, SettingsToggleField, settingsError, SETTING_NOT_SAVED_TEXT } from './SettingsLayout';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { DISPATCHER_DEBUG_FLAG, useDispatcherDebugStore } from '../dispatcher/dispatcherDebug';

/** Feature definitions for the experimental settings page. */
export const EXPERIMENTAL_FEATURES: Array<{
  id: string;
  label: string;
  description: string;
}> = [
  {
    id: DISPATCHER_DEBUG_FLAG,
    label: 'Dispatcher debug view',
    description: 'Adds a sidebar row for the Dispatcher\'s controller, whose chat opens read-only, and shows the tool calls, Clubhouse updates and agents\' raw news the Dispatcher\'s chat hides, marked as debug. Changes nothing the Dispatcher does.',
  },
];

export function ExperimentalSettingsView() {
  const [settings, setSettings] = useState<Record<string, boolean>>({});
  const [loaded, setLoaded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const pairedThemes = useThemeStore((s) => !!s.paired);
  const changeSelection = useThemeStore((s) => s.changeSelection);

  const togglePairs = async (on: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      await changeSelection({ pairedThemes: on });
    } catch {
      // telemetry-exempt: the settings page displays the failed save.
      setSaveFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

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
      <p className={`${textRole.help} mt-3`}>
        Experimental features may change or go away in future releases. Turning one on or off may need a restart to take full effect.
      </p>

      {saveFailed && <p className={`${settingsError} mt-3`} role="alert">{SETTING_NOT_SAVED_TEXT}</p>}

      <SettingsSection title="Features">
        <SettingsToggleField label="Paired themes"
          help="Group built-in themes by mood and choose Light, Dark, or Match my computer in Display & UI. Turn this off to restore your previous theme. Turning off Preview pauses paired themes."
          checked={pairedThemes}
          disabled={saving}
          onChange={togglePairs}
        />
        {EXPERIMENTAL_FEATURES.map(({ id, label, description }) => (
          <SettingsToggleField key={id} label={label} help={description}
            checked={!!settings[id]}
            disabled={saving}
            onChange={(enabled) => handleToggle(id, enabled)}
          />
        ))}
      </SettingsSection>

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
