import { describe, expect, it } from 'vitest';
import { peerLeadState, type DispatcherLeadState } from './dispatcher-lead';

const emptyPeer: DispatcherLeadState = {
  available: false,
  canChoose: false,
  role: 'peer',
  lead: null,
  choices: [],
  confirmedBy: [],
  waitingOn: [],
  clearedFor: null,
  changedByName: null,
  changedAt: null,
  following: false,
  tookBack: false,
  leadLastSeen: null,
  outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
  localNews: { count: 0, needsUser: false },
};

describe('peerLeadState', () => {
  it('preserves the complete legacy reply and omits optional notices and news', () => {
    expect(peerLeadState()).toStrictEqual(emptyPeer);
  });

  it('isolates mutable state across readers and subsequent requests', () => {
    const first = peerLeadState();
    const second = peerLeadState();
    expect(first).not.toBe(second);
    expect(first.confirmedBy).not.toBe(first.waitingOn);

    first.choices.push({ machine: 'a', name: 'Laptop', self: true, online: true, dispatcherOn: true });
    first.confirmedBy.push('b');
    first.waitingOn.push('c');
    first.outbox.waiting++;
    first.localNews.needsUser = true;

    expect(second).toStrictEqual(emptyPeer);
    expect(peerLeadState()).toStrictEqual(emptyPeer);
  });
});
