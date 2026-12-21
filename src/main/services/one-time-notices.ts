import { IPC } from '../../shared/ipc-channels';
import type { AppNotice } from '../../shared/one-time-notices';
import { createSettingsStore } from './settings-store';
import { appLog } from './log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

interface Delivery { notice: AppNotice; windowId?: number }

/** Readiness is established by the subscribed renderer's initial take. */
export function createNoticeService(deps: {
  shown: () => string[];
  saveShown: (ids: string[]) => void;
  broadcast: (notice: AppNotice) => void;
}) {
  const pending: Delivery[] = [];
  const ready = new Map<number, boolean>();
  const shown = new Set<string>();
  const keys = (notice: AppNotice) => notice.onceIds ?? [notice.id];
  const alreadyShown = (notice: AppNotice) => notice.once && keys(notice).every(id => shown.has(id) || deps.shown().includes(id));
  const record = (notice: AppNotice) => {
    if (!notice.once) return;
    for (const id of keys(notice)) shown.add(id);
    deps.saveShown([...new Set([...deps.shown(), ...shown])]);
  };
  return {
    isShown: (id: string) => shown.has(id) || deps.shown().includes(id),
    isKnown: (id: string) => shown.has(id) || deps.shown().includes(id) || pending.some(row => row.notice.once && keys(row.notice).includes(id)),
    postNotice(notice: AppNotice, windowId?: number): void {
      if (alreadyShown(notice) || pending.some(row => row.notice.id === notice.id && row.windowId === windowId)) return;
      // Annex observes action notices even when this host has no renderer.
      if (windowId === undefined) deps.broadcast(notice);
      if (windowId === undefined && [...ready.values()].some(main => !notice.mainOnly || main)) {
        record(notice);
      } else pending.push({ notice, windowId });
    },
    takePendingNotices(windowId: number, main: boolean): AppNotice[] {
      ready.set(windowId, main);
      const notices: AppNotice[] = [];
      for (let i = 0; i < pending.length;) {
        const row = pending[i];
        if ((row.windowId !== undefined && row.windowId !== windowId) || (row.notice.mainOnly && !main)) { i++; continue; }
        pending.splice(i, 1);
        if (alreadyShown(row.notice)) continue;
        notices.push(row.notice);
        record(row.notice);
      }
      return notices;
    },
    forgetWindow(windowId: number): void {
      ready.delete(windowId);
      for (let i = pending.length - 1; i >= 0; i--) if (pending[i].windowId === windowId) pending.splice(i, 1);
    },
    pauseWindow(windowId: number): void { ready.delete(windowId); },
  };
}

const store = createSettingsStore<{ shown: string[] }>('one-time-notices.json', { shown: [] });
export const notices = createNoticeService({
  shown: () => store.get().shown,
  saveShown: (shown) => {
    void store.update(current => ({ shown: [...new Set([...current.shown, ...shown])] })).catch(error => {
      appLog('core:process', 'warn', 'Could not persist shown notices', { meta: { error: String(error) } });
    });
  },
  broadcast: notice => broadcastToAllWindows(IPC.APP.NOTICE, notice),
});
export const postNotice = notices.postNotice;
