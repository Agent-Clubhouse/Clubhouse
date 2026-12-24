import { describe, expect, it } from 'vitest';
import {
  REMOTE_VOICE_END_REASONS, REMOTE_VOICE_LOCAL_CODES, REMOTE_VOICE_REFUSAL_CODES, parseRemoteVoiceEvent, remoteVoiceEndedMessage, remoteVoiceErrorMessage, remoteVoiceSessionPath, remoteVoiceWhyNot,
} from './voice-remote';

const PEER = { name: 'Tael', computer: 'Mac Mini' };

describe('remote voice messages', () => {
  it('says voice_off as agreed', () => {
    expect(remoteVoiceErrorMessage('voice_off', PEER)).toBe("Tael's computer doesn't allow calls from paired devices. Turn it on in that computer's settings.");
  });

  it.each([...REMOTE_VOICE_REFUSAL_CODES, ...REMOTE_VOICE_LOCAL_CODES])('words %s plainly', (code) => {
    const message = remoteVoiceErrorMessage(code, PEER);
    expect(message.length).toBeGreaterThan(10);
    expect(message).not.toContain('undefined');
    // Never the code itself.
    if (code.includes('_')) expect(message).not.toContain(code);
  });

  it.each(REMOTE_VOICE_END_REASONS)('words the end %s plainly', (reason) => {
    expect(remoteVoiceEndedMessage(reason, PEER)).not.toMatch(/undefined|_/);
  });

  it('distinguishes calls_from_devices_off when paired calls are allowed but the host provider cannot take them (Azure D1)', () => {
    const azureHost = {
      dispatcherId: 'disp',
      voice: {
        enabled: false,
        provider: 'Azure Voice Live',
        providerAvailable: false,
        allowPairedCalls: true,
        disclosureVersion: 2,
        reasons: ['calls_from_devices_off' as const],
      },
    };
    expect(remoteVoiceWhyNot(azureHost, PEER, 2)).toEqual([
      "Mac Mini's voice provider can't take calls from paired devices.",
    ]);
    // When allowPairedCalls itself is false, it still instructs turning the setting on.
    const settingOffHost = {
      dispatcherId: 'disp',
      voice: {
        enabled: false,
        provider: 'GPT-Live',
        providerAvailable: true,
        allowPairedCalls: false,
        disclosureVersion: 2,
        reasons: ['calls_from_devices_off' as const],
      },
    };
    expect(remoteVoiceWhyNot(settingOffHost, PEER, 2)).toEqual([
      "Tael's computer doesn't allow calls from paired devices. Turn it on in that computer's settings.",
    ]);
  });
});

describe('remote voice wire shapes', () => {
  it('parses the host\'s flat events and drops anything else', () => {
    expect(parseRemoteVoiceEvent('voice.transcript', { type: 'voice.transcript', sessionId: 's1', speaker: 'voice', delta: 'Hi', extra: 1 }))
      .toEqual({ type: 'voice.transcript', sessionId: 's1', speaker: 'voice', delta: 'Hi' });
    expect(parseRemoteVoiceEvent('voice.transcript', { sessionId: 's1', speaker: 'dispatcher', delta: 'Hi' })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.ended', { sessionId: 's1', reason: 'replaced' })).toEqual({ type: 'voice.ended', sessionId: 's1', reason: 'replaced' });
    expect(parseRemoteVoiceEvent('voice.ended', { sessionId: 's1', reason: 'nope' })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.ending', { type: 'voice.ending', sessionId: 's1', extra: 1 })).toEqual({ type: 'voice.ending', sessionId: 's1' });
    expect(parseRemoteVoiceEvent('voice.ending', { sessionId: '../bad' })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.attention', { sessionId: 's1', kind: 'approval', agentId: 'a' })).toEqual({ type: 'voice.attention', sessionId: 's1', kind: 'approval', agentId: 'a' });
    expect(parseRemoteVoiceEvent('voice.attention', { sessionId: 's1', kind: 'cleared', agentId: 'a' })).toEqual({ type: 'voice.attention', sessionId: 's1', kind: 'cleared', agentId: 'a' });
    expect(parseRemoteVoiceEvent('voice.attention', { sessionId: 's1', kind: 'answer', agentId: 'a' })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.mode', { sessionId: '../x', mode: 'active' })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.other', { sessionId: 's1' })).toBeNull();
  });

  it('drops the group events an older host may still send', () => {
    expect(parseRemoteVoiceEvent('voice.group.delegation', { sessionId: 's1', delegationId: 'd1', heardChars: 24 })).toBeNull();
    expect(parseRemoteVoiceEvent('voice.group.offer', { sessionId: 's1', delegationId: 'd1', voiceAt: 0 })).toBeNull();
  });

  it('keeps ids out of the path', () => {
    expect(remoteVoiceSessionPath('a/b')).toBe('/api/v1/mobile/voice/session/a%2Fb');
  });

  it('words the explicit provider reason the same way (#5311)', () => {
    const azureHost = {
      dispatcherId: 'disp',
      voice: {
        enabled: false,
        provider: 'Azure Voice Live',
        providerAvailable: false,
        allowPairedCalls: true,
        disclosureVersion: 2,
        reasons: ['provider_unsupported_for_paired_calls' as const],
      },
    };
    expect(remoteVoiceWhyNot(azureHost, PEER, 2)).toEqual([
      "Mac Mini's voice provider can't take calls from paired devices.",
    ]);
  });
});
