import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as path from 'path';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => []) }));
vi.mock('./agent-config', () => ({
  listDurable: vi.fn(async () => []),
  peekDurableConfigsChecked: vi.fn(async () => ({ agents: [], readable: true })),
}));
vi.mock('./annex-settings', () => ({ networkEnabled: () => false }));

import { groupProjectRegistry } from './group-project-registry';
import { _resetAllBoardsForTesting, getBulletinBoard } from './group-project-bulletin';
import { GroupProjectHostError, groupProjectHost } from './group-project-host';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { HostOperationError } from './annex-host-operations';
import { withoutGroupWriteScope } from './group-project-write-authority';
import { createAnnexGroupBoard, type GroupBoardHostDeps } from './annex-group-board-host';
import { isGroupBoardSummary, type GroupBoardSummary } from '../../shared/remote-group-board';
import type { HostOperationAdmission, HostOperationReceipt } from '../../shared/remote-host-operation';

const OWNER = JSON.stringify(['aa', 'pin-1', 'controller', 'pair-1', 1]);
const live = () => undefined;
const bulletinFile = (id: string) => path.join(fixture.home, '.clubhouse-dev', 'group-projects', id, 'bulletin.json');
type Admit = { data: HostOperationAdmission<GroupBoardSummary>; assertRecoveryCurrent(): void };
type Receipt = HostOperationReceipt<{ groupProjectId: string }, { removed: number }>;

async function reset() {
  await groupProjectRegistry.flush();
  await groupProjectHost.flushBoards();
  bindingManager._resetForTesting();
  groupProjectRegistry._resetForTesting();
  _resetAllBoardsForTesting();
  groupProjectHost._resetForTesting();
}
beforeEach(async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  await fsp.mkdir(cache, { recursive: true });
  fixture.home = await fsp.mkdtemp(path.join(cache, 'group-board-host-'));
  await reset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
  await fsp.rm(fixture.home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** A board with seeded protected `general` (1+3) and `control` (1), plus `ops` (5) and `notes` (2): 12 messages. */
async function seeded() {
  const project = await groupProjectHost.create('Board');
  for (const [topic, n] of [['general', 3], ['ops', 5], ['notes', 2]] as const) {
    for (let i = 0; i < n; i++) await groupProjectHost.post(project.id, 'user', topic, `${topic} ${i}`);
  }
  return project;
}

async function settle(board: ReturnType<typeof createAnnexGroupBoard>, owner: string, admission: Admit['data'], current = live) {
  let tracked: Promise<void> | undefined;
  const first = await board.operations.submit(owner, { operation: admission.operation, admission: admission.admission }, current, w => { tracked = w; }) as Receipt;
  await tracked;
  return { first, final: board.operations.status(owner, admission.operation, live) as Receipt };
}

describe('reviewed remote board clear and trim (#3999)', () => {
  it('previews the exact clear, applies it once, persists it, and answers a repeat with the original receipt', async () => {
    const project = await seeded();
    const clear = vi.fn((id: string) => groupProjectHost.clearAll(id, { withinExclusive: true }));
    const board = createAnnexGroupBoard({ clear });
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    expect(view.data).toMatchObject({ version: 1, messageCount: 12, topicCount: 4, maxPerTopic: 500, maxTotal: 2500 });
    expect(() => view.assertRecoveryCurrent()).not.toThrow();

    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live) as Admit;
    expect(admitted.data.summary).toEqual({ action: 'clear', remove: 12, topics: [
      { topic: 'control', remove: 1, remain: 0 }, { topic: 'general', remove: 4, remain: 0 }, { topic: 'notes', remove: 2, remain: 0 }, { topic: 'ops', remove: 5, remain: 0 },
    ] });
    expect(isGroupBoardSummary(admitted.data.summary)).toBe(true);

    const { first, final } = await settle(board, OWNER, admitted.data);
    expect(first).toMatchObject({ state: 'pending', applied: null });
    expect(first).not.toHaveProperty('summary');
    expect(final).toEqual({ operation: admitted.data.operation, subject: { groupProjectId: project.id }, state: 'settled', applied: true, result: { removed: 12 } });
    // Persisted before the receipt settled: the file on disk is already empty.
    expect(JSON.parse(await fsp.readFile(bulletinFile(project.id), 'utf8')).topics).toEqual({});

    const again = await board.operations.submit(OWNER, { operation: admitted.data.operation, admission: admitted.data.admission }, live) as Receipt;
    expect(again).toEqual(final);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('previews exactly what a retention trim removes, and removes exactly that', async () => {
    const project = await seeded();
    const before = getBulletinBoard(project.id);
    const estimate = before.estimateTrimCount(2, 4);
    const board = createAnnexGroupBoard();
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'retention', maxPerTopic: 2, maxTotal: 4 }, live) as Admit;
    expect(admitted.data.summary.remove).toBe(estimate);
    expect(admitted.data.summary).toMatchObject({ action: 'retention', maxPerTopic: 2, maxTotal: 4 });
    const remaining = Object.fromEntries(admitted.data.summary.topics.map(t => [t.topic, t.remain]));

    const { final } = await settle(board, OWNER, admitted.data);
    expect(final).toMatchObject({ applied: true, result: { removed: estimate } });
    const digest = await groupProjectHost.digest(project.id);
    for (const t of digest) if (t.topic in remaining) expect(t.messageCount).toBe(remaining[t.topic]);
    expect((await groupProjectRegistry.get(project.id))?.metadata).toMatchObject({ maxPerTopic: 2, maxTotal: 4 });
  });

  it('refuses a review of another owner\'s revision or another group, before any effect', async () => {
    const project = await seeded();
    const other = await groupProjectHost.create('Other');
    const board = createAnnexGroupBoard();
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const otherOwner = JSON.stringify(['aa', 'pin-2', 'controller', 'pair-1', 1]);
    await expect(board.operations.admit(otherOwner, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live)).rejects.toMatchObject({ code: 'group_board_stale' });
    await expect(board.operations.admit(OWNER, { target: { groupProjectId: other.id }, revision: view.data.revision, action: 'clear' }, live)).rejects.toMatchObject({ code: 'group_board_stale' });
    await expect(board.operations.admit(OWNER, { target: { groupProjectId: 'gp_missing' }, revision: view.data.revision, action: 'clear' }, live)).rejects.toMatchObject({ code: 'group_board_target_unavailable' });
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(12);
  });

  it('a board revision after review invalidates the submit and removes nothing', async () => {
    const project = await seeded();
    const board = createAnnexGroupBoard();
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live) as Admit;
    expect(() => admitted.assertRecoveryCurrent()).not.toThrow();
    await groupProjectHost.post(project.id, 'user', 'general', 'late');
    expect(() => admitted.assertRecoveryCurrent()).toThrow(HostOperationError);
    const { final } = await settle(board, OWNER, admitted.data);
    expect(final).toMatchObject({ applied: false, error: 'group_board_stale' });
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(13);
  });

  it('a membership change after review invalidates the submit', async () => {
    const project = await seeded();
    const board = createAnnexGroupBoard();
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live) as Admit;
    await groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = !m.autoJoin; });
    const { final } = await settle(board, OWNER, admitted.data);
    expect(final).toMatchObject({ applied: false, error: 'group_board_stale' });
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(12);
  });

  it('a board change at the last await before the effect is caught by the write hook', async () => {
    const project = await seeded();
    // Bypass the host queue to change the board after the held re-read, just before the host writes.
    const clear = vi.fn(async (id: string) => {
      // Another writer, outside this change's write scope.
      await withoutGroupWriteScope(() => getBulletinBoard(id).postMessage('user', 'general', 'raced'));
      return groupProjectHost.clearAll(id, { withinExclusive: true });
    });
    const board = createAnnexGroupBoard({ clear });
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live) as Admit;
    const { final } = await settle(board, OWNER, admitted.data);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(final).toMatchObject({ applied: false, error: 'group_board_stale' });
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(13);
  });

  it('a pairing or re-PIN change at the last await refuses before any effect', async () => {
    const project = await seeded();
    let paired = true;
    const current = () => { if (!paired) throw new HostOperationError('group_board_authorization_revoked'); };
    const retain = vi.fn(async (id: string, limits: { maxPerTopic: number; maxTotal: number }) => {
      paired = false; // Re-PIN lands while the host is about to reserve its sequence number.
      return groupProjectHost.setRetention(id, limits.maxPerTopic, limits.maxTotal, { withinExclusive: true });
    });
    const board = createAnnexGroupBoard({ retain });
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'retention', maxPerTopic: 1, maxTotal: 2 }, live) as Admit;
    let tracked: Promise<void> | undefined;
    await board.operations.submit(OWNER, { operation: admitted.data.operation, admission: admitted.data.admission }, current, w => { tracked = w; });
    await tracked;
    paired = true;
    expect(board.operations.status(OWNER, admitted.data.operation, live)).toMatchObject({ applied: false, error: 'group_board_authorization_revoked' });
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(12);
    expect((await groupProjectRegistry.get(project.id))?.metadata.maxPerTopic).toBeUndefined();
  });

  it('a failure after the effect began is unknown, recovered by GET only, never applied again', async () => {
    const project = await seeded();
    const clear = vi.fn((id: string) => groupProjectHost.clearAll(id, { withinExclusive: true }));
    const persist = vi.fn(async () => { throw new Error('disk full'); });
    const board = createAnnexGroupBoard({ clear, persist });
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    const admitted = await board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live) as Admit;
    const { final } = await settle(board, OWNER, admitted.data);
    expect(final).toMatchObject({ state: 'settled', applied: null, error: 'group_board_outcome_unknown' });
    expect(final).not.toHaveProperty('result');
    expect(board.operations.status(OWNER, admitted.data.operation, live)).toEqual(final);
    expect(await board.operations.submit(OWNER, { operation: admitted.data.operation, admission: admitted.data.admission }, live)).toEqual(final);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
    // Another owner learns nothing about the operation.
    expect(() => board.operations.status('someone-else', admitted.data.operation, live)).toThrow('group_board_outcome_unknown');
  });

  it('refuses a preview too large to return whole with a typed too_large before admitting', async () => {
    const project = await seeded();
    const real = await groupProjectHost.boardRetentionState(project.id, null);
    // 256 topics fit the count limit, but their names alone exceed the byte limit.
    const topics = Array.from({ length: 256 }, (_, i) => ({ topic: `${String(i).padStart(3, '0')}${'t'.repeat(237)}`, remove: 1, remain: 0 }));
    const state = vi.fn(async () => ({ ...real, preview: { ...real.preview, topics, remove: topics.length } }));
    const board = createAnnexGroupBoard({ state });
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    await expect(board.operations.admit(OWNER, { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear' }, live)).rejects.toMatchObject({ code: 'group_board_too_large' });
  });

  it('setRetention saves the limits before applying them: a refused save leaves no unsaved limits in effect', async () => {
    const project = await seeded();
    const board = getBulletinBoard(project.id);
    vi.spyOn(groupProjectRegistry, 'update').mockRejectedValueOnce(new Error('record write refused'));
    await expect(groupProjectHost.setRetention(project.id, 1, 1)).rejects.toThrow('record write refused');
    // Old limits are still the board's: enforcing them now removes nothing.
    expect(await board.trimToLimits()).toBe(0);
    expect((await groupProjectHost.digest(project.id)).reduce((n, t) => n + t.messageCount, 0)).toBe(12);
    expect((await groupProjectRegistry.get(project.id))?.metadata.maxPerTopic).toBeUndefined();
    // And the next save applies them as one change.
    expect(await groupProjectHost.setRetention(project.id, 1, 1)).toBeGreaterThan(0);
    expect((await groupProjectRegistry.get(project.id))?.metadata).toMatchObject({ maxPerTopic: 1, maxTotal: 1 });
  });

  it('a copy refuses with a typed code', async () => {
    const state = vi.fn(async (): Promise<never> => { throw new GroupProjectHostError('not_host', 'Only the host can.'); });
    const board = createAnnexGroupBoard({ state } as Partial<GroupBoardHostDeps>);
    await expect(board.read({ groupProjectId: 'gp_copy' }, OWNER, live)).rejects.toMatchObject({ code: 'group_board_not_host' });
  });

  it('refuses a body that is not exactly a change, and an unowned read', async () => {
    const project = await seeded();
    const board = createAnnexGroupBoard();
    const view = await board.read({ groupProjectId: project.id }, OWNER, live);
    for (const body of [
      { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'clear', maxTotal: 1 },
      { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'retention', maxPerTopic: 0, maxTotal: 1 },
      { target: { groupProjectId: project.id }, revision: view.data.revision, action: 'delete' },
      { target: { groupProjectId: project.id }, revision: 'nope', action: 'clear' },
    ]) await expect(board.operations.admit(OWNER, body, live)).rejects.toMatchObject({ code: 'group_board_invalid' });
    await expect(board.read({ groupProjectId: project.id }, '', live)).rejects.toMatchObject({ code: 'group_board_authorization_revoked' });
  });
});

