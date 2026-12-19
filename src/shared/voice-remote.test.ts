import { describe, expect, it } from 'vitest';
import {
  REMOTE_VOICE_END_REASONS, REMOTE_VOICE_LOCAL_CODES, REMOTE_VOICE_REFUSAL_CODES, isRemoteVoiceStartRequest, isRemoteVoiceStartResult,
  groupAvailabilityFromCatalog, parseRemoteVoiceEvent, remoteVoiceEndedMessage, remoteVoiceErrorMessage, remoteVoiceSessionPath, remoteVoiceWhyNot,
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

  it('keeps a group delegation\'s heardChars (a whole count in range), and leaves out any other value', () => {
    const d = (extra: Record<string, unknown>) => parseRemoteVoiceEvent('voice.group.delegation', { sessionId: 's1', delegationId: 'd1', ...extra });
    expect(d({ heardChars: 24 })).toEqual({ type: 'voice.group.delegation', sessionId: 's1', delegationId: 'd1', heardChars: 24 });
    expect(d({ heardChars: 0 })).toEqual({ type: 'voice.group.delegation', sessionId: 's1', delegationId: 'd1', heardChars: 0 });
    for (const bad of [undefined, -1, 1.5, '24', 10_000_001, null]) {
      expect(d({ heardChars: bad })).toEqual({ type: 'voice.group.delegation', sessionId: 's1', delegationId: 'd1' });
    }
  });

  it('keeps ids out of the path', () => {
    expect(remoteVoiceSessionPath('a/b')).toBe('/api/v1/mobile/voice/session/a%2Fb');
  });

  it('checks a start request and result', () => {
    expect(isRemoteVoiceStartRequest({ offerSdp: 'v=0\r\n', clientSessionId: 'client_session_0001', disclosureVersion: 2 })).toBe(true);
    expect(isRemoteVoiceStartRequest({ offerSdp: 'v=0\r\n', clientSessionId: 'client_session_0001', disclosureVersion: 2, key: 'x' })).toBe(false);
    expect(isRemoteVoiceStartResult({ ok: false, code: 'busy' })).toBe(true);
    expect(isRemoteVoiceStartResult({ ok: false, code: 'busy', message: 'x' })).toBe(false);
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

describe('#5639: the group block\'s Dispatcher agent id', () => {
  const block = (extra: Record<string, unknown> = {}) => ({ availability: { group: {
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'GPT-Live Inc.',
    voice: 'v', voiceLabel: 'V', activePerMin: null, requiresDataChannel: false, ...extra,
  } } });

  it('keeps a plain id', () => {
    expect(groupAvailabilityFromCatalog(block({ agentId: 'durable_17_abc' }))?.agentId).toBe('durable_17_abc');
  });

  it.each([['absent (an older host)', undefined], ['not a string', 7], ['not a plain id', '../x'], ['too long', 'a'.repeat(129)]])('drops it when %s, and keeps the block', (_name, agentId) => {
    const read = groupAvailabilityFromCatalog(block(agentId === undefined ? {} : { agentId }));
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('agentId');
  });
});

describe('#5734: the group block\'s relay flag', () => {
  const block = (extra: Record<string, unknown> = {}) => ({ availability: { group: {
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'GPT-Live Inc.',
    voice: 'v', voiceLabel: 'V', activePerMin: null, requiresDataChannel: false, ...extra,
  } } });

  it('keeps relay: true from a paired computer\'s catalog', () => {
    expect(groupAvailabilityFromCatalog(block({ relay: true }))?.relay).toBe(true);
  });

  it.each([['absent (an older host)', undefined], ['false', false], ['a string', 'true'], ['a number', 1]])('drops it when %s, and keeps the block', (_name, relay) => {
    const read = groupAvailabilityFromCatalog(block(relay === undefined ? {} : { relay }));
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('relay');
  });
});

describe('#5640 D2 hand-off (voice-group-v1 §21): voice.group.offer, and the catalog\'s relay and offerFloor', () => {
  const o = (extra: Record<string, unknown>) => parseRemoteVoiceEvent('voice.group.offer', { sessionId: 's1', delegationId: 'd1', ...extra });

  it('reads ids and a whole, non-negative count only; extra fields are dropped', () => {
    expect(o({ voiceAt: 0 })).toEqual({ type: 'voice.group.offer', sessionId: 's1', delegationId: 'd1', voiceAt: 0 });
    expect(o({ voiceAt: 37, words: 'never kept' })).toEqual({ type: 'voice.group.offer', sessionId: 's1', delegationId: 'd1', voiceAt: 37 });
  });

  it.each([[-1], [1.5], ['3'], [null], [undefined], [Number.MAX_SAFE_INTEGER + 1]])('is no offer with voiceAt %s', (voiceAt) => {
    expect(o({ voiceAt })).toBeNull();
  });

  it('is no offer with a bad delegation id', () => {
    expect(parseRemoteVoiceEvent('voice.group.offer', { sessionId: 's1', delegationId: 'a b', voiceAt: 1 })).toBeNull();
  });

  const block = (extra: Record<string, unknown> = {}) => ({ availability: { group: {
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'GPT-Live Inc.',
    voice: 'v', voiceLabel: 'V', activePerMin: null, requiresDataChannel: false, ...extra,
  } } });

  it('keeps relay and offerFloor when exactly true, and drops them otherwise', () => {
    expect(groupAvailabilityFromCatalog(block({ relay: true, offerFloor: true }))).toMatchObject({ relay: true, offerFloor: true });
    const read = groupAvailabilityFromCatalog(block({ relay: 'yes', offerFloor: 1 }));
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('relay');
    expect(read).not.toHaveProperty('offerFloor');
  });
});
