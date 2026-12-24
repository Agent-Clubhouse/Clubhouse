import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const terminal = vi.hoisted(() => ({ write: vi.fn(), getBuffer: vi.fn(() => 'unchanged'), isStopping: vi.fn(() => false) }));
vi.mock('../pty-manager', () => terminal);
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const queue = vi.hoisted(() => ({
  listPendingForAgent: vi.fn((): unknown[] => []),
  listPending: vi.fn((): unknown[] => []),
  onChange: vi.fn((_listener: () => void) => () => {}),
}));
vi.mock('../annex-permission-queue', () => queue);

import { terminalPromptState } from '../terminal-prompt-state';
import { injectPtyText, writeLineThenEnter } from './pty-input';
import { SubmitUnconfirmedError } from './submit-unconfirmed';
import { AgentWaitingError, onWaitOver, TypedNotSubmittedError } from './terminal-input-guard';

const timing = { initialDelayMs: 10, retryDelayMs: 10, finalCheckDelayMs: 10, chunkSize: 4, chunkDelayMs: 1 };
const writes = () => terminal.write.mock.calls.map((call) => call[1]);
/** Shows the CLI's prompt once `count` writes were made. */
const promptAfter = (count: number) => terminal.write.mockImplementation(() => {
  if (terminal.write.mock.calls.length === count) terminalPromptState.hookTimedOut('a');
});
async function outcome(sending: Promise<void>): Promise<unknown> {
  const settled = sending.then(() => 'sent', (error: unknown) => error);
  await vi.runAllTimersAsync();
  return settled;
}
const senders = [
  ['one line', () => injectPtyText('a', 'hello', timing)],
  ['several lines', () => injectPtyText('a', 'one\ntwo', timing)],
  ['a file notice', () => writeLineThenEnter('a', 'File delivered', 10)],
] as const;

beforeEach(() => { vi.useFakeTimers(); terminal.write.mockReset(); queue.listPendingForAgent.mockReturnValue([]); terminalPromptState.clear('a'); });
afterEach(() => { terminalPromptState.clear('a'); vi.useRealTimers(); });

describe('text Clubhouse types while the CLI shows its own prompt', () => {
  it.each(senders)('refuses %s before the first key, and sends it once the prompt is over', async (_name, send) => {
    terminalPromptState.hookTimedOut('a');
    expect(await outcome(send())).toBeInstanceOf(AgentWaitingError);
    expect(writes()).toEqual([]);
    terminalPromptState.clear('a');
    expect(await outcome(send())).toBe('sent');
    expect(writes()).toContain('\r');
  });

  it.each(senders)('refuses %s while a permission request is open', async (_name, send) => {
    queue.listPendingForAgent.mockReturnValue([{}]);
    expect(await outcome(send())).toBeInstanceOf(AgentWaitingError);
    expect(writes()).toEqual([]);
  });

  it.each(senders)('presses no Enter when the prompt appears after %s was typed, and says it was not submitted', async (_name, send) => {
    promptAfter(1);
    const error = await outcome(send());
    expect(error).toBeInstanceOf(TypedNotSubmittedError);
    expect(error).toMatchObject({ code: 'submit_unconfirmed', message: expect.stringContaining('was not submitted') });
    expect(writes()).not.toContain('\r');
  });

  it('presses no second Enter into a prompt, and does not claim the first one failed', async () => {
    // Start marker, two chunks, end marker, Enter.
    promptAfter(5);
    const error = await outcome(injectPtyText('a', 'one\ntwo', timing));
    expect(error).toBeInstanceOf(SubmitUnconfirmedError);
    expect(error).not.toBeInstanceOf(TypedNotSubmittedError);
    expect(writes().filter((text) => text === '\r')).toHaveLength(1);
  });

  it('sends a message that reads like a prompt, however the CLI echoes it', async () => {
    const message = 'Please allow this PR to land. Do you want to proceed?';
    const box = '─'.repeat(40);
    terminal.write.mockImplementation(() => {
      terminalPromptState.observe('a', 'claude-code', `⏺ Ready.\n${box}\n❯ ${message}\n${box}\n  ? for shortcuts`);
    });
    for (let i = 0; i < 2; i += 1) {
      terminal.write.mockClear();
      expect(await outcome(injectPtyText('a', message, timing))).toBe('sent');
      expect(writes()).toContain('\r');
    }
  });

  it('leaves other agents alone', async () => {
    terminalPromptState.hookTimedOut('b');
    try { expect(await outcome(injectPtyText('a', 'hello', timing))).toBe('sent'); }
    finally { terminalPromptState.clear('b'); }
  });
});

describe('when a terminal agent no longer waits', () => {
  /** The open requests change to these, as [agent, chat request]. */
  function open(...requests: Array<[string, string?]>) {
    const list = requests.map(([agentId, chatRequestId]) => ({ agentId, chatRequestId }));
    queue.listPending.mockReturnValue(list);
    queue.listPendingForAgent.mockImplementation(((id: string) => list.filter((r) => r.agentId === id)) as () => unknown[]);
    queue.onChange.mock.calls.at(-1)?.[0]();
  }
  afterEach(() => { queue.listPending.mockReturnValue([]); queue.listPendingForAgent.mockReturnValue([]); });

  it('tells once its last open request is settled, but not for a chat or while its prompt shows', async () => {
    const over: string[] = [];
    const off = onWaitOver((id) => over.push(id));
    open(['a'], ['a'], ['c', 'chat-1']);
    open(['a']);
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual([]);
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(['a']);

    // Nobody answered: the CLI's own prompt takes over in the same step.
    open(['a']);
    open();
    terminalPromptState.hookTimedOut('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(['a']);
    terminalPromptState.clear('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(['a', 'a']);
    off();
  });

  it('does not tell while a request is still open when the prompt on the screen is over', async () => {
    const over: string[] = [];
    const off = onWaitOver((id) => over.push(id));
    open(['a']);
    terminalPromptState.hookTimedOut('a');
    terminalPromptState.clear('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual([]);
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(['a']);
    off();
  });
});
