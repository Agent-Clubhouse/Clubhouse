import { useEffect } from 'react';
import { useNotificationStore } from '../../stores/notificationStore';
import { useBadgeStore } from '../../stores/badgeStore';
import { useBadgeSettingsStore } from '../../stores/badgeSettingsStore';
import { useSoundStore, NOTIFICATION_SOUND_EVENTS } from '../../stores/soundStore';
import { SOUND_EVENT_LABELS } from '../../../shared/types';
import { textRole } from '../../components/typography';
import { Spinner } from '../../components/Spinner';
import { SettingsPage, SettingsSection, SettingsField, SettingsToggleField } from './SettingsLayout';
import { Button } from '../../components/Button';

type NotificationToggleKey = keyof Omit<import('../../../shared/types').NotificationSettings, 'enabled' | 'playSound'>;

const TOGGLES: { key: NotificationToggleKey; also?: NotificationToggleKey; label: string; description: string }[] = [
  { key: 'permissionNeeded', label: 'An agent needs permission', description: '' },
  // One setting for a finished turn (#2763): both saved keys fire on the same event, so this sets them together.
  { key: 'agentIdle', also: 'agentStopped', label: 'An agent goes idle', description: 'When it finishes a turn.' },
  { key: 'agentError', label: 'A tool call fails', description: '' },
  { key: 'agentRequestedAttention', label: 'An agent asks for me', description: 'When it calls the notify_user tool.' },
];

function BadgeSettingsSection() {
  const enabled = useBadgeSettingsStore((s) => s.enabled);
  const pluginBadges = useBadgeSettingsStore((s) => s.pluginBadges);
  const saveAppSettings = useBadgeSettingsStore((s) => s.saveAppSettings);

  return (
    <SettingsSection title="Badges">
      <SettingsToggleField label="Show badges" help="Counts on the Dock icon."
        checked={enabled}
        onChange={(v) => saveAppSettings({ enabled: v })}
      />
      <SettingsToggleField label="Plugin badges" help="Counts that plugins add to the Dock icon."
        checked={pluginBadges}
        onChange={(v) => saveAppSettings({ pluginBadges: v })}
        disabled={!enabled}
      />
      <SettingsField label="Clear all badges" help="Remove every count from the Dock.">
        <Button onClick={() => useBadgeStore.getState().clearAll()} kind="ghost">
          Clear
        </Button>
      </SettingsField>
    </SettingsSection>
  );
}

// ── Sounds ─────────────────────────────────────────────────────────────

function SoundSection() {
  const settings = useSoundStore((s) => s.settings);
  const saveSettings = useSoundStore((s) => s.saveSettings);

  if (!settings) return null;

  return (
    <SettingsSection title="Sounds" meta="Notifications use your system's sound. Turn it off for any event.">
      {NOTIFICATION_SOUND_EVENTS.map((event) => {
        const eventSettings = settings.eventSettings[event];
        return (
          <SettingsToggleField key={event} label={SOUND_EVENT_LABELS[event]}
            aria-label={`${SOUND_EVENT_LABELS[event]} sound`}
            checked={eventSettings?.enabled !== false}
            onChange={(enabled) => saveSettings({
              eventSettings: { ...settings.eventSettings, [event]: { ...eventSettings, enabled } },
            })}
          />
        );
      })}
    </SettingsSection>
  );
}

// ── Main View ──────────────────────────────────────────────────────────

export function NotificationSettingsView() {
  const settings = useNotificationStore((s) => s.settings);
  const loadSettings = useNotificationStore((s) => s.loadSettings);
  const saveSettings = useNotificationStore((s) => s.saveSettings);
  const loadBadgeSettings = useBadgeSettingsStore((s) => s.loadSettings);
  const loadSoundSettings = useSoundStore((s) => s.loadSettings);

  useEffect(() => {
    loadSettings();
    loadBadgeSettings();
    loadSoundSettings();
  }, [loadSettings, loadBadgeSettings, loadSoundSettings]);

  if (!settings) {
    return <div className={`p-6 flex items-center gap-2 text-ctp-subtext0 ${textRole.body}`}><Spinner size="sm" /> Loading…</div>;
  }

  return (
    <SettingsPage title="Notifications & alerts" description="Desktop notifications, badges and sounds for every project.">
      <div className="mt-[22px]">
        <SettingsToggleField label="Desktop notifications" help="Show a system notification for the events below."
          checked={settings.enabled}
          onChange={(v) => saveSettings({ enabled: v })}
        />
      </div>

      <SettingsSection title="Notify me when">
        {TOGGLES.map(({ key, also, label, description }) => (
          <SettingsToggleField key={key} label={label} help={description || undefined}
            checked={settings[key] || (also ? settings[also] : false)}
            onChange={(v) => saveSettings(also ? { [key]: v, [also]: v } : { [key]: v })}
            disabled={!settings.enabled}
          />
        ))}
        <SettingsField label="Test notification" help="Check that your system lets Clubhouse notify you.">
          <Button
            onClick={() => window.clubhouse.app.sendNotification('Clubhouse', 'Notifications are working!', !settings.playSound)}
            kind="ghost"
          >
            Send test
          </Button>
        </SettingsField>
      </SettingsSection>

      <BadgeSettingsSection />

      <SoundSection />
    </SettingsPage>
  );
}
