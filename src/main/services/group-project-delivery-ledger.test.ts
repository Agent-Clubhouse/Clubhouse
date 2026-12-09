import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import {
  _resetDeliveryLedgerCacheForTesting,
  _setDeliveryLedgerWriteHookForTesting,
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
});
