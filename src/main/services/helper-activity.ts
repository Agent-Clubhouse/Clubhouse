/**
 * Whether an agent has helpers at work, for its chat runtime's idle sleep
 * (#4356). An orchestrator that ended its turn to wait for helpers is idle,
 * but a helper reports only to a running parent, so the parent stays awake
 * while any of its helpers is starting or running.
 *
 * Synchronous on purpose: the idle timer asks from a timer callback. Running
 * helpers come from the in-memory agent list (app-event-sources); helpers a
 * start or wake is still spawning are recorded here by helper-tools, since a
 * helper whose worktree is being created isn't in that list yet.
 */

import { knownAgents } from './app-event-sources';
import { getAgentRuntime } from './agent-runtime/registry';

/** Helpers a start or wake is spawning, by helper id, with their parent's id. */
const spawning = new Map<string, string>();

export function markHelperSpawning(helperId: string, parentAgentId: string): void {
  spawning.set(helperId, parentAgentId);
}

export function clearHelperSpawning(helperId: string): void {
  spawning.delete(helperId);
}

export function isHelperSpawning(helperId: string): boolean {
  return spawning.has(helperId);
}

/** True while any helper of this agent is being started or has a running process. */
export function hasActiveHelpers(parentAgentId: string): boolean {
  for (const parent of spawning.values()) if (parent === parentAgentId) return true;
  for (const [id, agent] of knownAgents()) {
    if (agent.quick || agent.parentAgentId !== parentAgentId) continue;
    if (getAgentRuntime(id)?.isRunning()) return true;
  }
  return false;
}

/**
 * True while another agent runs this one, so nobody watches its prompts. Read
 * live: a helper kept as an ordinary agent stops being one while it runs.
 * `savedParent` stands in until the agent list has read a new helper.
 */
export function isRunByAnotherAgent(agentId: string, savedParent: string | undefined): boolean {
  const known = knownAgents().get(agentId);
  return !!(known ? known.parentAgentId : savedParent);
}

/** For tests. */
export function resetHelperSpawning(): void {
  spawning.clear();
}
