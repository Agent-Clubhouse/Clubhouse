/** Bringing the window up to date with a paired computer: its snapshots, and the events that arrive while one is being read. */
import { isQuestionStatus } from '../../shared/chat-agent-status';
import { BULLETIN_CHANGED_EVENT } from '../../shared/group-change-events';
import { PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import type { PendingPermissionInfo } from '../../shared/permission-types';
import type { SatelliteSnapshot } from '../../shared/types';
import { useAnnexClientStore } from './annexClientStore';
import { usePendingPermissionStore } from './pendingPermissionStore';
import { namespacedAgentId, parseNamespacedId, useRemoteProjectStore } from './remoteProjectStore';
import { forgetSizeRefusals } from './remoteSizeRefusals';
import {
  comparedSnapshots, establishedDomains, projectionInput, remotePermission, type SatelliteConnection, visibilityLoss, visibleDirectory,
} from './satelliteVisibility';
import { ALL_CACHED_DOMAINS, CachedDomain, reconcileCachedValue, sameSnapshotValue } from './snapshot-delta';

function syncRemotePermissions(satelliteId: string, permissions: unknown[]): void {
  usePendingPermissionStore.getState().hydrateRemote(satelliteId, permissions.map((p) => remotePermission(satelliteId, p)).filter((p) => p !== null));
}

export function applySnapshot(satellite: SatelliteConnection, snapshot: SatelliteSnapshot): void {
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

export function isConnectedSatellite(satelliteId: string): boolean {
  return useAnnexClientStore.getState().satellites.some((s) => s.id === satelliteId && s.state === 'connected');
}

export function settleRemotePermission(satelliteId: string, requestId: string, agentId?: string): void {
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
export function startupJournal() {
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
        if (!isConnectedSatellite(satelliteId)) snapshots++;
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

export function reconcileSatellites(satellites: SatelliteConnection[], journal?: StartupJournal): void {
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

/** Throttle hook/structured status events to 50ms per agent. */
const hookThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingHookPayloads = new Map<string, { satelliteId: string; agentId: string; detailedStatus: import('../../shared/types').AgentDetailedStatus }>();

/**
 * Invalidate queued throttled hook/status updates so a pending needs_permission
 * timer cannot resurrect a ghost after resolve, stop, snapshot or disconnect (#5261).
 */
export function cancelThrottledHookUpdates(satelliteId: string, agentId?: string, permissionOnly = false): void {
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

export function throttledHookUpdate(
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

export function dropThrottledHookUpdates(): void {
  for (const timer of hookThrottleTimers.values()) clearTimeout(timer);
  hookThrottleTimers.clear();
  pendingHookPayloads.clear();
}
