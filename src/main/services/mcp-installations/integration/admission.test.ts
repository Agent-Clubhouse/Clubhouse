import { describe, expect, it } from 'vitest';
import { fixture } from './synthetic-provider';

describe('host fences with a simulated provider', () => {
  it('keeps a disabled route out of provider construction', async () => {
    const { a, start, service } = await fixture();
    expect(() => start(a, false)).toThrow();
    expect(service.sinks.observed).toEqual([]);
  });

  it.each(['failed', 'expired'] as const)('rejects a %s probe before opening or constructing an SDK query', async fault => {
    const { a, start, service, observations } = await fixture();
    expect(() => start(a, true, fault)).toThrow();
    expect(observations).toEqual(['probe']);
    expect(service.sinks.observed).toEqual([]);
    const live = start(a);
    await live.opened;
    expect(observations.slice(1, 5)).toEqual(['probe', 'probe', 'open', 'matched']);
    expect(service.sinks.observed).toContain('query');
    live.close();
    await live.done;
  });

  it('refuses a substituted entry at admission under the same launch and session', async () => {
    const { a, start, observations, service } = await fixture();
    expect(() => start(a, true, 'substituted')).toThrow();
    expect(observations).toEqual(['probe', 'probe', 'open', 'substitution']);
    expect(service.sinks.observed).toEqual(['launch options']);
    expect(service.dispatches).toHaveLength(0);
  });

  it('rejects an alias collision and filters inventory to the admitted launch', async () => {
    const { a, b, start, service } = await fixture();
    expect(() => start(a, true, 'collision')).toThrow();
    expect(service.sinks.observed).toEqual([]);
    const query = start(a);
    await query.opened;
    const names = ['mcp__example__lookup', 'mcp__example__unreviewed'];
    expect(query.inventory(query.session, names)).toEqual([names[0]]);
    const other = start(b);
    await other.opened;
    expect(query.inventory(other.session, names)).toEqual([]);
    other.close();
    await other.done;
    query.close();
    await query.done;
    expect(() => query.inventory(query.session, names)).toThrow();
  });

  it('rejects a delayed dispatch when refresh changed only the sealed credential', async () => {
    const { a, service, start, hold } = await fixture();
    const query = start(a);
    await query.opened;
    const gate = hold(a, 'dispatch');
    const pending = query.invoke(1);
    await gate.entered;
    expect(await a.refresh()).toBe('updated');
    expect((await a.verify()).identity).toBe('match');
    gate.resume();
    expect(await pending).toBe(false);
    expect(service.dispatches).toHaveLength(0);
    expect(await query.invoke(2)).toBe(true);
    query.close();
    await query.done;
  });

  for (const stage of ['dispatch', 'publication'] as const) {
    it('allows a live continuation before ' + stage, async () => {
      const { a, start, hold, service } = await fixture();
      const query = start(a);
      await query.opened;
      const gate = hold(a, stage);
      const result = query.invoke(1);
      await gate.entered;
      expect(service.dispatches.length).toBe(stage === 'dispatch' ? 0 : 1);
      gate.resume();
      expect(await result).toBe(true);
      expect(query.results).toEqual([{ isError: false, content: [{ type: 'text', text: 'Completed' }] }]);
      expect(query.attempts).toEqual([query.frame]);
      expect(query.published.slice(1)).toEqual([query.frame]);
      expect(service.effects).toEqual([a.target.agentRef]);
      query.close();
      await query.done;
    });

    it.each(['retire', 'revoke', 'replace', 'restart', 'shutdown'])(
      '%s while held before ' + stage + ' fences the resumed handler and late transcript',
      async change => {
        const { a, b, service, start, hold, resumed, released, shutdown } = await fixture();
        const query = start(a);
        const other = start(b);
        await Promise.all([query.opened, other.opened]);
        const gate = hold(a, stage);
        const result = query.invoke(1);
        await gate.entered;
        const before = stage === 'dispatch' ? [] : [a.target.serviceId];
        expect(service.dispatches).toEqual(before);
        expect(await other.invoke(1)).toBe(true);
        let replacement: ReturnType<typeof start> | undefined;
        if (change === 'replace') {
          const generation = a.state.generation;
          expect(await a.connect()).toBe('connected');
          expect(a.state.generation).toBeGreaterThan(generation);
          expect((await a.verify()).identity).toBe('match');
          replacement = start(a);
          await replacement.opened;
        } else if (change === 'revoke') {
          a.deny();
          expect((await a.revoke()).revocation).toBe('confirmed');
        } else if (change === 'retire') a.deny('retire');
        else if (change === 'restart') a.restart();
        else shutdown();
        gate.resume();
        expect(await result).toBe(false);
        await query.done;
        // Cancellation may finish the waiter first. Drain the independently resumed work too.
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(resumed).toEqual([a.target.serviceId]);
        expect(released).toContain(a.target.serviceId);
        expect(service.dispatches).toEqual([...before, b.target.serviceId]);
        expect(service.effects).toEqual(stage === 'dispatch'
          ? [b.target.agentRef] : [a.target.agentRef, b.target.agentRef]);
        expect(query.results).toEqual([{ isError: true, content: [{ type: 'text', text: 'Unavailable' }] }]);
        expect(query.attempts).toEqual([query.frame, query.frame]);
        expect(query.published.slice(1)).toEqual([query.frame]);
        expect(other.published.slice(1)).toEqual([other.frame]);
        if (replacement) {
          expect(replacement.attempts).toEqual([replacement.frame]);
          expect(replacement.results).toEqual([]);
          expect(replacement.published.slice(1)).toEqual([replacement.frame]);
          expect(await replacement.invoke(1)).toBe(true);
          replacement.close();
          await replacement.done;
        }
        other.close();
        await other.done;
      },
    );
  }
});
