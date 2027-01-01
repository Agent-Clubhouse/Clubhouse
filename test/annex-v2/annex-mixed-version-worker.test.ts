import * as net from 'net';
import { describe, it, vi } from 'vitest';

const negotiated = vi.hoisted(() => [] as Array<{ remote: unknown; selected: number | null }>);

// Synthetic future support, not a v3 implementation or a released legacy binary.
// Every observed snapshot in this matrix must still use the real shared v2 shape.
vi.mock('../../src/shared/annex-snapshot-protocol', async (original) => {
  const actual = await original<typeof import('../../src/shared/annex-snapshot-protocol')>();
  const range = { min: 2, max: 3 };
  return {
    ...actual,
    SNAPSHOT_VERSIONS: range,
    negotiateSnapshotVersion: (remote: unknown, local = range) => {
      const selected = actual.negotiateSnapshotVersion(remote, local);
      negotiated.push({ remote, selected });
      return selected;
    },
  };
});

// Reuse the existing fixture's isolated identity, pinned TLS and normal gates.
import { createInventoryPeer } from './reverse-inventory-peer';
import { rpcPeer } from './reverse-parity-fixture';

describe.runIf(process.env.CLUBHOUSE_ANNEX_INVENTORY_PEER === '1')('synthetic [2,3] inventory peer', () => {
  it('serves only the bounded representative matrix over IPC', async () => {
    const peer = await createInventoryPeer('B');
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const socket = net.connect(process.env.CLUBHOUSE_ANNEX_INVENTORY_IPC!);
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    let closed = false;
    const rpc = rpcPeer(socket, async (method, params) => {
      switch (method) {
        case 'info': return peer.info;
        case 'configure': return peer.configure(params as Parameters<typeof peer.configure>[0]);
        case 'status': return peer.status();
        case 'hasIncomingLink': return !!peer.connections().incoming?.link;
        case 'negotiated': return negotiated;
        case 'acceptOnlyFeatures': return peer.acceptOnlyFeatures(params as string[] | null);
        case 'wire': return peer.wire(params as Parameters<typeof peer.wire>[0]);
        case 'emit': return peer.emit(params as Parameters<typeof peer.emit>[0]);
        case 'driverState': return peer.driverState();
        case 'agentCall': return peer.agentCall(params as Parameters<typeof peer.agentCall>[0]);
        case 'stop':
          await peer.close();
          closed = true;
          setImmediate(stop);
          return true;
        default: throw new Error(`Unknown mixed-version fixture method: ${method}`);
      }
    });
    try { await stopped; }
    finally { if (!closed) await peer.close(); rpc.close(); }
  }, 180_000); // child-process [2,3] peer stays up serving the parent mixed-version matrix over IPC until the parent sends stop
});
