import { describe, expect, it } from 'vitest';
import { GROUP_FLOOR_EXCHANGE_MS, GROUP_FLOOR_HANDOFF_GRACE_MS, GroupFloor } from './group-floor';

function floor(now: () => number = () => 0) {
  const f = new GroupFloor(now);
  f.join('a');
  f.join('b');
  return f;
}

describe('GroupFloor', () => {
  it('addresses the first participant and lets one speak at a time, first come first served', () => {
    const f = floor();
    expect(f.addressed).toBe('a');
    expect(f.request('b')).toBe('go');
    expect(f.request('a')).toBe('hold');
    expect(f.audible).toBe('b');
    expect(f.drained('b')).toEqual({ grant: 'a' });
    expect(f.audible).toBe('a');
    expect(f.drained('a')).toEqual({});
    expect(f.audible).toBeNull();
  });

  it('does not put a leg in line when it asks not to wait', () => {
    const f = floor();
    f.request('a');
    expect(f.request('b', false)).toBe('drop');
    expect(f.isWaiting('b')).toBe(false);
    expect(f.drained('a')).toEqual({});
  });

  it('a drain from someone without the floor changes nothing', () => {
    const f = floor();
    f.request('a');
    expect(f.drained('b')).toEqual({});
    expect(f.audible).toBe('a');
  });

  it('the person speaking takes the floor: whoever is heard stops, the next one included', () => {
    const f = floor();
    f.request('a');
    expect(f.personSpoke()).toEqual({ cancel: 'a' });
    expect(f.audible).toBeNull();
    f.address('b');
    expect(f.request('b')).toBe('go');
    expect(f.personSpoke()).toEqual({ cancel: 'b' });
    expect(f.personSpoke()).toEqual({});
  });

  it('interrupt keeps the line; pick addresses and grants a waiting leg', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.interrupt()).toEqual({ cancel: 'a' });
    expect(f.isWaiting('b')).toBe(true);
    expect(f.pick('b')).toEqual({ grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.audible).toBe('b');
  });

  it('#5647: a pick while another speaks lets that turn finish, then the floor is free for the picked leg', () => {
    const f = floor();
    f.request('a');
    expect(f.pick('b')).toEqual({});
    expect(f.audible).toBe('a');
    expect(f.addressed).toBe('b');
    expect(f.heard('a')).toBe(true);
    expect(f.heard('b')).toBe(false);
    expect(f.drained('a')).toEqual({});
    expect(f.audible).toBeNull();
    expect(f.heard('b')).toBe(true);
    expect(f.heard('a')).toBe(false);
  });

  it('#5647: the picked leg\'s waiting reply goes when the current turn ends, ahead of the speaker\'s next reply', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.pick('b')).toEqual({});
    expect(f.audible).toBe('a');
    // The speaker finishing its turn starts no new reply meanwhile.
    expect(f.request('a')).toBe('hold');
    expect(f.drained('a')).toEqual({ grant: 'b' });
    expect(f.audible).toBe('b');
  });

  it('#5647: a turn still going GROUP_FLOOR_HANDOFF_GRACE_MS after the pick is cut, and the picked leg goes', () => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.request('b');
    f.pick('b');
    now = GROUP_FLOOR_HANDOFF_GRACE_MS - 1;
    expect(f.heard('a')).toBe(true);
    now = GROUP_FLOOR_HANDOFF_GRACE_MS;
    expect(f.heard('a')).toBe(false);
    expect(f.audible).toBeNull();
    expect(f.passOn()).toEqual({ grant: 'b' });
  });

  it('#5647: the grace runs out with no voice heard: handOffExpired cuts the speaker, and the picked leg goes', () => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.request('b');
    f.pick('b');
    expect(f.handOffDeadline).toBe(GROUP_FLOOR_HANDOFF_GRACE_MS);
    now = GROUP_FLOOR_HANDOFF_GRACE_MS - 1;
    expect(f.handOffExpired()).toBeNull();
    expect(f.audible).toBe('a');
    now = GROUP_FLOOR_HANDOFF_GRACE_MS;
    expect(f.handOffExpired()).toBe('a');
    expect(f.audible).toBeNull();
    expect(f.handOffPending).toBe(false);
    expect(f.passOn()).toEqual({ grant: 'b' });
  });

  it('#5647: picking the speaker back takes the hand-off back; its turn goes on past the grace', () => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.pick('b');
    expect(f.handOffPending).toBe(true);
    f.pick('a');
    expect(f.handOffPending).toBe(false);
    now = GROUP_FLOOR_HANDOFF_GRACE_MS * 2;
    expect(f.handOffExpired()).toBeNull();
    expect(f.heard('a')).toBe(true);
  });

  it.each([
    ['muted', (f: GroupFloor) => f.setMuted('b', true)],
    ['gone', (f: GroupFloor) => f.leave('b')],
  ] as const)('#5647: the picked leg %s during the grace ends the hand-off; the speaker is not cut', (_name, drop) => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.pick('b');
    drop(f);
    expect(f.addressed).toBe('a');
    expect(f.handOffPending).toBe(false);
    now = GROUP_FLOOR_HANDOFF_GRACE_MS;
    expect(f.handOffExpired()).toBeNull();
    expect(f.heard('a')).toBe(true);
  });

  it('#5647: picking again during the grace never extends it', () => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.pick('b');
    now = 5_000;
    f.pick('b');
    expect(f.handOffDeadline).toBe(GROUP_FLOOR_HANDOFF_GRACE_MS);
    now = GROUP_FLOOR_HANDOFF_GRACE_MS;
    expect(f.handOffExpired()).toBe('a');
  });

  it('#5647: after a pick, the person speaking or Interrupt still cuts the speaker at once', () => {
    const f = floor();
    f.request('a');
    f.pick('b');
    expect(f.personSpoke()).toEqual({ cancel: 'a' });
    expect(f.handOffPending).toBe(false);
    let now = 0;
    const g = floor(() => now);
    g.request('a');
    g.pick('b');
    expect(g.interrupt()).toEqual({ cancel: 'a' });
    // Once over, no hand-off is pending, so no later turn is cut by its ceiling.
    expect(g.handOffPending).toBe(false);
    expect(g.handOffDeadline).toBeNull();
    // The pick still stands: a's new reply waits for b, who goes and keeps the floor past the old grace.
    expect(g.request('a')).toBe('hold');
    expect(g.request('b')).toBe('go');
    now = GROUP_FLOOR_HANDOFF_GRACE_MS * 2;
    expect(g.handOffExpired()).toBeNull();
    expect(g.heard('b')).toBe(true);
  });

  it('muting takes the floor and the mic away and skips the muted leg in line', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.setMuted('a', true)).toEqual({ cancel: 'a', grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.request('a')).toBe('hold');
    expect(f.isWaiting('a')).toBe(false);
  });

  it('leaving passes the floor and the mic on', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.leave('a')).toEqual({ grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.request('a')).toBe('hold');
  });

  it('a free floor goes first to who is next; the other is not heard until that turn', () => {
    const f = floor();
    f.personSpoke();
    f.address('b');
    expect(f.heard('a')).toBe(false);
    expect(f.heard('b')).toBe(true);
    expect(f.audible).toBe('b');
  });

  it('within one exchange the floor passes at most twice; the person speaking opens a new one', () => {
    const f = floor();
    f.personSpoke();
    f.address('a');
    expect(f.heard('a')).toBe(true);
    // The same participant going on is not a new turn.
    expect(f.heard('a')).toBe(true);
    f.drained('a');
    // The other is never heard on its own; its result (a bridge reply) may follow the answer.
    expect(f.heard('b')).toBe(false);
    expect(f.request('b')).toBe('go');
    f.drained('b');
    // A third turn (back to a) waits for the person.
    expect(f.heard('a')).toBe(false);
    expect(f.request('a')).toBe('hold');
    expect(f.audible).toBeNull();
    f.personSpoke();
    f.address('a');
    // A new exchange: the reply in line, from who is next, goes.
    expect(f.request('a')).toBe('go');
  });

  it('no new participant takes the floor once the exchange is past its time', () => {
    let clock = 0;
    const f = floor(() => clock);
    f.personSpoke();
    f.address('a');
    expect(f.heard('a')).toBe(true);
    clock += GROUP_FLOOR_EXCHANGE_MS;
    expect(f.heard('a')).toBe(true);
    f.drained('a');
    expect(f.heard('b')).toBe(false);
    expect(f.request('b')).toBe('hold');
    expect(f.drained('a')).toEqual({});
  });

  it('a turn after the answer that runs past the exchange\'s time is cut; the answer itself is not', () => {
    let clock = 0;
    const f = floor(() => clock);
    f.personSpoke();
    f.address('a');
    expect(f.heard('a')).toBe(true);
    clock += GROUP_FLOOR_EXCHANGE_MS + 1;
    expect(f.heard('a')).toBe(true);
    f.drained('a');
    const g = floor(() => clock);
    clock = 0;
    g.personSpoke();
    g.address('a');
    g.heard('a');
    g.drained('a');
    expect(g.request('b')).toBe('go');
    expect(g.heard('b')).toBe(true);
    clock += GROUP_FLOOR_EXCHANGE_MS;
    expect(g.heard('b')).toBe(false);
    expect(g.audible).toBeNull();
  });

  it('a name heard once a later turn is running does not hand the floor back (the turns === 1 guard)', () => {
    const f = floor();
    f.personSpoke();
    f.address('a');
    f.heard('a');
    f.drained('a');
    expect(f.request('b')).toBe('go');
    expect(f.address('a', true)).toEqual({});
    expect(f.audible).toBe('b');
  });

  it('while the person waits for who is next, the other\'s progress lines drop and its results wait for the answer', () => {
    const f = floor();
    f.personSpoke();
    f.address('b');
    expect(f.request('a', false)).toBe('drop');
    expect(f.request('a')).toBe('hold');
    expect(f.audible).toBeNull();
    expect(f.heard('a')).toBe(false);
    expect(f.heard('b')).toBe(true);
    expect(f.drained('b')).toEqual({ grant: 'a' });
  });

  it('who is next saying nothing in time lets the others\' waiting results go', () => {
    const f = floor();
    f.personSpoke();
    f.address('b');
    expect(f.request('a')).toBe('hold');
    expect(f.answerWaitOver()).toEqual({ grant: 'a' });
    expect(f.answerWaitOver()).toEqual({});
  });

  it('next falls back to the last speaker, then call order; a muted one is never next', () => {
    const f = floor();
    f.personSpoke();
    f.address(null);
    expect(f.addressed).toBe('a');
    f.address('b');
    f.heard('b');
    f.drained('b');
    f.personSpoke();
    f.address(null);
    expect(f.addressed).toBe('b');
    f.setMuted('b', true);
    f.address('b');
    expect(f.addressed).toBe('a');
  });

  it('a pick stands over what the person says until the picked one has had its turn', () => {
    const f = floor();
    f.pick('b');
    f.personSpoke();
    f.address('a');
    expect(f.addressed).toBe('b');
    expect(f.heard('b')).toBe(true);
    f.drained('b');
    f.personSpoke();
    f.address('a');
    expect(f.addressed).toBe('a');
  });

  it('a muted participant is never heard', () => {
    const f = floor();
    f.setMuted('a', true);
    f.personSpoke();
    f.address('a');
    expect(f.heard('a')).toBe(false);
    expect(f.addressed).toBe('b');
  });

  it('a name heard after a reply began hands the floor over; a topic guess does not', () => {
    const f = floor();
    f.personSpoke();
    f.address(null);
    expect(f.heard('a')).toBe(true);
    expect(f.address('a', true)).toEqual({});
    expect(f.address('b', false)).toEqual({});
    expect(f.audible).toBe('a');
    expect(f.address('b', true)).toEqual({ cancel: 'a' });
    expect(f.audible).toBeNull();
    expect(f.heard('a')).toBe(false);
    expect(f.heard('b')).toBe(true);
  });

  it('a name stands across speech starts and nameless words until the named one answers or another is named', () => {
    const f = floor();
    f.personSpoke();
    f.address('b', true);
    expect(f.isNamed).toBe(true);
    f.personSpoke();
    f.address(null);
    f.address('a');
    expect(f.addressed).toBe('b');
    // Another name replaces it.
    f.address('a', true);
    expect(f.addressed).toBe('a');
    // The named one answering ends it: nameless words choose again (the last speaker).
    expect(f.request('a')).toBe('go');
    expect(f.isNamed).toBe(false);
    f.drained('a');
    f.personSpoke();
    f.address('b');
    expect(f.addressed).toBe('b');
  });

  it('a pick ends a standing name; a named participant muted or gone ends it too', () => {
    const f = floor();
    f.address('b', true);
    f.pick('a');
    expect(f.isNamed).toBe(false);
    const g = floor();
    g.address('b', true);
    g.setMuted('b', true);
    expect(g.isNamed).toBe(false);
    expect(g.addressed).toBe('a');
  });

  it('passOn after a cut: the next in line with room goes; nothing while someone is heard', () => {
    const f = floor();
    expect(f.request('a')).toBe('go');
    expect(f.request('b')).toBe('hold');
    expect(f.passOn()).toEqual({});
    f.interrupt();
    expect(f.passOn()).toEqual({ grant: 'b' });
    expect(f.audible).toBe('b');
  });
  it('#5640 Q7: Keep asking keeps the participant as who answers, exchange after exchange, over names and topics', () => {
    const f = floor();
    f.pick('b', true);
    expect(f.pinned).toBe('b');
    for (let i = 0; i < 3; i++) {
      f.personSpoke();
      f.address('a', true);
      f.address('a');
      expect(f.addressed).toBe('b');
      f.request('b');
      f.drained('b');
    }
    expect(f.pinned).toBe('b');
  });

  it('#5640 Q7: a one-turn pick, back to auto, muting or leaving ends Keep asking', () => {
    const f = floor();
    f.pick('b', true);
    f.pick('a');
    expect(f.pinned).toBeNull();
    f.pick('b', true);
    expect(f.auto()).toEqual({});
    expect(f.pinned).toBeNull();
    f.personSpoke();
    f.address('a', true);
    expect(f.addressed).toBe('a');
    f.pick('b', true);
    f.setMuted('b', true);
    expect(f.pinned).toBeNull();
    f.setMuted('b', false);
    f.pick('b', true);
    f.leave('b');
    expect(f.pinned).toBeNull();
  });

  it('#5640 Q7 review: back to auto drops a hand-off an earlier pick left waiting; the speaker finishes', () => {
    let now = 0;
    const f = floor(() => now);
    f.request('a');
    f.pick('b', true);
    expect(f.handOffPending).toBe(true);
    f.auto();
    expect(f.handOffPending).toBe(false);
    expect(f.handOffDeadline).toBeNull();
    now = GROUP_FLOOR_HANDOFF_GRACE_MS + 1;
    expect(f.handOffExpired()).toBeNull();
    expect(f.audible).toBe('a');
  });

  it('#5640 Q7 review: restorePin keeps a participant again, but never over another kept one or a muted one', () => {
    const f = floor();
    f.restorePin('b');
    expect(f.pinned).toBe('b');
    expect(f.addressed).toBe('b');
    f.pick('a', true);
    f.restorePin('b');
    expect(f.pinned).toBe('a');
    f.auto();
    f.setMuted('b', true);
    f.restorePin('b');
    expect(f.pinned).toBeNull();
  });

  it('#5640 Q7: back to auto cuts no one, and whoever is next stays next for this exchange', () => {
    const f = floor();
    f.pick('b', true);
    f.request('b');
    expect(f.auto()).toEqual({});
    expect(f.audible).toBe('b');
    expect(f.addressed).toBe('b');
  });

  describe('#5640: the planned next speaker and a completed hand-off', () => {
    it('plannedNext is the picked one while the speaker finishes, and the hand-off completes once when the turn drains', () => {
      const f = floor();
      expect(f.plannedNext).toBeNull();
      f.request('a');
      expect(f.plannedNext).toBeNull();
      f.pick('b');
      expect(f.plannedNext).toBe('b');
      expect(f.takeHandOff()).toBeNull();
      f.drained('a');
      expect(f.plannedNext).toBeNull();
      expect(f.takeHandOff()).toEqual({ from: 'a', to: 'b' });
      expect(f.takeHandOff()).toBeNull();
    });

    it('completes when the grace cuts the speaker, by the timer or by its next voice', () => {
      let now = 0;
      const f = floor(() => now);
      f.request('a');
      f.pick('b');
      now = GROUP_FLOOR_HANDOFF_GRACE_MS;
      expect(f.handOffExpired()).toBe('a');
      expect(f.takeHandOff()).toEqual({ from: 'a', to: 'b' });

      now = 0;
      const g = floor(() => now);
      g.request('a');
      g.pick('b');
      now = GROUP_FLOOR_HANDOFF_GRACE_MS;
      expect(g.heard('a')).toBe(false);
      expect(g.takeHandOff()).toEqual({ from: 'a', to: 'b' });
    });

    it('clears with no hand-off when it is taken back: the speaker picked back, the person speaks, Interrupt, or the picked one muted or gone', () => {
      const cases: Array<(f: GroupFloor) => void> = [
        (f) => f.pick('a'),
        (f) => f.personSpoke(),
        (f) => f.interrupt(),
        (f) => f.setMuted('b', true),
        (f) => f.leave('b'),
        (f) => f.leave('a'),
      ];
      for (const end of cases) {
        const f = floor();
        f.request('a');
        f.pick('b');
        expect(f.plannedNext).toBe('b');
        end(f);
        expect(f.plannedNext).toBeNull();
        if (f.audible === 'a') f.drained('a');
        expect(f.takeHandOff()).toBeNull();
      }
    });

    it('a pick with the floor free plans no hand-off', () => {
      const f = floor();
      f.pick('b');
      expect(f.plannedNext).toBeNull();
      f.request('b');
      f.drained('b');
      expect(f.takeHandOff()).toBeNull();
    });
  });
});

describe('#5640 phase 3: a relayed reply gives its receiver the floor', () => {
  it('once the floor is free, the receiver is next, as a new exchange: its own words are heard', () => {
    const f = floor();
    f.personSpoke();
    expect(f.request('a')).toBe('go');
    expect(f.heard('b')).toBe(false);
    f.drained('a');
    expect(f.relayTo('b')).toEqual({});
    expect(f.addressed).toBe('b');
    expect(f.heard('b')).toBe(true);
    f.drained('b');
    // Each relay opens an exchange of its own: the relay budget, not the floor's two turns, bounds the back and forth.
    f.relayTo('a');
    expect(f.heard('a')).toBe(true);
    f.drained('a');
    f.relayTo('b');
    expect(f.heard('b')).toBe(true);
  });

  it('a reply the receiver has waiting goes at once', () => {
    const f = floor();
    expect(f.request('a')).toBe('go');
    expect(f.request('b')).toBe('hold');
    // The drain grants b first: it holds the floor, and the relay changes nothing.
    expect(f.drained('a')).toEqual({ grant: 'b' });
    expect(f.relayTo('b')).toEqual({});
    f.drained('b');
    // Atlas is next for the person, so Nova's reply waits in line; a relay to Nova lets it go.
    f.personSpoke();
    f.address('a');
    expect(f.request('b')).toBe('hold');
    expect(f.relayTo('b')).toEqual({ grant: 'b' });
    expect(f.audible).toBe('b');
  });

  it('never over the person, a speaker or a muted receiver', () => {
    // "Keep asking" another participant.
    const kept = floor();
    kept.pick('a', true);
    expect(kept.relayTo('b')).toEqual({});
    expect(kept.addressed).toBe('a');
    // A pick not yet answered.
    const picked = floor();
    picked.pick('a');
    picked.relayTo('b');
    expect(picked.addressed).toBe('a');
    // A name not yet answered.
    const named = floor();
    named.personSpoke();
    named.address('a', true);
    named.relayTo('b');
    expect(named.addressed).toBe('a');
    // Someone holds the floor.
    const busy = floor();
    busy.request('a');
    busy.relayTo('b');
    expect(busy.addressed).toBe('a');
    // Muted.
    const muted = floor();
    muted.setMuted('b', true);
    muted.relayTo('b');
    expect(muted.addressed).toBe('a');
  });
});

describe('#5640 D2 hand-off (voice-group-v1 §21): an offer of the floor', () => {
  it('addresses the target for a fresh exchange and lets its waiting reply go', () => {
    // Atlas is next for the person, so Nova's reply waits in line; the offer lets it go at once.
    const g = floor();
    g.personSpoke();
    g.address('a');
    expect(g.request('b')).toBe('hold');
    expect(g.offerTo('b')).toEqual({ grant: 'b' });
    expect(g.audible).toBe('b');
    expect(g.addressed).toBe('b');
  });

  it('never to a muted participant', () => {
    const f = floor();
    f.setMuted('b', true);
    expect(f.offerTo('b')).toEqual({});
    expect(f.addressed).toBe('a');
  });

  it('withdraw sends who is next back to the fallback, only while the target is still next because of the offer', () => {
    const f = floor();
    f.request('a');
    f.drained('a');
    f.offerTo('b');
    expect(f.addressed).toBe('b');
    f.withdraw('b');
    expect(f.addressed).toBe('a');

    const picked = floor();
    picked.offerTo('b');
    picked.pick('b');
    picked.withdraw('b');
    expect(picked.addressed).toBe('b');

    const kept = floor();
    kept.offerTo('b');
    kept.pick('b', true);
    kept.withdraw('b');
    expect(kept.addressed).toBe('b');

    const other = floor();
    other.offerTo('b');
    other.pick('a');
    expect(other.withdraw('b')).toEqual({});
    expect(other.addressed).toBe('a');
  });
});
