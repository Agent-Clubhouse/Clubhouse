import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRegistration } from '../agent-registry';
import { logFailure } from '../log-failure';
import { deferred } from '../timing';
import * as git from './checkpoints';
import {
  applyCheckpointOperation, captureBeforePrompt, clearCheckpointCaches, getChanges,
  handleChatEventForCheckpoints as handle, isRevertRunning, listTurns, readCheckpointOperation,
  revertTurn, undoRevert, whenCheckpointsIdle as idle,
} from './checkpoint-tracker';

const { agents, runtime } = vi.hoisted(() => ({
  agents: new Map<string, AgentRegistration>(),
  runtime: vi.fn(),
}));
vi.mock('../agent-registry', () => ({ agentRegistry: {
  get: (id: string) => agents.get(id), getAllRegistrations: () => new Map(agents),
} }));
vi.mock('./registry', () => ({ getAgentRuntime: runtime }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./checkpoints', async (importOriginal) => ({
  ...await importOriginal<typeof import('./checkpoints')>(),
  repoRoot: vi.fn(), createCheckpoint: vi.fn(), pointRef: vi.fn(), deleteRef: vi.fn(), pruneCheckpoints: vi.fn(),
  listCheckpointRefs: vi.fn(), diffFiles: vi.fn(), diffPatch: vi.fn(), readSkipped: vi.fn(),
  inspectCheckpointTree: vi.fn(), revertChanges: vi.fn(),
}));

const root = '/repo';
const agent: AgentRegistration = { projectPath: '/project', cwd: '/repo/sub', runtime: 'chat', orchestrator: 'claude-code' };
const envelope = { v: 2, agentId: 'a', sessionId: 's', turnId: 't', seq: 1, ts: 10 } as const;
const start = { ...envelope, type: 'turn_started', data: { trigger: 'prompt' } } as const;
const end = { ...envelope, seq: 2, type: 'turn_ended', data: { stopReason: 'end_turn' } } as const;
function ref(phase: git.CheckpointRefInfo['phase'], commit: string, createdAt: number, turnId = 't', sessionId = 's'): git.CheckpointRefInfo {
  return { ref: git.checkpointRef('a', sessionId, turnId, phase), phase, commit, createdAt, turnId, sessionId };
}
const finished = [ref('start', 'first', 1), ref('end', 'last', 2)];
const backups = [ref('pre-revert', 'before', 3), ref('post-revert', 'after', 4)];
const witness: git.CheckpointTreeWitness = { tree: 'tree', skipped: [], repos: [] };
const bound = vi.fn();
const outcome: git.RevertOutcome = { reverted: ['file'], conflicts: [], skipped: [] };

beforeEach(() => {
  agents.clear();
  agents.set('a', { ...agent });
  vi.mocked(git.repoRoot).mockImplementation(async cwd => cwd === '/repo/sub' ? root : cwd);
  vi.mocked(git.createCheckpoint).mockResolvedValue('snapshot');
  vi.mocked(git.listCheckpointRefs).mockResolvedValue(finished);
  vi.mocked(git.diffFiles).mockResolvedValue([]);
  vi.mocked(git.readSkipped).mockResolvedValue({ large: [], repos: [] });
  vi.mocked(git.inspectCheckpointTree).mockImplementation(async (_root, inspect) => inspect(witness, bound));
  bound.mockResolvedValue({ filesCount: 1, resultBytesBound: 160, maxPathLength: 4 });
  vi.mocked(git.revertChanges).mockResolvedValue(outcome);
});

afterEach(async () => {
  await idle();
  clearCheckpointCaches();
});

describe('turn boundaries', () => {
  it('ignores unrelated events and boundaries without a turn id', async () => {
    handle({ ...envelope, type: 'session_state', data: { state: 'running' } });
    handle({ ...start, turnId: undefined });
    handle({ ...end, turnId: undefined });
    await idle();
    expect(git.repoRoot).not.toHaveBeenCalled();
  });

  it('promotes a pre-prompt snapshot once and prunes only after closing', async () => {
    await captureBeforePrompt('a');
    handle(start);
    await idle();
    expect(git.createCheckpoint).toHaveBeenCalledExactlyOnceWith(root, git.pendingRef('a'), expect.any(String));
    expect(git.pointRef).toHaveBeenCalledExactlyOnceWith(root, finished[0].ref, 'snapshot');
    expect(git.deleteRef).toHaveBeenCalledWith(root, git.pendingRef('a'));
    expect(git.pruneCheckpoints).not.toHaveBeenCalled();
    handle(end);
    await idle();
    expect(git.createCheckpoint).toHaveBeenLastCalledWith(root, finished[1].ref, expect.any(String));
    expect(git.pruneCheckpoints).toHaveBeenCalledWith(root, 'a', 50);
    handle({ ...start, turnId: 'next' });
    await idle();
    expect(git.createCheckpoint).toHaveBeenLastCalledWith(root, git.checkpointRef('a', 's', 'next', 'start'), expect.any(String));
    expect(git.repoRoot).toHaveBeenCalledTimes(1);
  });

  it('falls back to a fresh checkpoint after a failed snapshot', async () => {
    const failure = new Error('disk full');
    vi.mocked(git.createCheckpoint).mockRejectedValueOnce(failure);
    await captureBeforePrompt('a');
    handle(start);
    await idle();
    expect(logFailure).toHaveBeenCalledWith('core:chat', 'Pre-prompt checkpoint failed', failure, { agentId: 'a' });
    expect(git.createCheckpoint).toHaveBeenLastCalledWith(root, finished[0].ref, expect.any(String));
    expect(git.pointRef).not.toHaveBeenCalled();
  });

  it('marks both open turns sharing a repository with their own starts', async () => {
    agents.set('b', { ...agent, cwd: root });
    vi.mocked(git.createCheckpoint).mockResolvedValueOnce('one').mockResolvedValueOnce('two');
    handle(start);
    await idle();
    expect(git.pointRef).not.toHaveBeenCalled();
    handle({ ...start, agentId: 'b', turnId: 'other' });
    await idle();
    expect(git.pointRef).toHaveBeenCalledWith(root, git.checkpointRef('a', 's', 't', 'shared'), 'one');
    expect(git.pointRef).toHaveBeenCalledWith(root, git.checkpointRef('b', 's', 'other', 'shared'), 'two');
  });

  it('waits for capture, then marks the promoted start when a neighbour joins before end', async () => {
    const pending = deferred<string>();
    vi.mocked(git.createCheckpoint).mockReturnValueOnce(pending.promise);
    const ready = vi.fn();
    const capture = captureBeforePrompt('a').then(ready);
    await setImmediate();
    expect(ready).not.toHaveBeenCalled();
    pending.resolve('early');
    await capture;
    handle(start);
    await idle();
    expect(git.pointRef).toHaveBeenCalledTimes(1);
    agents.set('helper', { projectPath: root, runtime: 'headless', orchestrator: 'codex' });
    handle(end);
    await idle();
    expect(git.pointRef).toHaveBeenLastCalledWith(root, git.checkpointRef('a', 's', 't', 'shared'), 'early');
  });

  it('waits for the start before writing the end and drains work added while waiting', async () => {
    const first = deferred<string>(), last = deferred<string>();
    vi.mocked(git.createCheckpoint).mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    handle(start);
    const drained = vi.fn();
    const waiting = idle().then(drained);
    handle(end);
    try {
      await setImmediate();
      expect(git.createCheckpoint).toHaveBeenCalledTimes(1);
      first.resolve('one');
      await setImmediate();
      expect(git.createCheckpoint).toHaveBeenLastCalledWith(root, finished[1].ref, expect.any(String));
      expect(drained).not.toHaveBeenCalled();
      expect(git.pruneCheckpoints).not.toHaveBeenCalled();
    } finally {
      first.resolve('one');
      last.resolve('two');
      await waiting;
    }
    expect(git.pruneCheckpoints).toHaveBeenCalledOnce();
  });

  it('logs each failed boundary without publishing a missing start or pruning after a failed end', async () => {
    const failure = new Error('read-only');
    agents.set('helper', { ...agent, runtime: 'headless' });
    vi.mocked(git.createCheckpoint).mockRejectedValue(failure);
    handle(start);
    handle(end);
    await idle();
    expect(git.pointRef).not.toHaveBeenCalled();
    expect(git.pruneCheckpoints).not.toHaveBeenCalled();
    for (const phase of ['start', 'end']) {
      expect(logFailure).toHaveBeenCalledWith('core:chat', 'Checkpoint failed', failure, { agentId: 'a', turnId: 't', phase });
    }
  });

  it('logs failure to publish a shared mark at turn start', async () => {
    const failure = new Error('ref locked');
    agents.set('helper', { ...agent, runtime: 'headless' });
    vi.mocked(git.pointRef).mockRejectedValueOnce(failure);
    handle(start);
    await idle();
    expect(logFailure).toHaveBeenCalledWith('core:chat', 'Checkpoint failed', failure, { agentId: 'a', turnId: 't', phase: 'start' });
  });

  it('drops cached roots, pending snapshots and open turns on reset', async () => {
    agents.set('b', { ...agent });
    handle({ ...start, agentId: 'b' });
    await idle();
    await captureBeforePrompt('a');
    clearCheckpointCaches();
    vi.mocked(git.repoRoot).mockResolvedValue('/moved');
    await expect(revertTurn('b', 't')).resolves.toMatchObject({ reverted: ['file'] });
    handle(start);
    await idle();
    expect(git.createCheckpoint).toHaveBeenLastCalledWith('/moved', finished[0].ref, expect.any(String));
    expect(git.pointRef).not.toHaveBeenCalled();
  });

  it('ignores non-repositories and distinguishes them from empty history', async () => {
    vi.mocked(git.repoRoot).mockResolvedValue(undefined);
    await captureBeforePrompt('a');
    handle(start);
    handle(end);
    await idle();
    expect(git.createCheckpoint).not.toHaveBeenCalled();
    expect(await listTurns('a')).toEqual([]);
    expect(await getChanges('a', { turnId: 't' })).toEqual({ available: false, files: [] });
    await expect(revertTurn('a', 't')).rejects.toThrow('git repository');
    await expect(readCheckpointOperation('a')).rejects.toMatchObject({ code: 'unavailable' });
    await expect(applyCheckpointOperation('a', 'r', 'revert')).rejects.toMatchObject({ code: 'unavailable' });
    expect(git.listCheckpointRefs).not.toHaveBeenCalled();
  });
});

describe('checkpoint history', () => {
  it('lists only started turns and hides private backup commits', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([
      ref('end', 'orphan', 0, 'lost'), ref('shared', 'first', 0), ...finished, ...backups,
      ref('start', 'next', 6, 't', 'new'),
    ]);
    expect(await listTurns('a')).toStrictEqual([
      { sessionId: 's', turnId: 't', start: 'first', end: 'last', startedAt: 1, endedAt: 2, shared: true, undoable: true },
      { sessionId: 'new', turnId: 't', start: 'next', startedAt: 6 },
    ]);
  });

  it('includes a requested patch and de-duplicates omissions from both ends', async () => {
    vi.mocked(git.readSkipped)
      .mockResolvedValueOnce({ large: ['movie'], repos: ['nested'] })
      .mockResolvedValueOnce({ large: ['movie', 'data'], repos: ['nested', 'sub'] });
    const files: git.ChangedFile[] = [{ path: 'file', status: 'added', additions: 1, deletions: 0, binary: false }];
    vi.mocked(git.diffFiles).mockResolvedValue(files);
    vi.mocked(git.diffPatch).mockResolvedValue('');
    expect(await getChanges('a', { turnId: 't' }, 'file')).toStrictEqual({
      available: true, files, patch: '', live: false, skippedLarge: ['movie', 'data'], skippedRepos: ['nested', 'sub'],
    });
    expect(git.diffPatch).toHaveBeenCalledWith(root, 'first', 'last', 'file');
  });

  it('compares a session from its first start through the live worktree', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([
      ref('start', 'prior', 0, 'old', 'previous'), ...finished, ref('start', 'next', 3, 'next'),
    ]);
    expect(await getChanges('a', { turnId: 'missing' })).toEqual({ available: true, files: [] });
    expect(await getChanges('a', { sessionId: 's' })).toStrictEqual({ available: true, files: [], live: true });
    expect(git.diffFiles).toHaveBeenCalledWith(root, 'first', undefined);
    expect(git.diffPatch).not.toHaveBeenCalled();
    expect(git.readSkipped).toHaveBeenCalledExactlyOnceWith(root, 'first');
  });
});

// Exercise the callbacks passed to git at specific points in a queued revert.
function inQueue(run: (options: git.RevertOptions) => Promise<void>) {
  vi.mocked(git.revertChanges).mockImplementation(async (_root, _from, _to, options = {}) => {
    await run(options);
    return outcome;
  });
}

describe('local revert and undo', () => {
  it('blocks an open turn and allows an immediate revert after it ends', async () => {
    handle(start);
    await expect(revertTurn('a', 't')).rejects.toThrow('finish its turn');
    handle(end);
    expect(await revertTurn('a', 't', true)).toEqual({ ...outcome, undoable: true });
    expect(git.revertChanges).toHaveBeenCalledExactlyOnceWith(root, 'first', 'last', expect.objectContaining({
      force: true, backupRefs: { before: backups[0].ref, after: backups[1].ref },
    }));
    expect(await isRevertRunning('a')).toBe(false);
  });

  it('restores the backup pair and requests cleanup only on success', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([...finished, ...backups]);
    expect(await undoRevert('a', 't')).toEqual({ ...outcome, undoable: false });
    expect(git.revertChanges).toHaveBeenCalledWith(root, 'before', 'after', expect.objectContaining({
      deleteRefsOnSuccess: backups.map(b => b.ref),
    }));
  });

  it('distinguishes missing, incomplete and partially backed-up turns', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([finished[0], backups[0]]);
    await expect(revertTurn('a', 'unknown')).rejects.toThrow('No checkpoints');
    await expect(revertTurn('a', 't')).rejects.toThrow('no end checkpoint');
    await expect(undoRevert('a', 't')).rejects.toThrow('Nothing to undo');
    expect(git.revertChanges).not.toHaveBeenCalled();
    expect(await listTurns('a')).toStrictEqual([{ sessionId: 's', turnId: 't', startedAt: 1, start: 'first' }]);
  });

  it('blocks live terminal and headless neighbours only in the same repository', async () => {
    agents.set('terminal', { ...agent, runtime: 'pty' });
    agents.set('remote', { ...agent, cwd: '/other' });
    agents.set('worker', { ...agent, cwd: undefined, projectPath: '/other', runtime: 'headless' });
    const terminal = { isRunning: vi.fn().mockReturnValue(true) };
    runtime.mockImplementation(id => id === 'terminal' ? terminal : undefined);
    await expect(revertTurn('a', 't')).rejects.toThrow('Another agent');
    expect(git.revertChanges).not.toHaveBeenCalled();
    terminal.isRunning.mockReturnValue(false);
    handle({ ...start, agentId: 'remote' });
    await idle();
    await expect(revertTurn('a', 't')).resolves.toMatchObject({ reverted: ['file'] });
    agents.set('worker', { ...agent, cwd: undefined, projectPath: root, runtime: 'headless' });
    await expect(revertTurn('a', 't')).rejects.toThrow('Another agent');
  });

  it.each(['revert', 'undo'])('rechecks for busy chat inside the repository queue on %s', async kind => {
    const action = kind === 'revert' ? revertTurn : undoRevert;
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([...finished, ...backups]);
    const busy = { kind: 'chat', getState: () => 'waiting_permission' };
    runtime.mockReturnValue(busy);
    await expect(action('a', 't')).rejects.toThrow('finish its turn');
    expect(git.revertChanges).not.toHaveBeenCalled();
    runtime.mockReturnValue(undefined);
    inQueue(async options => {
      runtime.mockReturnValue(busy);
      await options.beforeApply?.(witness);
    });
    await expect(action('a', 't')).rejects.toThrow('finish its turn');
  });

  it('keeps the whole repository busy until the last queued action settles, even on failure', async () => {
    agents.set('b', { ...agent, cwd: root });
    const first = deferred<git.RevertOutcome>(), last = deferred();
    vi.mocked(git.revertChanges).mockReturnValueOnce(first.promise).mockImplementationOnce(async () => {
      await last.promise;
      throw new Error('write failed');
    });
    const one = revertTurn('a', 't');
    const two = revertTurn('b', 't');
    await setImmediate();
    expect(await isRevertRunning('b')).toBe(true);
    first.resolve(outcome);
    await one;
    expect(await isRevertRunning('a')).toBe(true);
    last.resolve();
    await expect(two).rejects.toThrow('write failed');
    expect(await isRevertRunning('a')).toBe(false);
  });

  it('preserves existing undo history on a no-op revert and after a partial undo', async () => {
    const conflict: git.RevertOutcome = { reverted: [], conflicts: ['late'], skipped: [] };
    vi.mocked(git.revertChanges).mockResolvedValue(conflict);
    expect(await revertTurn('a', 't')).toEqual({ ...conflict, undoable: false });
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([...finished, ...backups]);
    expect(await revertTurn('a', 't')).toEqual({ ...conflict, undoable: true });
    expect(await undoRevert('a', 't')).toEqual({ ...conflict, undoable: true });
    vi.mocked(git.revertChanges).mockResolvedValue({ reverted: [], conflicts: [], skipped: ['unsafe'] });
    expect(await undoRevert('a', 't')).toMatchObject({ undoable: true });
  });
});

describe('reviewed checkpoint operations', () => {
  it('reports the latest turn and bounds the larger of revert and undo independently', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([ref('start', 'older', 0, 'old'), ...finished, ...backups]);
    bound.mockResolvedValueOnce({ filesCount: 2, resultBytesBound: 200, maxPathLength: 40 })
      .mockResolvedValueOnce({ filesCount: 5, resultBytesBound: 240, maxPathLength: 25 });
    expect(await readCheckpointOperation('a')).toStrictEqual({
      root, revision: expect.stringMatching(/^[a-f0-9]{64}$/), filesCount: 2, undoFilesCount: 5,
      canUndo: true, maxPathLength: 40, resultBytesBound: 240,
      turn: { sessionId: 's', turnId: 't', start: 'first', end: 'last', startedAt: 1, endedAt: 2, undoable: true },
    });
    expect(bound.mock.calls).toEqual([['first', 'last'], ['before', 'after']]);
  });

  it('refuses a different tree even when all refs still match', async () => {
    const { revision } = await readCheckpointOperation('a');
    inQueue(async options => { await options.beforeApply?.({ ...witness, tree: 'changed' }); });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'stale' });
  });

  it('checks authority at entry, after review and immediately before the effect', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([ref('start', 'older', 0, 'old'), ...finished]);
    const { revision } = await readCheckpointOperation('a');
    const fence = vi.fn(), effect = vi.fn();
    inQueue(async options => {
      expect(fence).toHaveBeenCalledTimes(1);
      await options.beforeApply?.(witness);
      expect(fence).toHaveBeenCalledTimes(2);
      await options.beforeWrite?.();
      options.fence?.();
      expect(fence).toHaveBeenCalledTimes(3);
      options.onEffect?.();
    });
    expect(await applyCheckpointOperation('a', revision, 'revert', true, fence, effect)).toEqual({ ...outcome, undoable: true });
    expect(effect).toHaveBeenCalledOnce();
    expect(git.revertChanges).toHaveBeenCalledWith(root, 'first', 'last', expect.objectContaining({ force: true }));
  });

  it('uses the project fallback, reports empty history and refuses incomplete actions before queueing', async () => {
    agents.set('a', { ...agent, cwd: undefined });
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([]);
    const empty = await readCheckpointOperation('a');
    expect(empty).toStrictEqual({
      revision: expect.any(String), root: '/project', canUndo: false, maxPathLength: 0, resultBytesBound: 128,
    });
    await expect(applyCheckpointOperation('a', empty.revision, 'revert')).rejects.toMatchObject({ code: 'unavailable' });
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([finished[0], backups[0]]);
    const open = await readCheckpointOperation('a');
    expect(open).toMatchObject({ canUndo: false, resultBytesBound: 128 });
    expect(open.turn).not.toHaveProperty('undoable');
    expect(bound).not.toHaveBeenCalled();
    for (const kind of ['revert', 'undo'] as const) {
      await expect(applyCheckpointOperation('a', open.revision, kind)).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(git.revertChanges).not.toHaveBeenCalled();
  });

  it('pins agent, registration, repository and ref contents independently of ref enumeration order', async () => {
    const revision = async (id = 'a') => (await readCheckpointOperation(id)).revision;
    const original = await revision();
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([...finished].reverse());
    expect(await revision()).toBe(original);
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([finished[0], ref('end', 'replacement', 2)]);
    expect(await revision()).not.toBe(original);
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([]);
    const empty = await revision();
    agents.set('b', { ...agent });
    expect(await revision('b')).not.toBe(empty);
    vi.mocked(git.repoRoot).mockResolvedValueOnce('/other');
    expect(await revision()).not.toBe(empty);
    agents.set('a', { ...agent, orchestrator: 'codex' });
    expect(await revision()).not.toBe(empty);
  });

  it('rejects a registration replaced while inspecting the tree', async () => {
    vi.mocked(git.listCheckpointRefs).mockImplementationOnce(async () => {
      agents.set('a', { ...agent, cwd: '/moved' });
      return finished;
    });
    await expect(readCheckpointOperation('a')).rejects.toMatchObject({ code: 'stale' });
    expect(bound).not.toHaveBeenCalled();
  });

  it('never forces an undo, even when a caller requests force', async () => {
    vi.mocked(git.listCheckpointRefs).mockResolvedValue([...finished, ...backups]);
    const { revision } = await readCheckpointOperation('a');
    inQueue(async options => { await options.beforeApply?.(witness); });
    expect(await applyCheckpointOperation('a', revision, 'undo', true)).toEqual({ ...outcome, undoable: false });
    expect(git.revertChanges).toHaveBeenCalledWith(root, 'before', 'after', expect.objectContaining({ force: false }));
  });

  it('rejects a different turn selected before queuing even if refs return to the reviewed revision', async () => {
    const { revision } = await readCheckpointOperation('a');
    vi.mocked(git.listCheckpointRefs).mockResolvedValueOnce([finished[0], ref('end', 'unreviewed', 2)]);
    inQueue(async options => { await options.beforeApply?.(witness); });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'stale' });
  });

  it('checks the registration before looking up a replacement worktree', async () => {
    const { revision } = await readCheckpointOperation('a');
    inQueue(async options => {
      agents.set('a', { ...agent, cwd: '/other' });
      await options.beforeApply?.(witness);
    });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'stale' });
    expect(git.repoRoot).not.toHaveBeenCalledWith('/other');
  });

  it('checks the live repository again before writing even if the cwd stays the same', async () => {
    const { revision } = await readCheckpointOperation('a');
    inQueue(async options => {
      await options.beforeApply?.(witness);
      vi.mocked(git.repoRoot).mockResolvedValue('/moved');
      await options.beforeWrite?.();
    });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'stale' });
  });

  it('rechecks registration after the asynchronous quiet check', async () => {
    const { revision } = await readCheckpointOperation('a');
    runtime.mockImplementationOnce(() => {
      agents.set('a', { ...agent, orchestrator: 'codex' });
      return undefined;
    });
    inQueue(async options => { await options.beforeApply?.(witness); });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'stale' });
  });

  it('refuses an occupied worktree before the revision check', async () => {
    const { revision } = await readCheckpointOperation('a');
    agents.set('worker', { ...agent, runtime: 'headless' });
    inQueue(async options => { await options.beforeApply?.(witness); });
    await expect(applyCheckpointOperation('a', revision, 'revert')).rejects.toMatchObject({ code: 'busy' });
  });

  it.each([
    ['replacement', 'stale', () => agents.set('a', { ...agent, cwd: '/elsewhere' })],
    ['open turn', 'busy', () => handle(start)],
    ['busy runtime', 'busy', () => runtime.mockReturnValue({ kind: 'chat', getState: () => 'starting' })],
  ] as const)('refuses writes at the last synchronous fence (%s)', async (_label, code, change) => {
    const { revision } = await readCheckpointOperation('a');
    const effect = vi.fn();
    inQueue(async options => {
      await options.beforeApply?.(witness);
      await options.beforeWrite?.();
      change();
      options.fence?.();
      options.onEffect?.();
    });
    await expect(applyCheckpointOperation('a', revision, 'revert', false, vi.fn(), effect)).rejects.toMatchObject({ code });
    expect(effect).not.toHaveBeenCalled();
  });
});
