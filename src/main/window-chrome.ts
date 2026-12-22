import type { BrowserWindowConstructorOptions } from 'electron';

/**
 * Window chrome per platform (docs/chrome-redesign-spec.md §4.7).
 *
 * - macOS: `hiddenInset`, keeping the traffic lights.
 * - Windows and Linux: `titleBarOverlay`, the themed controls over the app's
 *   title bar.
 */

/**
 * Whether this session uses the new chrome layout: always, since the classic
 * one was retired (#3983). A saved `newChrome: false`, or a settings file that
 * can't be read, no longer chooses a layout. The saved value is never read
 * here, and never changed or deleted.
 *
 * Kept as a function for what still reports the layout: the windows' launch
 * argument, the startup log, telemetry's `uiChrome` and the phone's `newLayout`.
 */
export function newChromeEnabled(): boolean {
  return true;
}

/** Whether windows on this platform draw their controls as a title-bar overlay. */
export function usesTitleBarOverlay(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'linux';
}

export function titleBarOptions(
  platform: NodeJS.Platform,
  colors: { mantle: string; text: string },
): Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'titleBarOverlay'> {
  if (usesTitleBarOverlay(platform)) {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: colors.mantle, symbolColor: colors.text, height: 38 },
    };
  }
  return { titleBarStyle: 'hiddenInset' };
}
