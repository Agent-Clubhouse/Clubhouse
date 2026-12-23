/** Restart delivery with the real host, board JSON and notification receipt JSON. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BulletinMessage } from '../../shared/group-project-types';
const fx = vi.hoisted(() => ({ home: '', connected: undefined as undefined | ((id: string) => void), send: vi.fn(async (_text: string) => ({ delivery: 'prompt' })), alive: false }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: async () => [] }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => false }));
vi.mock('./group-project-tool-members', () => ({ groupProjectMentionMembers: async () => [{ address: 'dev', name: 'dev' }] }));
vi.mock('./group-project-lifecycle', () => ({ isAgentAlive: () => fx.alive }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => fx.alive ? { kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: fx.send } : undefined }));
vi.mock('./group-project-wake', () => ({ wakeForGroupPost: async () => ({ delivered: false, outcome: 'pre_write_refused' }) }));
vi.mock('./clubhouse-mcp/connection-events', () => ({ onAgentMcpConnected: (fn: (id: string) => void) => { fx.connected = fn; return () => { fx.connected = undefined; }; } }));
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting } from './group-project-bulletin';
import { WAKE_SUMMARY_DELAY_MS, _resetDeliveryForTesting, _whenDeliveryIdleForTesting, watchGroupProjectDelivery } from './group-project-delivery';
import { _settleNotificationReceiptsForTesting, lastNotified, initializeNotified } from './group-project-notification-store';
import { _setDeliveryLedgerWriteHookForTesting } from './group-project-delivery-ledger';
import * as fs from 'fs';
// Deterministic slow delivery storage, as on a loaded Windows runner: every delivery-ledger
// write and every notification-receipt replace waits this long on real timers, so fake
// setTimeout can neither stall nor skip it. Board and registry writes keep normal speed.
const SLOW_IO_MS = 300;
// Each test chains many real board, ledger and receipt writes on top of that delay, and a
// loaded Windows runner ran this file at over three times its local time (#4596).
const TEST_TIMEOUT_MS = 30_000;
const RECEIPTS_FILE = 'group-project-notification-receipts.json';
const realSetTimeout = globalThis.setTimeout;
const realDelay = (ms: number) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });
const rename = fs.promises.rename.bind(fs.promises);
function injectSlowIo(): void {
  _setDeliveryLedgerWriteHookForTesting(() => realDelay(SLOW_IO_MS));
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) === RECEIPTS_FILE) await realDelay(SLOW_IO_MS);
    return rename(from, to);
  });
}
/** Drain in-flight delivery (send, ledger settlement, cursor persist) and receipt work before resetting. */
async function restart() {
  await _whenDeliveryIdleForTesting();
  await _settleNotificationReceiptsForTesting();
  _resetDeliveryForTesting();
  await groupProjectRegistry.flush(); await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting(); _resetAllBoardsForTesting(); groupProjectHost._resetForTesting();
  vi.restoreAllMocks();
  injectSlowIo();
}
const flushMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));
async function readPersistedReceipts(): Promise<{ notified: Record<string, number> }> {
  return JSON.parse(await fsp.readFile(path.join(fx.home, 'group-project-notification-receipts.json'), 'utf8')) as { notified: Record<string, number> };
}
interface CapturedRead<Result> {
  name: string;
  spy: { mockRestore(): void };
  result(): Promise<Result>;
}
function captureRead<Args extends unknown[], Result>(
  name: string,
  original: (...args: Args) => Promise<Result>,
  spy: { mockImplementation(fn: (...args: Args) => Promise<Result>): unknown; mockRestore(): void },
): CapturedRead<Result> {
  let captured: Promise<Result> | undefined;
  spy.mockImplementation((...args: Args) => {
    const result = original(...args);
    captured = result;
    return result;
  });
  return {
    name,
    spy,
    result(): Promise<Result> {
      if (!captured) throw new Error(`Missing real read: ${name}`);
      return captured;
    },
  };
}
async function reconnectAndDrainDelivery(agentId: string): Promise<BulletinMessage[]> {
  const resolveMembersSpy = vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: agentId, name: agentId }]);
  const readRecent = captureRead('readRecentBySeq', groupProjectHost.readRecentBySeq.bind(groupProjectHost), vi.spyOn(groupProjectHost, 'readRecentBySeq'));
  const membership = captureRead('getMembership', groupProjectHost.getMembership.bind(groupProjectHost), vi.spyOn(groupProjectHost, 'getMembership'));
  const inbox = captureRead('inboxFor', groupProjectHost.inboxFor.bind(groupProjectHost), vi.spyOn(groupProjectHost, 'inboxFor'));
  const reads: CapturedRead<unknown>[] = [readRecent, membership, inbox];

  // Hold fx.send resolution until real timers return so Windows replaceFile retries never use fake setTimeout.
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
  fx.send.mockImplementation(async (_text: string) => { await sendGate; return { delivery: 'prompt' }; });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    watchGroupProjectDelivery();
    fx.connected!(agentId);
    await vi.waitFor(() => expect(resolveMembersSpy, 'resolveMembers should be invoked once').toHaveBeenCalledTimes(1), { timeout: 2000, interval: 10 });
    await flushMacrotask();
    expect(vi.getTimerCount()).toBe(1);
    expect(readRecent.spy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS);
    expect(vi.getTimerCount()).toBe(0);
    await vi.waitFor(() => {
      for (const read of reads) expect(read.spy, `${read.name} should be invoked once`).toHaveBeenCalledTimes(1);
    }, { timeout: 2000, interval: 10 });

    const [persistedPosts] = await Promise.all([readRecent.result(), membership.result(), inbox.result()]);
    await flushMacrotask();
    expect(vi.getTimerCount()).toBe(0);
    return persistedPosts;
  } finally {
    for (const read of reads) read.spy.mockRestore();
    vi.useRealTimers();
    fx.send.mockImplementation(async (_text: string) => ({ delivery: 'prompt' }));
    releaseSend();
  }
}
/** Reconnect, fire the wake summary on fake time, then wait on real time for its full delivery chain. */
async function reconnectAndFireWakeSummary(agentId: string): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    watchGroupProjectDelivery();
    fx.connected!(agentId);
    await _whenDeliveryIdleForTesting();
    expect(vi.getTimerCount()).toBe(1);
    // Synchronous: the summary callback starts here, and all of its storage work runs after real timers return.
    vi.advanceTimersByTime(WAKE_SUMMARY_DELAY_MS);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
  await _whenDeliveryIdleForTesting();
}
// A timed-out test is not cancelled: vitest stops waiting, but the body keeps running and would
// reconnect, restore mocks and reset the host inside the next test. Teardown waits for it first.
let testBody: Promise<void> = Promise.resolve();
function tracked(body: () => Promise<void>): () => Promise<void> {
  return () => {
    const running = body();
    testBody = running.catch((): void => undefined);
    return running;
  };
}
beforeEach(() => { injectSlowIo(); });
afterEach(async () => {
  await testBody;
  vi.useRealTimers();
  fx.alive = false;
  // restart() drains first, so no member work or receipt write outlives this test's home directory.
  await restart();
  if (fx.home) {
    await removeTestTempDir(fx.home);
    fx.home = '';
  }
});
it('reconnects after loss of all delivery memory with one unread summary, then persists its receipt', tracked(async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-delivery-'));
  const gp = await groupProjectHost.create('Restart');
  await initializeNotified(gp.id, 'dev', gp.seq!);
  const first = await groupProjectHost.post(gp.id, 'qa', 'general', 'one');
  const second = await groupProjectHost.post(gp.id, 'qa', 'general', 'two');
  await restart();
  fx.alive = true;
  const firstReconnectPosts = await reconnectAndDrainDelivery('dev');
  expect(firstReconnectPosts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  await _whenDeliveryIdleForTesting();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0][0]).toContain('2 new messages');
  expect(await lastNotified(gp.id, 'dev')).toBe(second.seq);
  expect((await readPersistedReceipts()).notified[JSON.stringify([gp.id, 'dev'])]).toBe(second.seq);
  expect(second.seq).toBeGreaterThan(first.seq!);
  await restart();
  // A repeat connection processes the same persisted board and finds no unread posts.
  const repeatReconnectPosts = await reconnectAndDrainDelivery('dev');
  expect(repeatReconnectPosts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  await _whenDeliveryIdleForTesting();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(await lastNotified(gp.id, 'dev')).toBe(second.seq);
}), TEST_TIMEOUT_MS);

it('positive control: the same reconnect observation delivers when the persisted cursor lags the board', tracked(async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-stale-cursor-'));
  const gp = await groupProjectHost.create('StaleCursor');
  const first = await groupProjectHost.post(gp.id, 'qa', 'general', 'one');
  const second = await groupProjectHost.post(gp.id, 'qa', 'general', 'two');
  await initializeNotified(gp.id, 'dev', first.seq!);
  await restart();
  fx.alive = true;
  const posts = await reconnectAndDrainDelivery('dev');
  expect(posts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  await _whenDeliveryIdleForTesting();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0][0]).toContain('1 new message');
  expect(await lastNotified(gp.id, 'dev')).toBe(second.seq);
  expect((await readPersistedReceipts()).notified[JSON.stringify([gp.id, 'dev'])]).toBe(second.seq);
}), TEST_TIMEOUT_MS);

it('upgrades without replaying history, then notifies a genuinely new post', tracked(async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-upgrade-'));
  const gp = await groupProjectHost.create('Upgrade');
  const old = await groupProjectHost.post(gp.id, 'qa', 'general', 'history');
  vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'dev' }]);
  fx.alive = true;
  await reconnectAndFireWakeSummary('dev');
  expect(await lastNotified(gp.id, 'dev')).toBeGreaterThanOrEqual(old.seq!);
  expect(fx.send).not.toHaveBeenCalled();
  const fresh = await groupProjectHost.post(gp.id, 'qa', 'general', 'new', { urgent: true });
  await _whenDeliveryIdleForTesting();
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0][0]).toContain('1 new message');
  expect(await lastNotified(gp.id, 'dev')).toBe(fresh.seq);
}), TEST_TIMEOUT_MS);
