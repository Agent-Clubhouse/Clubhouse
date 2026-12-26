import { describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { readAgents, writeAgents } from './agent-config-store';
import { afterDeletion, releaseForeignHelpersOf, releaseHelpersOf, setDeletionCleanup } from './agent-ending';
import { projectKey } from './agent-ids';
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
