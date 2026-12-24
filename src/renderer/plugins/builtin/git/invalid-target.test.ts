import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGitOps } from './remote-git';
import { createReviewGit } from '../../../features/agents/review/review-git';

describe('invalid remote Git selections fail closed', () => {
  beforeEach(() => { window.clubhouse.annexClient.gitOperation = vi.fn(); window.clubhouse.git.info = vi.fn(); });
  it.each(['remote||host', 'remote||||project', 'remote||host||', 'remote||host||project||extra'])('never uses local IPC for malformed project %s', (id) => {
    expect(() => createReviewGit('/same', id)).toThrow();
    expect(() => createGitOps('/same', id)).toThrow();
    expect(window.clubhouse.git.info).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.gitOperation).not.toHaveBeenCalled();
  });
});
