/** The human update-preference save and its existing updater effects, shared by local and paired Settings. */
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { logFailure } from './log-failure';
import { isPreviewEligible } from './preview-eligible';
import type { UpdateSettings } from '../../shared/types';
import type { SettingsCommitPrecondition } from './settings-store';
import * as updater from './auto-update-service';
import { settingsChanged } from '../telemetry/feature-events';

async function refreshThemeAfterPreviewChange(wasEligible: boolean | undefined): Promise<void> {
  if (wasEligible === undefined || wasEligible === isPreviewEligible()) return;
  try {
    broadcastToAllWindows(IPC.APP.THEME_CHANGED);
    const { broadcastThemeChanged } = await import('./annex-app-events');
    broadcastThemeChanged();
  } catch (err) {
    // telemetry-exempt: log the failed notification without turning the committed save into a refusal.
    logFailure('core:theme', 'Could not refresh appearance after Preview changed', err);
  }
}

export async function saveUpdateSettings(settings: UpdateSettings, precondition?: SettingsCommitPrecondition): Promise<void> {
  const wasEligible = isPreviewEligible();
  if (precondition) await updater.saveSettings(settings, precondition);
  else await updater.saveSettings(settings);
  settingsChanged('update');
  await refreshThemeAfterPreviewChange(wasEligible);
  if (settings.autoUpdate) await updater.startPeriodicChecks();
  else updater.stopPeriodicChecks();
}

/** The app's version format, as the updater parses it: 1.2.3, 1.2.3-beta.1 (any dot-separated prerelease) or legacy 1.2.3rc. */
const APP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*|rc)?$/;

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
    if (typeof value !== 'string' || !APP_VERSION.test(value)) throw new Error('lastSeenVersion must be a version string');
    patch.lastSeenVersion = value;
  }
  if (Object.keys(patch).length === 0) return;
  // Read the previous value inside the serialized update, so only a real change starts or stops checks.
  let previousAutoUpdate: boolean | undefined;
  let wasEligible: boolean | undefined;
  const next = await updater.updateSettings((current) => {
    previousAutoUpdate = current.autoUpdate;
    if (patch.previewChannel !== undefined) wasEligible = isPreviewEligible();
    return { ...current, ...patch };
  });
  settingsChanged('update');
  await refreshThemeAfterPreviewChange(wasEligible);
  if (patch.autoUpdate === undefined || previousAutoUpdate === next.autoUpdate) return;
  if (next.autoUpdate) await updater.startPeriodicChecks();
  else updater.stopPeriodicChecks();
}
