import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { _setRenameSleepForTesting } from './atomic-rename-retry';
import { NoticeDirectoryFlusher } from './group-project-notice-ledger/durability';

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import {
  _resetDeliveryLedgerCacheForTesting,
  _setDeliveryLedgerRetentionForTesting,
  _setDeliveryLedgerWriteHookForTesting,
  attachQueuedMessageId,
  clearGroupDeliveryLedger,
  deliveryFenceKey,
  DeliveryLedgerUnavailableError,
  ensureDeliveryLedgerReady,
  filterUnfencedPostIds,
  getDeliveryAttempt,
  isPostFenced,
  listDeliveryAttempts,
  lowestUnfencedPostSeq,
  reserveDeliveryAttempt,
  settleDeliveryAttempt,
} from './group-project-delivery-ledger';

const INC_A = 'a'.repeat(32);
const INC_B = 'c'.repeat(32);
const MACHINE_A = 'b'.repeat(32);
const MACHINE_B = 'd'.repeat(32);

const ledgerFile = () => path.join(fx.home, 'group-project-delivery-ledger.json');
const sidecarFile = () => path.join(fx.home, 'group-project-delivery-ledger.compacted.ndjson');

beforeEach(async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-ledger-'));
  _resetDeliveryLedgerCacheForTesting();
});

afterEach(async () => {
  _resetDeliveryLedgerCacheForTesting();
  if (fx.home) {
    await removeTestTempDir(fx.home);
    fx.home = '';
  }
});

describe('group-project-delivery-ledger', () => {
  it('persists canonical sorted unique postIds atomically and cleans up temp files on failure', async () => {
    const reserved = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m3', 'm1', 'm2', 'm1'],
      postSeqs: { m1: 1, m2: 2, m3: 3 },
      runtimeGeneration: 1,
    });
    expect(reserved).not.toBeNull();
    expect(reserved!.postIds).toEqual(['m1', 'm2', 'm3']);
    expect(reserved!.state).toBe('reserved');

    const raw = JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { version: number; attempts: Array<{ attemptId: string }> };
    expect(raw.version).toBe(1);
    expect(raw.attempts).toHaveLength(1);
    expect(raw.attempts[0].attemptId).toBe(reserved!.attemptId);

    // Injected write failure throws DeliveryLedgerUnavailableError and preserves prior disk state.
    _setDeliveryLedgerWriteHookForTesting(() => { throw new Error('ENOSPC'); });
    await expect(reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m4'],
      runtimeGeneration: 1,
    })).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
    _setDeliveryLedgerWriteHookForTesting(null);

    const files = await fsp.readdir(fx.home);
    expect(files.filter((f) => f.includes('.tmp.'))).toEqual([]);
    expect((await listDeliveryAttempts()).map((a) => a.attemptId)).toEqual([reserved!.attemptId]);
  });

  it('keys fences strictly on (boardIncarnation, postId, machineId, agentId) and excludes runtimeGeneration', async () => {
    expect(deliveryFenceKey(INC_A, 'm1', MACHINE_A, 'dev')).toBe(`${INC_A}\u0000m1\u0000${MACHINE_A}\u0000dev`);
    const first = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'helper' },
      postIds: ['m1'],
      runtimeGeneration: 1,
    });
    expect(first).not.toBeNull();
    await settleDeliveryAttempt({ attemptId: first!.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    // Different runtimeGeneration MUST still be fenced for automatic delivery.
    const dup = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'helper' },
      postIds: ['m1'],
      runtimeGeneration: 2,
    });
    expect(dup).toBeNull();

    // Different incarnation, machine, or agent is NOT fenced.
    expect(await isPostFenced({ boardIncarnation: INC_B, machineId: MACHINE_A, agentId: 'dev', postId: 'm1' })).toBe(false);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_B, agentId: 'dev', postId: 'm1' })).toBe(false);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'qa', postId: 'm1' })).toBe(false);
  });

  it('settles unfinished reserved attempts to immutable uncertain on restart and blocks auto-resend', async () => {
    const reserved = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m1', 'm2'],
      runtimeGeneration: 1,
    });
    expect(reserved!.state).toBe('reserved');

    // Simulate process restart.
    _resetDeliveryLedgerCacheForTesting();
    await ensureDeliveryLedgerReady();

    const reloaded = await getDeliveryAttempt(reserved!.attemptId);
    expect(reloaded?.state).toBe('uncertain');
    expect(reloaded?.reason).toBe('process_restarted_before_settlement');

    // Persisted on disk immediately on restart recovery.
    const onDisk = JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { attempts: Array<{ state: string }> };
    expect(onDisk.attempts[0].state).toBe('uncertain');

    // Automatic delivery cannot reserve m1 or m2; only new m3 passes.
    expect(await filterUnfencedPostIds({
      boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postIds: ['m1', 'm2', 'm3'],
    })).toEqual(['m3']);
  });

  it('enforces immutable terminal states and rejects stale runtimeGeneration callbacks', async () => {
    const reserved = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'quick' },
      postIds: ['m1'],
      runtimeGeneration: 3,
    });

    // Wrong generation is rejected without mutating the reserved attempt.
    const stale = await settleDeliveryAttempt({
      attemptId: reserved!.attemptId,
      expectedRuntimeGeneration: 2,
      outcome: 'confirmed',
    });
    expect(stale).toEqual({ applied: false, reason: 'stale_generation', currentState: 'reserved' });
    expect((await getDeliveryAttempt(reserved!.attemptId))?.state).toBe('reserved');

    // Matching generation settles to terminal uncertain.
    const settled = await settleDeliveryAttempt({
      attemptId: reserved!.attemptId,
      expectedRuntimeGeneration: 3,
      outcome: 'uncertain',
      reason: 'timeout',
    });
    expect(settled.applied).toBe(true);
    expect(settled.currentState).toBe('uncertain');

    // Late confirm and late replaced_unsent are strict no-ops.
    const lateConfirm = await settleDeliveryAttempt({
      attemptId: reserved!.attemptId,
      expectedRuntimeGeneration: 3,
      outcome: 'confirmed',
    });
    const lateRelease = await settleDeliveryAttempt({
      attemptId: reserved!.attemptId,
      expectedRuntimeGeneration: 3,
      outcome: 'replaced_unsent',
    });
    expect(lateConfirm).toEqual({ applied: false, reason: 'already_settled', currentState: 'uncertain' });
    expect(lateRelease).toEqual({ applied: false, reason: 'already_settled', currentState: 'uncertain' });
    expect((await getDeliveryAttempt(reserved!.attemptId))?.state).toBe('uncertain');
  });

  it('releases fence on replaced_unsent, tracks lowestUnfencedPostSeq, and supports linked retryOfAttemptId', async () => {
    const first = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m5'],
      postSeqs: { m5: 5 },
      runtimeGeneration: 1,
    });
    await settleDeliveryAttempt({ attemptId: first!.attemptId, expectedRuntimeGeneration: 1, outcome: 'replaced_unsent', reason: 'session_not_open' });
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm5' })).toBe(false);
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBe(5);

    // Re-reserve m5, settle uncertain, then create linked retry.
    const second = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m5'],
      postSeqs: { m5: 5 },
      runtimeGeneration: 1,
    });
    expect(second).not.toBeNull();
    await settleDeliveryAttempt({ attemptId: second!.attemptId, expectedRuntimeGeneration: 1, outcome: 'uncertain' });
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBeUndefined();

    const retry = await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
      postIds: ['m5'],
      runtimeGeneration: 2,
      retryOfAttemptId: second!.attemptId,
    });
    expect(retry?.retryOfAttemptId).toBe(second!.attemptId);
    // Original uncertain attempt stays immutable; even if retry is pre-write refused, automatic fence still holds.
    await settleDeliveryAttempt({ attemptId: retry!.attemptId, expectedRuntimeGeneration: 2, outcome: 'replaced_unsent' });
    expect((await getDeliveryAttempt(second!.attemptId))?.state).toBe('uncertain');
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm5' })).toBe(true);
  });

  it('fails closed on corrupt ledger without overwriting the file on disk', async () => {
    const corrupt = '{not valid json';
    await fsp.writeFile(ledgerFile(), corrupt, 'utf8');
    await expect(ensureDeliveryLedgerReady()).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
    expect(await fsp.readFile(ledgerFile(), 'utf8')).toBe(corrupt);
  });

  it('compacts settled attempts by count cap and retention age while preserving reserved and uncertain attempts', async () => {
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 2, retentionMs: 10_000 });
    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };

    // Pinned attempts: 1 reserved and 1 uncertain (must NEVER be evicted).
    const reserved = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-res'], runtimeGeneration: 1 }))!;
    const unc = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-unc'], runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: unc.attemptId, expectedRuntimeGeneration: 1, outcome: 'uncertain' });

    // Create 2 replaced_unsent and 3 confirmed attempts (> maxSettled=2).
    for (const id of ['m-rep-1', 'm-rep-2']) {
      const a = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: [id], runtimeGeneration: 1 }))!;
      await settleDeliveryAttempt({ attemptId: a.attemptId, expectedRuntimeGeneration: 1, outcome: 'replaced_unsent' });
    }
    const confirmedIds: string[] = [];
    for (const id of ['m-ok-1', 'm-ok-2', 'm-ok-3']) {
      const a = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: [id], runtimeGeneration: 1 }))!;
      await settleDeliveryAttempt({ attemptId: a.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });
      confirmedIds.push(a.attemptId);
    }

    const afterCap = await listDeliveryAttempts();
    expect(afterCap.find((a) => a.attemptId === reserved.attemptId)?.state).toBe('reserved');
    expect(afterCap.find((a) => a.attemptId === unc.attemptId)?.state).toBe('uncertain');
    const keptSettled = afterCap.filter((a) => a.state === 'confirmed' || a.state === 'replaced_unsent');
    expect(keptSettled).toHaveLength(2);
    expect(keptSettled.map((a) => a.attemptId)).toEqual(confirmedIds.slice(-2));

    // Age retention: backdate kept confirmed + uncertain past retentionMs; reload compacts confirmed only, keeps uncertain.
    const raw = JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { version: 1; attempts: Array<{ attemptId: string; createdAt: string; settledAt?: string }> };
    const ancient = new Date(Date.now() - 60_000).toISOString();
    for (const rec of raw.attempts) {
      rec.createdAt = ancient;
      if (rec.settledAt) rec.settledAt = ancient;
    }
    await fsp.writeFile(ledgerFile(), JSON.stringify(raw, null, 2), 'utf8');
    _resetDeliveryLedgerCacheForTesting();
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 2, retentionMs: 10_000 });

    const afterReload = await listDeliveryAttempts();
    // Expired confirmed entries were pruned; uncertain + restart-recovered reserved survive.
    expect(afterReload.filter((a) => a.state === 'confirmed')).toHaveLength(0);
    expect(afterReload.map((a) => a.attemptId).sort()).toEqual([reserved.attemptId, unc.attemptId].sort());
    expect(afterReload.every((a) => a.state === 'uncertain')).toBe(true);

    // Every evicted confirmed postId MUST remain fenced even after age compaction and restart!
    for (const postId of ['m-ok-1', 'm-ok-2', 'm-ok-3']) {
      expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId })).toBe(true);
    }
  });

  it('preserves identical fence index and lowestUnfencedPostSeq before and after compaction across mixed states and restart', async () => {
    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };
    const allPostIds = ['m-res', 'm-unc', 'm-gap', 'm-retried', 'm-ok-1', 'm-ok-2', 'm-ok-3', 'm-unseen'];
    const snapshotFences = async () => Object.fromEntries(
      await Promise.all(allPostIds.map(async (postId) => [
        postId,
        await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId }),
      ])),
    );

    // Build mixed ledger before compaction.
    const res = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-res'], postSeqs: { 'm-res': 1 }, runtimeGeneration: 1 }))!;
    const unc = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-unc'], postSeqs: { 'm-unc': 2 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: unc.attemptId, expectedRuntimeGeneration: 1, outcome: 'uncertain' });

    // Still-unfenced gap at seq 3.
    const gap = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-gap'], postSeqs: { 'm-gap': 3 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: gap.attemptId, expectedRuntimeGeneration: 1, outcome: 'replaced_unsent', reason: 'session_not_open' });

    // Refused once at seq 4, then retried and confirmed (redundant replaced_unsent).
    const retried1 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-retried'], postSeqs: { 'm-retried': 4 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: retried1.attemptId, expectedRuntimeGeneration: 1, outcome: 'replaced_unsent', reason: 'session_not_open' });
    const retried2 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-retried'], postSeqs: { 'm-retried': 4 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: retried2.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    for (const [id, seq] of [['m-ok-1', 5], ['m-ok-2', 6]] as const) {
      const a = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: [id], postSeqs: { [id]: seq }, runtimeGeneration: 1 }))!;
      await settleDeliveryAttempt({ attemptId: a.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });
    }

    const fencesBefore = await snapshotFences();
    const lowestBefore = await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' });
    expect(lowestBefore).toBe(3);

    // Trigger count-cap compaction by setting maxSettled=1 and settling m-ok-3.
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 1, retentionMs: 60_000 });
    const ok3 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-ok-3'], postSeqs: { 'm-ok-3': 7 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: ok3.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    // Detailed attempts were compacted, leaving reserved + uncertain + only 1 settled record.
    const remaining = await listDeliveryAttempts();
    expect(remaining.filter((a) => a.state === 'confirmed' || a.state === 'replaced_unsent')).toHaveLength(1);
    expect(remaining.some((a) => a.attemptId === gap.attemptId)).toBe(false);
    expect(remaining.some((a) => a.attemptId === res.attemptId)).toBe(true);
    expect(remaining.some((a) => a.attemptId === unc.attemptId)).toBe(true);

    // Fence index (plus newly confirmed m-ok-3) and lowestUnfencedPostSeq MUST match before compaction!
    expect(await snapshotFences()).toEqual({ ...fencesBefore, 'm-ok-3': true });
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBe(lowestBefore);

    // Across a restart, evicted confirmed fences and evicted unfenced gap proofs MUST survive intact!
    _resetDeliveryLedgerCacheForTesting();
    expect(await snapshotFences()).toEqual({ ...fencesBefore, 'm-ok-3': true });
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBe(3);

    // Once m-gap is later confirmed, lowestUnfencedPostSeq clears to undefined and m-gap becomes fenced.
    const gapRetry = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-gap'], postSeqs: { 'm-gap': 3 }, runtimeGeneration: 2 }))!;
    await settleDeliveryAttempt({ attemptId: gapRetry.attemptId, expectedRuntimeGeneration: 2, outcome: 'confirmed' });
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBeUndefined();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-gap' })).toBe(true);
  });

  it('preserves confirmed fence across groups when a second group triggers maxSettled compaction', async () => {
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 1, retentionMs: 60_000 });
    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };

    const a1 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['p-gp1'], postSeqs: { 'p-gp1': 1 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: a1.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    const a2 = (await reserveDeliveryAttempt({ groupProjectId: 'gp2', boardIncarnation: INC_B, recipient, postIds: ['p-gp2'], postSeqs: { 'p-gp2': 1 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: a2.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    // gp1's detailed attempt was evicted by gp2, yet gp1's post MUST remain fenced in-memory and after restart.
    expect((await listDeliveryAttempts()).some((a) => a.attemptId === a1.attemptId)).toBe(false);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'p-gp1' })).toBe(true);
    _resetDeliveryLedgerCacheForTesting();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'p-gp1' })).toBe(true);
  });

  it('keeps per-send write size bounded with 100k compacted ids and batches sidecar appends via hysteresis', async () => {
    const historicalCount = 100_000;
    const historicalIds = Array.from({ length: historicalCount }, (_, i) => `msg_1730000000000_${i.toString(16).padStart(12, '0')}`);
    const legacy = {
      version: 1,
      attempts: [],
      compacted: [{
        groupProjectId: 'gp1',
        boardIncarnation: INC_A,
        machineId: MACHINE_A,
        agentId: 'dev',
        confirmedPostIds: historicalIds,
      }],
    };
    const legacyBytes = Buffer.byteLength(JSON.stringify(legacy), 'utf8');
    expect(legacyBytes).toBeGreaterThan(3_000_000);
    await fsp.writeFile(ledgerFile(), JSON.stringify(legacy), 'utf8');

    // Load migrates the 100k historical ids into the append-only sidecar once.
    await ensureDeliveryLedgerReady();

    // Steady state ABOVE cap (maxSettled=8 -> 75% hysteresis target=6) across 12 reserve+attach+settle cycles.
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 8, retentionMs: 60_000 });
    const liveWrites: number[] = [];
    const sidecarWrites: number[] = [];
    _setDeliveryLedgerWriteHookForTesting((filePath, _data, byteLength) => {
      if (filePath.endsWith('.compacted.ndjson')) sidecarWrites.push(byteLength);
      else liveWrites.push(byteLength);
    });

    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };
    for (let i = 0; i < 12; i++) {
      const postId = `msg_1730000000001_${i.toString(16).padStart(12, '0')}`;
      const reserved = (await reserveDeliveryAttempt({
        groupProjectId: 'gp1',
        boardIncarnation: INC_A,
        recipient,
        postIds: [postId],
        postSeqs: { [postId]: i + 1 },
        runtimeGeneration: 1,
      }))!;
      await attachQueuedMessageId(reserved.attemptId, `qm-${i}`);
      await settleDeliveryAttempt({ attemptId: reserved.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });
    }
    _setDeliveryLedgerWriteHookForTesting(null);

    // Every single live and sidecar write is tiny and completely independent of the 100k historical ids.
    expect(liveWrites).toHaveLength(36);
    expect(Math.max(...liveWrites)).toBeLessThan(16 * 1024);
    expect(sidecarWrites.length).toBeGreaterThanOrEqual(1);
    expect(sidecarWrites.length).toBeLessThanOrEqual(3);
    expect(Math.max(...sidecarWrites)).toBeLessThan(4 * 1024);

    // Both historical ids and newly evicted ids remain fenced across restart.
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: historicalIds[0] })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: historicalIds[historicalCount - 1] })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'msg_1730000000001_000000000000' })).toBe(true);
    _resetDeliveryLedgerCacheForTesting();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: historicalIds[50_000] })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'msg_1730000000001_000000000000' })).toBe(true);
  });

  it('preserves every fence and gap proof on a crash between sidecar append and live ledger write', async () => {
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 2, compactTarget: 1, retentionMs: 60_000 });
    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };

    const a1 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-conf'], postSeqs: { 'm-conf': 1 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: a1.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });
    const aGap = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-gap'], postSeqs: { 'm-gap': 2 }, runtimeGeneration: 1 }))!;
    await settleDeliveryAttempt({ attemptId: aGap.attemptId, expectedRuntimeGeneration: 1, outcome: 'replaced_unsent' });
    const a2 = (await reserveDeliveryAttempt({ groupProjectId: 'gp1', boardIncarnation: INC_A, recipient, postIds: ['m-next'], postSeqs: { 'm-next': 3 }, runtimeGeneration: 1 }))!;

    // Simulate crash RIGHT AFTER sidecar append succeeds, BEFORE live file rewrite completes.
    let sawSidecarAppend = false;
    _setDeliveryLedgerWriteHookForTesting((filePath) => {
      if (filePath.endsWith('.compacted.ndjson')) {
        sawSidecarAppend = true;
        return;
      }
      if (sawSidecarAppend) throw new Error('simulated power loss before live rename');
    });
    await expect(settleDeliveryAttempt({ attemptId: a2.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' }))
      .rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
    expect(sawSidecarAppend).toBe(true);

    // Restart unions the sidecar delta and the intact live file: zero fences or gaps lost!
    _resetDeliveryLedgerCacheForTesting();
    await ensureDeliveryLedgerReady();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-conf' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-next' })).toBe(true);
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBe(2);
    expect((await getDeliveryAttempt(a2.attemptId))?.state).toBe('uncertain');
  });

  it('migrates legacy single-file inline compacted summaries to sidecar and safely ignores a torn final sidecar line', async () => {
    const legacy = {
      version: 1,
      attempts: [],
      compacted: [{
        groupProjectId: 'gp1',
        boardIncarnation: INC_A,
        machineId: MACHINE_A,
        agentId: 'dev',
        confirmedPostIds: ['legacy-1', 'legacy-2'],
        unfencedSeqs: { 'legacy-gap': 7 },
      }],
    };
    await fsp.writeFile(ledgerFile(), JSON.stringify(legacy, null, 2), 'utf8');
    await ensureDeliveryLedgerReady();

    // Live ledger no longer carries inline compacted; sidecar carries it on disk.
    const migratedLive = JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { compacted?: unknown };
    expect(migratedLive.compacted).toBeUndefined();
    const sidecarRaw = await fsp.readFile(sidecarFile(), 'utf8');
    expect(sidecarRaw).toContain('legacy-1');

    // Append a torn final line (simulated interrupted append) and reload: earlier fences & gaps stay intact,
    // and the torn bytes are quarantined while the sidecar is truncated to the last newline boundary.
    const tornBytes = '{"version":1,"kind":"delta","summaries":[{"groupProjectId":"gp1';
    await fsp.appendFile(sidecarFile(), tornBytes, 'utf8');
    _resetDeliveryLedgerCacheForTesting();
    await ensureDeliveryLedgerReady();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'legacy-1' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'legacy-2' })).toBe(true);
    expect(await lowestUnfencedPostSeq({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev' })).toBe(7);

    const quarantineFiles = (await fsp.readdir(fx.home)).filter((f) => f.startsWith('group-project-delivery-ledger.compacted.ndjson.torn-'));
    expect(quarantineFiles).toHaveLength(1);
    expect(await fsp.readFile(path.join(fx.home, quarantineFiles[0]), 'utf8')).toBe(tornBytes);
    expect((await fsp.readFile(sidecarFile(), 'utf8')).endsWith('\n')).toBe(true);

    // Corrupt non-final sidecar line still fails closed.
    await fsp.writeFile(sidecarFile(), '{corrupt-line\n{"version":1,"kind":"delta","summaries":[]}\n', 'utf8');
    _resetDeliveryLedgerCacheForTesting();
    await expect(ensureDeliveryLedgerReady()).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
  });

  it('fails closed on a committed (newline-terminated) invalid final sidecar line', async () => {
    await fsp.writeFile(ledgerFile(), JSON.stringify({ version: 1, attempts: [] }), 'utf8');
    await fsp.writeFile(sidecarFile(), '{corrupted committed record}\n', 'utf8');
    await expect(ensureDeliveryLedgerReady()).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);

    // Also when preceded by a valid committed line: a corrupt final committed line must NOT be silently dropped.
    const validLine = JSON.stringify({
      version: 1,
      kind: 'delta',
      summaries: [{ groupProjectId: 'gp1', boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', confirmedPostIds: ['m-good'] }],
    });
    await fsp.writeFile(sidecarFile(), `${validLine}\n{corrupted committed final}\n`, 'utf8');
    _resetDeliveryLedgerCacheForTesting();
    await expect(ensureDeliveryLedgerReady()).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
  });

  it('quarantines and truncates a torn tail before migration and before later compaction appends', async () => {
    const existingLine = JSON.stringify({
      version: 1,
      kind: 'delta',
      summaries: [{ groupProjectId: 'gp1', boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', confirmedPostIds: ['m-existing'] }],
    });
    const tornTail = '{"version":1,"kind":"del';

    // 1. Torn tail + legacy inline migration + restart preserves BOTH m-existing and m-migrated, and quarantines torn bytes.
    await fsp.writeFile(ledgerFile(), JSON.stringify({
      version: 1,
      attempts: [],
      compacted: [{ groupProjectId: 'gp1', boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', confirmedPostIds: ['m-migrated'] }],
    }), 'utf8');
    await fsp.writeFile(sidecarFile(), `${existingLine}\n${tornTail}`, 'utf8');

    await ensureDeliveryLedgerReady();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-existing' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-migrated' })).toBe(true);

    const qFiles1 = (await fsp.readdir(fx.home)).filter((f) => f.startsWith('group-project-delivery-ledger.compacted.ndjson.torn-'));
    expect(qFiles1).toHaveLength(1);
    expect(await fsp.readFile(path.join(fx.home, qFiles1[0]), 'utf8')).toBe(tornTail);

    _resetDeliveryLedgerCacheForTesting();
    await ensureDeliveryLedgerReady();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-existing' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-migrated' })).toBe(true);

    // 2. Another torn tail + later compaction append + restart reloads cleanly with all fences intact.
    const tornTail2 = '{"version":1,"kind":"delta","summaries":[';
    await fsp.appendFile(sidecarFile(), tornTail2, 'utf8');
    _resetDeliveryLedgerCacheForTesting();
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 0, retentionMs: 60_000 });
    const recipient = { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' as const };
    const nextAttempt = (await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient,
      postIds: ['m-after-torn'],
      runtimeGeneration: 1,
    }))!;
    await settleDeliveryAttempt({ attemptId: nextAttempt.attemptId, expectedRuntimeGeneration: 1, outcome: 'confirmed' });

    const qFiles2 = (await fsp.readdir(fx.home)).filter((f) => f.startsWith('group-project-delivery-ledger.compacted.ndjson.torn-'));
    expect(qFiles2).toHaveLength(2);

    _resetDeliveryLedgerCacheForTesting();
    await ensureDeliveryLedgerReady();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-existing' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-migrated' })).toBe(true);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-after-torn' })).toBe(true);

    // 3. clearGroupDeliveryLedger clears prior compacted fences cleanly while allowing fresh fences after clear.
    await clearGroupDeliveryLedger('gp1');
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 0, retentionMs: 60_000 });
    const fresh = (await reserveDeliveryAttempt({
      groupProjectId: 'gp1',
      boardIncarnation: INC_A,
      recipient,
      postIds: ['m-post-clear'],
      runtimeGeneration: 2,
    }))!;
    await settleDeliveryAttempt({ attemptId: fresh.attemptId, expectedRuntimeGeneration: 2, outcome: 'confirmed' });
    _resetDeliveryLedgerCacheForTesting();
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-existing' })).toBe(false);
    expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-post-clear' })).toBe(true);
  });

  it('flushes the parent directory after quarantining the torn tail and before truncating the sidecar', async () => {
    const oldLine = `${JSON.stringify({
      version: 1,
      kind: 'delta',
      summaries: [{ groupProjectId: 'gp1', boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', confirmedPostIds: ['m-old'] }],
    })}\n`;
    const original = `${oldLine}{"version":1,`;
    await fsp.writeFile(ledgerFile(), JSON.stringify({ version: 1, attempts: [] }), 'utf8');
    await fsp.writeFile(sidecarFile(), original, 'utf8');

    const probe = await fsp.open(sidecarFile(), 'r+');
    const proto = Object.getPrototypeOf(probe) as {
      sync: () => Promise<void>;
      truncate: (len?: number) => Promise<void>;
    };
    await probe.close();

    const realSync = proto.sync;
    const realTruncate = proto.truncate;
    const realFlush = NoticeDirectoryFlusher.prototype.flush;

    const events: string[] = [];
    let inDirFlush = 0;
    let sourceAtFirstDirFlush: string | undefined;

    const syncSpy = vi.spyOn(proto, 'sync').mockImplementation(async function (this: unknown) {
      if (inDirFlush === 0) {
        const current = await fsp.readFile(sidecarFile(), 'utf8');
        events.push(current === original ? 'quarantine:sync' : 'sidecar:sync');
      }
      return realSync.call(this);
    });
    const truncateSpy = vi.spyOn(proto, 'truncate').mockImplementation(async function (this: unknown, len?: number) {
      events.push('sidecar:truncate');
      return realTruncate.call(this, len);
    });
    const flushSpy = vi.spyOn(NoticeDirectoryFlusher.prototype, 'flush').mockImplementation(
      async function (this: NoticeDirectoryFlusher, directory: string) {
        sourceAtFirstDirFlush ??= await fsp.readFile(sidecarFile(), 'utf8');
        events.push('dir:flush');
        inDirFlush += 1;
        try {
          return await realFlush.call(this, directory);
        } finally {
          inDirFlush -= 1;
        }
      },
    );

    try {
      await ensureDeliveryLedgerReady();
      expect(sourceAtFirstDirFlush).toBe(original);
      expect(events).toEqual([
        'quarantine:sync',
        'dir:flush',
        'sidecar:truncate',
        'sidecar:sync',
        'dir:flush',
      ]);
      expect(await fsp.readFile(sidecarFile(), 'utf8')).toBe(oldLine);
      expect(await isPostFenced({ boardIncarnation: INC_A, machineId: MACHINE_A, agentId: 'dev', postId: 'm-old' })).toBe(true);
    } finally {
      syncSpy.mockRestore();
      truncateSpy.mockRestore();
      flushSpy.mockRestore();
    }
  });
});

describe('group-project-delivery-ledger rename lock retry (#5360)', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let restoreSleep: () => void;
  beforeEach(() => {
    restoreSleep = _setRenameSleepForTesting(async () => undefined);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    restoreSleep();
    vi.restoreAllMocks();
  });

  const reserve = (postId: string) => reserveDeliveryAttempt({
    groupProjectId: 'gp1',
    boardIncarnation: INC_A,
    recipient: { machineId: MACHINE_A, agentId: 'dev', kind: 'durable' },
    postIds: [postId],
    runtimeGeneration: 1,
  });
  const lockError = (code: string) => Object.assign(new Error(code), { code });
  const tmpFiles = async () => (await fsp.readdir(fx.home)).filter((f) => f.includes('.tmp.'));

  it.each(['EPERM', 'EBUSY', 'EACCES'])('persists the ledger after a transient %s on rename', async (code) => {
    const real = fs.promises.rename.bind(fs.promises);
    let calls = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { if (++calls <= 2) throw lockError(code); return real(a, b); });
    const reserved = await reserve('m1');
    expect(calls).toBe(3);
    const raw = JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { attempts: Array<{ attemptId: string }> };
    expect(raw.attempts.map((a) => a.attemptId)).toEqual([reserved!.attemptId]);
    expect(await tmpFiles()).toEqual([]);
  });

  it('fails closed and removes the temp file when a lock persists', async () => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError('EBUSY'));
    await expect(reserve('m1')).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
    expect(spy).toHaveBeenCalledTimes(7);
    expect(await tmpFiles()).toEqual([]);
    expect(fs.existsSync(ledgerFile())).toBe(false);
  });

  it.each(['ENOENT', 'ENOSPC'])('does not retry %s and cleans up the temp file', async (code) => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError(code));
    await expect(reserve('m1')).rejects.toBeInstanceOf(DeliveryLedgerUnavailableError);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await tmpFiles()).toEqual([]);
  });
});
