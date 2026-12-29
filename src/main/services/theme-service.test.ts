import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', async () => ({ ...(await import('../../../test/atomic-fs-mock')).settingsFs(), mkdirSync: vi.fn() }));

import * as fs from 'fs';
import { settingsFile } from './__test-utils__/settings-file.qa';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, saveSettings } from './theme-service';

const file = settingsFile('theme-settings.json', getSettings);

describe('theme-service', () => {
  beforeEach(resetAllSettingsStoresForTests);

  describe('getSettings', () => {
    it('returns default catppuccin-mocha when no file exists', async () => {
      const result = getSettings();
      expect(result).toEqual({ themeId: 'catppuccin-mocha' });
    });

    it('returns saved themeId from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ themeId: 'dracula' })
      );
      const result = getSettings();
      expect(result.themeId).toBe('dracula');
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      const result = getSettings();
      expect(result).toEqual({ themeId: 'catppuccin-mocha' });
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));
      const result = getSettings();
      expect(result.themeId).toBe('catppuccin-mocha');
    });
  });

  describe('saveSettings', () => {
    it('writes JSON to the settings path', async () => {
      await saveSettings({ themeId: 'nord' });
      const parsed = file.written();
      expect(parsed.themeId).toBe('nord');
    });

    it('persists each theme ID correctly', async () => {
      const themeIds = [
        'catppuccin-mocha',
        'catppuccin-latte',
        'solarized-dark',
        'terminal',
        'nord',
        'dracula',
        'tokyo-night',
        'gruvbox-dark',
      ] as const;

      for (const id of themeIds) {
        vi.clearAllMocks();
        await saveSettings({ themeId: id });
        expect(file.written().themeId).toBe(id);
      }
    });
  });
});
