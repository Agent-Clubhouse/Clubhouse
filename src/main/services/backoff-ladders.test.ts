import { describe, expect, it, vi } from 'vitest';
import { backoff } from './timing';
import {
  RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER, UNKNOWN_PEER_PROBE_MS,
  NETWORK_REDIAL_BASE_MS, NETWORK_REDIAL_MAX_MS, NETWORK_REDIAL_JITTER,
  UPDATE_RETRY_COUNT, UPDATE_RETRY_BASE_MS, UPDATE_RETRY_CAP_MS,
  DELIVERY_RETRY_BASE_MS, DELIVERY_RETRY_MAX_MS, DELIVERY_RETRY_MAX_ATTEMPT,
  REVOCATION_RETRY_BASE_SECONDS, REVOCATION_RETRY_CAP_SECONDS, REVOCATION_RETRY_MAX_ATTEMPT,
} from './backoff-constants';

// Construct before spies, just as the services do at module initialization.
const reconnect = backoff(RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER);
const redial = backoff(NETWORK_REDIAL_BASE_MS, NETWORK_REDIAL_MAX_MS, NETWORK_REDIAL_JITTER);

describe('service backoff policies', () => {
  it('pins reconnect, redial and slow probe policy values', () => {
    expect([RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER]).toEqual([1_000, 30_000, 0.5]);
    expect([NETWORK_REDIAL_BASE_MS, NETWORK_REDIAL_MAX_MS, NETWORK_REDIAL_JITTER]).toEqual([1_000, 30_000, 0.5]);
    expect(UNKNOWN_PEER_PROBE_MS).toBe(600_000);
  });

  it.each([reconnect, redial])('preserves rounding, capped jitter and late RNG spies', (delay) => {
    const random = vi.spyOn(Math, 'random');
    try {
      for (const sample of [0, 0.123456, 0.5, 0.999999, 1]) {
        random.mockReturnValue(sample);
        for (const attempt of [0, 1, 2, 4, 5, 6, 1024]) {
          const previous = Math.min(30_000, Math.round(Math.min(1_000 * 2 ** attempt, 30_000) * (0.5 + sample)));
          expect(Math.round(delay(attempt))).toBe(previous);
        }
      }
      expect(random).toHaveBeenCalledTimes(35);
    } finally { random.mockRestore(); }
  });

  it('preserves the one-based revocation curve including attempt zero', () => {
    expect([REVOCATION_RETRY_BASE_SECONDS, REVOCATION_RETRY_CAP_SECONDS, REVOCATION_RETRY_MAX_ATTEMPT]).toEqual([30, 86400, 12]);
    const delay = backoff(REVOCATION_RETRY_BASE_SECONDS, REVOCATION_RETRY_CAP_SECONDS);
    for (const attempt of [0, 1, 2, 11, 12, 13]) {
      expect(delay(Math.min(REVOCATION_RETRY_MAX_ATTEMPT, attempt))).toBe(Math.min(86400, 60 * 2 ** Math.min(11, attempt - 1)));
    }
  });

  it('pins update retry values and its zero-based curve', () => {
    expect(UPDATE_RETRY_COUNT).toBe(3);
    expect(UPDATE_RETRY_BASE_MS).toBe(5_000);
    expect(UPDATE_RETRY_CAP_MS).toBe(Number.MAX_VALUE);
    const delay = backoff(UPDATE_RETRY_BASE_MS, UPDATE_RETRY_CAP_MS);
    expect([0, 1, 2].map(delay)).toEqual([5_000, 10_000, 20_000]);
  });

  it('pins delivery retry values and its capped curve', () => {
    expect([DELIVERY_RETRY_BASE_MS, DELIVERY_RETRY_MAX_MS, DELIVERY_RETRY_MAX_ATTEMPT]).toEqual([60_000, 3_600_000, 6]);
    const delay = backoff(DELIVERY_RETRY_BASE_MS, DELIVERY_RETRY_MAX_MS);
    expect([0, 1, 5, 6, 7].map(attempt => delay(Math.min(attempt, DELIVERY_RETRY_MAX_ATTEMPT))))
      .toEqual([60_000, 120_000, 1_920_000, 3_600_000, 3_600_000]);
  });
});
