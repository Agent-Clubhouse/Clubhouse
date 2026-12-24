import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, ChatEventDraft } from '../../../shared/chat';

const ledger = vi.hoisted(() => ({ persist: vi.fn() }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./delivery-unknown-ledger', () => ({ persistDeliveryUnknown: ledger.persist }));
vi.mock('../dispatcher-federation-context', () => ({ markFederationInputOwnershipUnknown: vi.fn() }));

import { newSessionRecord, type QueuedMessage, type ReceiptStart, type SessionRecord } from './chat-session-record';
import { UncertainDispatches } from './chat-uncertain-dispatches';

const message = (messageId: string, extra: Partial<QueuedMessage> = {}): QueuedMessage => ({ messageId, source: 'user', queuedAt: 900, parts: [], preamble: [], ...extra });

function setUp(sendWithReceipt = true) {
  const session = (sendWithReceipt ? { sendWithReceipt: vi.fn() } : {}) as unknown as ChatDriverSession;
  const run = { session: session as ChatDriverSession | undefined, turnId: undefined as string | undefined, log: [] as string[], ownershipLost: 0, resumed: 0 };
  const records = new Map<ChatDriverSession, SessionRecord>();
  const recordOf = (s: ChatDriverSession) => {
    if (!records.has(s)) records.set(s, newSessionRecord());
    return records.get(s)!;
  };
  const uncertain = new UncertainDispatches({
    agentId: 'agent-1',
    now: () => 1000,
    session: () => run.session,
    sessionId: () => 'chat-1',
    turnId: () => run.turnId,
    turnContext: () => ({}),
    recordOf,
    receiptlessOwnershipLost: () => { run.ownershipLost++; },
    emit: async (draft) => { run.log.push(draft.type === 'notice' ? draft.data.code! : draft.type); },
    emitQueueTransition: async (transition) => { run.log.push(`${transition!.status}${'durable' in transition! ? ' unsaved' : ''}`); },
    resumeSubmissionQueue: () => { run.resumed++; },
  });
  const turn = (type: 'turn_started' | 'turn_ended', turnId: string, nativeTurnId?: string, trigger = 'prompt') => {
    run.turnId = turnId;
    uncertain.noteTurn(session, { type, turnId, data: type === 'turn_started' ? { trigger, nativeTurnId } : { stopReason: 'end_turn' } } as unknown as ChatEventDraft);
  };
  return { uncertain, run, session, record: recordOf(session), turn };
}

beforeEach(() => { ledger.persist.mockReset().mockImplementation(async (input: { messageIds: string[] }) => ({ durable: true, messageIds: input.messageIds })); });

describe('UncertainDispatches', () => {
  it('settles an item once, waits for whoever sent it, and only then warns', async () => {
    const { uncertain, run, session, record } = setUp();
    record.generation = 3;
    let saved!: () => void;
    const onSettled = vi.fn(() => new Promise<void>((resolve) => { saved = resolve; }));
    const item = message('m1', { attemptId: 'try-1', actionQueue: { onSettled } as unknown as QueuedMessage['actionQueue'] });

    uncertain.mark(item, session, 'send_failed');
    uncertain.mark(item, session, 'session_close');
    const settled = uncertain.settled();
    await Promise.resolve();

    expect(uncertain.has(item)).toBe(true);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith('uncertain', { attemptId: 'try-1', runtimeGeneration: 3 });
    expect(run.log).toEqual([]);

    saved();
    await settled;
    expect(run.log).toEqual(['delivery_unknown unsaved', 'delivery_unknown', 'queued_delivery_unknown']);
    expect(ledger.persist).toHaveBeenCalledExactlyOnceWith({ agentId: 'agent-1', sessionId: 'chat-1', messageIds: ['m1'], attemptId: 'try-1' });
  });

  it('still warns when neither the sender nor the ledger could save it, and never calls it saved', async () => {
    const { uncertain, run, session } = setUp();
    ledger.persist.mockRejectedValue(new Error('disk full'));
    const item = message('m1', { actionQueue: { onSettled: async () => { throw new Error('disk full'); } } as unknown as QueuedMessage['actionQueue'] });

    uncertain.mark(item, session, 'session_close');
    await uncertain.settlementOf(item);

    expect(run.log).toEqual(['delivery_unknown unsaved', 'queued_delivery_unknown']);
  });

  it('fences ownership only for a driver that gives no receipts', async () => {
    const withReceipts = setUp();
    withReceipts.uncertain.mark(message('m1'), withReceipts.session, 'send_failed');
    const without = setUp(false);
    without.uncertain.mark(message('m1'), without.session, 'send_failed');
    await Promise.all([withReceipts.uncertain.settled(), without.uncertain.settled()]);
    expect([withReceipts.run.ownershipLost, without.run.ownershipLost]).toEqual([0, 1]);
  });

  describe('whether the session may still have the work', () => {
    const receipt = (id: string, extra: Partial<ReceiptStart> = {}): ReceiptStart => ({ turn: { id, completed: false }, forgotten: false, ...extra });

    it('waits for the turn the provider named, and for no other', async () => {
      const { uncertain, run, session, turn } = setUp();
      const item = message('m1');
      uncertain.mark(item, session, 'session_close');
      expect(uncertain.unresolved(session)).toBe(1);
      uncertain.lateOutcome(session, item, { ok: true, delivery: 'prompt' }, receipt('native-1'));

      turn('turn_started', 't0', 'native-0');
      turn('turn_ended', 't0');
      turn('turn_started', 't1', 'native-1', 'system');
      turn('turn_ended', 't1');
      expect(uncertain.unresolved(session)).toBe(1);

      turn('turn_started', 't2', 'native-1');
      turn('turn_ended', 'other');
      expect(uncertain.unresolved(session)).toBe(1);
      turn('turn_ended', 't2');
      expect(uncertain.unresolved(session)).toBe(0);
      await uncertain.settled();
      // A late outcome says nothing more to anyone.
      expect(run.log).toEqual(['delivery_unknown unsaved', 'delivery_unknown', 'queued_delivery_unknown']);
    });

    it.each([
      ['a failure', { ok: false as const, error: new Error('late') }, undefined],
      ['no receipt', { ok: true as const, delivery: 'prompt' as const }, undefined],
      ['a start that may have been forgotten', { ok: true as const, delivery: 'prompt' as const }, receipt('n', { forgotten: true })],
      ['a turn the provider started itself', { ok: true as const, delivery: 'prompt' as const }, receipt('n', { start: { nativeId: 'n', turnId: 't', system: true, ended: true } })],
    ])('stops waiting, but sends nothing on, after %s', async (_name, outcome, named) => {
      const { uncertain, run, session, record } = setUp();
      const item = message('m1');
      uncertain.mark(item, session, 'send_failed');
      uncertain.lateOutcome(session, item, outcome, named);
      expect(record.uncertain.get(item)?.state).toBe('unresolvable');
      expect([uncertain.unresolved(session), run.resumed]).toEqual([0, 0]);
      await uncertain.settled();
    });

    it('goes on with the queue once a named turn is known to have ended, on a session that still reads events', async () => {
      const done = receipt('n', { start: { nativeId: 'n', turnId: 't', system: false, ended: true } });
      const live = setUp(), unread = setUp(), replaced = setUp();
      unread.record.unobserved = true;
      for (const { uncertain, session, run } of [live, unread, replaced]) {
        const item = message('m1');
        uncertain.mark(item, session, 'send_failed');
        if (run === replaced.run) run.session = undefined;
        uncertain.lateOutcome(session, item, { ok: true, delivery: 'prompt' }, done);
        await uncertain.settled();
      }
      expect([live.run.resumed, unread.run.resumed, replaced.run.resumed]).toEqual([1, 0, 0]);
    });
  });
});
