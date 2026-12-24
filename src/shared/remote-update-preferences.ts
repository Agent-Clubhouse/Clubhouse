import { isRecord } from './records';
import { exactKeys, isSavedPreference, isUnavailablePreferences, type SavedPreference, type UnavailablePreferences } from './remote-saved-preference';
/** Preferences only. This does not report an update check, download, installation or build eligibility. */
export const UPDATE_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 4096 } as const;
export interface UpdatePreferencesView {
  version: 1; state: 'recorded'; scope: 'preferences'; updaterObserved: false;
  autoUpdate: SavedPreference<boolean>;
  previewChannel: SavedPreference<boolean>;
}
export type UpdatePreferencesSnapshot = UpdatePreferencesView | UnavailablePreferences;
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
export function isUpdatePreferencesSnapshot(v: unknown): v is UpdatePreferencesSnapshot {
  if (!isRecord(v) || v.version !== 1) return false;
  return isUnavailablePreferences(v) || exactKeys(v, ['version', 'state', 'scope', 'updaterObserved', 'autoUpdate', 'previewChannel']) && v.state === 'recorded' && v.scope === 'preferences' && v.updaterObserved === false
    && isSavedPreference(v.autoUpdate, isBoolean) && v.autoUpdate.default === true && isSavedPreference(v.previewChannel, isBoolean) && v.previewChannel.default === false
    && new TextEncoder().encode(JSON.stringify(v)).length <= UPDATE_PREFERENCES_LIMITS.responseBytes;
}
