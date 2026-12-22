import { describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./log-service')>()),
  appLog: vi.fn(),
}));

import { startReplicaNetwork, type ReplicaSpec, type ReplicaStore } from './replica-network';
import { CONNECTION_DIRECTIONS_REPLICA } from './connection-directions-network';
import { FEDERATION_CONTROLLER_REPLICA, federationControllerCapabilities } from './dispatcher-federation-network';
import { LINKED_PROJECT_STATE_REPLICA, linkedProjectStateCapabilities } from './linked-project-state-network';
import { PROJECT_LINKS_REPLICA, projectLinksCapabilities } from './project-links-network';

interface Row { id: string }
const spec: ReplicaSpec<Row> = {
  noun: 'row', plural: 'rows', capabilitiesPath: '/caps', syncPath: '/sync', pageSize: 1, maxRecords: 10,
  parse: (raw) => (Array.isArray(raw) ? raw as Row[] : []), parseIncoming: (raw) => (Array.isArray(raw) ? raw as Row[] : []),
  keyOf: (row) => row.id,
};

describe('publishing a replica in pages', () => {
  it('leaves out a record that stopped being shareable while an earlier page was sent', async () => {
    const rows: Row[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const shareable = new Set(['a', 'b', 'c']);
    const store: ReplicaStore<Row> = {
      migrate: async () => {}, records: () => rows, publishable: () => rows.filter((r) => shareable.has(r.id)),
      page: () => ({ records: [] }), merge: async () => {}, onChange: () => () => {},
    };
    const pushed: string[] = [];
    let pulled = false;
    const post = vi.fn(async (_machine: string, path: string, body: Record<string, unknown>) => {
      if (path === '/caps') return { status: 200, body: { version: 1, maxRecords: 10 } };
      if (body.read === false) {
        const page = body.records as Row[];
        pushed.push(...page.map((r) => r.id));
        // The pairing behind "b" ends while the first page is in flight.
        if (page[0]?.id === 'a') shareable.delete('b');
        return { status: 200, body: { version: 1 } };
      }
      pulled = true;
      return { status: 200, body: { version: 1, records: [] } };
    });
    const stop = startReplicaNetwork(spec, store, {
      transport: { connected: () => true, post, onConnected: () => () => {} },
      members: () => ['m'], isMember: () => true, pairing: () => 'p', onMembershipChanged: () => () => {},
    });
    try {
      await vi.waitFor(() => expect(pulled).toBe(true));
      expect(pushed).toEqual(['a', 'c']);
    } finally { stop(); }
  });

  it('starts each synchronous publication before yielding and drops rows retired before the next page', async () => {
    const rows: Row[] = [{ id: 'a' }, { id: 'b' }];
    const shareable = new Set(['a', 'b']);
    const pushed: Array<{ id: string; eligibleAtPost: boolean }> = [];
    let reads = 0, pulled = false;
    const store: ReplicaStore<Row> = {
      migrate: async () => {}, records: () => rows,
      publishable: () => {
        if (++reads === 2) {
          queueMicrotask(() => { shareable.clear(); });
        }
        return rows.filter(row => shareable.has(row.id));
      },
      page: () => ({ records: [] }), merge: async () => {}, onChange: () => () => {},
    };
    const post = async (_machine: string, path: string, body: Record<string, unknown>) => {
      if (path === spec.capabilitiesPath) return { status: 200, body: { version: 1, maxRecords: spec.pageSize } };
      if (body.read === false) {
        for (const { id } of spec.parse(body.records, spec.pageSize)) pushed.push({ id, eligibleAtPost: shareable.has(id) });
        return { status: 200, body: { version: 1 } };
      }
      pulled = true;
      return { status: 200, body: { version: 1, records: [] } };
    };
    const stop = startReplicaNetwork(spec, store, {
      transport: { connected: () => true, post, onConnected: () => () => {} },
      members: () => ['m'], isMember: () => true, pairing: () => 'destination-pairing', onMembershipChanged: () => () => {},
    });
    try {
      await vi.waitFor(() => { expect(pulled).toBe(true); });
      expect(pushed).toEqual([{ id: 'a', eligibleAtPost: true }]);
    } finally { stop(); }
  });
});

describe('replica capability from the control connection (#5526)', () => {
  const negotiable: ReplicaSpec<Row> = { ...spec, controlFeature: 'replicated-sets-v1' };
  /** One peer: whether its control connection agreed to the feature, and what its HTTP routes answer. */
  function peer(start: { agreed: boolean; probe: number }) {
    const state = { ...start, sync: 200 };
    let reachable = (_machine: string) => {}, changed = () => {}, members = () => {};
    const store: ReplicaStore<Row> = {
      migrate: async () => {}, records: () => [{ id: 'a' }], page: () => ({ records: [] }), merge: async () => {},
      onChange: (listener) => { changed = () => { listener({ recordsChanged: true }); }; return () => {}; },
    };
    const paths: string[] = [];
    const post = async (_machine: string, path: string, body: Record<string, unknown>) => {
      paths.push(path);
      if (path === spec.capabilitiesPath) return { status: state.probe, body: { version: 1, maxRecords: spec.pageSize } };
      return { status: state.sync, body: body.read === false ? { version: 1 } : { version: 1, records: [] } };
    };
    const onSynced = vi.fn(), onUnsupported = vi.fn(async () => {});
    const run = (replica = negotiable) => startReplicaNetwork(replica, store, {
      transport: {
        connected: () => true, post, onConnected: (listener) => { reachable = listener; return () => {}; },
        peerAgreedFeature: (_machine, feature) => state.agreed && feature === 'replicated-sets-v1',
      },
      members: () => ['m'], isMember: () => true, pairing: () => 'p', onSynced, onUnsupported,
      onMembershipChanged: (listener) => { members = listener; return () => {}; },
    });
    /** Runs `act`, then waits for the pass it starts to end as synced or not supported. */
    const pass = async (outcome: 'synced' | 'unsupported', act: () => void) => {
      paths.length = 0; onSynced.mockClear(); onUnsupported.mockClear();
      act();
      await vi.waitFor(() => {
        if (outcome === 'synced') expect(onSynced).toHaveBeenLastCalledWith('m', true);
        else expect(onUnsupported).toHaveBeenCalled();
      });
      return [...paths];
    };
    return { state, paths, onSynced, run, pass, reconnect: () => reachable('m'), change: () => changed(), membership: () => members() };
  }
  const sync = [spec.syncPath, spec.syncPath], probed = [spec.capabilitiesPath, ...sync];

  it('new with new: syncs with no capability request, on start, change, reconnect and membership change', async () => {
    const p = peer({ agreed: true, probe: 500 });
    let stop = () => {};
    try {
      expect(await p.pass('synced', () => { stop = p.run(); })).toEqual(sync);
      expect(await p.pass('synced', p.change)).toEqual(sync);
      expect(await p.pass('synced', p.reconnect)).toEqual(sync);
      expect(await p.pass('synced', p.membership)).toEqual(sync);
    } finally { stop(); }
  });

  it('new with old: asks over HTTP once per connection, and a 404 stays unsupported', async () => {
    const p = peer({ agreed: false, probe: 404 });
    let stop = () => {};
    try {
      expect(await p.pass('unsupported', () => { stop = p.run(); })).toEqual([spec.capabilitiesPath]);
      expect(await p.pass('unsupported', p.change)).toEqual([]);
      expect(p.onSynced).not.toHaveBeenCalledWith('m', true);
      expect(await p.pass('unsupported', p.membership)).toEqual([spec.capabilitiesPath]);
    } finally { stop(); }
  });

  it('a reconnect uses the new connection: downgrade, then upgrade', async () => {
    const p = peer({ agreed: true, probe: 404 });
    let stop = () => {};
    try {
      expect(await p.pass('synced', () => { stop = p.run(); })).toEqual(sync);
      p.state.agreed = false;
      expect(await p.pass('unsupported', p.reconnect)).toEqual([spec.capabilitiesPath]);
      p.state.agreed = true;
      expect(await p.pass('synced', p.reconnect)).toEqual(sync);
    } finally { stop(); }
  });

  it('does not keep the agreement after the control connection drops', async () => {
    const p = peer({ agreed: true, probe: 200 });
    let stop = () => {};
    try {
      await p.pass('synced', () => { stop = p.run(); });
      p.state.agreed = false;
      expect(await p.pass('synced', p.change)).toEqual(probed);
      expect(await p.pass('synced', p.change)).toEqual(sync);
    } finally { stop(); }
  });

  it('an agreed peer that refuses the sync (paused or not a member) is not synced', async () => {
    const p = peer({ agreed: true, probe: 200 });
    p.state.sync = 403;
    const stop = p.run();
    try {
      await vi.waitFor(() => expect(p.onSynced).toHaveBeenCalledWith('m', false));
      expect(p.paths).toEqual([spec.syncPath]);
      p.state.sync = 200;
      expect(await p.pass('synced', p.reconnect)).toEqual(sync);
    } finally { stop(); }
  });

  it('a failed capability request is not kept', async () => {
    const p = peer({ agreed: false, probe: 503 });
    const stop = p.run();
    try {
      await vi.waitFor(() => expect(p.onSynced).toHaveBeenCalledWith('m', false));
      p.state.probe = 200;
      expect(await p.pass('synced', p.change)).toEqual(probed);
    } finally { stop(); }
  });

  it('a set that names no feature is always asked about', async () => {
    const p = peer({ agreed: true, probe: 200 });
    let stop = () => {};
    try {
      expect(await p.pass('synced', () => { stop = p.run(spec); })).toEqual(probed);
    } finally { stop(); }
  });

  // What `replicated-sets-v1` promises to peers already running it. A change here needs a new feature name.
  it('covers exactly these sets, at these versions and page sizes', () => {
    for (const covered of [PROJECT_LINKS_REPLICA, LINKED_PROJECT_STATE_REPLICA, FEDERATION_CONTROLLER_REPLICA]) {
      expect(covered.controlFeature).toBe('replicated-sets-v1');
    }
    expect(projectLinksCapabilities()).toEqual({ version: 1, maxRecords: 200 });
    expect(linkedProjectStateCapabilities()).toEqual({ version: 1, maxRecords: 200 });
    expect(federationControllerCapabilities()).toEqual({ version: 1, maxRecords: 1 });
    // Its capability request also reports a pause.
    expect(CONNECTION_DIRECTIONS_REPLICA.controlFeature).toBeUndefined();
  });
});
