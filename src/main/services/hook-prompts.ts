/**
 * Prompts a terminal agent took, as its CLI's own hook named them. Only from a CLI whose hook runs as the agent
 * takes the prompt (NormalizedHookEvent.prompt). In memory only, and only the last few.
 */
import { listenerSet } from '../util/listener-set';

const KEPT = 8;

export interface TakenPrompt { text: string; at: number }

const taken = new Map<string, TakenPrompt[]>();
const listeners = listenerSet<[agentId: string]>();
/** Calls back after a prompt was added to an agent's `takenPrompts`. */
export const onPromptTaken = listeners.on;

/** Hooks reach the hook server only with that launch's nonce. */
export function notePromptTaken(agentId: string, text: string, at = Date.now()): void {
  taken.set(agentId, [...taken.get(agentId) ?? [], { text, at }].slice(-KEPT));
  listeners.emit(agentId);
}

export function takenPrompts(agentId: string): readonly TakenPrompt[] {
  return taken.get(agentId) ?? [];
}

/** The agent's process ended. */
export function forgetTakenPrompts(agentId: string): void {
  taken.delete(agentId);
}
