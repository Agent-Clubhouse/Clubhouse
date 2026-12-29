import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', async () => ({ ...(await import('../../../test/atomic-fs-mock')).settingsFs(), mkdirSync: vi.fn() }));

import * as fs from 'fs';
import { settingsFile } from './__test-utils__/settings-file.qa';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, saveSettings } from './log-settings';

const defaults = { enabled: true, namespaces: {}, retention: 'medium', minLogLevel: 'info', telemetryRecording: true, telemetryLevel: 'standard' } as const;
const file = settingsFile('logging-settings.json', getSettings);

describe('log-settings', () => {
  beforeEach(resetAllSettingsStoresForTests);

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      const result = getSettings();
      expect(result).toEqual(defaults);
    });

    it('returns saved settings from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: false, namespaces: { 'app:test': false } }),
      );
      const result = getSettings();
      expect(result.enabled).toBe(false);
      expect(result.namespaces['app:test']).toBe(false);
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      const result = getSettings();
      expect(result).toEqual(defaults);
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: false }));
      const result = getSettings();
      expect(result.enabled).toBe(false);
      expect(result.namespaces).toEqual({});
      expect(result.retention).toBe('medium');
      expect(result.minLogLevel).toBe('info');
    });
  });

  describe('saveSettings', () => {
    it('writes JSON to the settings path', async () => {
      const settings = { ...defaults, enabled: false, namespaces: { 'app:ipc': false } };
      await saveSettings(settings);
      const parsed = file.written();
      expect(parsed.enabled).toBe(false);
      expect(parsed.namespaces['app:ipc']).toBe(false);
      expect(parsed).toEqual(settings);
    });
  });
});
