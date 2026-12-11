import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useSoundStore, mapNotificationToSoundEvent, isNotificationSoundOff, NOTIFICATION_SOUND_EVENTS } from './soundStore';
import { SoundSettings } from '../../shared/types';

const mockGetSoundSettings = vi.fn();
const mockSaveSoundSettings = vi.fn();

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      app: {
        getSoundSettings: mockGetSoundSettings,
        saveSoundSettings: mockSaveSoundSettings,
      },
    },
  },
  writable: true,
});

/** What a profile that used sound packs has saved. */
const SAVED_PACK_SETTINGS = {
  activePack: 'legacy-pack',
  slotAssignments: { 'agent-done': { packId: 'missing-pack' } },
  eventSettings: {
    'agent-done': { enabled: true, volume: 30 },
    error: { enabled: false, volume: 80 },
    permission: { enabled: true, volume: 80 },
    notification: { enabled: true, volume: 80 },
  },
  projectOverrides: { 'proj-1': { slotAssignments: { error: { packId: 'retro' } } } },
} as unknown as SoundSettings;

describe('soundStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSoundStore.setState({ settings: null });
  });

  it('loads saved sound-pack settings as they are', async () => {
    mockGetSoundSettings.mockResolvedValue(SAVED_PACK_SETTINGS);
    await useSoundStore.getState().loadSettings();
    expect(useSoundStore.getState().settings).toEqual(SAVED_PACK_SETTINGS);
  });

  it('keeps the saved pack choices when a switch is saved', async () => {
    useSoundStore.setState({ settings: SAVED_PACK_SETTINGS });
    mockSaveSoundSettings.mockResolvedValue(undefined);
    const eventSettings = { ...SAVED_PACK_SETTINGS.eventSettings, permission: { enabled: false, volume: 80 } };

    await useSoundStore.getState().saveSettings({ eventSettings });

    expect(mockSaveSoundSettings).toHaveBeenCalledWith({ ...SAVED_PACK_SETTINGS, eventSettings });
  });

  it('does not save before the settings are loaded', async () => {
    await useSoundStore.getState().saveSettings({ slotAssignments: {} });
    expect(mockSaveSoundSettings).not.toHaveBeenCalled();
  });
});

describe('mapNotificationToSoundEvent', () => {
  it('maps notification kinds to sound events', () => {
    expect(mapNotificationToSoundEvent('stop')).toBe('agent-done');
    expect(mapNotificationToSoundEvent('tool_error')).toBe('error');
    expect(mapNotificationToSoundEvent('permission_request')).toBe('permission');
    expect(mapNotificationToSoundEvent('notification')).toBe('notification');
    expect(mapNotificationToSoundEvent('attention')).toBe('notification');
  });

  it('returns null for kinds with no sound', () => {
    expect(mapNotificationToSoundEvent('pre_tool')).toBeNull();
    expect(mapNotificationToSoundEvent('post_tool')).toBeNull();
  });

  it('offers a switch for every event a notification can map to', () => {
    const mapped = ['stop', 'tool_error', 'permission_request', 'attention'].map(mapNotificationToSoundEvent);
    expect([...NOTIFICATION_SOUND_EVENTS].sort()).toEqual([...mapped].sort());
  });
});

describe('isNotificationSoundOff', () => {
  it('is on until the person switches the event off', () => {
    expect(isNotificationSoundOff(null, 'stop')).toBe(false);
    expect(isNotificationSoundOff(SAVED_PACK_SETTINGS, 'stop')).toBe(false);
    expect(isNotificationSoundOff(SAVED_PACK_SETTINGS, 'tool_error')).toBe(true);
  });

  it('ignores kinds with no sound event', () => {
    expect(isNotificationSoundOff(SAVED_PACK_SETTINGS, 'pre_tool')).toBe(false);
  });
});
