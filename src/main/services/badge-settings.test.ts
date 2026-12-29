import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', async () => (await import('../../../test/atomic-fs-mock')).settingsFs());

import * as fs from 'fs';
import { settingsFile } from './__test-utils__/settings-file.qa';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, saveSettings } from './badge-settings';

const file = settingsFile('badge-settings.json', getSettings);

describe('badge-settings', () => {
  beforeEach(resetAllSettingsStoresForTests);

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      const result = getSettings();
      expect(result).toEqual({
        enabled: true,
        pluginBadges: true,
        projectRailBadges: true,
      });
    });

    it('returns saved settings from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: false, pluginBadges: false, projectRailBadges: false }),
      );
      const result = getSettings();
      expect(result.enabled).toBe(false);
      expect(result.pluginBadges).toBe(false);
      expect(result.projectRailBadges).toBe(false);
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const result = getSettings();
      expect(result.enabled).toBe(true);
      expect(result.pluginBadges).toBe(true);
      expect(result.projectRailBadges).toBe(true);
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: false }));
      const result = getSettings();
      expect(result.enabled).toBe(false);
      expect(result.pluginBadges).toBe(true);
      expect(result.projectRailBadges).toBe(true);
    });

    it('reads from the correct file path', async () => {
      getSettings();
      file.expectRead();
    });
  });

  describe('saveSettings', () => {
    it('writes settings as JSON', async () => {
      await saveSettings({ enabled: false, pluginBadges: true, projectRailBadges: false });
      const written = file.written();
      expect(written.enabled).toBe(false);
      expect(written.pluginBadges).toBe(true);
      expect(written.projectRailBadges).toBe(false);
    });

    it('round-trips: saved settings can be read back', async () => {
      const settings = { enabled: false, pluginBadges: false, projectRailBadges: true };
      await saveSettings(settings);
      expect(getSettings()).toEqual(settings);
      expect(file.reload()).toEqual(settings);
    });

    it('keeps the per-project choices an earlier version saved', async () => {
      const projectOverrides = { proj_1: { enabled: false, pluginBadges: false } };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: true, pluginBadges: true, projectRailBadges: true, projectOverrides }));
      await saveSettings({ enabled: false, pluginBadges: true, projectRailBadges: true });
      const written = file.written();
      expect(written).toEqual({ enabled: false, pluginBadges: true, projectRailBadges: true, projectOverrides });
    });

    it('can toggle individual badge types independently', async () => {
      await saveSettings({ enabled: true, pluginBadges: false, projectRailBadges: true });
      const written = file.written();
      expect(written.pluginBadges).toBe(false);
      expect(written.projectRailBadges).toBe(true);
    });
  });
});
