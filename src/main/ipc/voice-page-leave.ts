import type { WebContents } from 'electron';

/**
 * Calls onLeave once when the page in this window goes away while the
 * webContents stays: it closes, reloads, navigates to another document or its
 * renderer dies. A same-document navigation (a route or hash change) keeps
 * the page. Returns a function that stops watching.
 */
export function watchPageLeave(sender: WebContents, onLeave: () => void): () => void {
  let done = false;
  const leave = (): void => {
    if (done) return;
    done = true;
    off();
    onLeave();
  };
  // Electron passes a details object first; older builds passed (url, isInPlace, isMainFrame) after the event.
  const onNavigate = (details: unknown, _url?: unknown, legacyInPlace?: unknown, legacyMainFrame?: unknown): void => {
    const d = (details ?? {}) as { isMainFrame?: unknown; isSameDocument?: unknown };
    const mainFrame = typeof d.isMainFrame === 'boolean' ? d.isMainFrame : legacyMainFrame === true;
    const sameDocument = typeof d.isSameDocument === 'boolean' ? d.isSameDocument : legacyInPlace === true;
    if (mainFrame && !sameDocument) leave();
  };
  function off(): void {
    sender.removeListener('destroyed', leave);
    sender.removeListener('render-process-gone', leave);
    sender.removeListener('did-start-navigation', onNavigate);
  }
  if (sender.isDestroyed()) {
    leave();
    return () => undefined;
  }
  sender.once('destroyed', leave);
  sender.once('render-process-gone', leave);
  sender.on('did-start-navigation', onNavigate);
  return () => { done = true; off(); };
}
