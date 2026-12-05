/** The human update-preference save and its existing updater effects, shared by local and paired Settings. */
import type { UpdateSettings } from '../../shared/types';
import type { SettingsCommitPrecondition } from './settings-store';
import * as updater from './auto-update-service';
import { settingsChanged } from '../telemetry/feature-events';

export async function saveUpdateSettings(settings: UpdateSettings, precondition?: SettingsCommitPrecondition): Promise<void> {
  if (precondition) await updater.saveSettings(settings, precondition);
  else await updater.saveSettings(settings);
  settingsChanged('update');
  if (settings.autoUpdate) await updater.startPeriodicChecks();
  else updater.stopPeriodicChecks();
}

/** The fields a window may save. The updater owns lastCheck, lastCheckError and dismissedVersion. */
export interface UpdatePreferencePatch { autoUpdate?: boolean; previewChannel?: boolean; lastSeenVersion?: string }

/**
 * The local Settings save: only the window-owned fields present in `input`, merged over the
 * persisted file in one serialized update, like the paired-host save. Updater-owned fields in
 * `input` are ignored, so a window's stale copy can't overwrite them. Nothing else is dropped.
 */
export async function saveUpdatePreferences(input: Record<string, unknown>): Promise<void> {
  const patch: UpdatePreferencePatch = {};
  for (const key of ['autoUpdate', 'previewChannel'] as const) {
    if (!(key in input)) continue;
    const value = input[key];
    if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
    patch[key] = value;
  }
  if ('lastSeenVersion' in input) {
    const value = input.lastSeenVersion;
    // A version string only: a null from a stale copy must not clear the saved version.
    if (typeof value !== 'string' || value.length === 0) throw new Error('lastSeenVersion must be a version string');
    patch.lastSeenVersion = value;
  }
  if (Object.keys(patch).length === 0) return;
  const next = await updater.updateSettings((current) => ({ ...current, ...patch }));
  settingsChanged('update');
  if (patch.autoUpdate === undefined) return;
  if (next.autoUpdate) await updater.startPeriodicChecks();
  else updater.stopPeriodicChecks();
}
