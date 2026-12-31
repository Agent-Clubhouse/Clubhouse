import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, MessageReceipt } from '../../../shared/chat';
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
import { MessageReceipts, QUEUED_START_WAIT_MS } from './chat-message-receipts';

const session = {} as ChatDriverSession, other = {} as ChatDriverSession;
const follow = () => vi.fn<(receipt: MessageReceipt) => void>();

describe('MessageReceipts', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('confirms only the input its own session acknowledged, once', () => {
    const receipts = new MessageReceipts(), a = follow(), b = follow();
    receipts.sending(session, 'a', [a, undefined]);
    receipts.sending(session, 'b', [b]);
    receipts.acknowledged(other, 'a');
    expect(a).not.toHaveBeenCalled();
    receipts.acknowledged(session, 'a');
    receipts.acknowledged(session, 'a');
    receipts.sessionGone(session);
    expect(a).toHaveBeenCalledExactlyOnceWith('confirmed');
    expect(b).toHaveBeenCalledExactlyOnceWith('unconfirmed');
  });

  it('doubts the input that started a turn once that turn ends, and still takes a late acknowledgement', () => {
    const receipts = new MessageReceipts(), a = follow();
    receipts.sending(session, 'a', [a]);
    receipts.startsTurn('a');
    // The end of the turn before it says nothing about it.
    receipts.turnEnded(session);
    expect(a).not.toHaveBeenCalled();
    receipts.turnStarted(session);
    receipts.turnEnded(other);
    expect(a).not.toHaveBeenCalled();
    receipts.turnEnded(session);
    receipts.turnEnded(session);
    receipts.acknowledged(session, 'a');
    expect(a.mock.calls).toEqual([['unconfirmed'], ['confirmed']]);
  });

  it('leaves input the provider may still have queued alone until no turn follows', () => {
    vi.useFakeTimers();
    const receipts = new MessageReceipts(), first = follow(), second = follow();
    receipts.turnStarted(session);
    receipts.sending(session, 'first', [first]);
    receipts.sending(session, 'second', [second]);
    for (const read of ['first', undefined]) {
      receipts.turnEnded(session);
      vi.advanceTimersByTime(QUEUED_START_WAIT_MS - 1);
      // The next turn starts just in time, for one of them.
      receipts.turnStarted(session);
      vi.advanceTimersByTime(QUEUED_START_WAIT_MS);
      if (read) receipts.acknowledged(session, read);
    }
    expect(first).toHaveBeenCalledExactlyOnceWith('confirmed');
    expect(second).not.toHaveBeenCalled();
    receipts.turnEnded(session);
    receipts.sessionGone(other);
    vi.advanceTimersByTime(QUEUED_START_WAIT_MS);
    expect(second).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forgets input that failed, hears nothing after the session, and is bounded', () => {
    const receipts = new MessageReceipts(), a = follow(), b = follow();
    receipts.sending(session, 'a', [a]);
    receipts.forget('a');
    receipts.acknowledged(session, 'a');
    expect(a).not.toHaveBeenCalled();
    receipts.sending(session, 'b', [b]);
    for (let i = 0; i < 256; i++) receipts.sending(session, `more-${i}`, [a]);
    receipts.acknowledged(session, 'b');
    expect(b).toHaveBeenCalledExactlyOnceWith('unconfirmed');
  });

  it('survives a sender that throws', () => {
    const receipts = new MessageReceipts();
    receipts.sending(session, 'a', [() => { throw new Error('sender'); }]);
    expect(() => receipts.acknowledged(session, 'a')).not.toThrow();
  });
});
