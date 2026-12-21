import { describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./log-service')>()),
  appLog: vi.fn(),
}));

import { startReplicaNetwork, type ReplicaSpec, type ReplicaStore } from './replica-network';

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
