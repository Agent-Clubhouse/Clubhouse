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
 * The microphone ('media') has its own, narrower gate: see isAppMicAllowed.
 *
 * The Browser plugin's webview session gets the same handlers with nothing
 * allowed. HTML Preview sessions set their own handlers (html-preview-host.ts)
 * and are not touched here.
 */

import { session as electronSession, type Session, type WebContents } from 'electron';
import { BROWSER_WEBVIEW_PARTITION } from '../../shared/browser-partition';
import { appLog } from './log-service';
import { hasMicToken, noteMicDecision } from './voice/mic-token';
import { isVoiceEnabled } from './voice/voice-credentials';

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

type MaybeWebContents = (Pick<WebContents, 'getType'> & { id?: number }) | null | undefined;

interface FrameContext {
  requestingUrl?: string;
  isMainFrame?: boolean;
  /** A media permission request: the kinds of capture asked for. */
  mediaTypes?: unknown;
  /** A media permission check: the kind of capture checked. */
  mediaType?: unknown;
}

/** A permission request asks for access; a check only asks whether it would be allowed. */
export type PermissionKind = 'request' | 'check';

/** What the microphone gate reads: the voice flag and the one-time token voice:prepare grants. */
export interface AppMicGate {
  voiceEnabled(): boolean;
  /** Whether this web contents holds a live token; `consume` uses it up. */
  hasToken(webContentsId: unknown, consume: boolean): boolean;
  /** Records the answer to an app window's microphone request. */
  note?(webContentsId: unknown, granted: boolean): void;
}

const VOICE_MIC_GATE: AppMicGate = { voiceEnabled: isVoiceEnabled, hasToken: hasMicToken, note: noteMicDecision };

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

/** The capture asked for is the microphone alone: a request's mediaTypes exactly ['audio'], a check's mediaType 'audio'. */
function isAudioOnly(details: FrameContext, kind: PermissionKind): boolean {
  if (kind === 'check') return details.mediaType === 'audio';
  const types = details.mediaTypes;
  return Array.isArray(types) && types.length === 1 && types[0] === 'audio';
}

/**
 * The microphone, for experimental voice. Allowed only when all hold:
 * - an app window's main frame, on an app document (as for every permission);
 * - audio alone: no camera, no screen;
 * - the voice flag is on;
 * - the window holds the one-time token main granted on voice:prepare, after
 *   checking the disclosure was accepted. A request uses the token up; a
 *   check only looks.
 *
 * The same on every platform: nothing here reads process.platform or calls
 * systemPreferences. The operating system's own microphone consent (macOS
 * privacy prompt, Windows privacy settings) sits below this and Linux has
 * none, so this session handler is the whole Clubhouse-side gate.
 */
export function isAppMicAllowed(
  scope: AppDocumentScope | null,
  webContents: MaybeWebContents,
  details: FrameContext | null | undefined,
  kind: PermissionKind,
  gate: AppMicGate = VOICE_MIC_GATE,
): boolean {
  const allowed = decideMic(scope, webContents, details, kind, gate);
  // So a refused call can say whether Clubhouse or the operating system said no.
  if (kind === 'request' && isAppWindow(webContents)) gate.note?.(webContents?.id, allowed);
  return allowed;
}

function decideMic(
  scope: AppDocumentScope | null,
  webContents: MaybeWebContents,
  details: FrameContext | null | undefined,
  kind: PermissionKind,
  gate: AppMicGate,
): boolean {
  if (!isAppWindow(webContents)) return false;
  if (!details || details.isMainFrame !== true) return false;
  if (!isAppDocumentUrl(scope, details.requestingUrl)) return false;
  if (!isAudioOnly(details, kind)) return false;
  if (!gate.voiceEnabled()) return false;
  // Last, so a request refused for any other reason doesn't use the token up.
  return gate.hasToken(webContents?.id, kind === 'request');
}

export type PermissionDecider = (
  webContents: MaybeWebContents,
  permission: string,
  details: FrameContext | null | undefined,
  kind: PermissionKind,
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
      granted = decide(webContents, permission, details, 'request');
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
      return decide(webContents, permission, details, 'check');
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
  mic: AppMicGate = VOICE_MIC_GATE,
): void {
  const scope = appDocumentScope(entryUrl);
  if (!scope) {
    appLog('core:security', 'warn', 'App entry URL not recognized; all permission requests will be denied');
  }
  installPermissionHandlers(sessions.app, (wc, permission, details, kind) => (permission === 'media'
    ? isAppMicAllowed(scope, wc, details, kind, mic)
    : isAppPermissionAllowed(scope, wc, permission, details)), 'app');
  installPermissionHandlers(sessions.browser, () => false, 'browser');
}
