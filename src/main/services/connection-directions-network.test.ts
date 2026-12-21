import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import type { AnnexPeer } from '../../shared/types';
import { activeAgentLinks, type ConnectionDirection } from '../../shared/connection-grants';
import {
  AGENT_CALL_VERSION, captureConnectionDirectionsReplicaCurrent, captureControllerPublication, receiveConnectionDirectionsReplica,
  forwardAgentCall, flushOutbox, receiveDirections, rememberRemoteAgentName, remoteAgentName, shareForAnswer,
  startAgentCalls, syncDirectionsOutcome, waitingFor, type AgentCallTransport,
} from './annex-agent-calls';
import { createAnnexDeliveryStore } from './annex-delivery-store';
import { copySavedPairing, freshSavedPairing } from './annex-pairing-incarnation';
import { devicesChanged } from './annex-device-signal';
import { DELIVERY_RETRY_BASE_MS } from './backoff-constants';
import {
  CONNECTION_DIRECTIONS_PAUSED, CONNECTION_DIRECTIONS_REPLICA as spec, connectionDirectionsCapabilities, exchangeConnectionDirections,
  receiveConnectionDirections, validateConnectionDirectionsCapabilities, type ConnectionDirectionsReplicaPeer, type WireDirection,
} from './connection-directions-network';
import * as grants from './connection-grants-store';
import { configurePairingBindings } from './pairing-bindings';
import { resetAllSettingsStoresForTests } from './settings-store';
import * as settings from './annex-settings';

const fixture = vi.hoisted(() => ({
  self: Array(16).fill('aa').join(':'), selfEpoch: 'self-epoch', peer: undefined as AnnexPeer | undefined,
}));
vi.mock('./annex-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./annex-identity')>()),
  getIdentity: () => ({ fingerprint: fixture.self, publicKey: '', privateKey: '', createdAt: '' }),
}));
vi.mock('./annex-peers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./annex-peers')>()),
  listPeers: () => fixture.peer ? [fixture.peer] : [],
  getPeer: (machine: string) => machine.toLowerCase() === fixture.peer?.fingerprint ? fixture.peer : undefined,
}));
vi.mock('./annex-network-membership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./annex-network-membership')>()),
  ownPairing: () => ({ id: fixture.selfEpoch, joinedAt: '2026-01-01T00:00:00.000Z' }),
}));
vi.mock('./log-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./log-service')>()),
  appLog: vi.fn(),
}));

const SELF = fixture.self;
const OTHER = Array(16).fill('bb').join(':');
const FOREIGN = Array(16).fill('cc').join(':');
const LEGACY = '/api/v1/network/connections';
const AGENT_CALL = '/api/v1/network/agent-call';
const WHEN = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';
const receiver = { agentId: 'receiver' };
const remote = { agentId: 'remote', machineId: OTHER };
const inbound = (overrides: Partial<WireDirection> = {}): WireDirection => ({
  from: { agentId: remote.agentId, machine: OTHER }, to: { agentId: receiver.agentId, machine: SELF },
  disabledTools: ['send_file'], link: true, updatedAt: WHEN, ...overrides,
});
const inboundRequest = (records: WireDirection[]) => ({ version: 1, epoch: { sender: 'peer-epoch', receiver: fixture.selfEpoch }, records });
const receive = (body: unknown) => receiveConnectionDirectionsReplica(OTHER, body, captureConnectionDirectionsReplicaCurrent(OTHER));
const legacyRequest = (directions: WireDirection[]) => ({ v: AGENT_CALL_VERSION, directions, epoch: inboundRequest([]).epoch });

/** A separate desktop's copy and transport. The local side runs the real atomic store and agent-call lifecycle. */
function otherDesktop(initial: WireDirection[], version: 'current' | 'old' | 'unsupported' = 'current') {
  const records = new Map(initial.map(row => [spec.keyOf(row), row]));
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const merge = (rows: WireDirection[]) => {
    for (const row of rows) {
      const key = spec.keyOf(row);
      const existing = records.get(key);
      if (!existing || Date.parse(existing.updatedAt) < Date.parse(row.updatedAt)) records.set(key, row);
    }
  };
  const peer: ConnectionDirectionsReplicaPeer = {
    self: OTHER, machine: SELF,
    publication: { epoch: inboundRequest([]).epoch, current: () => true },
    paused: () => false,
    records: () => [...records.values()].map(row => ({
      from: { agentId: row.from.agentId, machineId: row.from.machine }, to: { agentId: row.to.agentId, machineId: row.to.machine },
      disabledTools: row.disabledTools, updatedAt: row.updatedAt,
    })),
    toWire: async (row) => records.get(spec.keyOf({
      from: { agentId: row.from.agentId, machine: row.from.machineId ?? OTHER },
      to: { agentId: row.to.agentId, machine: row.to.machineId ?? OTHER },
      disabledTools: row.disabledTools, link: true, updatedAt: row.updatedAt,
    }))!,
    merge: async (rows, publication) => {
      if (!publication.current()) throw new Error('Test peer pairing changed.');
      merge(rows);
      return {};
    },
  };
  const post: AgentCallTransport['post'] = async (_machine, route, body) => {
    posts.push({ path: route, body });
    if (route === spec.capabilitiesPath) {
      if (version === 'old') return { status: 404, body: {} };
      validateConnectionDirectionsCapabilities(body);
      return { status: 200, body: version === 'unsupported' ? { version: 2 } : connectionDirectionsCapabilities() };
    }
    if (route === spec.syncPath && version === 'current') {
      return { status: 200, body: await receiveConnectionDirections(peer, body, () => true) };
    }
    if (route === LEGACY && version !== 'current') {
      expect(body.v).toBe(AGENT_CALL_VERSION);
      merge(spec.parse(body.directions, 200));
      return { status: 200, body: { applied: 0, directions: [...records.values()], epoch: peer.publication.epoch } };
    }
    throw new Error(`Unexpected route ${route}`);
  };
  return { records, posts, post, merge };
}

let directory: string;
let stop: () => void;
let connected: boolean;
let paused: boolean;
let post: AgentCallTransport['post'];
let becameReachable: ((machine: string) => void) | undefined;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-directions-replica-'));
  vi.spyOn(app, 'getPath').mockReturnValue(directory);
  fixture.selfEpoch = 'self-epoch';
  fixture.peer = freshSavedPairing({
    fingerprint: OTHER, publicKey: 'peer-key', alias: 'Peer', icon: 'computer', color: 'blue',
    pairedAt: WHEN, lastSeen: WHEN, role: 'member', kind: 'desktop', pairingId: 'peer-epoch', tlsCertificateFingerprint: 'peer-pin',
  });
  resetAllSettingsStoresForTests();
  configurePairingBindings({
    self: () => SELF, peer: machine => machine === OTHER ? fixture.peer : undefined,
    approved: peer => peer.role === 'member', file: () => undefined,
  });
  connected = false;
  paused = false;
  vi.spyOn(settings, 'networkEnabled').mockImplementation(() => !paused);
  post = async () => { throw new Error('No transport configured.'); };
  const send: AgentCallTransport['post'] = (machine, route, body) => post(machine, route, body);
  stop = startAgentCalls({
    deliveryStore: createAnnexDeliveryStore(),
    transport: {
      connected: () => connected, post: send, postDirectionReplica: send,
      onConnected: listener => { becameReachable = listener; return () => { becameReachable = undefined; }; },
      machineName: () => 'Peer', supportsDurableDelivery: async () => true,
    },
    authorizeQueuedCall: async () => ({ allowed: true }),
    describeLocalAgent: async id => ({ name: id }),
    runTool: async () => ({ content: [] }),
  });
});

afterEach(async () => {
  connected = false;
  await syncDirectionsOutcome(OTHER);
  await flushOutbox(OTHER);
  stop();
  configurePairingBindings(undefined);
  resetAllSettingsStoresForTests();
  vi.restoreAllMocks();
  await removeTestTempDir(directory);
});

describe('connection direction replicas', () => {
  it('pushes and pulls multiple bounded pages between two current desktops, only for their own pair', async () => {
    const outbound = Array.from({ length: spec.pageSize + 1 }, (_, i): ConnectionDirection => ({
      from: { agentId: `local-${i}` }, to: remote, disabledTools: ['send_message'], link: { createdAt: WHEN }, updatedAt: WHEN,
    }));
    const privateRow = { ...outbound[0], to: { agentId: 'other-pair', machineId: FOREIGN } };
    fs.writeFileSync(path.join(directory, 'connection-grants.json'), JSON.stringify({ version: 1, directions: [...outbound, privateRow] }));
    resetAllSettingsStoresForTests();
    const incoming = Array.from({ length: spec.pageSize + 1 }, (_, i) => inbound({ from: { agentId: `remote-${i}`, machine: OTHER } }));
    const desktop = otherDesktop(incoming);
    post = desktop.post;
    connected = true;

    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
    expect(grants.listAllConnectionDirections()).toHaveLength(outbound.length + incoming.length + 1);
    expect(desktop.records.size).toBe(outbound.length + incoming.length);
    expect(desktop.posts.every(row => [spec.syncPath, spec.capabilitiesPath].includes(row.path))).toBe(true);
    const pushes = desktop.posts.filter(row => row.body.read === false);
    expect(pushes.length).toBeGreaterThan(1);
    expect(desktop.posts.some(row => typeof row.body.after === 'string')).toBe(true);
    for (const row of pushes) expect(spec.parse(row.body.records, spec.pageSize).every(direction => [SELF, OTHER].includes(direction.from.machine)
      && [SELF, OTHER].includes(direction.to.machine))).toBe(true);
    expect(grants.getConnectionDirection({ agentId: 'remote-32', machineId: OTHER }, receiver)?.disabledTools).toEqual(['send_file']);
  });

  it.each(['old', 'unsupported'] as const)('converges with a %s desktop when the current desktop initiates', async version => {
    const from = { agentId: 'local' };
    await grants.setConnectionLink(from, remote, true, ['send_file']);
    const desktop = otherDesktop([inbound()], version);
    post = desktop.post;
    connected = true;

    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
    expect(desktop.posts.slice(0, 2).map(row => row.path)).toEqual([spec.capabilitiesPath, LEGACY]);
    expect(desktop.posts.every(row => row.path !== spec.syncPath)).toBe(true);
    expect(grants.getConnectionDirection(remote, receiver)?.link).toBeDefined();
    expect([...desktop.records.values()]).toContainEqual(expect.objectContaining({ from: { machine: SELF, agentId: 'local', name: 'local' }, disabledTools: ['send_file'], userLink: true }));
  });

  it('converges when an old desktop initiates the legacy request', async () => {
    await grants.setConnectionLink({ agentId: 'local' }, remote, true);
    const desktop = otherDesktop([inbound()], 'old');
    const publication = captureControllerPublication(OTHER);
    expect(await receiveDirections(OTHER, legacyRequest([...desktop.records.values()]), Date.now(), publication)).toEqual({ applied: 1 });
    desktop.merge(await shareForAnswer(OTHER));
    expect(grants.getConnectionDirection(remote, receiver)?.link).toBeDefined();
    expect([...desktop.records.values()].some(row => row.from.machine === SELF && row.from.agentId === 'local')).toBe(true);
    expect(desktop.posts).toEqual([]);
  });

  it('loads the old connection-grants and agent-names files and leaves their bytes unchanged when serving a page', async () => {
    const row: ConnectionDirection = {
      from: remote, to: receiver, disabledTools: ['wake_agent'], link: { createdAt: WHEN }, cardLink: { createdAt: WHEN },
      agentLinks: [{ agentId: 'source', machineId: OTHER, createdAt: WHEN, removedAt: LATER, removedByUser: true }],
      updatedAt: LATER,
    };
    const files = [
      [path.join(directory, 'connection-grants.json'), JSON.stringify({ directions: [row], migrations: ['retained'] }, null, 2)],
      [path.join(directory, 'annex-agent-names.json'), JSON.stringify({ version: 1, names: { [`remote@${OTHER}`]: 'Retained Name' } }, null, 2)],
    ];
    for (const [file, content] of files) fs.writeFileSync(file, content);
    resetAllSettingsStoresForTests();
    expect(grants.getConnectionDirection(remote, receiver)).toEqual(row);

    expect(await receive(inboundRequest([]))).toMatchObject({
      records: [{ from: { name: 'Retained Name' }, disabledTools: row.disabledTools, userLink: true, cardLink: true, agentLinks: row.agentLinks, updatedAt: LATER }],
    });
    for (const [file, content] of files) expect(fs.readFileSync(file, 'utf8')).toBe(content);
  });

  it('converges on a removal, refuses stale or newly active agent sources, and honors explicit user reconnect', async () => {
    const source = { agentId: 'source', machineId: OTHER, createdAt: WHEN };
    const live = inbound({ userLink: false, agentLinks: [source], setByAgent: 'source' });
    const removed = inbound({ userLink: false, link: false, removedByUser: true, updatedAt: LATER, agentLinks: [{ ...source, removedAt: LATER, removedByUser: true }] });
    await receive(inboundRequest([live]));
    expect(activeAgentLinks(grants.getConnectionDirection(remote, receiver))).toHaveLength(1);
    await receive(inboundRequest([removed]));

    const desktop = otherDesktop([live]);
    post = desktop.post;
    connected = true;
    expect(await syncDirectionsOutcome(OTHER)).toBe('synced');
    connected = false;
    expect(desktop.records.get(spec.keyOf(live))).toMatchObject({ removedByUser: true, link: false, agentLinks: removed.agentLinks });
    expect(activeAgentLinks(grants.getConnectionDirection(remote, receiver))).toEqual([]);

    const reconnectAt = '2026-01-03T00:00:00.000Z';
    await receive(inboundRequest([{ ...live, updatedAt: reconnectAt }]));
    expect(grants.getConnectionDirection(remote, receiver)).toMatchObject({ removedByUser: true, updatedAt: LATER });
    await receive(inboundRequest([inbound({ userLink: true, removedByUser: false, updatedAt: reconnectAt,
      agentLinks: [{ ...source, removedAt: reconnectAt }] })]));
    expect(grants.getConnectionDirection(remote, receiver)).toMatchObject({ link: { createdAt: reconnectAt }, updatedAt: reconnectAt });
    expect(grants.getConnectionDirection(remote, receiver)?.removedByUser).toBeUndefined();
    expect(activeAgentLinks(grants.getConnectionDirection(remote, receiver))).toEqual([]);
  });

  it.each(['sender', 'receiver'] as const)('rejects an earlier %s epoch before merging or reading', async key => {
    const request = inboundRequest([inbound()]);
    request.epoch[key] = 'earlier';
    await expect(receive(request)).rejects.toThrow('epoch mismatch');
    expect(grants.getConnectionDirection(remote, receiver)).toBeUndefined();
  });

  it('rejects the whole page when a record is outside the authenticated pair', async () => {
    const foreign = inbound({ from: { agentId: 'foreign', machine: FOREIGN } });
    await expect(receive(inboundRequest([inbound(), foreign]))).rejects.toThrow('source mismatch');
    expect(grants.listAllConnectionDirections()).toEqual([]);
  });

  it('validates the capability envelope and rejects overfull or malformed replica requests', async () => {
    expect(() => validateConnectionDirectionsCapabilities({})).not.toThrow();
    expect(() => validateConnectionDirectionsCapabilities({ version: 1 })).toThrow();
    const base = inboundRequest([]);
    for (const body of [{ ...base, version: 2 }, { ...base, after: 2 }, { ...base, read: 'yes' }, { ...base, records: [{}] },
      { ...base, records: Array.from({ length: spec.pageSize + 1 }, () => inbound()) }]) {
      await expect(receive(body)).rejects.toThrow('Invalid connection directions');
    }
  });

  it('keeps earlier-pairing saved rows offline after a private re-pair with identical public epochs', async () => {
    await grants.setConnectionLink(receiver, remote, true);
    const current = captureConnectionDirectionsReplicaCurrent(OTHER);
    fixture.peer = freshSavedPairing(fixture.peer!);
    expect(current()).toBe(false);
    await expect(receiveConnectionDirectionsReplica(OTHER, inboundRequest([inbound()]), current)).rejects.toThrow('pairing changed');
    expect(await receive(inboundRequest([]))).toMatchObject({ records: [] });
    expect(grants.getConnectionDirection(receiver, remote)?.link).toBeDefined();
  });

  it.each(['pause', 'revoke'] as const)('fences a replica write queued before %s at the store commit', async change => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const put = vi.spyOn(grants, 'putConnectionDirection');
    const blocker = grants.setConnectionLink({ agentId: 'local' }, receiver, true, [], { prepare: () => hold, check: () => {} });
    const applying = receive(inboundRequest([inbound()]));
    const settled = Promise.allSettled([blocker, applying]);
    try {
      await vi.waitFor(() => { expect(put).toHaveBeenCalled(); });
      if (change === 'pause') paused = true;
      else fixture.peer = undefined;
    } finally {
      release();
      await settled;
    }
    await expect(applying).rejects.toThrow();
    await blocker;
    resetAllSettingsStoresForTests();
    expect(grants.getConnectionDirection(remote, receiver)).toBeUndefined();
    expect(grants.getConnectionDirection({ agentId: 'local' }, receiver)?.link).toBeDefined();
  });

  it('sends an empty legacy share when the connected peer reports a pause', async () => {
    await grants.setConnectionLink(receiver, remote, true);
    post = async (_machine, route, body) => {
      if (route === spec.capabilitiesPath) return { status: 403, body: { error: CONNECTION_DIRECTIONS_PAUSED } };
      expect(route).toBe(LEGACY);
      expect(body.directions).toEqual([]);
      return { status: 200, body: { applied: 0, directions: [], directionsPaused: true, epoch: inboundRequest([]).epoch } };
    };
    connected = true;
    expect(await syncDirectionsOutcome(OTHER)).toBe('paused');
    expect(grants.getConnectionDirection(receiver, remote)?.link).toBeDefined();
  });

  it.each(['private re-pair', 'local pause and resume', 'peer leaves and rejoins'] as const)(
    'refuses a legacy HTTP body that crosses %s with the same public epoch', async change => {
      const { resolveAnnexHttpRoute } = await import('./annex-server');
      const route = resolveAnnexHttpRoute('POST', LEGACY)!;
      const req = Object.assign(new PassThrough(), { headers: {} });
      const res = { writeHead: vi.fn(), end: vi.fn<(body: string) => void>() };
      const principal = { fingerprint: OTHER, role: 'member', via: 'direct', pin: 'peer-pin' } as const;
      const original = fixture.peer!;
      const pending = route.handler({
        req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse,
        method: 'POST', url: LEGACY, mobilePrincipal: OTHER, principal, requireMtls: () => false,
        reauthorize: () => ({ ok: true, principal, fingerprint: OTHER, peer: fixture.peer! }),
      }, LEGACY.match(route.pattern)!);

      if (change === 'private re-pair') fixture.peer = freshSavedPairing(original);
      if (change === 'local pause and resume') {
        paused = true;
        devicesChanged();
        paused = false;
        devicesChanged();
      }
      if (change === 'peer leaves and rejoins') {
        fixture.peer = copySavedPairing(original, { ...original, role: 'controller' });
        devicesChanged();
        fixture.peer = original;
        devicesChanged();
      }
      req.end(Buffer.from(JSON.stringify(legacyRequest([inbound()]))));
      await pending;

      expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
      expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ error: 'pairing_changed' });
      expect(grants.getConnectionDirection(remote, receiver)).toBeUndefined();
    },
  );

  it('keeps the outbox waiting when a peer resumes before the empty legacy exchange completes', async () => {
    await grants.setConnectionLink(receiver, remote, true);
    await forwardAgentCall(receiver.agentId, `remote@${OTHER}`, 'Remote', 'send_message', { message: 'queued' });
    expect(waitingFor(OTHER)).toHaveLength(1);
    const desktop = otherDesktop([]);
    let probePaused = true, legacyExchanges = 0, calls = 0;
    post = async (machine, route, body) => {
      if (route === spec.capabilitiesPath && probePaused) {
        probePaused = false;
        return { status: 403, body: { error: CONNECTION_DIRECTIONS_PAUSED } };
      }
      if (route === LEGACY) {
        legacyExchanges++;
        expect(body.directions).toEqual([]);
        // This reply came from the original pairing, but the peer resumed and
        // received no directions in the controller-only exchange.
        return { status: 200, body: { applied: 0, directions: [], epoch: inboundRequest([]).epoch } };
      }
      if (route === AGENT_CALL) {
        expect([...desktop.records.values()]).toContainEqual(expect.objectContaining({
          from: expect.objectContaining({ agentId: receiver.agentId, machine: SELF }), link: true,
        }));
        calls++;
        return { status: 200, body: { result: { content: [] }, delivery: {
          callId: body.callId, state: 'delivered', receiptAt: new Date().toISOString(),
        } } };
      }
      return desktop.post(machine, route, body);
    };
    const timers = vi.spyOn(globalThis, 'setTimeout');
    connected = true;
    becameReachable!(OTHER);
    await vi.waitFor(() => { expect(timers.mock.calls.some(([, delay]) => delay === DELIVERY_RETRY_BASE_MS)).toBe(true); });
    expect(legacyExchanges).toBe(1);
    expect(calls).toBe(0);
    expect(waitingFor(OTHER)).toHaveLength(1);

    becameReachable!(OTHER);
    await vi.waitFor(() => { expect(waitingFor(OTHER)).toHaveLength(0); }, { timeout: 10_000 });
    expect(calls).toBe(1);
  });

  it.each(['legacy', 'replica'] as const)('rolls back %s names whose pairing ends before their atomic rename', async route => {
    const address = `remote@${OTHER}`;
    await rememberRemoteAgentName(address, 'Earlier name');
    const file = path.join(directory, 'annex-agent-names.json');
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.promises.open;
    let namesStaged = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (path.basename(String(args[0])).startsWith('.annex-agent-names.json.tmp-')) {
        namesStaged = true;
        fixture.peer = freshSavedPairing(fixture.peer!);
      }
      return handle;
    });
    const row = inbound({ from: { agentId: 'remote', machine: OTHER, name: 'Stale name' } });
    if (route === 'legacy') {
      expect(await receiveDirections(OTHER, legacyRequest([row]))).toMatchObject({ error: 'pairing_changed' });
    } else {
      await expect(receive(inboundRequest([row]))).rejects.toThrow('pairing changed');
    }
    expect(namesStaged).toBe(true);
    expect(grants.getConnectionDirection(remote, receiver)?.link).toBeDefined();
    expect(remoteAgentName(address)).toBe('Earlier name');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('discards a delayed pull from a replaced pairing without falling back', async () => {
    const desktop = otherDesktop([inbound()]);
    post = async (machine, route, body) => {
      const response = await desktop.post(machine, route, body);
      if (route === spec.syncPath && body.read !== false) fixture.peer = freshSavedPairing(fixture.peer!);
      return response;
    };
    connected = true;
    expect(await syncDirectionsOutcome(OTHER)).toBe('failed');
    expect(grants.listAllConnectionDirections()).toEqual([]);
    expect(desktop.posts.some(row => row.path === LEGACY)).toBe(false);
  });

  it('rejects an invalid epoch on a pull even when the response came from the pinned peer', async () => {
    const desktop = otherDesktop([]);
    const peer: ConnectionDirectionsReplicaPeer = {
      self: SELF, machine: OTHER, publication: captureControllerPublication(OTHER), paused: () => false,
      records: () => [], toWire: async () => inbound(), merge: vi.fn(async () => ({})),
    };
    await expect(exchangeConnectionDirections(peer, async (machine, route, body) => (
      route === spec.syncPath
        ? { status: 200, body: { version: 1, records: [inbound()], epoch: { sender: 'earlier', receiver: fixture.selfEpoch } } }
        : desktop.post(machine, route, body)
    ), () => true)).rejects.toThrow('response epoch mismatch');
    expect(peer.merge).not.toHaveBeenCalled();
  });
});
