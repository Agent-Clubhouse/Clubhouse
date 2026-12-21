import type { ChatSessionState } from '../../../shared/chat';

/** Startup or an open turn: new prompts must wait. Kept public for legacy consumers. */
export const BUSY_STATES: ReadonlySet<ChatSessionState> = new Set(['starting', 'running', 'waiting_permission', 'waiting_input']);

export function isChatAgentBusy(state: ChatSessionState | 'unknown' | undefined): boolean {
  return state !== undefined && state !== 'unknown' && BUSY_STATES.has(state);
}

/**
 * An established turn only. Helper-update coalescing deliberately excludes starting:
 * it batches updates during a turn, whereas its flush guard must also wait for startup.
 * Group delivery and restart observations historically use the same mid-turn meaning.
 */
export function isChatAgentMidTurn(state: ChatSessionState | 'unknown' | undefined): boolean {
  return state !== 'starting' && isChatAgentBusy(state);
}
