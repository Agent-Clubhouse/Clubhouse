import { create } from 'zustand';
import { CachedDomain, remoteProjectionMutated } from './snapshot-delta';
import type { PendingPermissionInfo, PermissionResolveOutcome } from '../../shared/permission-types';
import { isRemoteAgentId, parseNamespacedId, satellitePrefix } from './remoteProjectStore';
import { permissionContentVersion, permissionLogicalId } from './permissionIdentity';

/**
 * Pending approve/deny requests for durable (PTY) agents.
 *
 * Durable agents raise permission requests through the hook server, which
 * parks them in the main-process queue. Until issue #1553 only a connected
 * Annex/iOS client could answer them, so requests aged out after ~110s, fell
 * back to 'ask', and re-prompted immediately — the agent looked hung. This
 * store is the renderer half of the desktop-local approve/deny path.
 */
/** Targeted permission selection when navigating from Needs you (#5261). */
export interface PermissionSelectionTarget {
  agentId: string;
  runId?: string;
  kind?: 'permission' | 'question';
  source?: 'queue' | 'chat';
  requestId?: string;
  chatRequestId?: string;
  unlinkedQueueSource?: boolean;
  nonce: number;
}

interface PendingPermissionState {
  /** requestId → request. */
  byRequestId: Record<string, PendingPermissionInfo>;
  /** Last request explicitly targeted from Needs you so views open that exact prompt (#5261). */
  selectedTarget: PermissionSelectionTarget | null;

  /** Seed from the main process (window reload, agent view mount). */
  hydrate: (permissions: PendingPermissionInfo[]) => void;
  hydrateRemote: (satelliteId: string, permissions: PendingPermissionInfo[]) => void;
  /** A new request arrived. */
  addPending: (permission: PendingPermissionInfo) => void;
  /** A request was settled — by us, by Annex, or by timeout. */
  removePending: (requestId: string) => void;
  /** Drop everything for an agent (e.g. the agent stopped). */
  clearForAgent: (agentId: string) => void;
  /** Record the exact permission request chosen in Needs you. */
  selectTarget: (target: Omit<PermissionSelectionTarget, 'nonce'> | null) => void;
  /** Send a decision to the main process; removes the request on success. */
  resolve: (
    agentId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    reviewedDigest?: string,
  ) => Promise<PermissionResolveOutcome>;
}

/** Display mutation only; host decisions and existing action gates are unchanged. */
function remotePermissionMutated(id: string): void {
  const remote = parseNamespacedId(id);
  if (remote) remoteProjectionMutated(remote.satelliteId, CachedDomain.Permissions);
}

/** Pending requests for one agent, oldest first. */
export function selectPendingForAgent(
  state: Pick<PendingPermissionState, 'byRequestId'>,
  agentId: string,
): PendingPermissionInfo[] {
  return Object.values(state.byRequestId)
    .filter((p) => p.agentId === agentId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Synchronous per-request in-flight set keyed by stable logical-identity +
 * reviewed-content version (excluding receiver-derived timing) so snapshot
 * refreshes that replace JS objects or drift createdAt still deduplicate
 * same-tick / cross-surface taps while genuine content replacements remain distinct (#5261).
 */
const inFlightContentVersions = new Set<string>();
// Clearing the current target must not recycle a nonce still consumed by a view.
let selectionNonce = 0;

export const usePendingPermissionStore = create<PendingPermissionState>((set, get) => ({
  byRequestId: {},
  selectedTarget: null,

  selectTarget: (target) => {
    set((s) => {
      if (!target) return { selectedTarget: null };
      selectionNonce = Math.max(selectionNonce, s.selectedTarget?.nonce ?? 0) + 1;
      return { selectedTarget: { ...target, nonce: selectionNonce } };
    });
  },

  hydrate: (permissions) => {
    set({
      byRequestId: Object.fromEntries([
        ...Object.entries(get().byRequestId).filter(([, p]) => isRemoteAgentId(p.agentId)),
        ...permissions.map((p) => [p.requestId, p] as const),
      ]),
    });
  },

  hydrateRemote: (satelliteId, permissions) => {
    set((s) => ({
      byRequestId: Object.fromEntries([
        ...Object.entries(s.byRequestId).filter(([, p]) => !p.agentId.startsWith(satellitePrefix(satelliteId))),
        ...permissions.map((p) => [p.requestId, p] as const),
      ]),
    }));
  },

  addPending: (permission) => {
    remotePermissionMutated(permission.agentId);
    set((s) => ({ byRequestId: { ...s.byRequestId, [permission.requestId]: permission } }));
  },

  removePending: (requestId) => {
    remotePermissionMutated(requestId);
    set((s) => {
      if (!s.byRequestId[requestId]) return s;
      const next = { ...s.byRequestId };
      delete next[requestId];
      return { byRequestId: next };
    });
  },

  clearForAgent: (agentId) => {
    remotePermissionMutated(agentId);
    set((s) => {
      const next: Record<string, PendingPermissionInfo> = {};
      let changed = false;
      for (const [id, p] of Object.entries(s.byRequestId)) {
        if (p.agentId === agentId) { changed = true; continue; }
        next[id] = p;
      }
      return changed ? { byRequestId: next } : s;
    });
  },

  resolve: async (agentId, requestId, decision, reviewedDigest) => {
    const remote = parseNamespacedId(agentId);
    const request = parseNamespacedId(requestId);
    if (remote ? request?.satelliteId !== remote.satelliteId : !!request) throw new Error('That request belongs to a different computer.');
    // Verify the authoritative pending mapping at answer time so stale clicks after resolve/stop never send a reply (#5261).
    const pending = get().byRequestId[requestId];
    if (!pending) return { status: 'rejected', reason: 'not_found' };
    if (pending.agentId !== agentId) return { status: 'rejected', reason: 'agent_mismatch' };
    if (remote && decision === 'allow' && pending.toolInputTruncated && (!reviewedDigest || !reviewedDigest.trim())) {
      throw new Error('This remote request is only a preview. Review the complete request before approving.');
    }
    const logicalId = permissionLogicalId(pending);
    const contentVersion = permissionContentVersion(pending);
    // Synchronous per-request in-flight guard surviving same-content snapshot refreshes (#5261).
    if (inFlightContentVersions.has(contentVersion)) {
      return { status: 'rejected', reason: 'not_found' };
    }
    inFlightContentVersions.add(contentVersion);
    let outcome: PermissionResolveOutcome;
    try {
      outcome = remote
        ? reviewedDigest
          ? await window.clubhouse.annexClient.respondPermission(remote.satelliteId, remote.agentId, request.agentId, decision, reviewedDigest)
          : await window.clubhouse.annexClient.respondPermission(remote.satelliteId, remote.agentId, request.agentId, decision)
        : await window.clubhouse.agent.resolvePendingPermission(agentId, requestId, decision);
    } finally {
      inFlightContentVersions.delete(contentVersion);
    }
    // Clear the prompt when the live entry still represents the same logical
    // request and reviewed content (even after a snapshot refresh replaced the
    // JS object or drifted createdAt), while preserving any genuinely changed
    // replacement that arrived while IPC was pending (#5261).
    const current = get().byRequestId[requestId];
    if (current && permissionLogicalId(current) === logicalId && permissionContentVersion(current) === contentVersion) {
      get().removePending(requestId);
    }
    return outcome;
  },
}));
