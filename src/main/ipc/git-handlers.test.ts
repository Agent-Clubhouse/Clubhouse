import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../services/git-service', () => ({
  getBranchChanges: vi.fn(async () => ({ available: true, files: [] })),
  getGithubRepo: vi.fn(async () => 'o/r'),
  getGitInfo: vi.fn(() => ({ branch: 'main' })),
  stage: vi.fn(),
  unstage: vi.fn(),
  stageAll: vi.fn(),
  discardFile: vi.fn(),
  commit: vi.fn(),
  getFileDiff: vi.fn(() => 'diff --git a/file'),
  getHeadSha: vi.fn(async () => 'abc1234'),
  getDiffNumstat: vi.fn(async () => [{ path: 'a.ts', added: 1, removed: 0, binary: false }]),
  pushUpstream: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerGitHandlers } from './git-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import * as gitService from '../services/git-service';
import { getProjectOverview } from '../services/project-overview-service';

vi.mock('../services/project-overview-service', () => ({
  getProjectOverview: vi.fn(async () => ({ repository: null, pullRequests: { status: 'not_git_repo', items: [] } })),
}));

describe('git-handlers', () => {
  let handlers: Map<string, (...args: unknown[]) => unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, (_event, ...args) => handler(createMockHostEvent(), ...args));
    });
    registerGitHandlers();
  });

  it('registers all git IPC handlers', () => {
    const expectedChannels = [
      IPC.GIT.INFO, IPC.GIT.STAGE, IPC.GIT.UNSTAGE,
      IPC.GIT.STAGE_ALL, IPC.GIT.DISCARD,
      IPC.GIT.COMMIT,
      IPC.GIT.DIFF,
      IPC.GIT.HEAD_SHA, IPC.GIT.DIFF_NUMSTAT,
      IPC.GIT.PROJECT_OVERVIEW,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  it('validates the optional manual refresh before reading Overview', async () => {
    const overview = handlers.get(IPC.GIT.PROJECT_OVERVIEW)!;
    await expect(overview({}, '/p')).resolves.toMatchObject({ pullRequests: { status: 'not_git_repo' } });
    await expect(overview({}, '/p', true)).resolves.toMatchObject({ pullRequests: { status: 'not_git_repo' } });
    expect(() => overview({}, '/p', 'yes')).toThrow('must be a boolean');
    expect(getProjectOverview).toHaveBeenNthCalledWith(1, '/p', undefined);
    expect(getProjectOverview).toHaveBeenNthCalledWith(2, '/p', true);
    expect(getProjectOverview).toHaveBeenCalledTimes(2);
  });

  it('INFO delegates to gitService.getGitInfo', async () => {
    const handler = handlers.get(IPC.GIT.INFO)!;
    const result = await handler({}, '/project');
    expect(gitService.getGitInfo).toHaveBeenCalledWith('/project', undefined, true);
    expect(result).toEqual({ branch: 'main' });
  });

  it('opts branch changes and GitHub repo reads into the local cache', async () => {
    await handlers.get(IPC.GIT.BRANCH_CHANGES)!({}, '/project', 'main', true);
    expect(gitService.getBranchChanges).toHaveBeenCalledWith('/project', 'main', true, undefined, true);
    await handlers.get(IPC.GIT.GITHUB_REPO)!({}, '/project');
    expect(gitService.getGithubRepo).toHaveBeenCalledWith('/project', true);
  });

  it('INFO defers gitService.getGitInfo to an async boundary', async () => {
    vi.useFakeTimers();
    try {
      const handler = handlers.get(IPC.GIT.INFO)!;
      const resultPromise = handler({}, '/project');

      expect(gitService.getGitInfo).not.toHaveBeenCalled();

      await vi.runAllTimersAsync();

      expect(gitService.getGitInfo).toHaveBeenCalledWith('/project', undefined, true);
      await expect(resultPromise).resolves.toEqual({ branch: 'main' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('STAGE delegates to gitService.stage', async () => {
    const handler = handlers.get(IPC.GIT.STAGE)!;
    await handler({}, '/project', 'file.ts');
    expect(gitService.stage).toHaveBeenCalledWith('/project', 'file.ts');
  });

  it('UNSTAGE delegates to gitService.unstage', async () => {
    const handler = handlers.get(IPC.GIT.UNSTAGE)!;
    await handler({}, '/project', 'file.ts');
    expect(gitService.unstage).toHaveBeenCalledWith('/project', 'file.ts');
  });

  it('STAGE_ALL delegates to gitService.stageAll', async () => {
    const handler = handlers.get(IPC.GIT.STAGE_ALL)!;
    await handler({}, '/project');
    expect(gitService.stageAll).toHaveBeenCalledWith('/project');
  });

  it('DISCARD delegates to gitService.discardFile with isUntracked flag', async () => {
    const handler = handlers.get(IPC.GIT.DISCARD)!;
    await handler({}, '/project', 'file.ts', true);
    expect(gitService.discardFile).toHaveBeenCalledWith('/project', 'file.ts', true);
  });

  it('COMMIT delegates to gitService.commit', async () => {
    const handler = handlers.get(IPC.GIT.COMMIT)!;
    await handler({}, '/project', 'fix: bug');
    expect(gitService.commit).toHaveBeenCalledWith('/project', 'fix: bug');
  });

  it('DIFF delegates to gitService.getFileDiff', async () => {
    const handler = handlers.get(IPC.GIT.DIFF)!;
    const result = await handler({}, '/project', 'file.ts', true);
    expect(gitService.getFileDiff).toHaveBeenCalledWith('/project', 'file.ts', true, undefined);
    expect(result).toBe('diff --git a/file');
  });

  it('DIFF passes an optional base through', async () => {
    const handler = handlers.get(IPC.GIT.DIFF)!;
    await handler({}, '/project', 'file.ts', false, 'abc1234');
    expect(gitService.getFileDiff).toHaveBeenCalledWith('/project', 'file.ts', false, 'abc1234');
  });

  it('rejects invalid file arguments before delegating', async () => {
    const handler = handlers.get(IPC.GIT.STAGE)!;
    expect(() => handler({}, '/project', 42)).toThrow('arg2 must be a string');
    expect(gitService.stage).not.toHaveBeenCalled();
  });

  it('HEAD_SHA delegates to gitService.getHeadSha', async () => {
    const handler = handlers.get(IPC.GIT.HEAD_SHA)!;
    await expect(handler({}, '/project')).resolves.toBe('abc1234');
    expect(gitService.getHeadSha).toHaveBeenCalledWith('/project');
  });

  it('DIFF_NUMSTAT delegates to gitService.getDiffNumstat with an optional base', async () => {
    const handler = handlers.get(IPC.GIT.DIFF_NUMSTAT)!;
    await expect(handler({}, '/project', 'abc1234')).resolves.toEqual([{ path: 'a.ts', added: 1, removed: 0, binary: false }]);
    expect(gitService.getDiffNumstat).toHaveBeenCalledWith('/project', 'abc1234', undefined, true);
    await handler({}, '/project');
    expect(gitService.getDiffNumstat).toHaveBeenLastCalledWith('/project', undefined, undefined, true);
  });

  it('DIFF_NUMSTAT rejects a non-string base', () => {
    const handler = handlers.get(IPC.GIT.DIFF_NUMSTAT)!;
    expect(() => handler({}, '/project', 7)).toThrow('arg2 must be a string');
  });
});
