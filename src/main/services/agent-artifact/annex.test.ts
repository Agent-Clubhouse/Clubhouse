import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { AgentArtifactAnnexHost, AgentArtifactAnnexProxy, AgentArtifactChunkReceiver, AGENT_ARTIFACTS_CAPABILITY, negotiateAgentArtifacts } from './annex';
import { AgentArtifactDataStore } from './data-store';
import type { AgentArtifactManager } from './manager';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactVersion } from '../../../shared/agent-artifact-types';
const bytes = Buffer.from('hello');
const manifest = (): AgentArtifactVersion => ({ hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'artifact', version: 1, title: 'Preview', createdAt: 1, bytes: bytes.length,
  digest: 'a'.repeat(64), entries: [{ name: 'index.html', blob: 'a.blob', bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }] });
let fixtureSequence = 0;
const hosts: AgentArtifactAnnexHost[] = [];
afterEach(() => { for (const host of hosts) host.reset(); hosts.length = 0; vi.useRealTimers(); });
function fixture() {
  let live = true; const store = new AgentArtifactDataStore(), version = manifest();
  const current = () => { if (!live) throw new Error('agent-artifact:retired'); };
  const openResource = vi.fn(() => ({ byteLength: bytes.length, read: (offset: number, maximum: number) => Buffer.from(bytes.subarray(offset, offset + maximum)), close: vi.fn() }));
  const manager = { remoteIdentity: () => { current(); return version; }, remoteAdmission: (agent: string, artifact: string) => {
    if (agent !== version.agentId || artifact !== version.artifactId) throw new Error('agent-artifact:denied');
    return { identity: version, current };
  }, store: () => store, snapshots: { versions: () => [version], openResource } } as unknown as AgentArtifactManager;
  const host = new AgentArtifactAnnexHost(manager), authority = { owner: `peer:pair:${++fixtureSequence}`, current, leaseCurrent: current, linkLive: () => live };
  hosts.push(host);
  const admission = (host.dispatch('agent', 'artifact', 'capabilities', {}, authority) as { admission: string }).admission;
  return { host, admission, store, openResource, current, revoke: () => { live = false; }, authority };
}
function partialTransfer(f = fixture()) {
  const capability = { ...AGENT_ARTIFACTS_CAPABILITY, caps: { ...CAPS, chunkBytes: 2 } };
  const transfer = (f.host.dispatch('agent', 'artifact', 'manifest', { admission: f.admission, version: 1, capability }, f.authority) as { transfer: string }).transfer;
  f.host.dispatch('agent', 'artifact', 'chunk', { admission: f.admission, transfer, entry: 0, offset: 0 }, f.authority);
  return { ...f, transfer, close: f.openResource.mock.results[f.openResource.mock.results.length - 1].value.close };
}
describe('agentArtifacts v1', () => {
  it('expires a partial verified resource at its deadline without further dispatch traffic', () => {
    vi.useFakeTimers();
    const f = partialTransfer(); expect(f.close).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(29999); expect(f.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(f.close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['Clear', 'request', 'lease', 'link', 'retained-link'] as const)('releases a partial buffer immediately when its owned %s fence rejects', kind => {
    vi.useFakeTimers(); const f = partialTransfer();
    let incoming = f.authority;
    if (kind === 'Clear') f.store.clear();
    if (kind === 'request') incoming = { ...incoming, current: () => { throw new Error('agent-artifact:retired'); } };
    if (kind === 'lease') incoming = { ...incoming, leaseCurrent: () => { throw new Error('agent-artifact:retired'); } };
    if (kind === 'link') incoming = { ...incoming, linkLive: () => false };
    if (kind === 'retained-link') {
      incoming = { ...incoming, linkLive: () => true }; f.authority.linkLive = () => false;
    }
    expect(() => f.host.dispatch('agent', 'artifact', 'data', { admission: f.admission, operation: { op: 'get', key: 'a' } }, incoming)).toThrow('retired');
    expect(f.close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30000); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it('does not close or consume a transfer on foreign owner, route or admission mismatches', () => {
    vi.useFakeTimers(); const f = partialTransfer();
    const input = { admission: f.admission, transfer: f.transfer, entry: 0, offset: 2 };
    const denied = () => { throw new Error('agent-artifact:retired'); };
    expect(() => f.host.dispatch('agent', 'artifact', 'chunk', input, { ...f.authority, owner: 'foreign', current: denied })).toThrow('retired');
    expect(() => f.host.dispatch('agent', 'foreign-artifact', 'chunk', input, { ...f.authority, current: denied })).toThrow('retired');
    expect(() => f.host.dispatch('foreign-agent', 'artifact', 'chunk', input, f.authority)).toThrow('denied');
    const other = (f.host.dispatch('agent', 'artifact', 'capabilities', {}, f.authority) as { admission: string }).admission;
    expect(() => f.host.dispatch('agent', 'artifact', 'chunk', { ...input, admission: other }, f.authority)).toThrow('transfer');
    expect(f.close).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(1);
    const next = f.host.dispatch('agent', 'artifact', 'chunk', input, f.authority) as { bytes: string };
    expect(Buffer.from(next.bytes, 'base64').toString()).toBe('ll'); expect(f.close).not.toHaveBeenCalled();
    f.host.dispatch('agent', 'artifact', 'chunk', { ...input, offset: 4 }, f.authority);
    expect(f.close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it('releases every invalid retained admission in the owned Clear scope', () => {
    vi.useFakeTimers(); const first = partialTransfer();
    const admission = (first.host.dispatch('agent', 'artifact', 'capabilities', {}, first.authority) as { admission: string }).admission;
    const second = partialTransfer({ ...first, admission });
    expect(vi.getTimerCount()).toBe(2);
    first.store.clear();
    expect(() => first.host.dispatch('agent', 'artifact', 'data', { admission: first.admission, operation: { op: 'get', key: 'a' } }, first.authority)).toThrow('retired');
    expect(first.close).toHaveBeenCalledTimes(1); expect(second.close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it('cancels expiry timers and releases buffers on explicit host reset', () => {
    vi.useFakeTimers(); const f = partialTransfer();
    f.host.reset(); expect(f.close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30000); expect(f.close).toHaveBeenCalledTimes(1);
  });
  it('fails closed for old peers and intersects all numeric caps', () => {
    for (const peer of [null, {}, { receivedArtifacts: { version: 1 } }, { ...AGENT_ARTIFACTS_CAPABILITY, version: 2 }]) expect(() => negotiateAgentArtifacts(peer)).toThrow();
    const caps = { ...CAPS, chunkBytes: CAPS.chunkBytes * 2, files: 12 };
    expect(negotiateAgentArtifacts({ ...AGENT_ARTIFACTS_CAPABILITY, caps }).caps).toEqual({ ...CAPS, files: 12 });
  });
  it('orders chunks explicitly and retires transfers on duplicates or gaps', () => {
    const { host, authority, admission } = fixture(), capability = { ...AGENT_ARTIFACTS_CAPABILITY, caps: { ...CAPS, chunkBytes: 3 } };
    const begin = host.dispatch('agent', 'artifact', 'manifest', { admission, version: 1, capability }, authority) as { transfer: string };
    const chunk = host.dispatch('agent', 'artifact', 'chunk', { admission, transfer: begin.transfer, entry: 0, offset: 0 }, authority) as { bytes: string; done: boolean };
    expect(Buffer.from(chunk.bytes, 'base64').toString()).toBe('hel'); expect(chunk.done).toBe(false);
    expect(() => host.dispatch('agent', 'artifact', 'chunk', { admission, transfer: begin.transfer, entry: 0, offset: 0 }, authority)).toThrow('chunk-order');
    expect(() => host.dispatch('agent', 'artifact', 'chunk', { admission, transfer: begin.transfer, entry: 0, offset: 3 }, authority)).toThrow('transfer');
  });
  it('reads/verifies each transfer resource once across multiple ordered chunks', () => {
    const f = fixture(), capability = { ...AGENT_ARTIFACTS_CAPABILITY, caps: { ...CAPS, chunkBytes: 2 } };
    const begin = f.host.dispatch('agent', 'artifact', 'manifest', { admission: f.admission, version: 1, capability }, f.authority) as { transfer: string };
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += 2) {
      const chunk = f.host.dispatch('agent', 'artifact', 'chunk', { admission: f.admission, transfer: begin.transfer, entry: 0, offset }, f.authority) as { bytes: string };
      chunks.push(Buffer.from(chunk.bytes, 'base64'));
    }
    expect(Buffer.concat(chunks)).toEqual(bytes); expect(f.openResource).toHaveBeenCalledTimes(1);
    expect(f.openResource.mock.results[0].value.close).toHaveBeenCalledTimes(1);
  });
  it('binds subscriptions to their exact agent/artifact and admission without draining on mismatch', async () => {
    const scopes = [
      { agent: 'agent-a', artifact: 'artifact-a' },
      { agent: 'agent-a', artifact: 'artifact-b' },
      { agent: 'agent-b', artifact: 'artifact-a' },
    ];
    const stores = scopes.map(() => new AgentArtifactDataStore());
    const scopeIndex = (agentId: string, artifactId: string) => scopes.findIndex(scope => scope.agent === agentId && scope.artifact === artifactId);
    const manager = { remoteAdmission: (agentId: string, artifactId: string) => ({ identity: { ...manifest(), agentId, artifactId }, current: () => {} }),
      store: (identity: AgentArtifactVersion) => stores[scopeIndex(identity.agentId, identity.artifactId)],
    } as unknown as AgentArtifactManager;
    const host = new AgentArtifactAnnexHost(manager), authority = { owner: `scoped-peer:${++fixtureSequence}`, current: () => {}, leaseCurrent: () => {}, linkLive: () => true };
    hosts.push(host);
    const admissions = scopes.map(scope => (host.dispatch(scope.agent, scope.artifact, 'capabilities', {}, authority) as { admission: string }).admission);
    const a = scopes[0];
    const subscription = (host.dispatch(a.agent, a.artifact, 'subscribe', { admission: admissions[0], subscription: '', revision: 0 }, authority) as { subscription: string }).subscription;
    // Keep revisions equal in every target so rejection must come from scope binding.
    stores.forEach((store, index) => store.set(`key-${index}`, index)); await Promise.resolve();
    for (let index = 1; index < scopes.length; index++) {
      const scope = scopes[index];
      expect(() => host.dispatch(scope.agent, scope.artifact, 'subscribe', { admission: admissions[index], subscription, revision: 0 }, authority)).toThrow('subscriber');
    }
    const secondAdmission = (host.dispatch(a.agent, a.artifact, 'capabilities', {}, authority) as { admission: string }).admission;
    expect(() => host.dispatch(a.agent, a.artifact, 'subscribe', { admission: secondAdmission, subscription, revision: 0 }, authority)).toThrow('subscriber');
    const poll = host.dispatch(a.agent, a.artifact, 'subscribe', { admission: admissions[0], subscription, revision: 0 }, authority) as { delta: { keys: Array<{ key: string }> } };
    expect(poll.delta.keys.map(row => row.key)).toEqual(['key-0']);
  });
  it('retires L1 admissions, transfers and subscriptions on L2 while pairing/server/agent stay live', () => {
    const f = fixture(); let generation = 1, requestLive = true;
    const authority = (link: number) => ({ owner: f.authority.owner, leaseCurrent: () => {},
      current: () => { if (!requestLive || generation !== link) throw new Error('agent-artifact:retired'); }, linkLive: () => generation === link,
    });
    const l1 = authority(1), admission = (f.host.dispatch('agent', 'artifact', 'capabilities', {}, l1) as { admission: string }).admission;
    const transfer = (f.host.dispatch('agent', 'artifact', 'manifest', { admission, version: 1, capability: AGENT_ARTIFACTS_CAPABILITY }, l1) as { transfer: string }).transfer;
    const subscription = (f.host.dispatch('agent', 'artifact', 'subscribe', { admission, subscription: '', revision: 0 }, l1) as { subscription: string }).subscription;
    // Completing the original request must not retire the still-live L1 admission.
    requestLive = false;
    const completedL1 = { ...l1, current: () => {} };
    expect(() => f.host.dispatch('agent', 'artifact', 'data', { admission, operation: { op: 'get', key: 'a' } }, completedL1)).not.toThrow();
    generation = 2; requestLive = true; const l2 = authority(2);
    expect(() => f.host.dispatch('agent', 'artifact', 'data', { admission, operation: { op: 'set', key: 'a', value: 1 } }, l2)).toThrow('retired');
    expect(() => f.host.dispatch('agent', 'artifact', 'chunk', { admission, transfer, entry: 0, offset: 0 }, l2)).toThrow('retired');
    expect(() => f.host.dispatch('agent', 'artifact', 'subscribe', { admission, subscription, revision: 0 }, l2)).toThrow('retired');
    expect(f.store.get('a').exists).toBe(false);
    const fresh = (f.host.dispatch('agent', 'artifact', 'capabilities', {}, l2) as { admission: string }).admission;
    expect(() => f.host.dispatch('agent', 'artifact', 'chunk', { admission: fresh, transfer, entry: 0, offset: 0 }, l2)).toThrow('transfer');
    expect(() => f.host.dispatch('agent', 'artifact', 'subscribe', { admission: fresh, subscription, revision: 0 }, l2)).toThrow('subscriber');
  });
  it('fences revocation and Clear across chunks and writes', () => {
    const f = fixture(), begin = f.host.dispatch('agent', 'artifact', 'manifest', { admission: f.admission, version: 1, capability: AGENT_ARTIFACTS_CAPABILITY }, f.authority) as { transfer: string };
    f.store.clear();
    expect(() => f.host.dispatch('agent', 'artifact', 'chunk', { admission: f.admission, transfer: begin.transfer, entry: 0, offset: 0 }, f.authority)).toThrow('retired');
    f.revoke(); expect(() => f.host.dispatch('agent', 'artifact', 'data', { admission: f.admission, operation: { op: 'set', key: 'a', value: 1 } }, f.authority)).toThrow('retired'); expect(f.store.get('a').exists).toBe(false);
  });
  it('rejects malformed/duplicate/oversized chunks on the viewing host', () => {
    const chunk = { version: 1, transfer: 'transfer', entry: 0, offset: 0, bytes: bytes.toString('base64'), done: true };
    const receiver = new AgentArtifactChunkReceiver('transfer', manifest()); expect(receiver.accept(chunk)).toEqual(bytes); expect(receiver.complete).toBe(true);
    expect(() => receiver.accept(chunk)).toThrow();
    expect(() => new AgentArtifactChunkReceiver('transfer', manifest()).accept({ ...chunk, offset: 1 })).toThrow();
    expect(() => new AgentArtifactChunkReceiver('transfer', manifest()).accept({ ...chunk, bytes: 'x'.repeat(256 * 1024 + 1) })).toThrow();
  });
  it('uses the same bounded proxy contract for direct and reverse transport', async () => {
    for (let transport = 0; transport < 2; transport++) {
      const f = fixture(), proxy = new AgentArtifactAnnexProxy('agent', 'artifact', async (route, body) => ({ status: 200, body: f.host.dispatch('agent', 'artifact', route.split('/').pop()!, body, f.authority) }), f.current);
      await proxy.negotiate(); expect((await proxy.snapshot(1))[0].bytes).toEqual(bytes);
      await proxy.data({ op: 'set', key: 'a', value: 1 }); expect(f.store.get('a').value).toBe(1);
      f.revoke(); await expect(proxy.data({ op: 'delete', key: 'a' })).rejects.toThrow('retired');
    }
  });
  it('never sends a write before negotiation or replays an uncertain write', async () => {
    let calls = 0;
    const proxy = new AgentArtifactAnnexProxy('a', 'b', async () => { calls++; throw new Error('uncertain'); }, () => {});
    await expect(proxy.data({ op: 'set', key: 'a', value: 1 })).rejects.toThrow('peer-update-required'); expect(calls).toBe(0);
    await expect(proxy.negotiate()).rejects.toThrow('uncertain'); expect(calls).toBe(1);
  });
});
