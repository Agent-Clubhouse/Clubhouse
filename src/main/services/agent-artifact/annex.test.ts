import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { AgentArtifactAnnexHost, AgentArtifactAnnexProxy, AgentArtifactChunkReceiver, AGENT_ARTIFACTS_CAPABILITY, negotiateAgentArtifacts } from './annex';
import { AgentArtifactDataStore } from './data-store';
import type { AgentArtifactManager } from './manager';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactVersion } from '../../../shared/agent-artifact-types';
const bytes = Buffer.from('hello');
const manifest = (): AgentArtifactVersion => ({ hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'artifact', version: 1, title: 'Preview', createdAt: 1, bytes: bytes.length,
  digest: 'a'.repeat(64), entries: [{ name: 'index.html', blob: 'a.blob', bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }] });
function fixture() {
  let live = true; const store = new AgentArtifactDataStore(), version = manifest();
  const current = () => { if (!live) throw new Error('agent-artifact:retired'); };
  const manager = { remoteIdentity: () => { current(); return version; }, remoteAdmission: () => ({ identity: version, current }), store: () => store, snapshots: { versions: () => [version], read: (_identity: unknown, _version: unknown, _name: unknown, offset: number, maximum: number) => bytes.subarray(offset, offset + maximum) } } as unknown as AgentArtifactManager;
  const host = new AgentArtifactAnnexHost(manager), authority = { owner: 'peer:pair', current, leaseCurrent: current };
  const admission = (host.dispatch('agent', 'artifact', 'capabilities', {}, authority) as { admission: string }).admission;
  return { host, admission, store, current, revoke: () => { live = false; }, authority };
}
describe('agentArtifacts v1', () => {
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
