/** Real Git and registered metadata only in disposable repositories. No removal, handoff or live project access. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ base: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.base }));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => 0 }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
import { inspectDeletePatchWorktree, type PatchInspectionTarget } from './delete-patch-worktree-read';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { generateDeletePatch } from './delete-patch-generator';
import * as protectedGit from './read-only-repository-changes';
import { DeletePatchPreparation } from './delete-patch-preparation';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
const nativeIt = process.platform === 'win32' ? it.skip : it;
const execute = promisify(execFile);
async function git(root: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await execute('git', ['-c', `core.hooksPath=${os.devNull}`, ...args], { cwd: root, env })).stdout.trim();
}
let project: string, worktree: string, base: string, allowed: boolean, original: PatchInspectionTarget;
let stores: DeletePatchArtifacts[], handles: Array<{ dispose(): void }>;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
beforeEach(async () => {
  state.base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patch-protected-read-')));
  project = path.join(state.base, 'registered'); worktree = path.join(state.base, 'original-worktree');
  await fs.mkdir(project); await git(project, 'init', '--template=', '-b', 'main');
  await fs.writeFile(path.join(project, 'tracked.txt'), 'base\n'); await git(project, 'add', '.'); await git(project, 'commit', '-m', 'base');
  base = await git(project, 'rev-parse', 'HEAD'); await git(project, 'worktree', 'add', '-b', 'agent', worktree, 'HEAD');
  await fs.writeFile(path.join(worktree, 'tracked.txt'), 'working\n'); allowed = true; stores = []; handles = [];
  original = { projectPath: project, agentId: 'agent', root: worktree, base, registration: 'c'.repeat(64), branch: 'agent' };
});
afterEach(async () => { for (const handle of handles) handle.dispose(); for (const store of stores) await store.close(); await fs.rm(state.base, { recursive: true, force: true }); });
const read = () => inspectDeletePatchWorktree(original, ['agent'], current);
async function hostPlan() {
  await fs.writeFile(path.join(state.base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Registered', path: project }] }));
  await fs.mkdir(path.join(project, '.clubhouse'));
  await fs.writeFile(path.join(project, '.clubhouse/agents.json'), JSON.stringify([{ id: 'agent', name: 'Agent', createdAt: 'original', color: 'blue', branch: 'agent', branchStartSha: base, worktreePath: worktree }]));
  return prepareHostDeletePatchPlan({ projectId: 'project', agentId: 'agent', helpers: 'dispose', force: false }, current);
}
nativeIt('reads raw staged/unstaged/untracked state with index unchanged and no clean/smudge filter execution', async () => {
  await fs.writeFile(path.join(worktree, 'tracked.txt'), 'staged\n'); await git(worktree, 'add', 'tracked.txt');
  await fs.writeFile(path.join(worktree, 'tracked.txt'), 'working after staging\n'); await fs.writeFile(path.join(worktree, 'untracked.txt'), 'private fixture\n');
  await fs.writeFile(path.join(worktree, '.gitattributes'), 'tracked.txt filter=fixture\n');
  await git(project, 'config', 'filter.fixture.clean', 'false'); await git(project, 'config', 'filter.fixture.smudge', 'false'); await git(project, 'config', 'filter.fixture.required', 'true');
  const index = path.resolve(worktree, await git(worktree, 'rev-parse', '--git-path', 'index')), before = await fs.readFile(index);
  const inspected = await read();
  expect(inspected.work.uncommittedFiles).toEqual(expect.arrayContaining([{ path: 'tracked.txt', status: 'M', staged: true }, { path: 'untracked.txt', status: 'A', staged: false }]));
  expect(inspected.work.isValid).toBe(true); expect(await fs.readFile(index)).toEqual(before); inspected.current();
});
nativeIt('binds the same HEAD/source version as independently replayed preservation', async () => {
  const inspected = await read(), produced = await generateDeletePatch(worktree, current, base);
  try { expect(produced.head).toBe(inspected.head); expect(produced.version).toBe(inspected.sourceVersion); inspected.current(); }
  finally { produced.bytes.fill(0); produced.plainPatch.bytes.fill(0); }
});
nativeIt('shows commits that survive only on another branch in this deletion batch', async () => {
  await git(worktree, 'add', 'tracked.txt'); await git(worktree, 'commit', '-m', 'saved only locally');
  await git(project, 'branch', 'other-survivor', 'agent');
  expect((await read()).work.unpushedCommits).toEqual([]);
  const deletingBoth = await inspectDeletePatchWorktree(original, ['agent', 'other-survivor'], current);
  expect(deletingBoth.work.unpushedCommits.map(c => c.subject)).toEqual(['saved only locally']);
});
nativeIt('refuses an unfetched configured remote and performs no network operation', async () => {
  await git(project, 'remote', 'add', 'origin', 'https://example.invalid/never-contact');
  await expect(read()).rejects.toThrow('remote_never_fetched');
});
nativeIt('supports an explicitly branchless detached worktree without inventing a branch deletion', async () => {
  await git(worktree, 'checkout', '--detach', 'HEAD');
  const result = await inspectDeletePatchWorktree({ ...original, branch: undefined }, [], current);
  expect(result.work.branch).toBe(''); expect(result.head).toBe(base); result.current();
});
nativeIt.each(['working', 'index', 'commit', 'refs', 'authority'] as const)('rejects original %s drift during the final awaited local object read', async kind => {
  const actual = protectedGit.readOnlyGit;
  let changed = false;
  const injected = vi.spyOn(protectedGit, 'readOnlyGit').mockImplementation(async (...args) => {
    const result = await actual(...args);
    if (!changed && args[1].includes('rev-list') && args[1].includes('--count')) {
      changed = true;
      if (kind === 'working') await fs.writeFile(path.join(worktree, 'tracked.txt'), 'late working bytes\n');
      if (kind === 'index') await git(worktree, 'add', 'tracked.txt');
      if (kind === 'commit') { await git(worktree, 'add', 'tracked.txt'); await git(worktree, 'commit', '-m', 'late head'); }
      if (kind === 'refs') await git(project, 'branch', 'late-survivor', 'HEAD');
      if (kind === 'authority') allowed = false;
    }
    return result;
  });
  try { await expect(read()).rejects.toThrow(); expect(changed).toBe(true); } finally { injected.mockRestore(); }
});
nativeIt('rejects a different registered repository even when it contains the same base commit', async () => {
  const other = path.join(state.base, 'different'); await fs.mkdir(other); await git(other, 'init', '--template=', '-b', 'main');
  await fs.cp(path.join(project, '.git/objects'), path.join(other, '.git/objects'), { recursive: true });
  expect(await git(other, 'cat-file', '-t', base)).toBe('commit');
  await expect(inspectDeletePatchWorktree({ ...original, projectPath: other }, ['agent'], current)).rejects.toThrow('wrong_registered_repository');
});
nativeIt('uses the default protected host-plan port and carries its original source through real preparation before retention', async () => {
  const plan = await hostPlan(), store = new DeletePatchArtifacts({ root: path.join(state.base, 'retained') }); stores.push(store);
  const preparation = new DeletePatchPreparation({ resolve: plan.resolve, store, artifactRoot: path.join(state.base, 'retained') });
  const batch = await preparation.prepare(plan.targets, { owner: { host: 'host', requester: 'desktop', pairing: 'original' }, epoch: 'epoch', id: 'intent', current }); handles.push(batch);
  const bound = plan.bindPreparedOutputs(batch.summary); expect(bound[0].original.head).toBe(base);
  const retained = await batch.retain('d'.repeat(64)); expect(retained.artifacts).toHaveLength(2);
  await retained.assertBeforeFirstEffect(); retained.assertBeforeFirstEffectSync();
  // This is a read/preparation witness, not a new snapshot after the first owned effect.
  await fs.writeFile(path.join(worktree, 'tracked.txt'), 'later source\n');
  expect(() => retained.assertBeforeFirstEffectSync()).toThrow(); expect(() => plan.current()).not.toThrow();
  expect(() => plan.bindPreparedOutputs(batch.summary)).toThrow();
});
nativeIt('does not publish when source changes between host review and the independent generator', async () => {
  const plan = await hostPlan(); await fs.writeFile(path.join(worktree, 'tracked.txt'), 'changed after review\n');
  const store = new DeletePatchArtifacts({ root: path.join(state.base, 'retained') }); stores.push(store);
  const publish = vi.spyOn(store, 'publish');
  const preparation = new DeletePatchPreparation({ resolve: plan.resolve, store, artifactRoot: path.join(state.base, 'retained') });
  await expect(preparation.prepare(plan.targets, { owner: { host: 'host', requester: 'desktop', pairing: 'original' }, epoch: 'epoch', id: 'intent', current })).rejects.toThrow('review_source_changed');
  expect(publish).not.toHaveBeenCalled();
});
