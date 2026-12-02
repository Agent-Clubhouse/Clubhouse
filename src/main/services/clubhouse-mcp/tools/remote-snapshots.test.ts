import { expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ peers: [] as Array<Record<string, unknown>>, satellites: [] as Array<Record<string, unknown>> }));
vi.mock('../../annex-client', () => ({ getSatellites: () => state.satellites }));
vi.mock('../../annex-peers', () => ({ listPeers: () => state.peers }));
vi.mock('../../annex-agent-calls', () => ({ isNetworkComputer: (fp: string) => fp.toLowerCase() !== 'phone' && fp.toLowerCase() !== 'outsider' }));
import { cachedComputers } from './remote-snapshots';

it('lists every other network computer, with no snapshot reported rather than dropped (#4011)', () => {
  const now = 1_000_000;
  state.peers = [{ fingerprint: 'AA', alias: 'Mini' }, { fingerprint: 'bb', alias: 'Studio' }, { fingerprint: 'outsider', alias: 'Old' }];
  state.satellites = [{ fingerprint: 'bb', alias: 'Studio', state: 'disconnected', snapshotAt: now - 30_000, snapshot: { projects: [] } }];
  expect(cachedComputers(now)).toEqual([
    { machine: { fingerprint: 'aa', name: 'Mini' }, freshness: { connection: 'unknown', snapshot: { source: 'cached', as_of: null, age_seconds: null } }, data: null },
    { machine: { fingerprint: 'bb', name: 'Studio' }, freshness: { connection: 'disconnected', snapshot: { source: 'cached', as_of: new Date(now - 30_000).toISOString(), age_seconds: 30 } }, data: { projects: [] } },
  ]);
});
