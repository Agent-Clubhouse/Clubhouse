/** A real human main-frame window, retained across role view, change and outcome reads. */
import { BrowserWindow } from 'electron';
import { randomBytes } from 'node:crypto';
export interface HumanRoleWindow { nonce: string; signal: AbortSignal; current(): void }
const windows = new WeakMap<Electron.WebContents, HumanRoleWindow>();
export function humanRoleWindow(event: Electron.IpcMainInvokeEvent): HumanRoleWindow {
  const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
  const refuse = (): never => { throw new Error('group_roles_human_window_required'); };
  if (!window || window.isDestroyed() || sender.isDestroyed() || !frame || frame !== sender.mainFrame) return refuse();
  const prior = windows.get(sender);
  if (prior) { prior.current(); return prior; }
  const controller = new AbortController();
  const scope: HumanRoleWindow = { nonce: randomBytes(16).toString('hex'), signal: controller.signal, current() {
    if (controller.signal.aborted || sender.isDestroyed() || window.isDestroyed() || frame !== sender.mainFrame || BrowserWindow.fromWebContents(sender) !== window) refuse();
  } };
  const retire = () => {
    controller.abort(); if (windows.get(sender) === scope) windows.delete(sender);
    sender.off('destroyed', retire); sender.off('did-start-navigation', retire);
  };
  sender.once('destroyed', retire); sender.on('did-start-navigation', retire); windows.set(sender, scope); return scope;
}
