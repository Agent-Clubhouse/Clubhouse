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

import { installationDelivery, type InstallationLaunch } from './mcp-installations/launch-plan';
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
  origin: ChatPermissionOrigin;
  decisionCurrent?: () => boolean;
  resolve: (decision: PermissionDecision | 'timeout') => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingEntry>();
const claimed = new WeakSet<PendingEntry>();
/** Decided entries whose creator has not heard yet: a claim in between loses to that decision. */
const deciding = new Set<string>();
const installationDecisions = new Map<symbol, string>();
const privateReference = /^[a-f0-9]{32}$/;

/** Listener called when a new permission request is created. */
type PermissionRequestListener = (permission: PendingPermission) => void;
const listeners = new Set<PermissionRequestListener>();
const changeListeners = new Set<() => void>();
const changed = () => { for (const listener of changeListeners) listener(); };

/** Subscribers observe changes to the shared list returned by listPending(). */
export function onChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

type Queued = { requestId: string; decision: Promise<PermissionDecision | 'timeout'>; decisionCurrent?: () => boolean };
type Ordinary = { readonly kind: 'ordinary'; readonly agentId: string };
export type PermissionLaunch = Ordinary | {
  readonly kind: 'installation';
  readonly agentId: string;
  readonly installation: InstallationLaunch;
};

export interface InstallationPermissionOrigin {
  readonly kind: 'installation';
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly installationId: string;
  readonly installationGeneration: number;
  readonly launch: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly requestGeneration: symbol;
  readonly isRuntime: (candidate: unknown) => boolean;
  readonly current: () => boolean;
}

interface PermissionAudience {
  deliver(request: PendingPermission, current: () => boolean): void;
  readable(fingerprint: string): boolean;
}
type Capture = (origin: InstallationPermissionOrigin) => PermissionAudience | undefined;
let capture: Capture | undefined;

export function onInstallationPermission(listener: Capture): () => void {
  capture = listener;
  return () => { if (capture === listener) capture = undefined; };
}

const issued = new WeakSet<ChatPermissionOrigin>();
type Scoped = InstallationPermissionOrigin & { readonly audience: PermissionAudience };
export type ChatPermissionOrigin = Ordinary | Scoped;

/** Capture the original viewers before the runtime awaits publication of its state. */
export function capturePermission(origin: Ordinary | InstallationPermissionOrigin): ChatPermissionOrigin | undefined {
  try {
    if (origin.kind === 'ordinary') {
      installationDelivery.require(origin.agentId);
      const ordinary = Object.freeze({ kind: origin.kind, agentId: origin.agentId });
      issued.add(ordinary);
      return ordinary;
    }
    if (origin.kind !== 'installation' || typeof origin.requestGeneration !== 'symbol'
      || !origin.agentId || !origin.sessionId || !origin.launch || !origin.agentIncarnation || !origin.installationId
      || !Number.isSafeInteger(origin.installationGeneration) || origin.installationGeneration < 1) return;
    const audience = origin.current() && capture?.(origin);
    if (!audience) return;
    const scoped = Object.freeze({ ...origin, audience });
    issued.add(scoped);
    return scoped;
  } catch { /* telemetry-exempt: unavailable authority omits this prompt. */ }
}

const refused = (): Queued => ({ requestId: '', decision: Promise.resolve('timeout') });

/** Hook requests require a current ordinary admission. */
export function createPermission(
  agentId: string, toolName: string, toolInput?: Record<string, unknown>, message?: string,
  timeoutMs: number = PERMISSION_QUEUE_TIMEOUT_MS, reason?: PermissionReason,
): Queued {
  return enqueue({ kind: 'ordinary', agentId }, toolName, toolInput, message, timeoutMs, reason);
}

export function createChatPermission(
  origin: ChatPermissionOrigin, chatRequestId: string, toolName: string, toolInput: Record<string, unknown> | undefined,
  message: string, timeoutMs: number, reason?: PermissionReason,
): Queued {
  if (!origin || !chatRequestId || !issued.delete(origin)) return refused();
  return enqueue(origin, toolName, toolInput, message, timeoutMs, reason, chatRequestId);
}

function enqueue(
  origin: ChatPermissionOrigin, toolName: string, toolInput: Record<string, unknown> | undefined, message: string | undefined,
  timeoutMs: number, reason?: PermissionReason, chatRequestId?: string,
): Queued {
  const { agentId } = origin;
  try {
    if (origin.kind === 'ordinary') installationDelivery.require(agentId);
    else if (origin.kind !== 'installation' || !chatRequestId || !origin.current()) return refused();
  } catch { return refused(); } // telemetry-exempt: admission unavailable.
  // An opaque reference remains distinguishable for diagnostic omission even after expiry.
  const requestId = origin.kind === 'ordinary' ? randomUUID() : randomUUID().replace(/-/g, '');
  const createdAt = Date.now();

  const decision = new Promise<PermissionDecision | 'timeout'>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      if (origin.kind === 'ordinary') appLog(NS, 'warn', 'Permission timed out', {
        meta: { requestId, agentId, toolName, timeoutMs },
      });
      resolve('timeout');
      if (origin.kind === 'ordinary') changed();
    }, timeoutMs);

    const entry: PendingEntry = {
      origin, requestId,
      ...(origin.kind === 'ordinary' && chatRequestId && { chatRequestId }),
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

  if (origin.kind === 'installation') {
    const entry = pending.get(requestId)!;
    const current = () => livePrompt(entry);
    try {
      if (current()) origin.audience.deliver(projectPrompt(entry), current);
    } catch { /* telemetry-exempt: private delivery is best effort. */ }
    return { requestId, decision, decisionCurrent: () => entry.decisionCurrent?.() === true };
  }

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

function projectPrompt(entry: PendingEntry): PendingPermission {
  const { requestId, agentId, toolName, toolInput, message, reason, createdAt, timeoutMs } = entry;
  return structuredClone({ requestId, agentId, toolName, toolInput, message, reason, createdAt, timeoutMs });
}

function livePrompt(entry: PendingEntry): boolean {
  return entry.origin.kind === 'installation' && entry.origin.current() && pending.get(entry.requestId) === entry
    && !claimed.has(entry) && Date.now() < entry.createdAt + entry.timeoutMs;
}

/** Only the original live viewer may read this exact pending generation. */
export function installationPrompt(agentId: string, requestId: string, fingerprint: string | undefined) {
  const entry = pending.get(requestId);
  if (!entry || entry.origin.kind === 'ordinary') return undefined;
  const origin = entry.origin;
  const viewer = () => {
    try { return !!fingerprint && entry.agentId === agentId && origin.audience.readable(fingerprint) && origin.current(); }
    catch { return false; } // telemetry-exempt: unavailable viewer.
  };
  const current = () => viewer() && livePrompt(entry);
  if (!current()) return null;
  return {
    request: projectPrompt(entry), current,
    decide(decision: PermissionDecision, authorized: () => boolean): boolean {
      if (!authorized() || !current()) return false;
      clearTimeout(entry.timer);
      pending.delete(requestId);
      const generation = origin.requestGeneration;
      installationDecisions.set(generation, agentId);
      entry.decisionCurrent = () => {
        try {
          return installationDecisions.get(generation) === agentId && !pending.has(requestId)
            && authorized() && viewer() && Date.now() < entry.createdAt + entry.timeoutMs;
        } catch { return false; } // telemetry-exempt: unavailable decision authority.
      };
      entry.resolve(decision);
      queueMicrotask(() => installationDecisions.delete(generation));
      return true;
    },
  };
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
  if (entry ? entry.origin.kind !== 'ordinary' : privateReference.test(requestId)) return { status: 'rejected', reason: 'not_found' };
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
  if (entry?.origin.kind === 'installation') return 'busy';
  if (!entry && privateReference.test(requestId)) return 'gone';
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
  if (!entry || entry.origin.kind !== 'ordinary') return undefined;
  const { origin: _origin, resolve: _resolve, timer: _timer, ...info } = entry;
  return info;
}

/** Get all pending permissions. */
export function listPending(): PendingPermission[] {
  return Array.from(pending.values())
    .filter(entry => entry.origin.kind === 'ordinary')
    .map(({ origin: _origin, resolve: _resolve, timer: _timer, ...info }) => info);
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
  if ((expectedAgentId !== undefined || entry.origin.kind === 'installation') && entry.agentId !== expectedAgentId) return false;
  clearTimeout(entry.timer);
  pending.delete(requestId);
  if (entry.origin.kind === 'ordinary') appLog(NS, 'info', 'Permission withdrawn', {
    meta: { requestId, agentId: entry.agentId, toolName: entry.toolName, reason },
  });
  entry.resolve('timeout');
  if (entry.origin.kind === 'ordinary') changed();
  return true;
}

/** Clear all pending permissions for an agent (e.g., when agent stops). */
export function clearForAgent(agentId: string): void {
  for (const [generation, owner] of installationDecisions) {
    if (owner === agentId) installationDecisions.delete(generation);
  }
  let count = 0;
  for (const [id, entry] of pending) {
    if (entry.agentId === agentId) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve('timeout');
      if (entry.origin.kind === 'ordinary') count += 1;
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
  let count = 0;
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.resolve('timeout');
    if (entry.origin.kind === 'ordinary') count += 1;
  }
  pending.clear();
  deciding.clear();
  installationDecisions.clear();
  capture = undefined;
  listeners.clear();
  if (count > 0) changed();
  changeListeners.clear();
  if (count > 0) {
    appLog(NS, 'debug', 'Permission queue reset', { meta: { count } });
  }
}
