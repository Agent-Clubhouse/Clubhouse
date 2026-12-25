import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionDirection } from '../../shared/connection-grants';
import type { AgentCallTransport } from './annex-agent-call-state';
import { pairedPeerLifetimes } from './annex-agent-call-peers';
import { devicesChanged } from './annex-device-signal';
import { createDirectionExchange, type DirectionExchangeHost } from './annex-direction-exchange';
import { peersFor } from './annex-direction-rows';
import type { WireDirection } from './connection-directions-network';

const SELF = Array(16).fill('aa').join(':');
const PEER = Array(16).fill('bb').join(':');
const OFFLINE = Array(16).fill('cc').join(':');
const PHONE = Array(16).fill('dd').join(':');
const epoch = { sender: 'here', receiver: 'there' };
const reciprocal = { sender: 'there', receiver: 'here' };
const time = '2026-01-01T00:00:00.000Z';
const local = { agentId: 'local', machine: SELF };
const remote = { agentId: 'remote', machine: PEER };
const incoming: WireDirection = { from: remote, to: local, link: true, disabledTools: [], updatedAt: time };
const saved: ConnectionDirection = {
  from: { agentId: 'local' }, to: { agentId: 'remote', machineId: PEER.toUpperCase() },
  link: { createdAt: time }, disabledTools: [], updatedAt: time,
};
const retired = { ...saved, from: { agentId: 'retired' } };
const other = { ...saved, to: { agentId: 'third', machineId: OFFLINE } };

let self: string, enabled: boolean, paired: boolean, published: boolean, lifecycle: number;
const learnNames = vi.fn(), put = vi.fn(), learn = vi.fn(), catchUp = vi.fn();
const post = vi.fn<AgentCallTransport['post']>();
const replica = vi.fn<AgentCallTransport['post']>();
const describeAgent = vi.fn<DirectionExchangeHost['describe']>();
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: self }) }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => enabled }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'here' }) }));
vi.mock('./annex-peers', () => ({
  listPeers: () => [
    { fingerprint: PEER.toUpperCase(), role: 'member', kind: 'desktop' },
    { fingerprint: OFFLINE, role: 'member', kind: 'desktop' },
    { fingerprint: PHONE, role: 'member', kind: 'phone' },
  ],
  trustOf: (peer: unknown) => peer,
}));
vi.mock('./annex-agent-names', () => ({
  remoteAgentName: () => undefined, learnNames: (...args: unknown[]) => learnNames(...args),
}));
vi.mock('./connection-grants-store', () => ({
  getConnectionDirection: () => undefined,
  connectionDirectionActive: (direction: ConnectionDirection) => direction !== retired,
  putConnectionDirection: (...args: unknown[]) => put(...args),
}));
vi.mock('./pairing-bindings', () => ({ capturePairing: () => () => paired }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: {} }));
vi.mock('./main-stall-monitor', () => ({ trackOperation: (_name: string, run: () => unknown) => run() }));

let transport: AgentCallTransport;
let exchange: ReturnType<typeof createDirectionExchange>;
let pairings: ReturnType<typeof pairedPeerLifetimes>;
let unwatch: () => void;
beforeEach(() => {
  self = SELF;
  enabled = paired = published = true;
  lifecycle = 1;
  put.mockResolvedValue(true);
  describeAgent.mockImplementation(async id => id === 'local' ? { name: 'Local' } : undefined);
  post.mockResolvedValue({ status: 200, body: { directions: [], epoch: reciprocal } });
  transport = {
    connected: machine => machine !== OFFLINE, supportsDurableDelivery: async () => true, post,
    machineName: () => 'Studio', onConnected: () => () => {},
  };
  pairings = pairedPeerLifetimes();
  exchange = createDirectionExchange({
    transport: () => transport, lifecycle: () => lifecycle, pairings, catchUp,
    listDirections: () => [other, retired, saved], describe: describeAgent,
    capturePublication: () => ({ epoch, current: () => published }),
    federation: () => ({ local: () => ({ agentId: 'dispatcher' }), learn }),
  });
  unwatch = exchange.watchDirectionPause();
});
afterEach(() => {
  unwatch();
  exchange.clear();
  vi.restoreAllMocks();
});

function membership(value: boolean) { enabled = value; devicesChanged(); }
const sync = () => exchange.syncDirectionsOutcome(PEER.toUpperCase());
const receive = (...directions: WireDirection[]) => exchange.receiveDirections(PEER, { v: 1, directions });

describe('peer and publication boundaries', () => {
  it('normalizes addresses, omits self and limits the share to this peer’s active pairing', async () => {
    expect(peersFor({ ...saved, from: { ...saved.from, machineId: SELF.toUpperCase() } }, SELF)).toEqual([PEER]);
    expect(await exchange.shareForAnswer(PEER.toUpperCase())).toEqual([
      expect.objectContaining({ from: { ...local, name: 'Local' }, to: remote }),
    ]);
    expect(await exchange.syncDirectionsOutcome(PHONE)).toBe('failed');
    expect(post).not.toHaveBeenCalled();
  });

  it('catches up connected network desktops once on resume, ignoring other presence changes', () => {
    membership(false);
    devicesChanged();
    expect(catchUp).not.toHaveBeenCalled();
    membership(true);
    devicesChanged();
    expect(catchUp.mock.calls).toEqual([[PEER]]);
  });

  it.each([
    ['binding', () => { paired = false; }],
    ['member lifetime', () => pairings.renew(PEER)],
    ['local identity', () => { self = OFFLINE; }],
    ['publication', () => { published = false; }],
  ] as const)('retires both authenticated request witnesses on a change of %s', async (_name, retire) => {
    const witness = exchange.captureConnectionDirectionsPublication(PEER.toUpperCase());
    const replicaCurrent = exchange.captureConnectionDirectionsReplicaCurrent(PEER);
    expect(replicaCurrent()).toBe(true);
    retire();
    expect(witness.current()).toBe(false);
    expect(replicaCurrent()).toBe(false);
    const raw = { v: 1, epoch: reciprocal, controller: {}, directions: [incoming] };
    expect(await exchange.receiveDirections(PEER, raw, Date.now(), witness)).toMatchObject({ status: 403, error: 'pairing_changed' });
    expect(learn).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('checks the receiver half of the publication epoch on requests and answers', async () => {
    const raw = { v: 1, epoch: { ...reciprocal, receiver: 'previous' }, controller: {}, directions: [incoming] };
    expect(await exchange.receiveDirections(PEER, raw)).toMatchObject({ status: 403, error: 'pairing_changed' });
    post.mockResolvedValueOnce({ status: 200, body: raw });
    expect(await sync()).toBe('failed');
    expect(learn).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('checks for missing local agents in either direction, including removed agent sources', async () => {
    const gone = { ...local, agentId: 'gone' };
    await receive({ ...incoming, to: gone }, { ...incoming, from: gone, to: remote }, {
      ...incoming, to: gone, link: false, userLink: false,
      agentLinks: [{ agentId: 'maker', machineId: PEER, createdAt: time, removedAt: time }],
    });
    expect(put).not.toHaveBeenCalled();
    expect(await receive({ ...incoming, from: local, to: remote })).toEqual({ applied: 1 });
    expect(put.mock.calls[0][0]).toMatchObject({ from: saved.from, to: { agentId: 'remote', machineId: PEER } });
  });

  it('accepts the longest valid names and ids, without promoting an agent tombstone to a live source', async () => {
    const name = 'a'.repeat(200);
    const maker = { agentId: 'b'.repeat(200), machineId: PEER, name, createdAt: time, removedAt: time };
    expect(await receive({
      ...incoming, from: { ...remote, name }, userLink: false, link: false, agentLinks: [maker],
    })).toEqual({ applied: 1 });
    expect(put.mock.calls[0][0]).toEqual({ from: { agentId: 'remote', machineId: PEER }, to: saved.from,
      updatedAt: time, disabledTools: [], agentLinks: [maker] });
    expect(learnNames.mock.calls[0][0]).toEqual({ [`remote@${PEER}`]: name });
  });

  it('does not count rejected writes or learn their names', async () => {
    put.mockResolvedValueOnce(false);
    expect(await receive({ ...incoming, from: { ...remote, name: 'Uncommitted' } }, incoming)).toEqual({ applied: 1 });
    expect(put).toHaveBeenCalledTimes(2);
    expect(learnNames.mock.calls[0][0]).toEqual({});
  });

  it('fences writes after agent lookup and the final answer after name publication', async () => {
    describeAgent.mockImplementationOnce(async () => { paired = false; return { name: 'Local' }; });
    expect(await receive(incoming)).toMatchObject({ status: 403, error: 'pairing_changed' });
    expect(put).not.toHaveBeenCalled();
    paired = true;
    learnNames.mockImplementationOnce(async () => { published = false; });
    expect(await receive({ ...incoming, from: { ...remote, name: 'Remote' } })).toMatchObject({ status: 403, error: 'pairing_changed' });
    expect(put).toHaveBeenCalledOnce();
  });
});

describe('the last valid exchange determines whether a waiting message can go', () => {
  it('does not send queued work from a previous service lifetime', async () => {
    const pending = sync();
    lifecycle++;
    expect(await pending).toBe('failed');
    expect(post).not.toHaveBeenCalled();
  });

  it('reports a failed presence-only exchange to a still-current controller', async () => {
    post.mockResolvedValueOnce({ status: 503, body: null });
    await expect(exchange.syncLegacyFederationController(PEER, () => true)).rejects.toThrow(/exchange failed/);
    expect(post.mock.calls[0][2].directions).toEqual([]);
  });

  it('discards a successful answer from a replaced transport before learning its controller', async () => {
    post.mockImplementationOnce(async () => {
      transport = { ...transport };
      return { status: 200, body: { epoch: reciprocal, controller: {}, directions: [incoming] } };
    });
    expect(await sync()).toBe('failed');
    expect(learn).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('rechecks authority after learning the controller even when the peer reports a pause', async () => {
    post.mockResolvedValueOnce({ status: 200, body: { epoch: reciprocal, controller: {}, directionsPaused: true } });
    learn.mockImplementationOnce(async () => { published = false; });
    expect(await sync()).toBe('failed');
    expect(learn).toHaveBeenCalledOnce();
  });

  it('discards an obsolete share before sending and a stale answer before reading its rows', async () => {
    const cycle = () => { membership(false); membership(true); };
    describeAgent.mockImplementationOnce(async () => { cycle(); return { name: 'Local' }; });
    expect(await sync()).toBe('failed');
    expect(post).not.toHaveBeenCalled();
    post.mockImplementationOnce(async () => {
      cycle();
      return { status: 200, body: { epoch: reciprocal, directions: [incoming] } };
    });
    expect(await sync()).toBe('failed');
    expect(put).not.toHaveBeenCalled();
    expect(describeAgent).toHaveBeenCalledTimes(2);
  });

  it('pushes and pulls active rows over the negotiated replica without a second legacy exchange', async () => {
    transport.postDirectionReplica = replica;
    replica.mockResolvedValueOnce({ status: 200, body: { version: 1, maxRecords: 32 } })
      .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: reciprocal } })
      .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: reciprocal, records: [incoming] } });
    expect(await sync()).toBe('synced');
    expect(replica.mock.calls.map(call => call[2])).toEqual([
      {}, { version: 1, read: false, epoch, records: [expect.objectContaining({ to: remote })] }, { version: 1, epoch },
    ]);
    expect(put).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });

  it('requires fresh pause confirmation after a replica refusal and shares only presence in the fallback', async () => {
    transport.postDirectionReplica = replica;
    replica.mockResolvedValue({ status: 403, body: { error: 'connection_directions_paused' } });
    post.mockResolvedValueOnce({ status: 200, body: { epoch: reciprocal, directions: [incoming] } })
      .mockResolvedValueOnce({ status: 200, body: { epoch: reciprocal, directionsPaused: true } });
    expect(await sync()).toBe('failed');
    expect(await sync()).toBe('paused');
    expect(post.mock.calls.map(call => call[2].directions)).toEqual([[], []]);
    expect(put).not.toHaveBeenCalled();
  });
});
