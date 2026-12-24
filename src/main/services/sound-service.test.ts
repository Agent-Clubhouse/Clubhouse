import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { atomicFsPromises } from '../../../test/atomic-fs-mock';

// Mock electron before importing
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((key: string) => {
      if (key === 'userData') return '/tmp/test-userdata';
      if (key === 'home') return '/tmp/test-home';
      return '/tmp/test';
    }),
  },
}));

vi.mock('fs');
vi.mock('fs/promises');

import { getSettings, saveSettings } from './sound-service';
import { resetAllSettingsStoresForTests } from './settings-store';

describe('sound-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllSettingsStoresForTests();
    Object.assign(fs.promises, atomicFsPromises(fs.promises.writeFile));
    vi.mocked(fs.readdirSync).mockReturnValue([]);

    // Default: readFileSync throws (file not found)
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fsp.readdir).mockResolvedValue([]);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
  });

  describe('getSettings / saveSettings', () => {
    it('returns defaults when no settings file exists', () => {
      const settings = getSettings();
      expect(settings.slotAssignments).toEqual({});
      expect(settings.eventSettings['agent-done'].enabled).toBe(true);
      expect(settings.eventSettings['agent-done'].volume).toBe(80);
      expect(settings.eventSettings.error.enabled).toBe(true);
      expect(settings.eventSettings.permission.enabled).toBe(true);
      expect(settings.eventSettings['permission-granted'].enabled).toBe(true);
      expect(settings.eventSettings['permission-denied'].enabled).toBe(true);
      expect(settings.eventSettings['agent-wake'].enabled).toBe(true);
      expect(settings.eventSettings['agent-sleep'].enabled).toBe(true);
      expect(settings.eventSettings['agent-focus'].enabled).toBe(true);
      expect(settings.eventSettings.notification.enabled).toBe(true);
    });

    it('saves settings to file', async () => {
      const settings = getSettings();
      // getSettings() returns a frozen object — spread to get a mutable copy
      await saveSettings({ ...settings, slotAssignments: { 'agent-done': { packId: 'my-pack' } } });
      expect(fs.promises.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('sound-settings.json'),
        expect.stringContaining('"my-pack"'),
        'utf-8',
      );
    });

    it('loads saved sound-pack settings cleanly and keeps them on disk when saving', async () => {
      const saved = {
        activePack: 'legacy-pack',
        slotAssignments: { 'agent-done': { packId: 'missing-pack' }, 'agent-wake': { packId: 'plugin:chime' } },
        eventSettings: { 'agent-done': { enabled: true, volume: 30 } },
        projectOverrides: {
          'proj-1': { activePack: 'project-pack' },
          'proj-2': { slotAssignments: { error: { packId: 'retro' } } },
        },
      };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(saved));

      const settings = getSettings();
      expect(settings.eventSettings['agent-done']).toEqual({ enabled: true, volume: 30 });
      await saveSettings({
        ...settings,
        eventSettings: { ...settings.eventSettings, error: { enabled: false, volume: 80 } },
      });

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.activePack).toBe('legacy-pack');
      expect(written.slotAssignments).toEqual(saved.slotAssignments);
      expect(written.projectOverrides).toEqual(saved.projectOverrides);
      expect(written.eventSettings.error.enabled).toBe(false);
      expect(fsp.rm).not.toHaveBeenCalled();
    });

    it('adds missing eventSettings keys for new events on upgrade', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          slotAssignments: {},
          eventSettings: {
            'agent-done': { enabled: true, volume: 50 },
            error: { enabled: false, volume: 70 },
            permission: { enabled: true, volume: 80 },
            notification: { enabled: true, volume: 80 },
          },
        }),
      );
      const settings = getSettings();
      // Existing events should keep their values
      expect(settings.eventSettings['agent-done'].volume).toBe(50);
      expect(settings.eventSettings.error.enabled).toBe(false);
      // New events should get defaults
      expect(settings.eventSettings['permission-granted'].enabled).toBe(true);
      expect(settings.eventSettings['permission-granted'].volume).toBe(80);
      expect(settings.eventSettings['agent-wake'].enabled).toBe(true);
      expect(settings.eventSettings['agent-sleep'].enabled).toBe(true);
      expect(settings.eventSettings['agent-focus'].enabled).toBe(true);
    });
  });
});
