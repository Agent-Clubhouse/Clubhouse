/**
 * The phone's port onto this computer's group call (#5189, voice-group-v1 §6),
 * over a scripted coordinator: what a phone may add, its audio-only offer, and
 * each control mapped one to one.
 */
import { describe, expect, it, vi } from 'vitest';
import type { GroupCallCandidate, GroupCallConsentRequest, GroupCallHosts } from '../../../../shared/voice-group';
import { GroupCallError } from './group-call-coordinator';
import { groupPhonePort } from './group-phone';

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

function candidate(hostId: string, phoneJoinable: boolean): GroupCallCandidate {
  return {
    hostId, label: hostId, providerId: 'p', providerLabel: 'P', audioRecipient: 'P Inc.', voice: 'v', voiceLabel: 'V',
    activePerMin: null, requiresDataChannel: !phoneJoinable, phoneJoinable,
  };
}

function coordinator() {
  const consent: GroupCallConsentRequest = { id: 'c1', participants: [candidate('this-computer', true), candidate('peer:a', true), candidate('peer:azure', false)], capS: 60, upgradeOf: 'vb_1' };
  return {
    prepareAdd: vi.fn((hostId: string) => ({ ...consent, participants: consent.participants.filter((p) => p.hostId === 'this-computer' || p.hostId === hostId) })),
    cancelPrepared: vi.fn(),
    add: vi.fn(async () => ({ callId: 'vb_1', legs: [] })),
    snapshot: vi.fn(() => null),
    onSnapshot: vi.fn((): (() => void) => () => undefined),
    pickNext: vi.fn(), autoNext: vi.fn(), setMuted: vi.fn(), interrupt: vi.fn(), playbackDrained: vi.fn(),
    legMediaLost: vi.fn(async () => undefined), endLeg: vi.fn(async () => undefined), endAll: vi.fn(async () => undefined),
  };
}

describe('groupPhonePort', () => {
  it('lists a host a phone can\'t carry as unavailable: provider_needs_data_channel', async () => {
    const hosts: GroupCallHosts = { eligible: [candidate('peer:a', true), candidate('peer:azure', false)], unavailable: [{ hostId: 'peer:b', label: 'b', reason: 'host_offline' }] };
    const port = groupPhonePort(coordinator, async () => hosts);
    expect(await port.hosts()).toEqual({
      eligible: [candidate('peer:a', true)],
      unavailable: [{ hostId: 'peer:b', label: 'b', reason: 'host_offline' }, { hostId: 'peer:azure', label: 'peer:azure', reason: 'provider_needs_data_channel' }],
    });
  });

  it('refuses to prepare an Add of such a host, and drops that confirmation', () => {
    const c = coordinator();
    const port = groupPhonePort(() => c, async () => ({ eligible: [], unavailable: [] }));
    expect(port.prepareAdd('peer:a').id).toBe('c1');
    expect(() => port.prepareAdd('peer:azure')).toThrow(GroupCallError);
    expect(() => port.prepareAdd('peer:azure')).toThrow(expect.objectContaining({ code: 'provider_needs_data_channel' }));
    expect(c.cancelPrepared).toHaveBeenCalled();
  });

  it('adds with the phone\'s offer alone, as one audio-only WebRTC offer', async () => {
    const c = coordinator();
    await groupPhonePort(() => c, async () => ({ eligible: [], unavailable: [] })).add('c1', 'v=0\r\n');
    expect(c.add).toHaveBeenCalledWith('c1', { transport: 'webrtc', offerSdp: 'v=0\r\n' });
  });

  it('#5640 phase 3: passes the echoed relay token on to the coordinator, which checks it', async () => {
    const c = coordinator();
    await groupPhonePort(() => c, async () => ({ eligible: [], unavailable: [] })).add('c1', 'v=0\r\n', 'rtok1');
    expect(c.add).toHaveBeenCalledWith('c1', { transport: 'webrtc', offerSdp: 'v=0\r\n' }, 'rtok1');
  });

  it('maps every control onto the coordinator', async () => {
    const c = coordinator();
    const port = groupPhonePort(() => c, async () => ({ eligible: [], unavailable: [] }));
    await port.control({ action: 'address', legId: 'l2' });
    await port.control({ action: 'address', legId: 'l2', scope: 'turn' });
    await port.control({ action: 'address', legId: 'l2', scope: 'sticky' });
    await port.control({ action: 'auto' });
    await port.control({ action: 'mute', legId: 'l2' });
    await port.control({ action: 'unmute', legId: 'l2' });
    await port.control({ action: 'interrupt' });
    await port.control({ action: 'drained', legId: 'l2' });
    await port.control({ action: 'media_lost', legId: 'l2' });
    await port.control({ action: 'end_leg', legId: 'l2' });
    await port.control({ action: 'end_all' });
    // An older phone sends no scope: one turn, as before (#5640 Q7).
    expect(c.pickNext.mock.calls).toEqual([['l2', 'turn'], ['l2', 'turn'], ['l2', 'sticky']]);
    expect(c.autoNext).toHaveBeenCalledTimes(1);
    expect(c.setMuted.mock.calls).toEqual([['l2', true], ['l2', false]]);
    expect(c.interrupt).toHaveBeenCalledTimes(1);
    expect(c.playbackDrained).toHaveBeenCalledWith('l2');
    expect(c.legMediaLost).toHaveBeenCalledWith('l2');
    expect(c.endLeg).toHaveBeenCalledWith('l2');
    expect(c.endAll).toHaveBeenCalledWith('stopped');
  });
});
