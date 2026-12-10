import { describe, expect, it } from 'vitest';
import type { GroupParticipant, GroupSnapshot, GroupStatus } from './group-contract';
import { groupMediaRoutes } from './group-media-route';

/** Main's rule: every live leg hears the person, muted ones included. */
const hears = (status: GroupStatus) => status === 'listening' || status === 'waiting' || status === 'speaking' || status === 'muted';

const p = (id: string, status: GroupStatus, hearsMic: boolean = hears(status)): GroupParticipant => ({
  id, hostId: id, label: id, providerLabel: 'P', voiceLabel: 'V', status, queued: 0, primary: id === 'a', hearsMic,
});

const snap = (over: Partial<GroupSnapshot>): GroupSnapshot => ({
  callId: 'c', seq: 1, state: 'active', participants: [p('a', 'listening'), p('b', 'speaking')], addressedId: 'a', audibleId: 'b', transcript: [], notices: [], remainingS: 60, ...over,
});

describe('groupMediaRoutes', () => {
  it('sends the mic to every participant, addressed or not, and plays only the audible one', () => {
    expect(groupMediaRoutes(snap({}), false)).toEqual({ a: { sendMic: true, play: false }, b: { sendMic: true, play: true } });
  });

  it('sends the mic where hearsMic says, and nowhere it does not', () => {
    const routes = groupMediaRoutes(snap({ participants: [p('a', 'listening', false), p('b', 'waiting', true)] }), false);
    expect([routes.a.sendMic, routes.b.sendMic]).toEqual([false, true]);
    // A main process without the field sends nothing.
    const without = p('a', 'listening');
    delete (without as { hearsMic?: boolean }).hearsMic;
    expect(groupMediaRoutes(snap({ participants: [without] }), false).a.sendMic).toBe(false);
  });

  it('the person muting stops the mic everywhere', () => {
    expect(Object.values(groupMediaRoutes(snap({}), true)).map((r) => r.sendMic)).toEqual([false, false]);
  });

  it('a muted participant is listen-only: sent the mic, never played, even as the audible one', () => {
    const muted = { participants: [p('a', 'listening'), p('b', 'muted')], audibleId: 'b' };
    expect(groupMediaRoutes(snap(muted), false).b).toEqual({ sendMic: true, play: false });
    // The person's own mute still stops it.
    expect(groupMediaRoutes(snap(muted), true).b).toEqual({ sendMic: false, play: false });
  });

  it('a still-connecting participant is not sent the mic yet', () => {
    const routes = groupMediaRoutes(snap({ participants: [p('a', 'listening'), p('b', 'connecting')] }), false);
    expect(routes).toEqual({ a: { sendMic: true, play: false }, b: { sendMic: false, play: false } });
  });

  it('paused, departed and ended participants get nothing, and an ended call routes nothing', () => {
    const routes = groupMediaRoutes(snap({ participants: [p('a', 'paused'), p('b', 'paused')], addressedId: 'a', audibleId: 'b' }), false);
    expect(routes).toEqual({ a: { sendMic: false, play: false }, b: { sendMic: false, play: false } });
    const gone = groupMediaRoutes(snap({ participants: [p('a', 'left'), p('b', 'ended')], addressedId: 'a', audibleId: 'b' }), false);
    expect(Object.values(gone).some((r) => r.sendMic || r.play)).toBe(false);
    const ended = groupMediaRoutes(snap({ state: 'ended' }), false);
    expect(Object.values(ended).some((r) => r.sendMic || r.play)).toBe(false);
  });
});
