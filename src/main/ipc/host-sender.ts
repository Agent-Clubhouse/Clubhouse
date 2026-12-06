/**
 * Main-process IPC host-sender guard (#4939, #2080, #1682).
 *
 * Ensures privileged host IPC channels (`plugin:*`, `marketplace:*`, `file:*`,
 * `pty:*`, `process:*`, `agent:*`) only accept requests from a live, app-owned
 * `BrowserWindow` main frame (the main app window or an app popout window)
 * currently loaded on the app's own entry document (`MAIN_WINDOW_WEBPACK_ENTRY`).
 *
 * Rejects:
 * - Out-of-process or same-process `<iframe>` subframes (which share the owner
 *   window's `WebContents` but have `event.senderFrame !== event.sender.mainFrame`)
 * - `<webview>` guests (Browser / HTML Preview, which are their own main frame
 *   but have `event.sender.getType() === 'webview'` and no `BrowserWindow`)
 * - DevTools and unowned `WebContents` (`BrowserWindow.fromWebContents === null`)
 * - Destroyed senders and detached/null `senderFrame`
 * - Frames navigated away from the app entry URL
 */
import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { isAllowedNavigation } from '../navigation-guard';
import { appLog } from '../services/log-service';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string | undefined;

type IpcEvent = IpcMainEvent | IpcMainInvokeEvent;

export const HOST_SENDER_REFUSED_ERROR = 'IPC request refused: local Clubhouse host window required';

/** Symbol stamped on structurally guarded IPC handler wrappers for enumeration tests. */
export const HOST_SENDER_GUARDED = Symbol.for('clubhouse.ipc.hostSenderGuarded');

let configuredEntryUrl: string | null = null;

/**
 * Configure the allowed app entry URL (`MAIN_WINDOW_WEBPACK_ENTRY`).
 * Called once during main startup before `registerAllHandlers()`, and in tests.
 */
export function setHostEntryUrl(url: string | null): void {
  configuredEntryUrl = url;
}

/** Return the active allowed app entry URL, or null if not yet configured. */
export function getHostEntryUrl(): string | null {
  if (configuredEntryUrl !== null) return configuredEntryUrl;
  return typeof MAIN_WINDOW_WEBPACK_ENTRY === 'string' ? MAIN_WINDOW_WEBPACK_ENTRY : null;
}

/**
 * Assert that an IPC event came from a trusted app `BrowserWindow` main frame
 * (main window or popout window) loaded on the app entry URL.
 *
 * Fails closed if any check cannot be satisfied.
 */
export function assertHostSender(event: IpcEvent, channel?: string): void {
  const reject = (reason: string): never => {
    // Log only channel + structural reason; never log URLs, paths, or payloads.
    appLog('core:security', 'warn', 'Blocked IPC request from non-host sender', {
      meta: { ...(channel ? { channel } : {}), reason },
    });
    throw new Error(HOST_SENDER_REFUSED_ERROR);
  };

  const sender = event?.sender;
  if (!sender || typeof sender.isDestroyed !== 'function' || sender.isDestroyed()) {
    return reject('destroyed_or_missing_sender');
  }

  if (typeof sender.getType !== 'function' || sender.getType() !== 'window') {
    return reject('non_window_sender');
  }

  const win =
    BrowserWindow && typeof BrowserWindow.fromWebContents === 'function'
      ? BrowserWindow.fromWebContents(sender)
      : null;
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return reject('no_browser_window');
  }

  const frame = event.senderFrame;
  if (!frame || frame !== sender.mainFrame) {
    return reject(frame ? 'subframe_sender' : 'null_sender_frame');
  }

  const entryUrl = getHostEntryUrl();
  if (!entryUrl || typeof frame.url !== 'string' || !isAllowedNavigation(frame.url, entryUrl)) {
    return reject('disallowed_entry_url');
  }
}

/** True iff `fn` was constructed via `withHostSender` or `withHostValidatedArgs`. */
export function isHostGuardedHandler(fn: unknown): boolean {
  return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[HOST_SENDER_GUARDED] === true;
}

/**
 * Structural IPC wrapper enforcing `assertHostSender(event)` before running
 * `handler`. Use for 0-arg or custom-validated handlers; use
 * `withHostValidatedArgs` when argument validators apply.
 */
export function withHostSender<Args extends unknown[], Result>(
  handler: (event: IpcEvent, ...args: Args) => Result,
): (event: IpcEvent, ...args: Args) => Result {
  const wrapped = (event: IpcEvent, ...args: Args): Result => {
    assertHostSender(event);
    return handler(event, ...args);
  };
  Object.defineProperty(wrapped, HOST_SENDER_GUARDED, { value: true, enumerable: false });
  return wrapped;
}
