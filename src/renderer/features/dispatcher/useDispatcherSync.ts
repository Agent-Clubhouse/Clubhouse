import { useEffect, useRef } from 'react';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { useAgentStore } from '../../stores/agentStore';
import { useUIStore } from '../../stores/uiStore';
import { rendererLog } from '../../plugins/renderer-logger';
import { useDispatcherRead, useDispatcherState } from './useDispatcherEnabled';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { useDispatcherStore } from './dispatcherStore';
import { loadDispatcherDebug } from './dispatcherDebug';

/**
 * Keeps the renderer's Dispatcher in step with main (#2538): the shared
 * state, and the agent shown as it (its chat, #3036) in the agent store under DISPATCHER_PROJECT_ID with
 * its folder as the project path, loaded the way a project's agents are.
 * Turning it off drops the agent and closes its view, once it has stopped: MCP
 * going off leaves a running one running, so it stays. A failed load is kept
 * in the store for the view to show, and Retry loads again. Mounted once, by
 * the shell.
 */
export function useDispatcherSync(): void {
  const { state, error } = useDispatcherRead();
  const loadedId = useRef<string | null>(null);
  const loadAttempt = useDispatcherStore((s) => s.loadAttempt);

  // The debug view's switch (#3188), read once; Settings > Experimental keeps it current.
  useEffect(() => { void loadDispatcherDebug(); }, []);

  useEffect(() => {
    const store = useDispatcherStore.getState();
    store.setState(state);
    store.setLoadError(error);
    const on = (!!state?.enabled || !!state?.running) && !!state.chatAgentId && !!state.chatPath;
    if (!on) {
      if (loadedId.current) useAgentStore.getState().removeAgent(loadedId.current);
      loadedId.current = null;
      useUIStore.getState().setDispatcherOpen(false);
      return;
    }
    if (loadedId.current && loadedId.current !== state.chatAgentId) useAgentStore.getState().removeAgent(loadedId.current);
    loadedId.current = state.chatAgentId;
    // A resume that ran before this state arrived keyed the agent on its folder (#2552).
    const loaded = useAgentStore.getState().agents[state.chatAgentId!];
    if (loaded && loaded.projectId !== DISPATCHER_PROJECT_ID) {
      useAgentStore.setState((s) => ({ agents: { ...s.agents, [loaded.id]: { ...s.agents[loaded.id], projectId: DISPATCHER_PROJECT_ID } } }));
    }
    // A config change (model, runtime) arrives as a new state, and reloading picks it up.
    let current = true;
    const agentId = state.chatAgentId!;
    useAgentStore.getState().loadDurableAgents(DISPATCHER_PROJECT_ID, state.chatPath!).then(() => {
      if (current && !useAgentStore.getState().agents[agentId]) {
        useDispatcherStore.getState().setLoadError('Its agent wasn’t found in its folder.');
      }
    }).catch((err) => {
      rendererLog('core:agents', 'error', 'Failed to load the Dispatcher agent', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
      if (current) useDispatcherStore.getState().setLoadError(ipcErrorMessage(err));
    });
    return () => { current = false; };
  }, [state, error, loadAttempt]);
}

/**
 * The Dispatcher's state from main, for a popout window (#3235): the store
 * only, so isDispatcherAgent, its folder and its Behavior resolve there. The
 * main window loads its agent, and the popout gets it with the other agents.
 */
export function useDispatcherStateMirror(): void {
  const state = useDispatcherState();
  useEffect(() => { useDispatcherStore.getState().setState(state); }, [state]);
}
