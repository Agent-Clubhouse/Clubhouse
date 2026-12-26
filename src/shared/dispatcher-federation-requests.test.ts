import { describe, expect, it } from 'vitest';
import {
  assertFederationDepth, FEDERATED_REQUEST_LIMITS, FederationBackpressure, FederationRefusal,
  federationRefusalText, nextFederationDepth,
} from './dispatcher-federation-requests';

describe('federated requests', () => {
  it('fixes the queue, rate, seven-day lifetime and record limits', () => {
    expect(FEDERATED_REQUEST_LIMITS).toStrictEqual({ queued: 30, perMinute: 20, ttl: 604_800_000, records: 1000 });
    expect(Object.isFrozen(FEDERATED_REQUEST_LIMITS)).toBe(true);
  });

  it('reports a refusal without inventing a retry delay', () => {
    const refusal = new FederationRefusal('queue_full', 'No room');
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.code).toBe('queue_full');
    expect(refusal.message).toBe('No room');
    expect(refusal.retryAfterMs).toBeUndefined();
    const details = { code: 'queue_full', message: 'No room' };
    expect(refusal.details()).toStrictEqual(details);
    expect(JSON.parse(federationRefusalText(refusal))).toStrictEqual({ error: details });
  });

  it.each([0, 1250])('includes backpressure even with a retry delay of %i ms', retryAfterMs => {
    const refusal = new FederationBackpressure('rate_limited', 'Wait for "studio"', retryAfterMs);
    expect(refusal).toBeInstanceOf(FederationRefusal);
    expect(refusal.retryAfterMs).toBe(retryAfterMs);
    const details = { code: 'rate_limited', message: 'Wait for "studio"', retryAfterMs };
    expect(refusal.details()).toStrictEqual(details);
    expect(JSON.parse(federationRefusalText(refusal))).toStrictEqual({ error: details });
  });

  it('uses plain error text for everything except protocol refusals', () => {
    expect(federationRefusalText(new Error('Host offline'))).toBe('Host offline');
    expect(federationRefusalText('cancelled')).toBe('cancelled');
    expect(federationRefusalText({ code: 'queue_full', message: 'No room' })).toBe('[object Object]');
    expect(federationRefusalText(null)).toBe('null');
  });
});

describe('federation tracing depth', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const refusal = (message: string) => expect.objectContaining({
    constructor: FederationRefusal, code: 'depth_unrepresentable', message,
  });

  it('accepts both bounds and advances by exactly one when representable', () => {
    expect(() => assertFederationDepth(0)).not.toThrow();
    expect(() => assertFederationDepth(max)).not.toThrow();
    expect(nextFederationDepth(0)).toBe(1);
    expect(nextFederationDepth(max - 1)).toBe(max);
    expect(() => nextFederationDepth(max)).toThrow(refusal('The next causal tracing depth cannot be represented safely.'));
  });

  it.each([-1, 1.5, NaN, Infinity, max + 1])('refuses invalid input %s before incrementing', depth => {
    const invalid = refusal('The causal tracing depth cannot be represented safely.');
    expect(() => assertFederationDepth(depth)).toThrow(invalid);
    expect(() => nextFederationDepth(depth)).toThrow(invalid);
  });
});
