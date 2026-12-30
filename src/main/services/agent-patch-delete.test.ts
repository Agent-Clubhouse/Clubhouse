import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { captureSavePatchPreview, prepareSaveAsPatch, savePatchFailure, withSavePatchPreview } from './agent-patch-delete';
import { scratchRoot } from './agent-scratch';
import { savePatchScope, type SavePatchScope } from './agent-worktree-removal';
import { withDeleteReview } from './delete-review-guard';
import { SavePatchError } from './save-patch-before-delete';

const deps = vi.hoisted(() => ({
  cache: new Map<string, { agentsById: Map<string, DurableAgentConfig> }>(),
  registrations: new Map<string, { cwd: string }>(),
  read: vi.fn(), running: vi.fn(), creating: vi.fn(), helpers: vi.fn(), witness: vi.fn(),
  projects: vi.fn(), log: vi.fn(), saved: vi.fn(),
  git: {
    sharedGitDir: vi.fn(), worktreeHead: vi.fn(), listIgnored: vi.fn(), patchBase: vi.fn(),
    snapshotWorktree: vi.fn(), worktreeTree: vi.fn(), writeProvenPatch: vi.fn(),
  },
}));
vi.mock('./agent-folder-review', () => ({ agentFolderKind: vi.fn(async () => 'git') }));
vi.mock('./log-service', () => ({ appLog: deps.log }));
vi.mock('./agent-running', () => ({ isAgentRunning: deps.running }));
vi.mock('./agent-durable-creation', () => ({ isDurableCreationActive: deps.creating }));
vi.mock('./agent-config-store', () => ({ configCache: deps.cache, readAgentsEntry: deps.read }));
vi.mock('./clubhouse-delivered-files', () => ({ witnessWorktree: deps.witness }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => deps.registrations } }));
vi.mock('./project-store', () => ({ peekProjectsChecked: deps.projects }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: deps.helpers }));
vi.mock('./agent-worktree-removal', () => ({ savePatchScope: new AsyncLocalStorage<SavePatchScope>() }));
vi.mock('./save-worktree-before-delete', () => ({}));
vi.mock('./save-patch-before-delete', async importOriginal => ({
  ...await importOriginal<typeof import('./save-patch-before-delete')>(), ...deps.git,
}));

const id = 'agent';
const git = deps.git;
const ignored = { digest: 'original', summary: { files: 0, folders: 0 } };
let project: string;
let root: string;
let destination: string;
let row: DurableAgentConfig;
const prepare = () => prepareSaveAsPatch(project, id, destination);
const preview = () => captureSavePatchPreview(project, id);

beforeEach(() => {
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'patch-project-')));
  root = path.join(project, 'worktree');
  fs.mkdirSync(root);
  destination = path.join(path.dirname(project), 'saved.patch');
  row = { id, name: 'Agent', color: 'blue', createdAt: '2026-01-01', worktreePath: root, branch: 'topic', branchStartSha: 'start' };
  const entry = { agentsById: new Map([[id, row]]) };
  deps.cache.set(project, entry);
  deps.read.mockResolvedValue(entry);
  deps.helpers.mockResolvedValue([]);
  deps.projects.mockResolvedValue({ readable: true, projects: [{ path: project }] });
  deps.witness.mockResolvedValue({ real: root, identity: 'original' });
  git.sharedGitDir.mockResolvedValue('shared');
  git.worktreeHead.mockResolvedValue({ commit: 'head', ref: 'refs/heads/topic' });
  git.patchBase.mockResolvedValue('base');
  git.listIgnored.mockResolvedValue(ignored);
  git.snapshotWorktree.mockResolvedValue('tree');
  git.worktreeTree.mockResolvedValue('tree');
  git.writeProvenPatch.mockResolvedValue(deps.saved);
});
afterEach(() => {
  deps.cache.clear();
  deps.registrations.clear();
  removeTestTempDirSync(project);
});

describe('plain patch admission', () => {
  it('rejects reviewed deletes before reading and again at the operation boundary', async () => {
    const guard = vi.fn();
    await expect(withDeleteReview(guard, preview)).rejects.toMatchObject({ code: 'reviewed_delete' });
    expect(deps.read).not.toHaveBeenCalled();
    const source = await preview();
    await withSavePatchPreview(source, vi.fn(), async () => {
      await expect(withDeleteReview(guard, prepare)).rejects.toMatchObject({ code: 'reviewed_delete' });
    });
    expect(git.writeProvenPatch).not.toHaveBeenCalled();
    const prepared = await prepare();
    const remove = vi.fn();
    await expect(withDeleteReview(guard, () => prepared.run(remove))).rejects.toMatchObject({ code: 'reviewed_delete' });
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ['active creation', 'creation_in_progress', () => deps.creating.mockReturnValue(true)],
    ['disposed row', 'finished_worktree_required', () => { row.disposedAt = '2026-01-02'; }],
    ['running agent', 'not_stopped', () => deps.running.mockImplementation(agent => agent === id)],
    ['missing folder identity', 'finished_worktree_required', () => deps.witness.mockResolvedValue({ real: root })],
    ['existing helper', 'has_helpers', () => deps.helpers.mockResolvedValue([{ id: 'child' }])],
    ['foreign repository', 'worktree_replaced', () => git.sharedGitDir.mockResolvedValueOnce('different')],
    ['switched branch', 'other_branch', () => git.worktreeHead.mockResolvedValue({ commit: 'head', ref: 'refs/heads/main' })],
    ['unregistered project', 'projects_unreadable', () => deps.projects.mockResolvedValue({ readable: true, projects: [] })],
    ['unreadable project list', 'projects_unreadable', () => deps.projects.mockResolvedValue({ readable: false, projects: [{ path: project }] })],
    ['nested project', 'project_in_worktree', () => deps.projects.mockResolvedValue({ readable: true, projects: [{ path: project }, { path: path.join(root, 'missing') }] })],
  ] as const)('refuses %s with %s before saving', async (_condition, code, arrange) => {
    arrange();
    await expect(prepare()).rejects.toMatchObject({ code });
    expect(git.writeProvenPatch).not.toHaveBeenCalled();
  });

  it('refuses a running sibling inside the worktree but permits one in a neighboring directory', async () => {
    deps.running.mockImplementation(agent => agent === 'sibling');
    deps.registrations.set('sibling', { cwd: root + '-other' });
    const source = await preview();
    deps.registrations.set('sibling', { cwd: path.join(root, 'sub') });
    expect(source.check).toThrow('not_stopped');
  });

  it('refuses to show a preview if the agent starts during the snapshot', async () => {
    git.snapshotWorktree.mockImplementationOnce(async () => {
      deps.running.mockReturnValue(true);
      return 'tree';
    });
    await expect(preview()).rejects.toMatchObject({ code: 'not_stopped' });
  });

  it('rechecks the dialog window before writing and when entering removal', async () => {
    const source = await preview();
    const current = vi.fn();
    const expire = () => { throw new Error('dialog closed'); };
    await withSavePatchPreview(source, current, async () => {
      current.mockImplementationOnce(expire);
      await expect(prepare()).rejects.toThrow('dialog closed');
      expect(git.writeProvenPatch).not.toHaveBeenCalled();
    });
    const patch = await withSavePatchPreview(source, current, prepare);
    current.mockImplementation(expire);
    const remove = vi.fn();
    await expect(patch.run(remove)).rejects.toThrow('dialog closed');
    expect(remove).not.toHaveBeenCalled();
  });

  it('requires a preview for ignored folders and binds its use to the displayed project and agent record', async () => {
    git.listIgnored.mockResolvedValue({ ...ignored, summary: { files: 0, folders: 1 } });
    await expect(prepare()).rejects.toMatchObject({ code: 'preview_required' });
    const source = await preview();
    await withSavePatchPreview(source, vi.fn(), async () => {
      await expect(prepareSaveAsPatch(project, 'other', destination)).rejects.toMatchObject({ code: 'agent_changed' });
      await expect(prepareSaveAsPatch(root, id, destination)).rejects.toMatchObject({ code: 'agent_changed' });
      await expect(prepareSaveAsPatch(project, id, destination, { ...row, branch: 'other' }))
        .rejects.toMatchObject({ code: 'agent_changed' });
      await prepare();
    });
    expect(git.writeProvenPatch).toHaveBeenCalledTimes(1);
    source.retire();
    expect(source.check).toThrow('agent_changed');
    await expect(prepare()).rejects.toMatchObject({ code: 'preview_required' });
  });
});

describe('proof before removal', () => {
  it('proves the captured patch before entering a single-use scope and admits only the first removal', async () => {
    const source = await preview();
    const admit = vi.fn();
    const patch = await withSavePatchPreview(source, vi.fn(), prepare, admit);
    expect(git.patchBase).toHaveBeenCalledWith(root, 'topic', 'start');
    expect(git.writeProvenPatch).toHaveBeenCalledWith(root, 'base', 'tree', destination, [project, scratchRoot()]);
    expect(admit).not.toHaveBeenCalled();
    const result = await patch.run(async () => {
      const scope = savePatchScope.getStore()!;
      expect(scope.witness).toEqual({ real: root, identity: 'original' });
      expect(deps.saved).toHaveBeenCalled();
      await scope.beforeRemoval();
      expect(deps.saved).toHaveBeenCalledBefore(admit);
      scope.removalAttempted = true;
      await scope.beforeRemoval();
      return 'removed';
    });
    expect(result).toBe('removed');
    expect(admit).toHaveBeenCalledTimes(1);
    expect(savePatchScope.getStore()).toBeUndefined();
    await expect(patch.run(vi.fn())).rejects.toMatchObject({ code: 'patch_changed' });
  });

  it.each(['snapshot', 'reread', 'commit', 'ignored at snapshot', 'ignored after reread'])('withholds admission after a changed %s', async change => {
    const admit = vi.fn();
    const patch = await withSavePatchPreview(await preview(), vi.fn(), prepare, admit);
    if (change === 'snapshot') git.snapshotWorktree.mockResolvedValue('different');
    if (change === 'reread') git.worktreeTree.mockResolvedValue('different');
    if (change === 'commit') git.worktreeHead.mockResolvedValue({ commit: 'new', ref: 'refs/heads/topic' });
    const changed = { ...ignored, digest: 'different' };
    if (change === 'ignored at snapshot') git.listIgnored.mockResolvedValueOnce(changed);
    if (change === 'ignored after reread') git.listIgnored.mockResolvedValueOnce(ignored).mockResolvedValueOnce(changed);
    await expect(patch.run(() => savePatchScope.getStore()!.beforeRemoval())).rejects.toMatchObject({ code: 'worktree_changed' });
    expect(admit).not.toHaveBeenCalled();
  });

  it('rechecks patch integrity after the last tree read before admitting removal', async () => {
    const admit = vi.fn();
    const patch = await withSavePatchPreview(await preview(), vi.fn(), prepare, admit);
    git.worktreeTree.mockImplementationOnce(async () => {
      deps.saved.mockImplementation(() => { throw new SavePatchError('patch_changed'); });
      return 'tree';
    });
    await expect(patch.run(() => savePatchScope.getStore()!.beforeRemoval())).rejects.toThrow('patch_changed');
    expect(admit).not.toHaveBeenCalled();
  });

  it('checks the live row and patch again and refuses a missing membership record', async () => {
    const patch = await prepare();
    await patch.run(async () => {
      const scope = savePatchScope.getStore()!;
      expect(() => scope.check(project, id, null)).toThrow('agent_changed');
      deps.saved.mockImplementation(() => { throw new SavePatchError('patch_changed'); });
      expect(patch.current).toThrow('patch_changed');
      expect(scope.patchIntact()).toBe(false);
      scope.removalAttempted = true;
      scope.branch = { status: 'kept' };
      const failure = patch.failure(new Error('private'));
      scope.branch.status = 'removed';
      expect(failure.message).toContain('original worktree disposition is unknown');
      expect(failure.message).not.toContain(destination);
      expect(failure.branch).toEqual({ status: 'kept' });
    });
    row.name = 'renamed';
    expect(patch.current).toThrow('agent_changed');
  });
});

describe('failure reporting', () => {
  it('logs only the classification and withholds raw failures', () => {
    const result = savePatchFailure(new Error('sensitive path'));
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Nothing was stopped or deleted') });
    expect(result.message).not.toContain('sensitive path');
    expect(deps.log.mock.calls).toEqual([['core:agent-config', 'info', expect.any(String), { meta: { reason: 'export_or_save_failed' } }]]);
  });

  it('distinguishes a proven partial removal from pending membership and later cleanup', async () => {
    const patch = await prepare();
    const failure = () => patch.failure(new SavePatchError('git_failed'));
    await patch.run(async () => {
      const scope = savePatchScope.getStore()!;
      scope.removalAttempted = true;
      expect(failure().message).toContain(`The patch at ${destination} is complete`);
      scope.worktreeRemoved = true;
      expect(failure().message).toContain('membership cleanup remains pending');
      scope.recordRemoved = true;
      expect(failure().message).toContain('later cleanup did not finish');
    });
  });
});
