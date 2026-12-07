/**
 * Explicit permission handling for the app's own windows.
 *
 * The default session holds the main window and pop-out windows. Its request
 * and check handlers allow a short list of web permissions, each tied to a
 * feature that uses it, and only for the main frame of an app window whose
 * document comes from the app's own renderer entry. Everything else is denied:
 * other permissions, subframes, other origins, webviews and calls without a
 * web contents.
 *
 * The Browser plugin's webview session gets the same handlers with nothing
 * allowed. HTML Preview sessions set their own handlers (html-preview-host.ts)
 * and are not touched here.
 */

import { session as electronSession, type Session, type WebContents } from 'electron';
import { BROWSER_WEBVIEW_PARTITION } from '../../shared/browser-partition';
import { appLog } from './log-service';

/**
 * Permissions the app's own renderer uses, and where:
 * - clipboard-read: terminal paste reads the clipboard
 *   (src/renderer/features/terminal/clipboard.ts readClipboard, and the readClipboardImage
 *   fallback; both also fall back to the native clipboard over IPC).
 * - clipboard-sanitized-write: copy actions write text (terminal clipboard.ts,
 *   chat MessageBlocks.tsx copy, SleepingAgent.tsx task copy,
 *   AnnexNetworkSettingsView.tsx pairing link, Files plugin "Copy path").
 * - fullscreen: the chat video player's fullscreen button
 *   (src/renderer/features/agents/chat/rich/MediaCards.tsx).
 */
export const APP_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
]);

type MaybeWebContents = Pick<WebContents, 'getType'> | null | undefined;

interface FrameContext {
  requestingUrl?: string;
  isMainFrame?: boolean;
}

/** The scope an app document must come from: the renderer entry's origin, and for file: its folder. */
export interface AppDocumentScope {
  protocol: string;
  origin: string;
  /** For file: entries, the entry's folder path ending in '/'. */
  folder?: string;
}

/** Chromium uppercases a Windows drive letter in file URLs; compare with the same form. */
function normalizeDrive(pathname: string): string {
  return /^\/[a-z]:\//.test(pathname) ? `/${pathname[1].toUpperCase()}${pathname.slice(2)}` : pathname;
}

export function appDocumentScope(entryUrl: string): AppDocumentScope | null {
  let url: URL;
  try {
    url = new URL(entryUrl);
  } catch {
    // telemetry-exempt: an unparseable entry URL denies every permission.
    return null;
  }
  if (url.protocol === 'file:') {
    const pathname = normalizeDrive(url.pathname);
    const folder = pathname.slice(0, pathname.lastIndexOf('/') + 1);
    if (!folder || folder === '/') return null;
    return { protocol: 'file:', origin: 'file://', folder };
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return { protocol: url.protocol, origin: url.origin };
  }
  return null;
}

export function isAppDocumentUrl(scope: AppDocumentScope | null, candidate: string | undefined): boolean {
  if (!scope || typeof candidate !== 'string' || candidate.length === 0) return false;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    // telemetry-exempt: an unparseable URL is denied.
    return false;
  }
  if (url.protocol !== scope.protocol) return false;
  if (scope.protocol === 'file:') {
    return url.host === '' && !!scope.folder && normalizeDrive(url.pathname).startsWith(scope.folder);
  }
  return url.origin === scope.origin;
}

function isAppWindow(webContents: MaybeWebContents): boolean {
  if (!webContents || typeof webContents.getType !== 'function') return false;
  try {
    return webContents.getType() === 'window';
  } catch {
    // telemetry-exempt: a destroyed web contents is denied.
    return false;
  }
}

/** One decision shared by the request and check handlers. */
export function isAppPermissionAllowed(
  scope: AppDocumentScope | null,
  webContents: MaybeWebContents,
  permission: string,
  details: FrameContext | null | undefined,
): boolean {
  if (!APP_ALLOWED_PERMISSIONS.has(permission)) return false;
  if (!isAppWindow(webContents)) return false;
  if (!details || details.isMainFrame !== true) return false;
  return isAppDocumentUrl(scope, details.requestingUrl);
}

export type PermissionDecider = (
  webContents: MaybeWebContents,
  permission: string,
  details: FrameContext | null | undefined,
) => boolean;

type PermissionSession = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler' | 'setDisplayMediaRequestHandler'
>;

/** Install request, check, device and display-media handlers that share one decision. */
export function installPermissionHandlers(ses: PermissionSession, decide: PermissionDecider, label: string): void {
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    let granted = false;
    try {
      granted = decide(webContents, permission, details);
    } catch {
      // telemetry-exempt: an error while deciding denies the request.
      granted = false;
    }
    callback(granted);
    if (!granted) {
      appLog('core:security', 'info', 'Permission request denied', { meta: { session: label, permission } });
    }
  });
  ses.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) => {
    try {
      return decide(webContents, permission, details);
    } catch {
      // telemetry-exempt: an error while deciding denies the check.
      return false;
    }
  });
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
}

/** Install the handlers on the app's sessions. Call on app ready, before any window loads. */
export function installAppPermissionHandlers(
  entryUrl: string,
  sessions: { app: PermissionSession; browser: PermissionSession } = {
    app: electronSession.defaultSession,
    browser: electronSession.fromPartition(BROWSER_WEBVIEW_PARTITION),
  },
): void {
  const scope = appDocumentScope(entryUrl);
  if (!scope) {
    appLog('core:security', 'warn', 'App entry URL not recognized; all permission requests will be denied');
  }
  installPermissionHandlers(sessions.app, (wc, permission, details) => isAppPermissionAllowed(scope, wc, permission, details), 'app');
  installPermissionHandlers(sessions.browser, () => false, 'browser');
}
