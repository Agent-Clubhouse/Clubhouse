import * as fs from 'fs';
import * as path from 'path';
import { app, dialog } from 'electron';
import type { StartupMarker } from '../../shared/plugin-types';
import { appLog } from './log-service';
import { emitSafeModeActivated } from './safe-mode-events';
import { ATTR, tel } from '../telemetry';

function getMarkerPath(): string {
  return path.join(app.getPath('home'), '.clubhouse', '.startup-marker');
}

export function readMarker(): StartupMarker | null {
  try {
    const raw = fs.readFileSync(getMarkerPath(), 'utf-8');
    return JSON.parse(raw) as StartupMarker;
  } catch {
    return null;
  }
}

export function writeMarker(enabledPlugins: string[]): void {
  const existing = readMarker();
  const marker: StartupMarker = {
    timestamp: Date.now(),
    attempt: existing ? existing.attempt + 1 : 1,
    lastEnabledPlugins: enabledPlugins,
  };
  const dir = path.dirname(getMarkerPath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getMarkerPath(), JSON.stringify(marker), 'utf-8');
}

/**
 * Filesystem error codes that may appear in a log as they are. Any other code,
 * or none, is logged as `unknown`, so no free text or path reaches the log.
 */
const LOGGED_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES', 'EBUSY', 'EIO', 'EISDIR', 'ELOOP', 'ENOTDIR', 'EPERM', 'EROFS',
]);

/**
 * Removes the startup marker. A marker that is already gone is the normal case
 * and stays silent. Any other failure leaves a marker that the next launch
 * counts as another failed start, so it gets one local diagnostic with the
 * error code only. It never throws: clearing the marker must not block startup.
 */
export function clearMarker(): void {
  try {
    fs.unlinkSync(getMarkerPath());
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return;
    appLog('core:safe-mode', 'warn', 'Could not remove the startup marker', {
      meta: { code: typeof code === 'string' && LOGGED_ERRNO_CODES.has(code) ? code : 'unknown' },
    });
  }
}

export function shouldShowSafeModeDialog(): boolean {
  const marker = readMarker();
  return marker !== null && marker.attempt >= 2;
}

export function incrementAttempt(enabledPlugins: string[]): void {
  writeMarker(enabledPlugins);
}

/**
 * Prompts the user after a startup crash loop. Both choices clear the marker:
 * the decision is carried by {@link isSafeModeActive}, not by the marker, so a
 * stale marker must not leak into a "Try Again Normally" launch.
 */
export function handleSafeModeDialog(): boolean {
  const marker = readMarker();
  if (marker === null) {
    return false;
  }
  const pluginList = marker.lastEnabledPlugins?.join(', ') || 'unknown';
  appLog('core:safe-mode', 'warn', 'Startup crash loop detected, prompting safe mode', {
    meta: { attempt: marker.attempt, lastEnabledPlugins: marker.lastEnabledPlugins },
  });
  const response = dialog.showMessageBoxSync({
    type: 'warning',
    title: 'Clubhouse — Safe Mode',
    message: 'Clubhouse failed to start properly on the last attempt.',
    detail: `This may be caused by a plugin. Last enabled plugins: ${pluginList}\n\nWould you like to start in safe mode (all plugins disabled)?`,
    buttons: ['Start in Safe Mode', 'Try Again Normally'],
    defaultId: 0,
    cancelId: 1,
  });
  clearMarker();
  if (response === 0) {
    appLog('core:safe-mode', 'warn', 'User chose safe mode — disabling all plugins');
    return true;
  }
  appLog('core:safe-mode', 'info', 'User chose to try again normally');
  return false;
}

let safeModeActive = false;

/** Same local human choices, without blocking the main event loop. The caller
 * owns cancellation; an aborted/stale dialog never commits a normal decision. */
export async function handleSafeModeStartupAsync(assertCurrent: () => void, signal: AbortSignal): Promise<boolean> {
  assertCurrent();
  const marker = readMarker();
  if (process.argv.includes('--safe-mode')) return handleSafeModeStartup(true);
  if (!marker || marker.attempt < 2) { safeModeActive = false; return false; }
  const response = await dialog.showMessageBox({
    type: 'warning', title: 'Clubhouse — Safe Mode',
    message: 'Clubhouse failed to start properly on the last attempt.',
    detail: `This may be caused by a plugin. Last enabled plugins: ${marker.lastEnabledPlugins?.join(', ') || 'unknown'}\n\nWould you like to start in safe mode (all plugins disabled)?`,
    buttons: ['Start in Safe Mode', 'Try Again Normally'], defaultId: 0, cancelId: 1, signal,
  });
  assertCurrent();
  if (signal.aborted || ![0, 1].includes(response.response)) throw new Error('startup_decision_retired');
  clearMarker();
  safeModeActive = response.response === 0;
  if (safeModeActive) {
    process.env.CLUBHOUSE_SAFE_MODE = '1';
    emitSafeModeActivated();
  }
  tel.event('clubhouse.app.safe_mode', [ATTR.safeModeTrigger(safeModeActive ? 'user_chosen' : 'user_declined')]);
  return safeModeActive;
}

/**
 * Whether this process is running in safe mode. Main is the single source of
 * truth; the renderer reads this over IPC instead of re-deriving it from the
 * startup marker.
 */
export function isSafeModeActive(): boolean {
  return safeModeActive;
}

/**
 * Decides safe mode for this launch. Must run before registerAllHandlers(),
 * which reads CLUBHOUSE_SAFE_MODE when initializing trusted manifests.
 */
export function handleSafeModeStartup(forceSafeMode = process.argv.includes('--safe-mode')): boolean {
  const dialogShown = !forceSafeMode && shouldShowSafeModeDialog();
  const userChoseSafeMode = dialogShown && handleSafeModeDialog();
  if (forceSafeMode || dialogShown) {
    tel.event('clubhouse.app.safe_mode', [
      ATTR.safeModeTrigger(forceSafeMode ? 'cli_flag' : userChoseSafeMode ? 'user_chosen' : 'user_declined'),
    ]);
  }

  if (userChoseSafeMode || forceSafeMode) {
    appLog('core:safe-mode', 'warn', 'Safe mode activated — disabling all plugins');
    if (forceSafeMode) {
      clearMarker();
    }
    process.env.CLUBHOUSE_SAFE_MODE = '1';
    safeModeActive = true;
    emitSafeModeActivated();
    return true;
  }

  safeModeActive = false;
  return false;
}
