import { useEffect, useMemo, useState } from 'react';
import type { PendingPermissionInfo } from '../../../shared/permission-types';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';

export interface ReviewedRemotePermission {
  agentId: string;
  requestId: string;
  snapshotKey: string;
  originalBytes: number;
  input: Record<string, unknown>;
  digest: string;
}

export type PermissionClickValidation =
  | { ok: true; live: PendingPermissionInfo; reviewedDigest?: string }
  | { ok: false; error: string };

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Deterministic identity + content + truncation + route fingerprint for a queue permission entry (#5261). */
export function permissionSnapshotKey(permission: PendingPermissionInfo): string {
  return stableStringify({
    requestId: permission.requestId,
    chatRequestId: permission.chatRequestId ?? null,
    agentId: permission.agentId,
    toolName: permission.toolName,
    message: permission.message ?? null,
    reason: permission.reason ?? null,
    createdAt: permission.createdAt,
    timeoutMs: permission.timeoutMs,
    toolInputTruncated: permission.toolInputTruncated ? { originalBytes: permission.toolInputTruncated.originalBytes } : null,
    toolInput: permission.toolInput ?? null,
  });
}

/** Verify the requestId namespace matches the agentId's host route (local vs exact remote satellite). */
export function isValidPermissionRoute(agentId: string, requestId: string): boolean {
  const remoteAgent = parseNamespacedId(agentId);
  const remoteRequest = parseNamespacedId(requestId);
  return remoteAgent ? remoteRequest?.satelliteId === remoteAgent.satelliteId : !remoteRequest;
}

/**
 * Shared full-preview fetch and digest verification for truncated remote queue
 * permission requests, reused by DurablePermissionPrompt and QueuePermissionCard (#5261).
 */
export function useRemotePermissionReview(
  agentId: string,
  permission: PendingPermissionInfo | undefined,
): {
  needsFullReview: boolean;
  reviewed: ReviewedRemotePermission | null;
  reviewError: string | null;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
} {
  const [review, setReview] = useState<ReviewedRemotePermission | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const snapshotKey = useMemo(
    () => (permission ? permissionSnapshotKey(permission) : null),
    [permission],
  );
  const originalBytes = permission?.toolInputTruncated?.originalBytes;
  const needsFullReview = isRemoteAgentId(agentId) && !!permission?.toolInputTruncated;

  useEffect(() => {
    setReview(null);
    setReviewError(null);
    setExpanded(false);
    if (!permission || !snapshotKey || !needsFullReview || originalBytes === undefined) return;
    const target = parseNamespacedId(agentId);
    const request = parseNamespacedId(permission.requestId);
    if (!target || !request || request.satelliteId !== target.satelliteId) return;
    let active = true;
    void window.clubhouse.annexClient
      .chatPage(target.satelliteId, target.agentId, { permissionRequestId: request.agentId })
      .then((value) => {
        const full = value as { request?: PendingPermissionInfo; digest?: string };
        if (
          !full.request
          || full.request.requestId !== request.agentId
          || full.request.agentId !== target.agentId
          || (full.request.toolName !== undefined && full.request.toolName !== permission.toolName)
          || typeof full.digest !== 'string'
          || !full.digest.trim()
        ) {
          throw new Error('The complete request did not match this prompt.');
        }
        // Reverify the live queue entry has not mutated while the full preview was in flight.
        const live = usePendingPermissionStore.getState().byRequestId[permission.requestId];
        if (!live || live.agentId !== agentId || permissionSnapshotKey(live) !== snapshotKey) {
          throw new Error('This request changed while loading the complete preview.');
        }
        if (active) {
          setReview({
            agentId,
            requestId: permission.requestId,
            snapshotKey,
            originalBytes,
            input: full.request.toolInput ?? {},
            digest: full.digest,
          });
        }
      })
      .catch(() => {
        if (active) setReviewError('Could not load the complete request. Reopen the agent to try again.');
      });
    return () => { active = false; };
  }, [agentId, permission?.requestId, permission?.toolName, snapshotKey, originalBytes, needsFullReview]);

  const reviewed = (
    review
    && permission
    && snapshotKey
    && originalBytes !== undefined
    && review.agentId === agentId
    && review.requestId === permission.requestId
    && review.snapshotKey === snapshotKey
    && review.originalBytes === originalBytes
  ) ? review : null;

  return { needsFullReview, reviewed, reviewError, expanded, setExpanded };
}

/**
 * Revalidate identity, rendered content, route, current truncation and reviewed
 * digest against the live store entry at click time before sending IPC (#5261).
 */
export function revalidatePermissionAtClick(params: {
  agentId: string;
  rendered: PendingPermissionInfo;
  renderedSnapshotKey: string;
  decision: 'allow' | 'deny';
  reviewed: ReviewedRemotePermission | null;
  requireUnlinked?: boolean;
}): PermissionClickValidation {
  const { agentId, rendered, renderedSnapshotKey, decision, reviewed, requireUnlinked = false } = params;
  const live = usePendingPermissionStore.getState().byRequestId[rendered.requestId];
  if (!live) {
    return { ok: false, error: 'That request was already answered.' };
  }
  if (live.agentId !== agentId) {
    return { ok: false, error: 'That request belongs to a different agent and was not applied.' };
  }
  if (!isValidPermissionRoute(agentId, live.requestId)) {
    return { ok: false, error: 'That request belongs to a different computer.' };
  }
  if (requireUnlinked && live.chatRequestId) {
    return { ok: false, error: 'This request is linked to chat. Answer it from the chat prompt instead.' };
  }
  const liveKey = permissionSnapshotKey(live);
  if (liveKey !== renderedSnapshotKey) {
    return { ok: false, error: 'This request changed before your decision was sent. Review the updated request before continuing.' };
  }
  const liveTruncatedRemote = isRemoteAgentId(agentId) && !!live.toolInputTruncated;
  if (decision === 'allow' && liveTruncatedRemote) {
    if (
      !reviewed
      || reviewed.agentId !== agentId
      || reviewed.requestId !== live.requestId
      || reviewed.snapshotKey !== liveKey
      || reviewed.originalBytes !== live.toolInputTruncated!.originalBytes
      || !reviewed.digest.trim()
    ) {
      return { ok: false, error: 'This remote request is only a preview. Review the complete request before approving.' };
    }
    return { ok: true, live, reviewedDigest: reviewed.digest };
  }
  return {
    ok: true,
    live,
    ...(reviewed && reviewed.agentId === agentId && reviewed.requestId === live.requestId && reviewed.snapshotKey === liveKey
      ? { reviewedDigest: reviewed.digest }
      : {}),
  };
}
