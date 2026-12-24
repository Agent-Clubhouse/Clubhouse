import { create } from 'zustand';
import type { BadgeSettings } from '../../shared/types';

interface BadgeSettingsState extends BadgeSettings {
  loadSettings: () => Promise<void>;
  saveAppSettings: (partial: Partial<BadgeSettings>) => Promise<void>;
}

function persist(state: BadgeSettingsState): void {
  window.clubhouse.app.saveBadgeSettings({
    enabled: state.enabled,
    pluginBadges: state.pluginBadges,
    projectRailBadges: state.projectRailBadges,
  });
}

/** Shows a change and saves it; one that can't be sent goes back. */
function apply(change: Partial<BadgeSettingsState>): void {
  const before = useBadgeSettingsStore.getState();
  useBadgeSettingsStore.setState(change);
  try {
    persist(useBadgeSettingsStore.getState());
  } catch {
    useBadgeSettingsStore.setState(before);
  }
}

export const useBadgeSettingsStore = create<BadgeSettingsState>((set) => ({
  enabled: true,
  pluginBadges: true,
  projectRailBadges: true,

  loadSettings: async () => {
    try {
      const settings = await window.clubhouse.app.getBadgeSettings();
      set({
        enabled: settings?.enabled ?? true,
        pluginBadges: settings?.pluginBadges ?? true,
        projectRailBadges: settings?.projectRailBadges ?? true,
      });
    } catch {
      // Keep defaults
    }
  },

  saveAppSettings: async (partial) => apply(partial),
}));
