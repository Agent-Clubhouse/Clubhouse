/** #5640 D2 hand-off (voice-group-v1 §21): the offer watch, the tool binding and the two cuts. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VOICE_BROKER_DELTA_MAX_CHARS } from '../../../../shared/voice-broker';
import { REMOTE_VOICE_TRANSCRIPT_MAX_CHARS } from '../../../../shared/voice-remote';
import {
  GROUP_LEG_SPEAKING_MS, GROUP_OFFER_WATCH_MS, GroupOfferWatch, _resetGroupOfferSourcesForTesting, groupOfferCutsEqual,
  offerFloorByTool, setGroupOfferSource, type GroupOfferLeg,
} from './group-offer';

function watch() {
  let clock = 1_000;
  const w = new GroupOfferWatch(() => clock);
  return { w, tick: (ms: number) => { clock += ms; } };
}

describe('GroupOfferWatch', () => {
  it('counts voice characters as sent, from 0 on a new session', () => {
    const { w } = watch();
    expect(w.sent).toBe(0);
    w.voiceSent(5);
    w.voiceSent(3);
    expect(w.sent).toBe(8);
    expect(new GroupOfferWatch().sent).toBe(0);
  });

  it('pins the offer once, to where the first voice delta after the hand-over began', () => {
    const { w } = watch();
    w.voiceSent(7);
    w.handedOver('spoken', 'd1');
    expect(w.voiceSent(4)).toEqual({ delegationId: 'd1', voiceAt: 7 });
    expect(w.voiceSent(4)).toBeNull();
  });

  it('only a spoken hand-over names an offer; a plain answer pins nothing', () => {
    const { w } = watch();
    w.handedOver('spoken');
    expect(w.voiceSent(2)).toBeNull();
    w.handedOver('silent', 'd1');
    expect(w.voiceSent(2)).toBeNull();
  });

  it('lapses after 10 s with no voice', () => {
    const { w, tick } = watch();
    w.handedOver('spoken', 'd1');
    tick(GROUP_OFFER_WATCH_MS + 1);
    expect(w.voiceSent(3)).toBeNull();
  });

  it('lapses when the person speaks, or anything else is handed to the session', () => {
    for (const lapse of [
      (w: GroupOfferWatch) => w.personSpoke(),
      (w: GroupOfferWatch) => w.handedOver('silent'),
      (w: GroupOfferWatch) => w.handedOver('spoken'),
    ]) {
      const { w } = watch();
      w.handedOver('spoken', 'd1');
      lapse(w);
      expect(w.voiceSent(3)).toBeNull();
    }
  });

  it('lapses when an earlier spoken hand-over hasn\'t started speaking yet (the next voice may be it)', () => {
    const { w } = watch();
    w.handedOver('spoken');
    w.handedOver('spoken', 'd1');
    expect(w.voiceSent(3)).toBeNull();
  });

  it('an empty delta is not a delta', () => {
    const { w } = watch();
    w.handedOver('spoken', 'd1');
    expect(w.voiceSent(0)).toBeNull();
    expect(w.voiceSent(2)).toEqual({ delegationId: 'd1', voiceAt: 0 });
  });

  it('counts as speaking only within the speaking window after a voice delta, and not after the person speaks', () => {
    const { w, tick } = watch();
    expect(w.speaking).toBe(false);
    w.voiceSent(1);
    expect(w.speaking).toBe(true);
    tick(GROUP_LEG_SPEAKING_MS);
    expect(w.speaking).toBe(false);
    w.voiceSent(1);
    w.personSpoke();
    expect(w.speaking).toBe(false);
  });
});

describe('the two 4,000-character cuts', () => {
  it('are equal, so both computers count the same characters', () => {
    expect(VOICE_BROKER_DELTA_MAX_CHARS).toBe(4_000);
    expect(REMOTE_VOICE_TRANSCRIPT_MAX_CHARS).toBe(4_000);
    expect(groupOfferCutsEqual()).toBe(true);
    expect(groupOfferCutsEqual(4_000, 3_999)).toBe(false);
  });
});

describe('offerFloorByTool', () => {
  afterEach(() => { _resetGroupOfferSourcesForTesting(); });
  const leg = (dispatcher: string | null, ok = true): GroupOfferLeg & { offerFloor: ReturnType<typeof vi.fn> } => ({
    dispatcherId: () => dispatcher,
    offerFloor: vi.fn(() => ok),
  });

  it('binds to the one live leg whose Dispatcher is the caller', () => {
    const one = leg('chat');
    setGroupOfferSource('group', () => [one]);
    expect(offerFloorByTool('chat')).toBe(true);
    expect(one.offerFloor).toHaveBeenCalledTimes(1);
  });

  it('refuses another caller, no leg, two legs, a bridge with no turn to bind, and a source that throws', () => {
    const one = leg('chat');
    setGroupOfferSource('group', () => [one]);
    expect(offerFloorByTool('ordinary')).toBe(false);
    expect(one.offerFloor).not.toHaveBeenCalled();
    setGroupOfferSource('group', null);
    expect(offerFloorByTool('chat')).toBe(false);
    setGroupOfferSource('group', () => [leg('chat')]);
    setGroupOfferSource('broker', () => [leg('chat')]);
    expect(offerFloorByTool('chat')).toBe(false);
    setGroupOfferSource('broker', null);
    setGroupOfferSource('group', () => [leg('chat', false)]);
    expect(offerFloorByTool('chat')).toBe(false);
    setGroupOfferSource('group', () => [leg(null)]);
    expect(offerFloorByTool('chat')).toBe(false);
    setGroupOfferSource('group', () => { throw new Error('gone'); });
    expect(offerFloorByTool('chat')).toBe(false);
  });
});
