import { create } from 'zustand';
import { SoundSettings, SoundEvent } from '../../shared/types';

/**
 * Per-event on/off for notification sounds. Every notification uses the
 * operating system's sound; pack choices saved by older versions are carried
 * along unread so that saving here keeps them on disk.
 */
interface SoundState {
  settings: SoundSettings | null;

  loadSettings: () => Promise<void>;
  saveSettings: (partial: Partial<SoundSettings>) => Promise<void>;
}

export const useSoundStore = create<SoundState>((set, get) => ({
  settings: null,

  loadSettings: async () => {
    const settings = await window.clubhouse.app.getSoundSettings();
    set({ settings });
  },

  saveSettings: async (partial) => {
    const current = get().settings;
    if (!current) return;
    const merged = { ...current, ...partial };
    set({ settings: merged });
    await window.clubhouse.app.saveSoundSettings(merged);
  },
}));

/** The sound events that come with a system notification, so can be switched off. */
export const NOTIFICATION_SOUND_EVENTS: readonly SoundEvent[] = ['agent-done', 'error', 'permission', 'notification'];

/**
 * Map notification event kinds to sound events.
 */
export function mapNotificationToSoundEvent(eventKind: string): SoundEvent | null {
  switch (eventKind) {
    case 'stop': return 'agent-done';
    case 'tool_error': return 'error';
    case 'permission_request': return 'permission';
    case 'notification': return 'notification';
    case 'attention': return 'notification';
    default: return null;
  }
}

/** Whether the person switched off the sound for this kind of notification. */
export function isNotificationSoundOff(settings: SoundSettings | null, eventKind: string): boolean {
  const event = mapNotificationToSoundEvent(eventKind);
  return !!event && settings?.eventSettings?.[event]?.enabled === false;
}
