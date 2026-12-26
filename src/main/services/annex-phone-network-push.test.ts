import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { forgetNetworkTold, pushNetworkToPhones, tellPhoneNow } from './annex-phone-network-push';
import { NETWORK_UPDATED_EVENT } from './annex-progressive-snapshot';

interface Client {
  readyState: number;
  paired: boolean;
  frames: unknown[];
}

const network = vi.hoisted(() => ({
  server: null as { clients: Set<Client> } | null,
  fingerprints: new WeakMap<Client, string>(),
  phones: new Set<string>(),
  peers: new Set<string>(),
  members: new Set<string>(),
  view: { members: [] as string[], removals: [] as string[] },
  progressive: false,
  enabled: false,
  broadcast: vi.fn(),
}));

vi.mock('./annex-sockets', () => ({
  get wss() { return network.server; },
  wsPeerFingerprints: network.fingerprints,
  socketStillPaired: (client: Client) => client.paired,
  connectedPeerFingerprints: () => network.peers,
}));
vi.mock('./annex-live-frames', () => ({
  get progressiveSeen() { return network.progressive; },
  broadcastAndBuffer: network.broadcast,
  safeSend: (client: Client, frame: string) => {
    client.frames.push(JSON.parse(frame));
    return true;
  },
}));
vi.mock('./annex-phone-network', () => ({
  isPhoneMember: (fp: string) => network.phones.has(fp),
  networkForPhone: (fp: string) => ({ for: fp, joined: network.phones.has(fp) }),
}));
vi.mock('./annex-network-channel', () => ({ connectedMembers: () => network.members }));
vi.mock('./annex-network-membership', () => ({ currentView: () => network.view }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => network.enabled }));

beforeEach(() => {
  vi.useFakeTimers();
  network.broadcast.mockClear();
  network.server = { clients: new Set() };
  network.phones.clear();
  network.peers.clear();
  network.members.clear();
  network.view = { members: [], removals: [] };
  network.progressive = true;
  network.enabled = true;
});

afterEach(() => {
  forgetNetworkTold();
  vi.useRealTimers();
});

function connect(fp: string, readyState: number = WebSocket.OPEN): Client {
  const client: Client = { readyState, paired: true, frames: [] };
  network.server.clients.add(client);
  network.fingerprints.set(client, fp);
  return client;
}

// The unit-test ws alias only defines OPEN and CLOSED.
const nonOpen = [0 /* CONNECTING */, 2 /* CLOSING */, WebSocket.CLOSED];

function push() {
  pushNetworkToPhones();
  vi.advanceTimersByTime(100);
}

describe('tellPhoneNow', () => {
  it('immediately sends the requested view to every matching open connection, even for a nonmember', () => {
    const first = connect('a');
    const ignored = [connect('b'), ...nonOpen.map(state => connect('a', state))];
    const second = connect('a');
    tellPhoneNow('a');

    const frame = { type: 'network:changed', payload: { for: 'a', joined: false } };
    expect(first.frames).toEqual([frame]);
    expect(second.frames).toEqual([frame]);
    for (const client of ignored) expect(client.frames).toEqual([]);
    expect(network.broadcast).not.toHaveBeenCalled();
  });

  it('can run while the server is stopped', () => {
    network.server = null;
    expect(() => tellPhoneNow('a')).not.toThrow();
  });
});

describe('pushNetworkToPhones', () => {
  it('coalesces pushes for 100 ms and sends each open, still-paired member its own view', () => {
    network.phones.add('a').add('b');
    const a = connect('a');
    const b = connect('b');
    const removed = connect('a');
    const ignored = [removed, connect('other'), ...nonOpen.map(state => connect('b', state))];

    pushNetworkToPhones();
    vi.advanceTimersByTime(50);
    removed.paired = false;
    pushNetworkToPhones();
    vi.advanceTimersByTime(49);
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([]);
    expect(network.broadcast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(a.frames).toEqual([{ type: 'network:changed', payload: { for: 'a', joined: true } }]);
    expect(b.frames).toEqual([{ type: 'network:changed', payload: { for: 'b', joined: true } }]);
    for (const client of ignored) expect(client.frames).toEqual([]);
    expect(network.broadcast).toHaveBeenCalledExactlyOnceWith(NETWORK_UPDATED_EVENT, { patchVersion: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips both delivery and buffering if the server stops before the push', () => {
    network.phones.add('a');
    const client = connect('a');
    pushNetworkToPhones();
    network.server = null;
    vi.advanceTimersByTime(100);
    expect(client.frames).toEqual([]);
    expect(network.broadcast).not.toHaveBeenCalled();
  });

  it('requires both a progressive client and an enabled network to buffer changes', () => {
    network.phones.add('a');
    const client = connect('a');
    network.progressive = false;
    push();
    expect(client.frames).toHaveLength(1);
    network.progressive = true;
    network.enabled = false;
    push();
    expect(network.broadcast).not.toHaveBeenCalled();
    network.enabled = true;
    push();
    expect(network.broadcast).toHaveBeenCalledExactlyOnceWith(NETWORK_UPDATED_EVENT, { patchVersion: 1 });
  });

  it('buffers changes to members and removals, while direct messages repeat for unchanged views', () => {
    network.phones.add('a');
    const client = connect('a');
    push();
    push();
    expect(client.frames).toHaveLength(2);
    expect(network.broadcast).toHaveBeenCalledTimes(1);
    network.view.members.push('new');
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(2);
    network.view.removals.push('former');
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(3);
  });

  it('buffers the same view again after Annex forgets the previous delivery', () => {
    push();
    forgetNetworkTold();
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(2);
  });

  it('compares the case-insensitive union of online peers and channel members regardless of order', () => {
    network.peers.add('BB').add('aa');
    network.members.add('Aa').add('cc');
    push();
    network.peers = new Set(['CC']);
    network.members = new Set(['bb', 'AA']);
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(1);

    network.peers.add('dd');
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(2);
    network.members.delete('bb');
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(3);
    network.peers.delete('dd');
    network.peers.add('ee');
    push();
    expect(network.broadcast).toHaveBeenCalledTimes(4);
  });
});
