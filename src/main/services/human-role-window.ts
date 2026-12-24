/** A real human main-frame window, retained across view, change and outcome reads. */
import { BrowserWindow } from 'electron';
import { randomBytes } from 'node:crypto';
export interface HumanRoleWindow { nonce: string; signal: AbortSignal; current(): void }

/**
 * One scope for each such window, retired when it closes or navigates. With `sameDocumentStays`, only leaving the
 * document in its main frame retires it. `refusal` is what any other caller, and a retired scope, is told.
 */
export function humanWindowScopes(refusal: () => Error, sameDocumentStays = false) {
  const windows = new WeakMap<Electron.WebContents, HumanRoleWindow>();
  return (event: Electron.IpcMainInvokeEvent): HumanRoleWindow => {
    const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
    const refuse = (): never => { throw refusal(); };
    if (!window || window.isDestroyed() || sender.isDestroyed() || !frame || frame !== sender.mainFrame) return refuse();
    const prior = windows.get(sender);
    if (prior) { prior.current(); return prior; }
    const controller = new AbortController();
    const scope: HumanRoleWindow = { nonce: randomBytes(16).toString('hex'), signal: controller.signal, current() {
      if (controller.signal.aborted || sender.isDestroyed() || window.isDestroyed() || frame !== sender.mainFrame || BrowserWindow.fromWebContents(sender) !== window) refuse();
    } };
    const navigate = (_event: Electron.Event, _url: string, isSameDocument: boolean, isMainFrame: boolean) => {
      if (!sameDocumentStays || isMainFrame && !isSameDocument) retire();
    };
    const retire = () => {
      controller.abort(); if (windows.get(sender) === scope) windows.delete(sender);
      sender.off('destroyed', retire); sender.off('did-start-navigation', navigate);
    };
    sender.once('destroyed', retire); sender.on('did-start-navigation', navigate); windows.set(sender, scope); return scope;
  };
}

export const humanRoleWindow = humanWindowScopes(() => new Error('group_roles_human_window_required'));
