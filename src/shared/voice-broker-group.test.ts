/**
 * The phone group routes' strict bodies (#5189, voice-group-v1 §6): exactly
 * the keys named, ids from a fixed alphabet, and a participant id exactly when
 * the control names one.
 */
import { describe, expect, it } from 'vitest';
import {
  VOICE_BROKER_GROUP_CONTROL_ACTIONS, parseVoiceBrokerGroupAdd, parseVoiceBrokerGroupControl, parseVoiceBrokerGroupCue, parseVoiceBrokerGroupPrepareAdd,
  voiceBrokerGroupRefusalStatus,
} from './voice-broker';
import { VOICE_OFFER_MAX_CHARS } from './voice';
import { GROUP_CALL_ERROR_CODES } from './voice-group';

const SESSION = `vb_${'a'.repeat(32)}`;

describe('prepare-add body', () => {
  it('takes exactly { sessionId, hostId }', () => {
    expect(parseVoiceBrokerGroupPrepareAdd({ sessionId: SESSION, hostId: 'peer:laptop-fp' })).toEqual({ sessionId: SESSION, hostId: 'peer:laptop-fp' });
    expect(parseVoiceBrokerGroupPrepareAdd({ sessionId: SESSION, hostId: 'this-computer' })).not.toBeNull();
  });

  it.each([
    [null], [[]], ['x'], [{}], [{ sessionId: SESSION }], [{ hostId: 'h' }],
    [{ sessionId: SESSION, hostId: 'h', extra: 1 }],
    [{ sessionId: 'not a session', hostId: 'h' }],
    [{ sessionId: SESSION, hostId: 'h/../x' }],
    [{ sessionId: SESSION, hostId: 'h'.repeat(129) }],
    [{ sessionId: SESSION, hostId: 7 }],
  ])('refuses %j', (body) => {
    expect(parseVoiceBrokerGroupPrepareAdd(body)).toBeNull();
  });
});

describe('add body', () => {
  it('takes exactly { consentId, offerSdp } with an SDP offer within the cap', () => {
    expect(parseVoiceBrokerGroupAdd({ consentId: 'c-1', offerSdp: 'v=0\r\n' })).toEqual({ consentId: 'c-1', offerSdp: 'v=0\r\n' });
    expect(parseVoiceBrokerGroupAdd({ consentId: 'c-1', offerSdp: `v=0${'x'.repeat(VOICE_OFFER_MAX_CHARS - 3)}` })).not.toBeNull();
  });

  it('#5640 phase 3: takes the relay token the confirmation offered, echoed as relayToken', () => {
    expect(parseVoiceBrokerGroupAdd({ consentId: 'c-1', offerSdp: 'v=0\r\n', relayToken: 'rAbc_-1' })).toEqual({ consentId: 'c-1', offerSdp: 'v=0\r\n', relayToken: 'rAbc_-1' });
  });

  it.each([
    [{ consentId: 'c-1' }],
    [{ consentId: 'c-1', offerSdp: 'v=0', transport: 'webrtc' }],
    [{ consentId: 'c-1', offerSdp: 'hello' }],
    [{ consentId: 'c-1', offerSdp: `v=0${'x'.repeat(VOICE_OFFER_MAX_CHARS)}` }],
    [{ consentId: 'c 1', offerSdp: 'v=0' }],
    [{ consentId: 'c-1', offerSdp: 'v=0', relayToken: '' }],
    [{ consentId: 'c-1', offerSdp: 'v=0', relayToken: 'a b' }],
    [{ consentId: 'c-1', offerSdp: 'v=0', relayToken: 'x'.repeat(129) }],
    [{ consentId: 'c-1', offerSdp: 'v=0', relayToken: true }],
  ])('refuses %j', (body) => {
    expect(parseVoiceBrokerGroupAdd(body)).toBeNull();
  });
});

describe('control body', () => {
  it('names a participant exactly for the actions that act on one', () => {
    for (const action of VOICE_BROKER_GROUP_CONTROL_ACTIONS) {
      const needsLeg = action !== 'interrupt' && action !== 'end_all' && action !== 'auto';
      expect(parseVoiceBrokerGroupControl({ action, legId: 'vb_1-2' })).toEqual(needsLeg ? { action, legId: 'vb_1-2' } : null);
      expect(parseVoiceBrokerGroupControl({ action })).toEqual(needsLeg ? null : { action });
    }
  });

  it('address takes a scope (#5640 Q7): turn or sticky; none is left for the host to read as one turn', () => {
    expect(parseVoiceBrokerGroupControl({ action: 'address', legId: 'vb_1-2', scope: 'turn' })).toEqual({ action: 'address', legId: 'vb_1-2', scope: 'turn' });
    expect(parseVoiceBrokerGroupControl({ action: 'address', legId: 'vb_1-2', scope: 'sticky' })).toEqual({ action: 'address', legId: 'vb_1-2', scope: 'sticky' });
    expect(parseVoiceBrokerGroupControl({ action: 'address', legId: 'vb_1-2' })).toEqual({ action: 'address', legId: 'vb_1-2' });
  });

  it.each([
    [{ action: 'hang_up' }], [{ action: 'mute', legId: '' }], [{ action: 'mute', legId: 'a b' }],
    [{ action: 'end_all', extra: true }], [{ legId: 'x' }], [null],
    [{ action: 'address', legId: 'vb_1-2', scope: 'forever' }], [{ action: 'address', legId: 'vb_1-2', scope: null }],
    [{ action: 'mute', legId: 'vb_1-2', scope: 'turn' }], [{ action: 'auto', scope: 'sticky' }], [{ action: 'auto', legId: 'vb_1-2' }],
    [{ action: 'address', scope: 'sticky' }],
  ])('refuses %j', (body) => {
    expect(parseVoiceBrokerGroupControl(body)).toBeNull();
  });
});

describe('group refusal status', () => {
  it('maps each code to one status', () => {
    expect(voiceBrokerGroupRefusalStatus('not_owner')).toBe(403);
    expect(voiceBrokerGroupRefusalStatus('bad_media')).toBe(400);
    expect(voiceBrokerGroupRefusalStatus('unknown_host')).toBe(404);
    expect(voiceBrokerGroupRefusalStatus('not_active')).toBe(410);
    for (const code of GROUP_CALL_ERROR_CODES) expect([400, 403, 404, 409, 410]).toContain(voiceBrokerGroupRefusalStatus(code));
  });
});

describe('cue body (#5640 D2 hand-off, voice-group-v1 §21)', () => {
  it('takes exactly { callId, cueSeq, from }', () => {
    expect(parseVoiceBrokerGroupCue({ callId: 'call-1', cueSeq: 1, from: 'Atlas' })).toEqual({ callId: 'call-1', cueSeq: 1, from: 'Atlas' });
    expect(parseVoiceBrokerGroupCue({ callId: 'call-1', cueSeq: 7, from: 'x'.repeat(64) })).not.toBeNull();
  });

  it.each([
    [null], [[]], ['x'], [{}],
    [{ callId: 'call-1', cueSeq: 1 }],
    [{ callId: 'call-1', cueSeq: 1, from: 'Atlas', extra: 1 }],
    [{ callId: 'call-1', cueSeq: 0, from: 'Atlas' }],
    [{ callId: 'call-1', cueSeq: -1, from: 'Atlas' }],
    [{ callId: 'call-1', cueSeq: 1.5, from: 'Atlas' }],
    [{ callId: 'call-1', cueSeq: '1', from: 'Atlas' }],
    [{ callId: 'call-1', cueSeq: Number.MAX_SAFE_INTEGER + 1, from: 'Atlas' }],
    [{ callId: 'call-1', cueSeq: 1, from: '' }],
    [{ callId: 'call-1', cueSeq: 1, from: '  ' }],
    [{ callId: 'call-1', cueSeq: 1, from: 'x'.repeat(65) }],
    [{ callId: 'a b', cueSeq: 1, from: 'Atlas' }],
  ])('refuses %j', (body) => {
    expect(parseVoiceBrokerGroupCue(body)).toBeNull();
  });
});
