/** Real Git and registered metadata only in disposable repositories. No removal, handoff or live project access. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ base: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.base }));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => 0, peekCachedDurableConfigs: () => ({ state: 'unloaded', current: () => true }) }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
import { inspectDeletePatchWorktree, type PatchInspectionTarget } from './delete-patch-worktree-read';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { generateDeletePatch } from './delete-patch-generator';
import * as protectedGit from './read-only-repository-changes';
import { DeletePatchPreparation } from './delete-patch-preparation';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
import { DeletePatchOutcomes } from './delete-patch-outcomes';
import { prepareDeletePatchCoordinator } from './delete-patch-coordinator';
import { PatchRemovalProgress, removeOriginalPatchWorktree, selectedPatchRemoval } from './delete-patch-removal';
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
afterEach(async () => { for (const handle of handles) handle.dispose(); for (const store of stores) await store.close(); await removeTestTempDir(state.base); });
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
nativeIt('binds the real host plan and all replayed/retained outputs to original remaining sources across an observed helper ref transition', async () => {
  await hostPlan();
  const helper = path.join(state.base, 'helper'); await git(project, 'worktree', 'add', '-b', 'helper', helper, base);
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper working\n');
  await fs.writeFile(path.join(project, '.clubhouse/agents.json'), JSON.stringify([
    { id: 'agent', name: 'Agent', createdAt: 'original', color: 'blue', branch: 'agent', branchStartSha: base, worktreePath: worktree },
    { id: 'helper', name: 'Helper', createdAt: 'original-helper', color: 'blue', branch: 'helper', branchStartSha: base, worktreePath: helper, parentAgentId: 'agent' },
  ]));
  const plan = await prepareHostDeletePatchPlan({ projectId: 'project', agentId: 'agent', helpers: 'dispose', force: false }, current);
  const store = new DeletePatchArtifacts({ root: path.join(state.base, 'retained') }); stores.push(store);
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' };
  const batch = await new DeletePatchPreparation({ resolve: plan.resolve, store, artifactRoot: path.join(state.base, 'retained') })
    .prepare(plan.targets, { owner, epoch: 'epoch', id: 'two-target-intent', current }); handles.push(batch);
  const bound = plan.bindPreparedOutputs(batch.summary);
  const retained = await batch.retain('d'.repeat(64)); expect(retained.artifacts).toHaveLength(4);
  await retained.assertBeforeFirstEffect(); retained.assertBeforeFirstEffectSync();
  const ledger = await DeletePatchOutcomes.prepare(bound, batch.summary, retained, { owner, epoch: 'epoch', id: 'two-target-intent', current },
    { store, membership: plan.createMembershipReader(batch.summary) });
  const sequence = await plan.captureSourceSequence(batch.summary, ledger.observations.bind(ledger)); handles.push(sequence);
  for (const output of retained.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
  const rootOriginal = bound.find(target => target.target.agentId === 'agent')!.original, helperOriginal = bound.find(target => target.target.agentId === 'helper')!.original;
  sequence.assertBeforeEffect(helperOriginal);
  // Only disposable Git refs change. Native removal and its observation are modeled; no worktree is removed.
  await git(project, 'update-ref', '-d', 'refs/heads/helper');
  const observed = [{ original: helperOriginal, removal: { state: 'observed' as const, gone: true, effects: ['git' as const] },
    membership: 'pending' as const, acknowledged: [], branch: { status: 'removed' as const } }];
  ledger.observer(bound.find(target => target.target.agentId === 'helper')!.target)(observed[0]);
  expect(() => retained.assertBeforeFirstEffectSync()).toThrow(); // Never reset/reuse the old whole-source gate after its own effect.
  sequence.assertBeforeEffect(rootOriginal);
  for (const output of retained.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
  expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('working\n');
});
nativeIt('refuses sequence admission when deleting the worktree would remove another registered metadata root', async () => {
  await hostPlan(); const nested = path.join(worktree, 'registered-child'); await fs.mkdir(path.join(nested, '.clubhouse'), { recursive: true });
  await fs.writeFile(path.join(nested, '.clubhouse/agents.json'), '[]');
  await fs.writeFile(path.join(state.base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Registered', path: project }, { id: 'nested', name: 'Registered inside source', path: nested }] }));
  const plan = await prepareHostDeletePatchPlan({ projectId: 'project', agentId: 'agent', helpers: 'dispose', force: false }, current), selected = await plan.resolve(plan.targets[0]);
  const summaries = [{ target: plan.targets[0], base, head: selected!.expectedHead!, sourceVersion: selected!.expectedSourceVersion!,
    exact: { bytes: 1, sha256: 'a'.repeat(64) }, plain: { bytes: 1, sha256: 'b'.repeat(64), scope: 'base-to-working' as const } }];
  await expect(plan.captureSourceSequence(summaries, () => [])).rejects.toThrow('patch_plan_registered_root_in_source');
  expect(await fs.readFile(path.join(nested, '.clubhouse/agents.json'), 'utf8')).toBe('[]');
  expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('working\n');
});
nativeIt('coordinates real host review, independent replay, four retained outputs and primary membership through inert lifecycle effects', async () => {
  await hostPlan();
  const helper = path.join(state.base, 'coordinator-helper'); await git(project, 'worktree', 'add', '-b', 'helper', helper, base);
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper working\n');
  const primary = path.join(project, '.clubhouse/agents.json');
  const rows = [
    { id: 'agent', name: 'Agent', createdAt: 'original', color: 'blue', branch: 'agent', branchStartSha: base, worktreePath: worktree },
    { id: 'helper', name: 'Helper', createdAt: 'original-helper', color: 'blue', branch: 'helper', branchStartSha: base, worktreePath: helper, parentAgentId: 'agent' },
  ];
  await fs.writeFile(primary, JSON.stringify(rows));
  const plan = await prepareHostDeletePatchPlan({ projectId: 'project', agentId: 'agent', helpers: 'dispose', force: false }, current);
  const retainedRoot = path.join(state.base, 'retained'), owner = { host: 'host', requester: 'desktop', pairing: 'original' };
  const store = new DeletePatchArtifacts({ root: retainedRoot }); stores.push(store);
  const batch = await new DeletePatchPreparation({ resolve: plan.resolve, store, artifactRoot: retainedRoot })
    .prepare(plan.targets, { owner, epoch: 'epoch', id: 'coordinated-intent', current }); handles.push(batch);
  const retained = await batch.retain('d'.repeat(64)); expect(retained.artifacts).toHaveLength(4);
  const indices = await Promise.all([worktree, helper].map(async root => { const file = path.resolve(root, await git(root, 'rev-parse', '--git-path', 'index')); return { file, bytes: await fs.readFile(file) }; }));
  const present = new Set(['agent', 'helper']), events: string[] = [];
  const coordinator = await prepareDeletePatchCoordinator(plan, batch.summary, retained, { owner, epoch: 'epoch', id: 'coordinated-intent', current }, {
    current, store,
    // Metadata-write admission is still an INERT port here. Primary-file reconciliation below is real.
    metadata: { beforeEffect: () => { current(); }, beforeMembership: () => { current(); }, commit: async () => { throw new Error('This fixture models primary writes explicitly'); }, settle: async target => { events.push(`settled:${target.target.agentId}`); } },
    run: async target => {
      const row = rows.find(row => row.id === target.target.agentId)!;
      const options = selectedPatchRemoval(project, row)!;
      const progress = new PatchRemovalProgress(options);
      const outcome = await removeOriginalPatchWorktree(options, { exists: async () => present.has(row.id),
        gitRemove: async (_original, before) => {
          before();
          for (const output of retained.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
          events.push(`effect:${row.id}`); present.delete(row.id); // No real Git/worktree removal.
        }, removeFolder: async () => { throw new Error('unexpected_native_fallback'); } });
      progress.removed(outcome); expect(outcome.state).toBe('observed');
      progress.branch({ status: 'kept', reason: 'it has moved since the agent was created' });
      const scope = target.membership[0], still = progress.stillCurrent(scope); still();
      const currentRows = JSON.parse(await fs.readFile(primary, 'utf8')); still();
      if (row.id === 'helper') { const helperRow = currentRows.find((value: { id: string }) => value.id === 'helper'); delete helperRow.worktreePath; helperRow.disposedAt = '2026-12-01T00:00:00.000Z'; }
      await fs.writeFile(primary, JSON.stringify(row.id === 'agent' ? currentRows.filter((value: { id: string }) => value.id !== 'agent') : currentRows));
      progress.acknowledged(scope); still(); progress.finished();
      return { ok: true };
    },
  }); handles.push(coordinator);
  const outcome = await coordinator.execute(); expect(outcome.state).toBe('completed'); expect(outcome.targets.every(value => value.membership === 'observed')).toBe(true);
  expect(events).toEqual(['effect:helper', 'settled:helper', 'effect:agent', 'settled:agent']);
  expect(outcome.artifacts.every(value => value.availability === 'available')).toBe(true);
  expect(() => retained.assertBeforeFirstEffectSync()).toThrow(); // The original whole-plan gate stays retired after own metadata writes.
  for (const index of indices) expect(await fs.readFile(index.file)).toEqual(index.bytes);
  expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('working\n');
  expect(await fs.readFile(path.join(helper, 'tracked.txt'), 'utf8')).toBe('helper working\n');
  expect((await coordinator.reconcile()).state).toBe('completed');
  await expect(coordinator.execute()).rejects.toThrow('admission_refused');
});
