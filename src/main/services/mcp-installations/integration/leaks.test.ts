import { describe, expect, it, vi } from 'vitest';
import { CaptureSinks } from './capture-sinks';
import { fixture, memoryStore } from './synthetic-provider';
import { SyntheticService } from './synthetic-service';

describe('controlled output captures', () => {
  it('detects plain, encoded, binary and diagnostic canaries without reporting values', () => {
    const sinks = new CaptureSinks();
    const marker = 'synthetic+/=credential';
    sinks.mark(marker);
    sinks.record('raw', { nested: [marker] });
    sinks.record('encoded', encodeURIComponent(marker));
    sinks.record('binary', new TextEncoder().encode(marker));
    sinks.record('nested', { parts: [{ data: Buffer.from(marker) }] });
    sinks.record('error', new Error(Buffer.from(marker).toString('base64url')));
    expect(sinks.leaks()).toEqual(['raw', 'encoded', 'binary', 'nested', 'error']);
  });

  it.each(['exception', 'stream', 'frame'] as const)('contains a service %s carrying the access value', async fault => {
    const service = new SyntheticService();
    const { sinks } = service;
    const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(method =>
      vi.spyOn(console, method).mockImplementation((...args) => sinks.record('console', args)));
    try {
      const { a, b, start, stores } = await fixture(false, head => {
        const store = memoryStore(head);
        return { ...store, savePending(value) {
          store.savePending(value);
          if (value && store.hasPending()) sinks.record('pending', value);
        } };
      }, service);
      const first = start(a);
      const second = start(b);
      await Promise.all([first.opened, second.opened]);
      expect(await first.invoke(1)).toBe(true);
      expect(await second.invoke(2)).toBe(true);
      expect(await a.refresh()).toBe('updated');
      expect(stores.get(a).hasPending()).toBe(false);
      service.fault = fault;
      expect(await second.invoke(3)).toBe(false);
      expect(service.injections).toEqual([fault]);
      sinks.record('second session', [second.results, second.published, await b.verify(), stores.get(b).snapshot()]);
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
      'pending', 'launch options', 'tool', 'server', 'query', 'environment', 'hook', 'decision', 'result', 'transcript', 'second session', 'status', 'slots', 'revocation',
    ]));
    expect(sinks.leaks()).toEqual([]);
  });
});
