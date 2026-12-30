import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { readAgents, writeAgents } from './agent-config-store';
import { afterDeletion, releaseForeignHelpersOf, releaseHelpersOf, setDeletionCleanup } from './agent-ending';
import { projectKey } from './agent-ids';
import { withDeleteReview } from './delete-review-guard';
import { forgetAutoHelper } from './helper-auto-state';
import { listHelpersEverywhere } from './helper-index';
import { logFailure } from './log-failure';
import { appLog } from './log-service';

vi.mock('./agent-config-store', async () => ({
  clearHelperLink: (await import('./agents-file')).clearHelperLink,
  readAgents: vi.fn(), writeAgents: vi.fn(),
}));
vi.mock('./agent-ids', () => ({ projectKey: vi.fn() }));
vi.mock('./helper-auto-state', () => ({ forgetAutoHelper: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

function agent(id: string, fields: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id, color: 'red', createdAt: '2026-01-01', ...fields };
}

describe('releaseHelpersOf', () => {
  it('copies only live direct local helpers and leaves the original records intact', () => {
    const helper = agent('child', { parentAgentId: 'parent', disposable: true, effort: 'high', pendingTask: 'work' });
    const others = [
      agent('grandchild', { parentAgentId: 'child' }),
      agent('foreign', { parentAgentId: 'parent', parentProjectPath: '/elsewhere' }),
      agent('disposed', { parentAgentId: 'parent', disposedAt: '2026-02-01' }),
    ];
    const released: string[] = [];
    const result = releaseHelpersOf([helper, ...others], 'parent', released);
    expect(result[0]).toStrictEqual(agent('child'));
    expect(helper.parentAgentId).toBe('parent');
    others.forEach((row, i) => expect(result[i + 1]).toBe(row));
    expect(released).toEqual(['child']);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.any(String), {
      meta: { deletedId: 'parent', released: ['child'] },
    });
    expect(forgetAutoHelper).not.toHaveBeenCalled();
  });

  it('preserves the original array if there is nothing to release', () => {
    const rows = [agent('ordinary')];
    expect(releaseHelpersOf(rows, 'parent')).toBe(rows);
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('releaseForeignHelpersOf', () => {
  it('skips the home project, writes released copies, and keeps going after a failed write', async () => {
    const fields = { parentAgentId: 'parent', parentProjectPath: '/home' };
    const failed = agent('failed', fields);
    const saved = agent('saved', fields);
    const second = agent('second', fields);
    const disposed = agent('retired', { ...fields, disposedAt: '2026-02-01' });
    const other = agent('other', { parentAgentId: 'someone' });
    vi.mocked(projectKey).mockImplementation(async path => path === '/home-alias' ? '/home' : path);
    vi.mocked(listHelpersEverywhere).mockResolvedValue([
      { projectPath: '/home-alias', config: agent('local', { parentAgentId: 'parent' }) },
      { projectPath: '/locked', config: failed },
      { projectPath: '/remote', config: saved },
      { projectPath: '/remote', config: agent('retired', fields) },
      { projectPath: '/remote', config: second },
    ]);
    // One indexed helper was disposed before the current project rows were read.
    vi.mocked(readAgents).mockResolvedValueOnce([failed]).mockResolvedValueOnce([saved, other, disposed, second]);
    const error = new Error('locked');
    vi.mocked(writeAgents).mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    await releaseForeignHelpersOf('/home', 'parent');
    expect(listHelpersEverywhere).toHaveBeenCalledExactlyOnceWith('/home', 'parent');
    expect(vi.mocked(readAgents).mock.calls).toEqual([['/locked'], ['/remote']]);
    expect(vi.mocked(writeAgents).mock.calls).toEqual([
      ['/locked', [agent('failed')]],
      ['/remote', [agent('saved'), other, disposed, agent('second')]],
    ]);
    expect(logFailure).toHaveBeenCalledWith('core:agent-config', expect.any(String), error, {
      deletedId: 'parent', helperProject: '/locked',
    });
    expect(vi.mocked(forgetAutoHelper).mock.calls).toEqual([['saved'], ['second']]);
  });
});

describe('releaseForeignHelpersOf in a reviewed delete', () => {
  const fields = { parentAgentId: 'parent', parentProjectPath: '/home' };
  const lapse = new Error('approval expired');
  let lapsed: boolean;
  let order: string[];
  const onEffect = vi.fn<() => void>();
  const guard = vi.fn(async (project: string, id: string) => { order.push(`check ${project} ${id}`); });
  const release = () => withDeleteReview(guard, () => releaseForeignHelpersOf('/home', 'parent'), onEffect,
    () => { if (lapsed) throw lapse; });

  beforeEach(() => {
    lapsed = false;
    order = [];
    vi.mocked(projectKey).mockImplementation(async path => path);
    vi.mocked(listHelpersEverywhere).mockResolvedValue([
      { projectPath: '/one', config: agent('a', fields) },
      { projectPath: '/one', config: agent('b', fields) },
      { projectPath: '/two', config: agent('c', fields) },
    ]);
    vi.mocked(readAgents).mockImplementation(async project => {
      order.push(`read ${project}`);
      return project === '/one' ? [agent('a', fields), agent('b', fields)] : [agent('c', fields)];
    });
    vi.mocked(writeAgents).mockImplementation(async project => { order.push(`write ${project}`); });
  });

  it('checks each helper before its project is changed', async () => {
    await release();
    expect(order).toEqual([
      'check /one a', 'check /one b', 'read /one', 'write /one',
      'check /two c', 'read /two', 'write /two',
    ]);
    expect(onEffect).toHaveBeenCalledTimes(2);
    expect(vi.mocked(forgetAutoHelper).mock.calls).toEqual([['a'], ['b'], ['c']]);
  });

  it('checks the record from the project read before releasing a foreign helper', async () => {
    const replacement = agent('b', { ...fields, createdAt: '2026-12-20' });
    vi.mocked(readAgents).mockResolvedValueOnce([agent('a', fields), replacement]);
    const checkRecord = vi.fn((_project: string, row: DurableAgentConfig) => {
      if (row.createdAt === replacement.createdAt) throw lapse;
    });
    await expect(withDeleteReview(guard, () => releaseForeignHelpersOf('/home', 'parent'), onEffect, undefined,
      { force: false, checkRecord })).rejects.toBe(lapse);
    expect(checkRecord).toHaveBeenCalledWith('/one', replacement, 'release');
    expect(onEffect).not.toHaveBeenCalled();
    expect(writeAgents).not.toHaveBeenCalled();
    expect(replacement.parentAgentId).toBe('parent');
  });

  it('releases nothing when approval lapses during the read', async () => {
    vi.mocked(readAgents).mockImplementationOnce(async () => { lapsed = true; return [agent('a', fields)]; });
    await expect(release()).rejects.toBe(lapse);
    expect(writeAgents).not.toHaveBeenCalled();
    expect(forgetAutoHelper).not.toHaveBeenCalled();
    expect(onEffect).not.toHaveBeenCalled();
    expect(appLog).not.toHaveBeenCalled();
  });

  it('releases no further project when approval lapses after one write', async () => {
    vi.mocked(writeAgents).mockImplementationOnce(async () => { lapsed = true; });
    await expect(release()).rejects.toBe(lapse);
    expect(writeAgents).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forgetAutoHelper).mock.calls).toEqual([['a'], ['b']]);
  });

  it('refuses a project holding a helper that was not reviewed, outside the best-effort catch', async () => {
    const refusal = new Error('This target was not in the approved review.');
    guard.mockImplementation(async (_project, id) => { if (id === 'c') throw refusal; });
    await expect(release()).rejects.toBe(refusal);
    expect(vi.mocked(readAgents).mock.calls).toEqual([['/one']]);
    expect(vi.mocked(writeAgents).mock.calls.map(([project]) => project)).toEqual(['/one']);
    expect(logFailure).not.toHaveBeenCalled();
  });

  it.each(['read', 'write'])('goes on to the next project after a failed %s', async step => {
    const error = new Error('locked');
    if (step === 'read') vi.mocked(readAgents).mockRejectedValueOnce(error);
    else vi.mocked(writeAgents).mockRejectedValueOnce(error);
    await release();
    expect(writeAgents).toHaveBeenLastCalledWith('/two', [agent('c')]);
    expect(vi.mocked(forgetAutoHelper).mock.calls).toEqual([['c']]);
    expect(logFailure).toHaveBeenCalledExactlyOnceWith('core:agent-config', expect.any(String), error, {
      deletedId: 'parent', helperProject: '/one',
    });
  });
});

describe('afterDeletion', () => {
  it('runs only the current cleanup, until unregistered', async () => {
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const undoFirst = setDeletionCleanup(first);
    const undoSecond = setDeletionCleanup(second);
    undoFirst();
    try {
      await afterDeletion('gone');
    } finally {
      undoSecond();
    }
    await afterDeletion('later');
    expect(logFailure).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith('gone');
  });

  it('logs a rejected cleanup without rejecting deletion', async () => {
    const error = new Error('cleanup failed');
    const undo = setDeletionCleanup(async () => { throw error; });
    try {
      await afterDeletion('gone');
      expect(logFailure).toHaveBeenCalledWith('core:agent-config', expect.any(String), error, { agentId: 'gone' });
    } finally {
      undo();
    }
  });
});
