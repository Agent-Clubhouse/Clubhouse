import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePendingPermissionStore, selectPendingForAgent } from '../../stores/pendingPermissionStore';
import type { PendingPermissionInfo, PermissionResolveRejection } from '../../../shared/permission-types';
import { useRemoteComputerName } from './useRemoteComputerName';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';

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
  const resolve = usePendingPermissionStore((s) => s.resolve);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ requestId: string; input: Record<string, unknown>; digest: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pending = useMemo(
    () => selectPendingForAgent({ byRequestId }, agentId),
    [byRequestId, agentId],
  );
  useEffect(() => {
    setSelectedRequestId(null);
  }, [agentId]);
  useEffect(() => {
    if (!selectedTarget || selectedTarget.agentId !== agentId) return;
    const match = pending.find((p) =>
      (selectedTarget.requestId && p.requestId === selectedTarget.requestId)
      || (selectedTarget.chatRequestId && p.chatRequestId === selectedTarget.chatRequestId),
    );
    if (match) setSelectedRequestId(match.requestId);
  }, [selectedTarget, agentId, pending]);
  const selectedIndex = Math.max(0, pending.findIndex((p) => p.requestId === selectedRequestId));
  const permission = pending[selectedIndex];

  const needsFullReview = isRemoteAgentId(agentId) && !!permission?.toolInputTruncated;
  useEffect(() => {
    setReview(null);
    setExpanded(false);
    if (!permission || !needsFullReview) return;
    const target = parseNamespacedId(agentId), request = parseNamespacedId(permission.requestId);
    if (!target || !request || request.satelliteId !== target.satelliteId) return;
    let active = true;
    void window.clubhouse.annexClient.chatPage(target.satelliteId, target.agentId, { permissionRequestId: request.agentId }).then((value) => {
      const full = value as { request?: PendingPermissionInfo; digest?: string };
      if (!full.request || full.request.requestId !== request.agentId || full.request.agentId !== target.agentId || typeof full.digest !== 'string') throw new Error('The complete request did not match this prompt.');
      if (active) setReview({ requestId: permission.requestId, input: full.request.toolInput ?? {}, digest: full.digest });
    }).catch(() => { if (active) setError('Could not load the complete request. Reopen the agent to try again.'); });
    return () => { active = false; };
  }, [agentId, permission?.requestId, permission?.toolInputTruncated?.originalBytes, needsFullReview]);
  const reviewed = review?.requestId === permission?.requestId ? review : null;

  // Tick the countdown only while a prompt is on screen.
  useEffect(() => {
    if (!permission) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [permission?.requestId]);

  // A new request gets a clean slate.
  useEffect(() => {
    setError(null);
    setBusy(false);
  }, [permission?.requestId]);

  const handleDecision = useCallback(async (decision: 'allow' | 'deny') => {
    if (!permission || busy || decision === 'allow' && needsFullReview && !reviewed) return;
    // Verify the authoritative queue record still belongs to this agent at answer time (#5261).
    const live = usePendingPermissionStore.getState().byRequestId[permission.requestId];
    if (!live || live.agentId !== agentId) {
      setError(explainRejection(!live ? 'not_found' : 'agent_mismatch'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const outcome = reviewed
        ? await resolve(agentId, permission.requestId, decision, reviewed.digest)
        : await resolve(agentId, permission.requestId, decision);
      if (outcome.status === 'rejected') setError(explainRejection(outcome.reason));
    } catch (err) {
      setError(isRemoteAgentId(agentId) && err instanceof Error ? err.message : 'Could not reach the agent to send that decision.');
    } finally {
      setBusy(false);
    }
  }, [permission, busy, resolve, agentId, needsFullReview, reviewed]);

  if (!permission) {
    // Surface the tail of a refused decision even after the prompt clears.
    return error ? (
      <div
        className="absolute bottom-2 left-2 right-2 z-raised rounded-lg border border-surface-1 bg-surface-0/95 px-3 py-2 text-xs text-ctp-subtext0 shadow-lg backdrop-blur-sm"
        data-testid="permission-prompt-error"
        role="status"
      >
        {error}
      </div>
    ) : null;
  }

  const remaining = secondsRemaining(permission, now);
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
          <span className="text-xs font-medium text-ctp-yellow">Permission required{computerName ? ` on ${computerName}` : ''}</span>
          <span className="font-mono text-xs text-ctp-text truncate">{permission.toolName}</span>
          <span className="ml-auto text-xs text-ctp-subtext0 tabular-nums shrink-0" data-testid="permission-countdown">
            {remaining}s
          </span>
        </div>

        {permission.message && (
          <p className="text-xs text-ctp-subtext0 mb-1.5 line-clamp-2">{permission.message}</p>
        )}
        {reviewed && <button type="button" className="text-xs underline mb-1.5" onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse complete input' : 'Show complete input'}</button>}
        {input && (
          <pre className="text-xs text-ctp-subtext1 font-mono bg-ctp-mantle rounded px-2 py-1 mb-1.5 max-h-16 overflow-auto whitespace-pre-wrap break-words">
            {input}
          </pre>
        )}
        {error && (
          <p className="text-xs text-ctp-subtext0 mb-1.5" data-testid="permission-prompt-error">{error}</p>
        )}
        {pending.length > 1 && (
          <div className="flex items-center gap-2 text-xs text-ctp-overlay0 mb-1.5">
            <p data-testid="permission-queue-count">
              {pending.length - 1} more request{pending.length - 1 === 1 ? '' : 's'} waiting
            </p>
            <button
              type="button"
              disabled={selectedIndex === 0}
              onClick={() => setSelectedRequestId(pending[selectedIndex - 1].requestId)}
              className="underline disabled:opacity-40"
            >
              Previous request
            </button>
            <button
              type="button"
              disabled={selectedIndex === pending.length - 1}
              onClick={() => setSelectedRequestId(pending[selectedIndex + 1].requestId)}
              className="underline disabled:opacity-40"
            >
              Next request
            </button>
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            className="px-2.5 py-1 text-xs rounded border border-surface-1 text-ctp-subtext0 hover:bg-surface-1 hover:text-ctp-text transition-colors disabled:opacity-50"
            onClick={() => handleDecision('deny')}
            disabled={busy}
            data-testid="durable-permission-deny"
          >
            Deny
          </button>
          <button
            className="px-2.5 py-1 text-xs rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 transition-colors disabled:opacity-50"
            onClick={() => handleDecision('allow')}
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
