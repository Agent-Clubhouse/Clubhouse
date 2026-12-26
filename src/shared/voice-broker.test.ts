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
  it('maps each refusal code to its HTTP status and fixed non-empty message', () => {
    const expectedStatus: Record<VoiceBrokerRefusalCode, number> = {
      voice_off: 409,
      key_missing: 409,
      disclosure_required: 412,
      busy: 409,
      rate_limited: 429,
      not_paired: 401,
      session_gone: 410,
      renegotiate_unsupported: 501,
      resume_refused: 409,
      not_allowed: 403,
      bad_request: 400,
      replayed: 409,
      dispatcher_off: 409,
      failed: 502,
      provider_unsupported_for_paired_calls: 409,
      cursor_expired: 410,
      group_calls_off: 409,
    };

    expect(VOICE_BROKER_REFUSAL_CODES).toHaveLength(Object.keys(expectedStatus).length);
    for (const code of VOICE_BROKER_REFUSAL_CODES) {
      const result = voiceBrokerRefusal(code);
      expect(result.status).toBe(expectedStatus[code]);
      expect(result.body.code).toBe(code);
      expect(result.body.message).toBe(VOICE_BROKER_REFUSAL_TEXT[code]);
      expect(result.body.message.length).toBeGreaterThan(0);
    }
  });

  it('includes optional retryAfter (including 0) and reason only when defined', () => {
    const plain = voiceBrokerRefusal('rate_limited');
    expect('retryAfter' in plain.body).toBe(false);
    expect('reason' in plain.body).toBe(false);

    const explicitUndef = voiceBrokerRefusal('rate_limited', { retryAfter: undefined, reason: undefined });
    expect('retryAfter' in explicitUndef.body).toBe(false);
    expect('reason' in explicitUndef.body).toBe(false);

    const withZeroRetry = voiceBrokerRefusal('rate_limited', { retryAfter: 0 });
    expect(withZeroRetry.body.retryAfter).toBe(0);
    expect('reason' in withZeroRetry.body).toBe(false);

    const withBoth = voiceBrokerRefusal('resume_refused', { retryAfter: 30, reason: 'chain_cap' });
    expect(withBoth.body.retryAfter).toBe(30);
    expect(withBoth.body.reason).toBe('chain_cap');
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
