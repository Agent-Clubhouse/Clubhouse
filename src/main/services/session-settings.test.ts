import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
}));

vi.mock('fs', async () => {
  const { atomicFsPromises } = await import('../../../test/atomic-fs-mock');
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    promises: {
      ...atomicFsPromises(writeFile),
      writeFile,
    },
  };
});

import * as fs from 'fs';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, updateSettings } from './session-settings';

describe('session-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllSettingsStoresForTests();
  });

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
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
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const result = getSettings();
      expect(result.projectOverrides).toBeUndefined();
    });

    it('reads from the correct file path', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      getSettings();
      expect(vi.mocked(fs.readFileSync)).toHaveBeenCalledWith(
        path.join('/tmp/test-app', 'session-settings.json'),
        'utf-8',
      );
    });
  });

  describe('updateSettings', () => {
    it('writes settings as JSON', async () => {
      await updateSettings(() => ({ promptForName: true }));
      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        expect.stringContaining('session-settings.json'),
        expect.any(String),
        'utf-8',
      );
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.promptForName).toBe(true);
    });

    it('round-trips: saved settings can be read back', async () => {
      const settings = { promptForName: true };
      await updateSettings(() => (settings));
      const written = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      vi.mocked(fs.readFileSync).mockReturnValue(written);
      expect(getSettings()).toEqual(settings);
    });

    it('can save settings with projectOverrides', async () => {
      const settings = {
        promptForName: false,
        projectOverrides: { '/project': true },
      };
      await updateSettings(() => (settings));
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.projectOverrides).toEqual({ '/project': true });
    });
  });
});
