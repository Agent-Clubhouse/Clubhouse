/** Desktop-to-desktop directions, scoped to the two authenticated endpoints. */
import { directionKey, type ConnectionDirection } from '../../shared/connection-grants';
import type { AnnexDeliveryEpoch } from '../../shared/annex-delivery';
import type { FederationPublicationGuard } from './dispatcher-federation-policy';
import { exchangeReplica, receiveReplica, replicaCapabilities, type ReplicaSpec, type ReplicaStore } from './replica-network';
import { isRecord } from '../../shared/records';

/** A direction as sent between machines: both ends name their machine. */
export interface WireDirection {
  from: { agentId: string; machine: string; name?: string };
  to: { agentId: string; machine: string; name?: string };
  disabledTools: string[];
  link: boolean;
  /** New peers distinguish a user link from agent sources; absent means legacy link. */
  userLink?: boolean;
  cardLink?: boolean;
  removedByUser?: boolean;
  agentLinks?: Array<{ agentId: string; machineId: string; createdAt: string; name?: string; removedAt?: string; removedByUser?: boolean }>;
  setByAgent?: string;
  toolsProtected?: boolean;
  updatedAt: string;
}

const agentId = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && !value.includes('@');
export const isTimestamp = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const endpoint = (value: unknown): boolean => isRecord(value) && agentId(value.agentId) && typeof value.machine === 'string';
const keyOf = (row: WireDirection) => directionKey(
  { agentId: row.from.agentId, machineId: row.from.machine.toLowerCase() },
  { agentId: row.to.agentId, machineId: row.to.machine.toLowerCase() },
);

/** A direction's required fields. Its links and names are checked where they are merged. */
export function isWireDirection(row: unknown): row is WireDirection {
  return isRecord(row) && endpoint(row.from) && endpoint(row.to) && typeof row.link === 'boolean'
    && Array.isArray(row.disabledTools) && isTimestamp(row.updatedAt);
}

function parseDirections(raw: unknown, max: number): WireDirection[] {
  if (!Array.isArray(raw) || raw.length > max || !raw.every(isWireDirection)) throw new Error('Invalid connection directions.');
  // The shared durable writer validates optional link metadata and clamps clock skew.
  return raw;
}

export const CONNECTION_DIRECTIONS_REPLICA: ReplicaSpec<WireDirection> = {
  noun: 'connection direction', plural: 'connection directions',
  // No controlFeature: this probe also says whether the peer has paused direction sync, before any are sent.
  capabilitiesPath: '/api/v1/network/connection-directions-capabilities', syncPath: '/api/v1/network/connection-directions',
  pageSize: 32, maxRecords: 250_000, parse: parseDirections, parseIncoming: parseDirections, keyOf,
};
const spec = CONNECTION_DIRECTIONS_REPLICA;
// Leave room inside the Annex agent-call body cap for the cursor and epoch envelope.
const PAGE_BYTES = 480 * 1024;
export const CONNECTION_DIRECTIONS_PAUSED = 'connection_directions_paused';
export const connectionDirectionsCapabilities = () => replicaCapabilities(spec);

export function validateConnectionDirectionsCapabilities(raw: unknown): void {
  if (!isRecord(raw) || Object.keys(raw).length) throw new Error('Invalid connection direction capability request.');
}

export interface ConnectionDirectionsReplicaPeer {
  self: string;
  machine: string;
  publication: FederationPublicationGuard;
  paused(): boolean;
  records(): ConnectionDirection[];
  toWire(direction: ConnectionDirection): Promise<WireDirection>;
  merge(records: WireDirection[], publication: FederationPublicationGuard): Promise<{ directionsPaused?: true }>;
}
type ReplicaPost = (machine: string, path: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
class ReplicaPausedError extends Error {}

function assertCurrent(peer: ConnectionDirectionsReplicaPeer, current: () => boolean): void {
  if (!peer.publication.current()) throw new Error('Connection direction pairing changed.');
  if (peer.paused()) throw new ReplicaPausedError('Connection direction sync is paused.');
  if (!current()) throw new Error('Connection direction pairing changed.');
}

function belongsToPair(from: string, to: string, peer: ConnectionDirectionsReplicaPeer): boolean {
  return from === peer.self && to === peer.machine || to === peer.self && from === peer.machine;
}

function reciprocal(raw: unknown, expected: AnnexDeliveryEpoch): boolean {
  return isRecord(raw) && Object.keys(raw).length === 2 && raw.sender === expected.receiver && raw.receiver === expected.sender;
}

function directionStore(peer: ConnectionDirectionsReplicaPeer, current: () => boolean): Pick<ReplicaStore<WireDirection>, 'migrate' | 'merge' | 'page'> {
  const address = (end: ConnectionDirection['from']) => ({ agentId: end.agentId, machineId: (end.machineId ?? peer.self).toLowerCase() });
  return {
    // The existing connection-grants.json remains the durable replica.
    migrate: async () => {},
    page: async after => {
      assertCurrent(peer, current);
      const rows = new Map<string, ConnectionDirection>();
      for (const direction of peer.records()) {
        const from = address(direction.from), to = address(direction.to);
        if (!belongsToPair(from.machineId, to.machineId, peer) || !agentId(from.agentId) || !agentId(to.agentId) || !isTimestamp(direction.updatedAt)) continue;
        const key = directionKey(from, to);
        if ((after === undefined || key > after) && !rows.has(key)) rows.set(key, direction);
      }
      const keys = [...rows.keys()].sort();
      const candidates = await Promise.all(keys.slice(0, spec.pageSize).map(key => peer.toWire(rows.get(key)!)));
      assertCurrent(peer, current);
      const records: WireDirection[] = [];
      let bytes = 0;
      for (const row of candidates) {
        const size = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (size > PAGE_BYTES) throw new Error('Connection direction exceeds the replica page limit.');
        bytes += size;
        if (bytes > PAGE_BYTES) break;
        records.push(row);
      }
      return { records, ...(keys.length > records.length && { next: keys[records.length - 1] }) };
    },
    merge: async (raw, source, exchangeCurrent = () => true) => {
      const active = () => peer.publication.current() && !peer.paused() && current() && exchangeCurrent();
      assertCurrent(peer, active);
      const rows = parseDirections(raw, spec.pageSize);
      if (source !== peer.machine || rows.some(row => !belongsToPair(row.from.machine.toLowerCase(), row.to.machine.toLowerCase(), peer))) {
        throw new Error('Connection direction source mismatch.');
      }
      if (rows.length) {
        const outcome = await peer.merge(rows, { epoch: peer.publication.epoch, current: active });
        if (outcome.directionsPaused) throw new ReplicaPausedError('Connection direction sync is paused.');
      }
      assertCurrent(peer, active);
    },
  };
}

export async function receiveConnectionDirections(peer: ConnectionDirectionsReplicaPeer, raw: unknown, current: () => boolean): Promise<Record<string, unknown>> {
  if (!isRecord(raw) || !reciprocal(raw.epoch, peer.publication.epoch)) throw new Error('Connection direction epoch mismatch.');
  const { epoch, ...request } = raw;
  const active = () => current() && peer.publication.current() && !peer.paused() && reciprocal(epoch, peer.publication.epoch);
  const result = await receiveReplica(spec, directionStore(peer, active), peer.machine, request, active);
  assertCurrent(peer, active);
  return { ...result, epoch: peer.publication.epoch };
}

export async function exchangeConnectionDirections(
  peer: ConnectionDirectionsReplicaPeer, post: ReplicaPost, current: () => boolean,
): Promise<'synced' | 'unsupported' | 'paused'> {
  const store = directionStore(peer, current);
  const send = async (path: string, body: Record<string, unknown>) => {
    assertCurrent(peer, current);
    const response = await post(peer.machine, path, body);
    assertCurrent(peer, current);
    if (response.status === 403 && isRecord(response.body) && response.body.error === CONNECTION_DIRECTIONS_PAUSED) {
      throw new ReplicaPausedError('Connection direction sync is paused on the peer.');
    }
    return response;
  };
  try {
    const probe = await send(spec.capabilitiesPath, {});
    if (probe.status === 404) return 'unsupported';
    if (probe.status !== 200) throw new Error(`Connection direction capability probe answered ${probe.status}.`);
    if (!isRecord(probe.body) || probe.body.version !== 1 || typeof probe.body.maxRecords !== 'number'
      || !Number.isSafeInteger(probe.body.maxRecords) || probe.body.maxRecords < spec.pageSize) return 'unsupported';

    async function* outgoing(): AsyncIterable<WireDirection[]> {
      let after: string | undefined;
      do {
        const page = await store.page(after);
        if (page.records.length) yield page.records;
        after = page.next;
      } while (after !== undefined);
    }
    await exchangeReplica(spec, store, peer.machine, outgoing(), async (path, body) => {
      const response = await send(path, { ...body, epoch: peer.publication.epoch });
      if (response.status !== 200) return response;
      if (!isRecord(response.body) || !reciprocal(response.body.epoch, peer.publication.epoch)) throw new Error('Connection direction response epoch mismatch.');
      const { epoch: _epoch, ...result } = response.body;
      if (result.version !== 1 || Object.keys(result).some(key => !['version', 'records', 'next'].includes(key))) throw new Error('Invalid connection direction response.');
      return { status: response.status, body: result };
    }, current);
    assertCurrent(peer, current);
    return 'synced';
  } catch (error) { // telemetry-exempt: pause is an outcome; other failures are logged by the exchange owner
    if (error instanceof ReplicaPausedError || (peer.publication.current() && peer.paused())) return 'paused';
    throw error;
  }
}
