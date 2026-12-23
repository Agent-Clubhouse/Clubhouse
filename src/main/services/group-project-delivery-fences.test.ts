/**
 * End-to-end delivery ledger, pre-send reservation, per-postId fence,
 * settlement, restart recovery, and explicit retry tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { ChatNonAdmissionError, MINIMAL_CHAT_CAPABILITIES, type ActionQueueSettlement, type ActionQueueSettlementMeta, type AgentRuntime } from '../../shared/chat';
import type { GroupProject } from '../../shared/group-project-types';
import { ChatAgentRuntime } from './agent-runtime/chat-runtime';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';

type MockRuntime = {
  kind: 'chat';
  state: string;
  runtimeGeneration: number;
  isRunning: () => boolean;
  getState: () => string;
  sendMessage: ReturnType<typeof vi.fn>;
  removeQueued?: ReturnType<typeof vi.fn>;
};

const fx = vi.hoisted(() => ({
  home: '',
  alive: new Set<string>(),
  runtimes: new Map<string, MockRuntime | AgentRuntime>(),
  connected: new Set<(agentId: string) => void>(),
  durableConfig: null as { agentConfig: { id: string; name: string; lastSessionId?: string } } | null,
  wakeWired: vi.fn(),
  grants: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: async () => [], onProjectsChanged: () => () => undefined }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => false }));
vi.mock('./agent-config', () => ({
  listDurableChecked: async () => ({ agents: [], source: 'disk' as const }),
  peekDurableConfigsChecked: async () => ({ readable: true, agents: [] }),
  onAgentConfigChanged: () => () => undefined,
  projectKey: async (p: string) => p,
}));
vi.mock('./agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => fx.grants.get(id),
  listAgentsWithGrantChanges: () => [...fx.grants.keys()],
  updateAgentGrantChanges: async (id: string, fn: (c: unknown) => unknown) => {
    const next = fn(fx.grants.get(id));
    if (next) fx.grants.set(id, next);
    else fx.grants.delete(id);
    return next;
  },
}));
vi.mock('./group-project-tool-members', () => ({ groupProjectMentionMembers: async () => [{ address: 'dev', name: 'dev' }] }));
vi.mock('./group-project-lifecycle', () => ({ isAgentAlive: (id: string) => fx.alive.has(id), setRecordDecidesMembers: vi.fn() }));
vi.mock('./agent-runtime/chat-transcript', () => ({
  agentMediaDir: (agentId: string) => path.join(fx.home, 'media', agentId),
  appendChatEvent: vi.fn(async () => undefined),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => fx.runtimes.get(id) }));
/** The real store; a test may hold markNotified to fix where the cursor write falls relative to confirmation. */
const notifiedWrites = vi.hoisted(() => ({ hold: null as Promise<void> | null, started: 0 }));
vi.mock('./group-project-notification-store', async (original) => {
  const actual = await original<typeof import('./group-project-notification-store')>();
  return {
    ...actual,
    markNotified: async (...args: Parameters<typeof actual.markNotified>) => {
      notifiedWrites.started += 1;
      if (notifiedWrites.hold) await notifiedWrites.hold;
      return actual.markNotified(...args);
    },
  };
});
vi.mock('./clubhouse-mcp/connection-events', () => ({
  onAgentMcpConnected: (fn: (agentId: string) => void) => { fx.connected.add(fn); return () => { fx.connected.delete(fn); }; },
}));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({
  findDurableAgentConfig: async () => fx.durableConfig,
  wakeWiredAgent: (...args: unknown[]) => fx.wakeWired(...args),
}));

import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting } from './group-project-bulletin';
import { _resetLocalMachineIdForTesting } from './local-machine-id';
import { lastNotified, initializeNotified } from './group-project-notification-store';
import {
  _setDeliveryLedgerRetentionForTesting,
  _setDeliveryLedgerWriteHookForTesting,
  listDeliveryAttempts,
  type DeliveryAttemptRecord,
} from './group-project-delivery-ledger';
import {
  _resetDeliveryForTesting,
  _whenDeliveryIdleForTesting,
  COALESCE_MS,
  getGroupProjectDeliveryHold,
  retryUncertainDeliveryAttempt,
  WAKE_SUMMARY_DELAY_MS,
  watchGroupProjectDelivery,
} from './group-project-delivery';

const ledgerFile = () => path.join(fx.home, 'group-project-delivery-ledger.json');

function makeRuntime(agentId: string, state = 'idle', runtimeGeneration = 1): MockRuntime {
  const r: MockRuntime = {
    kind: 'chat',
    state,
    runtimeGeneration,
    isRunning: () => true,
    getState: () => r.state,
    sendMessage: vi.fn(async () => ({ delivery: 'prompt' as 'prompt' | 'queued', messageId: 'qm-1' })),
  };
  fx.runtimes.set(agentId, r);
  fx.alive.add(agentId);
  return r;
}

async function readLedgerFromDisk(): Promise<{ version: number; attempts: DeliveryAttemptRecord[] }> {
  return JSON.parse(await fsp.readFile(ledgerFile(), 'utf8')) as { version: number; attempts: DeliveryAttemptRecord[] };
}

async function restartProcess(): Promise<void> {
  _resetDeliveryForTesting();
  await groupProjectRegistry.flush();
  await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
  _resetLocalMachineIdForTesting();
  vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'dev' }]);
}

/** Deterministically wait for a specific timer delay (never polls vi.getTimerCount() > 0). */
async function waitForScheduledDelay(spy: { mock: { calls: unknown[][] } }, delayMs: number, countBefore: number): Promise<void> {
  await settled(() => {
    const matching = spy.mock.calls.filter((call) => call[1] === delayMs).length;
    expect(matching).toBeGreaterThan(countBefore);
  });
}

// Every wait here is on real file writes (the ledger's and boards' fsync), which a loaded Windows
// runner took several seconds to finish where vi.waitFor's default gives 1 s (#4596).
const WAIT_MS = 10_000;
// A test chains several such waits, so its own bound is a few of them.
const TEST_TIMEOUT_MS = 45_000;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
// The codes a briefly locked file gives a Windows rename (as settings-store's RENAME_RETRY_CODES).
const RENAME_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
// 40 tries 50 ms apart: a lock is waited out for about 2 s of real time, then the error goes through.
const RENAME_LOCK_TRIES = 40;
const RENAME_LOCK_RETRY_MS = 50;

/**
 * Wait until `check` passes, polling on real timers. Unlike vi.waitFor it never advances fake
 * time while it waits: a slow disk must not move the delivery's own timers (coalesce, wake
 * summary) ahead of what the test advances itself.
 */
async function settled(check: () => unknown): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
    }
    await new Promise<void>((resolve) => { realSetTimeout(resolve, 5); });
  }
}

// A timed-out test is not cancelled: vitest stops waiting, but its body keeps posting and
// writing inside the next test. Teardown waits for it first (as #5419 did for the storage test).
let testBody: Promise<void> = Promise.resolve();
// Under the 30 s hook timeout, so a body that never ends can't make teardown skip its cleanup.
const BODY_SETTLE_MS = 20_000;
function tracked(body: () => Promise<void>): () => Promise<void> {
  return () => {
    const running = body();
    testBody = running.catch((): void => undefined);
    return running;
  };
}

async function createGroupWithDev(): Promise<GroupProject> {
  const gp = await groupProjectHost.create('LedgerBoard');
  await groupProjectHost.updateMembership(gp.id, (m) => {
    m.explicit.push({ address: 'dev', kind: 'durable', addedAt: new Date().toISOString() });
  });
  vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'dev' }]);
  return (await groupProjectHost.get(gp.id))!;
}

beforeEach(async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-fences-'));
  fx.alive.clear();
  fx.runtimes.clear();
  fx.connected.clear();
  fx.grants.clear();
  fx.durableConfig = { agentConfig: { id: 'dev', name: 'dev', lastSessionId: 'sess-1' } };
  fx.wakeWired.mockReset();
  _setDeliveryLedgerWriteHookForTesting(null);
  // On Windows a rename over a file that is briefly locked (antivirus, indexer) fails with one of
  // these codes, and the product retries it on setTimeout (settings-store renameOver), which these
  // tests fake and settled() never advances: the write would hang. The lock is retried here on real
  // time instead, so it never reaches the product's faked backoff. Other errors go through as they are.
  const rename = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await rename.call(fs.promises, from, to);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= RENAME_LOCK_TRIES || !code || !RENAME_LOCK_CODES.has(code)) throw err;
        await new Promise<void>((resolve) => { realSetTimeout(resolve, RENAME_LOCK_RETRY_MS); });
      }
    }
  });
});

afterEach(async () => {
  let bodyTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([testBody, new Promise<void>((resolve) => { bodyTimer = realSetTimeout(resolve, BODY_SETTLE_MS); })]);
  realClearTimeout(bodyTimer);
  vi.useRealTimers();
  _setDeliveryLedgerWriteHookForTesting(null);
  try {
    // Delivery work a failed test left running (a ledger or board write still in flight) finishes
    // here, not inside the next test's home directory.
    await _whenDeliveryIdleForTesting();
  } finally {
    // Even when delivery is still busy, this test's state and home directory go.
    try {
      await restartProcess();
    } finally {
      if (fx.home) {
        await removeTestTempDir(fx.home);
        fx.home = '';
      }
    }
  }
});

describe('pre-send durable reservation', () => {
  it('persists reserved batch BEFORE runtime.sendMessage for idle, immediate fallback, and busy latestOnly replacement', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();

    // 1. Idle send: reserved record is already on disk inside sendMessage.
    const dev = makeRuntime('dev', 'idle', 1);
    let sawReservedOnDisk: DeliveryAttemptRecord | undefined;
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId?: string }) => {
      const disk = await readLedgerFromDisk();
      sawReservedOnDisk = disk.attempts.find((a) => a.attemptId === opts.attemptId);
      return { delivery: 'prompt' };
    });

    const before1 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'one');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(1));
    await settled(() => expect(sawReservedOnDisk).toBeDefined());

    expect(sawReservedOnDisk?.state).toBe('reserved');
    expect(sawReservedOnDisk?.postIds).toEqual([p1.id]);
    expect(sawReservedOnDisk?.runtimeGeneration).toBe(1);
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
      expect(attempts[0]?.state).toBe('confirmed');
    });

    // 2. Busy immediate fallback (result.delivery !== 'queued'): reserved before send, confirmed after.
    dev.state = 'running';
    let sawFallbackReserved: DeliveryAttemptRecord | undefined;
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId?: string }) => {
      const disk = await readLedgerFromDisk();
      sawFallbackReserved = disk.attempts.find((a) => a.attemptId === opts.attemptId);
      return { delivery: 'prompt' };
    });
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'two');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(2));
    await settled(() => expect(sawFallbackReserved).toBeDefined());

    expect(sawFallbackReserved?.state).toBe('reserved');
    expect(sawFallbackReserved?.postIds).toEqual([p2.id]);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === sawFallbackReserved?.attemptId);
      expect(rec?.state).toBe('confirmed');
    });

    // 3. Busy latestOnly replacement: second attempt reserves BOTH [p3, p4] BEFORE sendMessage.
    const callbacks: Array<{ attemptId: string; onSettled: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void }> = [];
    let replacementDiskRecord: DeliveryAttemptRecord | undefined;
    dev.sendMessage.mockImplementation(async (_text: string, opts: { attemptId: string; actionQueue?: { onSettled: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void } }) => {
      const disk = await readLedgerFromDisk();
      if (callbacks.length === 1) replacementDiskRecord = disk.attempts.find((a) => a.attemptId === opts.attemptId);
      callbacks.push({ attemptId: opts.attemptId, onSettled: opts.actionQueue!.onSettled });
      return { delivery: 'queued', messageId: `qm-${callbacks.length}` };
    });

    const before3 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p3 = await groupProjectHost.post(gp.id, 'qa', 'general', 'three');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before3);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(callbacks).toHaveLength(1));

    const before4 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p4 = await groupProjectHost.post(gp.id, 'qa', 'general', 'four');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before4);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(callbacks).toHaveLength(2));

    expect(replacementDiskRecord?.state).toBe('reserved');
    expect(replacementDiskRecord?.postIds).toEqual([p3.id, p4.id].sort());

    await callbacks[0].onSettled('replaced', { attemptId: callbacks[0].attemptId, runtimeGeneration: 1 });
    await callbacks[1].onSettled('delivered', { attemptId: callbacks[1].attemptId, runtimeGeneration: 1 });

    const all = await listDeliveryAttempts({ groupProjectId: gp.id });
    expect(all.find((a) => a.attemptId === callbacks[0].attemptId)?.state).toBe('replaced_unsent');
    expect(all.find((a) => a.attemptId === callbacks[1].attemptId)?.state).toBe('confirmed');
  }), TEST_TIMEOUT_MS);

  it('reserves EVERY rendered post before wakeForGroupPost and maps pre-write refusal vs ambiguous wake', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();

    let reservedBeforeWake: DeliveryAttemptRecord | undefined;
    fx.wakeWired.mockImplementationOnce(async () => {
      const disk = await readLedgerFromDisk();
      reservedBeforeWake = disk.attempts.find((a) => a.state === 'reserved');
      // Ambiguous: provider opened/returned without messageDelivered: true.
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'woken', messageDelivered: false }) }], isError: false };
    });

    const readSpy = vi.spyOn(groupProjectHost, 'readRecentBySeq');
    const readsBefore = readSpy.mock.calls.length;
    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const generalPost = await groupProjectHost.post(gp.id, 'qa', 'general', 'context');
    const directPost = await groupProjectHost.post(gp.id, 'qa', 'inbox-dev', 'please check');
    // System post acts as a FIFO barrier on the delivery changes chain so BOTH posts are in state.window before advancing.
    await groupProjectHost.post(gp.id, 'system', 'system', 'sync-barrier');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
    await settled(() => expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(readsBefore + 3));
    readSpy.mockRestore();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(fx.wakeWired).toHaveBeenCalledTimes(1));
    await settled(() => expect(reservedBeforeWake).toBeDefined());

    // BOTH non-direct and direct posts were reserved before wake ran!
    expect(reservedBeforeWake?.postIds).toEqual([generalPost.id, directPost.id].sort());
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
      expect(attempts[0]?.state).toBe('uncertain');
    });

    // Definite pre-write wake refusal (no resumable session) releases the fence.
    fx.durableConfig = { agentConfig: { id: 'dev', name: 'dev' } };
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const directPost2 = await groupProjectHost.post(gp.id, 'qa', 'inbox-dev', 'retryable');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(directPost2.id));
      expect(rec?.state).toBe('replaced_unsent');
    });
  }), TEST_TIMEOUT_MS);

  it('aborts send and surfaces unreadable_ledger hold when reservation write fails', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();
    const dev = makeRuntime('dev', 'idle', 1);

    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    await groupProjectHost.post(gp.id, 'qa', 'general', 'will abort');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);

    _setDeliveryLedgerWriteHookForTesting(() => { throw new Error('EIO disk full'); });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(getGroupProjectDeliveryHold(gp.id)?.code).toBe('unreadable_ledger'));
    expect(dev.sendMessage).not.toHaveBeenCalled();
  }), TEST_TIMEOUT_MS);
});

describe('settlement, stale callbacks, restart recovery, per-postId fences, and explicit retry', () => {
  it('rejects late callbacks after terminal uncertain and rejects stale runtimeGeneration callbacks', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();
    const dev = makeRuntime('dev', 'running', 5);

    let onSettled!: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void;
    let attemptId = '';
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId: string; actionQueue: { onSettled: typeof onSettled } }) => {
      attemptId = opts.attemptId;
      onSettled = opts.actionQueue.onSettled;
      return { delivery: 'queued', messageId: 'q-1' };
    });

    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'queued post');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(attemptId).not.toBe(''));

    // Stale runtimeGeneration callback is ignored.
    await onSettled('delivered', { attemptId, runtimeGeneration: 4 });
    expect((await listDeliveryAttempts({ groupProjectId: gp.id }))[0].state).toBe('reserved');

    // Terminal uncertain settles durably.
    await onSettled('uncertain', { attemptId, runtimeGeneration: 5 });
    expect((await listDeliveryAttempts({ groupProjectId: gp.id }))[0].state).toBe('uncertain');

    // Late delivered and late dropped after uncertain produce ZERO side effects.
    const notifiedBefore = await lastNotified(gp.id, 'dev');
    await onSettled('delivered', { attemptId, runtimeGeneration: 5 });
    await onSettled('dropped', { attemptId, runtimeGeneration: 5 });
    expect((await listDeliveryAttempts({ groupProjectId: gp.id }))[0].state).toBe('uncertain');
    expect(await lastNotified(gp.id, 'dev')).toBe(notifiedBefore);

    // Foreign-attemptId ChatNonAdmissionError is treated as ambiguous (uncertain), never released.
    dev.state = 'idle';
    dev.sendMessage.mockImplementationOnce(async () => {
      throw new ChatNonAdmissionError('foreign attempt', { stage: 'before_write', code: 'session_not_open', attemptId: 'wrong-attempt' });
    });
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'foreign error');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p2.id));
      expect(rec?.state).toBe('uncertain');
    });
    expect(p1.id).not.toBe(p2.id);
  }), TEST_TIMEOUT_MS);

  it('sends nothing under a reservation whose runtime generation advanced during its write, and settles the newer attempt from current-generation callbacks only', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();
    // Busy, so a send queues and settles later through the runtime's callback.
    const dev = makeRuntime('dev', 'running', 1);
    let onSettled: ((s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void) | undefined;
    let sentAttemptId = '';
    dev.sendMessage.mockImplementation(async (_text: string, opts: { attemptId: string; actionQueue?: { onSettled: typeof onSettled } }) => {
      sentAttemptId = opts.attemptId;
      onSettled = opts.actionQueue?.onSettled;
      return { delivery: 'queued', messageId: `q-${opts.attemptId}` };
    });

    // Pause the first reservation write. Meanwhile the same runtime opens a new session (a clear).
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let reserving = false;
    _setDeliveryLedgerWriteHookForTesting(async (_file, data) => {
      const attempts = (data as { attempts?: DeliveryAttemptRecord[] }).attempts ?? [];
      if (reserving || !attempts.some((a) => a.state === 'reserved')) return;
      reserving = true;
      await writeReleased;
    });
    // Released on any failure too, so teardown can drain the delivery work this write holds.
    try {
      const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
      const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'reserved before the clear');
      await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      await settled(() => expect(reserving).toBe(true));
      dev.runtimeGeneration = 2;
      releaseWrite();

      // Either the stale reservation reached the provider, or it was settled without a send.
      const firstAttempt = async () => (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p1.id));
      await settled(async () => {
        expect(dev.sendMessage.mock.calls.length > 0 || (await firstAttempt())?.state !== 'reserved').toBe(true);
      });
      _setDeliveryLedgerWriteHookForTesting(null);
      // Handed off under generation 1, its settlements (generation 2) would be rejected as stale, leaving it reserved for good.
      expect(dev.sendMessage).not.toHaveBeenCalled();
      expect(await firstAttempt()).toMatchObject({ state: 'replaced_unsent', runtimeGeneration: 1 });
      expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);

      // The held post goes out with the next notice, under a reservation for the current generation.
      const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
      const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'after the clear');
      await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(1));
      const newer = () => listDeliveryAttempts({ groupProjectId: gp.id }).then((all) => all.find((a) => a.attemptId === sentAttemptId));
      expect(await newer()).toMatchObject({ state: 'reserved', runtimeGeneration: 2 });
      expect((await newer())?.postIds).toEqual(expect.arrayContaining([p1.id, p2.id]));

      // A callback naming the old generation is stale for the newer attempt; the current one settles it.
      await onSettled!('delivered', { attemptId: sentAttemptId, runtimeGeneration: 1 });
      expect((await newer())?.state).toBe('reserved');
      await onSettled!('delivered', { attemptId: sentAttemptId, runtimeGeneration: 2 });
      expect((await newer())?.state).toBe('confirmed');
      expect(await lastNotified(gp.id, 'dev')).toBe(p2.seq);
      expect((await firstAttempt())?.state).toBe('replaced_unsent');
    } finally {
      releaseWrite();
      _setDeliveryLedgerWriteHookForTesting(null);
    }
  }), TEST_TIMEOUT_MS);

  /**
   * Posts one notice and holds its first reservation write while `during` runs (the runtime is
   * replaced), then releases it and waits until the notice reached a provider or its attempt
   * settled. The write is released on any failure too, so teardown can drain.
   */
  async function deliverAcrossPausedReservation(gp: GroupProject, during: () => void, sent: () => boolean) {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let reserving = false;
    _setDeliveryLedgerWriteHookForTesting(async (_file, data) => {
      const attempts = (data as { attempts?: DeliveryAttemptRecord[] }).attempts ?? [];
      if (reserving || !attempts.some((a) => a.state === 'reserved')) return;
      reserving = true;
      await writeReleased;
    });
    try {
      const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
      const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'reserved before the runtime changed');
      await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      await settled(() => expect(reserving).toBe(true));
      during();
      releaseWrite();
      const firstAttempt = async () => (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p1.id));
      await settled(async () => {
        expect(sent() || (await firstAttempt())?.state !== 'reserved').toBe(true);
      });
      return { p1, firstAttempt };
    } finally {
      releaseWrite();
      _setDeliveryLedgerWriteHookForTesting(null);
    }
  }

  it('sends nothing to a replacement runtime that reports another generation than the reservation', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();
    const original = makeRuntime('dev', 'idle', 1);
    let replacement: MockRuntime | undefined;
    const { p1, firstAttempt } = await deliverAcrossPausedReservation(
      gp,
      () => { replacement = makeRuntime('dev', 'idle', 2); },
      () => original.sendMessage.mock.calls.length + (replacement?.sendMessage.mock.calls.length ?? 0) > 0,
    );
    // Another object, so only the generation it reports can show the change.
    expect(original.sendMessage).not.toHaveBeenCalled();
    expect(replacement!.sendMessage).not.toHaveBeenCalled();
    expect(await firstAttempt()).toMatchObject({ state: 'replaced_unsent', runtimeGeneration: 1, reason: 'runtime_generation_changed_before_send' });
    expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);
  }), TEST_TIMEOUT_MS);

  it('still sends through a fresh runtime object that reports no generation, as before', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();
    // A lookup that builds a new wrapper each time, as getAgentRuntime does for a terminal that isn't registered yet.
    const wrapper = () => {
      const r = { kind: 'chat' as const, isRunning: () => true, getState: () => 'idle', sendMessage: vi.fn(async () => ({ delivery: 'prompt' as const, messageId: 'qm-wrapper' })) };
      fx.runtimes.set('dev', r as unknown as AgentRuntime);
      fx.alive.add('dev');
      return r;
    };
    const first = wrapper();
    let second: ReturnType<typeof wrapper> | undefined;
    const { p1, firstAttempt } = await deliverAcrossPausedReservation(
      gp,
      () => { second = wrapper(); },
      () => first.sendMessage.mock.calls.length + (second?.sendMessage.mock.calls.length ?? 0) > 0,
    );
    expect(first.sendMessage).not.toHaveBeenCalled();
    expect(second!.sendMessage).toHaveBeenCalledOnce();
    await settled(async () => expect((await firstAttempt())?.state).toBe('confirmed'));
    // The attempt is confirmed before the notified cursor is written (acknowledge awaits first), so wait for it too.
    await settled(async () => expect(await lastNotified(gp.id, 'dev')).toBe(p1.seq));
  }), TEST_TIMEOUT_MS);

  it('confirms the fresh-wrapper attempt before writing the notified cursor, and then writes it (ordering, not a lost write)', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();
    const wrapper = () => {
      const r = { kind: 'chat' as const, isRunning: () => true, getState: () => 'idle', sendMessage: vi.fn(async () => ({ delivery: 'prompt' as const, messageId: 'qm-wrapper' })) };
      fx.runtimes.set('dev', r as unknown as AgentRuntime);
      fx.alive.add('dev');
      return r;
    };
    // Every cursor write waits here until released, so the state between the two steps can be read.
    let releaseNotified!: () => void;
    notifiedWrites.hold = new Promise<void>((resolve) => { releaseNotified = resolve; });
    notifiedWrites.started = 0;
    try {
      const first = wrapper();
      let second: ReturnType<typeof wrapper> | undefined;
      const { p1, firstAttempt } = await deliverAcrossPausedReservation(
        gp,
        () => { second = wrapper(); },
        () => first.sendMessage.mock.calls.length + (second?.sendMessage.mock.calls.length ?? 0) > 0,
      );
      expect(first.sendMessage).not.toHaveBeenCalled();
      expect(second!.sendMessage).toHaveBeenCalledOnce();
      // Confirmed while the cursor write is still held: the window the bare read in the test above can hit.
      await settled(async () => expect((await firstAttempt())?.state).toBe('confirmed'));
      await settled(() => expect(notifiedWrites.started).toBe(1));
      expect(await lastNotified(gp.id, 'dev')).toBe(gp.seq);
      // Released, the cursor reaches the delivered post: it is written, just after confirmation.
      releaseNotified();
      await settled(async () => expect(await lastNotified(gp.id, 'dev')).toBe(p1.seq));
      expect(second!.sendMessage).toHaveBeenCalledOnce();
      expect((await firstAttempt())?.state).toBe('confirmed');
    } finally {
      releaseNotified();
      notifiedWrites.hold = null;
    }
  }), TEST_TIMEOUT_MS);

  it('settles in-flight reserved attempt as uncertain on restart, never replays fenced posts, and never hides unfenced lower-seq posts', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();

    // 1. p1 fails definite pre-write refusal (unfenced, seq N+1).
    const dev = makeRuntime('dev', 'idle', 1);
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId?: string }) => {
      throw new ChatNonAdmissionError('not open yet', { stage: 'before_write', code: 'session_not_open', attemptId: opts?.attemptId });
    });
    const before1 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'lower seq refused');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p1.id));
      expect(rec?.state).toBe('replaced_unsent');
    });

    // 2. Restart so in-memory asleep state is cleared; post p2 (higher seq) and confirm it while p1 is unfenced.
    await restartProcess();
    watchGroupProjectDelivery();
    const dev2 = makeRuntime('dev', 'idle', 2);
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'higher seq confirmed');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev2.sendMessage).toHaveBeenCalledTimes(1));
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p2.id));
      expect(rec?.state).toBe('confirmed');
    });

    // Cursor MUST NOT have jumped past unfenced p1!
    expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);

    // 3. p3 is left queued ('reserved') when the process crashes/restarts.
    dev2.state = 'running';
    dev2.sendMessage.mockResolvedValueOnce({ delivery: 'queued', messageId: 'q-crash' });
    const before3 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p3 = await groupProjectHost.post(gp.id, 'qa', 'general', 'in flight at crash');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before3);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p3.id));
      expect(rec?.state).toBe('reserved');
    });

    // Simulate process restart + new post p4 while dev reconnects.
    await restartProcess();
    watchGroupProjectDelivery();
    const p4 = await groupProjectHost.post(gp.id, 'qa', 'general', 'fresh after restart');
    const dev3 = makeRuntime('dev', 'idle', 3);

    const wakeBefore = setTimeoutSpy.mock.calls.filter((c) => c[1] === WAKE_SUMMARY_DELAY_MS).length;
    for (const fn of fx.connected) fn('dev');
    await waitForScheduledDelay(setTimeoutSpy, WAKE_SUMMARY_DELAY_MS, wakeBefore);
    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS);
    await settled(() => expect(dev3.sendMessage).toHaveBeenCalledTimes(1));

    // Reconnect delivered ONLY unfenced [p1, p4] — NEVER replayed confirmed p2 or crashed-uncertain p3!
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
      const reconnectAttempt = attempts.find((a) => a.postIds.includes(p4.id));
      expect(reconnectAttempt?.state).toBe('confirmed');
    });
    const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
    const crashed = attempts.find((a) => a.postIds.includes(p3.id));
    expect(crashed?.state).toBe('uncertain');
    const reconnectAttempt = attempts.find((a) => a.postIds.includes(p4.id));
    expect(reconnectAttempt?.postIds).toEqual([p1.id, p4.id].sort());
    expect(reconnectAttempt?.state).toBe('confirmed');
  }), TEST_TIMEOUT_MS);

  it('handles a concurrent post during reconnect without duplicating or dropping it', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'missed while offline');
    watchGroupProjectDelivery();

    makeRuntime('dev', 'idle', 1);
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const origReadRecent = groupProjectHost.readRecentBySeq.bind(groupProjectHost);
    const spyRead = vi.spyOn(groupProjectHost, 'readRecentBySeq').mockImplementationOnce(async (...args) => {
      const res = await origReadRecent(...args);
      await gate;
      return res;
    });

    const wakeBefore = setTimeoutSpy.mock.calls.filter((c) => c[1] === WAKE_SUMMARY_DELAY_MS).length;
    for (const fn of fx.connected) fn('dev');
    await waitForScheduledDelay(setTimeoutSpy, WAKE_SUMMARY_DELAY_MS, wakeBefore);
    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS);

    // Concurrent post arrives while onConnected's board read is in flight.
    const coalesceBefore = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'concurrent during reconnect');
    releaseRead();
    spyRead.mockRestore();

    // Wait deterministically for p2's coalesce timer (armed either by onPost or preserved by onConnected), then flush.
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, coalesceBefore);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const confirmed = (await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' })).flatMap((a) => a.postIds);
      expect(confirmed).toContain(p1.id);
      expect(confirmed).toContain(p2.id);
    });
    const allConfirmedIds = (await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' })).flatMap((a) => a.postIds);
    expect(allConfirmedIds.filter((id) => id === p1.id)).toHaveLength(1);
    expect(allConfirmedIds.filter((id) => id === p2.id)).toHaveLength(1);
  }), TEST_TIMEOUT_MS);

  it('supports explicit person retry via retryOfAttemptId with grant/membership checks and immutable original', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();
    const dev = makeRuntime('dev', 'idle', 1);

    dev.sendMessage.mockRejectedValueOnce(new Error('socket dropped mid-write'));
    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'ambiguous post');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      expect((await listDeliveryAttempts({ groupProjectId: gp.id, state: 'uncertain' })).length).toBe(1);
    });
    const original = (await listDeliveryAttempts({ groupProjectId: gp.id, state: 'uncertain' }))[0];

    // Refused without duplicate-risk confirmation.
    expect(await retryUncertainDeliveryAttempt(gp.id, original.attemptId, { confirmedDuplicateRisk: false }))
      .toEqual({ ok: false, reason: 'duplicate_risk_confirmation_required' });

    // Refused when deliver grant is turned off.
    await groupProjectHost.update(gp.id, { metadata: { grants: { deliver: 'off' } } });
    expect(await retryUncertainDeliveryAttempt(gp.id, original.attemptId, { confirmedDuplicateRisk: true }))
      .toEqual({ ok: false, reason: 'delivery_not_permitted' });

    // Permitted retry creates linked attempt while keeping original immutable.
    await groupProjectHost.update(gp.id, { metadata: { grants: { deliver: 'allow' } } });
    const retryRes = await retryUncertainDeliveryAttempt(gp.id, original.attemptId, { confirmedDuplicateRisk: true });
    expect(retryRes.ok).toBe(true);
    expect(retryRes.attemptId).not.toBe(original.attemptId);

    const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
    expect(attempts.find((a) => a.attemptId === original.attemptId)?.state).toBe('uncertain');
    const linked = attempts.find((a) => a.attemptId === retryRes.attemptId);
    expect(linked?.retryOfAttemptId).toBe(original.attemptId);
    expect(linked?.postIds).toEqual([p1.id]);
    expect(linked?.state).toBe('confirmed');
  }), TEST_TIMEOUT_MS);

  it('P1-a: settles ambiguous runtime dropped outcome as terminal uncertain and never auto-replays', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();
    const dev = makeRuntime('dev', 'running', 1);

    let onSettled!: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void;
    let attemptId = '';
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId: string; actionQueue: { onSettled: typeof onSettled } }) => {
      attemptId = opts.attemptId;
      onSettled = opts.actionQueue.onSettled;
      return { delivery: 'queued', messageId: 'q-drop' };
    });

    const before1 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'may have reached agent before error');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(attemptId).not.toBe(''));

    // Runtime reports 'dropped' (which chat-runtime also emits after generic/post-write submit failures).
    await onSettled('dropped', { attemptId, runtimeGeneration: 1 });
    const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === attemptId);
    expect(rec?.state).toBe('uncertain');

    // Subsequent post must NOT automatically replay p1.
    dev.state = 'idle';
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'unrelated follow-up');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(2));
    expect(dev.sendMessage.mock.calls[1][0]).toContain('1 new message');
    const second = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p2.id));
    expect(second?.postIds).toEqual([p2.id]);
    expect(second?.postIds).not.toContain(p1.id);
  }), TEST_TIMEOUT_MS);

  it('P1-b: does not confirm an idle send that queues because a turn started during reservation fsync', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();

    // Runtime starts idle, then starts a turn WHILE reserveDeliveryAttempt is awaiting fsync.
    const dev = makeRuntime('dev', 'idle', 1);
    let flipped = false;
    _setDeliveryLedgerWriteHookForTesting(() => {
      if (!flipped) {
        flipped = true;
        dev.state = 'running';
      }
    });

    let queuedCallback: ((s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void) | undefined;
    let sentAttemptId = '';
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId: string; actionQueue?: { onSettled: typeof queuedCallback } }) => {
      sentAttemptId = opts.attemptId;
      queuedCallback = opts.actionQueue?.onSettled;
      return { delivery: 'queued', messageId: 'q-turn-started' };
    });

    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'raced with turn start');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(1));
    _setDeliveryLedgerWriteHookForTesting(null);

    // Must supply actionQueue.onSettled, stay 'reserved' (NOT confirmed), and NOT advance lastNotified yet.
    expect(queuedCallback).toBeTypeOf('function');
    const whileQueued = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === sentAttemptId);
    expect(whileQueued?.state).toBe('reserved');
    expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);

    // Settling delivered later confirms the attempt and advances the receipt cursor.
    await queuedCallback!('delivered', { attemptId: sentAttemptId, runtimeGeneration: 1 });
    const afterDeliver = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === sentAttemptId);
    expect(afterDeliver?.state).toBe('confirmed');
    expect(await lastNotified(gp.id, 'dev')).toBe(p1.seq);
  }), TEST_TIMEOUT_MS);

  it('P1-c: never duplicates a queued post when the runtime drains during supersede reservation', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();

    // Case 1: without removeQueued, prior attempt drains during the second reservation's awaited fsync.
    const dev = makeRuntime('dev', 'running', 1);
    let firstCallback!: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void;
    let firstAttemptId = '';
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId: string; actionQueue: { onSettled: typeof firstCallback } }) => {
      firstAttemptId = opts.attemptId;
      firstCallback = opts.actionQueue.onSettled;
      return { delivery: 'queued', messageId: 'q-first' };
    });

    const before1 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'first queued');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(firstAttemptId).not.toBe(''));

    // While the supersede reservation writes to disk, the runtime drains q-first (turn finishes & delivers p1).
    let drainedDuringWrite = false;
    _setDeliveryLedgerWriteHookForTesting(() => {
      if (!drainedDuringWrite) {
        drainedDuringWrite = true;
        dev.state = 'idle';
        void firstCallback('delivered', { attemptId: firstAttemptId, runtimeGeneration: 1 });
      }
    });

    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'second arriving during drain');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(2));
    _setDeliveryLedgerWriteHookForTesting(null);

    // Second send MUST contain ONLY p2 ('1 new message'), NEVER duplicating p1!
    expect(dev.sendMessage.mock.calls[1][0]).toContain('1 new message');
    await settled(async () => {
      const confirmed = await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' });
      expect(confirmed.flatMap((a) => a.postIds).filter((id) => id === p1.id)).toHaveLength(1);
      expect(confirmed.flatMap((a) => a.postIds).filter((id) => id === p2.id)).toHaveLength(1);
    });

    // Case 2: with removeQueued returning [] (already in pendingDispatch), prior post is not re-enqueued.
    dev.state = 'running';
    dev.removeQueued = vi.fn(async () => []);
    let thirdCallback!: (s: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => Promise<void> | void;
    let thirdAttemptId = '';
    dev.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId: string; actionQueue: { onSettled: typeof thirdCallback } }) => {
      thirdAttemptId = opts.attemptId;
      thirdCallback = opts.actionQueue.onSettled;
      return { delivery: 'queued', messageId: 'q-third' };
    });
    const before3 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p3 = await groupProjectHost.post(gp.id, 'qa', 'general', 'already draining');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before3);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(thirdAttemptId).not.toBe(''));

    const before4 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p4 = await groupProjectHost.post(gp.id, 'qa', 'general', 'fresh while third draining');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before4);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev.sendMessage).toHaveBeenCalledTimes(4));

    expect(dev.removeQueued).toHaveBeenCalledWith(['q-third']);
    expect(dev.sendMessage.mock.calls[3][0]).toContain('1 new message');
    await thirdCallback('delivered', { attemptId: thirdAttemptId, runtimeGeneration: 1 });
    await settled(async () => {
      const finalConfirmed = (await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' })).flatMap((a) => a.postIds);
      expect(finalConfirmed.filter((id) => id === p3.id)).toHaveLength(1);
      expect(finalConfirmed.filter((id) => id === p4.id)).toHaveLength(1);
    });
  }), TEST_TIMEOUT_MS);

  it('compaction scenario (A): evicting replaced_unsent after restart never loses the gap or hides p1', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();

    // 1. p1 fails pre-write refusal -> persisted replaced_unsent gap proof.
    const dev1 = makeRuntime('dev', 'idle', 1);
    dev1.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId?: string }) => {
      throw new ChatNonAdmissionError('not open', { stage: 'before_write', code: 'session_not_open', attemptId: opts?.attemptId });
    });
    const before1 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'unread gap post p1');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before1);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p1.id));
      expect(rec?.state).toBe('replaced_unsent');
    });

    // 2. Restart clears in-memory state.asleep; only the ledger knows about the gap at p1.
    await restartProcess();
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 1, retentionMs: 60_000 });
    watchGroupProjectDelivery();
    const dev2 = makeRuntime('dev', 'idle', 2);

    // 3. p2 arrives and confirms, crossing maxSettled=1 so compaction evicts p1's detailed replaced_unsent record.
    const before2 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p2 = await groupProjectHost.post(gp.id, 'qa', 'general', 'later post p2');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before2);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(() => expect(dev2.sendMessage).toHaveBeenCalledTimes(1));
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id });
      expect(attempts.some((a) => a.postIds.includes(p2.id) && a.state === 'confirmed')).toBe(true);
      expect(attempts.some((a) => a.postIds.includes(p1.id))).toBe(false);
    });

    // acknowledge MUST still see the compacted gap proof and MUST NOT advance lastNotified past p1!
    expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);

    // 4. Restart again and reconnect: p1 MUST be delivered, and p2 MUST NOT be replayed!
    await restartProcess();
    watchGroupProjectDelivery();
    const dev3 = makeRuntime('dev', 'idle', 3);
    const wakeBefore = setTimeoutSpy.mock.calls.filter((c) => c[1] === WAKE_SUMMARY_DELAY_MS).length;
    for (const fn of fx.connected) fn('dev');
    await waitForScheduledDelay(setTimeoutSpy, WAKE_SUMMARY_DELAY_MS, wakeBefore);
    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS);
    await settled(() => expect(dev3.sendMessage).toHaveBeenCalledTimes(1));

    expect(dev3.sendMessage.mock.calls[0][0]).toContain('1 new message');
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' });
      expect(attempts.some((a) => a.postIds.includes(p1.id))).toBe(true);
    });
    const replayedP2 = (await listDeliveryAttempts({ groupProjectId: gp.id })).filter((a) => a.postIds.includes(p2.id));
    expect(replayedP2).toHaveLength(1);
  }), TEST_TIMEOUT_MS);

  it('compaction scenario (B): evicted confirmed posts are never re-sent on reconnect after restart when cursor lags', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    await initializeNotified(gp.id, 'dev', gp.seq!);
    watchGroupProjectDelivery();

    // 1. p0 fails pre-write so lastNotified stays behind p1..p3.
    const dev1 = makeRuntime('dev', 'idle', 1);
    dev1.sendMessage.mockImplementationOnce(async (_text: string, opts: { attemptId?: string }) => {
      throw new ChatNonAdmissionError('not open', { stage: 'before_write', code: 'session_not_open', attemptId: opts?.attemptId });
    });
    const before0 = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p0 = await groupProjectHost.post(gp.id, 'qa', 'general', 'gap p0');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before0);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.postIds.includes(p0.id));
      expect(rec?.state).toBe('replaced_unsent');
    });

    // 2. Restart to clear state.asleep, set maxSettled=1, and confirm p1, p2, p3 so p1 & p2 are evicted from attempts.
    await restartProcess();
    _setDeliveryLedgerRetentionForTesting({ maxSettled: 1, retentionMs: 60_000 });
    watchGroupProjectDelivery();
    const dev2 = makeRuntime('dev', 'idle', 2);

    const postAndConfirm = async (body: string) => {
      const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
      const callsBefore = dev2.sendMessage.mock.calls.length;
      const msg = await groupProjectHost.post(gp.id, 'qa', 'general', body);
      await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      await settled(() => expect(dev2.sendMessage).toHaveBeenCalledTimes(callsBefore + 1));
      await settled(async () => {
        const attempts = await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' });
        expect(attempts.some((a) => a.postIds.includes(msg.id))).toBe(true);
      });
      return msg;
    };

    const p1 = await postAndConfirm('confirmed and evicted p1');
    const p2 = await postAndConfirm('confirmed and evicted p2');
    const p3 = await postAndConfirm('latest confirmed p3');

    // Verify p1 & p2 were evicted from detailed attempts AND cursor is still behind p1!
    const beforeRestartAttempts = await listDeliveryAttempts({ groupProjectId: gp.id });
    expect(beforeRestartAttempts.some((a) => a.postIds.includes(p1.id))).toBe(false);
    expect(beforeRestartAttempts.some((a) => a.postIds.includes(p2.id))).toBe(false);
    expect(beforeRestartAttempts.some((a) => a.postIds.includes(p3.id))).toBe(true);
    expect(await lastNotified(gp.id, 'dev')).toBeLessThan(p1.seq!);

    // 3. Restart and reconnect: ONLY unfenced p0 is delivered; evicted confirmed p1 & p2 MUST NEVER replay!
    await restartProcess();
    watchGroupProjectDelivery();
    const dev3 = makeRuntime('dev', 'idle', 3);
    const wakeBefore = setTimeoutSpy.mock.calls.filter((c) => c[1] === WAKE_SUMMARY_DELAY_MS).length;
    for (const fn of fx.connected) fn('dev');
    await waitForScheduledDelay(setTimeoutSpy, WAKE_SUMMARY_DELAY_MS, wakeBefore);
    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS);
    await settled(() => expect(dev3.sendMessage).toHaveBeenCalledTimes(1));

    expect(dev3.sendMessage.mock.calls[0][0]).toContain('1 new message');
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id, state: 'confirmed' });
      const p0Attempt = attempts.find((a) => a.postIds.includes(p0.id));
      expect(p0Attempt?.postIds).toEqual([p0.id]);
    });
  }), TEST_TIMEOUT_MS);

  it('settles an in-flight drained group notice as uncertain when ChatAgentRuntime.stop() closes the session', tracked(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const gp = await createGroupWithDev();
    watchGroupProjectDelivery();

    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', {
      ...MINIMAL_CHAT_CAPABILITIES,
      steer: false,
      queue: 'client',
      interrupt: true,
    });
    let seqId = 0;
    const chatRuntime = new ChatAgentRuntime({
      agentId: 'dev',
      provider: 'claude-code',
      driverId: driver.id,
      cwd: fx.home,
      level: 'ask',
      idleTimeoutMs: 0,
      startSession: (resumeId) => driver.start({
        agentId: 'dev',
        provider: 'claude-code',
        cwd: fx.home,
        binaryPath: '/bin/claude',
        level: 'ask',
        resumeNativeSessionId: resumeId,
      }),
      newId: () => `msg-${++seqId}`,
      now: () => Date.now(),
      onEnded: () => undefined,
    });
    await chatRuntime.start();
    // Put the real ChatAgentRuntime into an active running turn so group notices queue.
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    await settled(() => expect(chatRuntime.getState()).toBe('running'));
    fx.runtimes.set('dev', chatRuntime);
    fx.alive.add('dev');

    // Queue a group notice against the busy real ChatAgentRuntime.
    const before = setTimeoutSpy.mock.calls.filter((c) => c[1] === COALESCE_MS).length;
    const p1 = await groupProjectHost.post(gp.id, 'qa', 'general', 'queued before stop');
    await waitForScheduledDelay(setTimeoutSpy, COALESCE_MS, before);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settled(async () => {
      const attempts = await listDeliveryAttempts({ groupProjectId: gp.id, state: 'reserved' });
      expect(attempts.some((a) => a.postIds.includes(p1.id))).toBe(true);
    });
    const reservedAttempt = (await listDeliveryAttempts({ groupProjectId: gp.id, state: 'reserved' }))[0];

    // Hold the driver's send promise once drain starts, then call runtime.stop() and reject as transport closed.
    let markDrainEntered!: () => void;
    const drainEntered = new Promise<void>((resolve) => { markDrainEntered = resolve; });
    let rejectDrainedSend!: (err: Error) => void;
    vi.spyOn(driver.last, 'send').mockImplementationOnce(() => {
      markDrainEntered();
      return new Promise((_, reject) => { rejectDrainedSend = reject; });
    });

    driver.last.emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'end_turn' } });
    await drainEntered;

    await chatRuntime.stop();
    rejectDrainedSend(new Error('transport closed'));

    // Without restarting the process, the orphaned reservation MUST settle to 'uncertain' so explicit retry works!
    await settled(async () => {
      const rec = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === reservedAttempt.attemptId);
      expect(rec?.state).toBe('uncertain');
    });

    // Explicit person retry against a fresh running runtime MUST succeed (never rejected with attempt_not_uncertain).
    const freshRuntime = makeRuntime('dev', 'idle', 2);
    const retry = await retryUncertainDeliveryAttempt(gp.id, reservedAttempt.attemptId, { confirmedDuplicateRisk: true });
    expect(retry.ok).toBe(true);
    expect(freshRuntime.sendMessage).toHaveBeenCalledTimes(1);
    const linked = (await listDeliveryAttempts({ groupProjectId: gp.id })).find((a) => a.attemptId === retry.attemptId);
    expect(linked?.retryOfAttemptId).toBe(reservedAttempt.attemptId);
    expect(linked?.state).toBe('confirmed');
  }), TEST_TIMEOUT_MS);
});
