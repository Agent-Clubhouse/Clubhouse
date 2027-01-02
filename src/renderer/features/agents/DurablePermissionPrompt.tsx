import { useEffect, useMemo, useRef, useState } from 'react';
import { textRole } from '../../components/typography';
import { useNow } from '../../hooks/useNow';
import { usePendingPermissionStore, selectPendingForAgent } from '../../stores/pendingPermissionStore';
import type { PendingPermissionInfo } from '../../../shared/permission-types';
import { useRemoteComputerName } from './useRemoteComputerName';
import { usePermissionDecision } from './queuePermissionReview';

/** Seconds left before the queue falls back to 'ask'. */
export function secondsRemaining(permission: PendingPermissionInfo, now: number): number {
  return Math.max(0, Math.ceil((permission.createdAt + permission.timeoutMs - now) / 1000));
}

/** The most useful single line of tool input to show. */
export function primaryInput(permission: PendingPermissionInfo): string | null {
  const input = permission.toolInput;
  if (!input) return null;
  if (typeof input.command === 'string') return input.command;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.skill === 'string') return input.skill;
  if (typeof input.question === 'string') return input.question;
  const keys = Object.keys(input);
  if (keys.length === 0) return null;
  return JSON.stringify(input, null, 2);
}

function PermissionCountdown({ permission }: { permission: PendingPermissionInfo }) {
  const now = useNow(true, 1000, permission.requestId);
  return (
    <span className={`ml-auto ${textRole.caption} tabular-nums shrink-0`} data-testid="permission-countdown">
      {secondsRemaining(permission, now)}s
    </span>
  );
}

interface Props {
  agentId: string;
}

/**
 * Approve/deny prompt for a durable (PTY) agent's pending permission request.
 *
 * Rendered over the agent terminal. Before this existed the desktop could only
 * display a `needs_permission` badge — the decision itself had to come from a
 * connected Annex/iOS client, so unattended agents stalled indefinitely
 * (issue #1553).
 */
export function DurablePermissionPrompt({ agentId }: Props) {
  const computerName = useRemoteComputerName(agentId);
  const byRequestId = usePendingPermissionStore((s) => s.byRequestId);
  const selectedTarget = usePendingPermissionStore((s) => s.selectedTarget);
  const appliedTargetNonce = useRef<number | null>(null);
  const selectionAgent = useRef(agentId);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);

  const pending = useMemo(
    () => selectPendingForAgent({ byRequestId }, agentId),
    [byRequestId, agentId],
  );
  useEffect(() => {
    if (selectionAgent.current === agentId) return;
    selectionAgent.current = agentId;
    setSelectedRequestId(null);
  }, [agentId]);
  useEffect(() => {
    if (!selectedTarget || selectedTarget.agentId !== agentId || appliedTargetNonce.current === selectedTarget.nonce) return;
    const match = pending.find((p) =>
      (selectedTarget.requestId && p.requestId === selectedTarget.requestId)
      || (selectedTarget.chatRequestId && p.chatRequestId === selectedTarget.chatRequestId),
    );
    if (match) {
      appliedTargetNonce.current = selectedTarget.nonce;
      setSelectedRequestId(match.requestId);
    }
  }, [selectedTarget, agentId, pending]);
  const selectedIndex = Math.max(0, pending.findIndex((p) => p.requestId === selectedRequestId));
  const selectManually = (requestId: string) => {
    const target = usePendingPermissionStore.getState().selectedTarget;
    if (target?.agentId === agentId) appliedTargetNonce.current = target.nonce;
    setSelectedRequestId(requestId);
  };
  const permission = pending[selectedIndex];
  const { busy, displayedError, needsFullReview, reviewed, expanded, setExpanded, decide } = usePermissionDecision(agentId, permission);

  if (!permission) {
    // Surface the tail of a refused decision even after the prompt clears.
    return displayedError ? (
      <div
        className={`absolute bottom-2 left-2 right-2 z-raised rounded-lg border border-surface-1 bg-surface-0/95 px-3 py-2 ${textRole.caption} shadow-lg backdrop-blur-sm`}
        data-testid="permission-prompt-error"
        role="status"
      >
        {displayedError}
      </div>
    ) : null;
  }

  const input = reviewed ? expanded ? JSON.stringify(reviewed.input, null, 2) : null : primaryInput(permission);

  return (
    <div
      key={permission.requestId}
      className="absolute bottom-2 left-2 right-2 z-raised rounded-lg border border-ctp-yellow/40 bg-surface-0/95 shadow-lg backdrop-blur-sm overflow-hidden"
      data-testid="durable-permission-prompt"
      data-request-id={permission.requestId}
      role="alertdialog"
      aria-label={computerName ? `Permission required on ${computerName}` : 'Permission required'}
    >
      <div className="px-3 py-2">
        <div className="flex items-center gap-2 mb-1.5">
          <svg className="w-3.5 h-3.5 text-ctp-yellow shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 1L1 14h14L8 1z" />
            <line x1="8" y1="6" x2="8" y2="9" />
            <circle cx="8" cy="11.5" r="0.5" fill="currentColor" />
          </svg>
          <span className={`${textRole.compact} ${textRole.emphasis} text-ctp-yellow`}>Permission required{computerName ? ` on ${computerName}` : ''}</span>
          <span className={`font-mono ${textRole.control} truncate`}>{permission.toolName}</span>
          <PermissionCountdown permission={permission} />
        </div>

        {permission.message && (
          <p className={`${textRole.caption} mb-1.5 line-clamp-2`}>{permission.message}</p>
        )}
        {reviewed && <button type="button" className={`${textRole.compact} underline mb-1.5`} onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse complete input' : 'Show complete input'}</button>}
        {input && (
          <pre className={`${textRole.caption} font-mono bg-ctp-mantle rounded px-2 py-1 mb-1.5 max-h-16 overflow-auto whitespace-pre-wrap break-words`}>
            {input}
          </pre>
        )}
        {displayedError && (
          <p className={`${textRole.caption} mb-1.5`} data-testid="permission-prompt-error">{displayedError}</p>
        )}
        {pending.length > 1 && (
          <div className={`flex items-center gap-2 ${textRole.compact} text-ctp-overlay0 mb-1.5`}>
            <p data-testid="permission-queue-count">
              {pending.length - 1} more request{pending.length - 1 === 1 ? '' : 's'} waiting
            </p>
            <button
              type="button"
              disabled={selectedIndex === 0}
              onClick={() => selectManually(pending[selectedIndex - 1].requestId)}
              className="underline disabled:opacity-40"
            >
              Previous request
            </button>
            <button
              type="button"
              disabled={selectedIndex === pending.length - 1}
              onClick={() => selectManually(pending[selectedIndex + 1].requestId)}
              className="underline disabled:opacity-40"
            >
              Next request
            </button>
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            className={`px-2.5 py-1 ${textRole.compact} rounded border border-surface-1 text-ctp-subtext0 hover:bg-surface-1 hover:text-ctp-text transition-colors disabled:opacity-50`}
            onClick={() => void decide('deny')}
            disabled={busy}
            data-testid="durable-permission-deny"
          >
            Deny
          </button>
          <button
            className={`px-2.5 py-1 ${textRole.compact} rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 transition-colors disabled:opacity-50`}
            onClick={() => void decide('allow')}
            disabled={busy || needsFullReview && !reviewed}
            data-testid="durable-permission-approve"
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
