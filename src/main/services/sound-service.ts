import { createSettingsStore } from './settings-store';
import { SoundSettings, ALL_SOUND_EVENTS } from '../../shared/types';

const DEFAULT_EVENT_SETTINGS = {
  enabled: true,
  volume: 80,
};

const defaultSettings: SoundSettings = {
  slotAssignments: {},
  eventSettings: {
    'agent-done': { ...DEFAULT_EVENT_SETTINGS },
    'error': { ...DEFAULT_EVENT_SETTINGS },
    'permission': { ...DEFAULT_EVENT_SETTINGS },
    'permission-granted': { ...DEFAULT_EVENT_SETTINGS },
    'permission-denied': { ...DEFAULT_EVENT_SETTINGS },
    'agent-wake': { ...DEFAULT_EVENT_SETTINGS },
    'agent-sleep': { ...DEFAULT_EVENT_SETTINGS },
    'agent-focus': { ...DEFAULT_EVENT_SETTINGS },
    'notification': { ...DEFAULT_EVENT_SETTINGS },
  },
};

/**
 * Fill in the per-event switches for users upgrading from older versions. Pack
 * choices (`activePack`, `slotAssignments`, `projectOverrides`) are no longer
 * read, and are left as saved.
 */
function migrateSettings(raw: Record<string, unknown>): SoundSettings {
  const settings = raw as unknown as SoundSettings;

  // Ensure slotAssignments exists
  if (!settings.slotAssignments) {
    settings.slotAssignments = {};
  }

  // Ensure all event keys exist in eventSettings
  if (!settings.eventSettings) {
    settings.eventSettings = { ...defaultSettings.eventSettings };
  } else {
    for (const event of ALL_SOUND_EVENTS) {
      if (!settings.eventSettings[event]) {
        settings.eventSettings[event] = { ...DEFAULT_EVENT_SETTINGS };
      }
    }
  }

  return settings;
}

const store = createSettingsStore<SoundSettings>('sound-settings.json', defaultSettings, migrateSettings, { audit: { key: 'sound' } });

export const getSettings = store.get;
export const saveSettings = store.save;
