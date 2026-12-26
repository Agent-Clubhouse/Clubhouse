import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  injectPtyText, submitAfterPaste, waitForBufferQuiescence, writeChunkedBracketedPaste, writeLineThenEnter,
} from './pty-input';
import type { AppEvent } from '../app-event-bus';
import { TypedNotSubmittedError } from './terminal-input-guard';

const pty = vi.hoisted(() => ({
  write: vi.fn<(id: string, text: string) => void>(), getBuffer: vi.fn(() => ''), isStopping: vi.fn(() => false),
}));
const waiting = vi.hoisted(() => vi.fn(() => false));
const hooks = vi.hoisted(() => ({
  reportsPromptHooks: vi.fn(() => true), hookTurnState: vi.fn(() => 'idle'),
  onAppEvent: vi.fn<(listener: (event: AppEvent) => void) => () => void>(),
}));
vi.mock('../pty-manager', () => pty);
vi.mock('../terminal-prompt-state', () => ({ terminalPromptState: { isWaiting: waiting } }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: () => [] }));
vi.mock('../app-event-bus', () => hooks);
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const timing = { initialDelayMs: 20, retryDelayMs: 40, finalCheckDelayMs: 10 };
const start = '\x1b[200~', end = '\x1b[201~';
let writes: Array<[number, string, string]>;
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  writes = [];
  pty.write.mockImplementation((id, text) => { writes.push([Date.now(), id, text]); });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function finish<T>(pending: Promise<T>) {
  const result = pending.catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  return result;
}

describe('terminal input', () => {
  it('paces paste markers, Unicode chunks and Enter separately and preserves CRLF', async () => {
    const check = vi.fn();
    const input = injectPtyText('a', 'αβ\r\n終', { ...timing, chunkSize: 2, chunkDelayMs: 5 }, check);
    expect(await finish(input.then(() => Date.now()))).toBe(240);
    expect(writes).toEqual([
      [0, 'a', start], [5, 'a', 'αβ'], [10, 'a', '\r\n'], [15, 'a', '終'], [20, 'a', end],
      [190, 'a', '\r'], [230, 'a', '\r'],
    ]);
    expect(check).toHaveBeenCalledTimes(writes.length);
  });

  it('closes an interrupted paste once without typing the rest or pressing Enter', async () => {
    waiting.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    const input = injectPtyText('a', 'ab\ncd', { ...timing, chunkSize: 2 });
    expect(await finish(input)).toBeInstanceOf(TypedNotSubmittedError);
    expect(pty.write.mock.calls).toEqual([['a', start], ['a', 'ab'], ['a', end]]);
  });

  it('keeps a short paste intact and waits through the configured post-marker delay', async () => {
    const check = vi.fn();
    const done = writeChunkedBracketedPaste('b', '📝', 2, 3, 17, check).then(() => Date.now());
    expect(await finish(done)).toBe(23);
    expect(check).toHaveBeenCalledTimes(3);
    expect(writes).toEqual([[0, 'b', start], [3, 'b', '📝'], [6, 'b', end]]);
  });

  it('refuses both delivery paths when stopping', async () => {
    pty.isStopping.mockReturnValue(true);
    for (const send of [() => injectPtyText('a', 'hello', timing), () => writeLineThenEnter('a', 'hello', 5)]) {
      expect(await finish(send())).toMatchObject({ agentId: 'a', code: 'agent_stopping' });
    }
    expect(writes).toEqual([]);
  });

  it('withholds delayed Enter if a question appears after typing', async () => {
    const delivery = writeLineThenEnter('a', 'file', 15);
    waiting.mockReturnValue(true);
    expect(await finish(delivery)).toBeInstanceOf(TypedNotSubmittedError);
    expect(writes).toEqual([[0, 'a', 'file']]);
  });
});

describe('terminal readiness', () => {
  it('resets the quiet interval even when a redraw shrinks the buffer', async () => {
    pty.getBuffer.mockReturnValueOnce('long').mockReturnValueOnce('long').mockReturnValue('x');
    const ready = waitForBufferQuiescence('a', { quiescenceMs: 20, maxWaitMs: 70, pollMs: 10 });
    expect(await finish(ready)).toEqual({ quiet: true, waitedMs: 40 });
  });

  it('proceeds at the polling limit when the screen never settles', async () => {
    pty.getBuffer.mockImplementation(() => 'x'.repeat(Date.now()));
    const ready = waitForBufferQuiescence('a', { quiescenceMs: 20, maxWaitMs: 60, pollMs: 10 });
    expect(await finish(ready)).toEqual({ quiet: false, waitedMs: 60 });
  });

  it('uses the quiet interval for both waits and skips retry after growth', async () => {
    pty.getBuffer.mockImplementation(() => writes.length ? 'changed' : '');
    const done = submitAfterPaste('a', { ...timing, quiescenceMs: 6, quiescencePollMs: 3 }).then(() => Date.now());
    expect(await finish(done)).toBe(12);
    expect(writes).toEqual([[6, 'a', '\r']]);
  });
});

describe('guarded input and confirmation', () => {
  const confirm = { ...timing, confirmSubmit: { firstWaitMs: 30, finalWaitMs: 80 } };
  const stop = vi.fn();
  beforeEach(() => {
    hooks.onAppEvent.mockReturnValue(stop);
  });

  it('checks before typing a line and again before sending a single carriage return', async () => {
    const check = vi.fn();
    await injectPtyText('a', 'héllo\t📝', timing, check);
    expect(check).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([[0, 'a', 'héllo\t📝'], [0, 'a', '\r']]);
  });

  it('checks for a waiting prompt before a delayed line can be typed', async () => {
    waiting.mockReturnValue(true);
    expect(await finish(writeLineThenEnter('a', 'blocked', 5))).toMatchObject({ code: 'agent_waiting_for_answer' });
    expect(writes).toEqual([]);
  });

  it('does not send an empty final chunk or wait for prompt hooks for a pasted command', async () => {
    const input = injectPtyText('a', '/x\ny', { ...confirm, chunkSize: 2 });
    expect(await finish(input)).toBeUndefined();
    expect(pty.write.mock.calls.map(([, text]) => text)).toEqual([start, '/x', '\ny', end, '\r', '\r']);
    expect(hooks.onAppEvent).not.toHaveBeenCalled();
  });

  it('uses buffer feedback during a working turn even with prompt hooks', async () => {
    hooks.hookTurnState.mockReturnValue('working');
    pty.getBuffer.mockReturnValueOnce('').mockReturnValue('queued');
    expect(await finish(submitAfterPaste('a', confirm))).toBeUndefined();
    expect(writes).toEqual([[20, 'a', '\r']]);
    expect(hooks.onAppEvent).not.toHaveBeenCalled();
  });

  it('catches a prompt reported synchronously during Enter without waiting out the timer', async () => {
    pty.write.mockImplementation(() => {
      const [event] = hooks.onAppEvent.mock.calls[0];
      event({ type: 'turn.started', via: 'hook', at: Date.now(), agentId: 'a', prompt: true });
    });
    const done = submitAfterPaste('a', confirm).then(() => Date.now());
    expect(await finish(done)).toBe(20);
    expect(pty.write).toHaveBeenCalledExactlyOnceWith('a', '\r');
    expect(stop).toHaveBeenCalledOnce();
  });

  it('ignores unrelated reports and waits the full second interval before declaring delivery unknown', async () => {
    const pending = submitAfterPaste('a', confirm).catch(error => ({ error, at: Date.now() }));
    const [event] = hooks.onAppEvent.mock.calls[0];
    await vi.advanceTimersByTimeAsync(25);
    event({ type: 'turn.started', via: 'hook', at: Date.now(), agentId: 'b', prompt: true });
    event({ type: 'turn.started', via: 'hook', at: Date.now(), agentId: 'a' });
    expect(await finish(pending)).toMatchObject({ error: { code: 'submit_unconfirmed', agentId: 'a' }, at: 130 });
    expect(writes).toEqual([[20, 'a', '\r'], [50, 'a', '\r']]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('cancels the running deadline and unsubscribes immediately on confirmation', async () => {
    const pending = submitAfterPaste('a', confirm);
    const [event] = hooks.onAppEvent.mock.calls[0];
    await vi.advanceTimersByTimeAsync(35);
    event({ type: 'turn.started', via: 'hook', at: Date.now(), agentId: 'a', prompt: true });
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(stop).toHaveBeenCalledOnce();
    expect(writes).toEqual([[20, 'a', '\r']]);
  });

  it.each([new TypedNotSubmittedError('a'), new Error('authority ended')])(
    'distinguishes an intervening prompt from other retry failures (%s)', async failure => {
      const guard = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw failure; });
      const error = await finish(submitAfterPaste('a', confirm, guard));
      if (failure instanceof TypedNotSubmittedError) {
        expect(error).toMatchObject({ name: 'SubmitUnconfirmedError', code: 'submit_unconfirmed', agentId: 'a' });
      } else {
        expect(error).toBe(failure);
      }
      expect(writes).toEqual([[20, 'a', '\r']]);
      expect(stop).toHaveBeenCalledOnce();
    },
  );
});
