import { describe, expect, it } from 'vitest';
import type { GroupCallSnapshot, GroupParticipantView } from '../../../../../shared/voice-group';
import { groupMediaRoutes } from './group-media-route';

const p = (id: string, status: GroupParticipantView['status']): GroupParticipantView => ({
  id, hostId: id, label: id, providerLabel: 'P', voiceLabel: 'V', status, queued: 0, primary: false, hearsMic: false,
});

const snap = (over: Partial<GroupCallSnapshot>): GroupCallSnapshot => ({
  callId: 'c', seq: 1, notices: [], state: 'active', participants: [p('a', 'listening'), p('b', 'speaking')], addressedId: 'a', audibleId: 'b', transcript: [], remainingS: 60, ...over,
});

describe('groupMediaRoutes', () => {
  it('sends the mic only to the addressed participant and plays only the audible one', () => {
    expect(groupMediaRoutes(snap({}), false)).toEqual({ a: { sendMic: true, play: false }, b: { sendMic: false, play: true } });
  });

  it('the person muting stops the mic everywhere', () => {
    expect(groupMediaRoutes(snap({}), true).a.sendMic).toBe(false);
  });

  it('paused, muted and ended participants get nothing, and an ended call routes nothing', () => {
    const routes = groupMediaRoutes(snap({ participants: [p('a', 'paused'), p('b', 'muted')], addressedId: 'a', audibleId: 'b' }), false);
    expect(routes).toEqual({ a: { sendMic: false, play: false }, b: { sendMic: false, play: false } });
    const ended = groupMediaRoutes(snap({ state: 'ended' }), false);
    expect(Object.values(ended).some((r) => r.sendMic || r.play)).toBe(false);
  });
});
