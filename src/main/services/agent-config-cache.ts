/** The agents kept in memory: each project's records, who changed which field since the last save, and who is told of a change. */
import { DurableAgentConfig } from '../../shared/types';
import { listenerSet } from '../util/listener-set';
import { logFailure } from './log-failure';
import type { SettingsCommitPrecondition } from './settings-store';

// --- Write-back cache with dirty tracking and debounced flush ---

const AGENT_PRESENCE = '\0presence';

interface AgentFieldWriter {
  revision: number; before: unknown; previous?: AgentFieldWriter; committed: boolean; retired: boolean;
}
export interface PendingAgentPersistence {
  revision: number; precondition: SettingsCommitPrecondition; agentId: string; createdAt?: string;
  fields: Map<string, AgentFieldWriter>; refused?: Error; membershipConflict?: boolean;
}
export interface AgentPersistenceMutation { precondition: SettingsCommitPrecondition; before: DurableAgentConfig; after: DurableAgentConfig }
interface AgentFieldOwnership { snapshot: Map<string, DurableAgentConfig>; fields: Map<string, Map<string, AgentFieldWriter>> }

export interface CacheEntry {
  agents: DurableAgentConfig[];
  /** The records as last read from or written to disk, as text. Parse it ({@link baselineOf}) only when the records themselves are needed. */
  diskSnapshot: string;
  agentsById: Map<string, DurableAgentConfig>;
  dirty: boolean;
  /** Bumped on every mutation so a flush can tell whether it covered the latest state. */
  revision: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** `refused`: a change this attempt covers was refused or retired before its primary commit, so it will not be written. */
  pendingFlush: { promise: Promise<void>; creation: boolean; readonly refused?: boolean } | null;
  flushFailures: number;
  flushBarriers: number;
  /** Commit fences travel with accepted dirty revisions, including unscoped debounce/shutdown drains. */
  persistence?: PendingAgentPersistence[];
  /** Allocated only while commit/rollback receipts need per-field writer provenance. */
  fieldOwnership?: AgentFieldOwnership;
  /** Allocated on the first remote read, before its caller can mutate shared rows.
   * Updated for every accepted writer thereafter; contains no authority token. */
  acceptedSnapshot?: Map<string, DurableAgentConfig>;
  /** Filesystem identity of the project directory (see projectIdentity). */
  identity?: string;
  /** Loaded when neither agents.json nor its backup was there; until a write, its empty list proves nothing (#4350). */
  unfiled?: boolean;
  /** Loaded from a read that couldn't vouch for every row (rows dropped); cleared when a flush commits the primary. */
  partial?: boolean;
  /** Repairs made on load and not yet saved, because a delete was running; cleared when a flush commits the primary.
   * `skipBackup`: agents.json holds invalid records, so it must not replace the last good backup.
   * `renamed`: old to new ID, for records copied from another project. */
  heldRepair?: { skipBackup: boolean; renamed?: Map<string, string> };
}

export function newCacheEntry(agents: DurableAgentConfig[], diskSnapshot: string, dirty: boolean): CacheEntry {
  return {
    agents, diskSnapshot, agentsById: buildAgentsById(agents), dirty,
    revision: 0, flushTimer: null, pendingFlush: null, flushFailures: 0, flushBarriers: 0,
  };
}

/** Track acceptance, including explicit same-value local saves. Retirement never infers ownership from values. */
export function recordAgentFieldWriters(entry: CacheEntry, mutation?: AgentPersistenceMutation, written?: { agentId: string; fields: readonly string[] }, remote?: SettingsCommitPrecondition): void {
  if (!entry.fieldOwnership && !mutation && !remote) {
    if (entry.acceptedSnapshot) entry.acceptedSnapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
    return;
  }
  if (!entry.fieldOwnership) {
    const snapshot = entry.acceptedSnapshot ?? new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
    if (mutation) snapshot.set(mutation.before.id, structuredClone(mutation.before));
    entry.fieldOwnership = { snapshot, fields: new Map() };
  }
  const state = entry.fieldOwnership;
  const current = new Map(entry.agents.map(agent => [agent.id, agent]));
  for (const id of new Set([...state.snapshot.keys(), ...current.keys()])) {
    const before = state.snapshot.get(id), agent = current.get(id);
    const identityChanged = before?.createdAt !== agent?.createdAt || !!before !== !!agent;
    const names = new Set([...Object.keys(before ?? {}), ...Object.keys(agent ?? {}), ...(written?.agentId === id ? written.fields : [])]);
    const named = new Set(written?.agentId === id ? written.fields : []);
    let fields = state.fields.get(id);
    if (!fields) { fields = new Map(); state.fields.set(id, fields); }
    if (identityChanged) names.add(AGENT_PRESENCE);
    const ordinaryOwned = new Map<string, AgentFieldWriter>(), remoteOwned = new Map<string, AgentFieldWriter>();
    for (const name of names) {
      const key = name as keyof DurableAgentConfig;
      if (name !== AGENT_PRESENCE && !identityChanged && !named.has(name) && JSON.stringify(before?.[key]) === JSON.stringify(agent?.[key])) continue;
      const guarded = mutation?.after.id === id && (named.has(name)
        || JSON.stringify(mutation.before[key]) !== JSON.stringify(mutation.after[key]));
      const writer: AgentFieldWriter = { revision: entry.revision,
        before: structuredClone(name === AGENT_PRESENCE ? before && { agent: before, index: [...state.snapshot.keys()].indexOf(id) } : before?.[key]),
        previous: (guarded || remote) && !identityChanged ? fields.get(name) : undefined, committed: false, retired: false };
      fields.set(name, writer);
      if (guarded) ordinaryOwned.set(name, writer);
      if (remote) remoteOwned.set(name, writer);
    }
    const add = (precondition: SettingsCommitPrecondition, owned: Map<string, AgentFieldWriter>) => {
      if (owned.size || precondition === mutation?.precondition) (entry.persistence ??= []).push({ revision: entry.revision, precondition,
        agentId: id, createdAt: (agent ?? before)?.createdAt, fields: owned });
    };
    if (mutation?.after.id === id) add(mutation.precondition, ordinaryOwned);
    if (remote) add(remote, remoteOwned);
  }
  state.snapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  if (entry.acceptedSnapshot) entry.acceptedSnapshot = state.snapshot;
}

/** Discard only fields whose last-writer receipt is still this refused operation's. */
export function retireRefusedAgentChanges(projectPath: string, entry: CacheEntry): void {
  const refused = (entry.persistence ?? []).filter(row => row.refused), state = entry.fieldOwnership;
  if (!refused.length || !state) return;
  entry.persistence = entry.persistence!.filter(row => !row.refused);
  for (const row of refused) for (const writer of row.fields.values()) if (!writer.committed) writer.retired = true;
  let changed = false;
  for (const row of refused.reverse()) {
    let agent = entry.agentsById.get(row.agentId);
    const fields = state.fields.get(row.agentId);
    if (!fields || (agent && agent.createdAt !== row.createdAt)) continue;
    const presence = row.fields.get(AGENT_PRESENCE);
    if (presence && !presence.committed && fields.get(AGENT_PRESENCE) === presence) {
      const original = presence.before as { agent: DurableAgentConfig; index: number } | undefined;
      if (!original) {
        const locallyEdited = agent && [...Object.keys(agent)].some(name => fields.get(name) !== row.fields.get(name));
        if (locallyEdited) {
          // Never publish an unauthorized creation or discard another writer's
          // edits to it. Keep this conflict fenced until local disposal removes
          // the uncommitted record; unrelated records remain intact.
          row.membershipConflict = true;
          row.refused = new Error('Remote creation authority ended while another writer edited its uncommitted record. Its local edits remain pending; inspect the record locally before disposing it. No record was published.');
          entry.persistence!.push(row);
          continue;
        }
        entry.agents = entry.agents.filter(value => value !== agent);
        entry.agentsById.delete(row.agentId);
        changed = true;
        continue;
      }
      if (!agent) {
        agent = structuredClone(original.agent);
        entry.agents.splice(Math.min(original.index, entry.agents.length), 0, agent);
        entry.agentsById.set(agent.id, agent);
        changed = true;
      }
    }
    if (!agent) continue;
    let retiredFields = false;
    for (const [name, writer] of row.fields) {
      if (name === AGENT_PRESENCE) continue;
      if (writer.committed || fields.get(name) !== writer) continue;
      retiredFields = true;
      let value = writer.before, previous = writer.previous;
      // An overwritten, refused ancestor must not resurrect when its later guarded writer retires.
      while (previous?.retired) { value = previous.before; previous = previous.previous; }
      if (previous) fields.set(name, previous); else fields.delete(name);
      const key = name as keyof DurableAgentConfig;
      if (JSON.stringify(agent[key]) !== JSON.stringify(value)) changed = true;
      if (value === undefined) Reflect.deleteProperty(agent, name);
      else Reflect.set(agent, name, structuredClone(value));
    }
    if (retiredFields) {
      // Display receipts pin the cached object identity. Retiring a write must
      // invalidate that observation, while retaining every later writer's fields.
      const restored = cloneAgent(agent);
      entry.agents[entry.agents.indexOf(agent)] = restored;
      entry.agentsById.set(agent.id, restored);
      changed = true;
    }
  }
  state.snapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  if (entry.acceptedSnapshot) entry.acceptedSnapshot = state.snapshot;
  if (!entry.persistence.length) delete entry.fieldOwnership;
  entry.dirty = JSON.stringify(entry.agents) !== entry.diskSnapshot;
  if (changed) { entry.revision++; notifyAgentConfigChanged(projectPath); }
}
/** Main-only explicit disposal. Already committed revisions have no pending rows and are untouched. */
export function retireUnpersistedAgentConfig(precondition: SettingsCommitPrecondition, reason = new Error('Agent config persistence authority retired')): void {
  for (const [projectPath, entry] of configCache) {
    for (const row of entry.persistence ?? []) if (row.precondition === precondition) {
      row.refused = reason;
      for (const writer of row.fields.values()) if (!writer.committed) writer.retired = true;
    }
    // An in-flight atomic write must first report whether it committed. Its own failure handler retires only pre-commit rows.
    if (!entry.pendingFlush) retireRefusedAgentChanges(projectPath, entry);
  }
}

/** The caller's own copy of the records last acknowledged on disk. */
export function baselineOf(entry: Pick<CacheEntry, 'diskSnapshot'>): DurableAgentConfig[] {
  return JSON.parse(entry.diskSnapshot) as DurableAgentConfig[];
}

export function buildAgentsById(agents: DurableAgentConfig[]): Map<string, DurableAgentConfig> {
  return new Map(agents.map((a) => [a.id, a]));
}

export const configCache = new Map<string, CacheEntry>();

/** A detached, already-loaded snapshot for synchronous lifecycle effect fences. Never loads or writes. */
export function peekCachedDurableConfig(projectPath: string, agentId: string): Readonly<DurableAgentConfig> | null {
  const agent = configCache.get(projectPath)?.agentsById.get(agentId);
  return agent ? structuredClone(agent) : null;
}

// A caller can still hold mutable rows after a watcher drops their clean entry.
// Keep the disk baseline separately until the next read/write, bounded even if
// projects are never read again. Evicted entries use the guarded cold read.
const MAX_DROPPED_BASELINES = 128;
export const droppedBaselines = new Map<string, Pick<CacheEntry, 'diskSnapshot' | 'heldRepair'>>();
// Cold writes await readAgentsFromDisk before installing or updating a cache entry.
// Track active per-project cold writes so an intervening write, watcher change, or
// cache drop/clear invalidates the stale caller list instead of overwriting edits.
export const inFlightColdWrites = new Set<{ projectPath: string; invalidated: boolean }>();

export function invalidateColdWrites(projectPath?: string): void {
  for (const op of inFlightColdWrites) {
    if (!projectPath || op.projectPath === projectPath) op.invalidated = true;
  }
}

export function cloneAgent(agent: DurableAgentConfig): DurableAgentConfig {
  return JSON.parse(JSON.stringify(agent)) as DurableAgentConfig;
}

export function cloneAgents(agents: DurableAgentConfig[]): DurableAgentConfig[] {
  return JSON.parse(JSON.stringify(agents)) as DurableAgentConfig[];
}

export function cancelFlushTimer(entry: CacheEntry): void {
  if (entry.flushTimer) clearTimeout(entry.flushTimer);
  entry.flushTimer = null;
}
/** Called after a native acceptance or a filesystem observation; opaque origins are optional. */
export type AgentConfigChangeListener = (projectPath: string, origin?: symbol) => void;
const agentConfigChangeListeners = listenerSet<Parameters<AgentConfigChangeListener>>((err, projectPath) => {
  logFailure('core:agent-config', 'Agent config change listener failed', err, { projectPath });
});

/**
 * Listen for changes to a project's agents: every in-app write, and external
 * edits seen by the agents.json watcher. Listeners run synchronously and may
 * be called for writes that changed nothing they care about. Returns an
 * unsubscribe function.
 */
export const onAgentConfigChanged = agentConfigChangeListeners.on;

/**
 * Bumped on every agent config change and every cache clear, so a cache built
 * on top of this one (helper-index.ts, #2511) can tell it is out of date.
 */
export let configGeneration = 0;

/** The current agent config generation (see configGeneration). */
export function agentConfigGeneration(): number {
  return configGeneration;
}

/** For a cleared cache: whatever was built on it is out of date. */
export function bumpConfigGeneration(): void {
  configGeneration++;
}

export function notifyAgentConfigChanged(projectPath: string, origin?: symbol): void {
  configGeneration++;
  if (origin === undefined) agentConfigChangeListeners.emit(projectPath);
  else agentConfigChangeListeners.emit(projectPath, origin);
}

/** Drop one project's cache entry and its pending flush timer. Its watcher stays open. */
export function dropCacheEntry(projectPath: string, entry: CacheEntry): void {
  invalidateColdWrites(projectPath);
  if (!entry.dirty && !entry.pendingFlush) {
    droppedBaselines.delete(projectPath);
    droppedBaselines.set(projectPath, { diskSnapshot: entry.diskSnapshot, heldRepair: entry.heldRepair });
    if (droppedBaselines.size > MAX_DROPPED_BASELINES) {
      droppedBaselines.delete(droppedBaselines.keys().next().value!);
    }
  }
  configGeneration++;
  cancelFlushTimer(entry);
  configCache.delete(projectPath);
}
