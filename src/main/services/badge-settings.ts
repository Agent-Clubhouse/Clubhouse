import { createSettingsStore } from './settings-store';
import type { BadgeSettings } from '../../shared/types';

const store = createSettingsStore<BadgeSettings>('badge-settings.json', {
  enabled: true,
  pluginBadges: true,
  projectRailBadges: true,
}, undefined, { audit: { key: 'badge' } });

export const getSettings = store.get;
/** Keeps what else the file holds, such as the per-project choices of versions up to v0.43. */
export const saveSettings = (settings: BadgeSettings): Promise<void> => store.save({ ...store.get(), ...settings });
