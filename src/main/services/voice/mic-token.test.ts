import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetMicTokensForTesting,
  grantMicToken,
  hasMicToken,
  lastMicDecision,
  MIC_TOKEN_TTL_MS,
  noteMicDecision,
  revokeMicToken,
} from './mic-token';

let now: number;

beforeEach(() => {
  now = 750;
  _resetMicTokensForTesting(() => now);
});

afterEach(() => {
  vi.useRealTimers();
  _resetMicTokensForTesting();
});

describe('window identity and decisions', () => {
  it('remembers the latest answer per window until that window prepares again', () => {
    expect(lastMicDecision(1)).toBe('none');
    noteMicDecision(1, true);
    expect(lastMicDecision(1)).toBe('granted');
    noteMicDecision(1, false);
    noteMicDecision(2, true);
    expect(lastMicDecision(1)).toBe('refused');
    expect(lastMicDecision(2)).toBe('granted');
    expect(hasMicToken(1, false)).toBe(false);

    grantMicToken(1);
    expect(lastMicDecision(1)).toBe('none');
    expect(lastMicDecision(2)).toBe('granted');
    expect(hasMicToken(2, false)).toBe(false);
  });

  it.each([1.5, NaN, Infinity])('ignores decisions and grants for %s without reading the clock', id => {
    const clock = vi.fn(() => now);
    _resetMicTokensForTesting(clock);
    noteMicDecision(id, true);
    expect(lastMicDecision(id)).toBe('none');
    grantMicToken(id);
    expect(hasMicToken(id, false)).toBe(false);
    expect(clock).not.toHaveBeenCalled();
  });

  it('does not coerce a string to the corresponding window ID', () => {
    grantMicToken(1);
    noteMicDecision('1', true);
    expect(lastMicDecision(1)).toBe('none');
    expect(hasMicToken('1', true)).toBe(false);
    expect(hasMicToken(1, true)).toBe(true);
  });
});

describe('one-time microphone permission', () => {
  it('allows repeated checks and only one consumption per window', () => {
    grantMicToken(1);
    grantMicToken(2);
    expect(hasMicToken(1, false)).toBe(true);
    expect(hasMicToken(1, false)).toBe(true);
    expect(hasMicToken(1, true)).toBe(true);
    expect(hasMicToken(1, true)).toBe(false);
    expect(hasMicToken(2, true)).toBe(true);
  });

  it('expires exactly 30 seconds after preparation and drops the expired token', () => {
    expect(MIC_TOKEN_TTL_MS).toBe(30_000);
    grantMicToken(1);
    now += 29_999;
    expect(hasMicToken(1, false)).toBe(true);
    grantMicToken(2);
    now += 1;
    expect(hasMicToken(1, false)).toBe(false);
    expect(hasMicToken(2, false)).toBe(true);
    // Rewind only the test clock to distinguish deletion from a stale timestamp.
    now -= 1;
    expect(hasMicToken(1, false)).toBe(false);
  });

  it('renews only the prepared window and denies a first check after expiry', () => {
    grantMicToken(1);
    grantMicToken(2);
    now += 10_000;
    grantMicToken(2);
    now += 20_001;
    expect(hasMicToken(1, true)).toBe(false);
    expect(hasMicToken(2, true)).toBe(true);
  });

  it('revokes both the permission and the answer for only the departing window', () => {
    grantMicToken(1);
    grantMicToken(2);
    noteMicDecision(1, true);
    noteMicDecision(2, false);
    revokeMicToken(1);
    expect(hasMicToken(1, false)).toBe(false);
    expect(lastMicDecision(1)).toBe('none');
    expect(hasMicToken(2, false)).toBe(true);
    expect(lastMicDecision(2)).toBe('refused');
  });

  it('resets both maps and restores the default performance clock', () => {
    grantMicToken(1);
    noteMicDecision(2, true);
    vi.useFakeTimers({ toFake: ['performance'] });
    _resetMicTokensForTesting();
    expect(hasMicToken(1, false)).toBe(false);
    expect(lastMicDecision(2)).toBe('none');
    grantMicToken(3);
    vi.advanceTimersByTime(29_999);
    expect(hasMicToken(3, false)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(hasMicToken(3, false)).toBe(false);
  });
});
