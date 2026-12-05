/** Actual bounded registered metadata reads; every worktree/Git read is an inert port. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { DeletePatchOutputSummary, DeletePatchSelection } from '../../shared/delete-patch-command';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';
const state = vi.hoisted(() => ({ base: '', generation: 0, registry: 0, roles: new Set<string>() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.base }));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => state.generation, peekCachedDurableConfigs: () => ({ state: 'unloaded', current: () => true }) }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: state.registry, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: (id: string) => state.roles.has(id), isDispatcherPath: (root: string) => root.endsWith('/dispatcher') }));
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { DeletePatchReviews } from './delete-patch-reviews';
import { deletePatchReviewCanonical } from '../../shared/delete-patch-command';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
const selection: DeletePatchSelection = { projectId: 'p', agentId: 'root', helpers: 'dispose', force: false };
let projects: Array<{ id: string; name: string; path: string }>, rows: Map<string, DurableAgentConfig[]>, allowed: boolean;
let inspect: ReturnType<typeof vi.fn>;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
function inspectionPort() {
  const read = inspect;
  return async (original: { projectPath: string; agentId: string }, excluded: readonly string[], check: () => void) => ({
    work: await read(original.projectPath, original.agentId, excluded, check), head: 'a'.repeat(40), sourceVersion: 'c'.repeat(64), current: check,
  });
}
const config = (id: string, project: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({ id, name: id, color: 'blue', createdAt: `original-${id}`,
  branch: `owned/${id}`, branchStartSha: 'b'.repeat(40), worktreePath: path.join(project, 'inert-worktrees', id), ...extra });
async function write() {
  await fs.writeFile(path.join(state.base, 'projects.json'), JSON.stringify({ version: 1, projects }));
  for (const project of projects) if (rows.has(project.id)) {
    await fs.mkdir(path.join(project.path, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(project.path, '.clubhouse/agents.json'), JSON.stringify(rows.get(project.id)));
  }
}
const prepare = (value = selection) => prepareHostDeletePatchPlan(value, current, { inspect: inspectionPort() });
const summaries = (refs: Array<{ projectId: string; agentId: string }>): DeletePatchOutputSummary[] => refs.map(target => ({ target, base: 'b'.repeat(40), head: 'a'.repeat(40), sourceVersion: 'c'.repeat(64),
  exact: { bytes: 10, sha256: 'd'.repeat(64) }, plain: { bytes: 5, sha256: 'e'.repeat(64), scope: 'base-to-working' } }));
const observed = (target: PatchOutcomeTarget): PatchRemovalProgressReceipt => ({ original: structuredClone(target.original),
  removal: { state: 'observed', gone: true, effects: ['folder'] }, membership: 'writes_acknowledged', acknowledged: structuredClone([...target.membership]) });
beforeEach(async () => {
  state.base = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-host-plan-'));
  state.registry = 0; state.generation = 0; state.roles.clear(); allowed = true;
  projects = [{ id: 'p', name: 'Same name', path: path.join(state.base, 'project-p') }, { id: 'q', name: 'Same name', path: path.join(state.base, 'project-q') }];
  rows = new Map([
    ['p', [config('root', projects[0].path), config('local', projects[0].path, { parentAgentId: 'root' })]],
    ['q', [config('foreign', projects[1].path, { parentAgentId: 'root', parentProjectPath: projects[0].path }), config('grandchild', projects[1].path, { parentAgentId: 'foreign' })]],
  ]);
  await write();
  inspect = vi.fn(async (projectPath: string, id: string, _excluded: readonly string[], check: () => void): Promise<WorktreeStatus> => {
    check(); const project = projects.find(p => p.path === projectPath)!, row = rows.get(project.id)!.find(r => r.id === id)!;
    return { isValid: true, branch: row.branch!, uncommittedFiles: [{ path: 'draft.txt', status: 'M' }], unpushedCommits: [], hasRemote: false };
  });
});
afterEach(async () => { await removeTestTempDir(state.base); });

it.each([5_000, 5_001])('retains the cumulative registered-project inventory ceiling at %s rows', async total => {
  rows.set('p', [config('root', projects[0].path), ...Array.from({ length: 2_499 }, (_, index) => config(`p-${index}`, projects[0].path))]);
  rows.set('q', Array.from({ length: total - 2_500 }, (_, index) => config(`q-${index}`, projects[1].path)));
  await write();
  if (total === 5_001) {
    await expect(prepare()).rejects.toThrow('patch_plan_inventory_limit');
    expect(inspect).not.toHaveBeenCalled();
  } else {
    const plan = await prepare();
    expect(plan.targets).toEqual([{ projectId: 'p', agentId: 'root' }]);
    expect(inspect).toHaveBeenCalledTimes(1);
  }
});

it('retains original registry/root identity while observing owned helper-first metadata transitions', async () => {
  const plan = await prepare(), outputs = summaries(plan.targets), bound = plan.bindPreparedOutputs(outputs), read = plan.createMembershipReader(outputs);
  const helper = rows.get('q')!.find(row => row.id === 'grandchild')!;
  helper.disposedAt = '2026-12-01T00:00:00.000Z'; delete helper.worktreePath;
  await fs.writeFile(path.join(projects[1].path, '.clubhouse/agents.json'), JSON.stringify(rows.get('q'))); state.generation++;
  expect(() => plan.current()).toThrow('patch_plan_changed');
  expect(() => plan.createMembershipReader(outputs)).toThrow('patch_plan_changed'); // Cannot rebase an old review after its own write.
  const original = bound.find(target => target.target.agentId === 'grandchild')!;
  const result = await read(original, current, [observed(original)]);
  expect(result.state).toBe('observed'); result.check();
  const root = bound.find(target => target.target.agentId === 'root')!;
  expect((await read(root, current, [observed(original)])).state).toBe('pending');
});
it('observes each original intended membership after all modeled helper disposals and root deletion', async () => {
  const plan = await prepare(), outputs = summaries(plan.targets), bound = plan.bindPreparedOutputs(outputs), read = plan.createMembershipReader(outputs);
  for (const project of projects) {
    const after = rows.get(project.id)!.filter(row => row.id !== 'root').map(row => ({ ...row, worktreePath: undefined, disposedAt: '2026-12-01T00:00:00.000Z' }));
    await fs.writeFile(path.join(project.path, '.clubhouse/agents.json'), JSON.stringify(after));
  }
  state.generation++;
  for (const original of bound) { const result = await read(original, current, bound.map(observed)); expect(result.state).toBe('observed'); result.check(); }
});
it('uses exact host-built local/foreign release changes for keep without releasing a grandchild', async () => {
  const plan = await prepare({ ...selection, helpers: 'keep' }), outputs = summaries(plan.targets), bound = plan.bindPreparedOutputs(outputs), read = plan.createMembershipReader(outputs);
  for (const project of projects) {
    const after = rows.get(project.id)!.filter(row => row.id !== 'root').map(row => {
      const copy = { ...row }; if (copy.parentAgentId === 'root') { delete copy.parentAgentId; delete copy.parentProjectPath; } return copy;
    });
    await fs.writeFile(path.join(project.path, '.clubhouse/agents.json'), JSON.stringify(after));
  }
  const result = await read(bound[0], current, bound.map(observed)); expect(result.state).toBe('observed'); result.check();
});
it.each(['registry', 'root-namespace', 'authority', 'role'] as const)('keeps the original %s fence through post-removal reconciliation', async kind => {
  const plan = await prepare(), outputs = summaries(plan.targets), bound = plan.bindPreparedOutputs(outputs), read = plan.createMembershipReader(outputs);
  if (kind === 'registry') { projects[0].path = projects[1].path; await fs.writeFile(path.join(state.base, 'projects.json'), JSON.stringify({ version: 1, projects })); }
  if (kind === 'root-namespace') {
    await fs.rename(projects[0].path, projects[0].path + '-retired'); await fs.mkdir(path.join(projects[0].path, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(projects[0].path, '.clubhouse/agents.json'), JSON.stringify(rows.get('p')));
  }
  if (kind === 'authority') allowed = false;
  if (kind === 'role') state.roles.add('root');
  await expect(read(bound[0], current, bound.map(observed))).rejects.toThrow();
});

it('builds save-patch review and exact original resolver from host IDs, keeping force false and all visible helpers', async () => {
  const plan = await prepare();
  expect(plan.review.items[0]).toMatchObject({ mode: 'save-patch', status: 'ready', worktree: 'delete', force: false, helpers: 'dispose', target: { project: projects[0].path, agentId: 'root' } });
  expect(plan.review.items[0].helperTargets.map(h => h.agentId)).toEqual(['local', 'foreign', 'grandchild']);
  expect(plan.targets).toEqual([{ projectId: 'p', agentId: 'root' }, { projectId: 'p', agentId: 'local' }, { projectId: 'q', agentId: 'foreign' }, { projectId: 'q', agentId: 'grandchild' }]);
  expect(plan.removalOrder.map(t => t.agentId)).toEqual(['grandchild', 'foreign', 'local', 'root']);
  expect(await plan.resolve({ projectId: 'q', agentId: 'root' })).toBeUndefined();
  const resolved = await plan.resolve(plan.targets[0]); expect(resolved).toMatchObject({ root: rows.get('p')![0].worktreePath, base: 'b'.repeat(40), registration: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(inspect.mock.calls[0][2]).toEqual(['owned/local', 'owned/root']);
  expect(inspect.mock.calls[2][2]).toEqual(['owned/foreign', 'owned/grandchild']);
  plan.review.items[0].force = true; await plan.assertReview(); // The returned DTO cannot replace the private host review.
});
it('binds keep to root preservation and exact direct local/foreign membership release, leaving grandchildren untouched', async () => {
  const plan = await prepare({ ...selection, helpers: 'keep' });
  expect(plan.targets).toEqual([{ projectId: 'p', agentId: 'root' }]);
  const bound = plan.bindPreparedOutputs(summaries(plan.targets));
  expect(bound[0].membership).toEqual([{ projectPath: projects[0].path, agentIds: ['local', 'root'] }, { projectPath: projects[1].path, agentIds: ['foreign'] }]);
  expect(await plan.resolve({ projectId: 'q', agentId: 'foreign' })).toBeUndefined();
  expect(plan.review.items[0].helperTargets).toHaveLength(3);
});
it('binds disposal originals per registered project with metadata writes scoped to each affected row', async () => {
  const plan = await prepare(), bound = plan.bindPreparedOutputs(summaries(plan.targets));
  for (const item of bound) {
    const project = projects.find(p => p.id === item.target.projectId)!;
    expect(item.original).toMatchObject({ agentId: item.target.agentId, projectPath: project.path, createdAt: `original-${item.target.agentId}`, head: 'a'.repeat(40) });
    expect(item.membership).toEqual([{ projectPath: project.path, agentIds: [item.target.agentId] }]);
  }
});
it.each(['project', 'agent', 'duplicate'] as const)('refuses a %s ambiguity rather than resolving same names on another registered host root', async reason => {
  if (reason === 'project') projects.push({ ...projects[0], path: projects[1].path });
  if (reason === 'agent') rows.get('q')!.push(config('other-id', projects[1].path, { name: 'root' }));
  if (reason === 'duplicate') rows.get('q')!.push(config('root', projects[1].path));
  await write();
  if (reason === 'agent') await expect(prepare({ ...selection, projectId: 'q' })).rejects.toThrow('target_unavailable');
  else await expect(prepare()).rejects.toThrow(/ambiguous/);
});
it.each(['first', 'last'] as const)('retains original authority through the %s awaited work read', async position => {
  const originalInspect = inspect.getMockImplementation()!; let calls = 0;
  inspect.mockImplementation(async (...args) => { const work = await originalInspect(...args); if (++calls === (position === 'first' ? 1 : 4)) allowed = false; return work; });
  await expect(prepare()).rejects.toThrow('original_authority_retired');
});
it.each(['registry', 'config', 'record', 'role'] as const)('refuses original %s drift after an awaited work read', async reason => {
  const originalInspect = inspect.getMockImplementation()!;
  inspect.mockImplementationOnce(async (...args) => {
    const work = await originalInspect(...args);
    if (reason === 'registry') state.registry++;
    if (reason === 'config') state.generation++;
    if (reason === 'record') { rows.get('p')![0].createdAt = 'replacement'; await write(); }
    if (reason === 'role') state.roles.add('root');
    return work;
  });
  await expect(prepare()).rejects.toThrow(/patch_plan_/);
});
it('pins selection and read port across a held read, and detects later human review drift', async () => {
  const input = { ...selection }, ports = { inspect: inspectionPort() }; let release!: () => void;
  const originalInspect = inspect.getMockImplementation()!;
  inspect.mockImplementationOnce(async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return originalInspect(...args); });
  const pending = prepareHostDeletePatchPlan(input, current, ports);
  input.helpers = 'keep'; input.force = true; ports.inspect = vi.fn(() => { throw new Error('must not adopt'); });
  release(); const plan = await pending;
  expect(plan.review.items[0]).toMatchObject({ helpers: 'dispose', force: false }); expect(plan.targets).toHaveLength(4);
  inspect.mockImplementation(async (projectPath, id, excluded, check) => ({ ...await originalInspect(projectPath, id, excluded, check), uncommittedFiles: [] }));
  await expect(plan.assertReview()).rejects.toThrow('review_changed');
});
it.each(['disposed', 'creating', 'role', 'base', 'worktree'] as const)('refuses %s root before preparing any native preservation/effect', async reason => {
  const row = rows.get('p')![0];
  if (reason === 'disposed') row.disposedAt = 'disposed';
  if (reason === 'creating') row.creation = { state: 'creating' } as never;
  if (reason === 'role') state.roles.add('root');
  if (reason === 'base') delete row.branchStartSha;
  if (reason === 'worktree') delete row.worktreePath;
  await write(); await expect(prepare({ ...selection, force: true })).rejects.toThrow(/patch_plan_/); expect(inspect).not.toHaveBeenCalled();
});
it.each([undefined, { isValid: false }, { isValid: true, checkError: 'private diagnostic' }, { isValid: true, worktreeMissing: true }])('refuses unknown/failed work observation even with explicit force: %j', async work => {
  inspect.mockResolvedValueOnce(work as never);
  await expect(prepare({ ...selection, force: true })).rejects.toThrow('worktree_unavailable');
});
it('traverses disposed parents to preserve their live descendants in the reviewed cascade', async () => {
  rows.get('q')![0].disposedAt = 'earlier'; await write();
  const plan = await prepare(); expect(plan.targets.map(t => t.agentId)).toEqual(['root', 'local', 'grandchild']);
});
it.each(['cycle', 'unknown-parent', 'noncanonical-local-keep'] as const)('refuses %s helper scope', async reason => {
  if (reason === 'cycle') Object.assign(rows.get('p')![0], { parentAgentId: 'grandchild', parentProjectPath: projects[1].path });
  if (reason === 'unknown-parent') rows.get('q')![0].parentProjectPath = path.join(state.base, 'not-registered');
  if (reason === 'noncanonical-local-keep') rows.get('p')![1].parentProjectPath = projects[0].path;
  await write(); await expect(prepare({ ...selection, helpers: reason === 'noncanonical-local-keep' ? 'keep' : 'dispose' })).rejects.toThrow(/helper_/);
});
it('refuses backup-only inventory without recovering it or silently omitting its helpers', async () => {
  const file = path.join(projects[1].path, '.clubhouse/agents.json'); await fs.rename(file, file + '.bak');
  const before = await fs.readFile(file + '.bak');
  await expect(prepare()).rejects.toThrow();
  expect(await fs.readFile(file + '.bak')).toEqual(before); await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' }); expect(inspect).not.toHaveBeenCalled();
});
it.each(['projects', 'targets'] as const)('refuses the bounded %s inventory before worktree reads', async reason => {
  if (reason === 'projects') projects = Array.from({ length: 32 }, (_, index) => ({ id: `p${index}`, name: 'Project', path: path.join(state.base, `p${index}`) }));
  else for (let i = 0; i < 5; i++) rows.get('p')!.push(config(`extra-${i}`, projects[0].path, { parentAgentId: 'root' }));
  await write(); await expect(prepare()).rejects.toThrow(/patch_plan_/); expect(inspect).not.toHaveBeenCalled();
});
it('rejects missing, duplicated or changed prepared summaries without adopting another target or base', async () => {
  const plan = await prepare(), outputs = summaries(plan.targets);
  expect(() => plan.bindPreparedOutputs(outputs.slice(1))).toThrow('outputs_mismatch');
  expect(() => plan.bindPreparedOutputs([outputs[0], outputs[0], ...outputs.slice(2)])).toThrow('outputs_mismatch');
  expect(() => plan.bindPreparedOutputs(outputs.map((value, index) => index ? value : { ...value, base: 'f'.repeat(40) }))).toThrow('outputs_mismatch');
  rows.get('q')![0].parentAgentId = 'unreviewed'; await write();
  await expect(plan.resolve(plan.targets[0])).rejects.toThrow('patch_plan_changed');
});
it('binds the actual host review to the existing human reviewedDigest model without a grant or native execution', async () => {
  const owner = { host: 'original-host', requester: 'desktop', pairing: 'original-effective-pairing' }, caller = { owner, current };
  const retain = vi.fn(), complete = vi.fn(async () => ({ state: 'refused' as const, reason: 'inert_native_not_connected' }));
  const model = new DeletePatchReviews({ epoch: () => 'host-epoch', complete, prepare: async input => {
    const plan = await prepare(input), output = summaries(plan.targets);
    for (const target of plan.targets) expect(await plan.resolve(target)).toBeDefined();
    expect(plan.bindPreparedOutputs(output)).toHaveLength(4);
    return { review: plan.review, batch: { summary: output, dispose: vi.fn(), retain: async digest => {
      await plan.assertReview(); retain(digest);
      return { artifacts: output.flatMap(item => (['exact-restore', 'plain-patch'] as const).map(format => ({ target: item.target, format,
        artifact: { id: `inert-${item.target.agentId}-${format}`, bytes: format === 'exact-restore' ? item.exact.bytes : item.plain.bytes,
          sha256: format === 'exact-restore' ? item.exact.sha256 : item.plain.sha256, expiresAt: Date.now() + 86400_000 } }))),
        assertBeforeFirstEffect: async () => plan.assertReview(), assertBeforeFirstEffectSync: plan.current };
    } } };
  } });
  const preview = await model.prepare(caller, selection, 'explicit-human-command');
  const digest = createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex');
  const input = { ...selection, reviewId: preview.reviewId, reviewedDigest: digest };
  await expect(model.submit(caller, preview.commandId, { ...input, reviewedDigest: '0'.repeat(64) })).rejects.toThrow('review_mismatch');
  expect(retain).not.toHaveBeenCalled(); expect(complete).not.toHaveBeenCalled();
  expect((await model.submit(caller, preview.commandId, input)).state).toBe('refused');
  expect(retain).toHaveBeenCalledExactlyOnceWith(digest); expect(complete).toHaveBeenCalledOnce();
  await expect(model.submit(caller, preview.commandId, input)).rejects.toThrow('status_only');
  expect(model.status(caller, preview.commandId).reason).toBe('inert_native_not_connected'); expect(complete).toHaveBeenCalledOnce();
});
it('does not accept an async inspection callback as an original synchronous source witness', async () => {
  const port = inspectionPort();
  await expect(prepareHostDeletePatchPlan(selection, current, { inspect: async (...args) => ({ ...await port(...args), current: async () => {} }) })).rejects.toThrow('async_inspection');
});
it('keeps ancestor namespace identity bound when identical metadata directories move to a replacement root', async () => {
  const plan = await prepare(), originalPath = projects[0].path, moved = originalPath + '-moved';
  await fs.rename(originalPath, moved); await fs.mkdir(originalPath);
  await fs.rename(path.join(moved, '.clubhouse'), path.join(originalPath, '.clubhouse'));
  await expect(plan.resolve(plan.targets[0])).rejects.toThrow('patch_plan_changed');
});
it('bounds physical worktree reads even when keeping a larger visible helper set', async () => {
  for (let index = 0; index < 5; index++) rows.get('p')!.push(config(`kept-${index}`, projects[0].path, { parentAgentId: 'root' }));
  await write(); await expect(prepare({ ...selection, helpers: 'keep' })).rejects.toThrow('worktree_limit'); expect(inspect).not.toHaveBeenCalled();
});
