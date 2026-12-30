/** Fixed guidance shared by local and remote tool results and the chat card. */
export const TERMINAL_CONTEXT_MESSAGE = 'Not moved. In Terminal view, Clubhouse can’t confirm the agent gets its saved context. If Chat is available, switch the agent’s View to Chat in its settings and try again. Or ask the Dispatcher to move it without saved context.';
export const TERMINAL_HELD_MESSAGE = 'Not moved. Messages may be waiting for this agent. Ask the Dispatcher to wake it to deliver them. Let it finish, put it to sleep, then try again. If the saved queue is damaged, Clubhouse can’t repair it in the app.';
export const TERMINAL_PENDING_MESSAGE = 'Not moved. An earlier move still has saved context waiting for this agent. Don’t start it from the app first. If Chat is available, switch its View to Chat in its settings. Ask the Dispatcher to check whether it can wake the agent in a fresh session to deliver the context.';
export const TERMINAL_PHONE_MESSAGE = 'Not moved. Clubhouse can’t confirm the agent gets its saved context in Terminal view. You can’t skip it from your phone. If Chat is available, switch the agent’s View to Chat in its settings on the computer it runs on, then try again.';

export const TERMINAL_UNREADABLE_MESSAGE = 'Not moved. Clubhouse couldn’t check the saved handoff on the agent’s computer. Keep the files there and ask for help before trying again.';

export const TERMINAL_REFUSALS = {
  terminal_context_unreadable: { message: TERMINAL_UNREADABLE_MESSAGE, canMoveWithoutContext: false },
  terminal_context_unverified: { message: TERMINAL_CONTEXT_MESSAGE, canMoveWithoutContext: true },
  terminal_context_held: { message: TERMINAL_HELD_MESSAGE, canMoveWithoutContext: false },
  terminal_context_pending: { message: TERMINAL_PENDING_MESSAGE, canMoveWithoutContext: false },
  terminal_context_phone: { message: TERMINAL_PHONE_MESSAGE, canMoveWithoutContext: false },
} as const;

export function isTerminalRefusal(code: unknown): code is keyof typeof TERMINAL_REFUSALS {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(TERMINAL_REFUSALS, code);
}
