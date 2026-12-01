import { createSettingsStore } from './settings-store-factory';
import { GOOBERS_SETTINGS } from '../../shared/settings-definitions';

export const useGoobersSettingsStore = createSettingsStore(GOOBERS_SETTINGS);

/**
 * A paired computer saved a Goobers setting. This store saves its whole snapshot on its next change,
 * so reload it now rather than let a later local toggle write the old value back.
 */
export function initGoobersSettingsSyncListener(): () => void {
  const subscribe = window.clubhouse?.goobers?.onSettingsChanged;
  if (!subscribe) return () => undefined;
  return subscribe(() => { void useGoobersSettingsStore.getState().loadSettings(); });
}
