import type { BrowserWindow } from 'electron';

/**
 * Open DevTools for the main window at startup: in development and any
 * unpackaged run, unless `CLUBHOUSE_NO_STARTUP_DEVTOOLS=1`. E2E launches set
 * that (e2e/app-profile.ts): DevTools is a window of its own, and as it opened
 * it could take keyboard focus from what a test was typing into.
 */
export function openStartupDevTools(
  window: { webContents: Pick<BrowserWindow['webContents'], 'openDevTools'> }, isPackaged: boolean, env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.CLUBHOUSE_NO_STARTUP_DEVTOOLS === '1') return;
  if (env.NODE_ENV === 'development' || !isPackaged) window.webContents.openDevTools({ mode: 'detach' });
}
