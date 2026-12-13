import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { typedInvoke } from '../shared/ipc-types';

// The isolated preload observes the desktop gesture itself. A renderer call
// outside this event, even within a longer user-activation window, cannot answer.
let click: MouseEvent | undefined;
if (typeof window !== 'undefined' && window.top === window && typeof window.addEventListener === 'function') {
  window.addEventListener('click', event => {
    if (!event.isTrusted || !(event.target instanceof Element)
      || !event.target.closest('button[data-install-review]')) return;
    click = event;
    window.setTimeout(() => { if (click === event) click = undefined; }, 0);
  }, true);
}

function tapped(id: string, action: string, expiresAt: number, choice: string): boolean {
  const event = click;
  click = undefined;
  if (!event?.isTrusted || !event.eventPhase || !(event.target instanceof Element)) return false;
  const button = event.target.closest<HTMLButtonElement>('button[data-install-review]');
  return !!button && button.dataset.installReview === id && button.dataset.choice === choice
    && button.dataset.action === action && button.dataset.expiry === String(expiresAt);
}

export const mcpInstall = {
  list: () => typedInvoke(ipcRenderer.invoke.bind(ipcRenderer), IPC.MCP_INSTALL.LIST),
  answer(id: string, action: string, expiresAt: number, approve: boolean) {
    if (typeof approve !== 'boolean' || !tapped(id, action, expiresAt, approve ? 'approve' : 'decline')) {
      return Promise.resolve('stale' as const);
    }
    return typedInvoke(ipcRenderer.invoke.bind(ipcRenderer), IPC.MCP_INSTALL.ANSWER, id, action, expiresAt, approve);
  },
  enter(id: string, action: string, expiresAt: number) {
    if (!tapped(id, action, expiresAt, 'enter')) return Promise.resolve('unavailable' as const);
    return typedInvoke(ipcRenderer.invoke.bind(ipcRenderer), IPC.MCP_INSTALL.ENTER, id, action, expiresAt);
  },
  onChanged(callback: () => void) {
    const listener = () => callback();
    ipcRenderer.on(IPC.MCP_INSTALL.CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.MCP_INSTALL.CHANGED, listener); };
  },
};
