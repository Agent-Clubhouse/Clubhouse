/**
 * The one-time permission for a window to ask for the microphone.
 *
 * voice:prepare grants it to the window that asked, after main has checked
 * that voice is on and its disclosure accepted. The app's media permission
 * handler (app-permissions.ts) allows an audio-only request only from a
 * window holding a live token, and the request uses it up. A token is bound
 * to one webContents id, is used once and expires after MIC_TOKEN_TTL_MS on
 * a monotonic clock (performance.now, which pauses while the computer sleeps,
 * so time asleep doesn't count toward the 30 s). The token also goes when the
 * window's page does (voice-handlers.ts). Nothing else grants the microphone.
 */

/** How long a window has, after voice:prepare, to ask for the microphone. */
export const MIC_TOKEN_TTL_MS = 30_000;

/** Expiry (monotonic ms) by webContents id. */
const tokens = new Map<number, number>();

/**
 * What the app's permission handler last answered a microphone request from
 * each window, since its last voice:prepare. Lets a refused call say whether
 * Clubhouse or the operating system said no.
 */
const decisions = new Map<number, 'granted' | 'refused'>();

/** The permission handler answered a microphone request from this window. */
export function noteMicDecision(webContentsId: unknown, granted: boolean): void {
  if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) return;
  decisions.set(webContentsId, granted ? 'granted' : 'refused');
}

/** The last answer to this window's microphone request since its voice:prepare, if any. */
export function lastMicDecision(webContentsId: number): 'granted' | 'refused' | 'none' {
  return decisions.get(webContentsId) ?? 'none';
}

let clock: () => number = () => performance.now();

/** Let this window ask for the microphone once in the next MIC_TOKEN_TTL_MS. */
export function grantMicToken(webContentsId: number): void {
  if (!Number.isInteger(webContentsId)) return;
  tokens.set(webContentsId, clock() + MIC_TOKEN_TTL_MS);
  decisions.delete(webContentsId);
}

/**
 * Whether this window holds a live token. `consume` uses it up, as a
 * permission request does; a permission check only looks.
 */
export function hasMicToken(webContentsId: unknown, consume: boolean): boolean {
  if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) return false;
  const expiresAt = tokens.get(webContentsId);
  if (expiresAt === undefined) return false;
  if (clock() >= expiresAt) {
    tokens.delete(webContentsId);
    return false;
  }
  if (consume) tokens.delete(webContentsId);
  return true;
}

/** Drop a window's token, as when it goes away. */
export function revokeMicToken(webContentsId: number): void {
  tokens.delete(webContentsId);
  decisions.delete(webContentsId);
}

/** For tests: forget every token and decision, and use this clock. */
export function _resetMicTokensForTesting(now?: () => number): void {
  tokens.clear();
  decisions.clear();
  clock = now ?? (() => performance.now());
}
