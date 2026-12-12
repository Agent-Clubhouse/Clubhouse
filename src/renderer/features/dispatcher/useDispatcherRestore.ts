import { useEffect, useRef, useState } from 'react';
import { useChromeStore } from '../../chrome/chromeStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useDispatcherStore } from './dispatcherStore';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';

/** Restore only the local surface, after authoritative hydration, without a runtime request. */
export function useDispatcherRestore(): boolean {
  const [pending, setPending] = useState(() => useChromeStore.getState().localDispatcherOpen);
  const state = useDispatcherStore((s) => s.state);
  const error = useDispatcherStore((s) => s.loadError);
  const agent = useAgentStore((s) => state?.chatAgentId ? s.agents[state.chatAgentId] : undefined);
  const cancelled = useRef(false);
  const dispatcherOpen = useUIStore((s) => s.dispatcherOpen);
  const selection = useRemoteDispatcherSelection((s) => s.machine);

  useEffect(() => {
    if (!pending) return;
    const cancel = () => { cancelled.current = true; setPending(false); };
    const off = [
      useUIStore.subscribe((s, p) => { if (s.explorerTab !== p.explorerTab || s.activeHostId !== p.activeHostId || s.dispatcherOpen !== p.dispatcherOpen) cancel(); }),
      useProjectStore.subscribe((s, p) => { if (s.activeProjectId !== p.activeProjectId) cancel(); }),
      useAgentStore.subscribe((s, p) => { if (s.activeAgentId !== p.activeAgentId) cancel(); }),
      useRemoteDispatcherSelection.subscribe(cancel),
      useChromeStore.subscribe((s, p) => { if (s.newAgent !== p.newAgent) cancel(); }),
    ];
    return () => { for (const stop of off) stop(); };
    // One startup attempt; hydration changes are handled below.
  }, []);

  useEffect(() => {
    if (!pending || cancelled.current) return;
    if (error || state && (!state.enabled || !state.chatAgentId || !state.chatPath) ) { setPending(false); return; }
    if (!state?.enabled || !agent) return;
    // Mark this attempt complete before changing navigation, whose subscriptions cancel a pending restore.
    cancelled.current = true;
    setPending(false);
    const ui = useUIStore.getState();
    if (ui.activeHostId || ui.explorerTab !== 'agents' || useChromeStore.getState().newAgent) return;
    useRemoteDispatcherSelection.getState().select(null);
    ui.setDispatcherOpen(true);
  }, [pending, error, state, agent]);

  useEffect(() => {
    if (!pending) useChromeStore.getState().setLocalDispatcherOpen(dispatcherOpen && !selection);
  }, [pending, dispatcherOpen, selection]);
  return pending;
}
