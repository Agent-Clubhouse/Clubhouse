/** Restart delivery with the real host, board JSON and notification receipt JSON. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BulletinMessage, GroupProjectMembership } from '../../shared/group-project-types';
const fx = vi.hoisted(() => ({ home: '', connected: undefined as undefined | ((id: string) => void), send: vi.fn(async (_text: string) => ({ delivery: 'prompt' })), alive: false }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: async () => [] }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => false }));
vi.mock('./group-project-tool-members', () => ({ groupProjectMentionMembers: async () => [{ address: 'dev', name: 'dev' }] }));
vi.mock('./group-project-lifecycle', () => ({ isAgentAlive: () => fx.alive }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => fx.alive ? { kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: fx.send } : undefined }));
vi.mock('./group-project-wake', () => ({ wakeForGroupPost: async () => false }));
vi.mock('./clubhouse-mcp/connection-events', () => ({ onAgentMcpConnected: (fn: (id: string) => void) => { fx.connected = fn; return () => { fx.connected = undefined; }; } }));
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting } from './group-project-bulletin';
import {
  COALESCE_MS, RECENT_POSTS_LIMIT, WAKE_SUMMARY_DELAY_MS,
  _resetDeliveryForTesting, watchGroupProjectDelivery,
} from './group-project-delivery';
import { lastNotified, initializeNotified } from './group-project-notification-store';
async function restart() {
  _resetDeliveryForTesting();
  await groupProjectRegistry.flush(); await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting(); _resetAllBoardsForTesting(); groupProjectHost._resetForTesting();
}
const flushMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));
async function readPersistedReceipts(): Promise<{ notified: Record<string, number> }> {
  return JSON.parse(await fsp.readFile(path.join(fx.home, 'group-project-notification-receipts.json'), 'utf8')) as { notified: Record<string, number> };
}
async function reconnectAndDrainDelivery(groupProjectId: string, agentId: string): Promise<BulletinMessage[]> {
  let onResolveMembers!: () => void;
  const resolveMembersCalled = new Promise<void>((resolve) => { onResolveMembers = resolve; });
  const resolveMembersSpy = vi.spyOn(groupProjectHost, 'resolveMembers').mockImplementation(async () => {
    onResolveMembers();
    return [{ address: agentId, name: agentId }];
  });
  resolveMembersSpy.mockClear();

  let onReadRecent!: () => void;
  let readRecentResult!: Promise<BulletinMessage[]>;
  const readRecentCalled = new Promise<void>((resolve) => { onReadRecent = resolve; });
  const origReadRecent = groupProjectHost.readRecentBySeq.bind(groupProjectHost);
  const readRecentSpy = vi.spyOn(groupProjectHost, 'readRecentBySeq').mockImplementation((id, limit) => {
    const result = origReadRecent(id, limit);
    readRecentResult = result;
    onReadRecent();
    return result;
  });

  let onMembership!: () => void;
  let membershipResult!: Promise<GroupProjectMembership>;
  const membershipCalled = new Promise<void>((resolve) => { onMembership = resolve; });
  const origGetMembership = groupProjectHost.getMembership.bind(groupProjectHost);
  const membershipSpy = vi.spyOn(groupProjectHost, 'getMembership').mockImplementation((id) => {
    const result = origGetMembership(id);
    membershipResult = result;
    onMembership();
    return result;
  });

  let onInbox!: () => void;
  let inboxResult!: Promise<string>;
  const inboxCalled = new Promise<void>((resolve) => { onInbox = resolve; });
  const origInboxFor = groupProjectHost.inboxFor.bind(groupProjectHost);
  const inboxSpy = vi.spyOn(groupProjectHost, 'inboxFor').mockImplementation((id, name, address) => {
    const result = origInboxFor(id, name, address);
    inboxResult = result;
    onInbox();
    return result;
  });

  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
  fx.send.mockImplementation(async (_text: string) => {
    await sendGate;
    return { delivery: 'prompt' };
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    watchGroupProjectDelivery();
    fx.connected!(agentId);
    await resolveMembersCalled;
    await flushMacrotask();
    expect(resolveMembersSpy).toHaveBeenCalledWith(groupProjectId);
    expect(vi.getTimerCount()).toBe(1);
    expect(readRecentSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WAKE_SUMMARY_DELAY_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    expect(readRecentSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);

    await Promise.all([readRecentCalled, membershipCalled, inboxCalled]);
    const [persistedPosts] = await Promise.all([readRecentResult, membershipResult, inboxResult]);
    expect(readRecentSpy).toHaveBeenCalledTimes(1);
    expect(readRecentSpy).toHaveBeenCalledWith(groupProjectId, RECENT_POSTS_LIMIT);
    expect(membershipSpy).toHaveBeenCalledTimes(1);
    expect(membershipSpy).toHaveBeenCalledWith(groupProjectId);
    expect(inboxSpy).toHaveBeenCalledTimes(1);
    expect(inboxSpy).toHaveBeenCalledWith(groupProjectId, agentId, agentId);

    // Drain post-Promise.all microtasks (send -> deliver -> stillMember -> fx.send),
    // then advance past a full coalescing window so no delayed timer can remain pending.
    await flushMacrotask();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await flushMacrotask();
    expect(vi.getTimerCount()).toBe(0);

    return persistedPosts;
  } finally {
    readRecentSpy.mockRestore();
    membershipSpy.mockRestore();
    inboxSpy.mockRestore();
    vi.useRealTimers();
    fx.send.mockImplementation(async (_text: string) => ({ delivery: 'prompt' }));
    releaseSend();
  }
}
afterEach(async () => {
  vi.useRealTimers();
  fx.alive = false;
  await restart();
  vi.restoreAllMocks();
  if (fx.home) {
    await removeTestTempDir(fx.home);
    fx.home = '';
  }
});
it('reconnects after loss of all delivery memory with one unread summary, then persists its receipt', async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-delivery-'));
  const gp = await groupProjectHost.create('Restart');
  await initializeNotified(gp.id, 'dev', gp.seq!);
  const first = await groupProjectHost.post(gp.id, 'qa', 'general', 'one');
  const second = await groupProjectHost.post(gp.id, 'qa', 'general', 'two');
  await restart();
  fx.alive = true;
  const firstReconnectPosts = await reconnectAndDrainDelivery(gp.id, 'dev');
  expect(firstReconnectPosts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0][0]).toContain('2 new messages');
  await vi.waitFor(async () => expect(await lastNotified(gp.id, 'dev')).toBe(second.seq));
  expect((await readPersistedReceipts()).notified[JSON.stringify([gp.id, 'dev'])]).toBe(second.seq);
  expect(second.seq).toBeGreaterThan(first.seq!);
  await restart();
  // A repeat connection processes the same persisted board and finds no unread posts.
  const repeatReconnectPosts = await reconnectAndDrainDelivery(gp.id, 'dev');
  expect(repeatReconnectPosts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(await lastNotified(gp.id, 'dev')).toBe(second.seq);
}, 12_000);

it('positive control: the same reconnect observation delivers when the persisted cursor lags the board', async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-stale-cursor-'));
  const gp = await groupProjectHost.create('StaleCursor');
  const first = await groupProjectHost.post(gp.id, 'qa', 'general', 'one');
  const second = await groupProjectHost.post(gp.id, 'qa', 'general', 'two');
  await initializeNotified(gp.id, 'dev', first.seq!);
  await restart();
  fx.alive = true;
  const posts = await reconnectAndDrainDelivery(gp.id, 'dev');
  expect(posts.map((m) => ({ id: m.id, seq: m.seq, body: m.body }))).toEqual(expect.arrayContaining([
    { id: first.id, seq: first.seq, body: 'one' },
    { id: second.id, seq: second.seq, body: 'two' },
  ]));
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.send.mock.calls[0][0]).toContain('1 new message');
  await vi.waitFor(async () => expect(await lastNotified(gp.id, 'dev')).toBe(second.seq));
  expect((await readPersistedReceipts()).notified[JSON.stringify([gp.id, 'dev'])]).toBe(second.seq);
}, 10_000);

it('upgrades without replaying history, then notifies a genuinely new post', async () => {
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-upgrade-'));
  const gp = await groupProjectHost.create('Upgrade');
  const old = await groupProjectHost.post(gp.id, 'qa', 'general', 'history');
  vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'dev' }]);
  fx.alive = true; watchGroupProjectDelivery(); fx.connected!('dev');
  await vi.waitFor(async () => expect(await lastNotified(gp.id, 'dev')).toBeGreaterThanOrEqual(old.seq!), { timeout: 5000 });
  expect(fx.send).not.toHaveBeenCalled();
  const fresh = await groupProjectHost.post(gp.id, 'qa', 'general', 'new', { urgent: true });
  await vi.waitFor(() => expect(fx.send).toHaveBeenCalledTimes(1));
  expect(fx.send.mock.calls[0][0]).toContain('1 new message');
  await vi.waitFor(async () => expect(await lastNotified(gp.id, 'dev')).toBe(fresh.seq));
}, 10_000);
