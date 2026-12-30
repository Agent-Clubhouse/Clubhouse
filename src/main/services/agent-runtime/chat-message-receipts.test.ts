import { describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, MessageReceipt } from '../../../shared/chat';
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
import { MessageReceipts } from './chat-message-receipts';

const session = {} as ChatDriverSession, other = {} as ChatDriverSession;
const follow = () => vi.fn<(receipt: MessageReceipt) => void>();

describe('MessageReceipts', () => {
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

  it('doubts input no turn acknowledged, and still takes a late acknowledgement', () => {
    const receipts = new MessageReceipts(), a = follow();
    receipts.sending(session, 'a', [a]);
    receipts.turnEnded(other);
    receipts.turnEnded(session);
    receipts.turnEnded(session);
    receipts.acknowledged(session, 'a');
    expect(a.mock.calls).toEqual([['unconfirmed'], ['confirmed']]);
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
