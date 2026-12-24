import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { clearPairedPeers, seedPairedPeers } from '../../../test/paired-peers-fixture';
import { isValidBoardIncarnation } from '../../shared/group-project-identity';
import { readSyncResponse, type ReplicaSnapshot, type SyncResponse } from '../../shared/group-project-network';
import type { BulletinMessage } from '../../shared/group-project-types';

const FP_HOST = Array.from({ length: 32 }, () => 'aa').join(':');
const FP_REPLICA = Array.from({ length: 32 }, () => 'bb').join(':');
const FP_OTHER = Array.from({ length: 32 }, () => 'cc').join(':');

const fx = vi.hoisted(() => ({
  home: '',
  fingerprint: null as string | null,
  projects: [] as Array<{ id: string; name: string; path: string }>,
  agents: {} as Record<string, Array<{ id: string; name: string; parentAgentId?: string }>>,
  unreadableProjects: new Set<string>(),
  quickRuns: new Map<string, { name: string; projectPath: string; startedAt: number; finishedAt?: number }>(),
  alive: new Set<string>(),
  sent: [] as Array<{ agentId: string; text: string }>,
  agentConfigListeners: new Set<() => void>(),
  wake: vi.fn(async () => ({ delivered: false, outcome: 'pre_write_refused' })),
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => (fx.fingerprint ? { fingerprint: fx.fingerprint } : null) }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true }));
vi.mock('./project-store', () => ({ list: async () => fx.projects, onProjectsChanged: () => () => undefined }));
vi.mock('./agent-config', () => ({
  listDurableChecked: async (p: string) => (fx.unreadableProjects.has(p) ? { agents: [], source: 'uncertain' as const } : { agents: fx.agents[p] ?? [], source: 'disk' as const }),
  peekDurableConfigsChecked: async (p: string) => (fx.unreadableProjects.has(p) ? { readable: false, agents: [] } : { readable: true, agents: fx.agents[p] ?? [] }),
  onAgentConfigChanged: (fn: () => void) => { fx.agentConfigListeners.add(fn); return () => fx.agentConfigListeners.delete(fn); },
  projectKey: async (p: string) => p,
}));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => fx.quickRuns }));
vi.mock('./group-project-tool-members', () => ({ groupProjectMentionMembers: async () => [{ name: 'dev', address: 'dev' }] }));
vi.mock('./group-project-lifecycle', () => ({ isAgentAlive: (id: string) => fx.alive.has(id), setRecordDecidesMembers: vi.fn() }));
vi.mock('./agent-runtime', () => ({
  getAgentRuntime: (id: string) => (fx.alive.has(id)
    ? { kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage: async (text: string) => { fx.sent.push({ agentId: id, text }); return { delivery: 'prompt' as const }; } }
    : undefined),
}));
vi.mock('./group-project-wake', () => ({ wakeForGroupPost: fx.wake }));
vi.mock('./clubhouse-mcp/connection-events', () => ({ onAgentMcpConnected: () => () => undefined }));
vi.mock('./canvas-store-reader', () => ({ readAllCanvasStores: async () => ({ stores: [], unreadable: [] }) }));
vi.mock('./group-project-linked-agents', () => ({
  linkedAgents: async () => ({ agents: [], unknown: [], copies: [] }),
  previewLinkedAgents: async () => ({ agents: [], unknown: [], copies: [], lastSeen: [] }),
  linkedProjectCopies: async () => [],
  watchLinkedAgents: () => () => undefined,
}));
vi.mock('./group-project-coverage', () => ({
  previewCoverage: async () => ({ groupProjectId: 'preview', scoped: false, copies: [], localUnknown: false, complete: true, repositoryMatches: [] }),
}));

import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting, getBulletinBoard } from './group-project-bulletin';
import { _resetDeliveryForTesting, COALESCE_MS, getGroupProjectDeliveryHold, watchGroupProjectDelivery } from './group-project-delivery';
import { _resetMembershipForTesting, watchGroupProjectMembership } from './group-project-membership';
import { _resetLocalMachineIdForTesting } from './local-machine-id';
import { bindingManager } from './clubhouse-mcp/binding-manager';

const dataDir = () => path.join(fx.home, '.clubhouse-dev', 'group-projects');
const hostStateFile = (id: string) => path.join(dataDir(), id, 'host.json');
const bulletinFile = (id: string) => path.join(dataDir(), id, 'bulletin.json');

async function restart(): Promise<void> {
  _resetDeliveryForTesting();
  _resetMembershipForTesting();
  await groupProjectRegistry.flush();
  await groupProjectHost.flushBoards();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
  _resetLocalMachineIdForTesting();
}

/** Literal pre-change ReplicaSnapshot validator (does not know about boardIncarnation). */
function legacySnapshotValidator(raw: unknown, host: string): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  const rec = o.record as Record<string, unknown> | undefined;
  const board = o.board as Record<string, unknown> | undefined;
  const scope = rec?.scope as Record<string, unknown> | undefined;
  const recHost = rec?.host as Record<string, unknown> | undefined;
  return Number.isSafeInteger(o.seq) && !!rec && !!o.membership && !!board
    && typeof rec.id === 'string' && typeof rec.name === 'string'
    && scope?.reach === 'network' && recHost?.machine === host
    && Array.isArray(board.messages) && !!board.ids && typeof board.ids === 'object'
    && Array.isArray(board.protectedTopics) && !!board.inboxOwners && typeof board.inboxOwners === 'object';
}

function makeSnapshot(opts: { id?: string; seq?: number; host?: string; boardIncarnation?: string; messages?: BulletinMessage[]; ids?: Record<string, string[]> } = {}): ReplicaSnapshot {
  const id = opts.id ?? 'gp_remote_1';
  const seq = opts.seq ?? 2;
  const host = opts.host ?? FP_HOST;
  const messages = opts.messages ?? [{ id: 'msg_1', sender: 'alice', topic: 'general', body: 'hi', timestamp: '2026-01-01T00:00:00.000Z', seq }];
  return {
    record: {
      id, name: 'Remote Board', description: '', instructions: '', createdAt: '2026-01-01T00:00:00.000Z',
      scope: { level: 'app', reach: 'network' }, host: { machine: host }, metadata: {},
    },
    seq,
    ...(opts.boardIncarnation !== undefined ? { boardIncarnation: opts.boardIncarnation } : {}),
    membership: {
      version: 1, autoJoin: false, membershipPolicy: 'project-3546',
      explicit: [{ address: `dev@${FP_REPLICA}`, kind: 'durable', addedAt: '2026-01-01T00:00:00.000Z' }],
      excluded: [],
    },
    board: { messages, ids: opts.ids ?? { general: messages.map((m) => m.id) }, protectedTopics: [], inboxOwners: {} },
  };
}

// After a faked COALESCE_MS timer fires, delivery still performs real-disk ledger and
// notification I/O (fsync'd on Windows), so waits on its outcome get the 15 s unit-test
// budget instead of vi.waitFor's 1 s default.
const DELIVERY_IO = { timeout: 15_000 };

/**
 * Wrap the installed fake setTimeout to record delays. Deliberately not vi.spyOn: vitest
 * keeps a spy's restore closure after mockRestore(), so the next test's restoreAllMocks
 * (restoreMocks: true) would reinstall this test's dead fake setTimeout as the global.
 * Call stop() before vi.useRealTimers().
 */
function recordTimeoutDelays(): { delays: unknown[]; stop: () => void } {
  const installed = globalThis.setTimeout;
  const delays: unknown[] = [];
  globalThis.setTimeout = ((handler: unknown, delay?: unknown, ...args: unknown[]) => {
    delays.push(delay);
    return (installed as (...a: unknown[]) => unknown)(handler, delay, ...args);
  }) as unknown as typeof globalThis.setTimeout;
  return { delays, stop: () => { globalThis.setTimeout = installed; } };
}

function setReplicaSync(responseProvider: () => SyncResponse): void {
  groupProjectHost.setNetworkLink({
    connected: () => true, isMember: () => true, machineName: () => 'Host Mac',
    sync: async () => responseProvider(), sendWrites: async () => ({ v: 1 as const, results: [] }),
    memberToolsSupport: async () => true, notifyRefusal: () => undefined,
  });
}

describe('delivery identity primitives (slice A)', () => {
  beforeEach(async () => {
    await seedPairedPeers(() => fx.fingerprint ?? FP_HOST);
    fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gp-identity-'));
    fx.fingerprint = FP_HOST;
    fx.projects = [{ id: 'proj_1', name: 'App', path: '/repo/app' }];
    fx.agents = { '/repo/app': [{ id: 'dev', name: 'dev' }, { id: 'helper_1', name: 'helper', parentAgentId: 'dev' }] };
    fx.unreadableProjects.clear();
    fx.quickRuns.clear();
    fx.alive.clear();
    fx.sent.length = 0;
    fx.agentConfigListeners.clear();
    fx.wake.mockReset();
    fx.wake.mockResolvedValue({ delivered: false, outcome: 'pre_write_refused' });
    bindingManager._resetForTesting();
    await restart();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await restart();
    await clearPairedPeers();
    if (fx.home) { await removeTestTempDir(fx.home); fx.home = ''; }
  });

  describe('(a) boardIncarnation lifecycle, migration, compat, hold, and auto-resume', () => {
    it('mints 128-bit hex on create, survives restart, and rotates on clearAll or distinct board', async () => {
      const gp1 = await groupProjectHost.create('Board One', { scope: { level: 'app', reach: 'network' } });
      const raw = JSON.parse(await fsp.readFile(hostStateFile(gp1.id), 'utf-8')) as { boardIncarnation?: string };
      expect(isValidBoardIncarnation(raw.boardIncarnation)).toBe(true);
      const inc1 = raw.boardIncarnation!;

      await restart();
      expect((await groupProjectHost.deliveryIdentity(gp1.id)).boardIncarnation).toBe(inc1);

      const gp2 = await groupProjectHost.create('Board Two');
      expect((await groupProjectHost.deliveryIdentity(gp2.id)).boardIncarnation).not.toBe(inc1);

      await groupProjectHost.post(gp1.id, 'user', 'general', 'hello');
      expect((await groupProjectHost.deliveryIdentity(gp1.id)).boardIncarnation).toBe(inc1);
      await groupProjectHost.clearAll(gp1.id);
      const afterClear = (await groupProjectHost.deliveryIdentity(gp1.id)).boardIncarnation;
      expect(isValidBoardIncarnation(afterClear)).toBe(true);
      expect(afterClear).not.toBe(inc1);
    });

    it('atomically migrates a legacy hosted board and fails closed on corrupt host.json', async () => {
      const gp = await groupProjectHost.create('Legacy Hosted');
      await restart();
      await fsp.writeFile(hostStateFile(gp.id), JSON.stringify({ version: 1, seq: 4 }), 'utf-8');

      const migrated = await groupProjectHost.deliveryIdentity(gp.id);
      expect(migrated.hold).toBeNull();
      expect(isValidBoardIncarnation(migrated.boardIncarnation)).toBe(true);
      const disk = JSON.parse(await fsp.readFile(hostStateFile(gp.id), 'utf-8')) as { seq: number; boardIncarnation?: string };
      expect(disk).toMatchObject({ seq: 4, boardIncarnation: migrated.boardIncarnation });

      await restart();
      await fsp.writeFile(hostStateFile(gp.id), '{not json', 'utf-8');
      expect((await groupProjectHost.deliveryIdentity(gp.id)).hold?.code).toBe('unreadable_host_state');
      expect((await groupProjectHost.get(gp.id))?.deliveryHold?.code).toBe('unreadable_host_state');
    });

    it('preserves ReplicaSnapshot compatibility for older peers and strictly validates boardIncarnation', async () => {
      await groupProjectHost.create('Compat Board', { scope: { level: 'app', reach: 'network' } });
      const snap = await groupProjectHost.networkSnapshot({ v: 1, known: {} });
      expect(snap.projects).toHaveLength(1);
      expect(isValidBoardIncarnation(snap.projects[0].boardIncarnation)).toBe(true);
      expect(legacySnapshotValidator(snap.projects[0], FP_HOST)).toBe(true);
      expect(readSyncResponse(snap, FP_HOST).projects[0].boardIncarnation).toBe(snap.projects[0].boardIncarnation);

      const legacySnap = makeSnapshot({ id: 'gp_old' });
      expect(readSyncResponse({ v: 1, projects: [legacySnap], unchanged: [], tombstones: [] }, FP_HOST).projects[0].boardIncarnation).toBeUndefined();
      expect(() => readSyncResponse({ v: 1, projects: [makeSnapshot({ id: 'gp_bad', boardIncarnation: 'NOT-HEX' })], unchanged: [], tombstones: [] }, FP_HOST)).toThrow('boardIncarnation');
    });

    it('holds delivery on missing incarnation on a replica, auto-resumes once synced, and survives re-pair', async () => {
      fx.fingerprint = FP_REPLICA;
      fx.alive.add('dev');
      const stopWatch = watchGroupProjectDelivery();
      vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: `dev@${FP_REPLICA}`, name: 'dev', projectId: 'proj_1' }]);

      let response: SyncResponse = { v: 1, projects: [makeSnapshot({ seq: 2 })], unchanged: [], tombstones: [] };
      setReplicaSync(() => response);
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.get('gp_remote_1'))?.deliveryHold?.code).toBe('missing_incarnation');

      const twoMsgs: BulletinMessage[] = [
        { id: 'msg_1', sender: 'alice', topic: 'general', body: 'hi', timestamp: '2026-01-01T00:00:00.000Z', seq: 2 },
        { id: 'msg_2', sender: 'alice', topic: 'general', body: 'held post', timestamp: '2026-01-01T00:01:00.000Z', seq: 3 },
      ];
      response = { v: 1, projects: [makeSnapshot({ seq: 3, messages: twoMsgs })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      await vi.waitFor(() => expect(getGroupProjectDeliveryHold('gp_remote_1')?.code).toBe('missing_incarnation'), DELIVERY_IO);
      expect(fx.sent).toHaveLength(0);

      const validInc = '0123456789abcdef0123456789abcdef';
      response = { v: 1, projects: [makeSnapshot({ seq: 3, boardIncarnation: validInc, messages: twoMsgs })], unchanged: [], tombstones: [] };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timeouts = recordTimeoutDelays();
      try {
        await groupProjectHost.syncFrom(FP_HOST);
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold('gp_remote_1')).toBeNull(), DELIVERY_IO);
        await vi.waitFor(() => expect(timeouts.delays).toContain(COALESCE_MS), DELIVERY_IO);
        await vi.advanceTimersByTimeAsync(COALESCE_MS + 100);
        await vi.waitFor(() => expect(fx.sent).toHaveLength(1), DELIVERY_IO);
      } finally {
        timeouts.stop();
        vi.useRealTimers();
      }

      expect((await groupProjectHost.get('gp_remote_1'))?.deliveryHold).toBeUndefined();
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).boardIncarnation).toBe(validInc);
      expect(fx.sent[0].agentId).toBe('dev');

      // Re-pair P1 -> P2 preserves the persisted boardIncarnation on disk.
      await seedPairedPeers(() => FP_REPLICA);
      await restart();
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).boardIncarnation).toBe(validInc);
      stopWatch();
    });

    it('adopts a new incarnation from the authoritative host as a clear, while holding on non-host mismatch, missing incarnation, or rollback', async () => {
      fx.fingerprint = FP_REPLICA;
      const incA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const incB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      let response: SyncResponse = { v: 1, projects: [makeSnapshot({ seq: 5, boardIncarnation: incA })], unchanged: [], tombstones: [] };
      setReplicaSync(() => response);
      await groupProjectHost.syncFrom(FP_HOST);

      // Authoritative host rotated incarnation (e.g. clearAll): replica adopts it and shows hostNotice.
      response = { v: 1, projects: [makeSnapshot({ seq: 6, boardIncarnation: incB, messages: [] })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).boardIncarnation).toBe(incB);
      expect((await groupProjectHost.get('gp_remote_1'))?.hostNotice).toBe('Board was cleared on the host.');
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold).toBeNull();

      // Snapshot from a different (non-host) peer holds fail-closed without overwriting persisted incarnation.
      response = { v: 1, projects: [makeSnapshot({ seq: 7, host: FP_OTHER, boardIncarnation: incA })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_OTHER);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('incarnation_mismatch');
      expect((JSON.parse(await fsp.readFile(hostStateFile('gp_remote_1'), 'utf-8')) as { boardIncarnation?: string }).boardIncarnation).toBe(incB);

      // Missing incarnation from host after incarnation was persisted stays held without stripping incB.
      response = { v: 1, projects: [makeSnapshot({ seq: 7 })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('incarnation_mismatch');
      expect((JSON.parse(await fsp.readFile(hostStateFile('gp_remote_1'), 'utf-8')) as { boardIncarnation?: string }).boardIncarnation).toBe(incB);

      // Recover back to incB, then verify a different incarnation at equal seq holds as incarnation_mismatch without overwriting incB.
      response = { v: 1, projects: [makeSnapshot({ seq: 7, boardIncarnation: incB })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold).toBeNull();

      response = { v: 1, projects: [makeSnapshot({ seq: 7, boardIncarnation: incA })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('incarnation_mismatch');
      expect((JSON.parse(await fsp.readFile(hostStateFile('gp_remote_1'), 'utf-8')) as { boardIncarnation?: string }).boardIncarnation).toBe(incB);

      // Recover back to incB, then verify seq rollback (both host backup restore with older incarnation and same incarnation) holds fail-closed.
      response = { v: 1, projects: [makeSnapshot({ seq: 7, boardIncarnation: incB })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold).toBeNull();

      response = { v: 1, projects: [makeSnapshot({ seq: 4, boardIncarnation: incA })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('board_rollback');
      expect((JSON.parse(await fsp.readFile(hostStateFile('gp_remote_1'), 'utf-8')) as { boardIncarnation?: string }).boardIncarnation).toBe(incB);

      response = { v: 1, projects: [makeSnapshot({ seq: 4, boardIncarnation: incB })], unchanged: [], tombstones: [] };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('board_rollback');
    });
  });

  describe('(b) postId format, board-wide uniqueness, and remote replay equivalence', () => {
    it('preserves invalid-id records across load and rewrite, rejects invalid/dup posts, and holds on invalid replica ingress', async () => {
      const gp = await groupProjectHost.create('PostId Board');
      await restart();
      await fsp.mkdir(path.dirname(bulletinFile(gp.id)), { recursive: true });
      const rawDisk = {
        topics: {
          general: [
            { id: '', sender: 'a', topic: 'general', body: 'empty', timestamp: '2026-01-01T00:00:00Z' },
            { id: '../evil', sender: 'a', topic: 'general', body: 'bad', timestamp: '2026-01-01T00:00:01Z' },
            { id: 'x'.repeat(129), sender: 'a', topic: 'general', body: 'long', timestamp: '2026-01-01T00:00:02Z' },
            { id: 'valid_1', sender: 'a', topic: 'general', body: 'ok', timestamp: '2026-01-01T00:00:03Z' },
          ],
          updates: [
            { id: 'valid_2', sender: 'b', topic: 'updates', body: 'ok 2', timestamp: '2026-01-01T00:00:05Z' },
          ],
        },
        protectedTopics: [], inboxOwners: {},
      };
      const beforeText = JSON.stringify(rawDisk);
      await fsp.writeFile(bulletinFile(gp.id), beforeText, 'utf-8');

      const board = getBulletinBoard(gp.id);
      expect((await board.getAllMessages()).map((m) => m.id)).toEqual(['valid_1', 'valid_2']);
      // Load alone must NOT mark dirty or overwrite invalid records on disk.
      await board.flush();
      expect(await fsp.readFile(bulletinFile(gp.id), 'utf-8')).toBe(beforeText);

      // Even after a subsequent valid write + flush, invalid records survive intact on disk.
      await board.postMessage('c', 'general', 'new valid post', 5, 'valid_3');
      await board.flush();
      const rewritten = JSON.parse(await fsp.readFile(bulletinFile(gp.id), 'utf-8')) as { topics: Record<string, unknown> };
      expect(rewritten.topics.general).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: '', body: 'empty' }),
        expect.objectContaining({ id: '../evil', body: 'bad' }),
        expect.objectContaining({ id: 'valid_1' }),
        expect.objectContaining({ id: 'valid_3' }),
      ]));

      await expect(board.postMessage('a', 'general', 'bad', 1, 'bad id!')).rejects.toThrow('Invalid bulletin message id');
      await expect(board.postMessage('a', 'updates', 'dup', 2, 'valid_1')).rejects.toThrow('Duplicate bulletin message id');

      // Replica ingress containing duplicate/invalid ids holds delivery on that board with a visible reason.
      fx.fingerprint = FP_REPLICA;
      const validInc = '0123456789abcdef0123456789abcdef';
      let response: SyncResponse = {
        v: 1,
        projects: [makeSnapshot({
          seq: 3, boardIncarnation: validInc,
          messages: [
            { id: 'r1', sender: 'a', topic: 'general', body: 'first', timestamp: '2026-01-01T00:00:01Z', seq: 2 },
            { id: 'r1', sender: 'b', topic: 'updates', body: 'dup', timestamp: '2026-01-01T00:00:02Z', seq: 3 },
          ],
          ids: { general: ['r1'], updates: ['r1'] },
        })],
        unchanged: [], tombstones: [],
      };
      setReplicaSync(() => response);
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold?.code).toBe('invalid_post_id');
      expect((await groupProjectHost.get('gp_remote_1'))?.deliveryHold?.code).toBe('invalid_post_id');

      // A subsequent clean snapshot clears the replica integrity hold automatically.
      response = {
        v: 1,
        projects: [makeSnapshot({
          seq: 4, boardIncarnation: validInc,
          messages: [{ id: 'r1', sender: 'a', topic: 'general', body: 'first', timestamp: '2026-01-01T00:00:01Z', seq: 2 }],
          ids: { general: ['r1'] },
        })],
        unchanged: [], tombstones: [],
      };
      await groupProjectHost.syncFrom(FP_HOST);
      expect((await groupProjectHost.deliveryIdentity('gp_remote_1')).hold).toBeNull();
    });

    it('verifies topic, body, and author equivalence on remote replay hits including legacy posts without senderAddress', async () => {
      const gp = await groupProjectHost.create('Replay Board');
      const first = await groupProjectHost.post(gp.id, 'dev@App', 'general', 'exact body', { messageId: 'replay_1', author: { agentId: 'dev', label: 'dev' } });
      const same = await groupProjectHost.post(gp.id, 'dev@App', 'general', 'exact body', { messageId: 'replay_1', author: { agentId: 'dev', label: 'dev' } });
      expect(same).toMatchObject({ id: first.id, seq: first.seq });

      await expect(groupProjectHost.post(gp.id, 'dev@App', 'other', 'exact body', { messageId: 'replay_1', author: { agentId: 'dev', label: 'dev' } })).rejects.toMatchObject({ code: 'refused' });
      await expect(groupProjectHost.post(gp.id, 'dev@App', 'general', 'different', { messageId: 'replay_1', author: { agentId: 'dev', label: 'dev' } })).rejects.toMatchObject({ code: 'refused' });
      await expect(groupProjectHost.post(gp.id, 'other@App', 'general', 'exact body', { messageId: 'replay_1', author: { agentId: 'other', label: 'other' } })).rejects.toMatchObject({ code: 'refused' });

      // Legacy post persisted with no senderAddress matches replay on topic, body, and sender.
      const legacy = await groupProjectHost.post(gp.id, 'dev@App', 'general', 'legacy body', { messageId: 'legacy_replay' });
      expect(legacy.senderAddress).toBeUndefined();
      const matchedLegacy = await groupProjectHost.post(gp.id, 'dev@App', 'general', 'legacy body', {
        messageId: 'legacy_replay', author: { agentId: 'dev', label: 'dev' },
      });
      expect(matchedLegacy).toMatchObject({ id: legacy.id, seq: legacy.seq });
      await expect(groupProjectHost.post(gp.id, 'other@App', 'general', 'legacy body', {
        messageId: 'legacy_replay', author: { agentId: 'other', label: 'other' },
      })).rejects.toMatchObject({ code: 'refused' });
    });
  });

  describe('(c) recipient identity kinds, unverified hold, auto-resume, dedupe, and wake path', () => {
    it('exposes durable/helper/quick kinds and flags unverified agents when a project is unreadable', async () => {
      const stopMembership = watchGroupProjectMembership();
      fx.quickRuns.set('quick_1', { name: 'runner', projectPath: '/repo/app', startedAt: 1700000000000 });
      const gp = await groupProjectHost.create('Kinds Board', { scope: { level: 'project', projectId: 'proj_1', reach: 'local' } });
      await groupProjectHost.updateMembership(gp.id, (draft) => {
        draft.explicit.push(
          { address: 'helper_1', kind: 'helper', addedAt: '2026-01-01T00:00:00Z' },
          { address: 'quick_1', kind: 'quick', runId: 'quick_1:1700000000000', addedAt: '2026-01-01T00:00:00Z' },
        );
      });

      const resolved = await groupProjectHost.resolveDeliveryMembers(gp.id);
      expect(resolved.verified).toBe(true);
      expect(resolved.unverified).toEqual([]);
      expect(resolved.members).toEqual(expect.arrayContaining([
        expect.objectContaining({ address: 'dev', kind: 'durable', projectId: 'proj_1' }),
        expect.objectContaining({ address: 'helper_1', kind: 'helper', projectId: 'proj_1' }),
        expect.objectContaining({ address: 'quick_1', kind: 'quick', projectId: 'proj_1', runId: 'quick_1:1700000000000' }),
      ]));

      bindingManager.bind('dev', { targetId: gp.id, targetKind: 'group-project', label: gp.name });
      fx.unreadableProjects.add('/repo/app');
      expect((await groupProjectHost.resolveDeliveryMembers(gp.id)).unverified).toContain('dev');
      stopMembership();
    });

    it('queues posts for unverified recipients, keeps hold across posts, resumes on agent-config change, and dedupes window messages', async () => {
      const stopMembership = watchGroupProjectMembership();
      const stopDelivery = watchGroupProjectDelivery();
      fx.projects.push({ id: 'proj_2', name: 'Other', path: '/repo/other' });
      fx.agents['/repo/other'] = [{ id: 'qa', name: 'qa' }];
      fx.alive.add('dev');
      fx.alive.add('qa');
      const gp = await groupProjectHost.create('Unverified Resume', { scope: { level: 'app', reach: 'local' } });
      await groupProjectHost.updateMembership(gp.id, (draft) => {
        draft.autoJoin = true;
      });
      bindingManager.bind('dev', { targetId: gp.id, targetKind: 'group-project', label: gp.name });
      fx.unreadableProjects.add('/repo/app');

      // Use fake timers so qa's window stays open across the hold + resume replay (exercising state.window dedupe).
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timeouts = recordTimeoutDelays();
      const coalesceTimers = () => timeouts.delays.filter((delay) => delay === COALESCE_MS).length;
      try {
        await groupProjectHost.post(gp.id, 'alice', 'general', 'first held');
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold(gp.id)?.code).toBe('ambiguous_recipient'), DELIVERY_IO);
        await vi.waitFor(() => expect(coalesceTimers()).toBe(1), DELIVERY_IO);
        await groupProjectHost.post(gp.id, 'alice', 'general', 'second held');
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold(gp.id)?.code).toBe('ambiguous_recipient'), DELIVERY_IO);

        // Inventory becomes readable again before COALESCE_MS; agent-config change resumes and replays held posts without duplicating qa's window.
        fx.unreadableProjects.delete('/repo/app');
        for (const listener of fx.agentConfigListeners) listener();
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold(gp.id)).toBeNull(), DELIVERY_IO);
        await vi.waitFor(() => expect(coalesceTimers()).toBe(2), DELIVERY_IO);
        await vi.advanceTimersByTimeAsync(COALESCE_MS + 100);
        await vi.waitFor(() => expect(fx.sent).toHaveLength(2), DELIVERY_IO);
      } finally {
        timeouts.stop();
        vi.useRealTimers();
      }

      const devNotice = fx.sent.find((s) => s.agentId === 'dev');
      const qaNotice = fx.sent.find((s) => s.agentId === 'qa');
      expect(devNotice?.text).toContain('2 new messages');
      expect(qaNotice?.text).toContain('2 new messages');
      stopDelivery();
      stopMembership();
    });

    it('uses wakeForGroupPost when resuming asleep direct mentions after a hold clears', async () => {
      const gp = await groupProjectHost.create('Wake On Resume');
      vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'dev', projectId: 'proj_1' }]);
      fx.wake.mockResolvedValue({ delivered: true, outcome: 'delivered' });

      const stopDelivery = watchGroupProjectDelivery();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timeouts = recordTimeoutDelays();
      try {
        // Post enters state.window while machine id is valid; wait until the coalesce timer is armed before corrupting machine id.
        await groupProjectHost.post(gp.id, 'alice', 'general', 'hey @dev please check');
        await vi.waitFor(() => expect(timeouts.delays).toContain(COALESCE_MS), DELIVERY_IO);
        await fsp.writeFile(path.join(fx.home, 'local-machine-id.json'), '{broken', 'utf-8');
        _resetLocalMachineIdForTesting();
        await vi.advanceTimersByTimeAsync(COALESCE_MS + 100);
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold(gp.id)?.code).toBe('unreadable_machine_id'), DELIVERY_IO);
        expect(fx.wake).not.toHaveBeenCalled();
        expect((await groupProjectHost.get(gp.id))?.deliveryHold?.code).toBe('unreadable_machine_id');

        // Repair localMachineId and trigger recheck -> resumeHeldDelivery routes state.asleep through flush/wakeForGroupPost!
        await fsp.unlink(path.join(fx.home, 'local-machine-id.json'));
        _resetLocalMachineIdForTesting();
        for (const listener of fx.agentConfigListeners) listener();
        await vi.waitFor(() => expect(getGroupProjectDeliveryHold(gp.id)).toBeNull(), DELIVERY_IO);
        await vi.waitFor(() => expect(fx.wake).toHaveBeenCalledTimes(1), DELIVERY_IO);
      } finally {
        timeouts.stop();
        vi.useRealTimers();
      }
      stopDelivery();
    });
  });
});
