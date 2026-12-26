import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_CAPS, SessionCaps, type CappedSignal } from './caps';

describe('SessionCaps', () => {
  it('defaults to 50,000 traces and 10,000 logs per session', () => {
    expect(DEFAULT_SESSION_CAPS).toStrictEqual({ traces: 50_000, logs: 10_000 });
  });

  it.each([
    ['traces', 50_000],
    ['logs', 10_000],
  ] as const)('accepts exactly the default quota of %s without a callback', (signal, limit) => {
    const caps = new SessionCaps();
    expect(caps.count(signal)).toBe(0);
    expect(caps.dropped(signal)).toBe(0);

    let accepted = 0;
    while (accepted < limit && caps.tryAcquire(signal) === true) accepted++;
    expect(accepted).toBe(limit);
    expect(caps.count(signal)).toBe(limit);
    expect(caps.dropped(signal)).toBe(0);
    expect(caps.tryAcquire(signal)).toBe(false);
    expect(caps.count(signal)).toBe(limit);
    expect(caps.dropped(signal)).toBe(1);
  });

  it('tracks accepted and dropped signals independently and reports each refusal in order', () => {
    const drops: CappedSignal[] = [];
    const caps = new SessionCaps({ traces: 2, logs: 1 }, (signal) => drops.push(signal));

    expect(caps.tryAcquire('traces')).toBe(true);
    expect(caps.tryAcquire('logs')).toBe(true);
    expect(drops).toEqual([]);

    expect(caps.tryAcquire('logs')).toBe(false);
    expect(drops).toEqual(['logs']);
    expect(caps.dropped('logs')).toBe(1);
    expect(caps.dropped('traces')).toBe(0);
    expect(caps.tryAcquire('traces')).toBe(true);
    expect(drops).toEqual(['logs']);

    expect(caps.tryAcquire('traces')).toBe(false);
    expect(caps.tryAcquire('logs')).toBe(false);
    expect(drops).toEqual(['logs', 'traces', 'logs']);
    expect(caps.count('traces')).toBe(2);
    expect(caps.count('logs')).toBe(1);
    expect(caps.dropped('traces')).toBe(1);
    expect(caps.dropped('logs')).toBe(2);
  });

  it('rejects every attempt at zero limits without consuming any slots', () => {
    const caps = new SessionCaps({ traces: 0, logs: 0 });
    for (const signal of ['traces', 'logs'] as const) {
      expect(caps.tryAcquire(signal)).toBe(false);
      expect(caps.tryAcquire(signal)).toBe(false);
      expect(caps.count(signal)).toBe(0);
      expect(caps.dropped(signal)).toBe(2);
    }
  });

  it('refuses a signal when usage already exceeds its limit', () => {
    const caps = new SessionCaps({ traces: -1, logs: 1 });
    expect(caps.tryAcquire('traces')).toBe(false);
    expect(caps.count('traces')).toBe(0);
    expect(caps.dropped('traces')).toBe(1);
    expect(caps.tryAcquire('logs')).toBe(true);
  });

  it('does not carry usage or drops over to another session', () => {
    const limits = { traces: 1, logs: 1 };
    const first = new SessionCaps(limits);
    const second = new SessionCaps(limits);
    expect(first.tryAcquire('logs')).toBe(true);
    expect(first.tryAcquire('logs')).toBe(false);
    expect(second.count('logs')).toBe(0);
    expect(second.dropped('logs')).toBe(0);
    expect(second.tryAcquire('logs')).toBe(true);
  });
});
