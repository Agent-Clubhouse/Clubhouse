/** Fixed guidance shared by local and remote tool results and the chat card. */
export const TERMINAL_CONTEXT_MESSAGE = 'Clubhouse can’t confirm delivery of context in Terminal. In the agent’s settings, set View to Chat, or ask the Dispatcher to move without saved context.';
export const TERMINAL_HELD_MESSAGE = 'Clubhouse found queued messages or couldn’t check the queue. The move is paused to protect those messages. Check the queue on the agent’s computer before trying again.';
export const TERMINAL_PENDING_MESSAGE = 'An earlier move is waiting for delivery. Set View to Chat in the agent’s settings. A connected agent must wake it in a fresh session and deliver the context. Resuming won’t clear it.';
export const TERMINAL_PHONE_MESSAGE = 'This move has a saved handoff. The phone can’t skip it or confirm delivery in Terminal. On the agent’s computer, set View to Chat in the agent’s settings.';

export const TERMINAL_REFUSALS = {
  terminal_context_unverified: { message: TERMINAL_CONTEXT_MESSAGE, canMoveWithoutContext: true },
  terminal_context_held: { message: TERMINAL_HELD_MESSAGE, canMoveWithoutContext: false },
  terminal_context_pending: { message: TERMINAL_PENDING_MESSAGE, canMoveWithoutContext: false },
  terminal_context_phone: { message: TERMINAL_PHONE_MESSAGE, canMoveWithoutContext: false },
} as const;

export function isTerminalRefusal(code: unknown): code is keyof typeof TERMINAL_REFUSALS {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(TERMINAL_REFUSALS, code);
}
