import { useEffect } from 'react';
import { namesGroup } from '../../../../shared/group-change-events';
import { onRemoteBoardChanged, useAnnexClientStore } from '../../../stores/annexClientStore';
import { useBulletinReadStore } from '../../../stores/bulletinReadStore';
import { POLL_INTERVAL_MS } from './GroupProjectBoardParts';

export interface BoardSource {
  groupProjectId: string;
  isRemote: boolean;
  satelliteId: string | null;
  /** Read again when channels are marked read elsewhere, for a view that only counts unread. */
  followRead?: boolean;
}

/**
 * Reads a board now, and again whenever it changes (#5470). This computer's
 * boards tell the window; a connected computer that agreed to change events
 * tells it over Annex, and says so again after any gap, so a reconnect catches
 * up. Anything else (an older computer, one that is away) is polled as before.
 *
 * `load` answers whether every read worked. With no next poll to cover it, a
 * failed one is tried again after the poll interval.
 */
export function useBoardRefresh({ groupProjectId, isRemote, satelliteId, followRead = false }: BoardSource, load: (current: () => boolean) => Promise<boolean>): void {
  const host = isRemote ? satelliteId : null;
  const hostTells = useAnnexClientStore((s) => host !== null
    && s.satellites.some((sat) => sat.id === host && sat.state === 'connected' && sat.groupChangeEvents === true));

  useEffect(() => {
    let cancelled = false;
    const current = () => !cancelled;
    const onLocalChange = window.clubhouse.groupProject?.onBulletinChanged;

    if (host !== null ? !hostTells : !onLocalChange) {
      let running = false;
      const poll = async (): Promise<void> => {
        if (running || !current()) return;
        running = true;
        try { await load(current); }
        finally { running = false; }
      };
      const onVisibilityChange = () => { if (!document.hidden) void poll(); };
      void poll();
      const interval = setInterval(() => { if (!document.hidden) void poll(); }, POLL_INTERVAL_MS);
      document.addEventListener('visibilitychange', onVisibilityChange);
      return () => { cancelled = true; clearInterval(interval); document.removeEventListener('visibilitychange', onVisibilityChange); };
    }

    // One read at a time, so an older answer never lands on a newer one; a change meanwhile reads once more.
    let running = false;
    let again = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (): Promise<void> => {
      again = true;
      if (running) return;
      running = true;
      clearTimeout(retry);
      let ok = true;
      while (again && current()) {
        again = false;
        ok = await load(current);
      }
      running = false;
      if (!ok && current()) retry = setTimeout(() => { void refresh(); }, POLL_INTERVAL_MS);
    };

    const offs: Array<(() => void) | undefined> = [];
    if (host !== null) {
      const hostId = groupProjectId.startsWith('remote||') ? groupProjectId.split('||').pop() ?? groupProjectId : groupProjectId;
      offs.push(onRemoteBoardChanged((from, ids) => { if (from === host && namesGroup(ids, hostId)) void refresh(); }));
    } else {
      offs.push(onLocalChange?.((ids) => { if (namesGroup(ids, groupProjectId)) void refresh(); }));
    }
    if (followRead) {
      offs.push(useBulletinReadStore.subscribe((state, previous) => {
        const before = previous.lastRead[groupProjectId];
        // The first load of saved read state isn't a change.
        if (before && state.lastRead[groupProjectId] !== before) void refresh();
      }));
    }
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      for (const off of offs) off?.();
    };
  }, [host, hostTells, groupProjectId, followRead, load]);
}
