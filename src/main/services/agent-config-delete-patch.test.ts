/** Actual config/cache writers with in-memory persisted files; every native effect is inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { execFile } from 'child_process';
import { deleteDurable, disposeHelper, disposeRetainedPatchHelper, clearAgentConfigCache, flushAllAgentConfigs, peekCachedDurableConfig, deleteAgentBranch } from './agent-config';
import { withPatchRemoval, type PatchRemovalOptions, type PatchRemovalProgressReceipt } from './delete-patch-removal';
import { patchRemovalEffects, runPatchBranchDeletion } from './delete-patch-native-effects';
import { listHelpersEverywhere } from './helper-index';
import { isInsideGitRepo } from './git-service';
import { readOnlyGit } from './read-only-repository-changes';
import { withDeleteReview } from './delete-review-guard';
const files = new Map<string, string>();
let afterRead: ((file: string) => void) | undefined;
let present: boolean, authority: boolean, afterObserved: ((agent: typeof rootAgent) => void) | undefined, receipts: PatchRemovalProgressReceipt[];
const project = path.resolve('inert-patch-project'), foreign = path.resolve('inert-patch-foreign'), worktree = path.resolve('inert-patch-worktree');
const config = (root: string) => path.join(root, '.clubhouse', 'agents.json');
const rootAgent = { id: 'root', name: 'Original root', color: 'blue', createdAt: 'original-root', worktreePath: worktree };
const localHelper = { id: 'helper', name: 'Original helper', color: 'blue', createdAt: 'original-helper', worktreePath: worktree, parentAgentId: 'root' };
const foreignHelper = { ...localHelper, id: 'foreign-helper', parentProjectPath: project };
vi.mock('fs', async () => ({
  promises: await import('fs/promises'), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
// Delivery receipts are real files; nothing was delivered to these mocked worktrees.
vi.mock('./clubhouse-delivered-files', () => ({
  DELIVERED_FILES: new Map(),
  sha256: () => '',
  readDeliveredFiles: async () => new Map(),
  witnessWorktree: async () => null,
  assertSameWorktree: async () => {},
  saveDeliveredFiles: async () => {},
  forgetDeliveredFiles: async () => {},
}));

vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    readFile: vi.fn(async file => { const value = files.get(String(file)); if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); afterRead?.(String(file)); return value; }),
    writeFile: vi.fn(async (file, data) => { files.set(String(file), String(data)); }),
    rename: vi.fn(async (from, to) => { files.set(String(to), files.get(String(from))!); files.delete(String(from)); }),
    stat: vi.fn(async file => ({ dev: 1, ino: String(file), isDirectory: () => true })),
    mkdir: vi.fn(async () => {}), appendFile: vi.fn(async () => {}), copyFile: vi.fn(async () => {}), rm: vi.fn(async () => {}), readdir: vi.fn(async () => []),
  });
});
vi.mock('child_process', () => ({ execFile: vi.fn((_file, _args, _options, callback) => { callback(null, ''); return {}; }) }));
vi.mock('./free-agent-settings');
vi.mock('./fs-utils', () => ({ pathExists: vi.fn(async file => files.has(String(file)) || present && [worktree, path.join(worktree, '.git')].includes(String(file))) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => false) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./delete-patch-native-effects', () => ({ patchRemovalEffects: vi.fn(), runPatchBranchDeletion: vi.fn() }));
vi.mock('./read-only-repository-changes', () => ({ readOnlyGit: vi.fn() }));
function current() { if (!authority) throw new Error('original_authority_retired'); }
function options(root: string, agent: typeof rootAgent): PatchRemovalOptions {
  return { original: { projectPath: root, agentId: agent.id, createdAt: agent.createdAt, path: agent.worktreePath, branch: 'branch' in agent ? agent.branch as string : undefined, head: 'a'.repeat(40), registration: 'b'.repeat(64) }, current,
    beforeEffect: original => { current(); expect(original.projectPath).toBe(root); expect(original.path).toBe(worktree); },
    observed: () => { afterObserved?.(agent); },
    beforeMembership: (original, target) => { current(); expect(original.projectPath).toBe(root); expect([project, foreign]).toContain(target.projectPath); },
    report: receipt => { receipts.push(receipt); } };
}
const scoped = <T,>(run: () => T) => withPatchRemoval(options, run, current);
const disk = (root = project) => JSON.parse(files.get(config(root))!);
beforeEach(() => {
  clearAgentConfigCache(); files.clear(); present = true; authority = true; afterRead = undefined; afterObserved = undefined; receipts = [];
  files.set(config(project), JSON.stringify([rootAgent, localHelper])); files.set(config(foreign), JSON.stringify([foreignHelper]));
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => present, removeFolder: async (_target, before) => { before(); present = false; } });
  vi.mocked(runPatchBranchDeletion).mockImplementation(async (_root, _args, before) => { before(); });
  vi.mocked(listHelpersEverywhere).mockResolvedValue([]); vi.mocked(isInsideGitRepo).mockResolvedValue(false);
  vi.mocked(readOnlyGit).mockResolvedValue(Buffer.from('a'.repeat(40)));
  vi.mocked(execFile).mockImplementation((_f, _a, _o, callback) => { (callback as (error: null, output: string) => void)(null, (_a as string[])[0] === 'rev-list' ? '0' : ''); return {} as never; });
});
afterEach(async () => { afterRead = undefined; await flushAllAgentConfigs(); clearAgentConfigCache(); });
it('acknowledges actual root/cache and persisted membership only after observed inert removal', async () => {
  await scoped(() => deleteDurable(project, 'root')); await flushAllAgentConfigs();
  expect(present).toBe(false); expect(disk().map((row: typeof rootAgent) => row.id)).toEqual(['helper']);
  expect(disk()[0].parentAgentId).toBeUndefined(); expect(peekCachedDurableConfig(project, 'root')).toBeNull();
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed', gone: true }, membership: 'writes_acknowledged', acknowledged: [{ projectPath: project, agentIds: ['helper', 'root'] }] });
});
it('retires authority during the actual post-removal root read before touching cache or disk membership', async () => {
  const before = files.get(config(project));
  afterObserved = () => { clearAgentConfigCache(project); afterRead = file => { if (file === config(project)) authority = false; }; };
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('original_authority_retired'); await flushAllAgentConfigs();
  expect(present).toBe(false); expect(files.get(config(project))).toBe(before);
  expect(peekCachedDurableConfig(project, 'root')?.worktreePath).toBe(worktree);
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed', gone: true }, membership: 'pending', acknowledged: [] });
});
it.each([false, true])('retires during dispose post-read before any live-row mutation (wrong-parent=%s)', async wrongParent => {
  afterObserved = () => {
    if (wrongParent) files.set(config(project), JSON.stringify([rootAgent, { id: 'other', name: 'Other parent', color: 'blue', createdAt: 'other-parent' }, { ...localHelper, parentAgentId: 'other' }]));
    clearAgentConfigCache(project); afterRead = file => { if (file === config(project)) authority = false; };
  };
  const result = await scoped(() => disposeHelper(project, 'helper', { expectedParentId: 'root' })); await flushAllAgentConfigs();
  expect(result.ok).toBe(false); expect(result.message).toContain('original_authority_retired'); expect(present).toBe(false);
  const cached = peekCachedDurableConfig(project, 'helper'); expect(cached?.worktreePath).toBe(worktree); expect(cached?.disposedAt).toBeUndefined();
  const row = disk().find((row: typeof localHelper) => row.id === 'helper'); expect(row.worktreePath).toBe(worktree); expect(row.disposedAt).toBeUndefined(); expect(row.parentAgentId).toBe(wrongParent ? 'other' : 'root');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [] });
});
it('binds foreign cleanup to original observed removal and refuses after its actual awaited read', async () => {
  const before = files.get(config(foreign));
  vi.mocked(listHelpersEverywhere).mockImplementation(async () => {
    clearAgentConfigCache(foreign); afterRead = file => { if (file === config(foreign)) authority = false; };
    return [{ projectPath: foreign, config: foreignHelper }];
  });
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('original_authority_retired'); await flushAllAgentConfigs();
  expect(present).toBe(false); expect(disk().map((row: typeof rootAgent) => row.id)).toEqual(['helper']);
  expect(files.get(config(foreign))).toBe(before); expect(peekCachedDurableConfig(foreign, 'foreign-helper')?.parentAgentId).toBe('root');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [{ projectPath: project, agentIds: ['helper', 'root'] }] });
});
it.each(['absent', 'refused', 'still-present'] as const)('never changes membership after %s removal', async mode => {
  const before = files.get(config(project));
  if (mode === 'absent') present = false;
  if (mode === 'refused') vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => true, removeFolder: async (_target, before) => { authority = false; before(); } });
  if (mode === 'still-present') vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => true, removeFolder: async (_target, before) => { before(); } });
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('patch_removal_'); await flushAllAgentConfigs();
  expect(files.get(config(project))).toBe(before); expect(peekCachedDurableConfig(project, 'root')?.worktreePath).toBe(worktree);
  expect(receipts.at(-1)?.membership).toBe('pending'); expect(receipts.at(-1)?.acknowledged).toEqual([]);
});
it('keeps no-options local deletion on the existing ordinary writer without invoking opt-in native effects', async () => {
  await deleteDurable(project, 'root'); await flushAllAgentConfigs();
  expect(disk().map((row: typeof rootAgent) => row.id)).toEqual(['helper']); expect(patchRemovalEffects).not.toHaveBeenCalled(); expect(receipts).toEqual([]);
});
it('checks original authority after branch-tip await and never dispatches branch deletion when retired', async () => {
  vi.mocked(execFile).mockImplementation((_f, _a, _o, callback) => { authority = false; (callback as (error: null, output: string) => void)(null, 'a'.repeat(40)); return {} as never; });
  const report = vi.fn();
  await expect(deleteAgentBranch(project, { ...rootAgent, branch: 'owned/standby', branchOwned: true, branchStartSha: 'a'.repeat(40) }, report, current)).rejects.toThrow('original_authority_retired');
  expect(runPatchBranchDeletion).not.toHaveBeenCalled(); expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
});
it.each(['moved', 'not-owned', 'checked-out', 'unchanged'] as const)('retains the local branch disposition rule for %s', async mode => {
  vi.mocked(execFile).mockImplementation((_f, _a, _o, callback) => { (callback as (error: null, output: string) => void)(null, (mode === 'moved' ? 'b' : 'a').repeat(40)); return {} as never; });
  if (mode === 'checked-out') vi.mocked(runPatchBranchDeletion).mockRejectedValueOnce(new Error('checked out'));
  const report = vi.fn(); const result = await deleteAgentBranch(project, { ...rootAgent, branch: 'owned/standby', branchOwned: mode !== 'not-owned', branchStartSha: 'a'.repeat(40) }, report, current);
  expect(result).toBe(mode === 'unchanged'); expect(report.mock.calls.at(-1)?.[0].status).toBe(mode === 'unchanged' ? 'removed' : 'kept');
  expect(runPatchBranchDeletion).toHaveBeenCalledTimes(['unchanged', 'checked-out'].includes(mode) ? 1 : 0);
});
it('completes intended foreign membership while preserving unrelated foreign rows', async () => {
  files.set(config(foreign), JSON.stringify([foreignHelper, { ...foreignHelper, id: 'unrelated', parentAgentId: 'other' }, { id: 'other', name: 'Other parent', color: 'red', createdAt: 'other' }]));
  vi.mocked(listHelpersEverywhere).mockResolvedValue([{ projectPath: foreign, config: foreignHelper }]);
  await scoped(() => deleteDurable(project, 'root')); await flushAllAgentConfigs();
  expect(disk(foreign).find((row: typeof foreignHelper) => row.id === 'foreign-helper')?.parentAgentId).toBeUndefined();
  expect(disk(foreign).find((row: typeof foreignHelper) => row.id === 'unrelated')?.parentAgentId).toBe('other');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'writes_acknowledged', acknowledged: [{ projectPath: project, agentIds: ['helper', 'root'] }, { projectPath: foreign, agentIds: ['foreign-helper'] }] });
});
it('refuses a foreign helper that moved to another parent while retaining original observed removal', async () => {
  vi.mocked(listHelpersEverywhere).mockImplementation(async () => {
    files.set(config(foreign), JSON.stringify([{ ...foreignHelper, parentAgentId: 'other' }])); clearAgentConfigCache(foreign);
    return [{ projectPath: foreign, config: foreignHelper }];
  });
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('patch_foreign_membership_changed'); await flushAllAgentConfigs();
  expect(disk(foreign)[0].parentAgentId).toBe('other'); expect(peekCachedDurableConfig(foreign, 'foreign-helper')?.parentAgentId).toBe('other');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [{ projectPath: project, agentIds: ['helper', 'root'] }] });
});
it('refuses local membership drift after removal instead of releasing an unreviewed extra helper', async () => {
  afterObserved = () => { files.set(config(project), JSON.stringify([rootAgent, localHelper, { ...localHelper, id: 'new-unreviewed-helper' }])); clearAgentConfigCache(project); };
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('patch_local_membership_changed'); await flushAllAgentConfigs();
  expect(disk().map((row: typeof rootAgent) => row.id)).toEqual(['root', 'helper', 'new-unreviewed-helper']);
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [] });
});
it('requires the original main-owned admission before entering the native path', async () => {
  const before = files.get(config(project));
  await expect(withPatchRemoval(options, () => deleteDurable(project, 'root'))).rejects.toThrow('patch_native_admission_retired_or_missing');
  expect(patchRemovalEffects).not.toHaveBeenCalled(); expect(files.get(config(project))).toBe(before);
});
it('propagates a thrown undefined final branch guard instead of continuing membership cleanup', async () => {
  vi.mocked(execFile).mockImplementation((_f, _a, _o, callback) => { (callback as (error: null, output: string) => void)(null, 'a'.repeat(40)); return {} as never; });
  const report = vi.fn(); let rejected = false;
  await deleteAgentBranch(project, { ...rootAgent, branch: 'owned/standby', branchOwned: true, branchStartSha: 'a'.repeat(40) }, report, () => { throw undefined; }).then(() => {}, error => { rejected = true; expect(error).toBeUndefined(); });
  expect(rejected).toBe(true); expect(runPatchBranchDeletion).not.toHaveBeenCalled(); expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
});
it('uses original branch fields after native await even if the live row changes, then refuses changed membership', async () => {
  files.set(config(project), JSON.stringify([{ ...rootAgent, branch: 'original/standby', branchOwned: true, branchStartSha: 'a'.repeat(40) }, localHelper]));
  vi.mocked(isInsideGitRepo).mockResolvedValue(true);
  vi.mocked(execFile).mockImplementation((_f, _a, _o, callback) => { (callback as (error: null, output: string) => void)(null, 'a'.repeat(40)); return {} as never; });
  afterObserved = agent => { Object.assign(agent, { branch: 'unreviewed/standby', branchStartSha: 'a'.repeat(40) }); };
  await expect(scoped(() => deleteDurable(project, 'root'))).rejects.toThrow('patch_membership_original_row_changed');
  expect(runPatchBranchDeletion).toHaveBeenCalledExactlyOnceWith(project, ['branch', '-D', '--', 'original/standby'], expect.any(Function));
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, branch: { status: 'removed' }, membership: 'pending', acknowledged: [] });
});
it.each(['root', 'dispose', 'wrong-parent'] as const)('passes detached %s rows to the opt-in commit port and preserves cache/disk when it refuses', async operation => {
  if (operation === 'wrong-parent') afterObserved = agent => { if (agent.id === 'helper') { Object.assign(agent, { parentAgentId: 'different-parent' }); } };
  const commit = vi.fn(async (_original, _scope, before, after) => {
    if (operation === 'root') { expect(before.some((row: typeof rootAgent) => row.id === 'root')).toBe(true); expect(after.some((row: typeof rootAgent) => row.id === 'root')).toBe(false); }
    else { expect(before.find((row: typeof rootAgent) => row.id === 'helper')).toHaveProperty('worktreePath'); expect(after.find((row: typeof rootAgent) => row.id === 'helper')).not.toHaveProperty('worktreePath'); }
    throw new Error('original metadata commit refused');
  });
  const lookup = (projectPath: string, row: typeof rootAgent) => ({ ...options(projectPath, row), commitMembership: commit });
  if (operation === 'root') await expect(withPatchRemoval(lookup, () => deleteDurable(project, 'root'), current)).rejects.toThrow('metadata commit refused');
  else expect((await withPatchRemoval(lookup, () => disposeHelper(project, 'helper', { expectedParentId: 'root' }), current)).ok).toBe(false);
  expect(commit).toHaveBeenCalledOnce(); await flushAllAgentConfigs();
  expect(disk().find((row: typeof rootAgent) => row.id === (operation === 'root' ? 'root' : 'helper'))).toHaveProperty('worktreePath');
  expect(peekCachedDurableConfig(project, operation === 'root' ? 'root' : 'helper')).toHaveProperty('worktreePath');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [] });
});
it('binds a foreign release commit to the intended scope and does not change its live cache on refusal', async () => {
  vi.mocked(listHelpersEverywhere).mockResolvedValue([{ projectPath: foreign, config: foreignHelper }]);
  const commit = vi.fn(async (_original, scope, before, after) => {
    if (scope.projectPath === project) return; // Model only the preceding local commit in this port-boundary fixture.
    expect(scope).toEqual({ projectPath: foreign, agentIds: ['foreign-helper'] });
    expect(before[0]).toHaveProperty('parentAgentId', 'root'); expect(after[0]).not.toHaveProperty('parentAgentId');
    throw new Error('foreign metadata commit refused');
  });
  await expect(withPatchRemoval((root, row) => ({ ...options(root, row), commitMembership: commit }), () => deleteDurable(project, 'root'), current)).rejects.toThrow('foreign metadata commit refused');
  expect(commit).toHaveBeenCalledTimes(2); await flushAllAgentConfigs();
  expect(disk(foreign)[0]).toHaveProperty('parentAgentId', 'root'); expect(peekCachedDurableConfig(foreign, 'foreign-helper')).toHaveProperty('parentAgentId', 'root');
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [{ projectPath: project, agentIds: ['helper', 'root'] }] });
});
it('checks the opt-in original metadata/ref fence after the last branch lookup, preserving observed removal and withholding branch deletion', async () => {
  files.set(config(project), JSON.stringify([{ ...rootAgent, branch: 'owned/standby', branchOwned: true, branchStartSha: 'a'.repeat(40) }, localHelper]));
  vi.mocked(isInsideGitRepo).mockResolvedValue(true); let metadataChanged = false;
  vi.mocked(readOnlyGit).mockImplementation(async () => { metadataChanged = true; return Buffer.from('a'.repeat(40)); });
  await expect(withPatchRemoval((root, row) => ({ ...options(root, row), beforeBranch: () => { if (metadataChanged) throw new Error('original metadata changed during branch lookup'); } }),
    () => deleteDurable(project, 'root'), current)).rejects.toThrow('metadata changed during branch lookup');
  expect(runPatchBranchDeletion).not.toHaveBeenCalled();
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'pending', acknowledged: [], branch: { status: 'kept', reason: 'original authority changed before branch deletion' } });
});

it.each(['no-admission', 'no-review', 'retired', 'wrong-parent', 'wrong-project', 'wrong-target'] as const)('refuses retained helper disposal before effects with %s', async mode => {
  const original = options(project, localHelper).original, before = files.get(config(project));
  const run = () => disposeRetainedPatchHelper(mode === 'wrong-target' ? { ...original, createdAt: 'replacement' } : original,
    { agentId: mode === 'wrong-parent' ? 'other' : 'root', ...(mode === 'wrong-project' && { projectPath: foreign }) });
  if (mode === 'retired') authority = false;
  await expect(mode === 'no-admission' ? withDeleteReview(async () => {}, run)
    : mode === 'no-review' ? scoped(run) : withDeleteReview(async () => {}, () => scoped(run))).rejects.toThrow();
  expect(patchRemovalEffects).not.toHaveBeenCalled(); expect(readOnlyGit).not.toHaveBeenCalled(); expect(files.get(config(project))).toBe(before); expect(present).toBe(true);
});
it('disposes the admitted original helper using the existing private primitive with no legacy status/index reader', async () => {
  const beforeGit = vi.mocked(execFile).mock.calls.length;
  await withDeleteReview(async () => {}, () => scoped(() => disposeRetainedPatchHelper(options(project, localHelper).original, { agentId: 'root' })));
  await flushAllAgentConfigs();
  expect(disk().find((row: typeof localHelper) => row.id === 'helper')).toMatchObject({ parentAgentId: 'root', disposedAt: expect.any(String) });
  expect(disk().find((row: typeof localHelper) => row.id === 'helper').worktreePath).toBeUndefined();
  expect(vi.mocked(execFile).mock.calls.slice(beforeGit).some(call => (call[1] as string[]).includes('status'))).toBe(false);
  expect(receipts.at(-1)).toMatchObject({ removal: { state: 'observed' }, membership: 'writes_acknowledged' });
});
it.each(['mismatch', 'lookup-failed'] as const)('retires retained authority even when the protected tip %s cannot permit deletion', async mode => {
  vi.mocked(readOnlyGit).mockImplementation(async () => { authority = false; if (mode === 'lookup-failed') throw new Error('inert lookup failure'); return Buffer.from('b'.repeat(40)); });
  const report = vi.fn();
  await expect(deleteAgentBranch(project, { ...rootAgent, branch: 'owned/standby', branchOwned: true, branchStartSha: 'a'.repeat(40) }, report, current, true)).rejects.toThrow('original_authority_retired');
  expect(runPatchBranchDeletion).not.toHaveBeenCalled(); expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
});
