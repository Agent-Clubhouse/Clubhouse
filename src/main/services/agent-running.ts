/** Whether an agent is running, starting or stopping, across its terminal, headless and chat runtimes. */
import { isChatAgent } from './agent-runtime';
import * as headlessManager from './headless-manager';
import * as ptyManager from './pty-manager';
import { isShellSession } from './pty-shell-sessions';

export function isHeadlessAgent(agentId: string): boolean {
  return headlessManager.isHeadless(agentId);
}

/**
 * Whether an agent currently has a live session in the main process — a PTY or
 * a headless run. Live sessions outlive the renderer window, so this is the
 * source of truth when a reopened window reconciles status (see
 * `getRunningAgentIds`).
 */
export function isAgentRunning(agentId: string): boolean {
  // A plain shell under the id is someone's terminal, not the agent running: the app never shows it as the agent's.
  return (ptyManager.isRunning(agentId) && !isShellSession(agentId)) || isHeadlessAgent(agentId) || isChatAgent(agentId);
}

/**
 * Whether an agent was told to stop and its PTY has not exited yet. Such an
 * agent still counts as running, but anything written to it is lost.
 */
export function isAgentStopping(agentId: string): boolean {
  return ptyManager.isStopping(agentId);
}

/**
 * Given a set of candidate agent IDs, return those with a live session. Used by
 * the renderer to reconcile durable-agent status on window reopen so genuinely
 * running agents don't briefly show as 'sleeping' until the next poll tick.
 */
export function getRunningAgentIds(agentIds: string[]): string[] {
  return agentIds.filter(isAgentRunning);
}

/** Spawns in progress; shutdown lets them settle before stopping runtimes (#2053). */
export const inflightSpawns = new Map<Promise<void>, string>();

/** Includes launch preflights and PTY shells whose CLI launch command is still pending. */
export function isAgentStarting(agentId: string): boolean {
  return [...inflightSpawns.values()].includes(agentId) || ptyManager.hasPendingCommand?.(agentId) === true;
}

/** Resolves once every spawn in progress, including ones started meanwhile, has settled. */
export async function whenSpawnsSettled(): Promise<void> {
  while (inflightSpawns.size) await Promise.allSettled(inflightSpawns.keys());
}
