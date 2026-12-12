/**
 * Pending permission approval queue for Annex.
 *
 * When a Claude Code / Copilot CLI / Codex CLI agent fires a PermissionRequest
 * hook, the hook server creates a pending permission entry. The Annex server
 * broadcasts it to connected iOS clients. When a client responds (allow/deny),
 * the decision is relayed back to the waiting hook script via the resolved
 * promise.
 *
 * ## Timeout race
 *
 * The orchestrator's hook config has its own timeout (PERMISSION_HOOK_TIMEOUT_SEC,
 * 120s today).  If both the orchestrator and our queue expire at the same instant
 * the orchestrator kills the curl child *before* we write the response, the agent
 * stalls.  We resolve PERMISSION_QUEUE_SAFETY_MARGIN_MS *earlier* so the queue
 * always wins the race and the orchestrator actually receives our `'ask'`
 * fallback decision.
 */

import { randomUUID } from 'crypto';
import { appLog } from './log-service';
import { PERMISSION_HOOK_TIMEOUT_SEC } from '../orchestrators/types';
import type { PendingPermissionInfo, PermissionQueueRejection, PermissionResolveOutcome } from '../../shared/permission-types';
import type { PermissionReason } from '../../shared/chat';

export type PermissionDecision = 'allow' | 'deny';

/**
 * Safety margin ensuring the queue always resolves before the orchestrator's
 * hook timeout fires.  10s gives the network round-trip + response write
 * comfortable headroom even on slow systems.
 */
export const PERMISSION_QUEUE_SAFETY_MARGIN_MS = 10_000;

/**
 * Default queue timeout, derived from the orchestrator hook timeout minus the
 * safety margin.  Callers may override via the timeoutMs argument to
 * createPermission().
 */
export const PERMISSION_QUEUE_TIMEOUT_MS =
  PERMISSION_HOOK_TIMEOUT_SEC * 1000 - PERMISSION_QUEUE_SAFETY_MARGIN_MS;

const NS = 'core:permission-queue';

export type PendingPermission = PendingPermissionInfo;

interface PendingEntry extends PendingPermission {
  resolve: (decision: PermissionDecision | 'timeout') => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingEntry>();
const claimed = new WeakSet<PendingEntry>();
/** Decided entries whose creator has not heard yet: a claim in between loses to that decision. */
const deciding = new Set<string>();

/** Listener called when a new permission request is created. */
type PermissionRequestListener = (permission: PendingPermission) => void;
const listeners = new Set<PermissionRequestListener>();
const changeListeners = new Set<() => void>();
const changed = () => { for (const listener of changeListeners) listener(); };

export function onChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

/**
 * Create a pending permission request. Returns a promise that resolves
 * with the decision ('allow', 'deny', or 'timeout').
 */
export function createPermission(
  agentId: string,
  toolName: string,
  toolInput?: Record<string, unknown>,
  message?: string,
  timeoutMs: number = PERMISSION_QUEUE_TIMEOUT_MS,
  reason?: PermissionReason,
  chatRequestId?: string,
): { requestId: string; decision: Promise<PermissionDecision | 'timeout'> } {
  const requestId = randomUUID();
  const createdAt = Date.now();

  const decision = new Promise<PermissionDecision | 'timeout'>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      appLog(NS, 'warn', 'Permission timed out', {
        meta: { requestId, agentId, toolName, timeoutMs },
      });
      resolve('timeout');
      changed();
    }, timeoutMs);

    const entry: PendingEntry = {
      requestId,
      ...(chatRequestId && { chatRequestId }),
      agentId,
      toolName,
      toolInput,
      message,
      ...(reason && { reason }),
      createdAt,
      timeoutMs,
      resolve,
      timer,
    };
    pending.set(requestId, entry);
  });

  appLog(NS, 'info', 'Permission requested', {
    meta: {
      requestId,
      ...(chatRequestId && { chatRequestId }),
      agentId,
      toolName,
      timeoutMs,
      deadline: createdAt + timeoutMs,
      hasInput: toolInput !== undefined,
      hasMessage: message !== undefined,
      // Why the provider asked (#4791): its category, code and own words, bounded by the driver.
      ...(reason && {
        reasonType: reason.type,
        reasonCode: reason.code,
        classifierApprovable: reason.classifierApprovable,
        keptInFullAccess: reason.keptInFullAccess,
        reason: reason.detail ?? reason.summary,
      }),
    },
  });

  // Notify listeners
  const info: PendingPermission = { requestId, ...(chatRequestId && { chatRequestId }), agentId, toolName, toolInput, message, ...(reason && { reason }), createdAt, timeoutMs };
  for (const fn of listeners) fn(info);
  changed();

  return { requestId, decision };
}

/** Where a resolution came from — recorded for audit logging. */
export type PermissionResolveSource = 'annex' | 'desktop';

/** Why a resolve attempt was refused. */
export type PermissionResolveFailure = PermissionQueueRejection;

export type PermissionResolveResult = PermissionResolveOutcome<PermissionQueueRejection>;

export interface ResolvePermissionOptions {
  /**
   * Require the entry to belong to this agent. Callers that accept a requestId
   * from outside the main process (IPC, network) MUST pass this — a requestId
   * on its own is a bearer token for whichever agent happens to own it.
   */
  expectedAgentId?: string;
  /** Audit trail for who resolved it. */
  source?: PermissionResolveSource;
}

/**
 * Resolve a pending permission with a decision.
 *
 * Refuses when the entry is unknown/already resolved, when it belongs to a
 * different agent than the caller claims, or when its deadline has already
 * passed. The deadline check is deliberate belt-and-braces: the expiry timer
 * normally removes the entry first, but timers can be delayed (busy loop,
 * machine sleep), and a decision applied after the orchestrator has already
 * been told `'ask'` would approve a tool call nobody is waiting on any more.
 */
export function resolvePermissionDetailed(
  requestId: string,
  decision: PermissionDecision,
  options: ResolvePermissionOptions = {},
): PermissionResolveResult {
  const { expectedAgentId, source } = options;
  const entry = pending.get(requestId);
  if (!entry || claimed.has(entry)) {
    appLog(NS, 'warn', 'Permission resolve no-op (unknown or already resolved)', {
      meta: { requestId, decision, source },
    });
    return { status: 'rejected', reason: 'not_found' };
  }

  if (expectedAgentId !== undefined && entry.agentId !== expectedAgentId) {
    // Not a normal condition: someone asked to resolve another agent's request.
    appLog(NS, 'error', 'Permission resolve rejected (agent mismatch)', {
      meta: { requestId, decision, source, claimedAgentId: expectedAgentId, ownerAgentId: entry.agentId },
    });
    return { status: 'rejected', reason: 'agent_mismatch' };
  }

  if (Date.now() >= entry.createdAt + entry.timeoutMs) {
    appLog(NS, 'warn', 'Permission resolve rejected (deadline passed)', {
      meta: { requestId, decision, source, agentId: entry.agentId, createdAt: entry.createdAt, timeoutMs: entry.timeoutMs },
    });
    return { status: 'rejected', reason: 'expired' };
  }

  clearTimeout(entry.timer);
  pending.delete(requestId);
  const elapsedMs = Date.now() - entry.createdAt;
  appLog(NS, 'info', 'Permission resolved', {
    meta: {
      requestId,
      agentId: entry.agentId,
      toolName: entry.toolName,
      decision,
      elapsedMs,
      source,
    },
  });
  deciding.add(requestId);
  entry.resolve(decision);
  // Queued after resolve(), so the creator's callback runs first.
  queueMicrotask(() => deciding.delete(requestId));
  changed();
  return { status: 'resolved' };
}

/**
 * 'busy': another answer holds the request. 'gone': the queue no longer offers
 * it (cleared, withdrawn or expired), so nobody can answer it from here.
 */
export type PermissionClaim = { release: () => void } | 'busy' | 'gone';

/** Reserve the mirrored entry while chat submits an answer; releasing never recreates a withdrawn entry. */
export function claimPermission(requestId: string, expectedAgentId: string): PermissionClaim {
  const entry = pending.get(requestId);
  const refuse = (result: 'busy' | 'gone') => {
    appLog(NS, 'warn', 'Permission claim rejected', { meta: { requestId, expectedAgentId, result } });
    return result;
  };
  if (deciding.has(requestId) || (entry && (claimed.has(entry) || entry.agentId !== expectedAgentId))) return refuse('busy');
  if (!entry || Date.now() >= entry.createdAt + entry.timeoutMs) return refuse('gone');
  claimed.add(entry);
  return { release: () => { claimed.delete(entry); } };
}

/**
 * Resolve a pending permission. Returns true if the request was found and
 * resolved, false if it was refused. See resolvePermissionDetailed() for the
 * refusal reason.
 */
export function resolvePermission(
  requestId: string,
  decision: PermissionDecision,
  options: ResolvePermissionOptions = {},
): boolean {
  return resolvePermissionDetailed(requestId, decision, options).status === 'resolved';
}

/** Look up a pending permission without resolving it. */
export function getPermission(requestId: string): PendingPermission | undefined {
  const entry = pending.get(requestId);
  if (!entry) return undefined;
  const { resolve: _resolve, timer: _timer, ...info } = entry;
  return info;
}

/** Get all pending permissions. */
export function listPending(): PendingPermission[] {
  return Array.from(pending.values()).map(({ resolve: _resolve, timer: _timer, ...info }) => info);
}

/** Get pending permissions for a specific agent. */
export function listPendingForAgent(agentId: string): PendingPermission[] {
  return listPending().filter((p) => p.agentId === agentId);
}

/** Subscribe to new permission requests. Returns unsubscribe function. */
export function onPermissionRequest(fn: PermissionRequestListener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/**
 * Withdraw a pending entry without deciding it, e.g. when a chat agent's
 * request was answered in chat. Resolves the entry's promise with 'timeout'
 * (no decision) and records the reason, so the audit log doesn't show a
 * decision nobody made.
 */
export function cancelPermission(requestId: string, reason: string, expectedAgentId?: string): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  if (expectedAgentId !== undefined && entry.agentId !== expectedAgentId) return false;
  clearTimeout(entry.timer);
  pending.delete(requestId);
  appLog(NS, 'info', 'Permission withdrawn', {
    meta: { requestId, agentId: entry.agentId, toolName: entry.toolName, reason },
  });
  entry.resolve('timeout');
  changed();
  return true;
}

/** Clear all pending permissions for an agent (e.g., when agent stops). */
export function clearForAgent(agentId: string): void {
  let count = 0;
  for (const [id, entry] of pending) {
    if (entry.agentId === agentId) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve('timeout');
      count += 1;
    }
  }
  if (count > 0) {
    changed();
    appLog(NS, 'info', 'Permissions cleared on agent stop', {
      meta: { agentId, count },
    });
  }
}

/** Reset all state. Used during shutdown. */
export function reset(): void {
  const count = pending.size;
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.resolve('timeout');
  }
  pending.clear();
  deciding.clear();
  listeners.clear();
  if (count > 0) changed();
  changeListeners.clear();
  if (count > 0) {
    appLog(NS, 'debug', 'Permission queue reset', { meta: { count } });
  }
}
