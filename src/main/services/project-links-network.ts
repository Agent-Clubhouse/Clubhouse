/**
 * Project display preferences replicate between member desktops over the
 * shared pinned-member REST sync (replica-network.ts). /network remains
 * strictly membership-only. Old peers are simply skipped.
 */
import {
  PROJECT_LINKS_CAPABILITIES_PATH, PROJECT_LINKS_SYNC_PATH, PROJECT_LINKS_PAGE_SIZE,
  parseIncomingProjectLinkRecords, parseProjectLinkRecords, projectLinkPairKey, PROJECT_LINKS_MAX_RECORDS, type ProjectLinkRecord,
} from '../../shared/project-links';
import { appLog } from './log-service';
import { projectLinksStore, type ProjectLinksStore } from './project-links-store';
import { receiveReplica, replicaCapabilities, startReplicaNetwork, type ReplicaNetworkOptions, type ReplicaSpec } from './replica-network';

export const PROJECT_LINKS_REPLICA: ReplicaSpec<ProjectLinkRecord> = {
  noun: 'project link', plural: 'project links',
  capabilitiesPath: PROJECT_LINKS_CAPABILITIES_PATH, controlFeature: 'replicated-sets-v1', syncPath: PROJECT_LINKS_SYNC_PATH,
  pageSize: PROJECT_LINKS_PAGE_SIZE, maxRecords: PROJECT_LINKS_MAX_RECORDS,
  parse: parseProjectLinkRecords,
  parseIncoming: (raw, max) => parseIncomingProjectLinkRecords(raw, max),
  keyOf: (r) => projectLinkPairKey(...r.projects),
};
export const projectLinksCapabilities = () => replicaCapabilities(PROJECT_LINKS_REPLICA);
export interface ProjectLinksNetworkOptions extends ReplicaNetworkOptions {
  store?: ProjectLinksStore;
  /** Computers removed from the network and not paired since: machine to removal time (ms). */
  removedComputers?(): ReadonlyMap<string, number>;
}
const COLLECT_EVERY_MS = 24 * 60 * 60 * 1000;

/** Called only after annex-server authenticates a currently pinned member desktop. */
export function receiveProjectLinks(source: string, raw: unknown, current: () => boolean, store = projectLinksStore()): Promise<Record<string, unknown>> {
  return receiveReplica(PROJECT_LINKS_REPLICA, store, source, raw, current);
}

/** Machines whose project links were fully synced with this computer's, since they last connected. */
const synced = new Set<string>();
let syncingStore: ProjectLinksStore | undefined;

/**
 * Whether this computer's link records are known to include that machine's: a
 * full push and pull succeeded since it connected. False for a peer that has
 * not synced yet, lags, or predates project link sync, and while this computer
 * is at its record limit. Absence of a link is evidence only when this is true.
 */
export function projectLinksSyncedWith(machine: string): boolean { return synced.has(machine.toLowerCase()) && !syncingStore?.full(); }

export function startProjectLinksNetwork(options: ProjectLinksNetworkOptions): () => void {
  const store = options.store ?? projectLinksStore();
  syncingStore = store;
  const stop = startReplicaNetwork(PROJECT_LINKS_REPLICA, store, {
    ...options,
    onSynced: (machine, ok) => { if (ok) synced.add(machine); else synced.delete(machine); options.onSynced?.(machine, ok); },
  });
  const collect = async () => {
    try { if (options.removedComputers) await store.collect(options.removedComputers()); }
    catch (error) { // telemetry-exempt: nothing is lost, and the next run tries again
      appLog('core:annex', 'warn', 'Old project link choices could not be cleared', { meta: { error: error instanceof Error ? error.message : String(error) } });
    }
  };
  void collect();
  const timer = setInterval(() => void collect(), COLLECT_EVERY_MS);
  timer.unref?.();
  return () => { clearInterval(timer); stop(); synced.clear(); syncingStore = undefined; };
}
