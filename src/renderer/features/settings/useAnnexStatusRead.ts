import { useEffect, useRef, useState } from 'react';
import { presentAnnexStatus, type AnnexStatusReadPort, type StatusObservation } from './annexStatusPresentation';

/** Read-only view lifetime. No shared cache, retry, settings write or connectivity inference. */
export function useAnnexStatusRead(port: AnnexStatusReadPort | undefined, debug: boolean, generation: string, peer?: string) {
  const scope = JSON.stringify([peer ?? 'local', debug, generation]);
  const lifetime = useRef({ scope, port, token: Symbol() });
  if (lifetime.current.scope !== scope || lifetime.current.port !== port) lifetime.current = { scope, port, token: Symbol() };
  const token = lifetime.current.token;
  const [attempt, refresh] = useState(0);
  const busy = useRef<symbol | null>(null);
  const [read, setRead] = useState<{ token: symbol; observation?: StatusObservation; pending: boolean; error: boolean }>();
  useEffect(() => {
    if (!port) return;
    let active = true;
    busy.current = token;
    setRead(old => ({ token, observation: old?.token === token ? old.observation : undefined, pending: true, error: false }));
    Promise.resolve().then(() => peer ? port.peer(peer, debug) : port.local(debug)).then(value => {
      const snapshot = presentAnnexStatus(value);
      if (active && lifetime.current.token === token) setRead({ token, observation: { snapshot, checkedAt: Date.now(), stale: false }, pending: false, error: false });
    }).catch(() => {
      // telemetry-exempt: sanitized read failure is visible; no raw remote error or fallback state.
      if (active && lifetime.current.token === token) setRead(old => ({ token, observation: old?.token === token && old.observation ? { ...old.observation, stale: true } : undefined, pending: false, error: true }));
    }).finally(() => { if (active && busy.current === token) busy.current = null; });
    return () => { active = false; if (busy.current === token) busy.current = null; };
  }, [port, token, attempt, debug, peer]);
  useEffect(() => {
    if (!port || peer) return; // A peer report is fetched only by a human opening or refreshing it.
    const timer = setInterval(() => { if (busy.current === null) refresh(value => value + 1); }, 5000);
    return () => clearInterval(timer);
  }, [port, peer, token]);
  const current = read?.token === token ? read : undefined;
  return { observation: current?.observation, pending: !!port && (!current || current.pending), error: !port || current?.error === true,
    refresh: () => { if (busy.current === null) refresh(value => value + 1); } };
}
