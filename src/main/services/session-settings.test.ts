import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', async () => (await import('../../../test/atomic-fs-mock')).settingsFs());

import * as fs from 'fs';
import { settingsFile } from './__test-utils__/settings-file.qa';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, updateSettings } from './session-settings';

const file = settingsFile('session-settings.json', getSettings);

describe('session-settings', () => {
  beforeEach(resetAllSettingsStoresForTests);

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      const result = getSettings();
      expect(result).toEqual({ promptForName: false });
    });

    it('returns saved settings from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ promptForName: true }),
      );
      const result = getSettings();
      expect(result.promptForName).toBe(true);
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const result = getSettings();
      expect(result.promptForName).toBe(false);
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
        projectOverrides: { '/project': true },
      }));
      const result = getSettings();
      expect(result.promptForName).toBe(false);
      expect(result.projectOverrides).toEqual({ '/project': true });
    });

    it('does not include projectOverrides by default', async () => {
      const result = getSettings();
      expect(result.projectOverrides).toBeUndefined();
    });

    it('reads from the correct file path', async () => {
      getSettings();
      file.expectRead();
    });
  });

  describe('updateSettings', () => {
    it('writes settings as JSON', async () => {
      await updateSettings(() => ({ promptForName: true }));
      const written = file.written();
      expect(written.promptForName).toBe(true);
    });

    it('round-trips: saved settings can be read back', async () => {
      const settings = { promptForName: true };
      await updateSettings(() => (settings));
      expect(getSettings()).toEqual(settings);
      expect(file.reload()).toEqual(settings);
    });

    it('can save settings with projectOverrides', async () => {
      const settings = {
        promptForName: false,
        projectOverrides: { '/project': true },
      };
      await updateSettings(() => (settings));
      const written = file.written();
      expect(written.projectOverrides).toEqual({ '/project': true });
    });
  });
});
