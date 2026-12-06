/**
 * Direct agent-to-agent links the Dispatcher made (#2661), and their
 * provenance. Each entry is one direction of one pair. An end is any local,
 * durable, non-helper agent with Connect to Dispatcher on, whether or not it
 * orchestrates (#3248).
 *
 * The store is `dispatcher-connections.json` under the Clubhouse base dir. Not
 * the Dispatcher's folder, which is its working directory, so its ordinary file
 * tools don't land on its own provenance. orchestrator-connections isn't reused:
 * its scope needs an owner in a project and ends that are the owner or its
 * helpers, and the Dispatcher is in no project.
 *
 * What an entry is worth now ({@link statusOf}):
 * - `active`: both ends can be link ends, so it is bound.
 * - `suspended`: an end's Connect to Dispatcher is off, or the Dispatcher is
 *   off. Orchestration on or off changes nothing. The entry stays
 *   and the binding goes; it comes back when the end qualifies again. Readback
 *   and the Connections card show this state, so a return is never unseen.
 * - `unverified`: an end's project can't be read. Entry and binding stay as they are.
 * - `gone`: an end was disposed or deleted, became a helper, or its project was
 *   unregistered. The entry is dropped for good.
 *
 * A pair the user removes is dropped and leaves a tombstone, so it stays removed
 * across restarts until the user draws it. Tombstones only cover pairs in this
 * store: a wire the Dispatcher never made has no record once the session's
 * removedByUser set is gone.
 *
 * A removal the store can't take stays pending: in memory, and in a file of its
 * own when that can be written. Every read of the store applies pending removals
 * first, so a restore never sees the stale entry, and the next successful save
 * carries them in. If the store's folder took no write at all, the removal has no
 * record past this session, so the user is told, and a later session that still
 * can't write here restores nothing.
 *
 * The source prunes under #2246's rules, so it only removes bindings it created.
 * A pair the user also drew restores from the canvas source first, which leaves
 * the binding the user's. It must be registered after that source.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { DisplayReceipt, DisplayValue } from './display-settings';
import { getBaseDirPath } from './base-dir';
import { listDurable, onAgentConfigChanged, peekDurableConfigsChecked } from './agent-config';
import { pathExists } from './fs-utils';
import { resolveOrchestrationPolicies } from './orchestration-policy';
import * as projectStore from './project-store';
import { isDispatcherEnabled, isDispatcherPath, onDispatcherChanged } from './dispatcher/dispatcher-service';
import {
  isBindingRemovedByUser,
  listSoleOwnedPairs,
  onBindingDrawnByUser,
  onBindingRemovedByUser,
  type CollectedBindings,
  type PersistedBinding,
  type PersistedBindingSource,
} from './persisted-bindings';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { appLog } from './log-service';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { resolveOrchestrationPolicy, type ResolvedOrchestrationPolicy } from '../../shared/orchestration-policy';
import type { DispatcherLink, DurableAgentConfig } from '../../shared/types';
import { hasAsciiControl } from '../../shared/ascii-control';
import { isConnectionsAuthRevokedError } from './connection-auth-fence';
import type { SettingsCommitPrecondition } from './settings-store';

export const DISPATCHER_CONNECTION_SOURCE_ID = 'dispatcher-connections';
export const DISPATCHER_CONNECTION_STORE_VERSION = 1;
/** Each wire adds tools to an agent's list, so these stay small. */
export const MAX_DISPATCHER_LINKS = 50;
export const MAX_DISPATCHER_LINKS_PER_AGENT = 10;
/** How often to try a store that refused a write again. */
const STORE_RETRY_MS = 30_000;

export interface DispatcherConnection {
  agentId: string;
  targetId: string;
  agentProjectPath: string;
  targetProjectPath: string;
  createdAt: string;
  /** The Dispatcher agent that made it. */
  createdBy: string;
}

/** A pair the user removed: the Dispatcher can't make it again until the user draws it. */
export interface RemovedPair {
  agentId: string;
  targetId: string;
  agentProjectPath: string;
  targetProjectPath: string;
  removedAt: string;
}

type Pair = { agentId: string; targetId: string };

/** A user removal the store hasn't taken. No project paths when the store couldn't be read. */
type PendingRemoval = Pair & Partial<Pick<RemovedPair, 'agentProjectPath' | 'targetProjectPath'>> & { removedAt: string };

interface StoreState {
  connections: DispatcherConnection[];
  removedByUser: RemovedPair[];
  /** False for a store written by a newer Clubhouse: read it, but never rewrite it. */
  writable: boolean;
}

export class DispatcherLinkRefused extends Error {
  constructor(readonly code: 'removed_by_user' | 'link_limit', message: string) {
    super(message);
    this.name = 'DispatcherLinkRefused';
  }
}

export function dispatcherConnectionsPath(): string {
  return path.join(getBaseDirPath(), 'dispatcher-connections.json');
}

export function dispatcherPendingRemovalsPath(): string {
  return path.join(getBaseDirPath(), 'dispatcher-connections.pending-removals.json');
}

function isPairRecord(c: Record<string, unknown>): boolean {
  return typeof c.agentId === 'string' && typeof c.targetId === 'string'
    && typeof c.agentProjectPath === 'string' && typeof c.targetProjectPath === 'string';
}

function isConnection(value: unknown): value is DispatcherConnection {
  return !!value && typeof value === 'object' && isPairRecord(value as Record<string, unknown>)
    && typeof (value as Record<string, unknown>).createdBy === 'string';
}

function isRemovedPair(value: unknown): value is RemovedPair {
  return !!value && typeof value === 'object' && isPairRecord(value as Record<string, unknown>);
}

async function quarantine(file: string, reason: string): Promise<void> {
  const aside = `${file}.corrupt-${Date.now()}`;
  await fsp.rename(file, aside);
  appLog('core:mcp', 'warn', 'Dispatcher connections file was unreadable; moved it aside and continued with none', {
    meta: { file, movedTo: aside, reason },
  });
}

/** Lifecycle reads recover corrupt files; strict saved inspections reject them without recovery. */
async function readStoreFile(options: { strict?: boolean } = {}): Promise<StoreState> {
  const empty: StoreState = { connections: [], removedByUser: [], writable: true };
  const file = dispatcherConnectionsPath();
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    if (options.strict) throw new Error('Saved Dispatcher connections could not be read. Their file was left unchanged.');
    // telemetry-exempt: logged by quarantine; the store continues empty
    await quarantine(file, err instanceof Error ? err.message : String(err));
    return empty;
  }
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const version = record?.version;
  if (!record || !Array.isArray(record.connections) || typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    if (options.strict) throw new Error('Saved Dispatcher connections have an invalid shape. Their file was left unchanged.');
    await quarantine(file, 'not a Dispatcher connections store');
    return empty;
  }
  if (options.strict && (version !== DISPATCHER_CONNECTION_STORE_VERSION || !Array.isArray(record.removedByUser)
    || !record.connections.every(isConnection)
    || record.connections.some((value) => !value.agentId || !value.targetId || !value.agentProjectPath || !value.targetProjectPath
      || !value.createdBy || typeof value.createdAt !== 'string' || !value.createdAt)
    || !record.removedByUser.every(isRemovedPair)
    || record.removedByUser.some((value) => !value.agentId || !value.targetId || !value.agentProjectPath || !value.targetProjectPath
      || typeof value.removedAt !== 'string' || !value.removedAt)
    || new Set(record.connections.map(pairKey)).size !== record.connections.length)) {
    throw new Error('Saved Dispatcher connections are unknown or ambiguous. Their file was left unchanged.');
  }
  return {
    connections: (record.connections as unknown[]).filter(isConnection),
    removedByUser: (Array.isArray(record.removedByUser) ? record.removedByUser as unknown[] : []).filter(isRemovedPair),
    writable: version <= DISPATCHER_CONNECTION_STORE_VERSION,
  };
}

async function writeFileAtomically(file: string, body: string, precondition?: SettingsCommitPrecondition): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${randomUUID().slice(0, 8)}`;
  try {
    await fsp.writeFile(tmp, body, 'utf-8');
    if (precondition) {
      await precondition.prepare();
      precondition.check();
    }
    await fsp.rename(tmp, file);
    precondition?.atomicCommitted?.(body);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch((): void => undefined);
    throw err;
  }
}

const pairKey = (pair: Pair) => `${pair.agentId}\u0000${pair.targetId}`;

/** Holds the pending file's entries too once it has been read. All access is under the lock. */
const pendingRemovals = new Map<string, PendingRemoval>();
/** False while pendingRemovals holds something the pending file doesn't. */
let pendingSaved = true;
/** A save or a probe has landed in the store's folder this session. */
let writesProven = false;
/** The probe failed, so nothing can rule out a removal the last session couldn't record. */
let writesBlocked = false;

/** Recorded owner state only, never a write probe, source restore or grant. */
export interface DispatcherLinkMemoryDisplay {
  scope: 'process-known-dispatcher-links';
  storeWrites: 'unobserved' | 'recorded-writable' | 'recorded-blocked';
  rows: Array<Pair & { pendingRemoval: DisplayValue<boolean>; removalSaved: DisplayValue<boolean | null> }>;
}
const linkDisplayId = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && !!v.trim() && !hasAsciiControl(v);
const linkDisplayProject = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 4096 && path.isAbsolute(v) && !v.includes('\0');
function knownLinkMemory(projectPath: string, selected: string, pairs: readonly Pair[]): DispatcherLinkMemoryDisplay {
  const known = <T>(value: T): DisplayValue<T> => ({ state: 'ok', value, inputs: [] });
  const unavailable = <T>(): DisplayValue<T> => ({ state: 'unavailable', reason: 'invalid', inputs: [] });
  return {
    scope: 'process-known-dispatcher-links',
    storeWrites: writesBlocked ? 'recorded-blocked' : writesProven ? 'recorded-writable' : 'unobserved',
    rows: pairs.map(({ agentId, targetId }) => {
      const removal = pendingRemovals.get(pairKey({ agentId, targetId }));
      // A reused native ID cannot borrow a prior project's pending record.
      const associated = !removal || (agentId === selected ? removal.agentProjectPath : removal.targetProjectPath) === projectPath;
      return { agentId, targetId, pendingRemoval: associated ? known(!!removal) : unavailable<boolean>(),
        removalSaved: associated ? known(removal ? pendingSaved : null) : unavailable<boolean | null>() };
    }),
  };
}
const linkMemorySignature = (value: DispatcherLinkMemoryDisplay) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function linkMemoryReceipt(selected: string, projectPath: string, pairs: Pair[], baseDir: string, admitted: string): DisplayReceipt {
  return { current: () => { try { return getBaseDirPath() === baseDir && linkMemorySignature(knownLinkMemory(projectPath, selected, pairs)) === admitted; } catch { return false; } } };
}
/**
 * Only caller-admitted selected pairs, bounded before copying. No global map
 * traversal, disk access, lock, initialization, retry, notification or probe.
 * A false pending value means no process-known record, NOT verified disk absence.
 */
export function readDispatcherLinkMemoryForDisplay(selected: string, projectPath: string, pairs: readonly Pair[], options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<DispatcherLinkMemoryDisplay> {
  const inputs = [{ field: 'Process-known selected Dispatcher connection state', source: 'host-cache' as const, observedAt: Date.now() }];
  if (!linkDisplayId(selected) || !linkDisplayProject(projectPath) || !Array.isArray(pairs)) return { state: 'unavailable', reason: 'invalid', inputs };
  if (pairs.length > 100) return { state: 'unavailable', reason: 'limit', inputs };
  const admitted: Pair[] = [], seen = new Set<string>();
  for (const pair of pairs) {
    if (!pair || !linkDisplayId(pair.agentId) || !linkDisplayId(pair.targetId) || pair.agentId === pair.targetId || pair.agentId !== selected && pair.targetId !== selected) return { state: 'unavailable', reason: 'invalid', inputs };
    const k = pairKey(pair); if (seen.has(k)) return { state: 'unavailable', reason: 'invalid', inputs };
    seen.add(k); admitted.push({ agentId: pair.agentId, targetId: pair.targetId });
  }
  const value = knownLinkMemory(projectPath, selected, admitted), baseDir = getBaseDirPath();
  if (!linkDisplayProject(baseDir)) return { state: 'unavailable', reason: 'invalid', inputs };
  options.receipts?.push(linkMemoryReceipt(selected, projectPath, admitted, baseDir, linkMemorySignature(value)));
  return { state: 'ok', value, inputs };
}

function isPendingRemoval(value: unknown): value is PendingRemoval {
  const record = value as Record<string, unknown> | null;
  return !!record && typeof record === 'object' && typeof record.agentId === 'string' && typeof record.targetId === 'string';
}

/** Throws on a file it can't read: what it may hold is unknown, so nothing should restore past it. */
async function readPendingFile(options: { strict?: boolean } = {}): Promise<PendingRemoval[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(dispatcherPendingRemovalsPath(), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const data = JSON.parse(raw) as { version?: unknown; removals?: unknown } | null;
  const removals = data?.removals;
  if (!Array.isArray(removals) || !removals.every(isPendingRemoval)) {
    throw new Error('The Dispatcher pending removals file is not one this version can read.');
  }
  if (options.strict) {
    if (data?.version !== 1 || removals.some((removal) => !removal.agentId || !removal.targetId
      || typeof removal.removedAt !== 'string' || !removal.removedAt)) {
      throw new Error('Saved Dispatcher pending removals are unknown. Their file was left unchanged.');
    }
    return removals;
  }
  for (const removal of removals) {
    if (!pendingRemovals.has(pairKey(removal))) pendingRemovals.set(pairKey(removal), removal);
  }
  return removals;
}

async function savePendingRemovals(): Promise<void> {
  try {
    // Reading first means a file this can't read is left alone, not overwritten.
    await readPendingFile();
    await writeFileAtomically(dispatcherPendingRemovalsPath(), JSON.stringify({ version: 1, removals: [...pendingRemovals.values()] }, null, 2));
    pendingSaved = true;
  } catch (err) {
    // telemetry-exempt: logged; the caller reports pendingSaved to the user
    pendingSaved = false;
    appLog('core:mcp', 'warn', 'Could not save a pending Dispatcher connection removal', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/** Required cleanup is used only after a redraw has durably folded every pending tombstone. */
async function clearPendingRemovals(requireCleanup = false): Promise<void> {
  if (pendingRemovals.size === 0) return;
  if (requireCleanup) {
    // Keep both memory and bytes authoritative on failure. The store lock also
    // queues removal callbacks until this fold/delete/target-clear has finished.
    await fsp.rm(dispatcherPendingRemovalsPath(), { force: true });
    pendingRemovals.clear();
    pendingSaved = true;
    return;
  }
  pendingRemovals.clear();
  pendingSaved = true;
  await fsp.rm(dispatcherPendingRemovalsPath(), { force: true }).catch((err) => {
    // telemetry-exempt: logged; the next save tries again
    appLog('core:mcp', 'warn', 'Could not delete the Dispatcher pending removals file', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
}

/** Read the store as it should be: with pending removals dropped and tombstoned. */
async function loadStore(): Promise<StoreState> {
  await readPendingFile();
  const state = await readStoreFile();
  if (pendingRemovals.size === 0) return state;
  const removedByUser = [...state.removedByUser];
  for (const removal of pendingRemovals.values()) {
    const paths = state.connections.find((c) => pairKey(c) === pairKey(removal)) ?? removal;
    if (paths.agentProjectPath === undefined || paths.targetProjectPath === undefined) continue;
    const at = removedByUser.findIndex((r) => pairKey(r) === pairKey(removal));
    const tombstone: RemovedPair = {
      agentId: removal.agentId,
      targetId: removal.targetId,
      agentProjectPath: paths.agentProjectPath,
      targetProjectPath: paths.targetProjectPath,
      removedAt: removal.removedAt,
    };
    if (at >= 0) removedByUser[at] = tombstone;
    else removedByUser.push(tombstone);
  }
  return { ...state, connections: state.connections.filter((c) => !pendingRemovals.has(pairKey(c))), removedByUser };
}

/** Takes state from loadStore, so a save carries every pending removal with it. */
async function saveStore(state: StoreState, requirePendingCleanup = false, precondition?: SettingsCommitPrecondition): Promise<void> {
  if (!state.writable) {
    throw new Error('The Dispatcher connections file was written by a newer version of Clubhouse, so this version leaves it unchanged.');
  }
  const body = JSON.stringify({
    version: DISPATCHER_CONNECTION_STORE_VERSION,
    connections: state.connections,
    removedByUser: state.removedByUser,
  }, null, 2);
  if (precondition) await writeFileAtomically(dispatcherConnectionsPath(), body, precondition);
  else await writeFileAtomically(dispatcherConnectionsPath(), body);
  writesProven = true;
  writesBlocked = false;
  await clearPendingRemovals(requirePendingCleanup);
}

let lock: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.catch((): void => undefined).then(fn);
  lock = run.catch((): void => undefined);
  return run;
}

const samePair = (a: Pair, b: Pair) => a.agentId === b.agentId && a.targetId === b.targetId;

export function readDispatcherConnections(options: { strict?: boolean } = {}): Promise<DispatcherConnection[]> {
  return withStoreLock(async () => {
    if (!options.strict) return (await loadStore()).connections;
    const pending = await readPendingFile({ strict: true });
    const state = await readStoreFile({ strict: true });
    const removed = new Set([...pendingRemovals.keys(), ...pending.map(pairKey), ...state.removedByUser.map(pairKey)]);
    return state.connections.filter((connection) => !removed.has(pairKey(connection)));
  });
}

/** Whether the user removed this pair, in any session. */
export function isTombstoned(pair: Pair): Promise<boolean> {
  return withStoreLock(async () => (await loadStore()).removedByUser.some((r) => samePair(r, pair)));
}

/**
 * Add entries the store doesn't have, all or none. Throws when one is tombstoned
 * or the limits would be passed. Returns the ones added.
 */
export function addDispatcherConnections(entries: DispatcherConnection[]): Promise<DispatcherConnection[]> {
  return withStoreLock(async () => {
    const state = await loadStore();
    if (entries.some((e) => state.removedByUser.some((r) => samePair(r, e)))) {
      throw new DispatcherLinkRefused('removed_by_user', 'The user removed this connection. It stays removed until the user draws it again.');
    }
    const added = entries.filter((e) => !state.connections.some((c) => samePair(c, e)));
    const next = [...state.connections, ...added];
    if (added.length > 0 && next.length > MAX_DISPATCHER_LINKS) {
      throw new DispatcherLinkRefused('link_limit', `You can have at most ${MAX_DISPATCHER_LINKS} connections. Disconnect one first.`);
    }
    for (const { agentId } of added) {
      if (next.filter((c) => c.agentId === agentId).length > MAX_DISPATCHER_LINKS_PER_AGENT) {
        throw new DispatcherLinkRefused('link_limit', `An agent can have at most ${MAX_DISPATCHER_LINKS_PER_AGENT} outgoing connections. Disconnect one first.`);
      }
    }
    if (added.length > 0) await saveStore({ ...state, connections: next });
    return added;
  });
}

/** Remove these pairs' entries. Returns the ones removed. */
export function removeDispatcherConnections(pairs: readonly Pair[]): Promise<DispatcherConnection[]> {
  return withStoreLock(async () => {
    const state = await loadStore();
    const removed = state.connections.filter((c) => pairs.some((p) => samePair(p, c)));
    if (removed.length > 0) await saveStore({ ...state, connections: state.connections.filter((c) => !removed.includes(c)) });
    return removed;
  });
}

/**
 * The user removed a pair: drop its entry and remember the removal. A pair not in
 * the store leaves no record. If the store can't take that, the removal stays
 * pending, which every later read of the store applies first.
 */
export function recordUserRemoval(pair: Pair, precondition?: SettingsCommitPrecondition): Promise<boolean> {
  return withStoreLock(async () => {
    const { agentId, targetId } = pair;
    const removedAt = new Date().toISOString();
    let entry: DispatcherConnection | undefined;
    let failure: unknown;
    try {
      const state = await loadStore();
      entry = state.connections.find((c) => samePair(c, pair));
      if (!entry) return false;
      if (precondition) { await precondition.prepare(); precondition.check(); }
      const nextState: StoreState = {
        ...state,
        connections: state.connections.filter((c) => c !== entry),
        removedByUser: [...state.removedByUser.filter((r) => !samePair(r, pair)), {
          agentId,
          targetId,
          agentProjectPath: entry.agentProjectPath,
          targetProjectPath: entry.targetProjectPath,
          removedAt,
        }],
      };
      if (precondition) await saveStore(nextState, false, precondition);
      else await saveStore(nextState);
      return true;
    } catch (err) {
      if (isConnectionsAuthRevokedError(err)) throw err;
      failure = err;
    }
    // telemetry-exempt: logged; the removal stays pending, and isRemovalUnsaved tells the user if that isn't on disk
    appLog('core:mcp', 'warn', 'Could not save a user-removed Dispatcher connection to the store; keeping it pending', {
      meta: { agentId, targetId, error: failure instanceof Error ? failure.message : String(failure) },
    });
    pendingRemovals.set(pairKey(pair), {
      agentId,
      targetId,
      ...(entry && { agentProjectPath: entry.agentProjectPath, targetProjectPath: entry.targetProjectPath }),
      removedAt,
    });
    pendingSaved = false;
    await savePendingRemovals();
    return true;
  });
}

/**
 * Whether this removal has no record that would survive a restart. Runs after the
 * write the removal queued, since that holds the lock first.
 */
export function isRemovalUnsaved(pair: Pair): Promise<boolean> {
  return withStoreLock(async () => pendingRemovals.has(pairKey(pair)) && !pendingSaved);
}

/**
 * Removals of the Dispatcher's links the store hasn't taken yet, and whether each
 * would survive a restart. One with no project paths may not be its link, so it isn't listed.
 */
export function listPendingRemovals(): Promise<Array<Pair & { saved: boolean }>> {
  return withStoreLock(async () => {
    await readPendingFile();
    return [...pendingRemovals.values()]
      .filter((r) => r.agentProjectPath !== undefined)
      .map(({ agentId, targetId }) => ({ agentId, targetId, saved: pendingSaved }));
  });
}

/**
 * Try again to move pending removals into the store, or failing that onto disk.
 * Returns whether another try could help. A store from a newer Clubhouse can't
 * take them, so once they are in the pending file they just stay there.
 */
export function settlePendingRemovals(): Promise<boolean> {
  return withStoreLock(async () => {
    let newerStore = false;
    try {
      await readPendingFile();
      if (pendingRemovals.size === 0) return false;
      const state = await loadStore();
      if (state.writable) {
        await saveStore(state);
        return false;
      }
      newerStore = true;
    } catch (err) {
      // telemetry-exempt: logged; pending removals keep applying, and the caller retries
      appLog('core:mcp', 'warn', 'Could not save pending Dispatcher connection removals', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    if (pendingRemovals.size === 0) return false;
    if (!pendingSaved) await savePendingRemovals();
    return !pendingSaved || !newerStore;
  });
}

/**
 * Whether the store's folder takes a write, until once this session it has. If it
 * doesn't, the session before may have had no way to record a removal, so saved
 * links stay down ({@link statusOf}) until it does.
 */
function probeStoreWrites(): Promise<boolean> {
  return withStoreLock(async () => {
    if (writesProven) return true;
    const probe = `${dispatcherConnectionsPath()}.probe.${randomUUID().slice(0, 8)}`;
    try {
      await writeFileAtomically(probe, '');
      await fsp.rm(probe, { force: true });
      writesProven = true;
      writesBlocked = false;
    } catch (err) {
      // telemetry-exempt: logged; readback and the Connections card show the links as suspended
      writesBlocked = true;
      appLog('core:mcp', 'warn', 'Dispatcher connections folder takes no writes; leaving saved connections down', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    return writesProven;
  });
}

/** The user drew a pair: the removal no longer stands. */
export function clearUserRemoval(pair: Pair): Promise<boolean> {
  return withStoreLock(async () => {
    const state = await loadStore();
    if (!state.removedByUser.some((r) => samePair(r, pair))) return false;
    // Pending bytes must not replay a successfully cleared tombstone. First fold
    // all removals durably, then delete their pending record, and only then clear
    // this pair. Failure at either boundary leaves the removal fail-closed.
    if (pendingRemovals.size > 0) await saveStore(state, true);
    await saveStore({ ...state, removedByUser: state.removedByUser.filter((r) => !samePair(r, pair)) });
    return true;
  });
}

// ── Status ───────────────────────────────────────────────────────────────

export interface OrchestratorEntry {
  agent: DurableAgentConfig;
  projectPath: string;
  projectName: string;
  policy: ResolvedOrchestrationPolicy;
}

/**
 * What the registered projects hold now. A project is in `unreadable` when its
 * agents can't be read. An empty agent list counts as unreadable too: it is more
 * likely a failed read than a project whose every agent is gone.
 */
export interface AgentCensus {
  registered: ReadonlySet<string>;
  unreadable: ReadonlySet<string>;
  agents: ReadonlyMap<string, OrchestratorEntry>;
}

export async function readAgentCensus(options: { strict?: boolean } = {}): Promise<AgentCensus> {
  if (options.strict) {
    const savedProjects = await projectStore.peekProjectsChecked({ strict: true });
    if (!savedProjects.readable) throw new Error('Saved projects could not be checked without recovery.');
    const registered = new Set<string>();
    const unreadable = new Set<string>();
    const agents = new Map<string, OrchestratorEntry>();
    for (const project of savedProjects.projects) {
      if (isDispatcherPath(project.path) || registered.has(project.path)) continue;
      registered.add(project.path);
      const saved = await peekDurableConfigsChecked(project.path, { strict: true });
      if (!saved.readable) { unreadable.add(project.path); continue; }
      for (const agent of saved.agents) {
        const previous = agents.get(agent.id);
        if (previous) {
          unreadable.add(previous.projectPath);
          unreadable.add(project.path);
          continue;
        }
        const policy = agent.orchestration;
        if (policy != null && (typeof policy !== 'object' || Array.isArray(policy)
          || [policy.orchestrate, policy.connectToDispatcher].some((value) => value != null && typeof value !== 'boolean'))) {
          unreadable.add(project.path);
          continue;
        }
        agents.set(agent.id, {
          agent, projectPath: project.path, projectName: project.displayName || project.name,
          policy: resolveOrchestrationPolicy(policy, { helper: !!agent.parentAgentId }),
        });
      }
    }
    return { registered, unreadable, agents };
  }
  const registered = new Set<string>();
  const unreadable = new Set<string>();
  const agents = new Map<string, OrchestratorEntry>();
  for (const project of await projectStore.list()) {
    if (isDispatcherPath(project.path) || registered.has(project.path)) continue;
    registered.add(project.path);
    try {
      if (!await pathExists(project.path)) throw new Error('The project folder is gone');
      const list = await listDurable(project.path);
      if (list.length === 0) {
        unreadable.add(project.path);
        continue;
      }
      const policies = await resolveOrchestrationPolicies(project.path, list);
      for (const agent of list) {
        const policy = policies.get(agent.id);
        if (policy) agents.set(agent.id, { agent, projectPath: project.path, projectName: project.displayName || project.name, policy });
      }
    } catch (err) {
      // telemetry-exempt: logged; that project's entries are kept as they are
      unreadable.add(project.path);
      appLog('core:mcp', 'warn', 'Could not read a project for Dispatcher connections', {
        meta: { projectPath: project.path, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  return { registered, unreadable, agents };
}

/**
 * Whether an entry can be the end of a Dispatcher link (#3248): a durable agent,
 * not disposed, not a helper, with Connect to Dispatcher on. Orchestration
 * doesn't matter: the tools on each direction are what a link can do.
 */
export function isLinkableAgent(agent: DurableAgentConfig, policy: ResolvedOrchestrationPolicy): boolean {
  return !isDisposedAgent(agent) && !agent.parentAgentId && policy.connectToDispatcher;
}

/** Whether an entry's helper settings are the Dispatcher's to change: a link end that also orchestrates. */
export function isConnectedOrchestrator(agent: DurableAgentConfig, policy: ResolvedOrchestrationPolicy): boolean {
  return isLinkableAgent(agent, policy) && policy.orchestrate;
}

export type LinkStatus = 'active' | 'suspended' | 'unverified' | 'gone';
export type SuspensionReason = 'dispatcher_off' | 'store_unwritable' | 'not_connected_to_dispatcher';

function endStatus(id: string, projectPath: string, census: AgentCensus): LinkStatus {
  if (!census.registered.has(projectPath)) return 'gone';
  if (census.unreadable.has(projectPath)) return 'unverified';
  const entry = census.agents.get(id);
  if (!entry || isDisposedAgent(entry.agent) || entry.agent.parentAgentId) return 'gone';
  return isLinkableAgent(entry.agent, entry.policy) ? 'active' : 'suspended';
}

/** The worse of the two ends. The Dispatcher being off, or a store that takes no writes, suspends anything not gone for good. */
export function statusOf(c: DispatcherConnection, census: AgentCensus, dispatcherOn: boolean): LinkStatus {
  const ends = [endStatus(c.agentId, c.agentProjectPath, census), endStatus(c.targetId, c.targetProjectPath, census)];
  if (ends.includes('gone')) return 'gone';
  if (!dispatcherOn || writesBlocked) return 'suspended';
  if (ends.includes('unverified')) return 'unverified';
  return ends.includes('suspended') ? 'suspended' : 'active';
}

/** Why a suspended link is suspended, and which end caused it, if an end did. */
export function suspensionOf(
  c: DispatcherConnection,
  census: AgentCensus,
  dispatcherOn: boolean,
): { reason: SuspensionReason; agentId?: string } {
  if (!dispatcherOn) return { reason: 'dispatcher_off' };
  if (writesBlocked) return { reason: 'store_unwritable' };
  for (const [id, projectPath] of [[c.agentId, c.agentProjectPath], [c.targetId, c.targetProjectPath]]) {
    if (census.agents.has(id) && endStatus(id, projectPath, census) === 'suspended') return { reason: 'not_connected_to_dispatcher', agentId: id };
  }
  return { reason: 'not_connected_to_dispatcher' };
}

/** Drop the entries and tombstones whose ends are gone for good. Returns the entries dropped. */
export function pruneGoneConnections(census: AgentCensus): Promise<DispatcherConnection[]> {
  return withStoreLock(async () => {
    const state = await loadStore();
    const gone = state.connections.filter((c) => statusOf(c, census, true) === 'gone');
    const removedByUser = state.removedByUser.filter((r) =>
      endStatus(r.agentId, r.agentProjectPath, census) !== 'gone' && endStatus(r.targetId, r.targetProjectPath, census) !== 'gone');
    if (gone.length > 0 || removedByUser.length !== state.removedByUser.length) {
      await saveStore({ ...state, connections: state.connections.filter((c) => !gone.includes(c)), removedByUser });
    }
    return gone;
  });
}

// ── The binding source ───────────────────────────────────────────────────

export function bindingFor(from: OrchestratorEntry, to: OrchestratorEntry): PersistedBinding {
  return {
    agentId: from.agent.id, targetId: to.agent.id, targetKind: 'agent', label: to.agent.name,
    agentName: from.agent.name, targetName: to.agent.name, projectName: to.projectName,
  };
}

/** Set while the watcher runs: try the store again later. */
let scheduleRetry: (() => void) | null = null;
/** Pairs from the last successful read, kept unverified when a read fails. */
let lastPairs: Pair[] = [];
/** The pairs the last collect listed, so the watcher can tell a change that moves a wire. */
let lastListed = '';

const pairsSignature = (pairs: readonly Pair[]) => pairs.map((p) => `${p.agentId}\u0000${p.targetId}`).sort().join(',');

export const dispatcherConnectionSource: PersistedBindingSource = {
  id: DISPATCHER_CONNECTION_SOURCE_ID,
  prune: true,
  async inspect(): Promise<CollectedBindings> {
    const connections = await readDispatcherConnections({ strict: true });
    const census = await readAgentCensus({ strict: true });
    const bindings: PersistedBinding[] = [];
    const unverified: Pair[] = [];
    for (const c of connections) {
      if (isBindingRemovedByUser(c.agentId, c.targetId)) continue;
      const ends = [endStatus(c.agentId, c.agentProjectPath, census), endStatus(c.targetId, c.targetProjectPath, census)];
      if (ends.includes('gone')) continue;
      const from = census.agents.get(c.agentId);
      const to = census.agents.get(c.targetId);
      if (ends.includes('unverified') || !from || !to || from.projectPath !== c.agentProjectPath || to.projectPath !== c.targetProjectPath) {
        unverified.push({ agentId: c.agentId, targetId: c.targetId });
        continue;
      }
      bindings.push(bindingFor(from, to));
    }
    return { bindings, unverified };
  },
  async collect(): Promise<CollectedBindings> {
    // Off: nothing is listed, so the wires are pruned. The entries stay and come back when it is on.
    if (!isDispatcherEnabled()) {
      lastPairs = [];
      lastListed = '';
      return { bindings: [], unverified: [] };
    }
    try {
      const connections = await readDispatcherConnections();
      if (connections.length === 0) {
        lastPairs = [];
        lastListed = '';
        return { bindings: [], unverified: [] };
      }
      if (!await probeStoreWrites()) scheduleRetry?.();
      const census = await readAgentCensus();
      const bindings: PersistedBinding[] = [];
      const unverified: Pair[] = [];
      for (const c of connections) {
        const status = statusOf(c, census, true);
        if (status === 'unverified') unverified.push({ agentId: c.agentId, targetId: c.targetId });
        if (status === 'active') bindings.push(bindingFor(census.agents.get(c.agentId)!, census.agents.get(c.targetId)!));
      }
      lastPairs = [...bindings, ...unverified];
      lastListed = pairsSignature(bindings);
      return { bindings, unverified };
    } catch (err) {
      // telemetry-exempt: logged; the pairs are kept unverified until a read succeeds
      appLog('core:mcp', 'warn', 'Could not read Dispatcher connections; keeping them as they are', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
      return { bindings: [], unverified: lastPairs };
    }
  },
};

/**
 * The links the Connections card shows as the Dispatcher's. `active` is a wire
 * this source alone owns. `suspended` has no binding at all. A pair the user
 * also drew is neither: it reads as an ordinary wire.
 */
export async function listDispatcherLinksForUser(options: { strict?: boolean } = {}): Promise<DispatcherLink[]> {
  const connections = await readDispatcherConnections(options);
  if (connections.length === 0) return [];
  const census = await readAgentCensus(options);
  const dispatcherOn = isDispatcherEnabled();
  const owned = listSoleOwnedPairs(DISPATCHER_CONNECTION_SOURCE_ID);
  const out: DispatcherLink[] = [];
  for (const c of connections) {
    if (isBindingRemovedByUser(c.agentId, c.targetId)) continue;
    if (options.strict) {
      const ends = [endStatus(c.agentId, c.agentProjectPath, census), endStatus(c.targetId, c.targetProjectPath, census)];
      if (ends.includes('gone')) continue;
      if (ends.includes('unverified') || census.agents.get(c.agentId)?.projectPath !== c.agentProjectPath
        || census.agents.get(c.targetId)?.projectPath !== c.targetProjectPath) {
        throw new Error('Saved Dispatcher connection sources could not be checked without recovery.');
      }
    }
    const bound = bindingManager.getBindingsForAgent(c.agentId).some((b) => b.targetId === c.targetId);
    const status = statusOf(c, census, dispatcherOn);
    const shape = status === 'suspended' && !bound ? 'suspended' : owned.some((p) => samePair(p, c)) ? 'active' : null;
    if (!shape) continue;
    out.push({
      agentId: c.agentId,
      targetId: c.targetId,
      agentName: census.agents.get(c.agentId)?.agent.name ?? c.agentId,
      targetName: census.agents.get(c.targetId)?.agent.name ?? c.targetId,
      status: shape,
      ...(shape === 'suspended' && { reason: suspensionOf(c, census, dispatcherOn).reason }),
    });
  }
  return out;
}

// ── Keeping up with changes ──────────────────────────────────────────────

export type DispatcherWatchWorkKind = 'initial-settlement' | 'change-check' | 'user-removal' | 'user-draw';
/** Synchronous observation only; undefined return excludes async observers. No payloads. */
export type DispatcherWatchWorkObserver = (kind: DispatcherWatchWorkKind, terminal: Promise<unknown>) => undefined;

/**
 * Keep the store and the wires in step: the user removing or drawing a pair, and
 * any change that can move a link's status (an agent's policy, MCP,
 * the Dispatcher, the project list). Returns an unsubscribe function.
 */
export function watchDispatcherConnections(onChanged: () => unknown, observeWork?: DispatcherWatchWorkObserver): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const accepted = (kind: DispatcherWatchWorkKind, terminal: Promise<unknown>): void => {
    if (!observeWork) return;
    try { observeWork(kind, terminal); } catch {
      // telemetry-exempt: optional observation must not change accepted work or
      // its existing error/retry behavior. Never catch/replace terminal itself.
    }
  };

  const check = async (): Promise<void> => {
    if (writesBlocked) await probeStoreWrites();
    if (await settlePendingRemovals() || writesBlocked) scheduleRetry?.();
    const { connections, removedByUser } = await withStoreLock(loadStore);
    if (connections.length === 0 && removedByUser.length === 0 && lastListed === '') return;
    const census = await readAgentCensus();
    const gone = await pruneGoneConnections(census);
    if (gone.length > 0) {
      appLog('core:mcp', 'info', 'Dropped Dispatcher connections whose ends are gone', { meta: { removed: gone.length } });
    }
    const dispatcherOn = isDispatcherEnabled();
    const wanted = connections.filter((c) => statusOf(c, census, dispatcherOn) === 'active');
    if (pairsSignature(wanted) !== lastListed && !stopped) await onChanged();
  };

  const changed = (): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    // Coalesce a burst of writes, and stay out of the writer's call stack.
    timer = setTimeout(() => {
      timer = null;
      accepted('change-check', check().catch((err) => {
        // telemetry-exempt: logged; the next change retries, and rebuilds read the store anyway
        appLog('core:mcp', 'warn', 'Could not update Dispatcher connections after a change', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }));
    }, 50);
  };

  const retry = (): void => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      changed();
    }, STORE_RETRY_MS);
    retryTimer.unref?.();
  };
  scheduleRetry = retry;
  // Removals an earlier session left pending go into the store as soon as it takes them.
  accepted('initial-settlement', settlePendingRemovals().then((again) => { if (again) retry(); }));

  const projectChanged = (projectPath: string): void => {
    // The Dispatcher's own writes (status, sessions) never move a link.
    if (!isDispatcherPath(projectPath)) changed();
  };

  const unsubscribers = [
    onAgentConfigChanged(projectChanged),
    onDispatcherChanged(changed),
    projectStore.onProjectsChanged(changed),
    onBindingRemovedByUser((agentId, targetId) => {
      accepted('user-removal', recordUserRemoval({ agentId, targetId }).then((recorded) => {
        if (recorded) appLog('core:mcp', 'info', 'The user removed a Dispatcher connection', { meta: { agentId, targetId } });
        if (pendingRemovals.has(pairKey({ agentId, targetId }))) retry();
      }, (err) => {
        // telemetry-exempt: logged; the pair stays skipped this session
        appLog('core:mcp', 'warn', 'Could not record a user-removed Dispatcher connection', {
          meta: { agentId, targetId, error: err instanceof Error ? err.message : String(err) },
        });
      }));
    }),
    onBindingDrawnByUser((agentId, targetId) => {
      accepted('user-draw', clearUserRemoval({ agentId, targetId }).catch((err) => {
        // telemetry-exempt: logged; the Dispatcher stays refused for this pair, which is the safe side
        appLog('core:mcp', 'warn', 'Could not clear a Dispatcher connection removal', {
          meta: { agentId, targetId, error: err instanceof Error ? err.message : String(err) },
        });
      }));
    }),
  ];
  return () => {
    stopped = true;
    if (scheduleRetry === retry) scheduleRetry = null;
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (timer) clearTimeout(timer);
    timer = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };
}

/** For testing: forget what was seen so far. */
export function _resetDispatcherConnectionsForTesting(): void {
  lastPairs = [];
  lastListed = '';
  lock = Promise.resolve();
  pendingRemovals.clear();
  pendingSaved = true;
  writesProven = false;
  writesBlocked = false;
  scheduleRetry = null;
}
