/** Replay raw Playwright startup histories only when their completeness is known. */
export function replayCompleteStartupHistory<Message, PageError>(
  messages: readonly Message[],
  errors: readonly PageError[],
  onMessage: (message: Message) => void,
  onError: (error: PageError) => void,
): void {
  // Locked Playwright 1.65.1 trims 20 entries when length reaches 201, leaving
  // 181. Every retained length from 181 through 200 is therefore ambiguous.
  // Check BOTH raw histories before callbacks can filter or deduplicate them.
  if (messages.length >= 181) throw new Error('Startup console history may be truncated (181 or more retained entries)');
  if (errors.length >= 181) throw new Error('Startup page-error history may be truncated (181 or more retained entries)');
  for (const message of messages) onMessage(message);
  for (const error of errors) onError(error);
}
