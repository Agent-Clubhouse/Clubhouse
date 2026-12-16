/**
 * Clubhouse permission requests waiting on the user (#2970, part of #2921):
 * the store. See shared/grant-requests for the two kinds. Answering is in
 * grant-request-answers.
 *
 * Kept in memory, like helper start requests: gone when the app quits, each
 * expires after GRANT_REQUEST_TTL_MS. An agent has at most
 * MAX_PENDING_GRANT_REQUESTS_PER_AGENT waiting; asking again for the same
 * thing reuses its request.
 *
 * An allowed call request becomes a one-time approval, held until the agent
 * makes that call (same tool, same arguments) or the request would have
 * expired.
 */

import { createHash, randomUUID } from 'crypto';
import type { GrantAction } from '../../shared/agent-grants';
import { recordGrantRequest as recordRequestEvent } from './grant-telemetry';
import {
  BROWSER_EVALUATE_APPROVAL_TTL_MS, GRANT_REQUEST_TTL_MS, MAX_PENDING_GRANT_REQUESTS_PER_AGENT, MAX_PENDING_REMOTE_CREATES, type GrantRequest,
} from '../../shared/grant-requests';

export type GrantRequestChange =
  | { kind: 'added'; request: GrantRequest }
  /** `answered`: someone took it to answer (it comes back as `added` if a lasting allow fails to save). `withdrawn`: its agent was deleted or its scope changed. */
  | { kind: 'closed'; requestIds: string[]; reason: 'answered' | 'expired' | 'withdrawn'; allowed?: boolean };

type Listener = (change: GrantRequestChange) => void;

/** Original main-only scope, separate from the model-visible request. */
export interface CallApprovalScope {
  readonly context: string;
  /** Main-resolved pending quota owner, independent of the UI placement agent. */
  readonly pendingOwner?: string;
  readonly asks: readonly { readonly action: GrantAction; readonly where: string }[];
  /** Main-generated operation state, never accepted from a tool caller. */
  readonly snapshot?: unknown;
}

export interface ConsumedCallApproval {
  readonly requestId: string;
  readonly scope: CallApprovalScope;
}

interface Entry { request: GrantRequest; key: string; scope?: CallApprovalScope }

const pending = new Map<string, Entry>();
/** Requests taken for an unfinished answer, preserving original scope: only these can be put back. */
const answering = new Map<string, Entry>();
/** One-time approvals of call requests, by call key, with when they lapse. */
const approvals = new Map<string, { until: number; requestId: string; scope?: CallApprovalScope }>();
const approvalVersions = new Map<string, number>();
const listeners = new Set<Listener>();

/** At most this many answers wait for an agent that wasn't running; the oldest goes first (#4442). */
export const MAX_QUEUED_ANSWERS_PER_AGENT = 8;
/** An answer to an agent that wasn't running, kept until its next start or the request's expiry (#4442). */
export interface QueuedAnswer { readonly text: string; readonly until: number }
const queuedAnswers = new Map<string, QueuedAnswer[]>();

/** Keep an answer for an agent that wasn't running to hear it. */
export function queueAnswerFor(agentId: string, answer: QueuedAnswer): void {
  const kept = [...(queuedAnswers.get(agentId) ?? []), answer];
  queuedAnswers.set(agentId, kept.slice(-MAX_QUEUED_ANSWERS_PER_AGENT));
}

/** Take an agent's kept answers, without those past their expiry. */
export function takeQueuedAnswers(agentId: string, now = Date.now()): QueuedAnswer[] {
  const kept = queuedAnswers.get(agentId) ?? [];
  queuedAnswers.delete(agentId);
  return kept.filter((answer) => answer.until > now);
}
let timer: ReturnType<typeof setTimeout> | null = null;

function emit(change: GrantRequestChange): void {
  if (change.kind === 'closed' && change.requestIds.length === 0) return;
  for (const listener of listeners) {
    try {
      listener(change);
    } catch {
      // telemetry-exempt: one listener failing must not stop the others
    }
  }
}

/** Sorted keys, so the same arguments in another order are the same call. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((k) => [k, stable((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** What identifies one call: the agent, the tool and its arguments. */
export function callKey(agentId: string, toolName: string, args: Record<string, unknown>): string {
  const hash = createHash('sha256').update(JSON.stringify(stable(args))).digest('hex');
  return `call\0${agentId}\0${toolName}\0${hash}`;
}

function sweep(now: number): void {
  const gone = [...pending.values()].filter((e) => Date.parse(e.request.expiresAt) <= now);
  const expired = gone.map((e) => e.request.requestId);
  for (const id of expired) pending.delete(id);
  for (const e of gone) recordRequestEvent({ agentId: e.request.agentId, kind: e.request.kind, outcome: 'expired', actions: e.request.actions });
  for (const [key, approval] of approvals) if (approval.until <= now) approvals.delete(key);
  emit({ kind: 'closed', requestIds: expired, reason: 'expired' });
}

/** One timer for the soonest expiry, so a request leaves Needs you on time. */
function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const soonest = Math.min(...[...pending.values()].map((e) => Date.parse(e.request.expiresAt)));
  if (!Number.isFinite(soonest)) return;
  timer = setTimeout(() => { sweep(Date.now()); schedule(); }, Math.max(0, soonest - Date.now()) + 1);
  timer.unref?.();
}

export type RecordGrantRequestResult =
  | { ok: true; request: GrantRequest; reused: boolean }
  | { ok: false; reason: 'too_many'; waiting: number };

/**
 * Record a request. `key` says what makes two the same (callKey for a call);
 * the same request from the same agent reuses the waiting one.
 */
export function recordGrantRequest(
  key: string,
  request: Omit<GrantRequest, 'requestId' | 'createdAt' | 'expiresAt'>,
  now = Date.now(),
  scope?: CallApprovalScope,
): RecordGrantRequestResult {
  sweep(now);
  // Creates other computers ask for (#3547) have their own cap, so they never crowd out the agent's own requests.
  const remote = !!request.remoteCreateReview;
  const owner = scope?.pendingOwner ?? request.agentId;
  let mine = [...pending.values()].filter((e) => (e.scope?.pendingOwner ?? e.request.agentId) === owner && !!e.request.remoteCreateReview === remote);
  const existing = mine.find((e) => e.key === key);
  if (existing) {
    if (JSON.stringify(stable(existing.scope)) === JSON.stringify(stable(scope))) return { ok: true, request: existing.request, reused: true };
    pending.delete(existing.request.requestId);
    emit({ kind: 'closed', requestIds: [existing.request.requestId], reason: 'withdrawn' });
    mine = mine.filter((entry) => entry !== existing);
  }
  if (mine.length >= (remote ? MAX_PENDING_REMOTE_CREATES : MAX_PENDING_GRANT_REQUESTS_PER_AGENT)) return { ok: false, reason: 'too_many', waiting: mine.length };
  const full: GrantRequest = {
    ...request,
    requestId: `grant_${randomUUID()}`,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (request.browserEvaluateReview ? BROWSER_EVALUATE_APPROVAL_TTL_MS : GRANT_REQUEST_TTL_MS)).toISOString(),
  };
  pending.set(full.requestId, { request: full, key, ...(scope && { scope: structuredClone(scope) }) });
  schedule();
  emit({ kind: 'added', request: full });
  return { ok: true, request: full, reused: false };
}

/** A waiting request, without using it up; null for an unknown or expired id. */
export function peekGrantRequest(requestId: string, now = Date.now()): GrantRequest | null {
  sweep(now);
  return pending.get(requestId)?.request ?? null;
}

/**
 * Put back a request taken for an answer that then failed, so the user can
 * try again or decline it. Not if it would already have expired, its agent
 * was deleted meanwhile, or the agent asked the same again (that request
 * waits instead). True when it was put back.
 */
export function restoreGrantRequest(request: GrantRequest, key: string, now = Date.now()): boolean {
  const taken = answering.get(request.requestId);
  answering.delete(request.requestId);
  if (!taken || Date.parse(request.expiresAt) <= now || pending.has(request.requestId)) return false;
  if ([...pending.values()].some((e) => e.key === key && e.request.agentId === request.agentId)) return false;
  pending.set(request.requestId, { request, key, ...(taken.scope && { scope: taken.scope }) });
  schedule();
  emit({ kind: 'added', request });
  return true;
}

/** An answer to a taken request went through: it can't be put back. */
export function finishGrantAnswer(requestId: string): void {
  answering.delete(requestId);
}

/** Main-only scope captured when a request was taken for answering. */
export function takenGrantRequestScope(requestId: string): CallApprovalScope | undefined {
  const scope = answering.get(requestId)?.scope;
  return scope ? structuredClone(scope) : undefined;
}

/** The key a waiting request was recorded under; null when it isn't waiting. */
export function grantRequestKey(requestId: string): string | null {
  return pending.get(requestId)?.key ?? null;
}

/**
 * Use up a waiting request. A call request the user allowed becomes a
 * one-time approval for that call, until the request would have expired.
 */
export function takeGrantRequest(requestId: string, allowed: boolean, now = Date.now()): GrantRequest | null {
  sweep(now);
  const entry = pending.get(requestId);
  if (!entry) return null;
  pending.delete(requestId);
  answering.set(requestId, entry);
  if (allowed && entry.request.kind === 'call' && !entry.request.browserEvaluateReview && !entry.request.fileOfferReview) approvals.set(entry.key, {
    until: Date.parse(entry.request.expiresAt), requestId,
    ...(entry.scope && { scope: structuredClone(entry.scope) }),
  });
  schedule();
  emit({ kind: 'closed', requestIds: [requestId], reason: 'answered', allowed });
  return entry.request;
}

/** Whether a live one-time approval waits for this call, without using it. */
export function hasCallApproval(key: string, now = Date.now()): boolean {
  const approval = approvals.get(key);
  return !!approval && approval.until > now;
}

/** Main-only lookup used to reject a retry whose exact operation changed after the human answered. */
export function peekCallApprovalForRequest(requestId: string, now = Date.now()): { key: string; scope: CallApprovalScope } | null {
  for (const [key, approval] of approvals) {
    if (approval.requestId === requestId && approval.until > now && approval.scope) return { key, scope: structuredClone(approval.scope) };
  }
  return null;
}

/** Use a one-time approval for this call, if the user gave one. */
export function consumeCallApproval(key: string, now = Date.now()): boolean {
  const approval = approvals.get(key);
  if (!approval) return false;
  approvals.delete(key);
  return approval.until > now;
}

/** Original private request scope, consumed once. A key-only legacy approval cannot authorize a scoped call. */
export function consumeCallApprovalScope(key: string, now = Date.now()): ConsumedCallApproval | null {
  const approval = approvals.get(key);
  if (!approval) return null;
  approvals.delete(key);
  return approval.until > now && approval.scope
    ? { requestId: approval.requestId, scope: structuredClone(approval.scope) } : null;
}

/** Every waiting request, oldest first. */
export function listGrantRequests(now = Date.now()): GrantRequest[] {
  sweep(now);
  return [...pending.values()].map((e) => e.request).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** Drop an agent's one-time approvals: its permissions changed since the user gave them. */
export function dropCallApprovalsFor(agentId: string): void {
  approvalVersions.set(agentId, callApprovalVersion(agentId) + 1);
  for (const key of approvals.keys()) if (key.startsWith(`call\0${agentId}\0`)) approvals.delete(key);
}

/** Also invalidates an already consumed scoped approval at a later asynchronous effect boundary. */
export function callApprovalVersion(agentId: string): number {
  return approvalVersions.get(agentId) ?? 0;
}

/** Drop pending `kind: 'grant'` requests for an agent whose permissions changed. */
export function withdrawPendingGrantRequestsFor(agentId: string): string[] {
  const ids = [...pending.values()]
    .filter((e) => e.request.agentId === agentId && e.request.kind === 'grant')
    .map((e) => e.request.requestId);
  if (ids.length === 0) return [];
  for (const id of ids) pending.delete(id);
  schedule();
  emit({ kind: 'closed', requestIds: ids, reason: 'withdrawn' });
  return ids;
}

/** Drop an agent's waiting requests, approvals and kept answers (it was deleted). Returns their ids. */
export function dropGrantRequestsFor(agentId: string): string[] {
  const ids = [...pending.values()].filter((e) => e.request.agentId === agentId).map((e) => e.request.requestId);
  for (const id of ids) pending.delete(id);
  // An answer still saving for this agent can't put its request back.
  for (const [id, entry] of answering) if (entry.request.agentId === agentId) answering.delete(id);
  dropCallApprovalsFor(agentId);
  queuedAnswers.delete(agentId);
  schedule();
  emit({ kind: 'closed', requestIds: ids, reason: 'withdrawn' });
  return ids;
}

/** Subscribe to added and closed requests. Returns the unsubscribe function. */
export function onGrantRequestsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** End one held request when its target or caller disappears. Never grants an approval. */
export function withdrawGrantRequest(requestId: string): void {
  if (!pending.delete(requestId)) return;
  schedule();
  emit({ kind: 'closed', requestIds: [requestId], reason: 'withdrawn' });
}

/** Retire one host-owned operation, including an answer it has not consumed. Never grants permission. */
export function retireGrantRequest(requestId: string): void {
  withdrawGrantRequest(requestId);
  for (const [key, approval] of approvals) if (approval.requestId === requestId) approvals.delete(key);
}

export function _resetGrantRequestsForTesting(opts: { keepListeners?: boolean } = {}): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pending.clear();
  answering.clear();
  approvals.clear();
  approvalVersions.clear();
  queuedAnswers.clear();
  if (!opts.keepListeners) listeners.clear();
}
