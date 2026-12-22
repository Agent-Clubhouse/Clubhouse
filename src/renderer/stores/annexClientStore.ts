import { useNotificationStore } from './notificationStore';
import { IPC } from '../../shared/ipc-channels';
import { BULLETIN_CHANGED_EVENT, readChangedGroupIds, type ChangedGroupIds } from '../../shared/group-change-events';
import { PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import type { AnnexProblem } from '../../shared/annex-problems';
import { useToastStore } from './toastStore';
/**
 * Zustand store for Annex V2 client state (controller side).
 *
 * Manages satellite connection state and snapshots, updated via IPC events
 * from the main process.
 */
import { create } from 'zustand';
import { ALL_CACHED_DOMAINS, CachedDomain, onRemoteProjectionMutation, reconcileCachedValue, sameSnapshotValue } from './snapshot-delta';
import { namespacedAgentId, namespacedProjectId, parseNamespacedId, satellitePrefix, useRemoteProjectStore } from './remoteProjectStore';
import type { AgentStatus, HelperDeleteChoice, SatelliteSnapshot } from '../../shared/types';
import { isQuestionStatus } from '../../shared/chat-agent-status';
import type { ChatEvent } from '../../shared/chat';
import type { PendingPermissionInfo } from '../../shared/permission-types';
import { usePendingPermissionStore } from './pendingPermissionStore';

// Retained across reconnects and listener reinstallations, never hydrated from snapshots.
const seenGrantAttention = new Set<string>();

const remoteChatListeners = new Set<(satelliteId: string, event: ChatEvent) => void>();

const snapshotListeners = new Set<(satelliteId: string) => void>();

/** Shown when a remote computer refuses a terminal size this desktop requested (#4409). */
export const REMOTE_SIZE_REFUSED_MESSAGE = 'The remote computer refused this terminal size.';
const SIZE_REFUSALS_MAX = 256;
/**
 * Refusals already shown, once per remote terminal (null: a refusal naming no valid agent,
 * once per host). Forgotten when the host disconnects, the agent leaves its snapshot or the
 * shell closes; past the bound the oldest goes first, which can only show a notice again.
 */
const sizeRefusals = new Map<string, { satelliteId: string; agentId: string | null }>();

/**
 * Whether an error event is a host refusing a requested terminal size. If so, its notice
 * shows once for that terminal and nothing else happens: no retry, and the terminal's
 * known size is left as it was.
 */
function routeSizeRefusal(satelliteId: string, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  if (p.op !== 'pty:resize' || (p.code !== undefined ? p.code : p.message) !== 'invalid_size') return false;
  const agentId = typeof p.agentId === 'string' && p.agentId.length > 0 && p.agentId.length <= 256 ? p.agentId : null;
  const key = JSON.stringify([satelliteId, agentId]);
  if (sizeRefusals.has(key)) return true;
  sizeRefusals.set(key, { satelliteId, agentId });
  if (sizeRefusals.size > SIZE_REFUSALS_MAX) sizeRefusals.delete(sizeRefusals.keys().next().value!);
  useToastStore.getState().addToast(REMOTE_SIZE_REFUSED_MESSAGE, 'error');
  return true;
}

/** A Canvas or plugin shell, by the ids this desktop gives them. Snapshots list agents, never shells. */
const isShellSessionId = (id: string) => id.startsWith('canvas-widget-terminal:') || id.startsWith('plugin:');

/** Forget a shell's shown refusal once the host says it exited or closed. */
function forgetClosedShellRefusal(satelliteId: string, type: string, payload: unknown): void {
  if ((type !== 'pty:exit' && type !== 'pty:close:ack') || !payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  // An exit names an agent or a shell; a close ack, only a shell.
  const id = type === 'pty:close:ack' ? p.sessionId : p.agentId;
  if (typeof id === 'string' && (type === 'pty:close:ack' || isShellSessionId(id))) sizeRefusals.delete(JSON.stringify([satelliteId, id]));
}

/** Forget a host's shown refusals: all of them, or those of agents not in `present`. */
function forgetSizeRefusals(satelliteId: string, present?: ReadonlySet<string>): void {
  for (const [key, entry] of sizeRefusals) {
    if (entry.satelliteId !== satelliteId) continue;
    if (!present || (entry.agentId !== null && !isShellSessionId(entry.agentId) && !present.has(entry.agentId))) sizeRefusals.delete(key);
  }
}

/** The agent ids a snapshot lists, or null when it doesn't list them. */
function snapshotAgentIds(snapshot: SatelliteSnapshot): Set<string> | null {
  if (!objectMap(snapshot.agents)) return null;
  const ids = new Set<string>();
  const add = (entry: unknown) => { if (objectMap(entry) && typeof entry.id === 'string') ids.add(entry.id); };
  for (const list of Object.values(snapshot.agents)) if (Array.isArray(list)) list.forEach(add);
  if (objectMap(snapshot.quickAgents)) for (const list of Object.values(snapshot.quickAgents)) if (Array.isArray(list)) list.forEach(add);
  add(snapshot.dispatcher?.agent);
  return ids;
}

/** For tests: forget every shown refusal; returns how many there were. */
export function _resetSizeRefusalsForTests(): number {
  const count = sizeRefusals.size;
  sizeRefusals.clear();
  return count;
}

/** Hears each snapshot from a connected satellite (it comes on every connect and reconnect), with its id. */
export function onSatelliteSnapshot(listener: (satelliteId: string) => void): () => void {
  snapshotListeners.add(listener);
  return () => { snapshotListeners.delete(listener); };
}

const boardListeners = new Set<(satelliteId: string, ids: ChangedGroupIds) => void>();

/** Hears which boards on a satellite changed (#5470). Null: any may have, as after a gap in its events. */
export function onRemoteBoardChanged(listener: (satelliteId: string, ids: ChangedGroupIds) => void): () => void {
  boardListeners.add(listener);
  return () => { boardListeners.delete(listener); };
}

const importListeners = new Set<(satelliteId: string) => void>();

/** Hears that a satellite's repository imports changed, or may have in a gap in its events (#5470). */
export function onRemoteImportsChanged(listener: (satelliteId: string) => void): () => void {
  importListeners.add(listener);
  return () => { importListeners.delete(listener); };
}

/** Hears each chat event from a connected satellite, with its satellite id (#2390). */
export function onRemoteChatEvent(listener: (satelliteId: string, event: ChatEvent) => void): () => void {
  remoteChatListeners.add(listener);
  return () => { remoteChatListeners.delete(listener); };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SatelliteState = 'disconnected' | 'discovering' | 'connecting' | 'connected';

export interface SatelliteConnection {
  id: string;
  alias: string;
  icon: string;
  color: string;
  fingerprint: string;
  state: SatelliteState;
  host: string;
  mainPort: number;
  pairingPort: number;
  snapshot: SatelliteSnapshot | null;
  /** Main-only positive receipt for a snapshot from the current pinned socket; absent for retained/unattested snapshots. */
  snapshotReceipt?: string;
  /** Existing main-process connection epoch; no role data is retained here. */
  connectionGeneration?: number;
  /** Epoch ms when `snapshot` was last received from the host (#3961); absent when unknown. */
  snapshotAt?: number;
  lastError: string | null;
  /** It tells this computer when its group project boards and rosters change (#5470). Absent: poll it. */
  groupChangeEvents?: boolean;
  /** It tells this computer when its repository imports change (#5470). Absent: poll them. */
  importChangeEvents?: boolean;
  /** The classified reason behind `lastError`, with what to do about it. */
  problem?: AnnexProblem;
  /** This connection's satellite can't build a snapshot yet, and is retrying. */
  snapshotUnavailable?: boolean;
  /** Renderer-only: cached catalog reconciliation was incomplete; await a live snapshot. */
  catalogIncomplete?: boolean;
  /** The pairing can't be used any more; `lastError` says why. Pair again to connect. */
  needsPairing?: boolean;
}

function remotePermission(satelliteId: string, value: unknown): PendingPermissionInfo | null {
  const p = value && typeof value === 'object' ? value as Partial<PendingPermissionInfo & { timeout: number; deadline: number; remainingMs: number }> : {};
  const timeoutMs = p.timeoutMs ?? p.timeout;
  if (typeof p.requestId !== 'string' || p.requestId.length === 0
    || typeof p.agentId !== 'string' || p.agentId.length === 0
    || typeof p.toolName !== 'string' || p.toolName.length === 0
    || typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    console.warn('[annex-client] Invalid remote permission projection');
    return null;
  }
  // Host-computed remainingMs avoids cross-host wall-clock skew; an explicit <= 0 is already expired on the host (#5261).
  let createdAt: number;
  if (p.remainingMs !== undefined) {
    if (typeof p.remainingMs !== 'number' || !Number.isFinite(p.remainingMs) || p.remainingMs <= 0 || p.remainingMs > timeoutMs) {
      console.warn('[annex-client] Stale or invalid remote permission remainingMs');
      return null;
    }
    createdAt = Date.now() + p.remainingMs - timeoutMs;
  } else {
    createdAt = p.createdAt ?? (typeof p.deadline === 'number' ? p.deadline - timeoutMs : Number.NaN);
  }
  if (!Number.isFinite(createdAt)) {
    console.warn('[annex-client] Invalid remote permission projection');
    return null;
  }
  return {
    ...p,
    requestId: namespacedAgentId(satelliteId, p.requestId),
    ...(typeof p.chatRequestId === 'string' && p.chatRequestId.length > 0 && { chatRequestId: p.chatRequestId }),
    agentId: namespacedAgentId(satelliteId, p.agentId),
    toolName: p.toolName,
    createdAt,
    timeoutMs,
  };
}

function syncRemotePermissions(satelliteId: string, permissions: unknown[]): void {
  usePendingPermissionStore.getState().hydrateRemote(satelliteId, permissions.map((p) => remotePermission(satelliteId, p)).filter((p) => p !== null));
}

// Invalidates local reads when any newer IPC update (including an incremental event)
// arrives. A second read also supersedes the first, regardless of completion order.
let satelliteRevision = 0;
let satelliteListRevision = 0;
let satelliteReadId = 0;
let startupRead: { promise: Promise<void>; listRevision: number } | null = null;

// IPC clones have no shared object identity or socket epoch. Keep an independent
// comparison copy: this is duplicate suppression, not a freshness/sequence test.
type SnapshotComparison = { snapshot?: SatelliteSnapshot; uncertain: number; deferred: number };
const comparedSnapshots = new WeakMap<SatelliteConnection, SnapshotComparison>();
const comparisonFor = (satellite: SatelliteConnection): SnapshotComparison => {
  let comparison = comparedSnapshots.get(satellite);
  if (!comparison) {
    comparison = { uncertain: 0, deferred: 0 };
    comparedSnapshots.set(satellite, comparison);
  }
  return comparison;
};

// Invalidate before handlers/timers, including no-op/unknown-ID settlements.
const eventDomains: Record<string, number> = {
  'pty:exit': CachedDomain.Agents | CachedDomain.Details | CachedDomain.Permissions,
  'agent:completed': CachedDomain.Agents | CachedDomain.Details | CachedDomain.Permissions,
  'agent:woken': CachedDomain.Agents,
  'agent:spawned': CachedDomain.Agents,
  'agent:status': CachedDomain.Agents | CachedDomain.Details | CachedDomain.Permissions,
  'hook:event': CachedDomain.Details,
  'structured:event': CachedDomain.Details,
  'permission:request': CachedDomain.Permissions,
  'permission:response': CachedDomain.Permissions,
  'session:paused': CachedDomain.Pause,
  'session:resumed': CachedDomain.Pause,
  'canvas:state': CachedDomain.Canvas | CachedDomain.AppCanvas,
  'group-project:changed': CachedDomain.Groups,
  'group-project:list': CachedDomain.Groups,
  'bulletin:message': CachedDomain.Digests,
};

function visibleDirectory(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((row) => row && typeof row === 'object'
    && Object.prototype.hasOwnProperty.call(row, 'id') && typeof row.id === 'string' && row.id.length > 0)) return null;
  const ids = value.map((row) => row.id as string);
  return new Set(ids).size === ids.length ? ids : null;
}
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const objectMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const canvasValue = (value: unknown): boolean => objectMap(value) && Array.isArray(value.canvases)
  && value.canvases.every((row) => objectMap(row) && (row.views === undefined || Array.isArray(row.views))) && typeof value.activeCanvasId === 'string';
const memberValue = (entry: unknown): boolean => Array.isArray(entry)
  && entry.every((row) => objectMap(row) && typeof row.agentId === 'string' && typeof row.agentName === 'string' && typeof row.status === 'string');
function typedMap<T>(value: unknown, valid: (entry: unknown) => boolean): Record<string, T> | undefined {
  return objectMap(value) ? Object.fromEntries(Object.entries(value).filter(([, entry]) => valid(entry))) as Record<string, T> : undefined;
}
function projectionInput(snapshot: SatelliteSnapshot): SatelliteSnapshot {
  return {
    ...snapshot,
    projects: visibleDirectory(snapshot.projects) === null ? [] : snapshot.projects,
    groupProjects: visibleDirectory(snapshot.groupProjects) === null ? undefined : snapshot.groupProjects,
    canvasState: typedMap(snapshot.canvasState, canvasValue),
    appCanvasState: canvasValue(snapshot.appCanvasState) ? snapshot.appCanvasState : undefined,
    bulletinDigests: typedMap(snapshot.bulletinDigests, Array.isArray),
    groupProjectMembers: typedMap(snapshot.groupProjectMembers, memberValue),
  };
}
function establishedDomains(snapshot: SatelliteSnapshot): number {
  let domains = CachedDomain.Agents | CachedDomain.Details | CachedDomain.ProjectIcons
    | CachedDomain.AgentIcons | CachedDomain.Plugins | CachedDomain.Permissions | CachedDomain.Pause;
  const projects = visibleDirectory(snapshot.projects);
  const groups = visibleDirectory(snapshot.groupProjects);
  if (projects !== null) domains |= CachedDomain.Projects;
  if (groups !== null) domains |= CachedDomain.Groups;
  const omitted = (snapshot as SatelliteSnapshot & { snapshotTruncated?: { omitted?: string[] } }).snapshotTruncated?.omitted;
  const canvasOmitted = omitted?.includes('canvasState');
  const covers = (directory: string[] | null, map: unknown, valid: (entry: unknown) => boolean) => directory !== null
    && objectMap(map) && directory.every((id) => own(map, id) && valid(map[id]));
  if (!canvasOmitted && covers(projects, snapshot.canvasState, canvasValue)) domains |= CachedDomain.Canvas;
  if (!canvasOmitted && canvasValue(snapshot.appCanvasState)) domains |= CachedDomain.AppCanvas;
  if (covers(groups, snapshot.bulletinDigests, Array.isArray)) domains |= CachedDomain.Digests;
  if (covers(groups, snapshot.groupProjectMembers, memberValue)) domains |= CachedDomain.Members;
  return domains;
}

const projectVisibilityDomains = CachedDomain.Projects | CachedDomain.Agents | CachedDomain.Details
  | CachedDomain.Permissions | CachedDomain.ProjectIcons | CachedDomain.AgentIcons | CachedDomain.Canvas;
const groupVisibilityDomains = CachedDomain.Groups | CachedDomain.Digests | CachedDomain.Members;
function visibilityLoss(satelliteId: string, priorProjects: string[], priorGroups: string[]): number {
  const store = useRemoteProjectStore.getState();
  const projects = new Set((store.satelliteProjects[satelliteId] ?? []).map((project) => project.id));
  const groups = new Set(visibleDirectory(store.remoteGroupProjects[satelliteId]) ?? []);
  return (priorProjects.some((id) => !projects.has(id)) ? projectVisibilityDomains : 0)
    | (priorGroups.some((id) => !groups.has(id)) ? groupVisibilityDomains : 0);
}

/** Explicit authoritative visibility only; absence/invalid directories never evict. */
function reconcileAuthoritativeVisibility(satelliteId: string, snapshot: SatelliteSnapshot, priorProjects: string[], priorGroups: string[], uncertain: number) {
  const projects = visibleDirectory(snapshot.projects);
  const groups = visibleDirectory(snapshot.groupProjects);
  const prefix = satellitePrefix(satelliteId);
  const groupPrefix = `${satelliteId}::`;
  let removed = visibilityLoss(satelliteId, priorProjects, priorGroups);
  let deferred = 0;
  useRemoteProjectStore.setState((state) => {
    const canvases = { ...state.remoteCanvasState };
    const digests = { ...state.remoteBulletinDigests };
    const members = { ...state.remoteGroupProjectMembers };
    if (projects !== null) {
      const visible = new Set(projects.map((id) => namespacedProjectId(satelliteId, id)));
      for (const key of Object.keys(canvases)) if (key.startsWith(prefix) && !visible.has(key)) { delete canvases[key]; removed |= projectVisibilityDomains; }
      for (const id of projects) {
        const key = namespacedProjectId(satelliteId, id);
        if (!priorProjects.includes(key) && !(objectMap(snapshot.canvasState) && own(snapshot.canvasState, id) && canvasValue(snapshot.canvasState[id]))) {
          if (own(canvases, key) || (uncertain & CachedDomain.Canvas)) deferred |= CachedDomain.Canvas;
          delete canvases[key];
        }
      }
    }
    if (groups !== null) {
      const visible = new Set(groups.map((id) => `${groupPrefix}${id}`));
      for (const key of Object.keys(digests)) if (key.startsWith(groupPrefix) && !visible.has(key)) { delete digests[key]; removed |= groupVisibilityDomains; }
      for (const key of Object.keys(members)) if (key.startsWith(groupPrefix) && !visible.has(key)) { delete members[key]; removed |= groupVisibilityDomains; }
      for (const id of groups) if (!priorGroups.includes(id)) {
        const key = `${groupPrefix}${id}`;
        if (!(objectMap(snapshot.bulletinDigests) && own(snapshot.bulletinDigests, id) && Array.isArray(snapshot.bulletinDigests[id]))) {
          if (own(digests, key) || (uncertain & CachedDomain.Digests)) deferred |= CachedDomain.Digests;
          delete digests[key];
        }
        if (!(objectMap(snapshot.groupProjectMembers) && own(snapshot.groupProjectMembers, id) && memberValue(snapshot.groupProjectMembers[id]))) {
          if (own(members, key) || (uncertain & CachedDomain.Members)) deferred |= CachedDomain.Members;
          delete members[key];
        }
      }
    }
    return { remoteCanvasState: canvases, remoteBulletinDigests: digests, remoteGroupProjectMembers: members };
  });
  return { removed, deferred };
}

function applySnapshot(satellite: SatelliteConnection, snapshot: SatelliteSnapshot): void {
  useRemoteProjectStore.getState().applySatelliteSnapshot(satellite.id, satellite.alias, snapshot);
  syncRemotePermissions(satellite.id, snapshot.pendingPermissions ?? []);
  useAnnexClientStore.setState((state) => ({
    satellitePaused: { ...state.satellitePaused, [satellite.id]: !!snapshot.sessionPaused },
  }));
}

function applyCachedSnapshot(satellite: SatelliteConnection, previous: SatelliteSnapshot, next: SatelliteSnapshot, uncertain: number): number {
  let deferred = useRemoteProjectStore.getState().applyCachedSatelliteSnapshot(satellite.id, satellite.alias, projectionInput(previous), projectionInput(next),
    uncertain | (visibleDirectory(next.projects) === null ? CachedDomain.Projects : 0));
  const permissions = (snapshot: SatelliteSnapshot) => Object.fromEntries(
    (snapshot.pendingPermissions ?? []).map((value) => remotePermission(satellite.id, value))
      .filter((value) => value !== null).map((value) => [value.requestId, value]),
  );
  usePendingPermissionStore.setState((state) => {
    const result = reconcileCachedValue(state.byRequestId, permissions(previous), permissions(next), !!(uncertain & CachedDomain.Permissions));
    if (result.deferred) deferred |= CachedDomain.Permissions;
    return { byRequestId: result.value };
  });
  useAnnexClientStore.setState((state) => {
    const result = reconcileCachedValue(state.satellitePaused,
      { [satellite.id]: !!previous.sessionPaused }, { [satellite.id]: !!next.sessionPaused }, !!(uncertain & CachedDomain.Pause));
    if (result.deferred) deferred |= CachedDomain.Pause;
    return { satellitePaused: result.value };
  });
  return deferred;
}

type SatelliteEvent = { satelliteId: string; type: string; payload: unknown };
type CatalogOperation =
  | { kind: 'run'; agentId: string; status: 'running' | 'sleeping' | 'error'; clearPermissions: boolean }
  | { kind: 'status'; agentId: string; status: import('../../shared/types').AgentDetailedStatus }
  | { kind: 'permission'; permission: PendingPermissionInfo }
  | { kind: 'settled'; requestId: string; agentId?: string }
  | { kind: 'pause'; paused: boolean };

function isConnectedSatellite(satelliteId: string): boolean {
  return useAnnexClientStore.getState().satellites.some((s) => s.id === satelliteId && s.state === 'connected');
}

function settleRemotePermission(satelliteId: string, requestId: string, agentId?: string): void {
  const nsReqId = namespacedAgentId(satelliteId, requestId);
  const existing = usePendingPermissionStore.getState().byRequestId[nsReqId];
  usePendingPermissionStore.getState().removePending(nsReqId);
  const nsAgentId = existing?.agentId ?? (agentId ? namespacedAgentId(satelliteId, agentId) : undefined);
  if (!nsAgentId) return;
  const hasRemaining = Object.values(usePendingPermissionStore.getState().byRequestId).some((perm) => perm.agentId === nsAgentId);
  if (!hasRemaining) {
    const rawAgentId = parseNamespacedId(nsAgentId)?.agentId;
    if (rawAgentId) {
      cancelThrottledHookUpdates(satelliteId, rawAgentId, true);
      useRemoteProjectStore.getState().clearRemotePermissionStatusForAgent(satelliteId, rawAgentId);
    }
  }
}

// Startup only: a local read can contain a snapshot older than an event already
// delivered to this renderer. Main doesn't fold status/permission events into its
// cache. Retain bounded projection operations until the first catalog is seeded.
// Never retain PTY/chat bodies or arbitrary events. Unsupported changes defer the
// catalog rather than claim the cached inventory is current.
function startupJournal() {
  const hosts = new Map<string, { operations: CatalogOperation[]; bytes: number; blocked: boolean }>();
  let bytes = 0;
  let overflow = false;
  let active = true;
  let snapshots = 0;
  const size = (value: unknown, budget = 2048, depth = 0): number => {
    if (depth > 12) return Infinity;
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return 8;
    if (typeof value === 'string') return value.length * 2;
    if (typeof value !== 'object') return Infinity;
    let total = 0;
    for (const key of Object.keys(value)) {
      total += key.length * 2 + size((value as Record<string, unknown>)[key], budget - total, depth + 1);
      if (total > budget) return Infinity;
    }
    return total;
  };
  const clear = (id: string) => {
    const host = hosts.get(id);
    if (host) bytes -= host.bytes;
    hosts.delete(id);
  };
  const blocked = (id: string) => active && !useRemoteProjectStore.getState().satelliteProjects[id]
    && (overflow || !!hosts.get(id)?.blocked);
  return {
    get snapshotRevision() { return snapshots; },
    clear,
    blocked,
    stop() { active = false; hosts.clear(); bytes = 0; },
    defer() { overflow = true; },
    record({ satelliteId, type, payload }: SatelliteEvent) {
      if (!active) return;
      if (type === 'snapshot') {
        clear(satelliteId);
        // An authoritative snapshot replaces every preceding operation. If its
        // host metadata isn't here yet, one new local read can fetch that cache.
        if (!useAnnexClientStore.getState().satellites.some((sat) => sat.id === satelliteId && sat.state === 'connected')) snapshots++;
        return;
      }
      const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
      if ((satellite && satellite.state !== 'connected') || useRemoteProjectStore.getState().satelliteProjects[satelliteId]) return;
      if (['pty:data', 'chat:event', 'theme:changed', 'error', BULLETIN_CHANGED_EVENT, PROJECT_IMPORTS_CHANGED_EVENT].includes(type)) return;
      let host = hosts.get(satelliteId);
      if (!host) {
        if (hosts.size >= 8 || satelliteId.length > 256) { overflow = true; return; }
        host = { operations: [], bytes: satelliteId.length * 2, blocked: false };
        bytes += host.bytes;
        hosts.set(satelliteId, host);
      }
      if (host.blocked) return;
      const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const agentId = p.agentId ?? p.id;
      const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256;
      const operations: CatalogOperation[] = [];
      if (type === 'pty:exit' || type === 'agent:completed' || type === 'agent:woken') {
        if (validId(agentId)) operations.push({ kind: 'run', agentId, status: type === 'agent:woken' ? 'running' : 'sleeping', clearPermissions: type !== 'agent:woken' });
      } else if (type === 'agent:status' || type === 'hook:event' || type === 'structured:event') {
        if (validId(agentId)) {
          const stopped = type === 'agent:status' && (p.status === 'sleeping' || p.status === 'error');
          if (type === 'agent:status' && (p.status === 'running' || p.status === 'sleeping' || p.status === 'error')) {
            operations.push({ kind: 'run', agentId, status: p.status, clearPermissions: stopped });
          }
          const status = p.detailedStatus as import('../../shared/types').AgentDetailedStatus;
          if (!stopped && status && ['idle', 'working', 'needs_permission', 'waiting_input', 'tool_error'].includes(status.state)
            && typeof status.message === 'string' && Number.isFinite(status.timestamp)
            && (status.toolName === undefined || typeof status.toolName === 'string')) {
            operations.push({ kind: 'status', agentId, status: { state: status.state, message: status.message, timestamp: status.timestamp, ...(status.terminalPrompt && { terminalPrompt: status.terminalPrompt }), ...(status.toolName && { toolName: status.toolName }) } });
          }
        }
      } else if (type === 'permission:response') {
        if (validId(p.requestId)) {
          operations.push({ kind: 'settled', requestId: p.requestId, ...(validId(p.agentId) && { agentId: p.agentId }) });
        }
      } else if (type === 'canvas:mutation:error' || type === 'error') {
      const message = (payload as { message?: unknown })?.message;
      // A refused terminal size has its own notice, shown once (#4409); every other failure as before.
      if (!routeSizeRefusal(satelliteId, payload) && typeof message === 'string') useToastStore.getState().addToast(`Remote action failed: ${message}`, 'error');
    } else if (type === 'permission:request') {
        const permission = remotePermission(satelliteId, payload);
        if (permission && validId(p.requestId) && validId(p.agentId)) {
          // Copy only the validated permission projection, never sibling payload fields.
          operations.push({ kind: 'permission', permission: {
            requestId: permission.requestId, agentId: permission.agentId, toolName: permission.toolName,
            ...(permission.chatRequestId && { chatRequestId: permission.chatRequestId }),
            createdAt: permission.createdAt, timeoutMs: permission.timeoutMs,
            ...(permission.toolInput && { toolInput: permission.toolInput }),
            ...(permission.toolInputTruncated && { toolInputTruncated: permission.toolInputTruncated }),
            ...(typeof permission.message === 'string' && { message: permission.message }),
          } });
        }
      } else if (type === 'session:paused' || type === 'session:resumed') {
        operations.push({ kind: 'pause', paused: type === 'session:paused' });
      }
      const retained = size(operations);
      if (!operations.length || host.operations.length + operations.length > 32 || retained > 2048 || bytes + retained > 32768) {
        bytes -= host.bytes;
        host.operations = [];
        host.bytes = 0;
        host.blocked = true;
        return;
      }
      host.operations.push(...structuredClone(operations));
      host.bytes += retained;
      bytes += retained;
    },
    replay(id: string) {
      let domains = 0;
      for (const operation of hosts.get(id)?.operations ?? []) {
        const store = useRemoteProjectStore.getState();
        domains |= operation.kind === 'run'
          ? CachedDomain.Agents
            | (operation.clearPermissions ? CachedDomain.Permissions : 0)
            | (operation.status === 'sleeping' || operation.status === 'error' ? CachedDomain.Details : 0)
          : operation.kind === 'status'
            ? CachedDomain.Details
            : operation.kind === 'pause'
              ? CachedDomain.Pause
              : operation.kind === 'settled'
                ? CachedDomain.Permissions | CachedDomain.Details
                : CachedDomain.Permissions;
        if (operation.kind === 'run') {
          if (operation.clearPermissions) {
            cancelThrottledHookUpdates(id, operation.agentId);
            usePendingPermissionStore.getState().clearForAgent(namespacedAgentId(id, operation.agentId));
          }
          store.updateRemoteAgentRunState(id, operation.agentId, operation.status);
        } else if (operation.kind === 'status') {
          if (operation.status.state === 'needs_permission' && !isQuestionStatus(operation.status)) {
            const remoteAgent = store.remoteAgents[namespacedAgentId(id, operation.agentId)];
            if (!remoteAgent || remoteAgent.status !== 'running') continue;
          }
          store.updateRemoteAgentStatus(id, operation.agentId, operation.status);
        } else if (operation.kind === 'permission') {
          const remoteAgent = store.remoteAgents[operation.permission.agentId];
          if (!remoteAgent || remoteAgent.status !== 'running') continue;
          usePendingPermissionStore.getState().addPending(operation.permission);
        } else if (operation.kind === 'settled') {
          settleRemotePermission(id, operation.requestId, operation.agentId);
        } else useAnnexClientStore.setState((state) => ({ satellitePaused: { ...state.satellitePaused, [id]: operation.paused } }));
      }
      clear(id);
      return domains;
    },
  };
}
type StartupJournal = ReturnType<typeof startupJournal>;

function reconcileSatellites(satellites: SatelliteConnection[], journal?: StartupJournal): void {
  const previous = useAnnexClientStore.getState().satellites;
  const paused = { ...useAnnexClientStore.getState().satellitePaused };
  for (const sat of previous) {
    if (!satellites.some((next) => next.id === sat.id && next.state === 'connected')) {
      cancelThrottledHookUpdates(sat.id);
      forgetSizeRefusals(sat.id);
      syncRemotePermissions(sat.id, []);
      useRemoteProjectStore.getState().clearRemotePermissionStatuses(sat.id);
      delete paused[sat.id];
    }
    // Keep last-known catalog on disconnect, as before; forgetting removes it.
    if (!satellites.some((next) => next.id === sat.id)) {
      cancelThrottledHookUpdates(sat.id);
      useRemoteProjectStore.getState().removeSatellite(sat.id);
      journal?.clear(sat.id);
    }
  }
  const next = satellites.map((sat) => {
    const old = previous.find((item) => item.id === sat.id);
    const previousComparison = old && comparedSnapshots.get(old);
    const comparison = previousComparison?.snapshot;
    const metadata = { uncertain: previousComparison?.uncertain ?? (!journal ? ALL_CACHED_DOMAINS : 0), deferred: previousComparison?.deferred ?? 0 };
    const duplicate = comparison !== undefined && sameSnapshotValue(comparison, sat.snapshot);
    const missingCatalog = !useRemoteProjectStore.getState().satelliteProjects[sat.id];
    const cachedBeforeReconnect = duplicate && old?.state !== 'connected' && sat.state === 'connected' && missingCatalog;
    const invalidProjects = !!sat.snapshot && visibleDirectory(sat.snapshot.projects) === null;
    const incomplete = old?.catalogIncomplete || journal?.blocked(sat.id) || cachedBeforeReconnect || invalidProjects;
    const connection = { ...sat, snapshot: duplicate ? old!.snapshot : sat.snapshot, ...(incomplete && { catalogIncomplete: true }) };
    const nextComparison = { ...metadata, snapshot: sat.snapshot ? (duplicate ? comparison : structuredClone(sat.snapshot)) : undefined };
    if (incomplete && !nextComparison.deferred && sat.snapshot) nextComparison.deferred |= establishedDomains(sat.snapshot);
    comparedSnapshots.set(connection, nextComparison);
    if (sat.state !== 'connected') {
      cancelThrottledHookUpdates(sat.id);
      syncRemotePermissions(sat.id, []);
      useRemoteProjectStore.getState().clearRemotePermissionStatuses(sat.id);
      delete paused[sat.id];
      journal?.clear(sat.id);
      nextComparison.uncertain |= ALL_CACHED_DOMAINS;
    } else if (incomplete && old?.state !== 'connected') {
      // Incomplete reconnect before a fresh live snapshot: keep stale CLI permissions cleared without dropping valid unrelated rows (#5261).
      cancelThrottledHookUpdates(sat.id);
      syncRemotePermissions(sat.id, []);
      useRemoteProjectStore.getState().clearRemotePermissionStatuses(sat.id);
    } else if (!incomplete && sat.snapshot && (!duplicate || missingCatalog)) {
      if (missingCatalog) {
        applySnapshot(connection, projectionInput(sat.snapshot));
        nextComparison.uncertain |= journal?.replay(sat.id) ?? 0;
      } else if (comparison) {
        const prior = useRemoteProjectStore.getState();
        const priorProjects = (prior.satelliteProjects[sat.id] ?? []).map((project) => project.id);
        const priorGroups = visibleDirectory(prior.remoteGroupProjects[sat.id]) ?? [];
        nextComparison.deferred |= applyCachedSnapshot(connection, comparison, sat.snapshot, nextComparison.uncertain);
        nextComparison.uncertain |= visibilityLoss(sat.id, priorProjects, priorGroups);
        if (nextComparison.deferred) connection.catalogIncomplete = true;
      } else {
        // Existing rows without a source baseline cannot be reconciled safely.
        connection.catalogIncomplete = true;
        nextComparison.deferred |= CachedDomain.Projects | CachedDomain.Agents | CachedDomain.Details | CachedDomain.Permissions | CachedDomain.Pause;
      }
      paused[sat.id] = useAnnexClientStore.getState().satellitePaused[sat.id];
    }
    return connection;
  });
  useAnnexClientStore.setState({ satellites: next, satellitePaused: paused });
}

// ---------------------------------------------------------------------------
// Discovered service type (mirrors main process DiscoveredService)
// ---------------------------------------------------------------------------

export interface DiscoveredService {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  host: string;
  mainPort: number;
  pairingPort: number;
  publicKey: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface PairResult {
  success: boolean;
  /** A plain sentence to show as is. */
  error?: string;
  alias?: string;
}

/** Shown when the request never reached the main process. */
export const PAIRING_UNAVAILABLE_ERROR = "Couldn't start pairing. Try again.";

interface AnnexClientStoreState {
  satellites: SatelliteConnection[];
  discoveredServices: DiscoveredService[];
  /** Track which satellites have paused remote control */
  satellitePaused: Record<string, boolean>;
  loadSatellites: () => Promise<void>;
  loadDiscovered: () => Promise<void>;
  /** Reads a discovered service's certificate fingerprint, for comparing its code before pairing. */
  probeService: (fingerprint: string) => Promise<{ success: boolean; certFingerprint?: string; error?: string }>;
  /** Pairs with a discovered service after `probeService`. */
  pairWith: (fingerprint: string, pin: string) => Promise<PairResult>;
  /** Pairs using another computer's pairing link. */
  pairWithLink: (link: string, addressOverride?: string) => Promise<PairResult>;
  pairWithEndpoint: (address: string, pin: string, certificateFingerprint: string) => Promise<PairResult>;
  connect: (fingerprint: string, bearerToken?: string) => Promise<void>;
  disconnect: (fingerprint: string) => Promise<void>;
  forgetSatellite: (fingerprint: string) => Promise<void>;
  forgetAllSatellites: () => Promise<void>;
  retry: (fingerprint: string) => Promise<void>;
  scan: () => Promise<void>;
  sendPtyInput: (satelliteId: string, agentId: string, data: string) => Promise<void>;
  /** Binary input (one byte per character, from xterm `onBinary`). */
  sendPtyBinary: (satelliteId: string, agentId: string, data: string) => Promise<void>;
  sendClipboardImage: (satelliteId: string, agentId: string, base64: string, mimeType: string) => Promise<void>;
  sendPtyResize: (satelliteId: string, agentId: string, cols: number, rows: number) => Promise<void>;
  sendAgentSpawn: (satelliteId: string, params: unknown) => Promise<void>;
  sendAgentKill: (satelliteId: string, agentId: string) => Promise<void>;
  sendAgentWake: (satelliteId: string, agentId: string, options?: { resume?: boolean; mission?: string }) => Promise<void>;
  requestPtyBuffer: (satelliteId: string, agentId: string) => Promise<string>;
  /** The buffer plus the seq it includes; `satellitePtyDataBus` chunks carry the same seq. */
  requestPtyBufferSnapshot: (satelliteId: string, agentId: string) => Promise<{ data: string; seq: number }>;
  sendAgentCreateDurable: (satelliteId: string, projectId: string, params: {
    name: string; color: string; model?: string; useWorktree?: boolean;
    orchestrator?: string; freeAgentMode?: boolean; mcpIds?: string[];
  }) => Promise<unknown>;
  sendAgentDeleteDurable: (satelliteId: string, projectId: string, agentId: string, mode: string, helpers?: HelperDeleteChoice) => Promise<unknown>;
  requestWorktreeStatus: (satelliteId: string, projectId: string, agentId: string) => Promise<unknown>;
  sendAgentReorder: (satelliteId: string, projectId: string, orderedIds: string[]) => Promise<void>;
}

export const useAnnexClientStore = create<AnnexClientStoreState>((set) => ({
  satellites: [],
  discoveredServices: [],
  satellitePaused: {},

  loadSatellites: async () => {
    // Settings may request the same initial catalog while the app bridge starts.
    // Share its overlay/read rather than race a second unprotected hydration.
    if (startupRead?.listRevision === satelliteListRevision) return startupRead.promise;
    const readId = ++satelliteReadId;
    const revision = satelliteRevision;
    try {
      const satellites: SatelliteConnection[] = await window.clubhouse.annexClient.getSatellites();
      if (readId !== satelliteReadId || revision !== satelliteRevision) return;
      reconcileSatellites(satellites);
    } catch (err) {
      console.warn('[annex-client] loadSatellites failed:', err);
    }
  },

  loadDiscovered: async () => {
    try {
      const discoveredServices = await window.clubhouse.annexClient.getDiscovered();
      set({ discoveredServices });
    } catch (err) {
      console.warn('[annex-client] loadDiscovered failed:', err);
    }
  },

  probeService: async (fingerprint) => {
    try {
      return await window.clubhouse.annexClient.probeService(fingerprint);
    } catch {
      return { success: false, error: PAIRING_UNAVAILABLE_ERROR };
    }
  },

  pairWith: async (fingerprint, pin) => {
    try {
      return await window.clubhouse.annexClient.pairWith(fingerprint, pin);
    } catch {
      return { success: false, error: PAIRING_UNAVAILABLE_ERROR };
    }
  },

  pairWithLink: async (link, addressOverride) => {
    try {
      return await window.clubhouse.annexClient.pairWithLink(link, addressOverride);
    } catch {
      return { success: false, error: PAIRING_UNAVAILABLE_ERROR };
    }
  },

  pairWithEndpoint: async (address, pin, certificateFingerprint) => {
    try {
      return await window.clubhouse.annexClient.pairWithEndpoint(address, pin, certificateFingerprint);
    } catch {
      return { success: false, error: PAIRING_UNAVAILABLE_ERROR };
    }
  },

  connect: async (fingerprint, bearerToken) => {
    try {
      await window.clubhouse.annexClient.connect(fingerprint, bearerToken);
    } catch (err) {
      console.warn('[annex-client] connect failed:', fingerprint, err);
    }
  },

  disconnect: async (fingerprint) => {
    try {
      await window.clubhouse.annexClient.disconnect(fingerprint);
    } catch (err) {
      console.warn('[annex-client] disconnect failed:', fingerprint, err);
    }
  },

  forgetSatellite: async (fingerprint) => {
    try {
      await window.clubhouse.annexClient.forgetSatellite(fingerprint);
    } catch (err) {
      console.warn('[annex-client] forgetSatellite failed:', fingerprint, err);
    }
  },

  forgetAllSatellites: async () => {
    try {
      await window.clubhouse.annexClient.forgetAllSatellites();
    } catch (err) {
      console.warn('[annex-client] forgetAllSatellites failed:', err);
    }
  },

  retry: async (fingerprint) => {
    try {
      await window.clubhouse.annexClient.retry(fingerprint);
    } catch (err) {
      console.warn('[annex-client] retry failed:', fingerprint, err);
    }
  },

  scan: async () => {
    try {
      await window.clubhouse.annexClient.scan();
    } catch (err) {
      console.warn('[annex-client] scan failed:', err);
    }
  },

  sendPtyInput: async (satelliteId, agentId, data) => {
    try {
      await window.clubhouse.annexClient.ptyInput(satelliteId, agentId, data);
    } catch (err) {
      console.warn('[annex-client] sendPtyInput failed:', satelliteId, agentId, err);
    }
  },

  sendPtyBinary: async (satelliteId, agentId, data) => {
    try {
      await window.clubhouse.annexClient.ptyInputBinary(satelliteId, agentId, data);
    } catch (err) {
      console.warn('[annex-client] sendPtyBinary failed:', satelliteId, agentId, err);
    }
  },

  sendClipboardImage: async (satelliteId, agentId, base64, mimeType) => {
    try {
      await window.clubhouse.annexClient.clipboardImage(satelliteId, agentId, base64, mimeType);
    } catch (err) {
      console.warn('[annex-client] sendClipboardImage failed:', satelliteId, agentId, err);
    }
  },

  sendPtyResize: async (satelliteId, agentId, cols, rows) => {
    try {
      await window.clubhouse.annexClient.ptyResize(satelliteId, agentId, cols, rows);
    } catch (err) {
      console.warn('[annex-client] sendPtyResize failed:', satelliteId, agentId, err);
    }
  },

  sendAgentSpawn: async (satelliteId, params) => {
    try {
      await window.clubhouse.annexClient.agentSpawn(satelliteId, params);
    } catch (err) {
      useToastStore.getState().addToast(`Remote action failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.warn('[annex-client] sendAgentSpawn failed:', satelliteId, err);
      throw err;
    }
  },

  sendAgentKill: async (satelliteId, agentId) => {
    try {
      await window.clubhouse.annexClient.agentKill(satelliteId, agentId);
    } catch (err) {
      useToastStore.getState().addToast(`Remote action failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.warn('[annex-client] sendAgentKill failed:', satelliteId, agentId, err);
      throw err;
    }
  },

  sendAgentWake: async (satelliteId, agentId, options) => {
    try {
      await window.clubhouse.annexClient.agentWake(satelliteId, agentId, options);
    } catch (err) {
      useToastStore.getState().addToast(`Remote action failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.warn('[annex-client] sendAgentWake failed:', satelliteId, agentId, err);
      throw err;
    }
  },

  requestPtyBuffer: async (satelliteId, agentId) => {
    try {
      return await window.clubhouse.annexClient.ptyGetBuffer(satelliteId, agentId);
    } catch (err) {
      console.warn('[annex-client] requestPtyBuffer failed:', satelliteId, agentId, err);
      return '';
    }
  },

  requestPtyBufferSnapshot: (satelliteId, agentId) =>
    window.clubhouse.annexClient.ptyGetBufferSnapshot(satelliteId, agentId),

  sendAgentCreateDurable: async (satelliteId, projectId, params) => {
    return window.clubhouse.annexClient.agentCreateDurable(satelliteId, projectId, params);
  },

  sendAgentDeleteDurable: async (satelliteId, projectId, agentId, mode, helpers) => {
    return window.clubhouse.annexClient.agentDeleteDurable(satelliteId, projectId, agentId, mode, helpers);
  },

  requestWorktreeStatus: async (satelliteId, projectId, agentId) => {
    return window.clubhouse.annexClient.agentWorktreeStatus(satelliteId, projectId, agentId);
  },

  sendAgentReorder: async (satelliteId, projectId, orderedIds) => {
    try {
      await window.clubhouse.annexClient.agentReorder(satelliteId, projectId, orderedIds);
    } catch (err) {
      useToastStore.getState().addToast(`Remote action failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      console.warn('[annex-client] sendAgentReorder failed:', satelliteId, projectId, err);
    }
  },
}));

// ---------------------------------------------------------------------------
// Satellite PTY Data Bus — simple event emitter for forwarding pty:data events
// ---------------------------------------------------------------------------

/**
 * `seq` is the controller's output seq at the end of `data`, matching
 * `requestPtyBufferSnapshot` (see `unseenPtySuffix`).
 */
type PtyDataListener = (satelliteId: string, agentId: string, data: string, seq?: number) => void;
const ptyDataListeners = new Set<PtyDataListener>();

export const satellitePtyDataBus = {
  on(listener: PtyDataListener): () => void {
    ptyDataListeners.add(listener);
    return () => { ptyDataListeners.delete(listener); };
  },
  emit(satelliteId: string, agentId: string, data: string, seq?: number): void {
    for (const listener of ptyDataListeners) {
      try { listener(satelliteId, agentId, data, seq); } catch (err) {
        console.warn('[annex-client] ptyDataBus listener threw:', err);
      }
    }
  },
};

// ---------------------------------------------------------------------------
// Satellite PTY Exit Bus — forwards pty:exit events to terminal plugin listeners
// ---------------------------------------------------------------------------

type PtyExitListener = (satelliteId: string, agentId: string, exitCode: number) => void;
const ptyExitListeners = new Set<PtyExitListener>();

export const satellitePtyExitBus = {
  on(listener: PtyExitListener): () => void {
    ptyExitListeners.add(listener);
    return () => { ptyExitListeners.delete(listener); };
  },
  emit(satelliteId: string, agentId: string, exitCode: number): void {
    for (const listener of ptyExitListeners) {
      try { listener(satelliteId, agentId, exitCode); } catch (err) {
        console.warn('[annex-client] ptyExitBus listener threw:', err);
      }
    }
  },
};

// ---------------------------------------------------------------------------
// Event batching — reduces setState frequency from 100+/sec to ~10/sec
// ---------------------------------------------------------------------------

/** Batch PTY data events into 100ms windows to avoid per-keystroke setState. */
const ptyDataBuffer: Array<{ satelliteId: string; agentId: string; data: string; seq?: number }> = [];
let ptyDataFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushPtyData(): void {
  ptyDataFlushTimer = null;
  const batch = ptyDataBuffer.splice(0);
  for (const { satelliteId, agentId, data, seq } of batch) {
    satellitePtyDataBus.emit(satelliteId, agentId, data, seq);
  }
}

function enqueuePtyData(satelliteId: string, agentId: string, data: string, seq?: number): void {
  ptyDataBuffer.push({ satelliteId, agentId, data, seq });
  if (!ptyDataFlushTimer) {
    ptyDataFlushTimer = setTimeout(flushPtyData, 100);
  }
}

/** Throttle hook/structured status events to 50ms per agent. */
const hookThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingHookPayloads = new Map<string, { satelliteId: string; agentId: string; detailedStatus: import('../../shared/types').AgentDetailedStatus }>();

/**
 * Invalidate queued throttled hook/status updates so a pending needs_permission
 * timer cannot resurrect a ghost after resolve, stop, snapshot or disconnect (#5261).
 */
function cancelThrottledHookUpdates(satelliteId: string, agentId?: string, permissionOnly = false): void {
  for (const [key, payload] of [...pendingHookPayloads.entries()]) {
    if (payload.satelliteId !== satelliteId) continue;
    if (agentId !== undefined && payload.agentId !== agentId) continue;
    if (permissionOnly && (payload.detailedStatus.state !== 'needs_permission' || isQuestionStatus(payload.detailedStatus))) continue;
    const timer = hookThrottleTimers.get(key);
    if (timer) clearTimeout(timer);
    hookThrottleTimers.delete(key);
    pendingHookPayloads.delete(key);
  }
}

function throttledHookUpdate(
  satelliteId: string, agentId: string,
  detailedStatus: import('../../shared/types').AgentDetailedStatus,
): void {
  const key = `${satelliteId}:${agentId}`;
  pendingHookPayloads.set(key, { satelliteId, agentId, detailedStatus });
  if (!hookThrottleTimers.has(key)) {
    hookThrottleTimers.set(key, setTimeout(() => {
      hookThrottleTimers.delete(key);
      const payload = pendingHookPayloads.get(key);
      pendingHookPayloads.delete(key);
      if (!payload) return;
      if (!isConnectedSatellite(payload.satelliteId)) return;
      if (payload.detailedStatus.state === 'needs_permission' && !isQuestionStatus(payload.detailedStatus)) {
        const remoteAgent = useRemoteProjectStore.getState().remoteAgents[namespacedAgentId(payload.satelliteId, payload.agentId)];
        if (!remoteAgent || remoteAgent.status !== 'running') return;
      }
      useRemoteProjectStore.getState().updateRemoteAgentStatus(
        payload.satelliteId, payload.agentId, payload.detailedStatus,
      );
    }, 50));
  }
}

/** Listen for satellite updates pushed from main process. */
export function initAnnexClientListener(): () => void {
  let active = true;
  const journal = startupJournal();
  const unsubMutations = onRemoteProjectionMutation((satelliteId, domains) => {
    const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
    if (active && satellite) comparisonFor(satellite).uncertain |= domains;
  });
  // Existing records can span a listener observation gap; this is not an epoch.
  for (const satellite of useAnnexClientStore.getState().satellites) comparisonFor(satellite).uncertain |= ALL_CACHED_DOMAINS;
  const unsubSatellites = window.clubhouse.annexClient.onSatellitesChanged((satellites: SatelliteConnection[]) => {
    if (!active) return;
    satelliteRevision++;
    satelliteListRevision++;
    reconcileSatellites(satellites, journal);
  });

  const unsubDiscovered = window.clubhouse.annexClient.onDiscoveredChanged((services: DiscoveredService[]) => {
    if (!active) return;
    useAnnexClientStore.setState({ discoveredServices: services });
  });

  const unsubEvents = window.clubhouse.annexClient.onSatelliteEvent((event: { satelliteId: string; type: string; payload: unknown }) => {
    if (!active) return;
    const { satelliteId, type, payload } = event;

    satelliteRevision++;
    const currentSatellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
    if (currentSatellite && eventDomains[type]) comparisonFor(currentSatellite).uncertain |= eventDomains[type];
    journal.record(event);
    forgetClosedShellRefusal(satelliteId, type, payload);
    if (type === 'snapshot') {
      const satellite = useAnnexClientStore.getState().satellites.find((s) => s.id === satelliteId);
      // A late frame cannot restore a removed host's catalog or permissions.
      if (satellite?.state !== 'connected') return;
      cancelThrottledHookUpdates(satelliteId);
      const snap = payload as SatelliteSnapshot;
      const store = useRemoteProjectStore.getState();
      const priorProjectRows = store.satelliteProjects[satelliteId];
      const priorProjects = (priorProjectRows ?? []).map((project) => project.id);
      const priorGroups = visibleDirectory(store.remoteGroupProjects[satelliteId]) ?? [];
      const input = projectionInput(snap);
      applySnapshot(satellite, input);
      const present = snapshotAgentIds(snap);
      if (present) forgetSizeRefusals(satelliteId, present);
      if (visibleDirectory(snap.projects) === null) useRemoteProjectStore.setState((state) => {
        const projects = { ...state.satelliteProjects };
        if (priorProjectRows) projects[satelliteId] = priorProjectRows;
        else delete projects[satelliteId];
        return { satelliteProjects: projects };
      });
      const previous = comparisonFor(satellite);
      const visibility = reconcileAuthoritativeVisibility(satelliteId, snap, priorProjects, priorGroups, previous.uncertain);
      const established = establishedDomains(snap);
      const deferred = (previous.deferred & ~established) | visibility.deferred
        | (visibleDirectory(snap.projects) === null ? CachedDomain.Projects : 0);
      const connection = { ...satellite, snapshot: snap, catalogIncomplete: !!deferred };
      comparedSnapshots.set(connection, { snapshot: structuredClone(input), uncertain: (ALL_CACHED_DOMAINS & ~established) | visibility.removed | visibility.deferred, deferred });
      useAnnexClientStore.setState((state) => ({
        satellites: state.satellites.map((sat) => sat.id === satelliteId ? connection : sat),
      }));
      for (const listener of [...snapshotListeners]) {
        try { listener(satelliteId); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
      }
    } else if (type === 'canvas:mutation:error' || type === 'error') {
      const message = (payload as { message?: unknown })?.message;
      // A refused terminal size has its own notice, shown once (#4409); every other failure as before.
      if (!routeSizeRefusal(satelliteId, payload) && typeof message === 'string') useToastStore.getState().addToast(`Remote action failed: ${message}`, 'error');
    } else if (type === 'host:notice') {
      const p = payload as { channel?: string; args?: unknown[] };
      if (!Array.isArray(p?.args)) return;
      const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId && sat.state === 'connected');
      if (!satellite) return;
      const rawId = typeof p.args[0] === 'string' ? p.args[0] : undefined;
      const agent = rawId ? Object.values(satellite.snapshot?.agents ?? {}).flat().find((a) => a.id === rawId)
        ?? (satellite.snapshot?.dispatcher?.agent?.id === rawId ? satellite.snapshot.dispatcher.agent : undefined) : undefined;
      const name = `${agent?.name ?? rawId ?? 'Action'} @ ${satellite.alias}`;
      const id = rawId ? namespacedAgentId(satelliteId, rawId) : undefined;
      const project = agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined;
      if (p.channel === IPC.APP.AGENT_ATTENTION) {
        const attention = p.args[1] as { message?: unknown; title?: unknown; requestId?: unknown };
        if (typeof attention?.message !== 'string') return;
        if (typeof attention.requestId === 'string') {
          const key = JSON.stringify([satelliteId, attention.requestId]);
          if (seenGrantAttention.has(key)) return;
          seenGrantAttention.add(key);
        }
        useNotificationStore.getState().checkAndNotify(name, 'attention', undefined, id, project, {
          message: attention.message,
          ...(typeof attention.title === 'string' && { title: `${attention.title} — ${name}` }),
        });
      } else if ([IPC.AGENT.AGENT_WAKE_FAILED, IPC.AGENT.AGENT_SLEEP_REASON, IPC.CHAT.RUNTIME_NOTICE, 'actions:notice'].some((channel) => channel === p.channel)) {
        const notice = (rawId ? p.args[1] : p.args[0]) as { message?: string; reason?: string } | string;
        const reason = typeof notice === 'string' ? notice : notice?.message ?? notice?.reason;
        if (typeof reason === 'string') useToastStore.getState().addToast(`${name}: ${reason}. Open the agent or Actions to review.`, p.channel === IPC.AGENT.AGENT_SLEEP_REASON ? 'info' : 'error');
      }
    } else if (type === 'permission:request') {
      if (!useAnnexClientStore.getState().satellites.some((sat) => sat.id === satelliteId && sat.state === 'connected')) return;
      const permission = remotePermission(satelliteId, payload);
      if (permission) {
        const fresh = !usePendingPermissionStore.getState().byRequestId[permission.requestId];
        usePendingPermissionStore.getState().addPending(permission);
        if (fresh) {
          const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
          const agent = Object.values(satellite?.snapshot?.agents ?? {}).flat().find((a) => namespacedAgentId(satelliteId, a.id) === permission.agentId);
          useNotificationStore.getState().checkAndNotify(`${agent?.name ?? 'Agent'} @ ${satellite?.alias ?? satelliteId}`,
            'permission_request', permission.toolName, permission.agentId,
            agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined);
        }
      }
    } else if (type === 'permission:response') {
      const p = payload as { requestId?: string; agentId?: string };
      if (typeof p?.requestId === 'string') {
        settleRemotePermission(satelliteId, p.requestId, typeof p.agentId === 'string' && p.agentId ? p.agentId : undefined);
      }
    } else if (type === 'chat:event') {
      // A satellite chat agent's event (#2390): the chat store keys it by the namespaced agent id.
      const p = payload as { agentId?: string; event?: { agentId?: string } };
      if (p?.event && typeof p.event === 'object') {
        for (const listener of [...remoteChatListeners]) {
          try { listener(satelliteId, p.event as never); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
        }
      }
    } else if (type === 'pty:data') {
      const p = payload as { agentId: string; data: string; seq?: number };
      enqueuePtyData(satelliteId, p.agentId, p.data, typeof p.seq === 'number' ? p.seq : undefined);
    } else if (type === 'hook:event') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Agent detailed status update (pre_tool, post_tool, etc.)
      const p = payload as { agentId: string; event: unknown; detailedStatus?: import('../../shared/types').AgentDetailedStatus };
      if (p.agentId && p.detailedStatus) {
        throttledHookUpdate(satelliteId, p.agentId, p.detailedStatus);
        const event = p.event as { kind?: string; toolName?: string };
        if (event && ['stop', 'tool_error', 'permission_request'].includes(event.kind ?? '')) {
          const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
          if (satellite?.state === 'connected') {
            const agent = Object.values(satellite.snapshot?.agents ?? {}).flat().find((a) => a.id === p.agentId);
            useNotificationStore.getState().checkAndNotify(`${agent?.name ?? p.agentId} @ ${satellite.alias}`,
              event.kind!, event.toolName, namespacedAgentId(satelliteId, p.agentId),
              agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined);
          }
        }
      }
    } else if (type === 'agent:status') {
      if (!isConnectedSatellite(satelliteId)) return;
      // A chat agent's status on a session state change or turn start/end (#2211).
      // Older satellites never send detailedStatus here.
      const p = payload as { id?: string; agentId?: string; status?: string; detailedStatus?: import('../../shared/types').AgentDetailedStatus };
      const agentId = p.agentId || p.id;
      const stopped = p.status === 'sleeping' || p.status === 'error';
      if (agentId && stopped) {
        cancelThrottledHookUpdates(satelliteId, agentId);
        usePendingPermissionStore.getState().clearForAgent(namespacedAgentId(satelliteId, agentId));
      } else if (agentId && p.detailedStatus) {
        throttledHookUpdate(satelliteId, agentId, p.detailedStatus);
      }
      // Its run state too, so a durable chat agent that slept there shows asleep here (a lead's Dispatcher, #3352).
      if (agentId && p.status && ['running', 'sleeping', 'waking', 'error', 'creating', 'spawning'].includes(p.status)) {
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, p.status as AgentStatus);
      }
    } else if (type === 'structured:event') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Sent only by satellites on versions before structured mode was removed.
      const p = payload as { agentId: string; event: unknown; detailedStatus?: import('../../shared/types').AgentDetailedStatus };
      if (p.agentId && p.detailedStatus) {
        throttledHookUpdate(satelliteId, p.agentId, p.detailedStatus);
        const event = p.event as { kind?: string; toolName?: string };
        if (event && ['stop', 'tool_error', 'permission_request'].includes(event.kind ?? '')) {
          const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
          if (satellite?.state === 'connected') {
            const agent = Object.values(satellite.snapshot?.agents ?? {}).flat().find((a) => a.id === p.agentId);
            useNotificationStore.getState().checkAndNotify(`${agent?.name ?? p.agentId} @ ${satellite.alias}`,
              event.kind!, event.toolName, namespacedAgentId(satelliteId, p.agentId),
              agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined);
          }
        }
      }
    } else if (type === 'agent:woken') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Existing agent woken — update status to 'running'
      const p = payload as { agentId?: string; id?: string };
      const agentId = p.agentId || p.id;
      if (agentId) {
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, 'running');
      }
    } else if (type === 'agent:spawned') {
      if (!isConnectedSatellite(satelliteId)) return;
      // New or existing agent spawned — upsert into remote agents
      const p = payload as {
        id?: string; agentId?: string; name?: string; kind?: string;
        status?: string; projectId?: string; prompt?: string;
        model?: string; orchestrator?: string; freeAgentMode?: boolean;
        parentAgentId?: string;
      };
      const agentId = p.id || p.agentId;
      if (agentId) {
        useRemoteProjectStore.getState().upsertRemoteAgent(satelliteId, {
          id: agentId,
          name: p.name || agentId,
          kind: (p.kind || 'quick') as import('../../shared/types').AgentKind,
          status: (p.status === 'starting' ? 'running' : p.status || 'running') as import('../../shared/types').AgentStatus,
          projectId: p.projectId || '',
          color: '',
          mission: p.prompt,
          model: p.model,
          orchestrator: p.orchestrator as import('../../shared/types').OrchestratorId | undefined,
          freeAgentMode: p.freeAgentMode,
          parentAgentId: p.parentAgentId,
        });
      }
    } else if (type === 'pty:exit' || type === 'agent:completed') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Agent stopped — update status to 'sleeping'
      const p = payload as { agentId?: string; id?: string; exitCode?: number };
      const agentId = p.agentId || p.id;
      if (agentId) {
        cancelThrottledHookUpdates(satelliteId, agentId);
        usePendingPermissionStore.getState().clearForAgent(namespacedAgentId(satelliteId, agentId));
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, 'sleeping');
        satellitePtyExitBus.emit(satelliteId, agentId, p.exitCode ?? -1);
      }
    } else if (type === 'canvas:state') {
      const p = payload as { projectId?: string | null; state?: unknown; scope?: string };
      if (p.state && (p.projectId || p.scope === 'global')) {
        const isAppLevel = !p.projectId || p.scope === 'global';
        const nsProjId = isAppLevel ? '' : `remote||${satelliteId}||${p.projectId}`;
        const cs = p.state as {
          canvasId: string; views: unknown[]; viewport: unknown;
          nextZIndex: number; zoomedViewId: string | null;
          selectedViewId?: string | null; name: string;
          allCanvasTabs?: Array<{ id: string; name: string }>;
          activeCanvasId?: string;
          wireDefinitions?: Array<{
            agentId: string; targetId: string; targetKind: string; label: string;
            agentName?: string; targetName?: string; projectName?: string;
            instructions?: Record<string, string>; disabledTools?: string[];
          }>;
          zoneWireDefinitions?: Array<{
            id: string; sourceZoneId: string; targetId: string;
            targetType: 'zone' | 'agent' | 'group-project' | 'browser';
          }>;
        };

        // Re-namespace agent/project IDs in views — the satellite stores
        // original IDs but the controller needs namespaced IDs to resolve
        // remote agents from its store.
        const namespacedViews = (cs.views as any[]).map((v: any) => {
          const patched = { ...v };
          if (patched.agentId && typeof patched.agentId === 'string' && !patched.agentId.startsWith('remote||')) {
            patched.agentId = `remote||${satelliteId}||${patched.agentId}`;
          }
          if (patched.projectId && typeof patched.projectId === 'string' && !patched.projectId.startsWith('remote||')) {
            patched.projectId = `remote||${satelliteId}||${patched.projectId}`;
          }
          if (patched.metadata && typeof patched.metadata === 'object') {
            const meta = { ...patched.metadata };
            if (meta.agentId && typeof meta.agentId === 'string' && !meta.agentId.startsWith('remote||')) {
              meta.agentId = `remote||${satelliteId}||${meta.agentId}`;
            }
            if (meta.projectId && typeof meta.projectId === 'string' && !meta.projectId.startsWith('remote||')) {
              meta.projectId = `remote||${satelliteId}||${meta.projectId}`;
            }
            if (meta.groupProjectId && typeof meta.groupProjectId === 'string' && !meta.groupProjectId.startsWith('remote||')) {
              meta.groupProjectId = `remote||${satelliteId}||${meta.groupProjectId}`;
            }
            patched.metadata = meta;
          }
          return patched;
        });

        // Re-namespace agent/target IDs in wire definitions so wires resolve
        // correctly on the controller using namespaced agent IDs.
        const namespacedWires = cs.wireDefinitions?.map((w) => {
          const patched = { ...w };
          if (patched.agentId && !patched.agentId.startsWith('remote||')) {
            patched.agentId = `remote||${satelliteId}||${patched.agentId}`;
          }
          if (patched.targetId && !patched.targetId.startsWith('remote||')) {
            patched.targetId = `remote||${satelliteId}||${patched.targetId}`;
          }
          return patched;
        });

        // Re-namespace zone wires. Source is always a zone view id (view ids are
        // not namespaced). The target is namespaced only when it is an agent or
        // group-project id — those are namespaced in remoteAgents/view metadata;
        // zone/browser targets are view ids and stay verbatim.
        const ns = (id: string) => id.startsWith('remote||') ? id : `remote||${satelliteId}||${id}`;
        const namespacedZoneWires = cs.zoneWireDefinitions?.map((w) => {
          const patched = { ...w };
          if (patched.targetType === 'agent' || patched.targetType === 'group-project') {
            patched.targetId = ns(patched.targetId);
          }
          return patched;
        });

        // Helper to route canvas data to the correct store based on scope.
        // Deferred via requestIdleCallback to avoid blocking the event loop
        // with deep object cloning during rapid canvas:state bursts.
        const commitCanvasData = (data: { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }) => {
          const commit = () => {
            if (isAppLevel) {
              useRemoteProjectStore.getState().updateRemoteAppCanvasState(satelliteId, data);
            } else {
              useRemoteProjectStore.getState().updateRemoteCanvasState(nsProjId, data);
            }
          };
          if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(commit);
          } else {
            setTimeout(commit, 0);
          }
        };

        const existingStore = isAppLevel
          ? useRemoteProjectStore.getState().remoteAppCanvasState[satelliteId]
          : useRemoteProjectStore.getState().remoteCanvasState[nsProjId];
        const existing = existingStore as { canvases: any[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] } | undefined;

        if (cs.allCanvasTabs) {
          // Full tab metadata available — build complete canvas list.
          // Use full data for the canvas that changed, stub data for others.
          const canvases = cs.allCanvasTabs.map((tab) => {
            if (tab.id === cs.canvasId) {
              return {
                id: cs.canvasId,
                name: cs.name,
                views: namespacedViews,
                viewport: cs.viewport,
                nextZIndex: cs.nextZIndex,
                zoomedViewId: cs.zoomedViewId,
                selectedViewId: cs.selectedViewId ?? null,
              };
            }
            // Preserve existing data for other tabs if we have it
            const prev = existing?.canvases?.find((c: any) => c.id === tab.id);
            return prev || { id: tab.id, name: tab.name, views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null, selectedViewId: null };
          });
          commitCanvasData({
            canvases,
            activeCanvasId: cs.activeCanvasId || cs.canvasId,
            wireDefinitions: namespacedWires,
            zoneWireDefinitions: namespacedZoneWires,
          });
        } else if (existing) {
          // No tab metadata — merge single canvas into existing state
          const canvases = [...(existing.canvases as any[])];
          const idx = canvases.findIndex((c: any) => c.id === cs.canvasId);
          const updated = {
            id: cs.canvasId, name: cs.name, views: namespacedViews,
            viewport: cs.viewport, nextZIndex: cs.nextZIndex,
            zoomedViewId: cs.zoomedViewId,
            selectedViewId: cs.selectedViewId ?? null,
          };
          if (idx >= 0) {
            canvases[idx] = updated;
          } else {
            canvases.push(updated);
          }
          commitCanvasData({
            canvases,
            activeCanvasId: existing.activeCanvasId,
            wireDefinitions: namespacedWires ?? existing.wireDefinitions,
            zoneWireDefinitions: namespacedZoneWires ?? existing.zoneWireDefinitions,
          });
        } else {
          // First canvas state for this project/app
          commitCanvasData({
            canvases: [{
              id: cs.canvasId, name: cs.name, views: namespacedViews,
              viewport: cs.viewport, nextZIndex: cs.nextZIndex,
              zoomedViewId: cs.zoomedViewId,
              selectedViewId: cs.selectedViewId ?? null,
            }],
            activeCanvasId: cs.canvasId,
            wireDefinitions: namespacedWires,
            zoneWireDefinitions: namespacedZoneWires,
          });
        }
      }
    } else if (type === 'session:paused') {
      useAnnexClientStore.setState((state) => ({
        // The main process drops admission on this same socket event; keep cached snapshot data unchanged.
        satellites: state.satellites.map((sat) => sat.id === satelliteId ? { ...sat, snapshotReceipt: undefined } : sat),
        satellitePaused: { ...state.satellitePaused, [satelliteId]: true },
      }));
    } else if (type === 'session:resumed') {
      useAnnexClientStore.setState((state) => ({
        satellitePaused: { ...state.satellitePaused, [satelliteId]: false },
      }));
    } else if (type === 'group-project:changed') {
      const p = payload as { action?: string; project?: unknown };
      if (p.action && p.project) {
        useRemoteProjectStore.getState().updateRemoteGroupProject(satelliteId, p.action as string, p.project);
      }
    } else if (type === 'bulletin:message') {
      const p = payload as { projectId?: string; message?: unknown };
      if (p.projectId && p.message) {
        useRemoteProjectStore.getState().addRemoteBulletinMessage(satelliteId, p.projectId, p.message);
      }
    } else if (type === BULLETIN_CHANGED_EVENT) {
      const ids = readChangedGroupIds(payload);
      if (ids === undefined) return;
      for (const listener of [...boardListeners]) {
        try { listener(satelliteId, ids); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
      }
    } else if (type === PROJECT_IMPORTS_CHANGED_EVENT) {
      for (const listener of [...importListeners]) {
        try { listener(satelliteId); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
      }
    } else if (type === 'group-project:list') {
      const p = payload as { projects?: unknown[] };
      if (p.projects) {
        useRemoteProjectStore.getState().setRemoteGroupProjects(satelliteId, p.projects);
      }
    }
  });

  // Subscribe first. The startup-only overlay can preserve events delivered
  // before the initial catalog exists; ordinary later reads reject stale data.
  const readInitial = async (retried = false): Promise<void> => {
    const readId = ++satelliteReadId;
    const revision = satelliteRevision;
    const listRevision = satelliteListRevision;
    const snapshotRevision = journal.snapshotRevision;
    try {
      const satellites: SatelliteConnection[] = await window.clubhouse.annexClient.getSatellites();
      if (!active || readId !== satelliteReadId || listRevision !== satelliteListRevision) return;
      if (snapshotRevision !== journal.snapshotRevision) {
        if (!retried) return readInitial(true);
        // No retry loop under sustained snapshots. A live snapshot with host
        // metadata is the only authority that can clear this incomplete state.
        journal.defer();
      }
      const current = useAnnexClientStore.getState().satellites;
      reconcileSatellites(revision === satelliteRevision ? satellites : satellites.map((sat) => {
        const existing = current.find((item) => item.id === sat.id);
        return existing && useRemoteProjectStore.getState().satelliteProjects[sat.id] ? existing : sat;
      }), journal);
    } catch (err) {
      console.warn('[annex-client] loadSatellites failed:', err);
    }
  };
  const initialRead = { promise: readInitial(), listRevision: satelliteListRevision };
  startupRead = initialRead;
  void initialRead.promise.finally(() => {
    journal.stop();
    if (startupRead === initialRead) startupRead = null;
  });

  return () => {
    if (!active) return;
    if (startupRead === initialRead) startupRead = null;
    active = false;
    for (const satellite of useAnnexClientStore.getState().satellites) comparisonFor(satellite).uncertain |= ALL_CACHED_DOMAINS;
    journal.stop();
    satelliteRevision++;
    unsubSatellites();
    unsubDiscovered();
    unsubEvents();
    unsubMutations();
    // Discard buffered PTY data — do NOT emit into the next session on reconnect.
    if (ptyDataFlushTimer) { clearTimeout(ptyDataFlushTimer); ptyDataFlushTimer = null; }
    ptyDataBuffer.splice(0);
    for (const timer of hookThrottleTimers.values()) clearTimeout(timer);
    hookThrottleTimers.clear();
    pendingHookPayloads.clear();
  };
}
