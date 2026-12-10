import { describe, expect, it } from 'vitest';
import type { GroupParticipantView, GroupCallSnapshot, GroupParticipantStatus } from '../../../../../shared/voice-group';
import { groupMediaRoutes } from './group-media-route';

const p = (id: string, status: GroupParticipantStatus): GroupParticipantView => ({
  id, hostId: id, label: id, providerLabel: 'P', voiceLabel: 'V', status, queued: 0, primary: id === 'a', hearsMic: false,
});

const snap = (over: Partial<GroupCallSnapshot>): GroupCallSnapshot => ({
  callId: 'c', seq: 1, state: 'active', participants: [p('a', 'listening'), p('b', 'speaking')], addressedId: 'a', audibleId: 'b', transcript: [], notices: [], remainingS: 60, ...over,
});

describe('groupMediaRoutes', () => {
  it('sends the mic only to the addressed participant and plays only the audible one', () => {
    expect(groupMediaRoutes(snap({}), false)).toEqual({ a: { sendMic: true, play: false }, b: { sendMic: false, play: true } });
  });

  it('the person muting stops the mic everywhere', () => {
    expect(groupMediaRoutes(snap({}), true).a.sendMic).toBe(false);
  });

  it('paused, muted, departed and ended participants get nothing, and an ended call routes nothing', () => {
    const routes = groupMediaRoutes(snap({ participants: [p('a', 'paused'), p('b', 'muted')], addressedId: 'a', audibleId: 'b' }), false);
    expect(routes).toEqual({ a: { sendMic: false, play: false }, b: { sendMic: false, play: false } });
    const gone = groupMediaRoutes(snap({ participants: [p('a', 'left'), p('b', 'ended')], addressedId: 'a', audibleId: 'b' }), false);
    expect(Object.values(gone).some((r) => r.sendMic || r.play)).toBe(false);
    const ended = groupMediaRoutes(snap({ state: 'ended' }), false);
    expect(Object.values(ended).some((r) => r.sendMic || r.play)).toBe(false);
  });
});
