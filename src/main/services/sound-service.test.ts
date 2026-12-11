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
vi.mock('./fs-utils');

import { pathExists } from './fs-utils';
import {
  getSettings,
  saveSettings,
  getAllSoundPacks,
  deleteSoundPack,
} from './sound-service';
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
    vi.mocked(pathExists).mockResolvedValue(false);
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

  describe('getAllSoundPacks', () => {
    it('returns empty array when sounds directory does not exist', async () => {
      vi.mocked(pathExists).mockResolvedValue(false);
      expect(await getAllSoundPacks()).toEqual([]);
    });

    it('discovers packs with valid sound files', async () => {
      vi.mocked(pathExists).mockImplementation(async (p) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('/sounds') || s.endsWith('/my-pack')) return true;
        return false;
      });
      vi.mocked(fsp.readdir).mockImplementation(async (p, _opts?) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('/sounds')) {
          return [
            { name: 'my-pack', isDirectory: () => true } as unknown as fs.Dirent,
          ] as unknown as fs.Dirent[] as any;
        }
        if (s.endsWith('/my-pack')) {
          return ['agent-done.mp3', 'error.wav', 'agent-wake.ogg', 'readme.txt'] as unknown as string[] as any;
        }
        return [] as any;
      });

      const packs = await getAllSoundPacks();
      expect(packs).toHaveLength(1);
      expect(packs[0].id).toBe('my-pack');
      expect(packs[0].name).toBe('my-pack');
      expect(packs[0].sounds['agent-done']).toBe('agent-done.mp3');
      expect(packs[0].sounds['error']).toBe('error.wav');
      expect(packs[0].sounds['agent-wake']).toBe('agent-wake.ogg');
      expect(packs[0].source).toBe('user');
    });

    it('reads name from manifest.json if available', async () => {
      vi.mocked(pathExists).mockImplementation(async (p) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('/sounds') || s.endsWith('/custom') || s.includes('manifest.json')) return true;
        return false;
      });
      vi.mocked(fsp.readdir).mockImplementation(async (p, _opts?) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('/sounds')) {
          return [
            { name: 'custom', isDirectory: () => true } as unknown as fs.Dirent,
          ] as unknown as fs.Dirent[] as any;
        }
        if (s.endsWith('/custom')) {
          return ['agent-done.ogg', 'manifest.json'] as unknown as string[] as any;
        }
        return [] as any;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p, _enc?) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.includes('manifest.json')) return JSON.stringify({ name: 'Custom Pack', author: 'Test' });
        throw new Error('ENOENT');
      });

      const packs = await getAllSoundPacks();
      expect(packs[0].name).toBe('Custom Pack');
      expect(packs[0].author).toBe('Test');
    });

    it('skips directories with no valid sound files', async () => {
      vi.mocked(pathExists).mockImplementation(async (p) => {
        const s = String(p).replace(/\\/g, '/');
        return s.endsWith('/sounds') || s.endsWith('/empty-dir');
      });
      vi.mocked(fsp.readdir).mockImplementation(async (p, _opts?) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.endsWith('/sounds')) {
          return [
            { name: 'empty-dir', isDirectory: () => true } as unknown as fs.Dirent,
          ] as unknown as fs.Dirent[] as any;
        }
        if (s.endsWith('/empty-dir')) {
          return ['readme.txt', 'notes.md'] as unknown as string[] as any;
        }
        return [] as any;
      });

      expect(await getAllSoundPacks()).toEqual([]);
    });
  });

  describe('deleteSoundPack', () => {
    it('deletes a user sound pack and cleans slot assignments', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.rm).mockResolvedValue(undefined);
      vi.mocked(fs.readFileSync).mockImplementation((p) => {
        const s = String(p).replace(/\\/g, '/');
        if (s.includes('sound-settings.json')) {
          return JSON.stringify({
            slotAssignments: {
              'agent-done': { packId: 'my-pack' },
              error: { packId: 'other-pack' },
            },
            eventSettings: {},
          });
        }
        throw new Error('ENOENT');
      });

      const result = await deleteSoundPack('my-pack');
      expect(result).toBe(true);
      expect(fsp.rm).toHaveBeenCalled();
      // Should save cleaned settings
      expect(fs.promises.writeFile).toHaveBeenCalled();
      const savedJson = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      const savedSettings = JSON.parse(savedJson);
      expect(savedSettings.slotAssignments['agent-done']).toBeUndefined();
      expect(savedSettings.slotAssignments.error?.packId).toBe('other-pack');
    });

    it('refuses to delete plugin packs', async () => {
      expect(await deleteSoundPack('plugin:test')).toBe(false);
    });

    it('returns false for non-existent packs', async () => {
      vi.mocked(pathExists).mockResolvedValue(false);
      expect(await deleteSoundPack('nonexistent')).toBe(false);
    });

    it('invokes assertAuthorized before removing the pack directory and aborts if it throws', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      await expect(
        deleteSoundPack('my-pack', () => {
          throw new Error('authorization_revoked');
        }),
      ).rejects.toThrow('authorization_revoked');
      expect(fsp.rm).not.toHaveBeenCalled();
    });
  });
});
