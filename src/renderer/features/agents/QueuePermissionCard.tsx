import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isRemoteAgentId } from '../../stores/remoteProjectStore';
import { explainRejection, primaryInput } from './DurablePermissionPrompt';
import { useRemoteComputerName } from './useRemoteComputerName';
import {
  isValidPermissionRoute,
  permissionContentVersion,
  permissionLogicalId,
  revalidatePermissionAtClick,
  useRemotePermissionReview,
} from './queuePermissionReview';

interface QueuePermissionCardProps {
  agentId: string;
  agentName: string;
  requestId: string;
  /** True when live chat also has pending permissions and this queue record has no linked chatRequestId (#5261). */
  unlinkedChatContext?: boolean;
  onDismiss?: () => void;
  isCurrent?: () => boolean;
}

/**
 * Authoritative queue-backed permission card for queue-only / legacy entries
 * that carry no linked chatRequestId (#5261).
 *
 * Reuses the remote full-preview fetch and digest verification flow, revalidates
 * identity/content/truncation/route at click time, guards against same-tick double
 * taps synchronously, and answers exclusively through pendingPermissionStore.resolve.
 */
export function QueuePermissionCard({
  agentId,
  agentName,
  requestId,
  unlinkedChatContext = false,
  onDismiss,
  isCurrent,
}: QueuePermissionCardProps) {
  const computerName = useRemoteComputerName(agentId);
  const entry = usePendingPermissionStore((s) => s.byRequestId[requestId]);
  const resolve = usePendingPermissionStore((s) => s.resolve);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());

  const owned = !!entry && entry.agentId === agentId && !entry.chatRequestId && isValidPermissionRoute(agentId, entry.requestId);
  const activeEntry = owned ? entry : undefined;
  const renderedLogicalId = useMemo(
    () => (activeEntry ? permissionLogicalId(activeEntry) : null),
    [activeEntry?.agentId, activeEntry?.requestId, activeEntry?.chatRequestId],
  );
  const renderedContentVersion = useMemo(
    () => (activeEntry ? permissionContentVersion(activeEntry) : null),
    [activeEntry],
  );

  const { needsFullReview, reviewed, reviewError, expanded, setExpanded } = useRemotePermissionReview(agentId, activeEntry);

  // A new or genuinely changed request gets a clean slate; clearing to empty keeps any refusal error visible.
  useEffect(() => {
    if (!renderedContentVersion) return;
    setError(null);
    setBusy(false);
  }, [renderedLogicalId, renderedContentVersion]);

  const handleDecision = useCallback(async (decision: 'allow' | 'deny') => {
    if (isCurrent?.() === false) return;
    if (!activeEntry || !renderedLogicalId || !renderedContentVersion || busy) return;
    // Synchronous per-request in-flight guard surviving same-content snapshot refreshes (#5261).
    if (inFlightRef.current.has(renderedContentVersion)) return;
    // Revalidate live logical identity, reviewed content version, route, truncation and host digest at click time (#5261).
    const check = revalidatePermissionAtClick({
      agentId,
      rendered: activeEntry,
      renderedLogicalId,
      renderedContentVersion,
      decision,
      reviewed,
      requireUnlinked: true,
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
      if (outcome.status === 'rejected') {
        setError(explainRejection(outcome.reason));
      } else {
        onDismiss?.();
      }
    } catch (err) {
      setError(isRemoteAgentId(agentId) && err instanceof Error ? err.message : 'Could not reach the agent to send that decision.');
    } finally {
      inFlightRef.current.delete(renderedContentVersion);
      setBusy(false);
    }
  }, [activeEntry, renderedLogicalId, renderedContentVersion, agentId, busy, onDismiss, resolve, reviewed, isCurrent]);

  const displayedError = error ?? reviewError;

  if (!activeEntry) {
    return displayedError ? (
      <div
        className="rounded-xl border border-surface-1 bg-ctp-mantle px-3.5 py-2.5 text-xs text-ctp-subtext0"
        data-testid="queue-permission-error"
        role="status"
      >
        {displayedError}
      </div>
    ) : null;
  }

  const input = reviewed ? (expanded ? JSON.stringify(reviewed.input, null, 2) : null) : (needsFullReview ? null : primaryInput(activeEntry));

  return (
    <div
      key={activeEntry.requestId}
      className="rounded-xl border border-ctp-yellow/40 bg-ctp-mantle px-3.5 py-3 flex flex-col gap-2"
      data-testid="queue-permission-card"
      data-request-id={activeEntry.requestId}
      data-agent-id={agentId}
      data-request-source="queue"
      role="group"
      aria-label={computerName ? `Queue permission request for ${agentName} on ${computerName}` : `Queue permission request for ${agentName}`}
    >
      <div className="flex items-center gap-2 text-xs min-w-0">
        <span className="font-semibold text-ctp-warning shrink-0">Queue approval{computerName ? ` on ${computerName}` : ''}</span>
        <span className="font-mono text-ctp-text truncate">{activeEntry.toolName}</span>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="ml-auto text-ctp-overlay1 hover:text-ctp-text cursor-pointer"
          >
            Close
          </button>
        )}
      </div>
      {activeEntry.message && (
        <p className="text-xs text-ctp-subtext0 break-words">{activeEntry.message}</p>
      )}
      {unlinkedChatContext && (
        <p
          className="text-xs text-ctp-warning/90 rounded-md border border-ctp-warning/30 bg-ctp-warning/5 px-2 py-1.5"
          data-testid="unlinked-permission-note"
          role="note"
        >
          This queue request has no linked chat ID, so Clubhouse cannot confirm whether it mirrors an open chat prompt or is a separate hook request. Actions here apply only to this queue request.
        </p>
      )}
      {needsFullReview && !reviewed && !displayedError && (
        <p className="text-xs text-ctp-subtext0" data-testid="queue-permission-preview-note">
          Loading complete remote request for review…
        </p>
      )}
      {reviewed && (
        <button
          type="button"
          className="text-xs underline self-start text-ctp-subtext0 hover:text-ctp-text cursor-pointer"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Collapse complete input' : 'Show complete input'}
        </button>
      )}
      {input && (
        <pre className="text-xs text-ctp-subtext1 font-mono bg-ctp-crust rounded px-2 py-1 max-h-20 overflow-auto whitespace-pre-wrap break-words">
          {input}
        </pre>
      )}
      {displayedError && (
        <p className="text-xs text-ctp-subtext0" data-testid="queue-permission-error" role="status">{displayedError}</p>
      )}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          className="px-2.5 py-1 text-xs rounded border border-surface-1 text-ctp-subtext0 hover:bg-surface-1 hover:text-ctp-text transition-colors disabled:opacity-50"
          onClick={() => void handleDecision('deny')}
          disabled={busy}
          data-testid="queue-permission-deny"
        >
          Deny
        </button>
        <button
          type="button"
          className="px-2.5 py-1 text-xs rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 transition-colors disabled:opacity-50"
          onClick={() => void handleDecision('allow')}
          disabled={busy || (needsFullReview && !reviewed)}
          data-testid="queue-permission-approve"
        >
          Approve
        </button>
      </div>
    </div>
  );
}
