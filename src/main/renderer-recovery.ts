/**
 * Recovery for a window whose renderer process died (#4507).
 *
 * Agents, terminals and chat sessions live in the main process, so a dead
 * renderer leaves them running behind a blank window. On `render-process-gone`
 * this writes an app-log line and a feedback breadcrumb (whatever the
 * telemetry settings), then reloads the main and pop-out windows. Past
 * `MAX_RELOADS` reloads of one window within `RELOAD_WINDOW_MS` it asks the
 * person to Reload or Quit instead of looping. Webviews and other guests are
 * logged but never reloaded: their owners retire them.
 *
 * After a recovery reload the main window's renderer pulls one notice with
 * the unified pending-notice service so it can say what happened.
 */
import { app, BrowserWindow, dialog, type WebContents } from 'electron';
import { logFailure } from './services/log-failure';
import { appLog } from './services/log-service';
import { recordBreadcrumb } from './services/breadcrumbs';
import { tel } from './telemetry/facade';
import { windowKindFor } from './telemetry/renderer-bridge';
import { notices, postNotice } from './services/one-time-notices';
import { RENDERER_RECOVERY_MESSAGE } from '../shared/notice-messages';

export const MAX_RELOADS = 3;
export const RELOAD_WINDOW_MS = 5 * 60_000;

type GoneDetails = { reason: string; exitCode: number };
type Kind = 'main' | 'popout' | 'guest';

const reloadTimes = new Map<number, number[]>();
const dialogOpen = new Set<number>();
const pendingNotice = {
  add(id: number): void {
    notices.pauseWindow(id);
    postNotice({ id: 'renderer-recovery', text: RENDERER_RECOVERY_MESSAGE, kind: 'info', once: false, mainOnly: true }, id);
  },
  delete(id: number): void { notices.forgetWindow(id); },
};
/** The last `close` event per window id; a window is closing only while that close was not prevented. */
const closeEvents = new Map<number, { defaultPrevented?: boolean }>();
let quitting = false;
let installed = false;

function kindOf(wc: WebContents): Kind {
  let type: string | undefined;
  try { type = wc.getType(); } catch { /* telemetry-exempt: an unavailable type is treated as a guest below. */ }
  if (type !== 'window') return 'guest';
  return windowKindFor(wc);
}

function forget(id: number): void {
  reloadTimes.delete(id);
  dialogOpen.delete(id);
  pendingNotice.delete(id);
  closeEvents.delete(id);
}

const trackedWindows = new WeakSet<BrowserWindow>();

/**
 * Note when a window is closing and drop its state once its webContents is
 * destroyed. A close can be cancelled (an unsaved-work prompt calls
 * `preventDefault` in a later handler), so the event is kept and read at crash
 * time: only a close that was not prevented counts as closing.
 */
function track(win: BrowserWindow): void {
  if (trackedWindows.has(win)) return;
  trackedWindows.add(win);
  const wc = win.webContents;
  const id = wc.id;
  win.on('close', (event: { defaultPrevented?: boolean }) => { closeEvents.set(id, event ?? {}); });
  wc.once('destroyed', () => forget(id));
}

function isClosing(id: number): boolean {
  const event = closeEvents.get(id);
  return event !== undefined && !event.defaultPrevented;
}

/** The window that owns `wc`, or null once the app is quitting or that window is closing or gone. */
function liveWindow(wc: WebContents, id: number): BrowserWindow | null {
  if (quitting || isClosing(id) || wc.isDestroyed()) return null;
  const win = BrowserWindow.fromWebContents(wc);
  return win && !win.isDestroyed() ? win : null;
}

function reloadSafely(wc: WebContents, id: number): void {
  if (wc.isDestroyed()) return;
  try {
    wc.reload();
  } catch (error) {
    logFailure('core:process', 'Could not reload the window after its renderer process was gone', error, {}, 'error');
    tel.exception(Object.assign(new Error('renderer_recovery_reload_failed'), { stack: undefined }), { origin: 'main', handled: true });
    pendingNotice.delete(id);
  }
}

async function offerReloadOrQuit(wc: WebContents, id: number): Promise<void> {
  if (dialogOpen.has(id)) return;
  const parent = liveWindow(wc, id);
  if (!parent) return;
  dialogOpen.add(id);
  try {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'error',
      buttons: ['Reload', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      title: 'Clubhouse window stopped',
      message: 'This window keeps stopping unexpectedly.',
      detail: 'Your agents are still running. Reload the window to try again, or quit Clubhouse (which stops them).',
    });
    // The answer may arrive after the window closed or the app began to quit: it no longer applies.
    if (!liveWindow(wc, id)) return;
    if (response === 0) {
      reloadTimes.delete(id);
      if (kindOf(wc) === 'main') pendingNotice.add(id);
      reloadSafely(wc, id);
    } else {
      app.quit();
    }
  } catch (error) {
    logFailure('core:process', 'Could not show the renderer recovery dialog', error);
    tel.exception(Object.assign(new Error('renderer_recovery_dialog_failed'), { stack: undefined }), { origin: 'main', handled: true });
  } finally {
    dialogOpen.delete(id);
  }
}

/** Handle one `render-process-gone`: log it, record it, then reload or ask. */
export function handleRendererGone(wc: WebContents, details: GoneDetails): void {
  const kind = kindOf(wc);
  const clean = details.reason === 'clean-exit';
  let id: number;
  try { id = wc.id; } catch { /* telemetry-exempt: a destroyed WebContents cannot be recovered. */ return; }
  const meta = { reason: details.reason, exitCode: details.exitCode, windowKind: kind };
  try {
    appLog('core:process', clean ? 'info' : 'error', 'Renderer process gone', { meta });
    if (!clean) recordBreadcrumb('error', `renderer.gone.${details.reason}`.slice(0, 60).toLowerCase(), details.exitCode);
  } catch {
    // telemetry-exempt: recovery must not depend on logging.
  }
  if (clean || kind === 'guest') return;
  // Shutting down, or the window is closing or gone: nothing to recover.
  if (!liveWindow(wc, id)) return;

  notices.pauseWindow(id);

  const now = Date.now();
  const recent = (reloadTimes.get(id) ?? []).filter((t) => now - t < RELOAD_WINDOW_MS);
  if (recent.length >= MAX_RELOADS) {
    reloadTimes.set(id, recent);
    appLog('core:process', 'error', 'Renderer keeps crashing; asking whether to reload or quit', { meta: { ...meta, reloads: recent.length } });
    void offerReloadOrQuit(wc, id);
    return;
  }
  recent.push(now);
  reloadTimes.set(id, recent);
  if (kind === 'main') pendingNotice.add(id);
  appLog('core:process', 'warn', 'Reloading the window after its renderer process was gone', { meta: { ...meta, reloads: recent.length } });
  reloadSafely(wc, id);
}

/** Listen for dead renderers. Call once, beside `installCrashTelemetry`. */
export function installRendererRecovery(): void {
  if (installed) return;
  installed = true;
  app.on('browser-window-created', (_event, win) => track(win));
  for (const win of BrowserWindow.getAllWindows()) track(win);
  // Not 'before-quit': unsaved edits can still cancel that quit (#6130).
  app.on('will-quit', () => { quitting = true; });
  app.on('render-process-gone', (_event, wc, details) => {
    try {
      handleRendererGone(wc, details);
    } catch (error) {
      logFailure('core:process', 'Renderer recovery failed', error, {}, 'error');
      tel.exception(Object.assign(new Error('renderer_recovery_failed'), { stack: undefined }), { origin: 'main', handled: true });
    }
  });
}

/** The quit is going ahead: stop recovering windows. */
export function markAppQuitting(): void {
  quitting = true;
}

/** A window's close was cancelled after its `close` event: it is staying open. */
export function clearWindowClosing(webContentsId: number): void {
  closeEvents.delete(webContentsId);
}

/** Test-only reset. */
export function _resetRendererRecoveryForTests(): void {
  for (const id of new Set([...reloadTimes.keys(), ...closeEvents.keys()])) notices.forgetWindow(id);
  installed = false;
  reloadTimes.clear();
  dialogOpen.clear();
  closeEvents.clear();
  quitting = false;
}
