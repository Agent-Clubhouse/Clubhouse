import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useBadgeSettingsStore } from './badgeSettingsStore';

// Mock the window.clubhouse API
const mockGetBadgeSettings = vi.fn();
const mockSaveBadgeSettings = vi.fn();

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      app: {
        getBadgeSettings: mockGetBadgeSettings,
        saveBadgeSettings: mockSaveBadgeSettings,
      },
    },
  },
  writable: true,
});

function getState() {
  return useBadgeSettingsStore.getState();
}

function reset() {
  useBadgeSettingsStore.setState({
    enabled: true,
    pluginBadges: true,
    projectRailBadges: true,
  });
  vi.clearAllMocks();
}

describe('badgeSettingsStore', () => {
  beforeEach(() => {
    reset();
  });

  describe('loadSettings', () => {
    it('uses the main-process default before IPC resolves', async () => {
      let resolveSettings: (value: null) => void = () => {};
      mockGetBadgeSettings.mockReturnValue(new Promise<null>((resolve) => {
        resolveSettings = resolve;
      }));

      const loading = getState().loadSettings();
      expect(getState().enabled).toBe(true);

      resolveSettings(null);
      await loading;
    });

    it('loads settings from IPC', async () => {
      mockGetBadgeSettings.mockResolvedValue({
        enabled: false,
        pluginBadges: false,
        projectRailBadges: true,
      });
      await getState().loadSettings();
      expect(getState().enabled).toBe(false);
      expect(getState().pluginBadges).toBe(false);
      expect(getState().projectRailBadges).toBe(true);
    });

    it('uses defaults when IPC returns null', async () => {
      mockGetBadgeSettings.mockResolvedValue(null);
      await getState().loadSettings();
      expect(getState().enabled).toBe(true);
      expect(getState().pluginBadges).toBe(true);
      expect(getState().projectRailBadges).toBe(true);
    });

    it('keeps defaults on error', async () => {
      mockGetBadgeSettings.mockRejectedValue(new Error('fail'));
      await getState().loadSettings();
      expect(getState().enabled).toBe(true);
    });
  });

  describe('saveAppSettings', () => {
    it('updates app-level settings and persists', async () => {
      await getState().saveAppSettings({ enabled: false });
      expect(getState().enabled).toBe(false);
      expect(mockSaveBadgeSettings).toHaveBeenCalledWith({
        enabled: false,
        pluginBadges: true,
        projectRailBadges: true,
      });
    });

    it('reverts on save failure', async () => {
      useBadgeSettingsStore.setState({ enabled: true });
      mockSaveBadgeSettings.mockImplementation(() => { throw new Error('fail'); });
      await getState().saveAppSettings({ enabled: false });
      // Should revert to previous
      expect(getState().enabled).toBe(true);
    });
  });
});
