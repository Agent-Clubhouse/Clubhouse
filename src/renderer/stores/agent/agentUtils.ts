import type { Agent } from '../../../shared/types';
import { AgentState } from './types';

/** Detailed statuses older than this are considered stale and cleared */
export const STALE_THRESHOLD_MS = 30_000;
/** Keep a small backstop of completed quick agents in-memory before pruning */
export const COMPLETED_QUICK_AGENT_RETENTION_MS = 60_000;
export const MAX_COMPLETED_QUICK_AGENTS = 20;
export const ACTIVITY_UPDATE_THROTTLE_MS = 100;
export const MAX_ACTIVITY_ENTRIES = 500;

/** Records marked running because a window found them that way when it first loaded their project. */
const foundRunning = new WeakSet<Agent>();

/** Marks a record that shows an agent which was already running, so it isn't reported as a start (#4505). */
export function markFoundRunning(agent: Agent): void {
  foundRunning.add(agent);
}

export function wasFoundRunning(agent: Agent): boolean {
  return foundRunning.has(agent);
}

/** Prefix of the temporary id a row shown while an agent is created takes; the real id replaces it. */
const CREATING_PLACEHOLDER_PREFIX = 'creating_';

/** A temporary id for a row shown while an agent is created, before main has given it one. */
export function creatingPlaceholderId(): string {
  return `${CREATING_PLACEHOLDER_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

/** True for a row this window shows while it creates an agent; its creation flow removes it (#3246). */
export function isCreatingPlaceholderId(id: string): boolean {
  return id.startsWith(CREATING_PLACEHOLDER_PREFIX);
}

export function omitRecordKeys<T>(record: Record<string, T>, ids: Set<string>): Record<string, T> {
  if (ids.size === 0) return record;

  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (ids.has(key)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
}

export function omitRecordKey<T>(record: Record<string, T>, id: string): Record<string, T> {
  if (!(id in record)) return record;
  const { [id]: _removed, ...rest } = record;
  return rest;
}

export function protectedAgentIds(
  state: Pick<
    AgentState,
    | 'activeAgentId'
    | 'agentSettingsOpenFor'
    | 'deleteDialogAgent'
    | 'sessionNamePromptFor'
  >,
): Set<string> {
  const ids = [
    state.activeAgentId,
    state.agentSettingsOpenFor,
    state.deleteDialogAgent,
    state.sessionNamePromptFor,
  ].filter((id): id is string => Boolean(id));

  return new Set(ids);
}

export function removeAgentsFromState(
  state: AgentState,
  idsToRemove: Iterable<string>,
): Partial<AgentState> | AgentState {
  const ids = new Set(idsToRemove);
  if (ids.size === 0) return state;

  const agents = omitRecordKeys(state.agents, ids);
  const agentActivity = omitRecordKeys(state.agentActivity, ids);
  const agentSpawnedAt = omitRecordKeys(state.agentSpawnedAt, ids);
  const agentTerminalAt = omitRecordKeys(state.agentTerminalAt, ids);
  const agentDetailedStatus = omitRecordKeys(state.agentDetailedStatus, ids);
  const agentLaunchFailure = omitRecordKeys(state.agentLaunchFailure, ids);
  const cancelledAgentIds = omitRecordKeys(state.cancelledAgentIds, ids);
  const agentIcons = omitRecordKeys(state.agentIcons, ids);
  // A removed agent's after-update resume row goes too, so its button can't bring it back.
  const resumingAgents = omitRecordKeys(state.resumingAgents, ids);
  const resumeAgentNames = omitRecordKeys(state.resumeAgentNames, ids);
  const resumeErrors = omitRecordKeys(state.resumeErrors, ids);

  let projectActiveAgent = state.projectActiveAgent;
  for (const agentId of Object.values(state.projectActiveAgent)) {
    if (agentId && ids.has(agentId)) {
      projectActiveAgent = Object.fromEntries(
        Object.entries(state.projectActiveAgent).filter(([, currentId]) => !currentId || !ids.has(currentId)),
      );
      break;
    }
  }

  const activeAgentId = state.activeAgentId && ids.has(state.activeAgentId) ? null : state.activeAgentId;
  const agentSettingsOpenFor =
    state.agentSettingsOpenFor && ids.has(state.agentSettingsOpenFor) ? null : state.agentSettingsOpenFor;
  const deleteDialogAgent =
    state.deleteDialogAgent && ids.has(state.deleteDialogAgent) ? null : state.deleteDialogAgent;
  const sessionNamePromptFor =
    state.sessionNamePromptFor && ids.has(state.sessionNamePromptFor) ? null : state.sessionNamePromptFor;

  return {
    agents,
    activeAgentId,
    agentSettingsOpenFor,
    deleteDialogAgent,
    agentActivity,
    agentSpawnedAt,
    agentTerminalAt,
    agentDetailedStatus,
    agentLaunchFailure,
    cancelledAgentIds,
    projectActiveAgent,
    agentIcons,
    resumingAgents,
    resumeAgentNames,
    resumeErrors,
    sessionNamePromptFor,
  };
}
