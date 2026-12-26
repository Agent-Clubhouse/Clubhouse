import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import {
  firstSnapshotWaiters, heldFrames, holdFirstFrames, parkedSockets, safeSend, wsDeliveredSeq, wsProgressive, wsSnapshotCursor,
} from './annex-live-frames';
import * as parked from './annex-parked-sockets';
import { controlStillAllowed, reverseSockets, socketStillPaired, wsPeerFingerprints, wsPeerIncarnations, wss } from './annex-sockets';
import { socketLiveness } from './timing';

vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./annex-sockets', () => ({
  wss: { clients: new Set() }, wsPeerFingerprints: new WeakMap(), wsPeerIncarnations: new WeakMap(),
  reverseSockets: new WeakSet(), socketStillPaired: vi.fn(() => true), controlStillAllowed: vi.fn(() => true),
}));
vi.mock('./annex-event-replay', () => ({ getLastSeq: () => 42 }));
vi.mock('./annex-control', () => ({}));
vi.mock('./annex-phone-network', () => ({}));
vi.mock('./annex-peers', () => ({}));
vi.mock('./annex-settings', () => ({}));
vi.mock('./annex-frame-limits', () => ({ enforceFrameLimit: (frame: string) => frame, noteFrameSize: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ currentRequestTraceparent: () => undefined }));
vi.mock('../telemetry/annex-telemetry', () => ({}));
vi.mock('./log-service', () => ({}));

const now = Date.parse('2026-08-10T12:00:00Z');
const sessionId = 'session.1';

function phone(id = 'alice', incarnation = 'pair-1') {
  const ws = Object.assign(new WebSocket(null), { send: vi.fn(), terminate: vi.fn() });
  wsPeerFingerprints.set(ws, id);
  wsPeerIncarnations.set(ws, incarnation);
  wss!.clients.add(ws);
  return ws;
}

function resume(id = 'alice', incarnation = 'pair-1') {
  const ws = phone(id, incarnation);
  parked.wsSessionIds.set(ws, sessionId);
  return ws;
}

function lock(ws: WebSocket) {
  parked.setSessionPaused(true);
  parked.setSessionPauseOwner(wsPeerFingerprints.get(ws)!);
  parked.lockingSockets.add(ws);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  parked.backgroundLeases.clear();
  parked.wsLiveness.clear();
  parked.forgetAllTier2();
  parked.setSessionPaused(false);
  parked.setSessionPauseOwner(null);
  firstSnapshotWaiters.clear();
  wss!.clients.clear();
  vi.restoreAllMocks();
});

describe('parking a phone', () => {
  it('acknowledges the last contiguous seq, drops queued frames, and stops live traffic and heartbeat', () => {
    const ws = phone();
    const ping = vi.fn();
    const liveness = socketLiveness({ ping, onDead: vi.fn(), intervalMs: 100, pongTimeoutMs: 50 });
    parked.wsLiveness.set(ws, liveness);
    liveness.start();
    holdFirstFrames(ws);
    firstSnapshotWaiters.add(ws);
    wsDeliveredSeq.set(ws, 11);
    const frame = JSON.stringify({ type: 'chat:event', seq: 12 });
    safeSend(ws, frame, { seq: 12 });
    expect(heldFrames.get(ws)?.frames).toHaveLength(1);
    parked.parkMobileSocket(ws, { sessionId, leaseMs: 1, graceMs: 60_000 });
    expect(ws.send).toHaveBeenCalledOnce();
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({ type: 'lease:ack', payload: {
      version: 1, sessionId, leaseMs: 10_000, expiresAt: new Date(now + 10_000).toISOString(), lastSeq: 11,
    } });
    expect(heldFrames.has(ws)).toBe(false);
    expect(firstSnapshotWaiters.has(ws)).toBe(false);
    expect(safeSend(ws, frame, { seq: 12 })).toBe(false);
    vi.advanceTimersByTime(9_999);
    expect(ping).not.toHaveBeenCalled();
    expect(ws.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(parked.backgroundLeases.size).toBe(0);
    expect(parkedSockets.has(ws)).toBe(false);
  });

  it('rejects a bad or changed session, reverse connection or revoked pairing before acknowledging', () => {
    const ws = phone();
    parked.parkMobileSocket(ws, { sessionId: 'bad/id' });
    wsPeerIncarnations.delete(ws);
    parked.parkMobileSocket(ws, { sessionId });
    wsPeerIncarnations.set(ws, 'pair-1');
    parked.wsSessionIds.set(ws, sessionId);
    parked.parkMobileSocket(ws, { sessionId: 'other' });
    reverseSockets.add(ws);
    parked.parkMobileSocket(ws, { sessionId });
    reverseSockets.delete(ws);
    vi.mocked(socketStillPaired).mockReturnValue(false);
    parked.parkMobileSocket(ws, { sessionId });
    expect(ws.send).not.toHaveBeenCalled();
    expect(parked.backgroundLeases.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renews from the original cursor and snapshot without letting a competing socket take the lease', () => {
    const ws = phone();
    wsDeliveredSeq.set(ws, 9);
    wsSnapshotCursor.set(ws, { seq: 5, revision: 2 });
    parked.parkMobileSocket(ws, { sessionId, leaseMs: 10_000 });
    const other = phone();
    parked.parkMobileSocket(other, { sessionId });
    expect(other.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    wsDeliveredSeq.set(ws, 12);
    wsSnapshotCursor.set(ws, { seq: 12, revision: 3 });
    parked.parkMobileSocket(ws, { sessionId, graceMs: 400_000 });
    expect(parkedSockets.get(ws)).toMatchObject({
      expiresAt: now + 301_000, parkedAtSeq: 9, snapshot: { seq: 5, revision: 2 }, needsSnapshot: false,
    });
    vi.advanceTimersByTime(10_000);
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('resuming and revoking leases', () => {
  it('transfers the lock only to the same pairing and requires a cold snapshot on progressive downgrade', () => {
    const old = phone();
    lock(old);
    wsProgressive.add(old);
    wsDeliveredSeq.set(old, 17);
    parked.parkMobileSocket(old, { sessionId });
    expect(parked.reattachBackgroundLease(resume('alice', 'pair-2'))).toBeUndefined();
    expect(parked.reattachBackgroundLease(resume('bob'))).toBeUndefined();
    const next = resume();
    expect(parked.reattachBackgroundLease(next)).toMatchObject({ ws: old, parkedAtSeq: 17, needsSnapshot: true });
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(parked.lockingSockets.has(next)).toBe(true);
    expect(parked.lockingSockets.has(old)).toBe(false);
    expect(parked.sessionPaused).toBe(true);
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(parked.reattachBackgroundLease(next)).toBeUndefined();
  });

  it('ends a revoked lease instead of reviving it and announces the last unlock once', () => {
    const ws = phone();
    lock(ws);
    parked.parkMobileSocket(ws, { sessionId });
    vi.mocked(controlStillAllowed).mockImplementation(client => client !== ws);
    expect(parked.reattachBackgroundLease(resume())).toBeUndefined();
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(parked.sessionPaused).toBe(false);
    parked.releaseSocketLock(ws);
    expect(parked.sessionPauseOwner).toBeNull();
    expect(broadcastToAllWindows).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX.LOCK_STATE_CHANGED, { locked: false, remainingMs: 0 });
  });
});

it('requires a written Tier 2 and a cursor strictly past the send sequence', () => {
  const ws = resume();
  const receipt = { written: false, sentAtSeq: 17 };
  parked.tier2Receipts.set(ws, receipt);
  parked.noteTier2Owed(ws);
  const next = resume();
  expect(parked.owesTier2(next, 18)).toBe(true);
  receipt.written = true;
  expect(parked.owesTier2(next, undefined)).toBe(true);
  expect(parked.owesTier2(next, 17)).toBe(true);
  expect(parked.owesTier2(next, 18)).toBe(false);
});

it('allows a 128-character session token but rejects a longer token or a non-string', () => {
  const token = 'Aa4._:-'.padEnd(128, 'b');
  expect(parked.validSessionId(token)).toBe(true);
  expect(parked.validSessionId(token + 'b')).toBe(false);
  expect(parked.validSessionId(123)).toBe(false);
});

it.each(['renew', 'resume'])('expires before %s at the deadline even when the timer has not fired', action => {
  const ws = phone();
  parked.parkMobileSocket(ws, { sessionId, leaseMs: Infinity });
  expect(parkedSockets.get(ws)).toMatchObject({ expiresAt: now + 180_000, parkedAtSeq: 0, needsSnapshot: true });
  vi.setSystemTime(now + 180_000);
  if (action === 'renew') parked.parkMobileSocket(ws, { sessionId });
  else expect(parked.reattachBackgroundLease(resume())).toBeUndefined();
  expect(ws.send).toHaveBeenCalledOnce();
  expect(ws.terminate).toHaveBeenCalledOnce();
  expect(parked.backgroundLeases.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('binds a pending second tier on first park and preserves the snapshot debt through renewal', () => {
  const ws = phone();
  wsDeliveredSeq.set(ws, 8);
  parked.tier2Waiters.set(ws, {
    snapshotId: 'snapshot', lastSeq: 8, revision: 1, activeIds: new Set(), policies: new Map(), missingIconRefs: false,
  });
  parked.tier2Receipts.set(ws, { written: false });
  parked.parkMobileSocket(ws, { sessionId });
  expect(parked.tier2Waiters.has(ws)).toBe(false);
  expect(parked.owesTier2(resume(), 99)).toBe(true);
  parked.parkMobileSocket(ws, { sessionId });
  expect(parked.reattachBackgroundLease(resume())?.needsSnapshot).toBe(true);
});

it('retains the delta cursor when both connections support progressive snapshots', () => {
  const ws = phone();
  wsProgressive.add(ws);
  wsDeliveredSeq.set(ws, 0);
  parked.parkMobileSocket(ws, { sessionId });
  const next = resume();
  wsProgressive.add(next);
  expect(parked.reattachBackgroundLease(next)).toMatchObject({ needsSnapshot: false, parkedAtSeq: 0 });
});

it('revokes only the requested fingerprint before a global sweep, leaving authorized leases intact', () => {
  const alice = phone();
  const bob = phone('bob');
  const carol = phone('carol');
  for (const ws of [alice, bob, carol]) parked.parkMobileSocket(ws, { sessionId });
  vi.mocked(controlStillAllowed).mockImplementation(ws => ws === carol);
  parked.endUnauthorizedBackgroundLeases('alice');
  expect(alice.terminate).toHaveBeenCalledOnce();
  expect(bob.terminate).not.toHaveBeenCalled();
  parked.endUnauthorizedBackgroundLeases();
  expect(bob.terminate).toHaveBeenCalledOnce();
  expect(carol.terminate).not.toHaveBeenCalled();
  expect(parked.backgroundLeases.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
});

it('keeps the owner on unrelated disconnect, then hands off to a parked controller over a closed one', () => {
  const closed = phone('closed');
  parked.lockingSockets.add(closed);
  closed.close();
  const background = phone('background');
  parked.lockingSockets.add(background);
  parked.parkMobileSocket(background, { sessionId });
  wss!.clients.delete(background);
  const standby = phone('standby');
  parked.lockingSockets.add(standby);
  const owner = phone();
  const other = phone('other');
  lock(owner);
  parked.lockingSockets.add(other);
  parked.releaseSocketLock(other);
  expect(parked.sessionPauseOwner).toBe('alice');
  parked.releaseSocketLock(owner);
  expect(parked.sessionPauseOwner).toBe('standby');
  parked.releaseSocketLock(standby);
  expect(parked.sessionPauseOwner).toBe('background');
  expect(parked.sessionPaused).toBe(true);
  expect(broadcastToAllWindows).not.toHaveBeenCalled();
  vi.advanceTimersByTime(180_000);
  expect(parked.sessionPaused).toBe(false);
  expect(broadcastToAllWindows).toHaveBeenCalledOnce();
});

it('evicts only bounded Tier 2 receipts and remembers the highest unsafe cursor until shutdown', () => {
  const ws = resume();
  function record(id: string, receipt: { written: boolean; sentAtSeq?: number; closed?: boolean }) {
    parked.wsSessionIds.set(ws, id);
    parked.tier2Receipts.set(ws, receipt);
    parked.noteTier2Owed(ws);
  }
  record('open', { written: false });
  record('sent', { written: true, sentAtSeq: 17 });
  record('closed', { written: false, closed: true });
  for (let i = 3; i < 1000; i++) record(String(i), { written: true, sentAtSeq: 10 });
  expect(parked.tier2Owed.size).toBe(1000);
  record('overflow', { written: false });
  expect(parked.tier2Owed.size).toBe(1000);
  const unknown = resume('unknown');
  expect(parked.owesTier2(unknown, 17)).toBe(true);
  expect(parked.owesTier2(unknown, 18)).toBe(false);
  record('second', { written: false }); // Closed without a write, bounded by replay's 42.
  record('third', { written: false }); // A lower cursor must not move the watermark back.
  expect(parked.owesTier2(unknown, 42)).toBe(true);
  expect(parked.owesTier2(unknown, 43)).toBe(false);
  parked.wsSessionIds.set(ws, 'open');
  expect(parked.owesTier2(ws, 100)).toBe(true);
  parked.forgetAllTier2();
  expect(parked.tier2Owed.size).toBe(0);
  expect(parked.owesTier2(unknown, 0)).toBe(false);
});
