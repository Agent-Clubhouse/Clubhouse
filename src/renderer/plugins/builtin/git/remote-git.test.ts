import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock remoteProjectStore before importing
vi.mock('../../../stores/remoteProjectStore', () => ({
  isRemoteProjectId: (id: string) => id.startsWith('remote||'),
  parseNamespacedId: (id: string) => {
    if (!id.startsWith('remote||')) return null;
    const rest = id.slice('remote||'.length);
    const sep = rest.indexOf('||');
    if (sep === -1) return null;
    return { satelliteId: rest.slice(0, sep), agentId: rest.slice(sep + 2) };
  },
}));

import { createGitOps } from './remote-git';

describe('createGitOps', () => {
  beforeEach(() => {
    // Reset window.clubhouse mock
    (globalThis as any).window = {
      clubhouse: {
        git: {
          info: vi.fn().mockResolvedValue({ branch: 'main', status: [] }),
          diff: vi.fn().mockResolvedValue({ original: '', modified: '' }),
        },
        annexClient: {
          gitOperation: vi.fn().mockResolvedValue({}),
        },
      },
    };
  });

  describe('local project', () => {
    it('routes info through window.clubhouse.git.info', async () => {
      const git = createGitOps('/my/project', 'proj-123');
      await git.info();
      expect(window.clubhouse.git.info).toHaveBeenCalledWith('/my/project');
    });

    it('routes diff through window.clubhouse.git.diff', async () => {
      const git = createGitOps('/my/project', 'proj-123');
      await git.diff('src/index.ts', true);
      expect(window.clubhouse.git.diff).toHaveBeenCalledWith('/my/project', 'src/index.ts', true);
    });
  });

  describe('remote project', () => {
    const remoteProjectId = 'remote||sat-abc||proj-xyz';

    it('routes info through annexClient.gitOperation', async () => {
      const git = createGitOps('__remote__', remoteProjectId);
      await git.info();
      expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith(
        'sat-abc', 'proj-xyz', { operation: 'info' },
      );
    });

    it('routes diff through annexClient.gitOperation', async () => {
      const git = createGitOps('__remote__', remoteProjectId);
      await git.diff('src/index.ts', true);
      expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith(
        'sat-abc', 'proj-xyz', { operation: 'diff', file: 'src/index.ts', staged: true },
      );
    });

    it('targets an unowned remote worktree using opaque worktreeId without agentId or raw path (#4669)', async () => {
      const wtId = `wt_${'c'.repeat(24)}`;
      const git = createGitOps('__remote__', remoteProjectId, undefined, wtId);
      await git.info();
      expect(window.clubhouse.annexClient.gitOperation).toHaveBeenLastCalledWith(
        'sat-abc', 'proj-xyz', { operation: 'info', worktreeId: wtId },
      );
      await git.diff('unowned.txt', false);
      expect(window.clubhouse.annexClient.gitOperation).toHaveBeenLastCalledWith(
        'sat-abc', 'proj-xyz', { operation: 'diff', worktreeId: wtId, file: 'unowned.txt', staged: false },
      );
      expect(() => createGitOps('__remote__', remoteProjectId, undefined, '/raw/path')).toThrow('Invalid remote worktree ID');
    });
  });

  it('treats undefined projectId as local', async () => {
    const git = createGitOps('/my/project');
    await git.info();
    expect(window.clubhouse.git.info).toHaveBeenCalledWith('/my/project');
  });
});
