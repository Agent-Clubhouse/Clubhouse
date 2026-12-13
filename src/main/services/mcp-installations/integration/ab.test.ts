import { describe, expect, it } from 'vitest';
import { fixture } from './synthetic-provider';
import { pins } from './synthetic-service';

describe('per-agent MCP installations with a simulated provider', () => {
  it.each([false, true])('isolates the same tool and call ID across sessions (distinct paths = %s)', async distinct => {
    const { a, b, start, service } = await fixture(distinct);
    expect(service.clients.size).toBe(2);
    expect(a.state.family).not.toBe(b.state.family);
    expect(a.target.pins.resource === b.target.pins.resource).toBe(!distinct);
    const first = start(a);
    const second = start(b);
    await Promise.all([first.opened, second.opened]);
    expect(await first.invoke(0, second.session)).toBe(false);
    expect(service.dispatches).toHaveLength(0);
    expect(await Promise.all([first.invoke(1), second.invoke(1)])).toEqual([true, true]);
    expect(await first.invoke(1)).toBe(false);
    expect(service.effects).toEqual([a.target.agentRef, b.target.agentRef]);

    const survivor = b.state;
    a.deny();
    expect((await a.revoke()).revocation).toBe('confirmed');
    expect((await a.verify()).identity).toBe('stale');
    expect(await first.invoke(2)).toBe(false);
    expect(() => start(a)).toThrow();
    expect(b.state).toEqual(survivor);
    expect(await b.refresh()).toBe('updated');
    expect(b.state.family).toBe(survivor.family);
    expect((await b.verify()).identity).toBe('match');
    expect(await second.invoke(2)).toBe(true);
    expect(service.effects).toEqual([a.target.agentRef, b.target.agentRef, b.target.agentRef]);
    expect(service.challengesAccepted).toEqual(expect.arrayContaining([pins.registration, pins.attest, pins.revoke]));
    second.close();
    await Promise.all([first.done, second.done]);
  });

  it('accepts an overlapping signing key without new consent and rejects a signed wrong agent', async () => {
    const { a, b, service, start } = await fixture();
    const version = a.state;
    service.rotateKeys();
    service.time++;
    expect((await a.verify()).identity).toBe('match');
    expect(service.discoveries).toBe(2);
    expect(service.clients.size).toBe(2);
    expect(a.state).toEqual(version);
    service.swapAgent = b.target.agentRef;
    expect((await a.verify()).identity).toBe('mismatch');
    expect(() => start(a)).toThrow();
    expect(service.dispatches).toHaveLength(0);
  });

  it('keeps a declined revoke pending until due and retries only the same target with fresh proofs', async () => {
    const { a, b, service } = await fixture();
    service.defer = true;
    b.deny();
    expect((await b.revoke()).revocation).toBe('unconfirmed');
    expect(service.revoked.size).toBe(0);
    const initialPosts = service.revokePosts;
    expect(initialPosts).toBe(2);
    expect((await b.revoke()).revocation).toBe('unconfirmed');
    expect(service.attempts).toHaveLength(1);
    expect(service.revokePosts).toBe(initialPosts);
    service.time += 30;
    expect(await a.refresh()).toBe('updated');
    service.time += 30;
    service.defer = false;
    expect((await b.revoke()).revocation).toBe('confirmed');
    const duePosts = service.revokePosts;
    expect(duePosts - initialPosts).toBe(2);
    expect((await b.revoke()).revocation).toBe('confirmed');
    expect(service.revokePosts).toBe(duePosts);
    expect(service.attempts).toHaveLength(2);
    const [first, second] = service.attempts;
    for (const key of ['request_id', 'family_id', 'installation_id', 'generation', 'jkt', 'resource', 'agent_id']) {
      expect(first[key] === second[key]).toBe(true);
    }
    for (const key of ['nonce', 'jti', 'proofId']) expect(first[key] === second[key]).toBe(false);
    expect((await a.verify()).identity).toBe('match');
  });

  it.each(['incomplete', 'corrupted'])('does not confirm or replay a %s receipt', async fault => {
    const { a, service } = await fixture();
    service.omitDescendants = fault === 'incomplete';
    service.corruptReceipt = fault === 'corrupted';
    a.deny();
    expect((await a.revoke()).revocation).toBe('unconfirmed');
    expect(service.revoked.size).toBe(1);
    const initialPosts = service.revokePosts;
    expect(initialPosts).toBe(2);
    expect((await a.revoke()).revocation).toBe('unconfirmed');
    expect(service.revokePosts).toBe(initialPosts);
    expect(service.attempts).toHaveLength(1);
  });
});
