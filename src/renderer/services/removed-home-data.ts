/** The old Display preference left by the removed Home view (#2943). */
import { rendererLog } from '../plugins/renderer-logger';

export const VIEW_PREFS_KEY = 'clubhouse_view_prefs';
export const SHORTCUT_OVERRIDES_KEY = 'clubhouse_keyboard_shortcut_overrides';

/** Returns the keys it changed. Best-effort: a storage failure leaves the dead values in place. */
export function removeHomeViewData(storage: Storage = localStorage): string[] {
  const changed: string[] = [];
  try {
    if (storage.getItem(VIEW_PREFS_KEY) !== null) {
      storage.removeItem(VIEW_PREFS_KEY);
      changed.push(VIEW_PREFS_KEY);
    }
  } catch { /* telemetry-exempt: best-effort: a storage failure leaves the dead value in place */ }
  if (changed.length > 0) {
    rendererLog('core:startup', 'info', 'Removed data left by the Home view', { meta: { keys: changed } });
  }
  return changed;
}
