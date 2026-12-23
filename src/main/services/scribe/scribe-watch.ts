/**
 * What the running Scribes watch: their rows in the Dispatcher's helper store,
 * and the read-only connections those give them to agents on this computer.
 *
 * A Scribe reads through ordinary connections with only the read tools on, so
 * each of its calls is checked like any agent's. The connections are derived,
 * never saved: one goes when the Scribe ends, when the agent leaves a watched
 * project, or when the Dispatcher itself may no longer read that agent.
 */
import type { DurableAgentConfig } from '../../../shared/types';
import type { ScribeRun } from '../../../shared/scribe';
import { evaluateGrant, type GrantCallTarget } from '../../../shared/agent-grants';
import { isDisposedAgent } from '../../../shared/agent-helpers';
import { localToolsFromAllow } from '../../../shared/connection-grants';
import { samePath } from '../../util/same-path';
import * as agentConfig from '../agent-config';
import { grantsFromFacts } from '../agent-grants-service';
import { knownAgents, type KnownAgent } from '../app-event-sources';
import { getDispatcherHelpersPath } from '../dispatcher/dispatcher-paths';
import { getDispatcherAgentId, isDispatcherEnabled } from '../dispatcher/dispatcher-service';
import { pathExists } from '../fs-utils';
import { startingTools, type PersistedBinding, type PersistedBindingSource } from '../persisted-bindings';
import * as projectStore from '../project-store';

/** The connection tools a Scribe has. */
export const SCRIBE_READ_TOOLS: readonly string[] = ['get_status', 'read_output', 'check_connectivity'];

export type ScribeRow = DurableAgentConfig & { scribeRun: ScribeRun };

/** Every Scribe that isn't deleted, ended ones included. */
export async function storedScribes(): Promise<DurableAgentConfig[]> {
  const store = getDispatcherHelpersPath();
  if (!await pathExists(store)) return [];
  return (await agentConfig.listDurable(store)).filter((row) => row.scribe === true && !isDisposedAgent(row));
}

const isList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Whether a Scribe still has its time and its owner. A row this can't read counts as ended. */
export function isLiveScribe(row: DurableAgentConfig, now = Date.now()): row is ScribeRow {
  const run = row.scribeRun;
  return row.scribe === true && !!row.parentAgentId && !isDisposedAgent(row) && row.creation?.state !== 'failed'
    && !!run && typeof run.endsAt === 'number' && run.endsAt > now
    && isList(run.agentIds) && isList(run.projectIds) && isList(run.remoteAgents);
}

/** Whether the Dispatcher may read this now, from its saved permissions, so it holds while the Dispatcher sleeps. */
export function dispatcherMayRead(action: 'agent.read' | 'project.read', target: GrantCallTarget): boolean {
  const agentId = getDispatcherAgentId();
  if (!agentId || !isDispatcherEnabled()) return false;
  return evaluateGrant({ caller: { kind: 'agent', agentId }, action, target }, grantsFromFacts(agentId, { dispatcher: true, helper: false, orchestrates: true, crossProject: true })).outcome === 'allow';
}

/** An agent on this computer that a Scribe can watch: saved, and not a Scribe itself. */
export function isWatchable(agent: KnownAgent): boolean {
  return !agent.quick && !agent.scribe;
}

export function mayWatch(agentId: string, agent: KnownAgent): boolean {
  return isWatchable(agent) && dispatcherMayRead('agent.read', {
    kind: 'agent', agentId, projectPath: agent.projectPath,
    relations: agent.parentAgentId === getDispatcherAgentId() ? ['my_helper'] : [],
  });
}

/** The read-only connections of every running Scribe. */
export async function scribeBindings(): Promise<PersistedBinding[]> {
  const scribes = (await storedScribes()).filter((row): row is ScribeRow => isLiveScribe(row));
  if (!scribes.length) return [];
  const projects = await projectStore.list();
  const readOnly = startingTools(localToolsFromAllow(SCRIBE_READ_TOOLS));
  const out: PersistedBinding[] = [];
  for (const [agentId, agent] of knownAgents()) {
    if (!mayWatch(agentId, agent)) continue;
    const project = projects.find((p) => samePath(p.path, agent.projectPath));
    for (const { id, name, scribeRun } of scribes) {
      if (!scribeRun.agentIds.includes(agentId) && !(project && scribeRun.projectIds.includes(project.id))) continue;
      out.push({
        agentId: id, targetId: agentId, targetKind: 'agent', label: agent.name ?? agentId, agentName: name,
        ...(agent.name && { targetName: agent.name }), ...(project && { projectName: project.displayName || project.name }),
        ...readOnly,
      });
    }
  }
  return out;
}

export const scribeBindingSource: PersistedBindingSource = {
  id: 'scribes', prune: true, readOnlyCollect: true, collect: scribeBindings,
};
