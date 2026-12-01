/** Disposable real Git replay + original host plan/cache/publication; native removal and runtime effects remain inert. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ root: '', present: true, effects: 0, afterEffect: undefined as undefined | (() => Promise<void>), native: vi.fn(() => { throw new Error('Native effect forbidden'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('node:os', async original => { const actual = await original<typeof import('node:os')>(); return { ...actual, tmpdir: () => m.root ? `${m.root}/scratch` : actual.tmpdir() }; });
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
vi.mock('child_process', async original => {
  const actual = await original<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const wrapped = ((file: string, args: string[], options: { cwd: string }, callback: unknown) => {
    if (file !== 'git' || !m.root || !options?.cwd?.startsWith(m.root + path.sep) || args.includes('remove') || args.includes('-D') || args.includes('-d')) throw new Error('Out-of-fixture/native Git forbidden');
    return actual.execFile(file, args, options, callback as never);
  }) as typeof actual.execFile;
  Object.defineProperty(wrapped, promisify.custom, { value: (file: string, args: string[], options: { cwd: string }) => {
    let child: ReturnType<typeof wrapped> | undefined;
    const pending = new Promise((resolve, reject) => { child = wrapped(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })); });
    return Object.assign(pending, { child });
  } });
  return { ...actual, exec: m.native, execSync: m.native, execFileSync: m.native, spawn: m.native,
    execFile: wrapped,
  };
});
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.native }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: m.native, agentAccess: m.native, getPermissionMode: m.native }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./context-window', () => ({ contextWindowCheck: m.native }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-auto-state', () => ({ forgetAutoHelper: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => true) }));
vi.mock('./delete-patch-native-effects', () => ({ patchRemovalEffects: vi.fn(), runPatchBranchDeletion: m.native }));
import { clearAgentConfigCache, deleteDurable, flushAllAgentConfigs, updateDurableConfig } from './agent-config';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { DeletePatchPreparation } from './delete-patch-preparation';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
import { prepareDeletePatchCoordinator } from './delete-patch-coordinator';
import { patchRemovalEffects } from './delete-patch-native-effects';
const nativeIt = process.platform === 'win32' ? it.skip : it;
const exec = promisify(execFile);
let project: string, worktree: string, primary: string, base: string, index: string, originalIndex: Buffer;
let store: DeletePatchArtifacts, handles: Array<{ dispose(): void }>;
const current = () => {};
async function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', `core.hooksPath=${os.devNull}`, ...args], { cwd: root, env })).stdout.trim();
}
beforeEach(async () => {
  clearAgentConfigCache(); m.root = ''; m.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patch-host-chain-'))); await fs.mkdir(path.join(m.root, 'scratch'));
  project = path.join(m.root, 'project'); worktree = path.join(m.root, 'original-worktree'); primary = path.join(project, '.clubhouse/agents.json');
  m.present = true; m.effects = 0; m.afterEffect = undefined; handles = []; m.native.mockClear();
  await fs.mkdir(project); await git(project, 'init', '--template=', '-b', 'main'); await fs.writeFile(path.join(project, 'tracked'), 'base\n');
  await git(project, 'add', '.'); await git(project, 'commit', '-m', 'fixture base'); base = await git(project, 'rev-parse', 'HEAD');
  await git(project, 'worktree', 'add', '-b', 'agent', worktree, base);
  await fs.writeFile(path.join(worktree, 'tracked'), 'staged\n'); await git(worktree, 'add', 'tracked'); await fs.writeFile(path.join(worktree, 'tracked'), 'working\n');
  await fs.writeFile(path.join(worktree, 'untracked'), Buffer.from([0, 1, 2, 3]));
  index = path.resolve(worktree, await git(worktree, 'rev-parse', '--git-path', 'index')); originalIndex = await fs.readFile(index);
  await fs.mkdir(path.dirname(primary)); await fs.writeFile(primary, JSON.stringify([{ id: 'agent', name: 'Original', color: 'blue', createdAt: 'original',
    worktreePath: worktree, branch: 'agent', branchStartSha: base, helperTemplateId: 'original-template' }]), { mode: 0o600 });
  await updateDurableConfig(project, 'missing', {});
  await fs.writeFile(path.join(m.root, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Registered', path: project }] }));
  store = new DeletePatchArtifacts({ root: path.join(m.root, 'retained') });
});
afterEach(async () => { m.afterEffect = undefined; for (const handle of handles) handle.dispose(); await flushAllAgentConfigs(); clearAgentConfigCache(); await store?.close(); await fs.rm(m.root, { recursive: true, force: true }); });
async function prepare() {
  const plan = await prepareHostDeletePatchPlan({ projectId: 'project', agentId: 'agent', helpers: 'dispose', force: false }, current);
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' };
  const batch = await new DeletePatchPreparation({ resolve: plan.resolve, store, artifactRoot: path.join(m.root, 'retained') }).prepare(plan.targets, { owner, epoch: 'epoch', id: 'intent', current }); handles.push(batch);
  const retained = await batch.retain('d'.repeat(64));
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => m.present,
    gitRemove: async (_original, before) => {
      for (const output of retained.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
      before(); m.effects++; m.present = false; await m.afterEffect?.(); // No real Git/worktree removal.
    }, removeFolder: m.native });
  const run = vi.fn(async () => deleteDurable(project, 'agent'));
  const coordinator = await prepareDeletePatchCoordinator(plan, batch.summary, retained, { owner, epoch: 'epoch', id: 'intent', current }, {
    current, store, metadata: originalCurrent => plan.createNativeMetadata(batch.summary, originalCurrent), run,
  }); handles.push(coordinator); return { coordinator, run, retained };
}
nativeIt('retains independently replayed staged/working outputs before one inert native entry and completes real primary/cache membership', async () => {
  const { coordinator, run, retained } = await prepare(); expect(m.effects).toBe(0); expect(retained.artifacts).toHaveLength(2);
  const result = await coordinator.execute(); expect(result.state).toBe('completed'); expect(m.effects).toBe(1); expect(run).toHaveBeenCalledOnce();
  expect(result.targets[0]).toMatchObject({ removal: 'observed', membership: 'observed', branch: { status: 'kept', reason: 'Clubhouse did not create it' },
    metadata: [{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }] });
  expect(JSON.parse(await fs.readFile(primary, 'utf8'))).toEqual([]);
  expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(path.join(worktree, 'tracked'), 'utf8')).toBe('working\n');
  expect(await fs.readFile(path.join(worktree, 'untracked'))).toEqual(Buffer.from([0, 1, 2, 3])); expect(m.native).not.toHaveBeenCalled();
  expect((await coordinator.reconcile()).state).toBe('completed'); await expect(coordinator.execute()).rejects.toThrow(); expect(run).toHaveBeenCalledOnce();
});
nativeIt('keeps observed removal partial if H edits the original cache before membership, preserving the human setting and every artifact', async () => {
  const { coordinator, run } = await prepare(); m.afterEffect = async () => { await updateDurableConfig(project, 'agent', { helperTemplateId: 'human-later-template' }); };
  const result = await coordinator.execute(); expect(result.state).toBe('partial'); expect(result.targets[0]).toMatchObject({ removal: 'observed', membership: 'pending', metadata: [] });
  expect(result.artifacts.every(output => output.availability === 'available')).toBe(true); await flushAllAgentConfigs();
  expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0]).toMatchObject({ helperTemplateId: 'human-later-template', worktreePath: worktree });
  expect((await coordinator.reconcile()).state).toBe('partial'); expect(m.effects).toBe(1); expect(run).toHaveBeenCalledOnce(); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt('carries actual original ref/cache witnesses after branch lookup and keeps the owned branch on late H drift', async () => {
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows[0].branchOwned = true;
  await fs.writeFile(primary, JSON.stringify(rows)); clearAgentConfigCache(project); await updateDurableConfig(project, 'missing', {});
  const { coordinator, run } = await prepare(); m.afterEffect = async () => { await updateDurableConfig(project, 'agent', { helperTemplateId: 'human-before-branch' }); };
  const result = await coordinator.execute(); expect(result.state).toBe('partial');
  expect(result.targets[0]).toMatchObject({ removal: 'observed', membership: 'pending', metadata: [], branch: { status: 'kept', reason: 'original authority changed before branch deletion' } });
  expect(m.native).not.toHaveBeenCalled(); expect(m.effects).toBe(1); expect(run).toHaveBeenCalledOnce();
  await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0].helperTemplateId).toBe('human-before-branch');
  expect(await git(project, 'rev-parse', 'refs/heads/agent')).toBe(base); expect(await fs.readFile(index)).toEqual(originalIndex);
});
