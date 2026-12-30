import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig, HelperDisposeChecks } from '../../shared/types';
import type { ScratchDirectory } from './agent-scratch';
import type { WorktreeWitness } from './clubhouse-delivered-files';

const mocks = vi.hoisted(() => ({
  getDurableConfig: vi.fn<(projectPath: string, agentId: string, opts?: { forLaunch?: boolean }) => Promise<DurableAgentConfig | null>>(),
  peekDurableConfigs: vi.fn<(projectPath: string) => Promise<DurableAgentConfig[]>>(),
  peekDurableConfigsComplete: vi.fn<(projectPath: string) => Promise<{ agents: DurableAgentConfig[]; complete: boolean }>>(),
  cloneAgents: vi.fn<(agents: DurableAgentConfig[]) => DurableAgentConfig[]>(),
  flushAgentConfig: vi.fn<(projectPath: string) => Promise<void>>(),
  readAgents: vi.fn<(projectPath: string) => Promise<DurableAgentConfig[]>>(),
  readAgentsEntry: vi.fn<(projectPath: string) => Promise<{ agents: DurableAgentConfig[]; agentsById: Map<string, DurableAgentConfig> }>>(),
  writeAgents: vi.fn<(projectPath: string, agents: DurableAgentConfig[]) => Promise<void>>(),
  isDurableCreationActive: vi.fn<(agentId: string) => boolean>(),
  stopDurableCreation: vi.fn<(projectPath: string, agentId: string) => Promise<void>>(),
  afterDeletion: vi.fn<(agentId: string) => Promise<void>>(),
  helpersEnded: vi.fn<(ids: readonly string[]) => void>(),
  releaseForeignHelpersOf: vi.fn<(projectPath: string, deletedId: string) => Promise<void>>(),
  releaseHelpersOf: vi.fn<(agents: DurableAgentConfig[], deletedId: string, released?: string[]) => DurableAgentConfig[]>(),
  branchesDisposedWith: vi.fn<(agent: DurableAgentConfig) => Promise<string[]>>(),
  removeScratchWorktrees: vi.fn<(projectPath: string, agent: DurableAgentConfig) => Promise<ScratchDirectory | undefined>>(),
  cleanAgentScratch: vi.fn<(scratch: ScratchDirectory) => Promise<void>>(),
  workLostWith: vi.fn<(projectPath: string, agent: DurableAgentConfig, parentBranch: string | undefined, alsoDisposed: string[]) => Promise<HelperDisposeChecks>>(),
  removeAgentWorktree: vi.fn<(projectPath: string, agent: DurableAgentConfig, admitted?: WorktreeWitness | null) => Promise<unknown>>(),
  assertAgentFolderRemovalReady: vi.fn<(projectPath: string, agent: DurableAgentConfig, alsoDeletedBranches?: string[]) => Promise<void>>(),
  witnessWorktree: vi.fn<(wt: string) => Promise<WorktreeWitness | null>>(),
  assertDeleteReview: vi.fn<(projectPath: string, agentId: string) => Promise<void>>(),
  hasDeleteReview: vi.fn(() => false),
  noteDeleteReviewEffect: vi.fn<() => void>(),
  assertDeleteReviewRecords: vi.fn<typeof import('./delete-review-guard').assertDeleteReviewRecords>(),
  noteDeleteReviewProgress: vi.fn<typeof import('./delete-review-guard').noteDeleteReviewProgress>(),
  dropGrantRequestsFor: vi.fn<(agentId: string) => void>(),
  captureHelperUsage: vi.fn<(agentId: string, opts?: { final?: boolean }) => void>(),
  captureHelperEval: vi.fn<(fn: (store: { dispose: (...args: unknown[]) => void }) => void) => void>(),
  evalStoreDispose: vi.fn<(...args: unknown[]) => void>(),
  logFailure: vi.fn(),
  forgetDelivery: vi.fn<(agentId: string) => void>(),
  listHelpersEverywhere: vi.fn<(projectPath: string, agentId: string, opts?: { recursive?: boolean }) => Promise<Array<{ projectPath: string; config: DurableAgentConfig }>>>(),
}));

vi.mock('./agent-folder-review', async original => ({
  ...await original<typeof import('./agent-folder-review')>(),
  agentFolderKind: vi.fn(async (): Promise<'git' | 'missing' | 'plain'> => 'git'),
}));
vi.mock('./agent-config-queries', () => ({
  getDurableConfig: mocks.getDurableConfig,
  peekDurableConfigs: mocks.peekDurableConfigs,
  peekDurableConfigsComplete: mocks.peekDurableConfigsComplete,
}));
vi.mock('./agent-config-store', () => ({
  cloneAgents: mocks.cloneAgents,
  flushAgentConfig: mocks.flushAgentConfig,
  readAgents: mocks.readAgents,
  readAgentsEntry: mocks.readAgentsEntry,
  writeAgents: mocks.writeAgents,
}));
vi.mock('./agent-durable-creation', () => ({
  isDurableCreationActive: mocks.isDurableCreationActive,
  stopDurableCreation: mocks.stopDurableCreation,
}));
vi.mock('./agent-ending', () => ({
  afterDeletion: mocks.afterDeletion,
  helpersEnded: mocks.helpersEnded,
  isLocalHelperOf: (agent: DurableAgentConfig, parentId: string) => agent.parentAgentId === parentId && !agent.parentProjectPath,
  releaseForeignHelpersOf: mocks.releaseForeignHelpersOf,
  releaseHelpersOf: mocks.releaseHelpersOf,
}));
vi.mock('./agent-loss-checks', () => ({
  branchesDisposedWith: mocks.branchesDisposedWith,
  hasWorkAtRisk: (checks: HelperDisposeChecks) => checks.dirty > 0 || checks.unpushed > 0 || !!checks.error,
  removeScratchWorktrees: mocks.removeScratchWorktrees,
  workLostWith: mocks.workLostWith,
}));
vi.mock('./agent-scratch-cleanup', () => ({ cleanAgentScratch: mocks.cleanAgentScratch }));
vi.mock('./agent-worktree-removal', () => ({
  removeAgentWorktree: mocks.removeAgentWorktree,
  assertAgentFolderRemovalReady: mocks.assertAgentFolderRemovalReady,
}));
vi.mock('./clubhouse-delivered-files', () => ({
  readDeliveredFiles: vi.fn(async () => new Map()),
  witnessWorktree: mocks.witnessWorktree,
}));
vi.mock('./delete-review-guard', async original => ({
  ...await original<typeof import('./delete-review-guard')>(),
  hasDeleteReview: mocks.hasDeleteReview,
  assertDeleteReview: mocks.assertDeleteReview,
  noteDeleteReviewEffect: mocks.noteDeleteReviewEffect,
  assertDeleteReviewRecords: mocks.assertDeleteReviewRecords,
  noteDeleteReviewProgress: mocks.noteDeleteReviewProgress,
}));
vi.mock('./grant-requests', () => ({
  dropGrantRequestsFor: mocks.dropGrantRequestsFor,
}));
vi.mock('./helper-evals-capture', () => ({
  captureHelperUsage: mocks.captureHelperUsage,
}));
vi.mock('./helper-evals-store', () => ({
  captureHelperEval: mocks.captureHelperEval,
}));
vi.mock('./log-failure', () => ({
  logFailure: mocks.logFailure,
}));
vi.mock('./managed-agents/delivery-records', () => ({
  forgetDelivery: mocks.forgetDelivery,
}));
vi.mock('./helper-index', () => ({
  listHelpersEverywhere: mocks.listHelpersEverywhere,
}));

import { AgentNotFoundError } from './agent-errors';
import { agentFolderKind } from './agent-folder-review';
import {
  disposeHelper,
  getDisposeChecks,
  helperCreationBlock,
  listHelpers,
  resolveHelpersForDelete,
  takeDisposedRows,
} from './agent-helper-dispose';

const PROJECT = path.resolve('/projects/main');
const OTHER_PROJECT = path.resolve('/projects/other');
const WT_1 = path.join(PROJECT, '.clubhouse', 'agents', 'h1');
const WT_2 = path.join(PROJECT, '.clubhouse', 'agents', 'h2');

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'h1',
    name: 'Helper 1',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00Z',
    branch: 'h1/standby',
    worktreePath: WT_1,
    parentAgentId: 'parent-1',
    ...overrides,
  };
}

function makeWitness(real = WT_1): WorktreeWitness {
  return { real, file: `${real}.receipt.json`, identity: 'v2:1:2:0:dir:1:3' };
}

function makeEntry(agents: DurableAgentConfig[]) {
  return { agents, agentsById: new Map(agents.map((a) => [a.id, a])) };
}

const SCRATCH = { agentId: 'h1', dir: path.resolve('/scratch/h1'), dev: 1n, ino: 2n };
const CLEAN_CHECKS: HelperDisposeChecks = { dirty: 0, unpushed: 0, unmerged: 0 };

beforeEach(() => {
  mocks.getDurableConfig.mockResolvedValue(null);
  mocks.peekDurableConfigs.mockResolvedValue([]);
  mocks.peekDurableConfigsComplete.mockResolvedValue({ agents: [], complete: true });
  mocks.cloneAgents.mockImplementation((agents) => agents.map((a) => structuredClone(a)));
  mocks.flushAgentConfig.mockResolvedValue(undefined);
  mocks.readAgents.mockResolvedValue([]);
  mocks.readAgentsEntry.mockImplementation(async (p) => makeEntry(await mocks.readAgents(p)));
  mocks.writeAgents.mockResolvedValue(undefined);
  mocks.isDurableCreationActive.mockReturnValue(false);
  mocks.stopDurableCreation.mockResolvedValue(undefined);
  mocks.afterDeletion.mockResolvedValue(undefined);
  mocks.helpersEnded.mockImplementation(() => undefined);
  mocks.releaseForeignHelpersOf.mockResolvedValue(undefined);
  mocks.releaseHelpersOf.mockImplementation((agents, deletedId, released) =>
    agents.map((a) => {
      if (a.parentAgentId === deletedId && !a.parentProjectPath && !a.disposedAt) {
        released?.push(a.id);
        const copy = { ...a };
        delete copy.parentAgentId;
        return copy;
      }
      return a;
    }),
  );
  mocks.branchesDisposedWith.mockImplementation(async (a) => (a.branch ? [a.branch] : []));
  mocks.removeScratchWorktrees.mockResolvedValue(undefined);
  mocks.workLostWith.mockResolvedValue(CLEAN_CHECKS);
  mocks.removeAgentWorktree.mockResolvedValue({ status: 'removed' });
  mocks.assertAgentFolderRemovalReady.mockResolvedValue(undefined);
  mocks.witnessWorktree.mockImplementation(async (wt) => makeWitness(wt));
  mocks.assertDeleteReview.mockResolvedValue(undefined);
  mocks.hasDeleteReview.mockReturnValue(false);
  mocks.noteDeleteReviewEffect.mockImplementation(() => undefined);
  mocks.dropGrantRequestsFor.mockImplementation(() => undefined);
  mocks.captureHelperUsage.mockImplementation(() => undefined);
  mocks.captureHelperEval.mockImplementation((fn) => fn({ dispose: mocks.evalStoreDispose }));
  mocks.forgetDelivery.mockImplementation(() => undefined);
  mocks.listHelpersEverywhere.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('takeDisposedRows', () => {
  it('returns empty without reading or saving when initial config snapshot is incomplete', async () => {
    mocks.peekDurableConfigsComplete.mockResolvedValue({ agents: [], complete: false });
    const save = vi.fn(async () => undefined);

    expect(await takeDisposedRows(PROJECT, new Set(['d1']), save)).toEqual([]);
    expect(mocks.readAgents).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();
  });

  it('returns empty without saving when no requested ids are disposed agents', async () => {
    const live = makeAgent({ id: 'live-1' });
    const otherDisposed = makeAgent({ id: 'd2', disposedAt: '2026-01-02T00:00:00Z' });
    mocks.readAgents.mockResolvedValue([live, otherDisposed]);
    const save = vi.fn(async () => undefined);

    expect(await takeDisposedRows(PROJECT, new Set(['live-1']), save)).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();
  });

  it('returns empty without saving when second completeness check fails', async () => {
    const disposed = makeAgent({ id: 'd1', disposedAt: '2026-01-02T00:00:00Z' });
    mocks.peekDurableConfigsComplete
      .mockResolvedValueOnce({ agents: [disposed], complete: true })
      .mockResolvedValueOnce({ agents: [disposed], complete: false });
    mocks.readAgents.mockResolvedValue([disposed]);
    const save = vi.fn(async () => undefined);

    expect(await takeDisposedRows(PROJECT, new Set(['d1']), save)).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();
  });

  it('awaits save and flushAgentConfig in order, removes unchanged saved disposed rows, and keeps modified/live/unrequested rows', async () => {
    const d1 = makeAgent({ id: 'd1', name: 'Disposed 1', disposedAt: '2026-01-02T00:00:00Z' });
    const d2 = makeAgent({ id: 'd2', name: 'Disposed 2', disposedAt: '2026-01-02T00:00:00Z' });
    const dOther = makeAgent({ id: 'd-other', disposedAt: '2026-01-02T00:00:00Z' });
    const live = makeAgent({ id: 'live-1' });

    const d2Changed = { ...d2, name: 'Disposed 2 Updated' };
    mocks.readAgents
      .mockResolvedValueOnce([d1, d2, dOther, live])
      .mockResolvedValueOnce([d1, d2Changed, dOther, live]);

    let resolveSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { resolveSave = resolve; });
    let resolveFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => { resolveFlush = resolve; });

    const order: string[] = [];
    const save = vi.fn(async (rows: DurableAgentConfig[]) => {
      order.push('save:start');
      expect(rows.map((r) => r.id)).toEqual(['d1', 'd2']);
      await saveGate;
      order.push('save:done');
    });
    mocks.writeAgents.mockImplementation(async () => { order.push('writeAgents'); });
    mocks.flushAgentConfig.mockImplementation(async () => {
      order.push('flush:start');
      await flushGate;
      order.push('flush:done');
    });

    let settled = false;
    const pending = takeDisposedRows(PROJECT, new Set(['d1', 'd2', 'live-1']), save).then((res) => {
      settled = true;
      return res;
    });

    // Must not re-read or write agents.json until save finishes.
    await vi.waitFor(() => { expect(save).toHaveBeenCalledTimes(1); });
    expect(mocks.writeAgents).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    resolveSave();
    await vi.waitFor(() => { expect(mocks.flushAgentConfig).toHaveBeenCalledTimes(1); });
    // Must not resolve takeDisposedRows until flushAgentConfig settles.
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveFlush();
    const taken = await pending;

    expect(taken).toEqual(['d1']);
    expect(order).toEqual(['save:start', 'save:done', 'writeAgents', 'flush:start', 'flush:done']);
    expect(mocks.writeAgents).toHaveBeenCalledWith(PROJECT, [d2Changed, dOther, live]);
    expect(mocks.flushAgentConfig).toHaveBeenCalledWith(PROJECT);
  });

  it('aborts without writing or flushing when archive save rejects', async () => {
    const d1 = makeAgent({ id: 'd1', disposedAt: '2026-01-02T00:00:00Z' });
    mocks.readAgents.mockResolvedValue([d1]);
    const save = vi.fn(async () => { throw new Error('archive disk full'); });

    await expect(takeDisposedRows(PROJECT, new Set(['d1']), save)).rejects.toThrow('archive disk full');
    expect(mocks.writeAgents).not.toHaveBeenCalled();
    expect(mocks.flushAgentConfig).not.toHaveBeenCalled();
  });

  it('skips writeAgents and flushAgentConfig when every saved row changed during save', async () => {
    const d1 = makeAgent({ id: 'd1', name: 'Before', disposedAt: '2026-01-02T00:00:00Z' });
    const d1After = { ...d1, name: 'After' };
    mocks.readAgents
      .mockResolvedValueOnce([d1])
      .mockResolvedValueOnce([d1After]);
    const save = vi.fn(async () => undefined);

    expect(await takeDisposedRows(PROJECT, new Set(['d1']), save)).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(mocks.writeAgents).not.toHaveBeenCalled();
    expect(mocks.flushAgentConfig).not.toHaveBeenCalled();
  });
});

describe('listHelpers', () => {
  it('lists direct live local helpers by default and includes disposed only when requested', async () => {
    const hLive = makeAgent({ id: 'h-live', parentAgentId: 'p1' });
    const hDisposed = makeAgent({ id: 'h-disposed', parentAgentId: 'p1', disposedAt: '2026-01-02T00:00:00Z' });
    const hForeign = makeAgent({ id: 'h-foreign', parentAgentId: 'p1', parentProjectPath: OTHER_PROJECT });
    const hGrandchild = makeAgent({ id: 'h-grand', parentAgentId: 'h-live' });
    const unrelated = makeAgent({ id: 'other', parentAgentId: 'p2' });
    mocks.peekDurableConfigs.mockResolvedValue([hLive, hDisposed, hForeign, hGrandchild, unrelated]);

    expect((await listHelpers(PROJECT, 'p1')).map((a) => a.id)).toEqual(['h-live']);
    expect((await listHelpers(PROJECT, 'p1', { includeDisposed: true })).map((a) => a.id)).toEqual(['h-live', 'h-disposed']);
  });

  it('lists live descendants nearest-first recursively, excludes disposed even with includeDisposed, and terminates on cycles', async () => {
    const childA = makeAgent({ id: 'a', parentAgentId: 'root' });
    const childDisposed = makeAgent({ id: 'b-disposed', parentAgentId: 'root', disposedAt: '2026-01-02T00:00:00Z' });
    const grandUnderA = makeAgent({ id: 'a1', parentAgentId: 'a' });
    const grandUnderDisposed = makeAgent({ id: 'b1', parentAgentId: 'b-disposed' });
    const foreignUnderA = makeAgent({ id: 'f1', parentAgentId: 'a', parentProjectPath: OTHER_PROJECT });
    // Cycle: c1 -> c2 -> c1, rooted at a
    const cyc1 = makeAgent({ id: 'c1', parentAgentId: 'a' });
    const cyc2 = makeAgent({ id: 'c2', parentAgentId: 'c1' });
    const backToRoot = makeAgent({ id: 'root', parentAgentId: 'c2' });
    mocks.peekDurableConfigs.mockResolvedValue([
      backToRoot, childA, childDisposed, grandUnderA, grandUnderDisposed, foreignUnderA, cyc1, cyc2,
    ]);

    const recursive = await listHelpers(PROJECT, 'root', { recursive: true, includeDisposed: true });
    expect(recursive.map((a) => a.id)).toEqual(['a', 'a1', 'c1', 'b1', 'c2']);
  });
});

describe('helperCreationBlock', () => {
  it('blocks only when creation.state is creating and creation is not active in this process', () => {
    const creating = makeAgent({ id: 'h1', creation: { state: 'creating', startedAt: '2026-01-01T00:00:00Z' } });
    const failed = makeAgent({ id: 'h2', creation: { state: 'failed', startedAt: '2026-01-01T00:00:00Z' } });
    const plain = makeAgent({ id: 'h3' });

    mocks.isDurableCreationActive.mockReturnValue(false);
    expect(helperCreationBlock(creating)).toBe('it is still being created in another Clubhouse window');
    expect(helperCreationBlock(failed)).toBeNull();
    expect(helperCreationBlock(plain)).toBeNull();

    mocks.isDurableCreationActive.mockReturnValue(true);
    expect(helperCreationBlock(creating)).toBeNull();
  });
});

describe('getDisposeChecks', () => {
  it('fails closed when agent is missing or being created in another window', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([]);
    expect(await getDisposeChecks(PROJECT, 'missing')).toEqual({
      dirty: 0, unpushed: 0, unmerged: null, error: 'agent not found',
    });

    const creating = makeAgent({ id: 'h1', creation: { state: 'creating' } as DurableAgentConfig['creation'] });
    mocks.peekDurableConfigs.mockResolvedValue([creating]);
    mocks.isDurableCreationActive.mockReturnValue(false);
    expect(await getDisposeChecks(PROJECT, 'h1')).toEqual({
      dirty: 0, unpushed: 0, unmerged: null, error: 'it is still being created in another Clubhouse window',
    });
    expect(mocks.workLostWith).not.toHaveBeenCalled();
  });

  it('returns zeroed clean checks without calling workLostWith for disposed or locally-creating helpers', async () => {
    const disposed = makeAgent({ id: 'd1', disposedAt: '2026-01-02T00:00:00Z' });
    const activeCreating = makeAgent({ id: 'c1', creation: { state: 'creating' } as DurableAgentConfig['creation'] });
    mocks.peekDurableConfigs.mockResolvedValue([disposed, activeCreating]);
    mocks.isDurableCreationActive.mockImplementation((id) => id === 'c1');

    expect(await getDisposeChecks(PROJECT, 'd1')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    expect(await getDisposeChecks(PROJECT, 'c1')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    expect(mocks.workLostWith).not.toHaveBeenCalled();
  });

  it('passes same-project parent branch and alsoDisposed to workLostWith, and omits parent branch for foreign helpers', async () => {
    const parent = makeAgent({ id: 'parent-1', parentAgentId: undefined, branch: 'parent/standby' });
    const localHelper = makeAgent({ id: 'h-local', parentAgentId: 'parent-1' });
    const foreignHelper = makeAgent({ id: 'h-foreign', parentAgentId: 'parent-1', parentProjectPath: OTHER_PROJECT });
    const rootAgent = makeAgent({ id: 'standalone', parentAgentId: undefined });
    mocks.peekDurableConfigs.mockResolvedValue([parent, localHelper, foreignHelper, rootAgent]);
    mocks.workLostWith.mockResolvedValue({ dirty: 1, unpushed: 2, unmerged: 3 });

    const res = await getDisposeChecks(PROJECT, 'h-local', { alsoDisposed: ['sibling/standby'] });
    expect(res).toEqual({ dirty: 1, unpushed: 2, unmerged: 3 });
    expect(mocks.workLostWith).toHaveBeenCalledWith(PROJECT, localHelper, 'parent/standby', ['sibling/standby']);

    await getDisposeChecks(PROJECT, 'h-foreign');
    expect(mocks.workLostWith).toHaveBeenCalledWith(PROJECT, foreignHelper, undefined, []);

    await getDisposeChecks(PROJECT, 'standalone');
    expect(mocks.workLostWith).toHaveBeenCalledWith(PROJECT, rootAgent, undefined, []);
  });

  it('asks whether a missing folder can be removed, keeping the counts when it cannot', async () => {
    const agent = makeAgent();
    const counts: HelperDisposeChecks = { dirty: 1, unpushed: 2, unmerged: 3 };
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.workLostWith.mockResolvedValue(counts);
    vi.mocked(agentFolderKind).mockResolvedValueOnce('missing');
    mocks.assertAgentFolderRemovalReady.mockRejectedValueOnce(new Error('Fixed refusal.'));

    expect(await getDisposeChecks(PROJECT, 'h1', { alsoDeleted: ['sibling/standby'] }))
      .toEqual({ ...counts, error: 'Fixed refusal.' });
    expect(mocks.assertAgentFolderRemovalReady).toHaveBeenCalledWith(PROJECT, agent, ['sibling/standby']);
  });

  it('leaves present folders and checks that already failed to the loss checks', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    expect(await getDisposeChecks(PROJECT, 'h1')).toEqual(CLEAN_CHECKS);

    mocks.workLostWith.mockResolvedValue({ ...CLEAN_CHECKS, error: 'interrupted' });
    expect(await getDisposeChecks(PROJECT, 'h1')).toEqual({ ...CLEAN_CHECKS, error: 'interrupted' });
    expect(mocks.assertAgentFolderRemovalReady).not.toHaveBeenCalled();
  });

  it('fails closed when workLostWith throws', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.workLostWith.mockRejectedValue(new Error('git status failed in /private/other-user/repository'));

    expect(await getDisposeChecks(PROJECT, 'h1')).toEqual({
      dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse couldn't check the helper folder or its Git history",
    });
  });
});

describe('cascade over a missing folder that cannot be removed', () => {
  it.each([false, true])('blocks every helper before any effect (force: %s)', async force => {
    const parent = makeAgent({ id: 'parent-1', parentAgentId: undefined, worktreePath: undefined });
    const clean = makeAgent({ id: 'h1', name: 'Clean' });
    const stale = makeAgent({ id: 'h2', name: 'Stale', branch: 'h2/standby', worktreePath: WT_2 });
    const reused = makeAgent({ id: 'h3', name: 'Reused', branch: 'shared/work', branchOwned: false });
    mocks.peekDurableConfigs.mockResolvedValue([parent, clean, stale, reused]);
    mocks.listHelpersEverywhere.mockResolvedValue([clean, stale, reused].map((config) => ({ projectPath: PROJECT, config })));
    vi.mocked(agentFolderKind).mockImplementation(async (_project, agent) => (agent.id === 'h2' ? 'missing' : 'git'));
    mocks.assertAgentFolderRemovalReady.mockRejectedValue(new Error('Fixed refusal.'));

    const result = await resolveHelpersForDelete(PROJECT, 'parent-1', 'dispose', { force });

    expect(result).toMatchObject({ ok: false, blocked: [{ agentId: 'h2', checks: { error: 'Fixed refusal.' } }] });
    // A reused branch is never deleted, so it is not treated as gone.
    expect(mocks.assertAgentFolderRemovalReady).toHaveBeenCalledWith(PROJECT, stale, ['h1/standby', 'h2/standby']);
    expect(mocks.stopDurableCreation).not.toHaveBeenCalled();
    expect(mocks.removeScratchWorktrees).not.toHaveBeenCalled();
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();
  });
});

describe('disposeHelper', () => {
  it('rejects missing agent, wrong expectedParentId, and short-circuits already disposed helpers', async () => {
    mocks.readAgents.mockResolvedValue([]);
    expect(await disposeHelper(PROJECT, 'h1')).toEqual({ ok: false, message: 'Agent not found' });

    const h1 = makeAgent({ id: 'h1', name: 'Alpha', parentAgentId: 'parent-2' });
    mocks.readAgents.mockResolvedValue([h1]);
    expect(await disposeHelper(PROJECT, 'h1', { expectedParentId: 'parent-1' })).toEqual({
      ok: false, message: 'Alpha is no longer a helper of this agent',
    });

    const disposed = makeAgent({ id: 'h1', disposedAt: '2026-01-02T00:00:00Z' });
    mocks.readAgents.mockResolvedValue([disposed]);
    expect(await disposeHelper(PROJECT, 'h1', { expectedParentId: 'parent-1' })).toEqual({
      ok: true, message: 'Already deleted',
    });
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
  });

  it('fails closed when witnessWorktree throws before checks', async () => {
    mocks.readAgents.mockResolvedValue([makeAgent({ name: 'Alpha' })]);
    mocks.witnessWorktree.mockRejectedValue(new Error('EACCES /private/other-user/notes'));

    const res = await disposeHelper(PROJECT, 'h1');
    expect(res).toEqual({
      ok: false,
      message: "Alpha wasn't deleted (Clubhouse cannot read the folder to verify this helper’s files)",
      checks: { dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse cannot read the folder to verify this helper’s files" },
    });
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('blocks disposal on check errors even with force=true', async () => {
    const agent = makeAgent({ name: 'Alpha' });
    mocks.readAgents.mockResolvedValue([agent]);
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.workLostWith.mockRejectedValue(new Error('corrupt index'));

    const res = await disposeHelper(PROJECT, 'h1', { force: true });
    expect(res).toEqual({
      ok: false,
      message: "Alpha wasn't deleted (Clubhouse couldn't check the helper folder or its Git history)",
      checks: { dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse couldn't check the helper folder or its Git history" },
    });
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    expect(mocks.evalStoreDispose).not.toHaveBeenCalled();
  });

  it('holds a plain helper with unverified files when either it or its parent is force-disposed', async () => {
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plain-helper-dispose-')));
    try {
      const worktreePath = path.join(project, '.clubhouse', 'agents', 'h1');
      fs.mkdirSync(worktreePath, { recursive: true });
      const files = { '.mcp.json': '{"custom":true}', 'user.txt': 'Keep this work' };
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(worktreePath, name), content);
      const agent = makeAgent({ branch: undefined, worktreePath });
      const parent = makeAgent({ id: 'parent-1', parentAgentId: undefined, worktreePath: undefined });
      mocks.readAgents.mockResolvedValue([parent, agent]);
      mocks.peekDurableConfigs.mockResolvedValue([parent, agent]);
      mocks.listHelpersEverywhere.mockResolvedValue([{ projectPath: project, config: agent }]);
      const actualFolderReview = await vi.importActual<typeof import('./agent-folder-review')>('./agent-folder-review');
      const actualLossChecks = await vi.importActual<typeof import('./agent-loss-checks')>('./agent-loss-checks');
      vi.mocked(agentFolderKind).mockImplementationOnce(actualFolderReview.agentFolderKind)
        .mockImplementationOnce(actualFolderReview.agentFolderKind)
        .mockImplementationOnce(actualFolderReview.agentFolderKind)
        .mockImplementationOnce(actualFolderReview.agentFolderKind);
      mocks.workLostWith.mockImplementation(actualLossChecks.workLostWith);

      const result = await disposeHelper(project, agent.id, { force: true });
      expect(result).toMatchObject({ ok: false, checks: { dirty: 2, unmerged: null } });
      const recovery = result.checks?.error;
      expect(recovery).toContain('".mcp.json"');
      expect(recovery).toContain('"user.txt"');
      expect(recovery).toContain('Move or back up');
      const cascade = await resolveHelpersForDelete(project, parent.id, 'dispose', { force: true });
      expect(cascade).toMatchObject({ ok: false, blocked: [{ agentId: agent.id, name: agent.name, checks: { error: recovery } }] });
      expect(mocks.stopDurableCreation).not.toHaveBeenCalled();
      expect(mocks.removeScratchWorktrees).not.toHaveBeenCalled();
      expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
      expect(mocks.writeAgents).not.toHaveBeenCalled();
      for (const [name, content] of Object.entries(files)) expect(fs.readFileSync(path.join(worktreePath, name), 'utf8')).toBe(content);
    } finally {
      removeTestTempDirSync(project);
    }
  });

  it('blocks disposal on work at risk without force and lists scratch worktree paths when present', async () => {
    const agent = makeAgent({ name: 'Alpha' });
    mocks.readAgents.mockResolvedValue([agent]);
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.workLostWith.mockResolvedValue({ dirty: 2, unpushed: 0, unmerged: 0 });

    const plainBlocked = await disposeHelper(PROJECT, 'h1');
    expect(plainBlocked).toEqual({
      ok: false,
      message: 'Alpha has work that deleting would lose',
      checks: { dirty: 2, unpushed: 0, unmerged: 0 },
    });

    const scratchChecks: HelperDisposeChecks = {
      dirty: 1,
      unpushed: 1,
      unmerged: 0,
      scratch: [
        { path: '/scratch/wt-a', dirty: 1, unpushed: 0 },
        { path: '/scratch/wt-b', dirty: 0, unpushed: 1 },
      ],
    };
    mocks.workLostWith.mockResolvedValue(scratchChecks);
    const scratchBlocked = await disposeHelper(PROJECT, 'h1');
    expect(scratchBlocked).toEqual({
      ok: false,
      message: 'Alpha has work that deleting would lose, including in /scratch/wt-a, /scratch/wt-b',
      checks: scratchChecks,
    });
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('retires access after disposal even if scratch cleanup loses approval', async () => {
    const agent = makeAgent({ id: 'h1', name: 'Alpha' });
    mocks.readAgents.mockResolvedValue([agent]);
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.removeScratchWorktrees.mockResolvedValueOnce(SCRATCH);
    mocks.cleanAgentScratch.mockRejectedValueOnce(new Error('approval expired'));
    const result = await disposeHelper(PROJECT, 'h1');
    expect(result).toMatchObject({ ok: false, message: 'approval expired' });
    expect(mocks.writeAgents).toHaveBeenCalledOnce();
    expect(agent.disposedAt).toEqual(expect.any(String));
    expect(mocks.dropGrantRequestsFor).toHaveBeenCalledWith('h1');
    expect(mocks.helpersEnded).toHaveBeenCalledWith(['h1']);
    expect(mocks.forgetDelivery).toHaveBeenCalledWith('h1');
    expect(mocks.afterDeletion).toHaveBeenCalledExactlyOnceWith('h1');
  });

  it('executes full disposal lifecycle in order and records forced=false when clean (even if force=true)', async () => {
    const order: string[] = [];
    const agent = makeAgent({ id: 'h1', name: 'Alpha' });
    const stored = [agent];
    mocks.readAgents.mockImplementation(async () => stored);
    mocks.peekDurableConfigs.mockResolvedValue(stored);
    mocks.assertDeleteReview.mockImplementation(async () => { order.push('assertDeleteReview'); });
    mocks.stopDurableCreation.mockImplementation(async () => { order.push('stopDurableCreation'); });
    mocks.removeScratchWorktrees.mockImplementation(async () => { order.push('removeScratchWorktrees'); return SCRATCH; });
    mocks.cleanAgentScratch.mockImplementation(async () => { order.push('cleanAgentScratch'); });
    mocks.removeAgentWorktree.mockImplementation(async () => { order.push('removeAgentWorktree'); return { status: 'removed' }; });
    mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
    mocks.writeAgents.mockImplementation(async (_p, list) => {
      order.push('writeAgents');
      expect(list[0].disposedAt).toEqual(expect.any(String));
      expect(list[0].worktreePath).toBeUndefined();
    });
    mocks.dropGrantRequestsFor.mockImplementation(() => { order.push('dropGrantRequestsFor'); });
    mocks.helpersEnded.mockImplementation(() => { order.push('helpersEnded'); });
    mocks.forgetDelivery.mockImplementation(() => { order.push('forgetDelivery'); });
    mocks.afterDeletion.mockImplementation(async () => { order.push('afterDeletion'); });
    mocks.evalStoreDispose.mockImplementation(() => { order.push('captureHelperEval'); });
    mocks.captureHelperUsage.mockImplementation(() => { order.push('captureHelperUsage'); });

    const witness = makeWitness(WT_1);
    mocks.witnessWorktree.mockResolvedValue(witness);

    const res = await disposeHelper(PROJECT, 'h1', { force: true, expectedParentId: 'parent-1' });

    expect(res).toEqual({ ok: true, message: 'Deleted', checks: CLEAN_CHECKS });
    expect(order).toEqual([
      'assertDeleteReview',
      'stopDurableCreation',
      'assertDeleteReview',
      'removeScratchWorktrees',
      'removeAgentWorktree',
      'noteDeleteReviewEffect',
      'writeAgents',
      'cleanAgentScratch',
      'dropGrantRequestsFor',
      'helpersEnded',
      'forgetDelivery',
      'afterDeletion',
      'captureHelperEval',
      'captureHelperUsage',
    ]);
    expect(mocks.assertDeleteReview).toHaveBeenNthCalledWith(1, PROJECT, 'h1');
    expect(mocks.assertDeleteReview).toHaveBeenNthCalledWith(2, PROJECT, 'h1');
    expect(mocks.stopDurableCreation).toHaveBeenCalledWith(PROJECT, 'h1');
    expect(mocks.removeScratchWorktrees).toHaveBeenCalledWith(PROJECT, agent);
    expect(mocks.cleanAgentScratch).toHaveBeenCalledWith(SCRATCH);
    expect(mocks.removeAgentWorktree).toHaveBeenCalledWith(PROJECT, agent, witness);
    expect(mocks.dropGrantRequestsFor).toHaveBeenCalledWith('h1');
    expect(mocks.helpersEnded).toHaveBeenCalledWith(['h1']);
    expect(mocks.forgetDelivery).toHaveBeenCalledWith('h1');
    expect(mocks.afterDeletion).toHaveBeenCalledWith('h1');
    // Clean helper disposed with force=true must still record forced=false.
    expect(mocks.evalStoreDispose).toHaveBeenCalledWith('h1', false, CLEAN_CHECKS);
    expect(mocks.captureHelperUsage).toHaveBeenCalledWith('h1', { final: true });
  });

  it('overrides work at risk when force=true and records forced=true in eval capture', async () => {
    const agent = makeAgent({ id: 'h1' });
    const dirtyChecks: HelperDisposeChecks = { dirty: 3, unpushed: 1, unmerged: 1 };
    mocks.readAgents.mockImplementation(async () => [agent]);
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.workLostWith.mockResolvedValue(dirtyChecks);

    const res = await disposeHelper(PROJECT, 'h1', { force: true });

    expect(res).toEqual({ ok: true, message: 'Deleted', checks: dirtyChecks });
    expect(mocks.evalStoreDispose).toHaveBeenCalledWith('h1', true, dirtyChecks);
  });

  it('skips witnessWorktree when agent has no worktreePath or is locally creating, and skips removeAgentWorktree only when worktreePath is absent', async () => {
    const noWt = makeAgent({ id: 'h-nowt', worktreePath: undefined });
    mocks.readAgents.mockImplementation(async () => [noWt]);
    mocks.peekDurableConfigs.mockResolvedValue([noWt]);

    expect((await disposeHelper(PROJECT, 'h-nowt')).ok).toBe(true);
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const creating = makeAgent({ id: 'h-creating', worktreePath: WT_1, creation: { state: 'creating' } as DurableAgentConfig['creation'] });
    mocks.isDurableCreationActive.mockReturnValue(true);
    mocks.readAgents.mockImplementation(async () => [creating]);
    mocks.peekDurableConfigs.mockResolvedValue([creating]);

    expect((await disposeHelper(PROJECT, 'h-creating')).ok).toBe(true);
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
    expect(mocks.removeAgentWorktree).toHaveBeenCalledWith(PROJECT, creating, undefined);
  });

  it('returns cleanly when stopDurableCreation removes or disposes the agent, or row disappears before re-read', async () => {
    const initial = makeAgent({ id: 'h1' });
    mocks.peekDurableConfigs.mockResolvedValue([initial]);
    mocks.readAgents
      .mockResolvedValueOnce([initial]) // disposeHelper initial read
      .mockResolvedValueOnce([]); // disposeAgent read after stopDurableCreation

    expect((await disposeHelper(PROJECT, 'h1')).ok).toBe(true);
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const disposedMidflight = makeAgent({ id: 'h1', disposedAt: '2026-01-02T00:00:00Z' });
    mocks.peekDurableConfigs.mockResolvedValue([initial]);
    mocks.readAgents
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([disposedMidflight]);

    expect((await disposeHelper(PROJECT, 'h1')).ok).toBe(true);
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.peekDurableConfigs.mockResolvedValue([initial]);
    mocks.readAgents
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([]); // disappeared on re-read after removeAgentWorktree

    expect((await disposeHelper(PROJECT, 'h1')).ok).toBe(true);
    expect(mocks.removeAgentWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.writeAgents).not.toHaveBeenCalled();
  });

  it('blocks inside disposeAgent if parent changed before worktree removal, or another window started creating', async () => {
    const before = makeAgent({ id: 'h1', name: 'Alpha', parentAgentId: 'parent-1' });
    const released = makeAgent({ id: 'h1', name: 'Alpha', parentAgentId: undefined });
    mocks.peekDurableConfigs.mockResolvedValue([before]);
    mocks.readAgents
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([released]);

    const parentChanged = await disposeHelper(PROJECT, 'h1', { expectedParentId: 'parent-1' });
    expect(parentChanged).toEqual({
      ok: false,
      message: 'Alpha is no longer a helper of this agent',
      checks: CLEAN_CHECKS,
    });
    expect('worktreeRemoved' in parentChanged).toBe(false);
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const foreignCreating = makeAgent({ id: 'h1', name: 'Alpha', creation: { state: 'creating' } as DurableAgentConfig['creation'] });
    mocks.peekDurableConfigs.mockResolvedValue([before]);
    mocks.readAgents
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([foreignCreating]);

    const creatingBlocked = await disposeHelper(PROJECT, 'h1');
    expect(creatingBlocked).toEqual({
      ok: false,
      message: "Alpha can't be deleted because it is still being created in another Clubhouse window",
      checks: CLEAN_CHECKS,
    });
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('leaves the cached record untouched if approval expired during folder removal', async () => {
    const helper = makeAgent({ id: 'h1', worktreePath: WT_1 });
    mocks.readAgents.mockResolvedValue([helper]);
    mocks.peekDurableConfigs.mockResolvedValue([helper]);
    mocks.noteDeleteReviewEffect.mockImplementation(() => { throw new Error('Approval expired'); });

    expect(await disposeHelper(PROJECT, helper.id)).toMatchObject({ ok: false, message: 'Approval expired' });

    expect(mocks.removeAgentWorktree).toHaveBeenCalled();
    expect(mocks.writeAgents).not.toHaveBeenCalled();
    expect(helper.disposedAt).toBeUndefined();
    expect(helper.worktreePath).toBe(WT_1);
  });

  it('clears worktreePath without setting disposedAt and reports worktreeRemoved=true when helper is released during git removal', async () => {
    const before = makeAgent({ id: 'h1', name: 'Alpha', parentAgentId: 'parent-1', worktreePath: WT_1 });
    mocks.removeScratchWorktrees.mockResolvedValue(SCRATCH);
    const releasedDuringGit = makeAgent({ id: 'h1', name: 'Alpha', parentAgentId: undefined, worktreePath: WT_1 });
    mocks.peekDurableConfigs.mockResolvedValue([before]);
    mocks.readAgents
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([releasedDuringGit]);

    const res = await disposeHelper(PROJECT, 'h1', { expectedParentId: 'parent-1' });

    expect(res).toEqual({
      ok: false,
      message: 'Alpha stopped being a helper of this agent while it was disposed; its worktree folder was already removed',
      checks: CLEAN_CHECKS,
      worktreeRemoved: true,
    });
    expect(releasedDuringGit.worktreePath).toBeUndefined();
    expect(releasedDuringGit.disposedAt).toBeUndefined();
    expect(mocks.cleanAgentScratch).not.toHaveBeenCalled();
    expect(mocks.writeAgents).toHaveBeenCalledWith(PROJECT, [releasedDuringGit]);
    expect(mocks.evalStoreDispose).not.toHaveBeenCalled();
    expect(mocks.captureHelperUsage).not.toHaveBeenCalled();
  });

  it('fails without removing worktree when first or second assertDeleteReview rejects, and omits worktreeRemoved on normal errors', async () => {
    const agent = makeAgent({ id: 'h1' });
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.readAgents.mockResolvedValue([agent]);
    mocks.assertDeleteReview.mockRejectedValueOnce(new Error('review gate 1'));

    const r1 = await disposeHelper(PROJECT, 'h1');
    expect(r1).toEqual({ ok: false, message: 'review gate 1', checks: CLEAN_CHECKS });
    expect('worktreeRemoved' in r1).toBe(false);
    expect(mocks.stopDurableCreation).not.toHaveBeenCalled();

    mocks.assertDeleteReview
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('review gate 2'));
    const r2 = await disposeHelper(PROJECT, 'h1');
    expect(r2).toEqual({ ok: false, message: 'review gate 2', checks: CLEAN_CHECKS });
    expect(mocks.removeScratchWorktrees).not.toHaveBeenCalled();
    expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
  });
});

describe('resolveHelpersForDelete', () => {
  it('returns Agent not found when orchestrator is absent among multiple agents', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([
      makeAgent({ id: 'other-1' }),
      makeAgent({ id: 'other-2' }),
    ]);
    expect(await resolveHelpersForDelete(PROJECT, 'missing', 'dispose')).toEqual({
      ok: false, message: 'Agent not found',
    });
  });

  describe('choice = keep', () => {
    const parent = makeAgent({ id: 'orch', parentAgentId: undefined });
    const h1 = makeAgent({ id: 'h1', parentAgentId: 'orch' });
    const h2 = makeAgent({ id: 'h2', parentAgentId: 'orch', parentProjectPath: PROJECT });

    it('returns No helpers when there are no helpers to keep', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent]);
      mocks.listHelpersEverywhere.mockResolvedValue([]);

      expect(await resolveHelpersForDelete(PROJECT, 'orch', 'keep')).toEqual({
        ok: true, message: 'No helpers', helperIds: [],
      });
    });

    it('supports dryRun without modifying records', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1]);
      mocks.listHelpersEverywhere.mockResolvedValue([{ projectPath: PROJECT, config: h1 }]);

      expect(await resolveHelpersForDelete(PROJECT, 'orch', 'keep', { dryRun: true })).toEqual({
        ok: true, message: 'Would keep 1 helper(s)', helperIds: ['h1'],
      });
      expect(mocks.getDurableConfig).not.toHaveBeenCalled();
      expect(mocks.writeAgents).not.toHaveBeenCalled();
      expect(mocks.releaseForeignHelpersOf).not.toHaveBeenCalled();
    });

    it('throws AgentNotFoundError if getDurableConfig(forLaunch: true) returns null during keep', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1]);
      mocks.listHelpersEverywhere.mockResolvedValue([{ projectPath: PROJECT, config: h1 }]);
      mocks.getDurableConfig.mockResolvedValue(null);

      await expect(resolveHelpersForDelete(PROJECT, 'orch', 'keep')).rejects.toBeInstanceOf(AgentNotFoundError);
      expect(mocks.getDurableConfig).toHaveBeenCalledWith(PROJECT, 'orch', { forLaunch: true });
      expect(mocks.writeAgents).not.toHaveBeenCalled();
    });

    it('checks the actual list again before releasing any local helper added after review', async () => {
      const late = makeAgent({ id: 'late', parentAgentId: 'orch' });
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1]);
      mocks.listHelpersEverywhere.mockResolvedValue([{ projectPath: PROJECT, config: h1 }]);
      mocks.getDurableConfig.mockResolvedValue(parent);
      mocks.readAgents.mockResolvedValue([parent, h1, late]);
      mocks.assertDeleteReviewRecords.mockImplementationOnce((_project, _rows, changes) => {
        if (changes.release?.includes(late.id)) throw new Error('helper not approved');
      });
      await expect(resolveHelpersForDelete(PROJECT, 'orch', 'keep')).rejects.toThrow('helper not approved');
      expect(mocks.writeAgents).not.toHaveBeenCalled();
      expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
      expect(mocks.releaseForeignHelpersOf).not.toHaveBeenCalled();
      expect(late.parentAgentId).toBe('orch');
    });

    it('releases local and foreign helpers in order, persists unlinked helper rows while preserving others, and notifies review effect and helpersEnded', async () => {
      const order: string[] = [];
      const unrelated = makeAgent({ id: 'other-h', parentAgentId: 'other-parent' });
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1, unrelated]);
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1 },
        { projectPath: OTHER_PROJECT, config: h2 },
      ]);
      mocks.getDurableConfig.mockResolvedValue(parent);
      mocks.readAgents.mockResolvedValue([parent, h1, unrelated]);
      mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
      let writtenAgents: DurableAgentConfig[] | undefined;
      mocks.writeAgents.mockImplementation(async (_p, list) => {
        order.push('writeAgents');
        writtenAgents = list;
      });
      mocks.helpersEnded.mockImplementation(() => { order.push('helpersEnded'); });
      mocks.releaseForeignHelpersOf.mockImplementation(async () => { order.push('releaseForeignHelpersOf'); });

      const res = await resolveHelpersForDelete(PROJECT, 'orch', 'keep');

      expect(res).toEqual({ ok: true, message: 'Kept 2 helper(s)', helperIds: ['h1', 'h2'] });
      expect(order).toEqual(['noteDeleteReviewEffect', 'writeAgents', 'helpersEnded', 'releaseForeignHelpersOf']);
      expect(mocks.assertDeleteReviewRecords).toHaveBeenCalledWith(PROJECT, [parent, h1, unrelated], { remove: 'orch', release: ['h1'] });
      expect(mocks.noteDeleteReviewProgress).toHaveBeenCalledWith('released');
      expect(writtenAgents).toHaveLength(3);
      expect(writtenAgents![0]).toEqual(parent);
      expect(writtenAgents![1].id).toBe('h1');
      expect(writtenAgents![1].parentAgentId).toBeUndefined();
      expect(writtenAgents![2]).toEqual(unrelated);
      expect(mocks.helpersEnded).toHaveBeenCalledWith(['h1']);
      expect(mocks.releaseForeignHelpersOf).toHaveBeenCalledWith(PROJECT, 'orch');
    });
  });

  describe('choice = dispose', () => {
    const parent = makeAgent({ id: 'orch', parentAgentId: undefined });
    const h1 = makeAgent({ id: 'h1', name: 'Helper 1', parentAgentId: 'orch', branch: 'h1/standby', worktreePath: WT_1 });
    const h2 = makeAgent({ id: 'h2', name: 'Helper 2', parentAgentId: 'orch', branch: 'h2/standby', worktreePath: WT_2 });
    const hForeign = makeAgent({
      id: 'hf', name: 'Foreign Helper', parentAgentId: 'orch', parentProjectPath: PROJECT,
      branch: 'hf/standby', worktreePath: path.join(OTHER_PROJECT, '.clubhouse', 'agents', 'hf'),
    });

    it('returns No helpers when recursive helper list is empty', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent]);
      mocks.listHelpersEverywhere.mockResolvedValue([]);

      expect(await resolveHelpersForDelete(PROJECT, 'orch', 'dispose')).toEqual({
        ok: true, message: 'No helpers', helperIds: [],
      });
      expect(mocks.listHelpersEverywhere).toHaveBeenCalledWith(PROJECT, 'orch', { recursive: true });
    });

    it('scopes alsoDisposed branches per project and supports dryRun', async () => {
      mocks.peekDurableConfigs.mockImplementation(async (p) => (p === PROJECT ? [parent, h1, h2] : [hForeign]));
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1 },
        { projectPath: PROJECT, config: h2 },
        { projectPath: OTHER_PROJECT, config: hForeign },
      ]);

      const res = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose', { dryRun: true });
      expect(res).toEqual({ ok: true, message: 'Would delete 3 helper(s)', helperIds: ['h1', 'h2', 'hf'] });

      expect(mocks.workLostWith).toHaveBeenCalledWith(PROJECT, h1, parent.branch, ['h1/standby', 'h2/standby']);
      expect(mocks.workLostWith).toHaveBeenCalledWith(PROJECT, h2, parent.branch, ['h1/standby', 'h2/standby']);
      expect(mocks.workLostWith).toHaveBeenCalledWith(OTHER_PROJECT, hForeign, undefined, ['hf/standby']);
      expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    });

    it('blocks with singular and plural messages when helpers have work at risk without force', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1, h2]);
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1 },
        { projectPath: PROJECT, config: h2 },
      ]);
      mocks.workLostWith.mockImplementation(async (_p, a) =>
        a.id === 'h1' ? { dirty: 1, unpushed: 0, unmerged: 0 } : CLEAN_CHECKS,
      );

      const oneBlocked = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose');
      expect(oneBlocked).toEqual({
        ok: false,
        message: 'Helper 1 has work that deleting would lose, or couldn\'t be checked',
        blocked: [{ agentId: 'h1', name: 'Helper 1', checks: { dirty: 1, unpushed: 0, unmerged: 0 } }],
      });

      mocks.workLostWith.mockResolvedValue({ dirty: 0, unpushed: 1, unmerged: 1 });
      const twoBlocked = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose');
      expect(twoBlocked).toEqual({
        ok: false,
        message: '2 helpers have work that deleting would lose, or couldn\'t be checked',
        blocked: [
          { agentId: 'h1', name: 'Helper 1', checks: { dirty: 0, unpushed: 1, unmerged: 1 } },
          { agentId: 'h2', name: 'Helper 2', checks: { dirty: 0, unpushed: 1, unmerged: 1 } },
        ],
      });
      expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    });

    it('blocks even with force=true when checks fail via branchesDisposedWith or witnessWorktree (singular and plural)', async () => {
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1, h2]);
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1 },
        { projectPath: PROJECT, config: h2 },
      ]);
      mocks.branchesDisposedWith.mockImplementation(async (a) => {
        if (a.id === 'h1') throw new Error('branch read error');
        return [a.branch!];
      });
      mocks.workLostWith.mockResolvedValue({ dirty: 2, unpushed: 0, unmerged: 0 });

      const oneUnchecked = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose', { force: true });
      expect(oneUnchecked).toEqual({
        ok: false,
        message: "Helper 1 couldn't be checked (Clubhouse couldn't check the helper folder or its Git history), so it can't be deleted, even with force",
        blocked: [{
          agentId: 'h1',
          name: 'Helper 1',
          checks: { dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse couldn't check the helper folder or its Git history" },
        }],
      });

      // Now both fail (one via branchesDisposedWith, one via witnessWorktree)
      mocks.witnessWorktree.mockImplementation(async (wt) => {
        if (wt === WT_2) throw new Error('witness failed');
        return makeWitness(wt);
      });
      const twoUnchecked = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose', { force: true });
      expect(twoUnchecked).toEqual({
        ok: false,
        message: "2 helpers couldn't be checked, so they can't be deleted, even with force",
        blocked: [
          { agentId: 'h1', name: 'Helper 1', checks: { dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse couldn't check the helper folder or its Git history" } },
          { agentId: 'h2', name: 'Helper 2', checks: { dirty: 0, unpushed: 0, unmerged: null, error: "Clubhouse cannot read the folder to verify this helper’s files" } },
        ],
      });
      expect(mocks.removeAgentWorktree).not.toHaveBeenCalled();
    });

    it('disposes all helpers across projects, passes witnesses, and records forced flag accurately', async () => {
      const h1Copy = { ...h1 };
      const hfCopy = { ...hForeign };
      mocks.peekDurableConfigs.mockImplementation(async (p) => (p === PROJECT ? [parent, h1Copy] : [hfCopy]));
      mocks.readAgents.mockImplementation(async (p) => (p === PROJECT ? [parent, h1Copy] : [hfCopy]));
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1Copy },
        { projectPath: OTHER_PROJECT, config: hfCopy },
      ]);
      const dirtyChecks: HelperDisposeChecks = { dirty: 1, unpushed: 0, unmerged: 0 };
      mocks.workLostWith.mockImplementation(async (_p, a) => (a.id === 'h1' ? dirtyChecks : CLEAN_CHECKS));

      const res = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose', { force: true });

      expect(res).toEqual({
        ok: true,
        message: 'Deleted 2 helper(s)',
        helperIds: ['h1', 'hf'],
        disposedAgents: [
          { projectPath: PROJECT, agentId: 'h1' },
          { projectPath: OTHER_PROJECT, agentId: 'hf' },
        ],
      });
      expect(mocks.evalStoreDispose).toHaveBeenCalledWith('h1', true, dirtyChecks);
      expect(mocks.evalStoreDispose).toHaveBeenCalledWith('hf', false, CLEAN_CHECKS);
      expect(mocks.captureHelperUsage).toHaveBeenCalledWith('h1', { final: true });
      expect(mocks.captureHelperUsage).toHaveBeenCalledWith('hf', { final: true });
      expect(mocks.removeAgentWorktree).toHaveBeenCalledWith(PROJECT, h1Copy, makeWitness(WT_1));
      expect(mocks.removeAgentWorktree).toHaveBeenCalledWith(OTHER_PROJECT, hfCopy, makeWitness(hForeign.worktreePath!));
    });

    it('ends a reviewed cascade on an unexpected error without echoing it or logging raw text', async () => {
      const agents = [parent, { ...h1 }, { ...h2 }];
      mocks.hasDeleteReview.mockReturnValue(true);
      mocks.peekDurableConfigs.mockResolvedValue(agents);
      mocks.readAgents.mockResolvedValue(agents);
      mocks.listHelpersEverywhere.mockResolvedValue(agents.slice(1).map(config => ({ projectPath: PROJECT, config })));
      mocks.removeAgentWorktree.mockRejectedValueOnce(new Error('driver failed at /private/worktree'));
      const result = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose');
      expect(result).toMatchObject({
        ok: false, failed: [{ agentId: 'h1', reason: expect.stringContaining('Check its status and files') }],
      });
      expect(JSON.stringify(result)).not.toContain('/private/');
      expect(mocks.logFailure).not.toHaveBeenCalled();
      expect(mocks.removeAgentWorktree).toHaveBeenCalledOnce();
      expect(mocks.writeAgents).not.toHaveBeenCalled();
    });

    it('continues on partial failure and reports succeeded and failed helpers', async () => {
      const h1Copy = { ...h1 };
      const h2Copy = { ...h2 };
      mocks.peekDurableConfigs.mockResolvedValue([parent, h1Copy, h2Copy]);
      mocks.readAgents.mockImplementation(async () => [parent, h1Copy, h2Copy]);
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: PROJECT, config: h1Copy },
        { projectPath: PROJECT, config: h2Copy },
      ]);
      mocks.removeAgentWorktree.mockImplementation(async (_p, a) => {
        if (a.id === 'h1') throw new Error('EBUSY locked');
        return { status: 'removed' };
      });

      const res = await resolveHelpersForDelete(PROJECT, 'orch', 'dispose');

      expect(res).toEqual({
        ok: false,
        message: 'Deleted 1 of 2 helpers',
        helperIds: ['h2'],
        disposedAgents: [{ projectPath: PROJECT, agentId: 'h2' }],
        failed: [{ agentId: 'h1', name: 'Helper 1', reason: 'EBUSY locked' }],
      });
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:agent-config',
        'Failed to dispose a helper',
        expect.any(Error),
        { agentId: 'h1', parentId: 'orch', helperProject: PROJECT },
        'error',
      );
      expect(mocks.evalStoreDispose).toHaveBeenCalledTimes(1);
      expect(mocks.evalStoreDispose).toHaveBeenCalledWith('h2', false, CLEAN_CHECKS);
    });
  });
});
