vi.mock('./agent-folder-review', () => ({ agentFolderKind: vi.fn(async () => 'git') }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import {
  cancelDurableCreation, cleanupBranchFor, deleteCommitAndPush, deleteDurable,
  deleteForce, deleteSaveAsPatch, deleteUnregister, deleteWithCleanupBranch,
} from './agent-deletion';
import { withRemoteManagementAuthority } from './remote-management-authority';
import { prepareSaveAsPatch } from './agent-patch-delete';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { savePatchScope, type SavePatchScope } from './agent-worktree-removal';
import { execGitFileAsync } from './agent-git';
import * as save from './save-worktree-before-delete';

const store = vi.hoisted(() => ({
  settleCreationRecovery: vi.fn(), readAgentsEntry: vi.fn(), readAgents: vi.fn(), writeAgents: vi.fn(), getDurableConfig: vi.fn(),
  clearHelperLink: (row: DurableAgentConfig) => { delete row.parentAgentId; },
}));
const creation = vi.hoisted(() => ({
  activeCreations: new Map<string, { projectPath: string }>(),
  stopDurableCreation: vi.fn(), isCreationOwnedElsewhere: vi.fn(),
  creationInProgressResult: vi.fn(), isDurableCreationActive: vi.fn(),
}));
const effects = vi.hoisted(() => ({
  assertAgentFolderRemovalReady: vi.fn(), removeScratchWorktrees: vi.fn(),
  removeAgentWorktree: vi.fn(), helpersEnded: vi.fn(), releaseForeignHelpersOf: vi.fn(),
  dropGrantRequestsFor: vi.fn(), forgetDelivery: vi.fn(), removeAgentChatMedia: vi.fn(),
  removeAgentTranscripts: vi.fn(), afterDeletion: vi.fn(), captureHelperUsage: vi.fn(), dispose: vi.fn(),
}));

vi.mock('./agent-config-queries', () => store);
vi.mock('./agent-config-store', () => store);
vi.mock('./agent-durable-creation', () => creation);
vi.mock('./agent-ending', async (original) => ({
  ...await original<typeof import('./agent-ending')>(), ...effects,
}));
vi.mock('./helper-auto-state', () => ({}));
vi.mock('./agent-ids', () => ({}));
vi.mock('./agent-loss-checks', () => ({ removeScratchWorktrees: effects.removeScratchWorktrees }));
vi.mock('./agent-worktree-removal', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  return {
    savePatchScope: new AsyncLocalStorage<SavePatchScope>(),
    assertAgentFolderRemovalReady: effects.assertAgentFolderRemovalReady,
    removeAgentWorktree: effects.removeAgentWorktree,
  };
});
vi.mock('./agent-runtime/chat-media-retention', () => effects);
vi.mock('./agent-runtime/chat-transcript', () => effects);
vi.mock('./grant-requests', () => effects);
vi.mock('./managed-agents/delivery-records', () => effects);
vi.mock('./helper-evals-capture', () => effects);
vi.mock('./helper-evals-store', () => ({
  captureHelperEval: (run: (store: typeof effects) => void) => run(effects),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-git', () => ({ execGitFileAsync: vi.fn() }));
vi.mock('./save-worktree-before-delete', async (original) => ({
  ...await original<typeof import('./save-worktree-before-delete')>(),
  saveWorktreeBeforeDelete: vi.fn(), planWorktreeSessionConfigSave: vi.fn(), assertNoHiddenGitEdits: vi.fn(),
  assertTreeSessionConfigClassifiable: vi.fn(), assertNoUnpushedSessionConfigCommits: vi.fn(),
}));
vi.mock('./agent-patch-delete', async (original) => ({
  ...await original<typeof import('./agent-patch-delete')>(), prepareSaveAsPatch: vi.fn(),
}));
vi.mock('./agent-registry', () => ({}));
vi.mock('./agent-system', () => ({}));
vi.mock('./clubhouse-delivered-files', () => ({}));
vi.mock('./project-store', () => ({}));
vi.mock('./agent-runtime/checkpoints', () => ({}));
vi.mock('./read-only-repository-changes', () => ({}));

const project = 'project';
const id = 'worker';
const branch = { status: 'kept', reason: 'unmerged' };
let agent: DurableAgentConfig;

function rows(...agents: DurableAgentConfig[]) {
  store.readAgentsEntry.mockResolvedValue({ agents, agentsById: new Map(agents.map(a => [a.id, a])) });
  store.readAgents.mockResolvedValue(agents);
}

beforeEach(() => {
  agent = { id, name: 'Ada', createdAt: '2026-01-01', color: 'blue', worktreePath: 'tree', branch: 'old/standby' };
  rows(agent);
  store.getDurableConfig.mockResolvedValue(agent);
  effects.removeAgentWorktree.mockResolvedValue(branch);
  vi.mocked(save.saveWorktreeBeforeDelete).mockResolvedValue({ committed: true, pushed: true });
});
afterEach(() => {
  creation.activeCreations.clear();
  vi.restoreAllMocks();
});

describe('durable deletion', () => {
  it('refuses a creation owned by another window, even with force', async () => {
    agent.creation = { state: 'creating', startedAt: agent.createdAt };
    creation.isCreationOwnedElsewhere.mockReturnValue(true);
    for (const remove of [deleteForce, deleteUnregister]) {
      expect(await remove(project, id)).toMatchObject({ ok: false, message: expect.stringContaining('another Clubhouse window') });
    }
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('never uses the old review for a new agent registered while creation recovery finishes', async () => {
    agent.creation = { state: 'creating', startedAt: agent.createdAt };
    creation.isCreationOwnedElsewhere.mockReturnValue(false);
    store.settleCreationRecovery.mockImplementationOnce(async () => {
      rows({ ...agent, createdAt: '2026-02-01', creation: undefined });
    });
    expect(await deleteForce(project, id)).toMatchObject({ ok: false, message: expect.stringContaining('changed') });
    expect(store.settleCreationRecovery).toHaveBeenCalledWith(project, agent);
    expect(effects.removeScratchWorktrees).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('rechecks review after stopping creation and before removing the worktree', async () => {
    const guard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('stale'));
    const result = await withDeleteReview(guard, () => deleteForce(project, id));
    expect(result).toEqual({ ok: false, message: 'stale' });
    expect(creation.stopDurableCreation).toHaveBeenCalledWith(project, id);
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('retains scratch worktrees and membership when folder review refuses even a forced delete', async () => {
    effects.assertAgentFolderRemovalReady.mockRejectedValueOnce(new Error('review this folder'));
    expect(await deleteForce(project, id)).toEqual({ ok: false, message: 'review this folder' });
    expect(effects.assertAgentFolderRemovalReady).toHaveBeenCalledWith(project, agent);
    expect(effects.removeScratchWorktrees).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(effects.forgetDelivery).not.toHaveBeenCalled();
  });

  it('rechecks the deletion review after inspecting the folder and before scratch cleanup', async () => {
    let valid = true;
    effects.assertAgentFolderRemovalReady.mockImplementationOnce(async () => { valid = false; });
    const result = await withDeleteReview(async () => {
      if (!valid) throw new Error('stale');
    }, () => deleteForce(project, id));
    expect(result).toEqual({ ok: false, message: 'stale' });
    expect(effects.removeScratchWorktrees).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it.each(['force', 'unregister'] as const)('checks every local release after waiting (%s)', async mode => {
    const late = { ...agent, id: 'late', parentAgentId: id };
    const current = [agent, late];
    store.readAgents.mockResolvedValue(current);
    const checkRecord = vi.fn((_project: string, row: DurableAgentConfig) => {
      if (row.id === 'late') throw new Error('not approved');
    });
    const progress = new Set<DeleteReviewProgress>();
    const remove = () => withDeleteReview(vi.fn(), () => mode === 'force' ? deleteForce(project, id) : deleteUnregister(project, id),
      undefined, undefined, { force: true, progress, checkRecord });
    if (mode === 'force') expect(await remove()).toEqual({ ok: false, message: 'not approved' });
    else await expect(remove()).rejects.toThrow('not approved');
    expect(checkRecord).toHaveBeenCalledWith(project, agent, 'remove');
    expect(checkRecord).toHaveBeenCalledWith(project, late, 'release');
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(effects.helpersEnded).not.toHaveBeenCalled();
    expect(late.parentAgentId).toBe(id);
    expect(progress.size).toBe(0);
  });

  it.each(['media', 'transcript'] as const)('keeps the completed record removal if the %s operation later loses approval', async phase => {
    let live = true;
    const stop = async (_id: string, check: () => void) => {
      await Promise.resolve();
      live = false;
      check();
    };
    (phase === 'media' ? effects.removeAgentChatMedia : effects.removeAgentTranscripts).mockImplementationOnce(stop);
    const progress = new Set<DeleteReviewProgress>();
    const result = await withDeleteReview(vi.fn(), () => deleteForce(project, id), undefined,
      () => { if (!live) throw new Error('expired'); }, { force: false, progress });
    expect(result).toEqual({ ok: false, message: 'expired' });
    expect(progress.has('removed')).toBe(true);
    if (phase === 'media') expect(effects.removeAgentTranscripts).not.toHaveBeenCalled();
    expect(effects.afterDeletion).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('preserves concurrent additions, releases helpers and reports the branch after forced disposal', async () => {
    agent.parentAgentId = 'owner';
    const child = { ...agent, id: 'child', parentAgentId: id };
    const other = { ...agent, id: 'other' };
    store.readAgents.mockResolvedValue([agent, child, other]);
    const effect = vi.fn();
    const result = await withDeleteReview(vi.fn(), () => deleteForce(project, id), effect);
    expect(result).toMatchObject({ ok: true, branch });
    expect(effects.assertAgentFolderRemovalReady).toHaveBeenCalledBefore(effects.removeScratchWorktrees);
    expect(effects.removeScratchWorktrees).toHaveBeenCalledBefore(effects.removeAgentWorktree);
    expect(effects.removeAgentWorktree).toHaveBeenCalledWith(project, agent, undefined);
    expect(effects.removeAgentWorktree).toHaveBeenCalledBefore(store.readAgents);
    expect(effect).toHaveBeenCalledBefore(store.writeAgents);
    expect(store.writeAgents).toHaveBeenCalledWith(project, [{ ...child, parentAgentId: undefined }, other]);
    expect(effects.dispose).toHaveBeenCalledWith(id, true, { dirty: 0, unpushed: 0, unmerged: null });
    expect(effects.captureHelperUsage).toHaveBeenCalledWith(id, { final: true });
    expect(effects.helpersEnded).toHaveBeenCalledWith([id, 'child']);
    expect(effects.dropGrantRequestsFor).toHaveBeenCalledWith(id);
    expect(effects.forgetDelivery).toHaveBeenCalledWith(id);
    expect(effects.releaseForeignHelpersOf).toHaveBeenCalledWith(project, id);
    expect(store.writeAgents).toHaveBeenCalledBefore(effects.helpersEnded);
    expect(effects.releaseForeignHelpersOf).toHaveBeenCalledBefore(effects.removeAgentChatMedia);
    expect(effects.removeAgentChatMedia).toHaveBeenCalledBefore(effects.removeAgentTranscripts);
    expect(effects.removeAgentTranscripts).toHaveBeenCalledBefore(effects.afterDeletion);
  });

  it('keeps membership and reports removal failure without releasing helpers', async () => {
    effects.removeAgentWorktree.mockRejectedValue(new Error('worktree busy'));
    expect(await deleteForce(project, id)).toEqual({ ok: false, message: 'worktree busy' });
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(effects.helpersEnded).not.toHaveBeenCalled();
    expect(effects.releaseForeignHelpersOf).not.toHaveBeenCalled();
  });

  it('keeps a native write failure out of a reviewed result after worktree removal', async () => {
    store.writeAgents.mockRejectedValueOnce(new Error('write failed at /private/agent-records'));
    const result = await withDeleteReview(vi.fn(), () => deleteForce(project, id));
    expect(result).toEqual({ ok: false, message: expect.stringContaining('Check its status and files') });
    expect(JSON.stringify(result)).not.toContain('/private/');
    expect(effects.removeAgentWorktree).toHaveBeenCalledOnce();
    expect(effects.removeAgentChatMedia).not.toHaveBeenCalled();
  });

  it('stops cleanup if membership could not be written after worktree removal', async () => {
    store.writeAgents.mockRejectedValue(new Error('write failed'));
    expect(await deleteForce(project, id)).toEqual({ ok: false, message: 'write failed' });
    expect(effects.removeAgentWorktree).toHaveBeenCalledOnce();
    expect(effects.helpersEnded).not.toHaveBeenCalled();
    expect(effects.dropGrantRequestsFor).not.toHaveBeenCalled();
    expect(effects.removeAgentChatMedia).not.toHaveBeenCalled();
  });

  it('never erases globally keyed chat or grants for an id missing from this project', async () => {
    rows();
    expect(await deleteUnregister(project, id)).toMatchObject({ ok: true });
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(effects.dropGrantRequestsFor).not.toHaveBeenCalled();
    expect(effects.removeAgentChatMedia).not.toHaveBeenCalled();
    expect(effects.removeAgentTranscripts).not.toHaveBeenCalled();
    expect(effects.afterDeletion).not.toHaveBeenCalled();
  });
});

describe('saving work before deletion', () => {
  it('keeps the worktree and membership on push failure', async () => {
    vi.mocked(save.saveWorktreeBeforeDelete).mockRejectedValue(new Error('push failed'));
    expect(await deleteCommitAndPush(project, id)).toMatchObject({ ok: false, message: expect.stringContaining('push failed') });
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('checks the existing cleanup ref before switching to it and saving', async () => {
    const git = vi.mocked(execGitFileAsync);
    git.mockResolvedValueOnce('a'.repeat(40) + '\n').mockResolvedValueOnce('origin\n')
      .mockRejectedValueOnce(new Error('already exists')).mockResolvedValueOnce('');
    expect(await deleteWithCleanupBranch(project, id)).toEqual({ ok: true, message: 'Saved to Ada/cleanup and deleted' });
    expect(save.planWorktreeSessionConfigSave).toHaveBeenCalledBefore(git);
    expect(save.assertNoHiddenGitEdits).toHaveBeenCalledBefore(git);
    expect(save.assertTreeSessionConfigClassifiable).toHaveBeenCalledWith('tree', 'refs/heads/Ada/cleanup');
    expect(save.assertNoUnpushedSessionConfigCommits).toHaveBeenCalledWith('tree', 'refs/heads/Ada/cleanup');
    expect(git).toHaveBeenNthCalledWith(1, ['rev-parse', '--verify', '--quiet', 'refs/heads/Ada/cleanup^{commit}'], 'tree');
    expect(git).toHaveBeenNthCalledWith(3, ['checkout', '-b', 'Ada/cleanup'], 'tree');
    expect(git).toHaveBeenLastCalledWith(['checkout', 'Ada/cleanup'], 'tree');
    expect(save.saveWorktreeBeforeDelete).toHaveBeenCalledWith('tree', agent, expect.objectContaining({ branch: 'Ada/cleanup' }));
    expect(save.saveWorktreeBeforeDelete).toHaveBeenCalledBefore(effects.removeAgentWorktree);
  });
});

describe('creation and membership boundaries', () => {
  it('distinguishes inactive cancellation from a creation that finished while stopping', async () => {
    creation.stopDurableCreation.mockResolvedValueOnce(false);
    expect(await cancelDurableCreation(project, id)).toBe(false);
    expect(store.readAgentsEntry).not.toHaveBeenCalled();

    creation.activeCreations.set(id, { projectPath: project });
    creation.stopDurableCreation.mockImplementationOnce(async () => {
      creation.activeCreations.delete(id);
      return true;
    });
    expect(await cancelDurableCreation('./project', id)).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledWith(project, []);
  });

  it('waits for creation cleanup and skips saving or deleting an already removed worktree', async () => {
    creation.isDurableCreationActive.mockReturnValue(true);
    creation.stopDurableCreation.mockImplementation(async () => {
      await Promise.resolve();
      rows();
      return true;
    });
    expect(await deleteCommitAndPush(project, id)).toEqual({ ok: true, message: 'Creation cancelled' });
    expect(creation.stopDurableCreation).toHaveBeenCalledWith(project, id);
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(save.saveWorktreeBeforeDelete).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('distinguishes a missing record from a registered agent without a worktree', async () => {
    rows();
    expect(await deleteWithCleanupBranch(project, id)).toEqual({ ok: false, message: 'Agent not found' });
    expect(store.writeAgents).not.toHaveBeenCalled();
    delete agent.worktreePath;
    rows(agent);
    expect(await deleteWithCleanupBranch(project, id)).toEqual({ ok: true, message: 'Deleted (no worktree)' });
    expect(store.writeAgents).toHaveBeenCalledWith(project, []);
    expect(execGitFileAsync).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('refuses to unregister a local creation without touching membership', async () => {
    const refused = { ok: false, message: 'busy' };
    creation.creationInProgressResult.mockReturnValue(refused);
    expect(await deleteUnregister(project, id)).toBe(refused);
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(creation.stopDurableCreation).not.toHaveBeenCalled();
  });

  it('unregisters under review, keeping files and releasing both local and foreign helpers', async () => {
    agent.parentAgentId = 'owner';
    rows(agent, { ...agent, id: 'child', parentAgentId: id });
    const guard = vi.fn(), effect = vi.fn();
    const result = await withDeleteReview(guard, () => deleteUnregister(project, id), effect);
    expect(result).toMatchObject({ ok: true, branch: { status: 'kept', reason: 'worktree kept' } });
    expect(guard).toHaveBeenCalledWith(project, id);
    expect(guard).toHaveBeenCalledBefore(effect);
    expect(effect).toHaveBeenCalledBefore(store.writeAgents);
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
    expect(effects.helpersEnded).toHaveBeenCalledWith([id, 'child']);
    expect(effects.forgetDelivery).toHaveBeenCalledWith(id);
    expect(effects.releaseForeignHelpersOf).toHaveBeenCalledWith(project, id);
    expect(effects.dispose).toHaveBeenCalledWith(id, false, { dirty: 0, unpushed: 0, unmerged: null });
    expect(effects.captureHelperUsage).toHaveBeenCalledWith(id, { final: true });
    expect(effects.removeAgentChatMedia).toHaveBeenCalledWith(id, expect.any(Function));
    expect(effects.removeAgentTranscripts).toHaveBeenCalledWith(id, expect.any(Function));
    expect(effects.afterDeletion).toHaveBeenCalledWith(id);
  });

  it.each(['force', 'unregister'])('ends connections but keeps the chat if a foreign release refuses after the write (%s)', async remove => {
    effects.releaseForeignHelpersOf.mockRejectedValueOnce(new Error('approval expired'));
    if (remove === 'force') expect(await deleteForce(project, id)).toEqual({ ok: false, message: 'approval expired' });
    else await expect(deleteUnregister(project, id)).rejects.toThrow('approval expired');
    expect(store.writeAgents).toHaveBeenCalledOnce();
    expect(effects.dropGrantRequestsFor).toHaveBeenCalledWith(id);
    expect(effects.helpersEnded).toHaveBeenCalledWith([id]);
    expect(effects.forgetDelivery).toHaveBeenCalledWith(id);
    expect(effects.afterDeletion).toHaveBeenCalledExactlyOnceWith(id);
    expect(effects.removeAgentChatMedia).not.toHaveBeenCalled();
    expect(effects.removeAgentTranscripts).not.toHaveBeenCalled();
  });

  it('stops at the next chat removal if approval expires during media cleanup', async () => {
    let live = true;
    effects.removeAgentChatMedia.mockImplementationOnce(async () => { live = false; });
    const result = await withDeleteReview(vi.fn(), () => deleteForce(project, id), undefined, () => {
      if (!live) throw new Error('approval expired');
    });
    expect(result).toEqual({ ok: false, message: 'approval expired' });
    expect(effects.removeAgentChatMedia).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function));
    expect(effects.removeAgentTranscripts).not.toHaveBeenCalled();
    expect(effects.afterDeletion).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('revalidates remote authority after foreign release and before chat cleanup', async () => {
    let live = true;
    effects.releaseForeignHelpersOf.mockImplementation(async () => { live = false; });
    const result = await withRemoteManagementAuthority(() => {
      if (!live) throw new Error('disconnected');
    }, () => deleteForce(project, id));
    expect(result).toEqual({ ok: false, message: 'disconnected' });
    expect(store.writeAgents).toHaveBeenCalledOnce();
    expect(effects.removeAgentChatMedia).not.toHaveBeenCalled();
    expect(effects.removeAgentTranscripts).not.toHaveBeenCalled();
  });

  it('reports branch disposition only after final cleanup, without counting disposal twice', async () => {
    agent.parentAgentId = 'owner';
    agent.disposedAt = agent.createdAt;
    const finished = vi.fn(), report = vi.fn();
    effects.afterDeletion.mockImplementation(async () => { await Promise.resolve(); finished(); });
    await deleteDurable(project, id, report);
    expect(finished).toHaveBeenCalledBefore(report);
    expect(report).toHaveBeenCalledWith(branch);
    expect(effects.dispose).not.toHaveBeenCalled();
    expect(effects.captureHelperUsage).not.toHaveBeenCalled();
  });
});

describe('branch selection and save failures', () => {
  it.each([
    ['Renamed', 'team/standby', id, 'Renamed/cleanup'],
    ['bad name', 'team/standby', id, 'team/cleanup'],
    ['-unsafe', 'team/feature', id, 'worker/cleanup'],
    ['bad name', 'CON/standby', '../invalid', 'clubhouse-agent/cleanup'],
  ])('chooses a safe cleanup ref for %s on %s', (name, ref, agentId, expected) => {
    expect(cleanupBranchFor({ name, branch: ref, id: agentId })).toBe(expected);
  });

  it('saves on the current branch before deletion, preserving the local-only outcome', async () => {
    vi.mocked(save.saveWorktreeBeforeDelete).mockResolvedValue({ committed: true, pushed: false });
    expect(await deleteCommitAndPush(project, id)).toMatchObject({ ok: true, message: expect.stringContaining('locally') });
    expect(save.saveWorktreeBeforeDelete).toHaveBeenCalledWith('tree', agent, { commitMessage: 'Save work before deletion' });
    expect(save.saveWorktreeBeforeDelete).toHaveBeenCalledBefore(effects.removeAgentWorktree);
    expect(store.writeAgents).toHaveBeenCalledOnce();
  });

  it('refuses unsafe HEAD before creating a new remote-bound cleanup branch', async () => {
    const git = vi.mocked(execGitFileAsync);
    git.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce('origin');
    vi.mocked(save.assertNoUnpushedSessionConfigCommits).mockRejectedValue(new Error('private config'));
    const result = await deleteWithCleanupBranch(project, id);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('private config') });
    expect(save.assertNoUnpushedSessionConfigCommits).toHaveBeenCalledWith('tree', 'HEAD');
    expect(git).toHaveBeenCalledTimes(2);
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('redacts checkout errors without claiming that the branch changed', async () => {
    vi.mocked(execGitFileAsync).mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce(' \n')
      .mockRejectedValueOnce(new Error('exists')).mockRejectedValueOnce(new Error('blocked token=private'));
    const result = await deleteWithCleanupBranch(project, id);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('blocked token=***');
    expect(result.message).not.toContain('now on');
    expect(save.assertNoUnpushedSessionConfigCommits).not.toHaveBeenCalled();
    expect(save.saveWorktreeBeforeDelete).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
  });

  it('leaves the worktree on the cleanup branch when the save fails after checkout', async () => {
    vi.mocked(execGitFileAsync).mockResolvedValue('');
    vi.mocked(save.saveWorktreeBeforeDelete).mockRejectedValue(new Error('commit failed'));
    const result = await deleteWithCleanupBranch(project, id);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('now on Ada/cleanup') });
    expect(execGitFileAsync).toHaveBeenLastCalledWith(['checkout', '-b', 'Ada/cleanup'], 'tree');
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(effects.removeAgentWorktree).not.toHaveBeenCalled();
  });
});

describe('save as patch', () => {
  let scope: SavePatchScope;
  beforeEach(() => {
    scope = {
      savePath: 'work.patch', witness: { real: 'tree', file: 'tree', identity: 'original' },
      removalAttempted: false, worktreeRemoved: false, recordRemoved: false,
      check: vi.fn(), beforeRemoval: vi.fn(), patchIntact: () => true,
    };
  });
  const remove = (path = scope.savePath) => savePatchScope.run(scope, () => deleteSaveAsPatch(project, id, path));

  it('uses the prepared patch and rechecks the record on both sides of worktree removal', async () => {
    vi.mocked(prepareSaveAsPatch).mockResolvedValue({
      current: vi.fn(), failure: vi.fn(), run: operation => savePatchScope.run(scope, operation),
    });
    const fresh = { ...agent };
    effects.removeAgentWorktree.mockImplementation(async () => {
      scope.removalAttempted = scope.worktreeRemoved = true;
      store.readAgents.mockResolvedValue([fresh]);
      return branch;
    });
    const result = await deleteSaveAsPatch(project, id, scope.savePath);
    expect(prepareSaveAsPatch).toHaveBeenCalledWith(project, id, scope.savePath);
    expect(scope.check).toHaveBeenCalledBefore(creation.stopDurableCreation);
    expect(vi.mocked(scope.check).mock.calls).toEqual([[project, id], [project, id, agent], [project, id, fresh]]);
    expect(vi.mocked(scope.check).mock.calls[2][2]).toBe(fresh);
    expect(scope.recordRemoved).toBe(true);
    expect(result).toEqual({ ok: true, message: 'Patch saved to work.patch', branch });
  });

  it('refuses a changed destination or a reviewed deletion before stopping creation', async () => {
    expect(await remove('other.patch')).toMatchObject({ ok: false });
    expect(await withDeleteReview(vi.fn(), () => remove())).toMatchObject({ ok: false, message: expect.stringContaining('reviewed') });
    expect(creation.stopDurableCreation).not.toHaveBeenCalled();
  });

  it('keeps the record and discloses incomplete worktree removal', async () => {
    scope.removalAttempted = true;
    const result = await remove();
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('could not be moved to the Trash') });
    expect(effects.removeAgentWorktree).toHaveBeenCalledWith(project, agent, scope.witness);
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(scope.recordRemoved).toBe(false);
  });

  it('requires evidence of membership removal even when the record was already absent', async () => {
    rows();
    expect(await remove()).toMatchObject({ ok: false });
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('reports membership cleanup pending if writing fails after removal', async () => {
    scope.worktreeRemoved = true;
    store.writeAgents.mockRejectedValue(new Error('write failed'));
    expect(await remove()).toMatchObject({ ok: false, message: expect.stringContaining('membership cleanup remains pending') });
    expect(scope.recordRemoved).toBe(false);
  });
});
