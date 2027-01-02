import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type { BranchChanges } from '../../../../shared/git-branch';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { useProjectStore } from '../../../stores/projectStore';
import { namespacedProjectId } from '../../../stores/remoteProjectStore';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import {
  BRANCH_READ_FAILED,
  BRANCH_READ_FAILED_MESSAGE,
  BRANCH_REFRESH_MS,
  agentCwd,
  relativeFolder,
  useBranchChanges,
  useProjectPath,
} from './agentDetailsHelpers';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-1',
    projectId: 'proj-1',
    name: 'ada',
    kind: 'durable',
    status: 'running',
    color: 'indigo',
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  useProjectStore.setState({ projects: [] });
  useDispatcherStore.setState({ state: null, project: null, loadError: null, loadAttempt: 0, setupOpen: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useProjectStore.setState({ projects: [] });
  useDispatcherStore.setState({ state: null, project: null, loadError: null, loadAttempt: 0, setupOpen: false });
});

describe('relativeFolder', () => {
  it('returns the relative subpath for POSIX worktrees inside a project', () => {
    expect(relativeFolder('/repo/.clubhouse/agents/ada', '/repo')).toBe('.clubhouse/agents/ada');
    expect(relativeFolder('/repo/worktrees/a1', '/repo///')).toBe('worktrees/a1');
  });

  it('handles Windows backslash separators and trailing backslashes', () => {
    expect(relativeFolder('C:\\Users\\dev\\repo\\.clubhouse\\agents\\ada', 'C:\\Users\\dev\\repo')).toBe(
      '.clubhouse\\agents\\ada',
    );
    expect(relativeFolder('C:\\repo\\a1', 'C:\\repo\\\\')).toBe('a1');
  });

  it('returns null when inputs are missing, equal, outside, or only share a prefix', () => {
    expect(relativeFolder(undefined, '/repo')).toBeNull();
    expect(relativeFolder('/repo/a1', undefined)).toBeNull();
    expect(relativeFolder('', '/repo')).toBeNull();
    expect(relativeFolder('/repo', '/repo')).toBeNull();
    expect(relativeFolder('/repo/', '/repo')).toBeNull();
    expect(relativeFolder('/repo-other/a1', '/repo')).toBeNull();
    expect(relativeFolder('/other/path/a1', '/repo')).toBeNull();
  });
});

describe('agentCwd', () => {
  it('prefers agent.worktreePath and falls back to projectPath for local agents', () => {
    expect(agentCwd(makeAgent({ worktreePath: '/repo/.clubhouse/agents/ada' }), '/repo')).toBe(
      '/repo/.clubhouse/agents/ada',
    );
    expect(agentCwd(makeAgent({ worktreePath: undefined }), '/repo')).toBe('/repo');
    expect(agentCwd(makeAgent({ worktreePath: '' }), '/repo')).toBe('/repo');
    expect(agentCwd(makeAgent({ worktreePath: undefined }), undefined)).toBeUndefined();
  });

  it('returns undefined for remote agents regardless of worktreePath or projectPath', () => {
    const remoteAgent = makeAgent({
      id: 'remote||sat-1||agent-1',
      projectId: namespacedProjectId('sat-1', 'proj-1'),
      worktreePath: '/remote/worktree',
    });
    expect(agentCwd(remoteAgent, '/remote/project')).toBeUndefined();
  });
});

describe('useProjectPath', () => {
  it('returns the path from projectStore when the project is known locally', () => {
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'Clubhouse', path: '/work/clubhouse' }] as never });
    const listSpy = vi.fn(async () => []);
    window.clubhouse.project.list = listSpy as never;

    const { result } = renderHook(() => useProjectPath('proj-1'));
    expect(result.current).toBe('/work/clubhouse');
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('returns the Dispatcher chat path for DISPATCHER_PROJECT_ID', () => {
    useDispatcherStore.setState({
      project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/home/dispatcher' },
    });

    const { result } = renderHook(() => useProjectPath(DISPATCHER_PROJECT_ID));
    expect(result.current).toBe('/home/dispatcher');
  });

  it('returns undefined without fetching for undefined, remote, or non-popout unknown projects', () => {
    const listSpy = vi.fn(async () => [{ id: 'proj-unknown', name: 'Unknown', path: '/work/unknown' }]);
    window.clubhouse.project.list = listSpy as never;
    window.clubhouse.window.isPopout = () => false;

    expect(renderHook(() => useProjectPath(undefined)).result.current).toBeUndefined();
    expect(renderHook(() => useProjectPath(namespacedProjectId('sat-1', 'proj-1'))).result.current).toBeUndefined();
    expect(renderHook(() => useProjectPath('proj-unknown')).result.current).toBeUndefined();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('fetches project list in a popout window when projectStore is empty and handles missing or failed reads', async () => {
    window.clubhouse.window.isPopout = () => true;
    const listSpy = vi.fn(async () => [{ id: 'proj-2', name: 'PopoutProj', path: '/work/popout' }]);
    window.clubhouse.project.list = listSpy as never;

    const { result, rerender } = renderHook(({ id }: { id: string | undefined }) => useProjectPath(id), {
      initialProps: { id: 'proj-2' as string | undefined },
    });

    await act(async () => { await Promise.resolve(); });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(result.current).toBe('/work/popout');

    // Unknown id in popout resolves to undefined
    rerender({ id: 'proj-missing' });
    await act(async () => { await Promise.resolve(); });
    expect(result.current).toBeUndefined();

    // Failed fetch resolves to undefined without throwing
    listSpy.mockRejectedValueOnce(new Error('ipc failed'));
    rerender({ id: 'proj-error' });
    await act(async () => { await Promise.resolve(); });
    expect(result.current).toBeUndefined();
  });
});

describe('useBranchChanges', () => {
  const sampleChanges: BranchChanges = {
    available: true,
    branch: 'agent/work',
    base: 'main',
    ahead: 1,
    uncommitted: 2,
    files: [{ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, binary: false }],
  };

  it('exposes failure sentinel and message constants distinct from an ordinary non-git result', () => {
    expect(BRANCH_READ_FAILED).toEqual({ available: false, files: [], readFailed: true });
    expect(BRANCH_READ_FAILED_MESSAGE).toBe('Couldn’t read this branch’s changes.');
    expect(BRANCH_REFRESH_MS).toBe(2_000);
  });

  it('returns null without reading when cwd is undefined and clears when cwd becomes undefined', async () => {
    vi.useFakeTimers();
    const branchSpy = vi.fn(async () => sampleChanges);
    window.clubhouse.git.branchChanges = branchSpy as never;

    const { result, rerender } = renderHook(
      ({ cwd, key }: { cwd: string | undefined; key: number }) => useBranchChanges(cwd, key),
      { initialProps: { cwd: undefined as string | undefined, key: 0 } },
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toBeNull();
    expect(branchSpy).not.toHaveBeenCalled();

    rerender({ cwd: '/repo/a1', key: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(branchSpy).toHaveBeenCalledWith('/repo/a1', undefined);
    expect(result.current).toEqual(sampleChanges);

    rerender({ cwd: undefined, key: 2 });
    expect(result.current).toBeNull();
  });

  it('returns BRANCH_READ_FAILED when git.branchChanges rejects', async () => {
    vi.useFakeTimers();
    window.clubhouse.git.branchChanges = vi.fn(async () => { throw new Error('git failed'); }) as never;

    const { result } = renderHook(() => useBranchChanges('/repo/a1', 0));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current).toEqual(BRANCH_READ_FAILED);
  });

  it('throttles rapid refreshKey updates to once per BRANCH_REFRESH_MS', async () => {
    vi.useFakeTimers();
    const branchSpy = vi.fn(async () => sampleChanges);
    window.clubhouse.git.branchChanges = branchSpy as never;

    const { rerender } = renderHook(
      ({ key }: { key: number }) => useBranchChanges('/repo/a1', key),
      { initialProps: { key: 0 } },
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(branchSpy).toHaveBeenCalledTimes(1);

    // Several bumps within BRANCH_REFRESH_MS coalesce into one delayed read
    rerender({ key: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    rerender({ key: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(branchSpy).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(branchSpy).toHaveBeenCalledTimes(2);
  });

  it('never overlaps an in-flight read and runs one follow-up read after it finishes', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (v: BranchChanges) => void;
    const updatedChanges: BranchChanges = { ...sampleChanges, ahead: 2 };
    const branchSpy = vi.fn()
      .mockImplementationOnce(() => new Promise<BranchChanges>((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(updatedChanges);
    window.clubhouse.git.branchChanges = branchSpy as never;

    const { result, rerender } = renderHook(
      ({ key }: { key: number }) => useBranchChanges('/repo/a1', key),
      { initialProps: { key: 0 } },
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(branchSpy).toHaveBeenCalledTimes(1);

    // Advance past throttle window and bump refreshKey while first call is still pending
    await act(async () => { await vi.advanceTimersByTimeAsync(BRANCH_REFRESH_MS); });
    rerender({ key: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(branchSpy).toHaveBeenCalledTimes(1);

    // Resolving the first read triggers the queued follow-up read
    await act(async () => {
      resolveFirst(sampleChanges);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(branchSpy).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual(updatedChanges);
  });

  it('drops stale results when cwd changes before an earlier read resolves', async () => {
    vi.useFakeTimers();
    let resolveOld!: (v: BranchChanges) => void;
    const newChanges: BranchChanges = { ...sampleChanges, branch: 'agent/other' };
    const branchSpy = vi.fn()
      .mockImplementationOnce(() => new Promise<BranchChanges>((r) => { resolveOld = r; }))
      .mockResolvedValueOnce(newChanges);
    window.clubhouse.git.branchChanges = branchSpy as never;

    const { result, rerender } = renderHook(
      ({ cwd }: { cwd: string }) => useBranchChanges(cwd, 0),
      { initialProps: { cwd: '/repo/old' } },
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(branchSpy).toHaveBeenCalledWith('/repo/old', undefined);

    // Switch cwd while old read is still pending
    await act(async () => { await vi.advanceTimersByTimeAsync(BRANCH_REFRESH_MS); });
    rerender({ cwd: '/repo/new' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Resolving old read must NOT populate state with stale data
    await act(async () => {
      resolveOld(sampleChanges);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current).toBeNull();

    // Queued read for the new cwd completes and populates state
    await act(async () => { await vi.advanceTimersByTimeAsync(BRANCH_REFRESH_MS); });
    expect(branchSpy).toHaveBeenLastCalledWith('/repo/new', undefined);
    expect(result.current).toEqual(newChanges);
  });
});
