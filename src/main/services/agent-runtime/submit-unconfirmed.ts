/**
 * Thrown by terminal input when the CLI did not report the pasted input as
 * submitted: it may still be in its input box, or may have been delivered with
 * a late report. Callers report it as failed without treating it as refused.
 *
 * Kept in its own module, with no imports, so callers can recognise it even
 * where tests replace the runtime modules.
 */
export class SubmitUnconfirmedError extends Error {
  readonly code = 'submit_unconfirmed';
  constructor(readonly agentId: string) {
    super('The agent did not confirm it received the message. It may still be in its input box; check the agent before sending again.');
    this.name = 'SubmitUnconfirmedError';
  }
}

/** Whether `err` is an unconfirmed terminal submission. */
export function isSubmitUnconfirmedError(err: unknown): err is SubmitUnconfirmedError {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'submit_unconfirmed';
}

/** Commands and shell escapes may open a picker or send no prompt report, so they are never confirmed. */
export function withoutSubmitConfirmation<T extends { confirmSubmit?: unknown }>(timing: T, text: string): T {
  if (!timing.confirmSubmit || !/^\s*[/!]/.test(text)) return timing;
  const { confirmSubmit: _skipped, ...rest } = timing;
  return rest as T;
}
