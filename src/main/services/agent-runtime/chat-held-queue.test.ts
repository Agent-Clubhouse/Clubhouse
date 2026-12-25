import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEventDraft, RuntimeSendOptions } from '../../../shared/chat';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { appLog } from '../log-service';
import { onLocalQueueTransition } from '../message-queue-events';
import { HeldQueue } from './chat-held-queue';
import type { QueuedMessage } from './chat-session-record';

const MINUTE = 60_000;

function setUp() {
  const run = { ended: false, frozen: false, turnStartedAt: null as number | null, events: [] as ChatEventDraft[], voice: [] as string[], promptReturned: 0 };
  const queue = new HeldQueue({
    agentId: 'agent-1',
    now: Date.now,
    ended: () => run.ended,
    isFrozen: () => run.frozen,
    turnRunning: () => run.turnStartedAt !== null,
    turnStartedAt: () => run.turnStartedAt,
    turnContext: () => ({}),
    inFlightTools: () => new Map([['call-1', 'Bash']]),
    emit: async (draft) => { run.events.push(draft); },
    returnVoiceContext: (context) => { run.voice.push(...context as unknown as string[]); },
    systemPromptReturned: () => { run.promptReturned++; },
  });
  const settled: string[] = [];
  /** Hold a message whose sender hears what became of it. */
  const hold = (messageId: string, opts: Partial<RuntimeSendOptions> & { maxWaitMs?: number } = {}, extra: Partial<QueuedMessage> = {}) => {
    const { maxWaitMs, ...rest } = opts;
    const actionQueue = { actionId: messageId, maxWaitMs, onSettled: (as: string) => { settled.push(`${messageId} ${as}`); } };
    const item = { ...queue.message(messageId, [{ type: 'text', text: messageId }], { source: 'user', actionQueue, ...rest }, []), ...extra };
    queue.items.push(item);
    return item;
  };
  return { queue, run, settled, hold, ids: () => queue.held().map((item) => item.messageId) };
}

const warnings = () => vi.mocked(appLog).mock.calls.filter(([, , text]) => text === 'Chat messages still held').length;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.mocked(appLog).mockClear();
});
afterEach(() => vi.useRealTimers());

describe('HeldQueue', () => {
  it('counts the message being prepared as held, ahead of the rest', () => {
    const { queue, hold, ids } = setUp();
    hold('b');
    queue.pendingDispatch = queue.message('a', [], { source: 'user' }, []);
    expect(ids()).toEqual(['a', 'b']);
    queue.empty();
    expect(ids()).toEqual([]);
  });

  it('takes out what is wanted, tells each sender, and names them oldest first', async () => {
    const { queue, run, settled, hold, ids } = setUp();
    for (const id of ['a', 'b', 'c']) hold(id);

    await expect(queue.drop((item) => item.messageId !== 'b', 'latest_only')).resolves.toEqual(['a', 'c']);

    expect(ids()).toEqual(['b']);
    expect(settled.sort()).toEqual(['a replaced', 'c replaced']);
    expect(run.events).toEqual([
      { type: 'queue_removed', data: { messageIds: ['a', 'c'] } },
      { type: 'queue_state', data: { queuedMessageIds: ['b'], transition: { messageIds: ['a', 'c'], status: 'removed' } } },
    ]);
  });

  it('leaves the message being prepared alone unless asked for it', async () => {
    const { queue } = setUp();
    queue.pendingDispatch = queue.message('a', [], { source: 'user' }, []);
    await expect(queue.drop(() => true, 'removed')).resolves.toEqual([]);
    await expect(queue.drop(() => true, 'expired', true)).resolves.toEqual(['a']);
    expect(queue.pendingDispatch).toBeUndefined();
  });

  it('drops nothing while the runtime keeps its messages for a stop', async () => {
    const { queue, run, settled, hold, ids } = setUp();
    hold('a', { maxWaitMs: 10 });
    run.frozen = true;
    queue.armExpiry();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(queue.drop(() => true, 'removed')).resolves.toEqual([]);
    expect([ids(), settled, run.events]).toEqual([['a'], [], []]);
  });

  it('gives what a dropped message carried for the agent to the next one', async () => {
    const { queue, run, hold } = setUp();
    const prompt = { type: 'text' as const, text: 'You are a tester.' };
    hold('a', {}, { preamble: [prompt], voiceContext: ['talk'] as unknown as QueuedMessage['voiceContext'] });
    const next = hold('b');

    await queue.drop((item) => item.messageId === 'a', 'removed');
    expect([next.preamble, run.voice, run.promptReturned]).toEqual([[prompt], ['talk'], 0]);

    await queue.drop(() => true, 'removed');
    expect(run.promptReturned).toBe(1);
  });

  it('lets a message go once it has waited as long as it may, and no other', async () => {
    const { queue, settled, hold, ids } = setUp();
    hold('patient');
    hold('later', { maxWaitMs: 2 * MINUTE });
    hold('soon', { maxWaitMs: MINUTE });
    queue.armExpiry();

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([ids(), settled]).toEqual([['patient', 'later'], ['soon expired']]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([ids(), settled]).toEqual([['patient'], ['soon expired', 'later expired']]);
  });

  it('tells a group project its notice expired rather than was dropped, once, whatever a sender throws', () => {
    const { queue, settled, hold } = setUp();
    const notice = hold('notice', { source: 'group_project' });
    const own = hold('own');
    const broken = queue.message('broken', [], { source: 'user', actionQueue: { actionId: 'x', onSettled: () => { throw new Error('gone'); } } }, []);
    queue.settleUnsent([...broken.parts, ...notice.parts, ...own.parts]);
    queue.settleUnsent(notice.parts);
    expect(settled).toEqual(['notice expired', 'own dropped']);
  });

  it('empties at the end of a session and tells listeners why', () => {
    const { queue, settled, hold, ids } = setUp();
    const heard: string[] = [];
    const stop = onLocalQueueTransition((transition) => { heard.push(`${transition.messageId} ${transition.status} ${'reason' in transition ? transition.reason : ''}`); });
    hold('a', { maxWaitMs: MINUTE });
    hold('b');
    queue.armExpiry();
    queue.armWarning();
    expect(vi.getTimerCount()).toBe(2);
    queue.discard('session_close', 'stopped');
    stop();
    expect(ids()).toEqual([]);
    expect(settled).toEqual(['a dropped', 'b dropped']);
    expect(heard).toEqual(['a dropped session_close', 'b dropped session_close']);
    // No timer is left behind for what is gone.
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('warning about messages that wait long', () => {
    it('warns after 10 minutes and then every 10, until nothing waits', async () => {
      const { queue, hold } = setUp();
      hold('a');
      queue.armWarning();
      await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
      expect(warnings()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(warnings()).toBe(1);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(warnings()).toBe(2);
      queue.empty();
      queue.armWarning();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(warnings()).toBe(2);
    });

    it('warns sooner behind a turn that has run for half an hour, and never after the end', async () => {
      const { queue, run, hold } = setUp();
      run.turnStartedAt = Date.now() - 29 * MINUTE;
      hold('a');
      queue.armWarning();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(warnings()).toBe(1);
      run.ended = true;
      queue.armWarning();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(warnings()).toBe(1);
    });
  });
});
