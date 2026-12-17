/**
 * MCP call gate: the one check on every new tool call and tool list, by who
 * the caller is. tool-registry asks it at the entry of callTool and
 * getScopedToolList, before any lookup, so wires, group projects, browser,
 * plugin and global tools and call_wire_tool's inner call are all covered. A
 * call already running finishes. Nothing here stops an agent.
 *
 * The Clubhouse MCP always runs, and no setting turns it off for an app, a
 * project or an agent, so a caller this knows is open:
 *
 * - The Dispatcher, a quick agent, a durable agent and a helper are open.
 * - A durable agent whose row is missing is open too, as before.
 * - An agent whose config couldn't be read at start is refused until a read
 *   succeeds: whether it's a helper is unknown, so its tools can't be scoped.
 * - Anything else this doesn't know is refused, running or not. The bridge only lets
 *   running agents in, so that takes something calling callTool directly.
 *
 * spawnAgent sets this before it sets the agent's nonce, and the bridge refuses
 * everything without one, so no call can arrive before it.
 */

import { isDispatcherPath } from '../dispatcher/dispatcher-paths';
import { notifyToolGateChange } from './orchestration-gate';
import type { GrantTarget } from '../../../shared/agent-grants';
import type { DurableAgentConfig } from '../../../shared/types';

export type McpCallAccess = 'open' | 'closed';

export type McpCallerKind = 'quick' | 'durable' | 'helper' | 'unreadable';

const callers = new Map<string, McpCallerKind>();
/** A helper's orchestrator, for the grant check's `parent` (#2968). */
const parents = new Map<string, string>();
/** Running Scribe helpers (#4750): observe-only, never act. */
const scribes = new Set<string>();
const scribeJudges = new Set<string>();
const scribeTargets = new Map<string, readonly GrantTarget[]>();
/** What each caller last resolved to, so a change refreshes its tool list once. */
const lastAccess = new Map<string, McpCallAccess>();

/** What an agent running in `projectPath` may call now. `projectPath` is undefined for one that isn't running. */
export function mcpCallAccess(agentId: string, projectPath: string | undefined): McpCallAccess {
  if (projectPath === undefined) return 'closed';
  if (isDispatcherPath(projectPath)) return 'open';
  const kind = callers.get(agentId);
  return !kind || kind === 'unreadable' ? 'closed' : 'open';
}

/** A quick agent is starting: it has no config, and never gets one. */
export function setMcpCallerQuick(agentId: string, projectPath: string): void {
  recordCaller(agentId, projectPath, 'quick');
}

/**
 * Record a durable agent's config, or a missing row as null. Its tool list refreshes
 * if its access moved. For a quick agent this only refreshes: its kind doesn't change.
 */
export function setMcpCaller(agentId: string, projectPath: string, config: Pick<DurableAgentConfig, 'parentAgentId' | 'scribe' | 'scribeJudge' | 'scribeTargets'> | null | undefined): void {
  if (callers.get(agentId) === 'quick') {
    recordCaller(agentId, projectPath, 'quick');
    return;
  }
  const parentBefore = parents.get(agentId);
  const scribeBefore = scribes.has(agentId);
  const judgeBefore = scribeJudges.has(agentId);
  const targetsBefore = scribeTargets.get(agentId);
  if (config?.parentAgentId) parents.set(agentId, config.parentAgentId);
  else parents.delete(agentId);
  if (config?.scribe === true) {
    scribes.add(agentId);
    if (config.scribeTargets !== undefined) scribeTargets.set(agentId, [...config.scribeTargets]);
    else scribeTargets.delete(agentId);
  } else {
    scribes.delete(agentId);
    scribeTargets.delete(agentId);
  }
  if (config?.scribeJudge === true) scribeJudges.add(agentId);
  else scribeJudges.delete(agentId);
  recordCaller(agentId, projectPath, config?.parentAgentId ? 'helper' : 'durable');
  // Its grants follow its parent (#2968) and scribe profile (#4750).
  const targetsChanged = JSON.stringify(targetsBefore) !== JSON.stringify(scribeTargets.get(agentId));
  if ((parentBefore !== config?.parentAgentId || scribeBefore !== scribes.has(agentId) || judgeBefore !== scribeJudges.has(agentId) || targetsChanged) && callers.get(agentId) !== undefined) {
    notifyToolGateChange(agentId);
  }
}

/** A durable agent whose config couldn't be read at start: closed until setMcpCaller has one. */
export function setMcpCallerUnreadable(agentId: string, projectPath: string): void {
  recordCaller(agentId, projectPath, 'unreadable');
}

/** A running helper's orchestrator, or undefined. */
export function mcpCallerParent(agentId: string): string | undefined {
  return parents.get(agentId);
}

/**
 * Update a running helper's parent immediately after reparenting (#5888) so
 * `parent` and `my_helpers` grant checks and tool lists resolve to the new
 * managing orchestrator without waiting for a restart or watcher cycle.
 * Returns true when an active durable/helper caller was updated.
 */
export function setMcpParent(agentId: string, parentAgentId: string | undefined): boolean {
  const kind = callers.get(agentId);
  if (!kind || kind === 'quick') return false;
  const parentBefore = parents.get(agentId);
  if (parentAgentId) {
    parents.set(agentId, parentAgentId);
    if (kind !== 'unreadable') callers.set(agentId, 'helper');
  } else {
    parents.delete(agentId);
    if (kind !== 'unreadable') callers.set(agentId, 'durable');
  }
  if (parentBefore !== parentAgentId) notifyToolGateChange(agentId);
  return true;
}

/** What this running agent was recorded as. */
export function mcpCallerKind(agentId: string): McpCallerKind | undefined {
  return callers.get(agentId);
}

/** Whether a running caller is a Scribe helper (#4750). */
export function isMcpCallerScribe(agentId: string): boolean {
  return scribes.has(agentId);
}

/** Whether a running caller is a Scribe Tier 2 judge helper (#4758): zero Scribe tool surface. */
export function isMcpCallerScribeJudge(agentId: string): boolean {
  return scribeJudges.has(agentId);
}

/** Optional target scopes recorded for a running Scribe helper (#4750). */
export function mcpCallerScribeTargets(agentId: string): readonly GrantTarget[] | undefined {
  return scribeTargets.get(agentId);
}

function recordCaller(agentId: string, projectPath: string, kind: McpCallerKind): void {
  callers.set(agentId, kind);
  const access = mcpCallAccess(agentId, projectPath);
  const before = lastAccess.get(agentId);
  lastAccess.set(agentId, access);
  if (before !== undefined && before !== access) notifyToolGateChange(agentId);
}

/** The agent stopped. */
export function forgetMcpCaller(agentId: string): void {
  callers.delete(agentId);
  parents.delete(agentId);
  scribes.delete(agentId);
  scribeJudges.delete(agentId);
  scribeTargets.delete(agentId);
  lastAccess.delete(agentId);
}

/** For testing: forget every agent. */
export function _resetMcpCallGateForTesting(): void {
  callers.clear();
  parents.clear();
  scribes.clear();
  scribeJudges.clear();
  scribeTargets.clear();
  lastAccess.clear();
}
