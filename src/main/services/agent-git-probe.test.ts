import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

vi.mock('./git-repo', () => ({
  findGitCommonDir: vi.fn(),
  probeGitRepo: vi.fn(),
}));
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { creationInsideGitRepo, gitCommonDirOrNone } from './agent-git';
import { findGitCommonDir, probeGitRepo } from './git-repo';
import { appLog } from './log-service';

describe('agent-git repository probe hardening (#6810)', () => {
  let root = '';
  let project = '';

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-git-probe-')));
    project = path.join(root, 'project');
    fs.mkdirSync(project);
  });

  afterEach(() => {
    removeTestTempDirSync(root);
  });

  it('recovers when the first findGitCommonDir returns null, the probe succeeds, and the second lookup succeeds', async () => {
    const commonDir = path.join(project, '.git');
    vi.mocked(findGitCommonDir)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(commonDir);
    vi.mocked(probeGitRepo).mockResolvedValueOnce({ inside: true });

    expect(await gitCommonDirOrNone(project)).toBe(commonDir);
    expect(findGitCommonDir).toHaveBeenCalledTimes(2);
    expect(probeGitRepo).toHaveBeenCalledTimes(1);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('throws when the probe confirms a repository but the second findGitCommonDir lookup still returns null', async () => {
    vi.mocked(findGitCommonDir)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    vi.mocked(probeGitRepo).mockResolvedValueOnce({ inside: true });

    await expect(gitCommonDirOrNone(project)).rejects.toThrow('Git could not report where the repository is.');
    expect(findGitCommonDir).toHaveBeenCalledTimes(2);
  });

  it('uses repository-probe wording (not agent-creation wording) when gitCommonDirOrNone fails', async () => {
    vi.mocked(findGitCommonDir).mockResolvedValueOnce(null);
    vi.mocked(probeGitRepo).mockResolvedValue({
      error: { errorType: 'nonzero_exit', exitCode: 128, timedOut: false },
      detail: 'Git could not check the project (nonzero exit, exit 128).',
    });

    const err = await gitCommonDirOrNone(project).then(
      () => { throw new Error('Expected gitCommonDirOrNone to reject'); },
      (caught: unknown) => caught as Error,
    );
    expect(err.message).toContain('Could not verify the project with Git.');
    expect(err.message).not.toContain('Could not create the agent worktree');
    expect(probeGitRepo).toHaveBeenCalledTimes(2);

    const messages = vi.mocked(appLog).mock.calls.map(([, , msg]) => msg);
    expect(messages).toEqual(['Git repository probe failed', 'Git repository probe failed']);
  });

  it('keeps agent-creation wording and log message for creationInsideGitRepo failures', async () => {
    vi.mocked(probeGitRepo).mockResolvedValue({
      error: { errorType: 'nonzero_exit', exitCode: 128, timedOut: false },
      detail: 'Git could not check the project (nonzero exit, exit 128).',
    });

    await expect(creationInsideGitRepo(project)).rejects.toThrow('Could not create the agent worktree.');
    const messages = vi.mocked(appLog).mock.calls.map(([, , msg]) => msg);
    expect(messages).toEqual([
      'Git worktree probe failed during agent creation',
      'Git worktree probe failed during agent creation',
    ]);
  });
});
