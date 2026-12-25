/**
 * Phones in the background, whose connection is kept for a while; the lock a controlling computer puts on
 * this screen; and the second half of a snapshot a phone hasn't confirmed yet.
 */
import { WebSocket } from 'ws';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as eventReplay from './annex-event-replay';
import { type BackgroundLease, firstSnapshotWaiters, heldFrames, parkedSockets, safeSend, wsDeliveredSeq, wsProgressive, wsSnapshotCursor } from './annex-live-frames';
import { controlStillAllowed, reverseSockets, socketStillPaired, wsPeerFingerprints, wsPeerIncarnations, wss } from './annex-sockets';
import { socketLiveness } from './timing';

 // 30s ping interval
export const wsLiveness = new Map<WebSocket, ReturnType<typeof socketLiveness>>();
/** Sockets that locked this screen ("Controlled by"): mTLS from anything but a fellow network member. */
export const lockingSockets = new WeakSet<WebSocket>();

/** Whether the satellite session is currently paused (tracks across reconnects). */
export let sessionPaused = false;
/** Fingerprint of the controller that owns the current session pause (lock). */
export let sessionPauseOwner: string | null = null;
export function setSessionPaused(paused: boolean): void { sessionPaused = paused; }
export function setSessionPauseOwner(fingerprint: string | null): void { sessionPauseOwner = fingerprint; }

/**
 * Release the mTLS session-pause lock only when no mTLS clients remain.
 * Returns true if the lock was released, false if other clients are still
 * connected and the lock is kept (LB-OA-2026-05-01).
 *
 * The lock must NOT be released just because the "owner" fingerprint
 * disconnects — other controllers may still be connected, so the satellite
 * should remain locked until ALL mTLS clients are gone.
 */
export function releaseMtlsLockIfLastClient(hasMtlsClient: boolean): boolean {
  if (hasMtlsClient) return false;
  sessionPaused = false;
  sessionPauseOwner = null;
  return true;
}
export const wsSessionIds = new WeakMap<WebSocket, string>();
export const backgroundLeases = new Map<string, BackgroundLease>();

function leaseIdentity(ws: WebSocket, sessionId: string) {
  const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws);
  if (!fingerprint || !incarnation || reverseSockets.has(ws) || !socketStillPaired(ws)) return;
  return { key: JSON.stringify([fingerprint, incarnation, sessionId]), fingerprint, incarnation };
}

export function forgetBackgroundLease(lease: BackgroundLease): void {
  clearTimeout(lease.timer);
  backgroundLeases.delete(lease.key);
  parkedSockets.delete(lease.ws);
}

export function releaseSocketLock(ws: WebSocket): void {
  if (!lockingSockets.delete(ws)) return;
  const otherSocket = [...(wss?.clients ?? [])].find(client => client.readyState === WebSocket.OPEN && lockingSockets.has(client));
  const otherLease = [...backgroundLeases.values()].find(lease => lockingSockets.has(lease.ws));
  if (releaseMtlsLockIfLastClient(!!(otherSocket || otherLease))) {
    broadcastToAllWindows(IPC.ANNEX.LOCK_STATE_CHANGED, { locked: false, remainingMs: 0 });
  } else if (sessionPauseOwner === wsPeerFingerprints.get(ws)) {
    sessionPauseOwner = otherSocket ? wsPeerFingerprints.get(otherSocket) ?? null : otherLease?.fingerprint ?? null;
  }
}

export function endBackgroundLease(lease: BackgroundLease): void {
  forgetBackgroundLease(lease);
  releaseSocketLock(lease.ws);
  lease.ws.terminate();
}

export function endUnauthorizedBackgroundLeases(fingerprint?: string): void {
  for (const lease of backgroundLeases.values()) {
    if ((fingerprint === undefined || lease.fingerprint === fingerprint) && !controlStillAllowed(lease.ws)) endBackgroundLease(lease);
  }
}

export function parkMobileSocket(ws: WebSocket, payload?: Record<string, unknown>): void {
  const sessionId = payload?.sessionId;
  const bound = wsSessionIds.get(ws);
  if (!validSessionId(sessionId) || (bound !== undefined && bound !== sessionId)) return;
  const identity = leaseIdentity(ws, sessionId);
  if (!identity) return;
  const previous = backgroundLeases.get(identity.key);
  if (previous && previous.ws !== ws) return;
  if (previous && previous.expiresAt <= Date.now()) { endBackgroundLease(previous); return; }
  if (previous) forgetBackgroundLease(previous);
  const requested = payload?.leaseMs ?? payload?.graceMs;
  const leaseMs = typeof requested === 'number' && Number.isFinite(requested)
    ? Math.min(MAX_LEASE_MS, Math.max(10_000, requested)) : DEFAULT_LEASE_MS;
  const expiresAt = Date.now() + leaseMs;
  const delivered = wsDeliveredSeq.get(ws);
  const parkedAtSeq = previous?.parkedAtSeq ?? delivered ?? 0;
  // Still owed its Tier 2: only a cold snapshot completes what it has.
  const needsSnapshot = previous?.needsSnapshot ?? (delivered === undefined || tier2Waiters.has(ws));
  const snapshot = previous ? previous.snapshot : wsSnapshotCursor.get(ws);
  const lease: BackgroundLease = {
    ...identity, ws, expiresAt, parkedAtSeq, needsSnapshot, snapshot, timer: setTimeout(() => endBackgroundLease(lease), leaseMs),
  };
  lease.timer.unref();
  wsSessionIds.set(ws, sessionId);
  // One that connected without a session has it from here on.
  noteTier2Owed(ws);
  backgroundLeases.set(lease.key, lease);
  parkedSockets.set(ws, lease);
  wsLiveness.get(ws)?.stop();
  heldFrames.delete(ws);
  firstSnapshotWaiters.delete(ws);
  tier2Waiters.delete(ws);
  safeSend(ws, JSON.stringify({ type: 'lease:ack', payload: { version: 1, sessionId, leaseMs, expiresAt: new Date(expiresAt).toISOString(), lastSeq: parkedAtSeq } }));
}

export function reattachBackgroundLease(ws: WebSocket): BackgroundLease | undefined {
  const sessionId = wsSessionIds.get(ws);
  const identity = sessionId && leaseIdentity(ws, sessionId);
  const lease = identity ? backgroundLeases.get(identity.key) : undefined;
  if (!lease) return;
  if (lease.expiresAt <= Date.now() || !controlStillAllowed(lease.ws)) {
    endBackgroundLease(lease);
    return;
  }
  forgetBackgroundLease(lease);
  if (lockingSockets.delete(lease.ws)) {
    lockingSockets.add(ws);
    sessionPauseOwner = lease.fingerprint;
  }
  // Patches brought the old connection up to date, and this one doesn't take them.
  if (wsProgressive.has(lease.ws) && !wsProgressive.has(ws)) lease.needsSnapshot = true;
  lease.ws.terminate();
  return lease;
}

export interface Tier1Sent {
  snapshotId: string;
  lastSeq: number;
  /** The changes its Tier 1 has. A build from before them can't complete it. */
  revision: number;
  activeIds: ReadonlySet<string>;
  /** Its agents' policies, which are only as new as the last build: Tier 2's build corrects them. */
  policies: ReadonlyMap<string, string>;
  /** The icons' versions weren't known when it went out. */
  missingIconRefs: boolean;
}

/** Sockets with their Tier 1 and not their Tier 2: the next build completes them. */
export const tier2Waiters = new Map<WebSocket, Tier1Sent>();
/** What says a phone has its Tier 2: it was written out, and the phone's cursor is past an event sent after it. */
interface Tier2Receipt {
  /** The last seq when it was sent. TCP keeps order, so a later one arrived after it. */
  sentAtSeq?: number;
  written: boolean;
  closed?: boolean;
}
export const tier2Receipts = new WeakMap<WebSocket, Tier2Receipt>();
/** By session, those not yet known to have it. Resuming could leave them without it for good. */
export const tier2Owed = new Map<string, Tier2Receipt>();
const TIER2_OWED_MAX = 1_000;
/** A session dropped from there whose cursor is past this has its Tier 2. Any other session not in there may not. */
let tier2ForgottenThroughSeq = -1;

/**
 * Drops the oldest that a seq can stand for. Once Tier 2 is written that is the last seq
 * before it, and once its socket has closed, the last seq so far: its cursor can't pass
 * it. A socket still open without its Tier 2 can pass any seq, so it's kept. There are
 * only as many of those as there are open sockets.
 */
function forgetOldestTier2(): void {
  for (const [key, receipt] of tier2Owed) {
    if (!receipt.closed && !(receipt.written && receipt.sentAtSeq !== undefined)) continue;
    const through = receipt.written && receipt.sentAtSeq !== undefined ? receipt.sentAtSeq : eventReplay.getLastSeq();
    tier2ForgottenThroughSeq = Math.max(tier2ForgottenThroughSeq, through);
    tier2Owed.delete(key);
    return;
  }
}

export function noteTier2Owed(ws: WebSocket): void {
  const key = sessionKey(ws), receipt = tier2Receipts.get(ws);
  if (!key || !receipt) return;
  tier2Owed.delete(key);
  if (tier2Owed.size >= TIER2_OWED_MAX) forgetOldestTier2();
  tier2Owed.set(key, receipt);
}

/** Whether a session resuming from `since` may not have its Tier 2, and so needs both tiers again. */
export function owesTier2(ws: WebSocket, since: number | undefined): boolean {
  const key = sessionKey(ws);
  if (!key) return false;
  const receipt = tier2Owed.get(key);
  if (!receipt) return tier2ForgottenThroughSeq >= 0 && (since === undefined || since <= tier2ForgottenThroughSeq);
  return !receipt.written || receipt.sentAtSeq === undefined || since === undefined || since <= receipt.sentAtSeq;
}

export function sessionKey(ws: WebSocket): string | undefined {
  const sessionId = wsSessionIds.get(ws);
  return sessionId && leaseIdentity(ws, sessionId)?.key;
}

export function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value);
}

export const DEFAULT_LEASE_MS = 180_000;
export const MAX_LEASE_MS = 300_000;

/** Annex stopped: no second half is awaited or owed. */
export function forgetAllTier2(): void {
  tier2Waiters.clear();
  tier2Owed.clear();
  tier2ForgottenThroughSeq = -1;
}
