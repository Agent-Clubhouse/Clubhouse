import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { UNSAVED_CHANGES_QUERY_EVENT } from '../shared/unsaved-changes';
import { clearWindowClosing } from './renderer-recovery';
import { appLog } from './services/log-service';
import { withTimeout } from './services/timing';

/** A window that can't answer in this long doesn't hold up quitting. */
const QUERY_TIMEOUT_MS = 2_000;

/** Windows a quit is going ahead for: closing them is not asked about again. */
const quitAgreed = new WeakSet<BrowserWindow>();

const DISCARD_PROMPT: MessageBoxOptions = {
  type: 'warning',
  buttons: ['Cancel', 'Discard changes'],
  defaultId: 0,
  cancelId: 0,
  message: 'Discard unsaved changes?',
  detail: 'Some files have changes that are not saved. They will be lost.',
};
const DISCARD = 1;

/** The renderer's beforeunload holds a close or reload; ask whether to go ahead. */
export function installUnsavedChangesGuard(win: BrowserWindow): void {
  const contentsId = win.webContents.id;
  win.webContents.on('will-prevent-unload', (event) => {
    // Synchronous: the answer is this event's preventDefault, which lets the unload happen.
    if (quitAgreed.has(win) || dialog.showMessageBoxSync(win, DISCARD_PROMPT) === DISCARD) {
      event.preventDefault();
      return;
    }
    clearWindowClosing(contentsId);
  });
}

async function mayDiscard(win: BrowserWindow): Promise<boolean> {
  const unsaved: unknown = await withTimeout(
    win.webContents.executeJavaScript(
      `!window.dispatchEvent(new Event(${JSON.stringify(UNSAVED_CHANGES_QUERY_EVENT)}, { cancelable: true }))`,
    ),
    QUERY_TIMEOUT_MS,
    () => new Error('The window did not say whether it holds unsaved changes'),
  );
  if (unsaved !== true) return true;
  const { response } = await dialog.showMessageBox(win, DISCARD_PROMPT);
  return response === DISCARD;
}

/**
 * Asked before quit starts shutting anything down: by the time the window
 * closes, agents are already stopped and Cancel would be too late. So every
 * answer that lets the quit go on also lets the window close, including a
 * window that could not be asked.
 */
export async function confirmQuitWithUnsavedChanges(win: BrowserWindow | null): Promise<boolean> {
  if (!win || win.isDestroyed()) return true;
  let proceed = true;
  try {
    proceed = await mayDiscard(win);
  } catch (error) {
    // telemetry-exempt: logged; a window that cannot be asked must not block quitting.
    appLog('core:shutdown', 'warn', 'Could not check for unsaved changes before quitting', {
      meta: { error: error instanceof Error ? error.message : String(error) },
    });
  }
  if (proceed) quitAgreed.add(win);
  return proceed;
}
