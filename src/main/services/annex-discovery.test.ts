import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MdnsErrorInfo } from './annex-mdns';

const mdns = vi.hoisted(() => ({
  instances: [] as Array<{ failed: (info: MdnsErrorInfo) => void; announce: (service: unknown) => Promise<void>; stopped: boolean }>,
}));
vi.mock('./annex-mdns', () => ({
  createBonjour: (_role: string, failed: (info: MdnsErrorInfo) => void) => {
    const instance = { failed, announce: async () => {}, stopped: false } as (typeof mdns.instances)[number];
    mdns.instances.push(instance);
    return {
      find: (_query: unknown, found: (service: unknown) => Promise<void>) => { instance.announce = found; return { stop: () => {} }; },
      destroy: () => { instance.stopped = true; },
    };
  },
  stopMdnsPart: (_namespace: string, _message: string, stop: () => void) => stop(),
}));
const plainGet = vi.hoisted(() => vi.fn());
vi.mock('./annex-request', () => ({ plainGet }));
vi.mock('./annex-network-profile', () => ({ annexNetworkProfile: () => ({ advertise: true }) }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ loopbackOnly: false }) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'own' }) }));
const peers = vi.hoisted(() => ({ getPeer: vi.fn(), controlledFromHere: vi.fn(() => true) }));
vi.mock('./annex-peers', () => peers);
vi.mock('../telemetry/annex-telemetry', () => ({ recordDiscover: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { AnnexDiscovery } from './annex-discovery';

const SERVICE = { port: 4100, addresses: ['192.168.1.50'], txt: { pairingPort: '4200' } };
const ADDRESS = { host: '192.168.1.50', mainPort: 4100, pairingPort: 4200 };

describe('AnnexDiscovery', () => {
  const paired = vi.fn();
  const changed = vi.fn();
  let discovery: AnnexDiscovery;

  beforeEach(() => {
    vi.useFakeTimers();
    mdns.instances.length = 0;
    vi.clearAllMocks();
    peers.getPeer.mockReturnValue(undefined);
    plainGet.mockResolvedValue({ status: 200, body: JSON.stringify({ fingerprint: 'fp', alias: 'Studio' }) });
    discovery = new AnnexDiscovery({ paired, changed });
    discovery.start();
  });
  afterEach(() => {
    discovery.stop();
    vi.useRealTimers();
  });

  it('makes a new socket a while after one that could not start, and keeps what it found', async () => {
    await mdns.instances[0].announce(SERVICE);
    mdns.instances[0].failed({ fatal: false, code: 'EHOSTUNREACH' });
    vi.advanceTimersByTime(60_000);
    expect(mdns.instances).toHaveLength(1);

    mdns.instances[0].failed({ fatal: true, code: 'EADDRINUSE' });
    vi.advanceTimersByTime(29_999);
    expect(mdns.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(mdns.instances.map((instance) => instance.stopped)).toEqual([true, false]);
    expect(discovery.list()).toEqual([expect.objectContaining({ alias: 'Studio', ...ADDRESS })]);
  });

  it('does not come back after it is stopped', () => {
    mdns.instances[0].failed({ fatal: true, code: 'EADDRINUSE' });
    discovery.stop();
    vi.advanceTimersByTime(60_000);
    expect(mdns.instances).toHaveLength(1);
  });

  it('ignores an answer that arrives after a restart, which asks again', async () => {
    let answer!: (response: unknown) => void;
    plainGet.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const pending = mdns.instances[0].announce(SERVICE);
    discovery.stop();
    discovery.start();
    answer({ status: 200, body: JSON.stringify({ fingerprint: 'fp' }) });
    await pending;
    expect(discovery.list()).toEqual([]);
    await mdns.instances[1].announce(SERVICE);
    expect(discovery.list()).toHaveLength(1);
  });

  it('hands over a computer once it is paired, and stops listing it', async () => {
    await mdns.instances[0].announce(SERVICE);
    expect(changed).toHaveBeenCalledTimes(1);
    const peer = { fingerprint: 'fp', role: 'member' };
    peers.getPeer.mockReturnValue(peer);
    await mdns.instances[0].announce(SERVICE);
    expect(discovery.list()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(paired).toHaveBeenCalledExactlyOnceWith(peer, ADDRESS);
  });

  it.each([
    ['refuses', { status: 500, body: '' }],
    ['does not say who it is', { status: 200, body: '{}' }],
    ['answers with something else', { status: 200, body: '<html>' }],
  ])('does not list a computer that %s', async (_what, response) => {
    plainGet.mockResolvedValue(response);
    await mdns.instances[0].announce(SERVICE);
    expect(discovery.list()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });
});
