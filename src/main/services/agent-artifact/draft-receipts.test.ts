import { describe, expect, it, vi } from 'vitest';
import type { ArtifactDraftOutcome } from './comment-drafts';
import { DraftReceipts } from './draft-receipts';

const to = (agentId: string, status: 'delivered' | 'unconfirmed' | 'unavailable' = 'delivered') => ({ agentId, name: agentId, status });
function follow(confirmed: string[] = []) {
  const settle = vi.fn<(outcome: ArtifactDraftOutcome, confirmed: readonly string[], missed?: readonly string[]) => boolean>(() => true);
  return { settle, receipts: new DraftReceipts(confirmed, settle), undo: vi.fn() };
}

describe('DraftReceipts', () => {
  it('is refused before anything went out, and in doubt once delivery started without a result', () => {
    const { settle, receipts, undo } = follow();
    receipts.finish();
    expect(settle).toHaveBeenLastCalledWith('refused', []);
    receipts.sending(undo);
    receipts.finish();
    expect(settle).toHaveBeenLastCalledWith('uncertain', []);
  });

  it('waits for every recipient and names who confirmed', () => {
    const { settle, receipts, undo } = follow(['earlier']);
    receipts.sending(undo);
    receipts.report('a', 'confirmed');
    expect(receipts.delivered([to('a'), to('b')])).toEqual([to('a'), { ...to('b', 'unconfirmed'), reason: 'awaiting_receipt' }]);
    expect(settle).not.toHaveBeenCalled();
    receipts.finish();
    expect(settle).toHaveBeenLastCalledWith('awaiting', ['earlier', 'a'], []);
    receipts.report('b', 'unconfirmed');
    expect(settle).toHaveBeenLastCalledWith('uncertain', ['earlier', 'a'], []);
    receipts.report('b', 'confirmed');
    expect(settle).toHaveBeenLastCalledWith('sent', ['earlier', 'a', 'b']);
    // Nothing later unsays a confirmation.
    receipts.report('b', 'not_sent');
    expect(settle).toHaveBeenLastCalledWith('sent', ['earlier', 'a', 'b']);
    expect(undo).not.toHaveBeenCalled();
  });

  it('names who certainly got nothing while another is awaited or in doubt', () => {
    const { settle, receipts, undo } = follow();
    receipts.sending(undo); receipts.delivered([to('a'), to('b'), to('c', 'unavailable')]); receipts.finish();
    expect(settle).toHaveBeenLastCalledWith('awaiting', [], ['c']);
    receipts.report('b', 'not_sent');
    expect(settle).toHaveBeenLastCalledWith('awaiting', [], ['b', 'c']);
    receipts.report('a', 'unconfirmed');
    expect(settle).toHaveBeenLastCalledWith('uncertain', [], ['b', 'c']);
    receipts.report('a', 'confirmed');
    expect(settle).toHaveBeenLastCalledWith('refused', ['a']);
    expect(undo).not.toHaveBeenCalled();
  });

  it('takes the comment back only when nobody can have it', () => {
    const none = follow(), some = follow();
    for (const { receipts, undo } of [none, some]) { receipts.sending(undo); receipts.delivered([to('a'), to('b')]); receipts.finish(); }
    some.receipts.report('a', 'confirmed');
    some.receipts.report('b', 'not_sent');
    expect(some.settle).toHaveBeenLastCalledWith('refused', ['a']);
    expect(some.undo).not.toHaveBeenCalled();
    none.receipts.report('a', 'not_sent');
    expect(none.undo).not.toHaveBeenCalled();
    none.receipts.report('b', 'not_sent');
    expect(none.settle).toHaveBeenLastCalledWith('refused', []);
    expect(none.undo).toHaveBeenCalledOnce();
  });

  it('leaves the comment when the draft no longer belongs to the send', () => {
    const { settle, receipts, undo } = follow();
    receipts.sending(undo); receipts.delivered([to('a')]); receipts.finish();
    settle.mockReturnValue(false);
    receipts.report('a', 'not_sent');
    expect(settle).toHaveBeenLastCalledWith('refused', []);
    expect(undo).not.toHaveBeenCalled();
  });
});
