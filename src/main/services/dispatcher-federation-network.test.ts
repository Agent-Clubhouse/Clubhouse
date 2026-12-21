import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FederationController } from './dispatcher-federation';
import type { ReplicaNetworkOptions } from './replica-network';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({ captureControllerPublication: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./pairing-bindings', () => ({ capturePairing: vi.fn() }));
vi.mock('./dispatcher-federation', () => ({ learnFederationController: vi.fn(), localFederationController: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({ onDispatcherChanged: vi.fn() }));

import {
  FEDERATION_CONTROLLER_REPLICA as spec, federationControllerCapabilities, receiveFederationController,
  startFederationControllerNetwork, validateFederationControllerCapabilities, type FederationControllerReplicaHost,
} from './dispatcher-federation-network';

const A = Array(32).fill('aa').join(':'), B = Array(32).fill('bb').join(':'), C = Array(32).fill('cc').join(':');
const info = (agentId: string): FederationController => ({ agentId, name: 'Dispatcher controller', displayName: agentId, enabled: true, state: 'online' });
function desktop(machine: string, other: string) {
  let local = info(machine === A ? 'a-controller' : 'b-controller'), pairing = `${machine}-epoch`, peerPairing = `${other}-epoch`, generation = 0, member = true;
  const controllers = new Map<string, FederationController>(), listeners = new Set<() => void>();
  let saves = 0;
  const owner: FederationControllerReplicaHost = {
    self: () => machine, local: () => local,
    publication: () => {
      const epoch = { sender: pairing, receiver: peerPairing }, captured = generation;
      return { epoch, current: () => member && captured === generation && epoch.sender === pairing && epoch.receiver === peerPairing };
    },
    learn: async (source, value, publication) => {
      if (!publication.current()) throw new Error('pairing changed');
      if (JSON.stringify(controllers.get(source)) === JSON.stringify(value)) return;
      controllers.set(source, value as FederationController); saves++;
    },
    onLocalChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return {
    machine, owner, controllers, get saves() { return saves; },
    change: (value: FederationController) => { local = value; for (const listener of listeners) listener(); },
    revoke: () => { member = false; generation++; },
    repin: () => { generation++; },
    rejoin: () => { member = true; generation++; },
    replaceSelf: () => { pairing += '-new'; }, replacePeer: () => { peerPairing += '-new'; },
  };
}
type Desktop = ReturnType<typeof desktop>;
function options(local: Desktop, remote: Desktop, supported = true) {
  const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
  let connected: ((machine: string) => void) | undefined;
  const value: ReplicaNetworkOptions & { host: FederationControllerReplicaHost } = {
    host: local.owner, members: () => [remote.machine], isMember: () => local.owner.publication(remote.machine).current(), pairing: () => 'pin',
    onMembershipChanged: () => () => {},
    transport: {
      connected: () => true, onConnected: listener => { connected = listener; return () => { connected = undefined; }; },
      post: async (_machine, path, body) => {
        posted.push({ path, body });
        if (!supported) return { status: 404, body: {} };
        if (path === spec.capabilitiesPath) { validateFederationControllerCapabilities(body); return { status: 200, body: federationControllerCapabilities() }; }
        return { status: 200, body: await receiveFederationController(local.machine, body, () => true, remote.owner) };
      },
    },
  };
  return { value, posted, reconnect: () => { connected?.(remote.machine); } };
}
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

describe('controller-only pinned desktop replica', () => {
  it('accepts the existing 16-byte identity fingerprints and normalizes machine case', () => {
    const machine = Array(16).fill('AA').join(':');
    expect(spec.parse([{ machine, controller: info('controller') }], 1)[0].machine).toBe(machine.toLowerCase());
  });
  it('converges both ways via ReplicaSpec, republishes local changes, and never echoes remote records', async () => {
    const a = desktop(A, B), b = desktop(B, A), ab = options(a, b), ba = options(b, a);
    // Saved metadata about a third computer must never appear on the wire.
    a.controllers.set(C, info('retained-third'));
    stops.push(startFederationControllerNetwork(ab.value), startFederationControllerNetwork(ba.value));
    await vi.waitFor(() => { expect(a.controllers.get(B)).toEqual(b.owner.local()); expect(b.controllers.get(A)).toEqual(a.owner.local()); });
    a.change(info('renamed-a')); b.change(info('renamed-b'));
    await vi.waitFor(() => { expect(a.controllers.get(B)).toEqual(b.owner.local()); expect(b.controllers.get(A)).toEqual(a.owner.local()); });
    ab.reconnect(); ba.reconnect();
    await vi.waitFor(() => { expect(ab.posted.filter(row => row.path === spec.capabilitiesPath)).toHaveLength(2); expect(ba.posted.filter(row => row.path === spec.capabilitiesPath)).toHaveLength(2); });
    for (const [from, transport] of [[A, ab], [B, ba]] as const) {
      const pushes = transport.posted.filter(row => row.body.read === false);
      expect(pushes.length).toBeGreaterThan(0);
      for (const push of pushes) expect(spec.parse(push.body.records, 1).map(row => row.machine)).toEqual([from]);
    }
    expect(a.saves).toBe(2); expect(b.saves).toBe(2);
  });

  it('skips old desktops without replacing the legacy controller exchange', async () => {
    const a = desktop(A, B), b = desktop(B, A), ab = options(a, b, false);
    stops.push(startFederationControllerNetwork(ab.value));
    await vi.waitFor(() => expect(ab.posted).toHaveLength(1));
    expect(ab.posted[0].path).toBe(spec.capabilitiesPath);
    expect(a.saves).toBe(0); expect(b.saves).toBe(0);
    ab.reconnect(); await vi.waitFor(() => expect(ab.posted).toHaveLength(2));
  });

  it.each(['sender', 'receiver'] as const)('refuses an earlier %s pairing without learning or activating', async key => {
    const a = desktop(A, B), b = desktop(B, A), epoch = { ...b.owner.publication(A).epoch, [key]: 'earlier' };
    await expect(receiveFederationController(B, { version: 1, records: [{ machine: B, controller: b.owner.local() }], epoch }, () => true, a.owner)).rejects.toThrow('epoch mismatch');
    expect(a.controllers.size).toBe(0);
  });

  it('refuses spoofed machine keys and peer-chosen persisted pairing fields', async () => {
    const a = desktop(A, B), b = desktop(B, A), epoch = b.owner.publication(A).epoch;
    for (const record of [{ machine: C, controller: b.owner.local() },
      { machine: B, controller: { ...b.owner.local(), pairingId: 'earlier' } },
      { machine: B, controller: { ...b.owner.local(), ownPairingId: 'earlier' } }]) {
      await expect(receiveFederationController(B, { version: 1, records: [record], epoch }, () => true, a.owner)).rejects.toThrow();
    }
    expect(a.controllers.size).toBe(0);
  });

  it('refuses malformed sync/capability requests, oversized pages, and revoked members', async () => {
    const a = desktop(A, B), b = desktop(B, A), epoch = b.owner.publication(A).epoch;
    expect(federationControllerCapabilities()).toEqual({ version: 1, maxRecords: 1 });
    expect(() => validateFederationControllerCapabilities({})).not.toThrow();
    for (const raw of ([null, [], { version: 2 }, { extra: true }] as unknown[])) expect(() => validateFederationControllerCapabilities(raw)).toThrow();
    for (const body of [{ version: 2 }, { version: 1, extra: true }, { version: 1, records: Array(2).fill({}) },
      { version: 1, records: [{ machine: B, controller: { ...b.owner.local(), name: 'x'.repeat(200_001) } }] },
      { version: 1, after: 'x'.repeat(2301) }, { version: 1, read: 'yes' }]) {
      await expect(receiveFederationController(B, { ...body, epoch }, () => true, a.owner)).rejects.toThrow();
    }
    await expect(receiveFederationController(B, { version: 1, epoch }, () => false, a.owner)).rejects.toThrow('pairing changed');
    a.revoke();
    await expect(receiveFederationController(B, { version: 1, epoch }, () => true, a.owner)).rejects.toThrow('pairing changed');
    expect(a.saves).toBe(0);
  });

  it.each(['replaceSelf', 'replacePeer', 'repin', 'revoke'] as const)('fences a delayed pull after %s, including identical public epochs', async change => {
    const a = desktop(A, B), b = desktop(B, A), ab = options(a, b);
    const post = ab.value.transport.post;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pulled!: () => void;
    const atPull = new Promise<void>(resolve => { pulled = resolve; });
    ab.value.transport.post = async (machine, path, body) => {
      const result = await post(machine, path, body);
      if (path === spec.syncPath && body.read !== false) { pulled(); await gate; }
      return result;
    };
    const synced = vi.fn(); ab.value.onSynced = synced;
    stops.push(startFederationControllerNetwork(ab.value));
    await atPull; a[change](); release();
    await vi.waitFor(() => expect(synced).toHaveBeenCalledWith(B, false));
    expect(a.saves).toBe(0);
  });

  it.each([{ version: 2, maxRecords: 1 }, { version: 1, maxRecords: 1, extra: true }, { version: 1, maxRecords: 0 }])('refuses malformed capability responses %j', async body => {
    const a = desktop(A, B), b = desktop(B, A), ab = options(a, b), synced = vi.fn();
    ab.value.transport.post = async () => ({ status: 200, body }); ab.value.onSynced = synced;
    stops.push(startFederationControllerNetwork(ab.value));
    await vi.waitFor(() => expect(synced).toHaveBeenCalledWith(B, false));
    expect(a.saves).toBe(0);
  });

  it.each(['version', 'extra', 'oversized', 'source', 'epoch'] as const)('refuses a malformed %s in a pull response', async change => {
    const a = desktop(A, B), b = desktop(B, A), ab = options(a, b), synced = vi.fn();
    const post = ab.value.transport.post;
    ab.value.transport.post = async (machine, path, body) => {
      const response = await post(machine, path, body);
      if (path !== spec.syncPath || body.read === false) return response;
      const result = response.body as Record<string, unknown>;
      if (change === 'version') result.version = 2;
      if (change === 'extra') result.extra = true;
      if (change === 'oversized') result.records = Array(2).fill({ machine: B, controller: b.owner.local() });
      if (change === 'source') result.records = [{ machine: C, controller: b.owner.local() }];
      if (change === 'epoch') result.epoch = { sender: 'earlier', receiver: a.owner.publication(B).epoch.sender };
      return response;
    };
    ab.value.onSynced = synced;
    stops.push(startFederationControllerNetwork(ab.value));
    await vi.waitFor(() => expect(synced).toHaveBeenCalledWith(B, false));
    expect(a.saves).toBe(0);
  });
});
