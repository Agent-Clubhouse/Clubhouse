/** Real registration, cache, primary publication and host-plan predicates; removal/source-inspection effects are modeled. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
const m = vi.hoisted(() => ({ root: '', generation: 0, native: vi.fn(() => { throw new Error('Native operation forbidden'); }),
  fileSync: undefined as undefined | (() => Promise<void>), parentSync: undefined as undefined | (() => Promise<void>) }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: m.generation, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args), name = String(args[0]), sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); if (name.endsWith('.delete-patch-membership-stage/content')) await m.fileSync?.(); if (name.endsWith('/.clubhouse')) await m.parentSync?.(); };
    return handle;
  } };
});
vi.mock('child_process', () => ({ exec: m.native, execSync: m.native, execFile: m.native, execFileSync: m.native, spawn: m.native }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.native }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: m.native, agentAccess: m.native, getPermissionMode: m.native }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./context-window', () => ({ contextWindowCheck: m.native }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
import { clearAgentConfigCache, flushAllAgentConfigs, flushAgentConfig, peekCachedDurableConfigs, updateDurableConfig } from './agent-config';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
const nativeIt = process.platform === 'win32' ? it.skip : it;
let projects: string[], originals: DurableAgentConfig[][], allowed: boolean, admitted: boolean, reports: PatchRemovalProgressReceipt[];
let handles: Array<{ dispose(): void }>;
const current = () => { if (!allowed) throw new Error('original_owner_retired'); };
const mutation = () => { current(); if (!admitted) throw new Error('original_task_retired'); };
const primary = (project: string) => path.join(project, '.clubhouse/agents.json');
const loaded = (project: string) => { const value = peekCachedDurableConfigs(project); if (value.state !== 'loaded') throw new Error('expected_loaded'); return structuredClone(value.agents); };
const report = (target: PatchOutcomeTarget) => { const receipt: PatchRemovalProgressReceipt = { original: structuredClone(target.original), removal: { state: 'observed', gone: true, effects: ['git'] }, membership: 'pending', acknowledged: [] }; reports.push(receipt); return receipt; };
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); clearAgentConfigCache();
  m.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patch-original-plan-'))); projects = ['home', 'foreign', 'unrelated'].map(name => path.join(m.root, name));
  m.generation = 0; m.fileSync = m.parentSync = undefined; m.native.mockClear(); allowed = admitted = true; reports = []; handles = [];
  const row = (id: string): DurableAgentConfig => ({ id, name: `Original ${id}`, color: 'blue', createdAt: `original-${id}`, worktreePath: path.join(m.root, `inert-${id}`), branchStartSha: 'a'.repeat(40), branch: id });
  originals = [[row('root'), { ...row('local'), parentAgentId: 'root', requestedAccess: 'standard', helperTemplateId: 'custom-template', orchestration: { control: 'ask-everything', maxHelpers: 3 } }],
    [{ ...row('foreign'), parentAgentId: 'root', parentProjectPath: projects[0], helperTemplateId: 'foreign-template' }], [row('unrelated')]];
  for (const [index, project] of projects.entries()) { await fs.mkdir(path.dirname(primary(project)), { recursive: true }); await fs.writeFile(primary(project), JSON.stringify(originals[index]), { mode: 0o600 });
    await updateDurableConfig(project, 'missing', {}); }
  await fs.writeFile(path.join(m.root, 'projects.json'), JSON.stringify({ version: 1, projects: projects.map((project, index) => ({ id: `p${index}`, path: project, name: `Project ${index}` })) }));
});
afterEach(async () => { m.fileSync = m.parentSync = undefined; allowed = admitted = true; for (const handle of handles) handle.dispose(); await flushAllAgentConfigs(); clearAgentConfigCache(); vi.useRealTimers(); await fs.rm(m.root, { recursive: true, force: true }); });
async function prepare(helpers: 'dispose' | 'keep' = 'dispose') {
  const plan = await prepareHostDeletePatchPlan({ projectId: 'p0', agentId: 'root', helpers, force: false }, current, {
    inspect: async original => ({ head: 'b'.repeat(40), sourceVersion: 'c'.repeat(64), current,
      work: { isValid: true, branch: original.branch!, uncommittedFiles: [{ path: 'inert', status: 'M', staged: false }], unpushedCommits: [] } }),
  });
  const summaries = plan.targets.map(target => ({ target, base: 'a'.repeat(40), head: 'b'.repeat(40), sourceVersion: 'c'.repeat(64),
    exact: { bytes: 1, sha256: 'd'.repeat(64) }, plain: { bytes: 1, sha256: 'e'.repeat(64), scope: 'base-to-working' as const } }));
  const targets = plan.bindPreparedOutputs(summaries), metadata = plan.createNativeMetadata(summaries, mutation); handles.push(metadata);
  return { plan, summaries, targets, metadata };
}
const disposed = (before: readonly DurableAgentConfig[], id: string) => before.map(row => row.id !== id ? row : { ...row, worktreePath: undefined, disposedAt: '2026-12-01T00:00:00.000Z' });
async function commitDispose(metadata: Awaited<ReturnType<typeof prepare>>['metadata'], target: PatchOutcomeTarget) {
  metadata.beforeEffect(target, reports); const observed = report(target), scope = target.membership[0];
  const before = loaded(scope.projectPath); metadata.beforeMembership(target, scope, reports);
  await metadata.commit(target, scope, before, disposed(before, target.original.agentId), reports);
  observed.acknowledged.push(structuredClone(scope)); observed.membership = 'writes_acknowledged';
  await metadata.settle(target, reports);
}

nativeIt('uses original host-built transitions across owned helpers, then removes only the root row', async () => {
  const { plan, targets, metadata } = await prepare();
  for (const id of ['local', 'foreign']) await commitDispose(metadata, targets.find(target => target.target.agentId === id)!);
  expect(() => plan.current()).toThrow(); // Never reset the old whole-plan preparation witness.
  const root = targets[0]; metadata.beforeEffect(root, reports); const receipt = report(root), scope = root.membership[0], before = loaded(scope.projectPath);
  await metadata.commit(root, scope, before, before.filter(row => row.id !== 'root'), reports); receipt.acknowledged.push(scope); receipt.membership = 'writes_acknowledged';
  await metadata.settle(root, reports); metadata.current();
  expect(loaded(projects[0])).toEqual([expect.objectContaining({ id: 'local', helperTemplateId: 'custom-template', disposedAt: '2026-12-01T00:00:00.000Z' })]);
  expect(loaded(projects[2])).toEqual(originals[2]); expect(m.native).not.toHaveBeenCalled();
  metadata.dispose(); expect(metadata.publications(root)).toEqual([{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }]);
});
nativeIt.each(['settled', 'error'] as const)('holds every affected writer through one admitted target and releases fixed expiry on %s', async mode => {
  const { targets, metadata } = await prepare(), target = targets.find(target => target.target.agentId === 'local')!;
  const release = metadata.holdTarget(target);
  let failed = false;
  try {
    await vi.advanceTimersByTimeAsync(5 * 60_000); metadata.current();
    if (mode === 'settled') {
      await commitDispose(metadata, target); metadata.current(); // Includes the other affected project's original writer.
      expect(metadata.publications(target)).toEqual([{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }]);
    } else throw new Error('inert_target_failed');
  } catch (error) { expect(mode).toBe('error'); expect((error as Error).message).toBe('inert_target_failed'); failed = true; }
  finally { release(); release(); }
  expect(failed).toBe(mode === 'error');
  expect(() => metadata.current()).toThrow();
  expect(JSON.parse(await fs.readFile(primary(projects[1]), 'utf8'))).toEqual(originals[1]);
  await updateDurableConfig(projects[1], 'foreign', { helperTemplateId: 'ordinary-after-release' }); await flushAgentConfig(projects[1]);
  expect(loaded(projects[1]).find(row => row.id === 'foreign')?.helperTemplateId).toBe('ordinary-after-release');
  expect(JSON.parse(await fs.readFile(primary(projects[1]), 'utf8')).find((row: DurableAgentConfig) => row.id === 'foreign')?.helperTemplateId).toBe('ordinary-after-release');
});
nativeIt('retains original unknown/config fields while releasing the reviewed local and foreign direct helpers', async () => {
  const { targets, metadata } = await prepare('keep'), root = targets[0], receipt = report(root);
  for (const scope of root.membership) {
    const before = loaded(scope.projectPath), after = before.filter(row => row.id !== 'root').map(row => {
      const copy = { ...row }; for (const field of ['parentAgentId', 'parentProjectPath', 'disposable', 'handoff', 'pendingTask', 'requestedAccess', 'effort', 'routing'] as const) delete copy[field]; return copy;
    });
    await metadata.commit(root, scope, before, after, reports); receipt.acknowledged.push(scope);
  }
  receipt.membership = 'writes_acknowledged'; await metadata.settle(root, reports);
  expect(metadata.publications(root)).toHaveLength(2); expect(loaded(projects[0])[0].helperTemplateId).toBe('custom-template');
  expect(loaded(projects[1])[0]).toMatchObject({ id: 'foreign', helperTemplateId: 'foreign-template' });
});
nativeIt.each(['unreviewed-field', 'unrelated-row', 'row-order', 'replacement-before', 'missing-removal', 'wrong-scope'] as const)('refuses %s before primary/cache publication', async kind => {
  const { targets, metadata } = await prepare(), target = targets.find(target => target.target.agentId === 'local')!, scope = structuredClone(target.membership[0]);
  if (kind !== 'missing-removal') report(target);
  const before = loaded(scope.projectPath); let after = disposed(before, 'local');
  if (kind === 'unreviewed-field') after = after.map(row => row.id === 'local' ? { ...row, helperTemplateId: 'not-reviewed' } : row);
  if (kind === 'unrelated-row') after = after.map(row => row.id === 'root' ? { ...row, name: 'not-reviewed' } : row);
  if (kind === 'row-order') after = after.reverse();
  if (kind === 'replacement-before') before[0] = { ...before[0], createdAt: 'replacement' };
  if (kind === 'wrong-scope') scope.agentIds = ['root'];
  await expect(metadata.commit(target, scope, before, after, reports)).rejects.toThrow();
  expect(JSON.parse(await fs.readFile(primary(projects[0]), 'utf8'))).toEqual(originals[0]); expect(metadata.publications(target)).toEqual([]);
});
nativeIt.each(['cache', 'primary', 'registration', 'owner', 'task'] as const)('refuses original %s drift during staging, with zero renamed metadata', async reason => {
  const { targets, metadata } = await prepare(), target = targets.find(target => target.target.agentId === 'local')!, scope = target.membership[0]; report(target);
  const before = loaded(scope.projectPath);
  m.fileSync = async () => {
    if (reason === 'cache') await updateDurableConfig(projects[0], 'local', { helperTemplateId: 'ordinary-change' });
    if (reason === 'primary') await fs.writeFile(primary(projects[0]), '[{"id":"new","createdAt":"new","name":"New"}]');
    if (reason === 'registration') m.generation++;
    if (reason === 'owner') allowed = false;
    if (reason === 'task') admitted = false;
  };
  await expect(metadata.commit(target, scope, before, disposed(before, 'local'), reports)).rejects.toThrow();
  expect(metadata.publications(target)).toEqual([{ scope: 0, publication: 'not_attempted', disk: 'original', cache: 'not_accepted', stage: 'removed' }]);
  expect(JSON.parse(await fs.readFile(primary(projects[0]), 'utf8'))).toEqual(reason === 'primary' ? [{ id: 'new', createdAt: 'new', name: 'New' }] : originals[0]);
});
nativeIt('preserves post-rename disk publication on an ordinary cache race, then refuses every later target', async () => {
  const { targets, metadata } = await prepare(), target = targets.find(target => target.target.agentId === 'local')!, scope = target.membership[0]; report(target);
  const before = loaded(scope.projectPath); m.parentSync = async () => { await updateDurableConfig(projects[0], 'local', { helperTemplateId: 'later-human-setting' }); };
  await expect(metadata.commit(target, scope, before, disposed(before, 'local'), reports)).rejects.toThrow();
  expect(metadata.publications(target)).toEqual([{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'not_accepted', stage: 'removed' }]);
  expect(() => metadata.beforeEffect(targets[0], reports)).toThrow(); metadata.dispose(); m.parentSync = undefined; await flushAllAgentConfigs();
  const row = JSON.parse(await fs.readFile(primary(projects[0]), 'utf8')).find((row: DurableAgentConfig) => row.id === 'local');
  expect(row).toMatchObject({ helperTemplateId: 'later-human-setting', disposedAt: '2026-12-01T00:00:00.000Z' }); expect(row).not.toHaveProperty('worktreePath');
});
nativeIt('does not attribute earlier same-project publication to a later invalid attempt or allow another commit on the old intent', async () => {
  const { targets, metadata } = await prepare(); await commitDispose(metadata, targets.find(target => target.target.agentId === 'local')!);
  const root = targets[0], scope = root.membership[0]; report(root); const before = loaded(scope.projectPath);
  await expect(metadata.commit(root, scope, before, before.map(row => ({ ...row, name: 'invalid' })), reports)).rejects.toThrow();
  expect(metadata.publications(root)).toEqual([]); await expect(metadata.commit(root, scope, before, before.filter(row => row.id !== 'root'), reports)).rejects.toThrow();
});
nativeIt('keeps a completed first scope observable when a later cross-project scope drifts', async () => {
  const { targets, metadata } = await prepare('keep'), target = targets[0], receipt = report(target), scope = target.membership[0], before = loaded(scope.projectPath);
  const after = before.filter(row => row.id !== 'root').map(row => { const next = { ...row }; delete next.parentAgentId; delete next.requestedAccess; return next; });
  await metadata.commit(target, scope, before, after, reports); receipt.acknowledged.push(scope);
  await fs.writeFile(primary(projects[1]), JSON.stringify([{ ...originals[1][0], parentAgentId: 'new-parent' }]));
  expect(() => metadata.beforeMembership(target, target.membership[1], reports)).toThrow();
  expect(metadata.publications(target)).toEqual([{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }]);
});
nativeIt('captures target, scope and changed rows before staging awaits instead of attributing publication to a replacement', async () => {
  const { targets, metadata } = await prepare(), originalTarget = targets.find(target => target.target.agentId === 'local')!, target = structuredClone(originalTarget);
  report(target); const scope = structuredClone(target.membership[0]), before = loaded(scope.projectPath), after = disposed(before, 'local');
  const saved = metadata.commit(target, scope, before, after, reports);
  target.target.agentId = 'replacement'; scope.agentIds = ['root']; after[0].name = 'replacement';
  await saved;
  expect(metadata.publications(originalTarget)).toEqual([{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }]);
  expect(loaded(projects[0])[0].name).toBe('Original root');
});
nativeIt('binds the branch predicate to original observed removal and pristine rows without demanding a removed source path', async () => {
  const { targets, metadata } = await prepare(), target = targets.find(target => target.target.agentId === 'local')!;
  report(target); expect(() => metadata.beforeBranch(target, reports)).not.toThrow();
  await updateDurableConfig(projects[0], 'local', { helperTemplateId: 'ordinary-new-setting' });
  expect(() => metadata.beforeBranch(target, reports)).toThrow(); expect(metadata.publications(target)).toEqual([]);
});
nativeIt.each(['unloaded', 'dirty', 'missing-primary'] as const)('refuses a %s affected project before any native effect without warming or adopting it', async kind => {
  if (kind === 'unloaded') clearAgentConfigCache(projects[0]);
  if (kind === 'dirty') await updateDurableConfig(projects[0], 'local', { helperTemplateId: 'ordinary-pending-setting' });
  if (kind === 'missing-primary') await fs.unlink(primary(projects[0]));
  await expect(prepare()).rejects.toThrow();
  expect(m.native).not.toHaveBeenCalled();
  if (kind === 'missing-primary') await expect(fs.readFile(primary(projects[0]))).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(JSON.parse(await fs.readFile(primary(projects[0]), 'utf8'))).toEqual(originals[0]);
  // Partial constructor reservations were released; ordinary flush barriers do not wait for a failed plan.
  await flushAllAgentConfigs();
});

nativeIt('reserves only transition projects: an unrelated ordinary update flushes and retires old admission', async () => {
  const { metadata } = await prepare();
  await updateDurableConfig(projects[2], 'unrelated', { helperTemplateId: 'unrelated-human-template' });
  // This would wait behind L if the unrelated cache had been reserved.
  await flushAgentConfig(projects[2]);
  expect(JSON.parse(await fs.readFile(primary(projects[2]), 'utf8'))[0].helperTemplateId).toBe('unrelated-human-template');
  expect(() => metadata.current()).toThrow(); expect(loaded(projects[2])[0].helperTemplateId).toBe('unrelated-human-template');
});
