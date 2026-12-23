import { useEffect, useRef, useState } from 'react';
import { presentAnnexStatus, type StatusObservation } from './annexStatusPresentation';

/** How long local changes are gathered into one read. */
const CHANGE_GATHER_MS = 250;
/** Between reads without change events, and before a failed local read is tried again. */
const LOCAL_READ_MS = 5_000;

/** Read-only view lifetime. No shared cache, settings write or connectivity inference. */
export function useAnnexStatusRead(debug: boolean, generation: string, peer?: string) {
  const scope = JSON.stringify([peer ?? 'local', debug, generation]);
  const lifetime = useRef({ scope, token: Symbol() });
  if (lifetime.current.scope !== scope) lifetime.current = { scope, token: Symbol() };
  const token = lifetime.current.token;
  const [attempt, refresh] = useState(0);
  const busy = useRef<symbol | null>(null);
  /** Something changed during a read, which may have missed it. */
  const missed = useRef(false);
  const [read, setRead] = useState<{ token: symbol; observation?: StatusObservation; pending: boolean; error: boolean }>();
  useEffect(() => {
    const annex = window.clubhouse.annex;
    let active = true;
    busy.current = token;
    missed.current = false;
    setRead(old => ({ token, observation: old?.token === token ? old.observation : undefined, pending: true, error: false }));
    Promise.resolve().then(() => peer ? annex.readPeerDiagnosticStatus(peer, debug) : annex.readDiagnosticStatus(debug)).then(value => {
      const snapshot = presentAnnexStatus(value);
      if (active && lifetime.current.token === token) setRead({ token, observation: { snapshot, checkedAt: Date.now(), stale: false }, pending: false, error: false });
    }).catch(() => {
      // telemetry-exempt: sanitized read failure is visible; no raw remote error or fallback state.
      if (active && lifetime.current.token === token) setRead(old => ({ token, observation: old?.token === token && old.observation ? { ...old.observation, stale: true } : undefined, pending: false, error: true }));
    }).finally(() => {
      if (!active || busy.current !== token) return;
      busy.current = null;
      if (missed.current) refresh(value => value + 1);
    });
    return () => { active = false; if (busy.current === token) busy.current = null; };
  }, [token, attempt, debug, peer]);
  useEffect(() => {
    if (peer) return; // A peer report is fetched only by a human opening or refreshing it.
    const annex = window.clubhouse.annex;
    // Main sends the status for everything this report shows; the others only tell sooner.
    if (!annex?.onStatusChanged) {
      const interval = setInterval(() => { if (busy.current === null) refresh(value => value + 1); }, LOCAL_READ_MS);
      return () => clearInterval(interval);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        if (busy.current === null) refresh(value => value + 1);
        else missed.current = true;
      }, CHANGE_GATHER_MS);
    };
    const offs = [annex.onStatusChanged(changed), annex.onPeersChanged?.(changed), annex.onDevicesChanged?.(changed)];
    return () => {
      clearTimeout(timer);
      for (const off of offs) off?.();
    };
  }, [peer, token]);
  const failed = !peer && read?.token === token && read.error;
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => { if (busy.current === null) refresh(value => value + 1); }, LOCAL_READ_MS);
    return () => clearTimeout(timer);
  }, [failed, token]);
  const current = read?.token === token ? read : undefined;
  return { observation: current?.observation, pending: !current || current.pending, error: current?.error === true,
    refresh: () => { if (busy.current === null) refresh(value => value + 1); } };
}
