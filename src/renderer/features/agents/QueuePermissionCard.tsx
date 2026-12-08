import { useCallback, useState } from 'react';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isRemoteAgentId } from '../../stores/remoteProjectStore';
import { explainRejection, primaryInput } from './DurablePermissionPrompt';

interface QueuePermissionCardProps {
  agentId: string;
  agentName: string;
  requestId: string;
  /** True when live chat also has pending permissions and this queue record has no linked chatRequestId (#5261). */
  unlinkedChatContext?: boolean;
  onDismiss?: () => void;
}

/**
 * Authoritative queue-backed permission card for queue-only / legacy entries
 * that carry no linked chatRequestId (#5261).
 *
 * Answers exclusively through usePendingPermissionStore.resolve(agentId, requestId)
 * after verifying the live queue mapping at answer time — never guessing or
 * forwarding a tap to chatStore.
 */
export function QueuePermissionCard({
  agentId,
  agentName,
  requestId,
  unlinkedChatContext = false,
  onDismiss,
}: QueuePermissionCardProps) {
  const entry = usePendingPermissionStore((s) => s.byRequestId[requestId]);
  const resolve = usePendingPermissionStore((s) => s.resolve);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const owned = !!entry && entry.agentId === agentId;
  const incompleteRemotePreview = owned && isRemoteAgentId(agentId) && !!entry.toolInputTruncated;

  const handleDecision = useCallback(async (decision: 'allow' | 'deny') => {
    if (busy) return;
    if (decision === 'allow' && incompleteRemotePreview) return;
    // Verify the authoritative queue record still belongs to this exact agent at answer time.
    const live = usePendingPermissionStore.getState().byRequestId[requestId];
    if (!live || live.agentId !== agentId) {
      setError(explainRejection(!live ? 'not_found' : 'agent_mismatch'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const outcome = await resolve(agentId, requestId, decision);
      if (outcome.status === 'rejected') {
        setError(explainRejection(outcome.reason));
      } else {
        onDismiss?.();
      }
    } catch (err) {
      setError(isRemoteAgentId(agentId) && err instanceof Error ? err.message : 'Could not reach the agent to send that decision.');
    } finally {
      setBusy(false);
    }
  }, [agentId, busy, incompleteRemotePreview, onDismiss, requestId, resolve]);

  if (!owned) {
    return error ? (
      <div
        className="rounded-xl border border-surface-1 bg-ctp-mantle px-3.5 py-2.5 text-xs text-ctp-subtext0"
        data-testid="queue-permission-error"
        role="status"
      >
        {error}
      </div>
    ) : null;
  }

  const input = incompleteRemotePreview ? null : primaryInput(entry);

  return (
    <div
      key={entry.requestId}
      className="rounded-xl border border-ctp-yellow/40 bg-ctp-mantle px-3.5 py-3 flex flex-col gap-2"
      data-testid="queue-permission-card"
      data-request-id={entry.requestId}
      data-agent-id={agentId}
      data-request-source="queue"
      role="group"
      aria-label={`Queue permission request for ${agentName}`}
    >
      <div className="flex items-center gap-2 text-xs min-w-0">
        <span className="font-semibold text-ctp-warning shrink-0">Queue approval</span>
        <span className="font-mono text-ctp-text truncate">{entry.toolName}</span>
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
      {entry.message && (
        <p className="text-xs text-ctp-subtext0 break-words">{entry.message}</p>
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
      {incompleteRemotePreview && (
        <p className="text-xs text-ctp-subtext0" data-testid="queue-permission-preview-note">
          This remote request is only a preview. Review the full request in the agent&rsquo;s queue prompt before approving.
        </p>
      )}
      {input && (
        <pre className="text-xs text-ctp-subtext1 font-mono bg-ctp-crust rounded px-2 py-1 max-h-20 overflow-auto whitespace-pre-wrap break-words">
          {input}
        </pre>
      )}
      {error && (
        <p className="text-xs text-ctp-subtext0" data-testid="queue-permission-error" role="status">{error}</p>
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
          disabled={busy || incompleteRemotePreview}
          data-testid="queue-permission-approve"
        >
          Approve
        </button>
      </div>
    </div>
  );
}
