import { describe, expect, it, vi } from 'vitest';
import { type PinnedInstallation, refuse } from './admission';
import { exchange, type BrokerPorts, type Guard, type PreparedCall } from './transport';

const pin = Object.freeze({
  recipient: 'recipient', resource: 'resource', registration: 'registration',
}) as unknown as PinnedInstallation;

function fixture() {
  const signal = new AbortController().signal;
  const quarantine = vi.fn();
  const access = new Uint8Array([7, 4, 3]);
  const writes: string[] = [];
  const state = {
    reply: (id: string): unknown[] => [{ id, kind: 'progress' }, { id, kind: 'complete' }],
    open: true,
  };
  const call: PreparedCall = {
    recipient: pin.recipient, registration: pin.registration, resource: pin.resource,
    write(request, bytes, _signal, guard) {
      if (bytes[0] !== 7) throw new Error('Missing access');
      guard(() => writes.push(request.method));
      return (async function* () { yield* state.reply(request.id); })();
    },
    close: vi.fn(async () => {}),
  };
  const ports: BrokerPorts = {
    authority: { active: () => true, prepare: async () => call },
    vault: {
      withAccess: vi.fn(async (_pin, _signal, consume) => { consume(access); }),
      use: vi.fn((_pin, consume) => consume(new Uint8Array([7, 4, 3]))),
    },
  };
  const run = () => exchange(ports, pin, 'lookup', signal, effect => {
    if (!state.open) refuse();
    effect?.();
  }, quarantine);
  return { run, ports, call, writes, state, access, quarantine };
}

describe('single-use transport', () => {
  it.each(['match', 'changed', 'fenced'])('reacquires only matching access after signing (%s)', async mode => {
    const f = fixture();
    const fresh = new Uint8Array([7, 4, mode === 'changed' ? 9 : 3]);
    const seen: number[] = [];
    f.ports.vault.use = (_, consume) => {
      if (mode === 'fenced') f.state.open = false;
      consume(fresh);
    };
    f.call.write = (request, first, _signal, guard) => {
      expect([...first]).toEqual([7, 4, 3]);
      return (async function* () {
        await Promise.resolve();
        seen.push(...first);
        guard(bytes => {
          expect(bytes).toBe(fresh);
          expect([...bytes]).toEqual([7, 4, 3]);
          f.writes.push(request.method);
        });
        yield { kind: 'complete', id: request.id };
      })();
    };
    if (mode === 'match') await f.run();
    else await expect(f.run()).rejects.toThrow();
    expect(seen).toEqual([0, 0, 0]);
    expect([...fresh]).toEqual([0, 0, 0]);
    expect(f.writes).toEqual(mode === 'match' ? ['tools/call'] : []);
  });

  it('allows a second handoff only after the first returns and refuses a third', async () => {
    const f = fixture();
    f.call.write = async function* (request, _first, _signal, guard) {
      guard(() => {
        expect(() => guard(() => f.writes.push('nested'))).toThrow();
        f.writes.push('first');
      });
      await Promise.resolve();
      guard(() => f.writes.push('retry'));
      expect(() => guard(() => f.writes.push('third'))).toThrow();
      yield { kind: 'complete', id: request.id };
    };
    await f.run();
    expect(f.writes).toEqual(['first', 'retry']);
    expect(f.ports.vault.use).toHaveBeenCalledTimes(2);
  });

  it('disallows a deferred vault callback and wipes its buffer', async () => {
    const f = fixture();
    let late: (bytes: Uint8Array) => void;
    f.ports.vault.use = (_, use) => { late = use; };
    await expect(f.run()).rejects.toThrow();
    const bytes = new Uint8Array([7, 4, 3]);
    expect(() => late(bytes)).toThrow();
    expect([...bytes]).toEqual([0, 0, 0]);
    expect(f.writes).toEqual([]);
  });

  it('exposes only cleared bytes to a writer that defers consumption until iteration', async () => {
    const f = fixture();
    const observed: number[] = [];
    f.call.write = async function* (request, access) {
      observed.push(...access);
      if (access.some(Boolean)) f.writes.push(request.method);
      else refuse();
      yield { kind: 'complete', id: request.id };
    };
    await expect(f.run()).rejects.toThrow();
    expect(observed).toEqual([0, 0, 0]);
    expect(f.writes).toEqual([]);
  });

  it.each(['release', 'peer', 'fence'])('refuses the retained guard after %s', async reason => {
    const f = fixture();
    let retained: Guard;
    f.call.write = (request, _access, _signal, guard) => {
      retained = guard;
      return (async function* () {
        if (reason === 'peer') Object.assign(f.call, { recipient: 'other' });
        if (reason === 'fence') f.state.open = false;
        if (reason !== 'release') guard(() => f.writes.push('late'));
        else guard(() => {});
        yield { kind: 'complete', id: request.id };
      })();
    };
    if (reason === 'release') await f.run();
    else await expect(f.run()).rejects.toThrow();
    expect(f.call.close).toHaveBeenCalledOnce();
    expect(() => retained(() => f.writes.push('late'))).toThrow();
    expect(f.writes).toEqual([]);
  });

  it('hands off once, wipes temporary bytes and closes a matched stream', async () => {
    const f = fixture();
    await f.run();
    expect(f.writes).toEqual(['tools/call']);
    expect([...f.access]).toEqual([0, 0, 0]);
    expect(f.call.close).toHaveBeenCalledOnce();
  });

  it.each(['registration', 'resource', 'recipient'])('rejects a substituted %s before opening the vault', async field => {
    const f = fixture();
    Object.assign(f.call, { [field]: 'other' });
    await expect(f.run()).rejects.toThrow();
    expect(f.ports.vault.withAccess).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    expect(f.call.close).toHaveBeenCalledOnce();
  });

  it('refuses a peer changed during acquisition', async () => {
    const f = fixture();
    f.ports.vault.withAccess = async (_, _signal, consume) => {
      Object.assign(f.call, { recipient: 'other' });
      consume(f.access);
    };
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toEqual([]);
    expect([...f.access]).toEqual([0, 0, 0]);
  });

  it('rejects a reused access callback and a callback retained after return', async () => {
    const f = fixture();
    let retained: (bytes: Uint8Array) => void;
    f.ports.vault.withAccess = async (_, _signal, consume) => {
      retained = consume;
      consume(f.access);
      consume(new Uint8Array([7]));
    };
    await expect(f.run()).rejects.toThrow();
    expect(() => retained(new Uint8Array([7]))).toThrow();
    expect(f.writes).toEqual(['tools/call']);
  });

  it.each(['unsolicited', 'extra', 'nested', 'unknown', 'missing', 'flood'])('discards %s replies', async kind => {
    const f = fixture();
    f.state.reply = id => {
      const ack = { kind: 'complete', id };
      switch (kind) {
        case 'unsolicited': return [{ ...ack, id: 'other' }];
        case 'extra': return [ack, ack];
        case 'nested': return [{ ...ack, value: { data: 'synthetic' } }];
        case 'unknown': return [{ id, kind: 'request' }];
        case 'missing': return [];
        default: return Array(70).fill({ id, kind: 'progress' });
      }
    };
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toEqual(['tools/call']);
    expect(f.call.close).toHaveBeenCalledOnce();
  });

  it('never retries an ambiguous send and quarantines uncertain cleanup', async () => {
    const f = fixture();
    f.call.write = (_, _bytes, _signal, guard) => {
      guard(() => f.writes.push('sent'));
      throw new Error('ambiguous');
    };
    f.call.close = async () => { throw new Error('uncertain'); };
    await expect(f.run()).rejects.toThrow('Installation unavailable');
    expect(f.writes).toEqual(['sent']);
    expect(f.quarantine).toHaveBeenCalledOnce();
    expect([...f.access]).toEqual([0, 0, 0]);
  });
});
