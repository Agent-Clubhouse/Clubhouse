import { textRole } from '../../components/typography';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { isValidPermissionRoute } from '../../stores/permissionIdentity';
import { primaryInput } from './DurablePermissionPrompt';
import { useRemoteComputerName } from './useRemoteComputerName';
import { usePermissionDecision } from './queuePermissionReview';

interface QueuePermissionCardProps {
  agentId: string;
  agentName: string;
  requestId: string;
  /** True when live chat also has pending permissions and this queue record has no linked chatRequestId (#5261). */
  unlinkedChatContext?: boolean;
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
}: QueuePermissionCardProps) {
  const computerName = useRemoteComputerName(agentId);
  const entry = usePendingPermissionStore((s) => s.byRequestId[requestId]);
  const owned = !!entry && entry.agentId === agentId && !entry.chatRequestId && isValidPermissionRoute(agentId, entry.requestId);
  const activeEntry = owned ? entry : undefined;
  const { busy, displayedError, needsFullReview, reviewed, expanded, setExpanded, decide } = usePermissionDecision(agentId, activeEntry, { requireUnlinked: true });

  if (!activeEntry) {
    return displayedError ? (
      <div
        className={`rounded-xl border border-surface-1 bg-ctp-mantle px-3.5 py-2.5 ${textRole.caption}`}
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
      <div className={`flex items-center gap-2 ${textRole.compact} min-w-0`}>
        <span className={`${textRole.subheading} text-ctp-warning shrink-0`}>Queue approval{computerName ? ` on ${computerName}` : ''}</span>
        <span className="font-mono text-ctp-text truncate">{activeEntry.toolName}</span>
      </div>
      {activeEntry.message && (
        <p className={`${textRole.caption} break-words`}>{activeEntry.message}</p>
      )}
      {unlinkedChatContext && (
        <p
          className={`${textRole.compact} text-ctp-warning rounded-md border border-ctp-warning/30 px-2 py-1.5`}
          data-testid="unlinked-permission-note"
          role="note"
        >
          This queue request has no linked chat ID, so Clubhouse cannot confirm whether it mirrors an open chat prompt or is a separate hook request. Actions here apply only to this queue request.
        </p>
      )}
      {needsFullReview && !reviewed && !displayedError && (
        <p className={textRole.caption} data-testid="queue-permission-preview-note">
          Loading complete remote request for review…
        </p>
      )}
      {reviewed && (
        <button
          type="button"
          className={`${textRole.compact} underline self-start text-ctp-subtext0 hover:text-ctp-text cursor-pointer`}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Collapse complete input' : 'Show complete input'}
        </button>
      )}
      {input && (
        <pre className={`${textRole.caption} font-mono bg-ctp-crust rounded px-2 py-1 max-h-20 overflow-auto whitespace-pre-wrap break-words`}>
          {input}
        </pre>
      )}
      {displayedError && (
        <p className={textRole.caption} data-testid="queue-permission-error" role="status">{displayedError}</p>
      )}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          className={`px-2.5 py-1 ${textRole.compact} rounded border border-surface-1 text-ctp-subtext0 hover:bg-surface-1 hover:text-ctp-text transition-colors disabled:opacity-50`}
          onClick={() => void decide('deny')}
          disabled={busy}
          data-testid="queue-permission-deny"
        >
          Deny
        </button>
        <button
          type="button"
          className={`px-2.5 py-1 ${textRole.compact} rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 transition-colors disabled:opacity-50`}
          onClick={() => void decide('allow')}
          disabled={busy || (needsFullReview && !reviewed)}
          data-testid="queue-permission-approve"
        >
          Approve
        </button>
      </div>
    </div>
  );
}
