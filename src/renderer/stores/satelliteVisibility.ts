/** What a paired computer's snapshot shows, and what has to leave the window when it stops showing something. */
import type { PendingPermissionInfo } from '../../shared/permission-types';
import { isRecord } from '../../shared/records';
import type { SatelliteConnection as MainSatelliteConnection, SatelliteConnectionState, SatelliteSnapshot } from '../../shared/types';
import { namespacedAgentId, namespacedProjectId, satellitePrefix, useRemoteProjectStore } from './remoteProjectStore';
import { CachedDomain } from './snapshot-delta';

export type SatelliteState = SatelliteConnectionState;

/** A connection as main sends it, with what only this window works out. */
export interface SatelliteConnection extends MainSatelliteConnection {
  /** Renderer-only: cached catalog reconciliation was incomplete; await a live snapshot. */
  catalogIncomplete?: boolean;
}

export function remotePermission(satelliteId: string, value: unknown): PendingPermissionInfo | null {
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

// IPC clones have no shared object identity or socket epoch. Keep an independent
// comparison copy: this is duplicate suppression, not a freshness/sequence test.
type SnapshotComparison = { snapshot?: SatelliteSnapshot; uncertain: number; deferred: number };
export const comparedSnapshots = new WeakMap<SatelliteConnection, SnapshotComparison>();
export const comparisonFor = (satellite: SatelliteConnection): SnapshotComparison => {
  let comparison = comparedSnapshots.get(satellite);
  if (!comparison) {
    comparison = { uncertain: 0, deferred: 0 };
    comparedSnapshots.set(satellite, comparison);
  }
  return comparison;
};

// Invalidate before handlers/timers, including no-op/unknown-ID settlements.
export const eventDomains: Record<string, number> = {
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

export function visibleDirectory(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((row) => row && typeof row === 'object'
    && Object.prototype.hasOwnProperty.call(row, 'id') && typeof row.id === 'string' && row.id.length > 0)) return null;
  const ids = value.map((row) => row.id as string);
  return new Set(ids).size === ids.length ? ids : null;
}
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const canvasValue = (value: unknown): boolean => isRecord(value) && Array.isArray(value.canvases)
  && value.canvases.every((row) => isRecord(row) && (row.views === undefined || Array.isArray(row.views))) && typeof value.activeCanvasId === 'string';
const memberValue = (entry: unknown): boolean => Array.isArray(entry)
  && entry.every((row) => isRecord(row) && typeof row.agentId === 'string' && typeof row.agentName === 'string' && typeof row.status === 'string');
function typedMap<T>(value: unknown, valid: (entry: unknown) => boolean): Record<string, T> | undefined {
  return isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, entry]) => valid(entry))) as Record<string, T> : undefined;
}
export function projectionInput(snapshot: SatelliteSnapshot): SatelliteSnapshot {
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
export function establishedDomains(snapshot: SatelliteSnapshot): number {
  let domains = CachedDomain.Agents | CachedDomain.Details | CachedDomain.ProjectIcons
    | CachedDomain.AgentIcons | CachedDomain.Plugins | CachedDomain.Permissions | CachedDomain.Pause;
  const projects = visibleDirectory(snapshot.projects);
  const groups = visibleDirectory(snapshot.groupProjects);
  if (projects !== null) domains |= CachedDomain.Projects;
  if (groups !== null) domains |= CachedDomain.Groups;
  const omitted = (snapshot as SatelliteSnapshot & { snapshotTruncated?: { omitted?: string[] } }).snapshotTruncated?.omitted;
  const canvasOmitted = omitted?.includes('canvasState');
  const covers = (directory: string[] | null, map: unknown, valid: (entry: unknown) => boolean) => directory !== null
    && isRecord(map) && directory.every((id) => own(map, id) && valid(map[id]));
  if (!canvasOmitted && covers(projects, snapshot.canvasState, canvasValue)) domains |= CachedDomain.Canvas;
  if (!canvasOmitted && canvasValue(snapshot.appCanvasState)) domains |= CachedDomain.AppCanvas;
  if (covers(groups, snapshot.bulletinDigests, Array.isArray)) domains |= CachedDomain.Digests;
  if (covers(groups, snapshot.groupProjectMembers, memberValue)) domains |= CachedDomain.Members;
  return domains;
}

const projectVisibilityDomains = CachedDomain.Projects | CachedDomain.Agents | CachedDomain.Details
  | CachedDomain.Permissions | CachedDomain.ProjectIcons | CachedDomain.AgentIcons | CachedDomain.Canvas;
const groupVisibilityDomains = CachedDomain.Groups | CachedDomain.Digests | CachedDomain.Members;
export function visibilityLoss(satelliteId: string, priorProjects: string[], priorGroups: string[]): number {
  const store = useRemoteProjectStore.getState();
  const projects = new Set((store.satelliteProjects[satelliteId] ?? []).map((project) => project.id));
  const groups = new Set(visibleDirectory(store.remoteGroupProjects[satelliteId]) ?? []);
  return (priorProjects.some((id) => !projects.has(id)) ? projectVisibilityDomains : 0)
    | (priorGroups.some((id) => !groups.has(id)) ? groupVisibilityDomains : 0);
}

/** Explicit authoritative visibility only; absence/invalid directories never evict. */
export function reconcileAuthoritativeVisibility(satelliteId: string, snapshot: SatelliteSnapshot, priorProjects: string[], priorGroups: string[], uncertain: number) {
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
        if (!priorProjects.includes(key) && !(isRecord(snapshot.canvasState) && own(snapshot.canvasState, id) && canvasValue(snapshot.canvasState[id]))) {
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
        if (!(isRecord(snapshot.bulletinDigests) && own(snapshot.bulletinDigests, id) && Array.isArray(snapshot.bulletinDigests[id]))) {
          if (own(digests, key) || (uncertain & CachedDomain.Digests)) deferred |= CachedDomain.Digests;
          delete digests[key];
        }
        if (!(isRecord(snapshot.groupProjectMembers) && own(snapshot.groupProjectMembers, id) && memberValue(snapshot.groupProjectMembers[id]))) {
          if (own(members, key) || (uncertain & CachedDomain.Members)) deferred |= CachedDomain.Members;
          delete members[key];
        }
      }
    }
    return { remoteCanvasState: canvases, remoteBulletinDigests: digests, remoteGroupProjectMembers: members };
  });
  return { removed, deferred };
}
