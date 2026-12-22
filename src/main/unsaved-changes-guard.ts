import { dialog, type BrowserWindow } from 'electron';
import { UNSAVED_CHANGES_QUERY_EVENT } from '../shared/unsaved-changes';
import { withTimeout } from './services/timing';

/** A window that can't answer in this long doesn't hold up quitting. */
const QUERY_TIMEOUT_MS = 2_000;

/** Set once the person agreed to quit, so the closing window isn't asked about again. */
let discardAgreed = false;

function askDiscard(win: BrowserWindow): boolean {
  return dialog.showMessageBoxSync(win, {
    type: 'warning',
    buttons: ['Cancel', 'Discard changes'],
    defaultId: 0,
    cancelId: 0,
    message: 'Discard unsaved changes?',
    detail: 'Some files have changes that are not saved. They will be lost.',
  }) === 1;
}

/** The renderer's beforeunload holds a close or reload; ask whether to go ahead. */
export function installUnsavedChangesGuard(win: BrowserWindow): void {
  win.webContents.on('will-prevent-unload', (event) => {
    // Preventing this event lets the unload happen.
    if (discardAgreed || askDiscard(win)) event.preventDefault();
  });
}

/**
 * Asked before quit starts shutting anything down: by the time the window
 * closes, agents are already stopped and Cancel would be too late.
 */
export async function confirmQuitWithUnsavedChanges(win: BrowserWindow | null): Promise<boolean> {
  if (!win || win.isDestroyed()) return true;
  const unsaved: unknown = await withTimeout(
    win.webContents.executeJavaScript(
      `!window.dispatchEvent(new Event(${JSON.stringify(UNSAVED_CHANGES_QUERY_EVENT)}, { cancelable: true }))`,
    ),
    QUERY_TIMEOUT_MS,
    () => new Error('The window did not say whether it holds unsaved changes'),
  );
  if (unsaved !== true) return true;
  discardAgreed = askDiscard(win);
  return discardAgreed;
}
