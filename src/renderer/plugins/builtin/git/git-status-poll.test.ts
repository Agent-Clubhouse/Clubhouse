import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_POLL_INTERVAL_MS, createGitTarget, refreshGitStatus, resetGitStatusPolls, subscribeGitStatus, type GitTarget,
} from './git-status-poll';
import { GitCanvasWidget } from './GitCanvasWidget';
import type { RemoteGitOps } from './remote-git';
import { createMockAPI } from '../../testing';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';

const clean: GitInfo = { hasGit: true, branch: 'main', branches: ['main'], status: [], log: [], remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false };

const fakeTarget = (key: string, info: () => Promise<GitInfo>): GitTarget => ({ key, git: { info } as unknown as RemoteGitOps });
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = () => vi.advanceTimersByTimeAsync(GIT_POLL_INTERVAL_MS);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  resetGitStatusPolls();
  vi.useRealTimers();
});

describe('shared Git status poll', () => {
  it('shares only the file list across equal reads and delivers a fresh revision to both views', async () => {
    const row = { path: 'a', status: 'M', staged: false };
    const first = { ...clean, status: [row] };
    const fresh = Object.freeze({ ...clean, branch: 'work', behind: 2, status: [{ ...row }] });
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(fresh);
    const a: GitInfo[] = [], b: GitInfo[] = [];
    const target = fakeTarget('shared', read);
    subscribeGitStatus(target, info => a.push(info));
    subscribeGitStatus(target, info => b.push(info));
    await flush();
    await tick();
    expect(a).toEqual([first, fresh]);
    expect(b[1]).toBe(a[1]);
    expect(a[1]).not.toBe(a[0]);
    expect(a[1].status).toBe(a[0].status);
    expect(fresh.status).not.toBe(first.status);
  });

  it('updates the list on a change to any file field, order or length', async () => {
    const a = { path: 'a', status: 'M', staged: false };
    const b = { ...a, path: 'b' };
    const changes = { path: 'c', origPath: 'old', status: 'D', staged: true, hiddenByGit: 'skip-worktree' } satisfies Required<GitStatusFile>;
    const rows = [a, b];
    const received: GitInfo[] = [];
    let status: GitStatusFile[] = rows;
    subscribeGitStatus(fakeTarget('k', async () => ({ ...clean, status })), info => received.push(info));
    await flush();
    for (const changed of [[b, a], [a], ...Object.entries(changes).map(([key, value]) => [a, { ...b, [key]: value }])]) {
      status = changed;
      await tick();
      expect(received.at(-1)?.status).toStrictEqual(changed);
      status = rows;
      await tick();
      expect(received.at(-1)?.status).toStrictEqual(rows);
    }
  });

  it('reads once per interval for two views, and stops when the last one leaves', async () => {
    const info = vi.fn(async () => clean);
    const a = vi.fn();
    const b = vi.fn();
    const leaveA = subscribeGitStatus(fakeTarget('k', info), a);
    const leaveB = subscribeGitStatus(fakeTarget('k', info), b);
    await flush();
    expect(info).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledWith(clean);
    expect(b).toHaveBeenCalledWith(clean);

    await tick();
    expect(info).toHaveBeenCalledTimes(2);

    leaveA();
    await tick();
    expect(info).toHaveBeenCalledTimes(3);
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(3);

    leaveB();
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(info).toHaveBeenCalledTimes(3);
  });

  it('keeps a separate poll for each target', async () => {
    const one = vi.fn(async () => clean);
    const two = vi.fn(async () => clean);
    subscribeGitStatus(fakeTarget('one', one), vi.fn());
    subscribeGitStatus(fakeTarget('two', two), vi.fn());
    await flush();
    await tick();
    expect(one).toHaveBeenCalledTimes(2);
    expect(two).toHaveBeenCalledTimes(2);
  });

  it('gives a joining view the last result at once, then reads again', async () => {
    const info = vi.fn(async () => clean);
    subscribeGitStatus(fakeTarget('k', info), vi.fn());
    await flush();
    const late = vi.fn();
    subscribeGitStatus(fakeTarget('k', info), late);
    expect(late).toHaveBeenCalledWith(clean);
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('never stacks reads, and follows a read in flight with one more for a refresh', async () => {
    const replies: Array<(value: GitInfo) => void> = [];
    const info = vi.fn(() => new Promise<GitInfo>((resolve) => { replies.push(resolve); }));
    const target = fakeTarget('k', info);
    const a = vi.fn();
    const b = vi.fn();
    subscribeGitStatus(target, a);
    subscribeGitStatus(target, b);
    await tick();
    expect(info).toHaveBeenCalledTimes(1);

    refreshGitStatus(target);
    refreshGitStatus(target);
    expect(info).toHaveBeenCalledTimes(1);
    replies[0](clean);
    await flush();
    expect(info).toHaveBeenCalledTimes(2);

    const fresh: GitInfo = { ...clean, ahead: 1 };
    replies[1](fresh);
    await flush();
    expect(info).toHaveBeenCalledTimes(2);
    expect(a).toHaveBeenLastCalledWith(fresh);
    expect(b).toHaveBeenLastCalledWith(fresh);
  });

  it('delivers nothing from a failed read and reads again on the next tick', async () => {
    const info = vi.fn<() => Promise<GitInfo>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(clean);
    const view = vi.fn();
    subscribeGitStatus(fakeTarget('k', info), view);
    await flush();
    expect(view).not.toHaveBeenCalled();
    await tick();
    expect(view).toHaveBeenCalledWith(clean);
  });

  it('does not read while the window is hidden, and reads on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const info = vi.fn(async () => clean);
    const target = fakeTarget('k', info);
    subscribeGitStatus(target, vi.fn());
    refreshGitStatus(target);
    await tick();
    expect(info).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('drops a result that arrives after the last view left, and reset ends every poll', async () => {
    let reply: (value: GitInfo) => void;
    const view = vi.fn();
    const leave = subscribeGitStatus(fakeTarget('k', () => new Promise<GitInfo>((resolve) => { reply = resolve; })), view);
    leave();
    reply(clean);
    await flush();
    expect(view).not.toHaveBeenCalled();

    subscribeGitStatus(fakeTarget('one', async () => clean), vi.fn());
    subscribeGitStatus(fakeTarget('two', async () => clean), vi.fn());
    resetGitStatusPolls();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Git target identity', () => {
  const wt = (digit: string) => `wt_${digit.repeat(24)}`;
  const key = (...args: Parameters<typeof createGitTarget>) => createGitTarget(...args).key;

  it('shares a local folder, whatever selected it', () => {
    expect(key('/repo', 'p1')).toBe(key('/repo/', 'p2', 'agent-1'));
    expect(key('/repo', 'p1')).not.toBe(key('/repo/worktree', 'p1'));
    expect(key('', 'p1')).not.toBe(key('', 'p2'));
  });

  it('separates hosts, projects, worktrees, agents and local folders', () => {
    const project = 'remote||a||project';
    const keys = [
      key('/repo', 'p1'),
      key('/repo', project),
      key('/repo', 'remote||b||project'),
      key('/repo', 'remote||a||other'),
      key('/repo', project, undefined, wt('1')),
      key('/repo', project, undefined, wt('2')),
      key('/repo', project, 'remote||a||agent'),
      key('/repo', project, 'remote||a||other-agent'),
      key('/elsewhere', project, 'remote||a||agent'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('shares a remote root or worktree when only the unsent path differs', () => {
    const project = 'remote||a||project';
    expect(key('__remote__', project)).toBe(key('/repo', project));
    expect(key('__remote__', project, undefined, wt('1'))).toBe(key('/repo', project, undefined, wt('1')));
  });
});

describe('two Git canvas cards on one folder', () => {
  it('read status once per interval between them, until both are gone', async () => {
    const info = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(clean);
    const api = createMockAPI({
      context: { mode: 'project', projectId: 'shared-poll', projectPath: '/shared-poll' },
      projects: { list: () => [{ id: 'shared-poll', name: 'Project', path: '/shared-poll' }], getActive: () => null },
    });
    const renderCard = (widgetId: string) => render(React.createElement(GitCanvasWidget, {
      widgetId, api, metadata: { projectId: 'shared-poll' }, onUpdateMetadata: vi.fn(), size: { width: 800, height: 600 },
    }));
    const other = renderCard('w1');
    const card = renderCard('w2');
    await act(async () => { await flush(); });
    expect(card.container).toHaveTextContent('Working tree clean');

    info.mockClear();
    await act(async () => { await tick(); });
    expect(info).toHaveBeenCalledTimes(1);

    other.unmount();
    await act(async () => { await tick(); });
    expect(info).toHaveBeenCalledTimes(2);

    card.unmount();
    await act(async () => { await tick(); });
    expect(info).toHaveBeenCalledTimes(2);
  });
});
