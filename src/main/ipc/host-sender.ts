/**
 * Main-process IPC host-sender guard (#4939, #2080, #1682).
 *
 * Ensures renderer-reachable host IPC channels only accept requests from a live,
 * app-owned `BrowserWindow` main frame (the main app window or an app popout
 * window) currently loaded on the app's own entry document
 * (`MAIN_WINDOW_WEBPACK_ENTRY`).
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
import { HOST_SENDER_REFUSED_ERROR } from '../../shared/durable-config-result';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string | undefined;

type IpcEvent = IpcMainEvent | IpcMainInvokeEvent;

// Shared so the preload can recognise a refusal (#5335).
export { HOST_SENDER_REFUSED_ERROR };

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

function checkHostSenderRejectionReason(event: IpcEvent): string | null {
  const sender = event?.sender;
  if (!sender || typeof sender.isDestroyed !== 'function' || sender.isDestroyed()) {
    return 'destroyed_or_missing_sender';
  }

  if (typeof sender.getType !== 'function' || sender.getType() !== 'window') {
    return 'non_window_sender';
  }

  const win =
    BrowserWindow && typeof BrowserWindow.fromWebContents === 'function'
      ? BrowserWindow.fromWebContents(sender)
      : null;
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return 'no_browser_window';
  }

  const frame = event.senderFrame;
  if (!frame || frame !== sender.mainFrame) {
    return frame ? 'subframe_sender' : 'null_sender_frame';
  }

  const entryUrl = getHostEntryUrl();
  if (!entryUrl || typeof frame.url !== 'string' || !isAllowedNavigation(frame.url, entryUrl)) {
    return 'disallowed_entry_url';
  }

  return null;
}

const TEARDOWN_REJECTION_REASONS: ReadonlySet<string> = new Set([
  'destroyed_or_missing_sender',
  'null_sender_frame',
]);

export interface HostSenderCheckOptions {
  /**
   * Downgrade closing-window teardown rejections (`destroyed_or_missing_sender`,
   * `null_sender_frame`) from `warn` to `debug`. Intended only for
   * fire-and-forget channels (e.g. renderer telemetry `pagehide` flushes) that
   * can legitimately race with window destruction; non-teardown rejections
   * (`non_window_sender`, `no_browser_window`, `subframe_sender`,
   * `disallowed_entry_url`) still log at `warn`.
   */
  quietTeardown?: boolean;
}

export interface HostListenerOptions extends HostSenderCheckOptions {
  onRefused?: (event: IpcEvent) => void;
}

function logHostSenderBlocked(reason: string, channel?: string, level: 'warn' | 'debug' = 'warn'): void {
  // Log only channel + structural reason; never log URLs, paths, or payloads.
  appLog('core:security', level, 'Blocked IPC request from non-host sender', {
    meta: { ...(channel ? { channel } : {}), reason },
  });
}

/**
 * Check whether an IPC event came from a trusted app `BrowserWindow` main frame
 * loaded on the app entry URL. Logs a `core:security` warning (or `debug` for
 * teardown reasons when `options.quietTeardown` is set) and returns `false`
 * without throwing when refused — suitable for fire-and-forget `ipcMain.on`
 * listeners where throwing would become an `uncaughtException`.
 */
export function isHostSender(
  event: IpcEvent,
  channel?: string,
  options?: HostSenderCheckOptions,
): boolean {
  const reason = checkHostSenderRejectionReason(event);
  if (reason !== null) {
    const level = options?.quietTeardown && TEARDOWN_REJECTION_REASONS.has(reason) ? 'debug' : 'warn';
    logHostSenderBlocked(reason, channel, level);
    return false;
  }
  return true;
}

/**
 * Assert that an IPC event came from a trusted app `BrowserWindow` main frame
 * (main window or popout window) loaded on the app entry URL.
 *
 * Fails closed and throws if any check cannot be satisfied (suitable for
 * `ipcMain.handle` handlers so Electron rejects the invoke promise).
 */
export function assertHostSender(event: IpcEvent, channel?: string): void {
  const reason = checkHostSenderRejectionReason(event);
  if (reason !== null) {
    logHostSenderBlocked(reason, channel);
    throw new Error(HOST_SENDER_REFUSED_ERROR);
  }
}

/** True iff `fn` was constructed via `withHostSender`, `withHostListener`, `withHostValidatedArgs`, or `withHostValidatedListener`. */
export function isHostGuardedHandler(fn: unknown): boolean {
  return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[HOST_SENDER_GUARDED] === true;
}

/**
 * Structural IPC `ipcMain.handle` wrapper enforcing `assertHostSender(event, channel)`
 * before running `handler`. Use for 0-arg or custom-validated handlers; use
 * `withHostValidatedArgs` when argument validators apply.
 */
export function withHostSender<Args extends unknown[], Result>(
  handler: (event: IpcEvent, ...args: Args) => Result,
  channel?: string,
): (event: IpcEvent, ...args: Args) => Result {
  const wrapped = (event: IpcEvent, ...args: Args): Result => {
    assertHostSender(event, channel);
    return handler(event, ...args);
  };
  Object.defineProperty(wrapped, HOST_SENDER_GUARDED, { value: true, enumerable: false });
  return wrapped;
}

/**
 * Structural IPC `ipcMain.on` / `ipcMain.once` wrapper enforcing
 * `isHostSender(event, channel, options)` before running `listener`. On a
 * refused sender, logs a `core:security` warning (or `debug` for teardown
 * reasons when `quietTeardown` is enabled) and returns without throwing so
 * fire-and-forget sends cannot trigger main-process `uncaughtException` or
 * crash telemetry.
 */
export function withHostListener<Args extends unknown[]>(
  listener: (event: IpcEvent, ...args: Args) => void,
  channel?: string,
  onRefusedOrOptions?: ((event: IpcEvent) => void) | HostListenerOptions,
): (event: IpcEvent, ...args: Args) => void {
  const onRefused = typeof onRefusedOrOptions === 'function' ? onRefusedOrOptions : onRefusedOrOptions?.onRefused;
  const checkOptions = typeof onRefusedOrOptions === 'function' ? undefined : onRefusedOrOptions;
  const wrapped = (event: IpcEvent, ...args: Args): void => {
    if (!isHostSender(event, channel, checkOptions)) {
      onRefused?.(event);
      return;
    }
    listener(event, ...args);
  };
  Object.defineProperty(wrapped, HOST_SENDER_GUARDED, { value: true, enumerable: false });
  return wrapped;
}
