import { useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { shallow } from 'zustand/vanilla/shallow';
import type { AgentInfo, AgentsAPI, Disposable, PluginAgentDetailedStatus } from '../../../../shared/plugin-types';
import { createAgentListReader } from '../../plugin-api-agents';

type Detail = PluginAgentDetailedStatus | null;
export const isSleeping = (agent: Pick<AgentInfo, 'status'>) => agent.status === 'sleeping' || agent.status === 'error';

function indexAgents(list: readonly AgentInfo[]) {
  const byId = new Map<string, AgentInfo>();
  const sleeping = new Set<string>();
  for (const agent of list) {
    byId.set(agent.id, agent);
    if (isSleeping(agent)) sleeping.add(agent.id);
  }
  return { list, byId, sleeping };
}

type AgentIndex = ReturnType<typeof indexAgents>;
type Snapshot = AgentIndex & { detail: (id: string) => Detail };

// A board, its cards and its pickers share a single plugin subscription.
// Keep project and app scopes separate, including when both show the same agent.
const sources = new WeakMap<AgentsAPI, ReturnType<typeof createSource>>();

function createSource(api: AgentsAPI) {
  const listeners = new Set<() => void>();
  let subscription: Disposable | undefined;
  let readList = createAgentListReader(api);
  let index: AgentIndex | undefined;
  let current: Snapshot | undefined;
  let details = new Map<string, Detail>();

  function snapshot(): Snapshot {
    if (current) return current;
    const list = readList();
    if (list !== index?.list) index = indexAgents(list);
    // Only read statuses used by mounted cards or a picker. Retain equal
    // values for attention selectors, without keeping older snapshots alive.
    const previous = details;
    const next = new Map<string, Detail>();
    details = next;
    current = {
      ...index,
      detail(id) {
        if (!next.has(id)) {
          const status = api.getDetailedStatus(id);
          const last = previous.get(id);
          if (last && shallow(last, status)) next.set(id, last);
          else next.set(id, status && { ...status });
        }
        return next.get(id) ?? null;
      },
    };
    return current;
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!subscription) {
      subscription = api.onAnyChange(() => {
        current = undefined;
        for (const notify of listeners) notify();
      });
      // Let React recheck changes between the first render and subscribe.
      current = undefined;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      subscription?.dispose();
      subscription = undefined;
      current = index = undefined;
      details = new Map();
      readList = createAgentListReader(api);
    };
  }

  return { subscribe, snapshot };
}

const skip = () => () => {};

/** Select a flat value, or pass null to leave an inactive card unsubscribed. */
export function useCanvasAgents<T>(api: AgentsAPI, select: (data: Snapshot) => T): T;
export function useCanvasAgents<T>(api: AgentsAPI, select: ((data: Snapshot) => T) | null): T | null;
export function useCanvasAgents<T>(api: AgentsAPI, select: ((data: Snapshot) => T) | null): T | null {
  let source = sources.get(api);
  if (!source) {
    source = createSource(api);
    sources.set(api, source);
  }
  const pick = useShallow((data: Snapshot | null) => data && select ? select(data) : null);
  return useSyncExternalStore(select ? source.subscribe : skip, () => pick(select ? source.snapshot() : null));
}
