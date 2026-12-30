/** Fixed guidance shared by local and remote tool results and the chat card. */
export const TERMINAL_CONTEXT_MESSAGE = 'Not moved. In Terminal view, Clubhouse can’t confirm the agent gets its saved context. Switch the agent’s View to Chat in its settings and try again, or ask the Dispatcher to move it without saved context.';
export const TERMINAL_HELD_MESSAGE = 'Not moved, to protect queued messages. Clubhouse found messages waiting for this agent, or couldn’t check. Look at its queue on the computer it runs on, then try again.';
export const TERMINAL_PENDING_MESSAGE = 'Not moved. An earlier move still has saved context waiting for this agent. Switch its View to Chat in its settings. Ask the Dispatcher to check whether it can wake the agent in a fresh session to deliver the context.';
export const TERMINAL_PHONE_MESSAGE = 'Not moved. Clubhouse can’t confirm the agent gets its saved context in Terminal view. You can’t skip it from your phone. On the agent’s computer, switch its View to Chat in its settings and try again.';

export const TERMINAL_REFUSALS = {
  terminal_context_unverified: { message: TERMINAL_CONTEXT_MESSAGE, canMoveWithoutContext: true },
  terminal_context_held: { message: TERMINAL_HELD_MESSAGE, canMoveWithoutContext: false },
  terminal_context_pending: { message: TERMINAL_PENDING_MESSAGE, canMoveWithoutContext: false },
  terminal_context_phone: { message: TERMINAL_PHONE_MESSAGE, canMoveWithoutContext: false },
} as const;

export function isTerminalRefusal(code: unknown): code is keyof typeof TERMINAL_REFUSALS {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(TERMINAL_REFUSALS, code);
}
