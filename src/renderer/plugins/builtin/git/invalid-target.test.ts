import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRemoteGitScope } from './useGitScope';
import { createGitOps } from './remote-git';
import { createReviewGit } from '../../../features/agents/review/review-git';
import type { Agent, Project } from '../../../../shared/types';

describe('invalid remote Git selections fail closed', () => {
  const id = 'remote||host||project';
  const project = { id, path: '/same', name: 'Project' } as Project;
  beforeEach(() => { window.clubhouse.annexClient.gitOperation = vi.fn(); window.clubhouse.git.info = vi.fn(); });
  it.each(['remote||host', 'remote||||project', 'remote||host||', 'remote||host||project||extra'])('never uses local IPC for malformed project %s', (id) => {
    expect(() => createReviewGit('/same', id)).toThrow();
    expect(() => createGitOps('/same', id)).toThrow();
    expect(window.clubhouse.git.info).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.gitOperation).not.toHaveBeenCalled();
  });
  it.each(['missing-project', 'missing-agent', 'other-project', 'no-selection'])('blocks %s instead of falling back to root', async (state) => {
    const agent = state === 'other-project' ? { id: 'remote||host||agent', projectId: 'remote||host||other', worktreePath: '/same' } as Agent : undefined;
    const scope = resolveRemoteGitScope(id, state === 'missing-project' ? undefined : project, agent, state === 'no-selection' ? null : 'remote||host||agent', null);
    expect(scope?.blocked).toBe(true);
    await expect(createGitOps(scope!.cwd, id, scope?.agentId, scope?.blocked).stageAll()).rejects.toThrow('selection unavailable');
    expect(window.clubhouse.annexClient.gitOperation).not.toHaveBeenCalled();
    expect(window.clubhouse.git.info).not.toHaveBeenCalled();
  });
  it('accepts only explicit root selection without an agent', () => {
    expect(resolveRemoteGitScope(id, project, undefined, null, id)).toMatchObject({ kind: 'project', cwd: '/same' });
  });
});
