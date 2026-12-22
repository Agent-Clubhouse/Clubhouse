/**
 * Replicated record sets shared by Annex Network computers, such as project
 * links and linked project state. The pinned-member REST replication precedent
 * from group-project-network, with agent-delivery-capabilities-style probing.
 * /network remains strictly membership-only. Unsupported peers can use an
 * optional compatibility exchange.
 *
 * Each set is a durable replica whose merge is idempotent and commutative, so
 * a computer pushes its full set in bounded pages, then pulls the other's by
 * cursor, on connect, reconnect, membership change and local change.
 */
import type { ControlFeature } from '../../shared/annex-control-protocol';
import { appLog } from './log-service';
import { createPeerReconnectScheduler, type PeerReconnectScheduler } from './peer-reconnect-scheduler';

export interface ReplicaChange { source?: string; recordsChanged: boolean }
type ReplicaPage<R> = { records: R[]; next?: string };
export interface ReplicaStore<R> {
  migrate(): Promise<unknown>;
  records(): R[];
  /** What this computer shares, when it keeps some records to itself; else every record. */
  publishable?(): R[];
  page(after?: string): ReplicaPage<R> | Promise<ReplicaPage<R>>;
  merge(raw: unknown, source: string, current?: () => boolean): Promise<unknown>;
  onChange(listener: (change: ReplicaChange) => void): () => void;
}
export interface ReplicaSpec<R> {
  /** Singular and plural nouns for errors and logs, e.g. "project link" / "project links". */
  noun: string;
  plural: string;
  capabilitiesPath: string;
  /** Agreed on the live control connection, it stands in for the capability request (#5526). Absent: always ask. */
  controlFeature?: ControlFeature;
  syncPath: string;
  pageSize: number;
  maxRecords: number;
  parse(raw: unknown, max: number): R[];
  /** `parse`, without records clocked too far ahead. */
  parseIncoming(raw: unknown, max: number): R[];
  /** The record's sort key; page cursors are keys. */
  keyOf(record: R): string;
}
interface ReplicaTransportResponse {
  status: number;
  body: unknown;
  /** A protocol-specific recovery can complete this pass without changing cached capability. */
  handleRefusal?(current: () => boolean): Promise<boolean>;
}
export interface ReplicaNetworkOptions {
  reconnect?: PeerReconnectScheduler;
  transport: {
    connected(machine: string): boolean;
    post(machine: string, path: string, body: Record<string, unknown>): Promise<ReplicaTransportResponse>;
    onConnected(listener: (machine: string) => void): () => void;
    /** Whether a control connection open to that computer now agreed to `feature`. Read per pass, never kept. */
    peerAgreedFeature?(machine: string, feature: ControlFeature): boolean;
  };
  members(): string[];
  isMember(machine: string): boolean;
  /** A pin or pairing change invalidates in-flight publications. */
  pairing(machine: string): string | undefined;
  onMembershipChanged(listener: () => void): () => void;
  /**
   * A machine's records are fully synced (pushed and pulled with no error) or no
   * longer known to be: a reconnect, a pairing change, a failure, or a peer
   * without this sync. Readers who would conclude "absent" from the records need it.
   */
  onSynced?(machine: string, synced: boolean): void;
  /** Optional exchange for an online peer whose capability probe reported no support. */
  onUnsupported?(machine: string, current: () => boolean): Promise<void>;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const replicaCapabilities = (spec: Pick<ReplicaSpec<unknown>, 'pageSize'>) => ({ version: 1 as const, maxRecords: spec.pageSize });

/** Called only after annex-server authenticates a currently pinned member desktop. */
export async function receiveReplica<R>(spec: ReplicaSpec<R>, store: Pick<ReplicaStore<R>, 'migrate' | 'merge' | 'page'>, source: string, raw: unknown, current: () => boolean): Promise<Record<string, unknown>> {
  const changed = `${capital(spec.noun)} pairing changed.`;
  if (!object(raw) || raw.version !== 1 || Object.keys(raw).some((k) => !['version', 'records', 'after', 'read'].includes(k))
    || raw.read !== undefined && typeof raw.read !== 'boolean'
    || raw.after !== undefined && (typeof raw.after !== 'string' || raw.after.length > 2300)) throw new Error(`Invalid ${spec.plural} request.`);
  const records = raw.records === undefined ? [] : spec.parseIncoming(raw.records, spec.pageSize);
  if (!current()) throw new Error(changed);
  await store.migrate();
  if (!current()) throw new Error(changed);
  if (records.length) await store.merge(records, source, current);
  if (!current()) throw new Error(changed);
  if (raw.read === false) return { version: 1 };
  const page = await store.page(raw.after as string | undefined);
  if (!current()) throw new Error(changed);
  return { version: 1, ...page };
}

function* publishedPages<R>(spec: ReplicaSpec<R>, store: ReplicaStore<R>): Iterable<R[]> {
  const records = store.publishable?.() ?? store.records();
  for (let i = 0; i < records.length; i += spec.pageSize) {
    let page = records.slice(i, i + spec.pageSize);
    // A record can stop being shareable while an earlier page is awaited.
    if (store.publishable) {
      const still = new Set(store.publishable().map((record) => spec.keyOf(record)));
      page = page.filter((record) => still.has(spec.keyOf(record)));
    }
    if (page.length) yield page;
  }
}

/** One ordered push/pull on a negotiated transport, for hosts that already own a sync lifecycle. */
export async function exchangeReplica<R>(
  spec: ReplicaSpec<R>, store: Pick<ReplicaStore<R>, 'merge'>, machine: string,
  outgoing: Iterable<R[]> | AsyncIterable<R[]>, post: (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>,
  current: () => boolean,
): Promise<void> {
  const noun = capital(spec.noun);
  const publish = async (records: R[]) => {
    const response = await post(spec.syncPath, { version: 1, read: false, records });
    if (response.status !== 200) throw new Error(`${noun} publication answered ${response.status}.`);
  };
  // Synchronous sources check eligibility as they yield. Call post in the
  // same turn, before a named peer pairing can end in a queued continuation.
  if (Symbol.iterator in outgoing) {
    for (const records of outgoing) await publish(records);
  } else {
    for await (const records of outgoing) await publish(records);
  }

  let after: string | undefined, pages = 0;
  do {
    if (++pages > Math.ceil(spec.maxRecords / spec.pageSize) + 1) throw new Error(`Too many ${spec.noun} pages.`);
    const response = await post(spec.syncPath, { version: 1, ...(after !== undefined && { after }) });
    const body = response.body;
    if (response.status !== 200 || !object(body) || body.version !== 1
      || body.next !== undefined && (typeof body.next !== 'string' || body.next.length > 2300 || after !== undefined && body.next <= after)) throw new Error(`Invalid ${spec.noun} sync response.`);
    const rows = spec.parse(body.records, spec.pageSize);
    // Cursors describe the original page, including records skipped for clock skew.
    if (body.next !== undefined && (!rows.length || body.next !== spec.keyOf(rows[rows.length - 1]))) throw new Error(`Empty ${spec.noun} sync page.`);
    await store.merge(spec.parseIncoming(rows, spec.pageSize), machine, current);
    after = body.next as string | undefined;
  } while (after !== undefined && current());
}

export function startReplicaNetwork<R>(spec: ReplicaSpec<R>, store: ReplicaStore<R>, options: ReplicaNetworkOptions): () => void {
  const Noun = capital(spec.noun);
  let stopped = false;
  const capabilities = new Map<string, { pairing: string | undefined; supported: boolean }>();
  const generations = new Map<string, number>();
  const running = new Set<string>(), dirty = new Set<string>();
  const reconnectScheduler = options.reconnect ?? createPeerReconnectScheduler((listener) => options.transport.onConnected(listener));
  const handledRefusal = Symbol();
  const setSynced = (machine: string, synced: boolean) => options.onSynced?.(machine.toLowerCase(), synced);
  const online = (machine: string) => !stopped && options.isMember(machine) && options.transport.connected(machine);
  const queue = (machine: string) => {
    machine = machine.toLowerCase();
    if (!online(machine)) return;
    if (!generations.has(machine)) generations.set(machine, 0);
    dirty.add(machine);
    if (!running.has(machine)) void sync(machine);
  };
  const sync = async (machine: string): Promise<void> => {
    running.add(machine);
    const pairing = options.pairing(machine), generation = generations.get(machine);
    const current = () => online(machine) && options.pairing(machine) === pairing && generations.get(machine) === generation;
    const post = async (path: string, body: Record<string, unknown>) => {
      if (!current()) throw new Error(`${Noun} pairing changed.`);
      const response = await options.transport.post(machine, path, body);
      if (!current()) throw new Error(`${Noun} pairing changed.`);
      if (response.handleRefusal && await response.handleRefusal(current)) throw handledRefusal;
      return response;
    };
    try {
      await store.migrate();
      while (current() && dirty.delete(machine)) {
        // Static support only: a pause or refusal is still the sync request's own answer.
        const agreed = !!spec.controlFeature && options.transport.peerAgreedFeature?.(machine, spec.controlFeature) === true;
        let capability = capabilities.get(machine);
        if (!agreed && (!capability || capability.pairing !== pairing)) {
          const probe = await post(spec.capabilitiesPath, {});
          if (probe.status !== 404 && probe.status !== 200) throw new Error(`${Noun} capability probe answered ${probe.status}.`);
          capability = {
            pairing,
            supported: probe.status === 200 && object(probe.body) && probe.body.version === 1
              && typeof probe.body.maxRecords === 'number' && probe.body.maxRecords >= spec.pageSize,
          };
          capabilities.set(machine, capability);
        }
        if (!agreed && !capability?.supported) {
          setSynced(machine, false);
          if (current()) await options.onUnsupported?.(machine, current);
          continue;
        }
        await exchangeReplica(spec, store, machine, publishedPages(spec, store), post, current);
        if (current()) setSynced(machine, true);
      }
    } catch (error) { // telemetry-exempt: a failed sync is retried; no project paths or records are logged
      setSynced(machine, false);
      if (error === handledRefusal) return;
      appLog('core:annex', 'warn', `${capital(spec.plural)} could not synchronize`, { meta: { machine, error: error instanceof Error ? error.message : String(error) } });
      if (current() && !reconnect.hasRetry(machine)) reconnect.scheduleRetry(machine, 30_000);
    } finally {
      running.delete(machine);
      if (dirty.has(machine) && online(machine) && !reconnect.hasRetry(machine)) queue(machine);
    }
  };
  const reconnect = reconnectScheduler.subscribe({
    onReachable(machine) {
      generations.set(machine, (generations.get(machine) ?? 0) + 1);
      capabilities.delete(machine);
      setSynced(machine, false);
      queue(machine);
    },
    onRetry: queue,
  });
  const offChanged = store.onChange((change) => {
    if (!change.recordsChanged) return;
    for (const machine of options.members()) if (machine.toLowerCase() !== change.source) queue(machine);
  });
  const offMembers = options.onMembershipChanged(() => {
    capabilities.clear();
    for (const machine of options.members()) { generations.set(machine, (generations.get(machine) ?? 0) + 1); setSynced(machine, false); }
    for (const machine of generations.keys()) {
      if (options.isMember(machine) || !reconnect.hasRetry(machine)) continue;
      reconnect.cancelRetry(machine);
      dirty.delete(machine);
    }
    for (const machine of options.members()) queue(machine);
  });
  for (const machine of options.members()) queue(machine);
  // Import saved state even when no other computer is connected yet.
  void store.migrate().catch((error) => appLog('core:annex', 'warn', `${Noun} migration failed`, { meta: { error: error instanceof Error ? error.message : String(error) } }));
  return () => {
    stopped = true;
    reconnect.unsubscribe();
    if (!options.reconnect) reconnectScheduler.stop();
    offChanged();
    offMembers();
    for (const machine of options.members()) setSynced(machine, false);
    dirty.clear(); capabilities.clear();
  };
}
