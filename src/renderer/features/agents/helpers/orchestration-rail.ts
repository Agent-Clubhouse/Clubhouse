import type { Agent } from '../../../../shared/types';

interface RailKeys {
  projects: ReadonlyMap<string, string>;
  parents: ReadonlyMap<string, string>;
}

const keysByRail = new WeakMap<Record<string, Agent>, RailKeys>();

function append(keys: Map<string, string>, id: string, entry: string) {
  const previous = keys.get(id);
  keys.set(id, previous ? `${previous},${entry}` : entry);
}

/**
 * A card follows its project's durable agents and its own helpers across all
 * projects. The agent store replaces the agents record on a rail change, but
 * keeps it on hook events that only change detailed status. Scan once per
 * record and keep the same ordered strings so unrelated edits don't reload a card.
 */
export function orchestrationRailKeys(agents: Record<string, Agent>): RailKeys {
  const cached = keysByRail.get(agents);
  if (cached) return cached;

  const projects = new Map<string, string>();
  const parents = new Map<string, string>();
  for (const agent of Object.values(agents)) {
    if (agent.kind !== 'durable') continue;
    const { id, projectId, parentAgentId, status } = agent;
    const failed = agent.creationFailed ? 'f' : '';
    append(projects, projectId, `${id}:${status}:${parentAgentId ?? ''}:${failed}`);
    if (parentAgentId !== undefined) append(parents, parentAgentId, `${id}:${projectId}:${status}:${failed}`);
  }
  const keys = { projects, parents };
  keysByRail.set(agents, keys);
  return keys;
}
