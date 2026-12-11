import { useEffect, useMemo, useRef, useState } from 'react';
import type { PendingPermissionInfo } from '../../../shared/permission-types';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import {
  isValidPermissionRoute,
  permissionContentVersion,
  permissionLogicalId,
} from '../../stores/permissionIdentity';

export { isValidPermissionRoute, permissionContentVersion, permissionLogicalId };

export interface ReviewedRemotePermission {
  logicalId: string;
  contentVersion: string;
  originalBytes: number;
  input: Record<string, unknown>;
  digest: string;
}

export type PermissionClickValidation =
  | { status: 'ok'; live: PendingPermissionInfo; reviewedDigest?: string }
  | { status: 'rejected'; error: string };

/**
 * Shared full-preview fetch and digest verification for truncated remote queue
 * permission requests, reused by DurablePermissionPrompt and QueuePermissionCard (#5261).
 *
 * Keyed by stable logical identity and reviewed-content version (excluding
 * receiver-derived timing such as `createdAt`), so same-content snapshot
 * refreshes retain the verified preview while genuine changes invalidate it
 * and fence slow older preview responses from overwriting newer state.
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
  const fetchSeqRef = useRef(0);

  const logicalId = useMemo(
    () => (permission ? permissionLogicalId(permission) : null),
    [permission?.agentId, permission?.requestId, permission?.chatRequestId],
  );
  const contentVersion = useMemo(
    () => (permission ? permissionContentVersion(permission) : null),
    [permission],
  );
  const originalBytes = permission?.toolInputTruncated?.originalBytes;
  const needsFullReview = isRemoteAgentId(agentId) && !!permission?.toolInputTruncated;
  const permissionRequestId = permission?.requestId;
  const permissionToolName = permission?.toolName;

  useEffect(() => {
    const seq = ++fetchSeqRef.current;
    setReview(null);
    setReviewError(null);
    setExpanded(false);
    if (!permissionRequestId || !logicalId || !contentVersion || !needsFullReview || originalBytes === undefined) return;
    const target = parseNamespacedId(agentId);
    const request = parseNamespacedId(permissionRequestId);
    if (!target || !request || request.satelliteId !== target.satelliteId) return;
    let active = true;
    void window.clubhouse.annexClient
      .chatPage(target.satelliteId, target.agentId, { permissionRequestId: request.agentId })
      .then((value) => {
        if (!active || fetchSeqRef.current !== seq) return;
        const full = value as { request?: PendingPermissionInfo; digest?: string };
        if (
          !full.request
          || full.request.requestId !== request.agentId
          || full.request.agentId !== target.agentId
          || (full.request.toolName !== undefined && full.request.toolName !== permissionToolName)
          || typeof full.digest !== 'string'
          || !full.digest.trim()
        ) {
          throw new Error('The complete request did not match this prompt.');
        }
        // Reverify the live queue entry still has the exact logical identity and reviewed-content version.
        const live = usePendingPermissionStore.getState().byRequestId[permissionRequestId];
        if (!live || live.agentId !== agentId || permissionLogicalId(live) !== logicalId || permissionContentVersion(live) !== contentVersion) {
          throw new Error('This request changed while loading the complete preview.');
        }
        if (active && fetchSeqRef.current === seq) {
          setReview({
            logicalId,
            contentVersion,
            originalBytes,
            input: full.request.toolInput ?? {},
            digest: full.digest,
          });
        }
      })
      .catch(() => {
        if (active && fetchSeqRef.current === seq) {
          setReviewError('Could not load the complete request. Reopen the agent to try again.');
        }
      });
    return () => { active = false; };
  }, [agentId, permissionRequestId, permissionToolName, logicalId, contentVersion, originalBytes, needsFullReview]);

  const reviewed = (
    review
    && logicalId
    && contentVersion
    && originalBytes !== undefined
    && review.logicalId === logicalId
    && review.contentVersion === contentVersion
    && review.originalBytes === originalBytes
  ) ? review : null;

  return { needsFullReview, reviewed, reviewError, expanded, setExpanded };
}

/**
 * Revalidate logical identity, reviewed content version, route, current
 * truncation and authoritative host digest against the live store entry at
 * click time before sending IPC (#5261).
 */
export function revalidatePermissionAtClick(params: {
  agentId: string;
  rendered: PendingPermissionInfo;
  renderedLogicalId: string;
  renderedContentVersion: string;
  decision: 'allow' | 'deny';
  reviewed: ReviewedRemotePermission | null;
  requireUnlinked?: boolean;
}): PermissionClickValidation {
  const { agentId, rendered, renderedLogicalId, renderedContentVersion, decision, reviewed, requireUnlinked = false } = params;
  const live = usePendingPermissionStore.getState().byRequestId[rendered.requestId];
  if (!live) {
    return { status: 'rejected', error: 'That request was already answered.' };
  }
  if (live.agentId !== agentId) {
    return { status: 'rejected', error: 'That request belongs to a different agent and was not applied.' };
  }
  if (!isValidPermissionRoute(agentId, live.requestId)) {
    return { status: 'rejected', error: 'That request belongs to a different computer.' };
  }
  if (requireUnlinked && live.chatRequestId) {
    return { status: 'rejected', error: 'This request is linked to chat. Answer it from the chat prompt instead.' };
  }
  const liveLogicalId = permissionLogicalId(live);
  const liveContentVersion = permissionContentVersion(live);
  if (liveLogicalId !== renderedLogicalId || liveContentVersion !== renderedContentVersion) {
    return { status: 'rejected', error: 'This request changed before your decision was sent. Review the updated request before continuing.' };
  }
  const liveTruncatedRemote = isRemoteAgentId(agentId) && !!live.toolInputTruncated;
  if (decision === 'allow' && liveTruncatedRemote) {
    if (
      !reviewed
      || reviewed.logicalId !== liveLogicalId
      || reviewed.contentVersion !== liveContentVersion
      || reviewed.originalBytes !== live.toolInputTruncated!.originalBytes
      || !reviewed.digest.trim()
    ) {
      return { status: 'rejected', error: 'This remote request is only a preview. Review the complete request before approving.' };
    }
    return { status: 'ok', live, reviewedDigest: reviewed.digest };
  }
  return {
    status: 'ok',
    live,
    ...(reviewed && reviewed.logicalId === liveLogicalId && reviewed.contentVersion === liveContentVersion
      ? { reviewedDigest: reviewed.digest }
      : {}),
  };
}
