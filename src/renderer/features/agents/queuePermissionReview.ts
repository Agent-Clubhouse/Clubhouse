import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PendingPermissionInfo, PermissionResolveRejection } from '../../../shared/permission-types';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import { tel } from '../../telemetry';
import {
  isValidPermissionRoute,
  permissionContentVersion,
  permissionLogicalId,
} from '../../stores/permissionIdentity';

interface ReviewedRemotePermission {
  logicalId: string;
  contentVersion: string;
  originalBytes: number;
  input: Record<string, unknown>;
  digest: string;
}

type PermissionClickValidation =
  | { status: 'ok'; live: PendingPermissionInfo; reviewedDigest?: string }
  | { status: 'rejected'; error: string };

/**
 * Shared full-preview fetch and digest verification for truncated remote queue
 * permission requests (#5261).
 *
 * Keyed by stable logical identity and reviewed-content version (excluding
 * receiver-derived timing such as `createdAt`), so same-content snapshot
 * refreshes retain the verified preview while genuine changes invalidate it
 * and fence slow older preview responses from overwriting newer state.
 */
function useRemotePermissionReview(
  agentId: string,
  permission: PendingPermissionInfo | undefined,
  logicalId: string | null,
  contentVersion: string | null,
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
function revalidatePermissionAtClick(params: {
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

/** Human-readable explanation for a refused decision. */
export function explainRejection(reason: PermissionResolveRejection): string {
  switch (reason) {
    case 'expired':
      return 'That request timed out before the decision was sent — the agent will ask again.';
    case 'not_found':
      return 'That request was already answered.';
    case 'agent_mismatch':
      return 'That request belongs to a different agent and was not applied.';
    case 'unknown_agent':
      return 'This agent is no longer running.';
    case 'invalid_decision':
      return 'The decision could not be sent.';
  }
}

/**
 * Answering a queued permission request, for DurablePermissionPrompt and
 * QueuePermissionCard: the full-preview review, the checks at click time, and
 * what to show after a refusal. `requireUnlinked` refuses a request that chat answers.
 */
export function usePermissionDecision(
  agentId: string,
  permission: PendingPermissionInfo | undefined,
  { requireUnlinked = false }: { requireUnlinked?: boolean } = {},
) {
  const resolve = usePendingPermissionStore((s) => s.resolve);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const renderedLogicalId = useMemo(
    () => (permission ? permissionLogicalId(permission) : null),
    [permission?.agentId, permission?.requestId, permission?.chatRequestId],
  );
  const renderedContentVersion = useMemo(
    () => (permission ? permissionContentVersion(permission) : null),
    [permission],
  );
  const { reviewError, ...review } = useRemotePermissionReview(agentId, permission, renderedLogicalId, renderedContentVersion);
  const { reviewed } = review;

  // A new or genuinely changed request gets a clean slate; clearing to empty keeps any refusal error visible.
  useEffect(() => {
    if (!renderedContentVersion) return;
    setError(null);
    setBusy(false);
  }, [renderedLogicalId, renderedContentVersion]);

  const decide = useCallback(async (decision: 'allow' | 'deny') => {
    if (!permission || !renderedLogicalId || !renderedContentVersion || busy) return;
    // Synchronous per-request in-flight guard surviving same-content snapshot refreshes (#5261).
    if (inFlightRef.current.has(renderedContentVersion)) return;
    // Revalidate live logical identity, reviewed content version, route, truncation and host digest at click time (#5261).
    const check = revalidatePermissionAtClick({
      agentId,
      rendered: permission,
      renderedLogicalId,
      renderedContentVersion,
      decision,
      reviewed,
      requireUnlinked,
    });
    if (check.status === 'rejected') {
      setError(check.error);
      return;
    }
    inFlightRef.current.add(renderedContentVersion);
    setBusy(true);
    setError(null);
    try {
      const outcome = check.reviewedDigest
        ? await resolve(agentId, check.live.requestId, decision, check.reviewedDigest)
        : await resolve(agentId, check.live.requestId, decision);
      if (outcome.status === 'rejected') setError(explainRejection(outcome.reason));
    } catch (err) {
      tel.exception(err, { handled: true });
      setError(isRemoteAgentId(agentId) && err instanceof Error ? err.message : 'Could not reach the agent to send that decision.');
    } finally {
      inFlightRef.current.delete(renderedContentVersion);
      setBusy(false);
    }
  }, [permission, renderedLogicalId, renderedContentVersion, busy, resolve, agentId, reviewed, requireUnlinked]);

  return { busy, displayedError: error ?? reviewError, decide, ...review };
}
