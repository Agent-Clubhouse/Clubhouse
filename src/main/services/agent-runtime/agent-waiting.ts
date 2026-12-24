/**
 * Thrown by terminal input while the agent's CLI shows its own prompt. Refused
 * before anything was typed, so sending again later can't send it twice.
 *
 * Kept in its own module, with no imports, so callers can recognise the refusal
 * without loading what tracks prompts and permissions.
 */
export class AgentWaitingError extends Error {
  readonly code = 'agent_waiting_for_answer';
  constructor(readonly agentId: string) {
    super('The agent is waiting for an answer in its terminal, so nothing was sent. Someone needs to answer it there first; then send it again. If the terminal shows no question, submit any message there; this clears when that turn ends.');
    this.name = 'AgentWaitingError';
  }
}

/** Whether `err` is a send refused because the agent waits for an answer. */
export function isAgentWaitingError(err: unknown): err is AgentWaitingError {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'agent_waiting_for_answer';
}
