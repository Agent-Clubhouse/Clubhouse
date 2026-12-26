import { describe, expect, it } from 'vitest';
import { VOICE_OFFER_MAX_CHARS } from './voice';
import {
  isVoiceBrokerHeartbeat,
  VOICE_BROKER_CAPABILITIES,
  VOICE_BROKER_CARD_KINDS,
  VOICE_BROKER_CLIENT_SESSION_ID,
  VOICE_BROKER_CURSOR_MAX_CHARS,
  VOICE_BROKER_CURSOR_TTL_MS,
  VOICE_BROKER_DELTA_MAX_CHARS,
  VOICE_BROKER_END_REASONS,
  VOICE_BROKER_HEARTBEAT_MS,
  VOICE_BROKER_HEARTBEAT_SEQ_MAX,
  VOICE_BROKER_NO_LIFETIME_S,
  VOICE_BROKER_OFFER_MAX_CHARS,
  VOICE_BROKER_PAGE_MAX_BYTES,
  VOICE_BROKER_PAGE_MAX_TURNS,
  VOICE_BROKER_REFUSAL_CODES,
  VOICE_BROKER_REFUSAL_TEXT,
  VOICE_BROKER_RESUME_REASONS,
  VOICE_BROKER_SESSION_ID,
  VOICE_BROKER_SILENCE_MS,
  VOICE_BROKER_SUMMARY_MAX_CHARS,
  VOICE_BROKER_TURN_MAX_CHARS,
  VOICE_BROKER_UNAVAILABLE_REASONS,
  VOICE_BROKER_UNCONFIRMED_REPLACE_MS,
  VOICE_BROKER_UNCONFIRMED_SILENCE_MS,
  voiceBrokerRefusal,
  type VoiceBrokerRefusalCode,
} from './voice-broker';

const VALID_SESSION_ID = 'vb_0123456789abcdef0123456789abcdef';

describe('voice-broker wire constants and regexes', () => {
  it('matches desktop offer limit and wire timing/pagination bounds', () => {
    expect(VOICE_BROKER_OFFER_MAX_CHARS).toBe(VOICE_OFFER_MAX_CHARS);
    expect(VOICE_BROKER_UNCONFIRMED_REPLACE_MS).toBe(5_000);
    expect(VOICE_BROKER_UNCONFIRMED_SILENCE_MS).toBe(25_000);
    expect(VOICE_BROKER_DELTA_MAX_CHARS).toBe(4_000);
    expect(VOICE_BROKER_PAGE_MAX_TURNS).toBe(200);
    expect(VOICE_BROKER_PAGE_MAX_BYTES).toBe(64 * 1024);
    expect(VOICE_BROKER_TURN_MAX_CHARS).toBe(4_000);
    expect(VOICE_BROKER_SUMMARY_MAX_CHARS).toBe(8_000);
    expect(VOICE_BROKER_CURSOR_TTL_MS).toBe(10 * 60_000);
    expect(VOICE_BROKER_CURSOR_MAX_CHARS).toBe(512);
    expect(VOICE_BROKER_HEARTBEAT_MS).toBe(15_000);
    expect(VOICE_BROKER_SILENCE_MS).toBe(60_000);
    expect(VOICE_BROKER_NO_LIFETIME_S).toBe(30 * 24 * 60 * 60);
    expect(VOICE_BROKER_HEARTBEAT_SEQ_MAX).toBe(2_147_483_647);
  });

  it('validates clientSessionId bounds (16-64 URL-safe chars, strictly anchored)', () => {
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test('a'.repeat(16))).toBe(true);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test('A9_-'.repeat(16))).toBe(true);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test('a'.repeat(15))).toBe(false);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test('a'.repeat(65))).toBe(false);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test('invalid.char.12345')).toBe(false);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test(` ${'a'.repeat(16)}`)).toBe(false);
    expect(VOICE_BROKER_CLIENT_SESSION_ID.test(`${'a'.repeat(16)}\n`)).toBe(false);
  });

  it('validates broker sessionId format (strictly anchored vb_ + 32 lowercase hex)', () => {
    expect(VOICE_BROKER_SESSION_ID.test(VALID_SESSION_ID)).toBe(true);
    expect(VOICE_BROKER_SESSION_ID.test('vb_' + 'a'.repeat(31))).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test('vb_' + 'a'.repeat(33))).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test('vb_' + 'A'.repeat(32))).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test('vb_' + 'g'.repeat(32))).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test('vb-' + 'a'.repeat(32))).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test(`prefix_${VALID_SESSION_ID}`)).toBe(false);
    expect(VOICE_BROKER_SESSION_ID.test(`${VALID_SESSION_ID}_suffix`)).toBe(false);
  });

  it('exports the expected contract vocabularies and freezes fixed refusal text', () => {
    expect(Object.isFrozen(VOICE_BROKER_REFUSAL_TEXT)).toBe(true);
    expect(VOICE_BROKER_CAPABILITIES).toEqual(['provider_reason', 'replace_own', 'group_call']);
    expect(VOICE_BROKER_RESUME_REASONS).toEqual(['expired', 'already_resumed', 'chain_cap']);
    expect(VOICE_BROKER_END_REASONS).toEqual(['hangup', 'lifetime_cap', 'revoked', 'provider_error', 'replaced']);
    expect(VOICE_BROKER_CARD_KINDS).toEqual([
      'chat_permission', 'chat_question', 'grant', 'permission', 'helper_start', 'helper_dispose',
    ]);
    expect(VOICE_BROKER_UNAVAILABLE_REASONS).toEqual([
      'voice_off', 'calls_from_devices_off', 'key_missing', 'dispatcher_off',
      'not_allowed', 'provider_unsupported_for_paired_calls',
    ]);
  });
});

describe('voiceBrokerRefusal', () => {
  it('maps each refusal code to its HTTP status and independently pinned fixed text', () => {
    const expectedContract: Record<VoiceBrokerRefusalCode, { status: number; message: string }> = {
      voice_off: { status: 409, message: 'Voice is turned off on this computer.' },
      key_missing: { status: 409, message: 'This computer has no voice key set.' },
      disclosure_required: { status: 412, message: 'Read and accept how voice works before starting it.' },
      busy: { status: 409, message: 'Voice is already on.' },
      rate_limited: { status: 429, message: 'Too many voice starts. Wait a minute and try again.' },
      not_paired: { status: 401, message: 'This device is not paired with this computer.' },
      session_gone: { status: 410, message: 'That voice session is no longer on.' },
      renegotiate_unsupported: { status: 501, message: 'This voice service cannot switch networks mid-call. Start the call again.' },
      resume_refused: { status: 409, message: 'That voice call cannot be picked up again. Start a new call.' },
      not_allowed: { status: 403, message: 'This device is not allowed to use voice on this computer.' },
      bad_request: { status: 400, message: 'The voice request was not valid.' },
      replayed: { status: 409, message: 'That voice start was already used.' },
      dispatcher_off: { status: 409, message: 'Turn on the Dispatcher on this computer to talk with it.' },
      failed: { status: 502, message: "Voice couldn't start." },
      provider_unsupported_for_paired_calls: {
        status: 409,
        message: "This computer's voice provider can't take calls from other devices.",
      },
      cursor_expired: { status: 410, message: 'That transcript page expired. Read the transcript again from the start.' },
      group_calls_off: { status: 409, message: 'Group calls are turned off on this computer.' },
    };

    expect(VOICE_BROKER_REFUSAL_CODES).toHaveLength(Object.keys(expectedContract).length);
    for (const code of VOICE_BROKER_REFUSAL_CODES) {
      const result = voiceBrokerRefusal(code);
      expect(result).toEqual({
        status: expectedContract[code].status,
        body: {
          code,
          message: expectedContract[code].message,
        },
      });
      expect(VOICE_BROKER_REFUSAL_TEXT[code]).toBe(expectedContract[code].message);
    }
  });

  it('includes optional retryAfter (including 0) and reason only when defined, and strips extra unknown fields', () => {
    const plain = voiceBrokerRefusal('rate_limited');
    expect(plain.body).toEqual({
      code: 'rate_limited',
      message: 'Too many voice starts. Wait a minute and try again.',
    });
    expect('retryAfter' in plain.body).toBe(false);
    expect('reason' in plain.body).toBe(false);

    const explicitUndef = voiceBrokerRefusal('rate_limited', { retryAfter: undefined, reason: undefined });
    expect('retryAfter' in explicitUndef.body).toBe(false);
    expect('reason' in explicitUndef.body).toBe(false);

    const withZeroRetry = voiceBrokerRefusal('rate_limited', { retryAfter: 0 });
    expect(withZeroRetry.body).toEqual({
      code: 'rate_limited',
      message: 'Too many voice starts. Wait a minute and try again.',
      retryAfter: 0,
    });
    expect('reason' in withZeroRetry.body).toBe(false);

    // Extra unknown fields (e.g. leaked provider error text or SDP) must never be forwarded onto the wire body
    const extraWithSentinel = {
      retryAfter: 30,
      reason: 'chain_cap' as const,
      providerError: 'raw upstream secret',
      sdp: 'v=0',
    } as Parameters<typeof voiceBrokerRefusal>[1];
    const withBoth = voiceBrokerRefusal('resume_refused', extraWithSentinel);
    expect(withBoth).toEqual({
      status: 409,
      body: {
        code: 'resume_refused',
        message: 'That voice call cannot be picked up again. Start a new call.',
        retryAfter: 30,
        reason: 'chain_cap',
      },
    });
    expect(Object.keys(withBoth.body).sort()).toEqual(['code', 'message', 'reason', 'retryAfter']);
  });
});

describe('isVoiceBrokerHeartbeat', () => {
  it('accepts valid heartbeat frames with omitted, undefined, or true playbackDrained', () => {
    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: 1,
    })).toBe(true);

    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: 2,
      playbackDrained: undefined,
    })).toBe(true);

    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: VOICE_BROKER_HEARTBEAT_SEQ_MAX,
      playbackDrained: true,
    })).toBe(true);
  });

  it('rejects malformed frames, out-of-range seq, invalid playbackDrained, and extra keys', () => {
    expect(isVoiceBrokerHeartbeat(null)).toBe(false);
    expect(isVoiceBrokerHeartbeat([])).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'other', sessionId: VALID_SESSION_ID, seq: 1 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: `x${VALID_SESSION_ID}`, seq: 1 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: 'vb_' + 'g'.repeat(32), seq: 1 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: VALID_SESSION_ID, seq: 0 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: VALID_SESSION_ID, seq: -1 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: VALID_SESSION_ID, seq: 1.5 })).toBe(false);
    expect(isVoiceBrokerHeartbeat({ type: 'voice.heartbeat', sessionId: VALID_SESSION_ID, seq: '1' })).toBe(false);
    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: VOICE_BROKER_HEARTBEAT_SEQ_MAX + 1,
    })).toBe(false);
    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: 1,
      playbackDrained: false,
    })).toBe(false);
    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: 1,
      playbackDrained: null,
    })).toBe(false);
    expect(isVoiceBrokerHeartbeat({
      type: 'voice.heartbeat',
      sessionId: VALID_SESSION_ID,
      seq: 1,
      extra: 'nope',
    })).toBe(false);
  });
});
