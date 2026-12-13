import { describe, expect, it, vi } from 'vitest';
import { CaptureSinks } from './capture-sinks';
import { fixture } from './synthetic-provider';

describe('controlled output captures', () => {
  it('detects plain, encoded, binary and diagnostic canaries without reporting values', () => {
    const sinks = new CaptureSinks();
    const marker = 'synthetic+/=credential';
    sinks.mark(marker);
    sinks.record('raw', { nested: [marker] });
    sinks.record('encoded', encodeURIComponent(marker));
    sinks.record('binary', new TextEncoder().encode(marker));
    sinks.record('error', new Error(Buffer.from(marker).toString('base64url')));
    expect(sinks.leaks()).toEqual(['raw', 'encoded', 'binary', 'error']);
  });

  it.each(['exception', 'frame'] as const)('contains a service %s carrying the access value', async fault => {
    const { a, b, service, start, stores } = await fixture();
    const { sinks } = service;
    const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(method =>
      vi.spyOn(console, method).mockImplementation((...args) => sinks.record('console', args)));
    try {
      const first = start(a);
      const second = start(b);
      await Promise.all([first.opened, second.opened]);
      expect(await first.invoke(1)).toBe(true);
      service.fault = fault;
      expect(await second.invoke(1)).toBe(false);
      sinks.record('status', await a.verify());
      sinks.record('slots', stores.get(a).snapshot());
      a.deny();
      const result = await a.revoke();
      expect(result.revocation).toBe('confirmed');
      sinks.record('revocation', result);
      second.close();
      await Promise.all([first.done, second.done]);
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
    expect(sinks.observed).toEqual(expect.arrayContaining([
      'tool', 'server', 'query', 'environment', 'hook', 'decision', 'result', 'transcript', 'status', 'slots', 'revocation',
    ]));
    expect(sinks.leaks()).toEqual([]);
  });
});
