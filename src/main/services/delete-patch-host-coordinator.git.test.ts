/** Disposable real Git replay + original host plan/cache/publication; native removal and runtime effects remain inert. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preservingFailure } from '../../../test/dispatcher-work-owner';
const m = vi.hoisted(() => ({ root: '', present: true, effects: 0, afterEffect: undefined as undefined | (() => Promise<void>), beforeRename: undefined as undefined | ((destination: string) => Promise<void>), native: vi.fn(() => { throw new Error('Native effect forbidden'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('node:os', async original => { const actual = await original<typeof import('node:os')>(); return { ...actual, tmpdir: () => m.root ? `${m.root}/scratch` : actual.tmpdir() }; });
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('node:fs/promises'), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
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
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.native, isAgentRunning: vi.fn(() => false), killAgent: vi.fn(async () => { throw new Error('Unmodeled stop forbidden'); }) }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, rename: async (...args: Parameters<typeof actual.rename>) => { await m.beforeRename?.(String(args[1])); return actual.rename(...args); } };
});
vi.mock('./orchestration-policy', () => ({ withAgentLock: async (_project: string, _agent: string, run: () => Promise<unknown>) => run(), settleHelpers: m.native }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: m.native, agentAccess: m.native, getPermissionMode: m.native }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), withSettingsSurface: (_surface: string, _principal: string, run: () => unknown) => run() }));
vi.mock('./context-window', () => ({ contextWindowCheck: m.native }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-auto-state', () => ({ forgetAutoHelper: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => true) }));
vi.mock('./delete-patch-native-effects', () => ({ patchRemovalEffects: vi.fn(), runPatchBranchDeletion: m.native }));
import { clearAgentConfigCache, deleteDurable, deleteAgentBranch, flushAllAgentConfigs, addSessionEntry, peekCachedDurableConfigs, updateDurableConfig } from './agent-config';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { DeletePatchPreparation } from './delete-patch-preparation';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
import { prepareDeletePatchCoordinator } from './delete-patch-coordinator';
import { patchRemovalEffects } from './delete-patch-native-effects';
import { HostDeletePatchCommands } from './delete-patch-host-commands';
import { createHash } from 'node:crypto';
import { deletePatchReviewCanonical, type DeletePatchPreview } from '../../shared/delete-patch-command';
import { selectedPatchRemoval } from './delete-patch-removal';
import { recordSleep } from './agent-runtime/sleep-reason';
import { isAgentRunning, killAgent } from './agent-system';
import { agentRegistry } from './agent-registry';
import { retainedPatchNativePort } from './agent-delete';
import { parseDeletePatchPreview, parseDeletePatchOutcome } from '../../shared/delete-patch-wire';
import { DeletePatchReceiptDispatcher, DeletePatchReceiptError } from './delete-patch-receipt';
import { MobileCommandService, MobileControlError } from './mobile-control';
import type { DeletePatchReceiptCommand } from '../../shared/delete-patch-command';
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
  m.beforeRename = undefined; vi.mocked(isAgentRunning).mockReturnValue(false); vi.mocked(killAgent).mockClear(); agentRegistry.untrack('agent'); agentRegistry.untrack('helper');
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
afterEach(async () => { vi.unstubAllEnvs(); m.beforeRename = undefined; agentRegistry.untrack('agent'); agentRegistry.untrack('helper'); m.afterEffect = undefined; for (const handle of handles) handle.dispose(); vi.useRealTimers(); await flushAllAgentConfigs(); clearAgentConfigCache(); await store?.close(); await fs.rm(m.root, { recursive: true, force: true }); });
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
function hostCommands(epoch = () => 'host-epoch') {
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' }, caller = { owner, current };
  const publish = vi.spyOn(store, 'publish');
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => m.present, gitRemove: async (_target, before) => { before(); m.effects++; m.present = false; await m.afterEffect?.(); }, removeFolder: m.native });
  const native = {
    around: vi.fn(async (input: import('./delete-patch-host-commands').RetainedPatchLifecycleInput, admit: Parameters<import('./delete-patch-host-commands').RetainedPatchNativePort['around']>[1], observe: Parameters<import('./delete-patch-host-commands').RetainedPatchNativePort['around']>[2]) => {
      expect(publish).toHaveBeenCalledTimes(2);
      const work = await admit(input.current); work.checkBeforeRuntime();
      observe({ gate: 'closed', stops: [{ agentId: 'agent', kind: 'root', requested: false, state: 'already_stopped' }] });
      const result = await work.execute();
      observe({ gate: result.state === 'completed' ? 'kept_closed' : 'restored', stops: [{ agentId: 'agent', kind: 'root', requested: false, state: 'already_stopped' }] });
    }),
    runTarget: vi.fn(async (_target: Readonly<import('./delete-patch-outcomes').PatchOutcomeTarget>) => deleteDurable(project, 'agent')),
  };
  const service = new HostDeletePatchCommands({ store, artifactRoot: path.join(m.root, 'retained'), epoch, native }); handles.push(service);
  const selection = { projectId: 'project', agentId: 'agent', helpers: 'dispose' as const, force: false };
  const submit = (preview: DeletePatchPreview) => ({ ...preview.selection, reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') });
  return { service, caller, selection, submit, native, publish };
}
async function receiptHost(commandId: string, callerCurrent = current) {
  const ledger = new MobileCommandService(), host = hostCommands(() => ledger.epoch); host.caller.current = callerCurrent;
  const preview = await host.service.prepare(host.caller, host.selection, commandId);
  const command: DeletePatchReceiptCommand = { ...host.submit(preview), version: 1, type: 'agent.deleteWithPatch', epoch: preview.epoch, commandId };
  const dispatcher = new DeletePatchReceiptDispatcher({ host: host.service, epoch: () => ledger.epoch, enabled: () => true });
  const run = vi.fn(async (input: import('../../shared/mobile-control').MobileCommand) => {
    try { return await dispatcher.submit(host.caller, input as DeletePatchReceiptCommand, ['delete-review-mode'], callerCurrent); }
    catch (error) { if (error instanceof DeletePatchReceiptError) throw new MobileControlError(error.code, error.status); throw error; }
  });
  return { ...host, ledger, preview, command, run, execute: () => ledger.execute(host.caller.owner.requester, command, run, 'mobile', 'same-pin', host.caller.owner.pairing) };
}
nativeIt('keeps modeled removal partial and preserves the actual human disk/cache update through the receipt', async () => {
  const f = await receiptHost('partial-human-setting'); m.afterEffect = async () => { await updateDurableConfig(project, 'agent', { helperTemplateId: 'later-human-template' }); };
  const receipt = await f.execute(), result = receipt.body.result as import('../../shared/delete-patch-command').DeletePatchOutcome;
  expect(receipt.body.status).toBe('completed'); expect(result.state).toBe('partial'); expect(result.targets?.[0]).toMatchObject({ removal: 'observed', membership: 'pending' });
  expect(result.artifacts).toHaveLength(2); for (const output of result.artifacts) expect((await store.status(f.caller.owner, output.artifact.id, current)).state).toBe('available');
  const observed = await f.service.status(f.caller, f.command.commandId); expect(observed.state).toBe('partial'); expect(observed.artifacts.every(output => output.availability === 'available')).toBe(true);
  expect(await f.execute()).toEqual(receipt); expect(f.run).toHaveBeenCalledOnce(); expect(f.native.runTarget).toHaveBeenCalledOnce();
  await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0]).toMatchObject({ helperTemplateId: 'later-human-template', worktreePath: worktree }); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt('returns unknown for an ambiguous native reply; status and duplicate receipt cannot replay the removal', async () => {
  const f = await receiptHost('lost-native-observation');
  f.native.runTarget.mockImplementationOnce(async target => { const row = JSON.parse(await fs.readFile(primary, 'utf8'))[0], options = selectedPatchRemoval(target.original.projectPath, row)!; options.beforeEffect(options.original); m.effects++; throw new Error('inert lost effect reply'); });
  const receipt = await f.execute(), result = receipt.body.result as import('../../shared/delete-patch-command').DeletePatchOutcome;
  expect(result.state).toBe('unknown'); expect(result.artifacts).toHaveLength(2); expect((await f.service.status(f.caller, f.command.commandId)).state).toBe('unknown');
  expect(await f.execute()).toEqual(receipt); expect(f.run).toHaveBeenCalledOnce(); expect(f.native.runTarget).toHaveBeenCalledOnce(); expect(m.effects).toBe(1); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt('retires original human authority after durable retention but before native effects without disclosing retained references', async () => {
  let live = true; const callerCurrent = () => { if (!live) throw new Error('inert original nonce retired'); }, f = await receiptHost('retired-before-effects', callerCurrent);
  f.native.around.mockImplementationOnce(async input => { expect(f.publish).toHaveBeenCalledTimes(2); live = false; input.current(); });
  const receipt = await f.execute(); expect(receipt.statusCode).toBe(403); expect(receipt.body).toMatchObject({ status: 'rejected', error: { code: 'delete_patch_authorization_revoked' } });
  expect(receipt.body).not.toHaveProperty('result'); expect(f.native.runTarget).not.toHaveBeenCalled(); expect(m.effects).toBe(0);
  expect(await fs.readFile(index)).toEqual(originalIndex); expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0]).toMatchObject({ id: 'agent', worktreePath: worktree });
  expect((await store.listForLocalHuman(() => {}))).toHaveLength(2); // Host-human recovery remains independent of retired remote authority.
});
nativeIt('binds the actual human digest to host plan/replay/retention and keeps status read-only after preparation disposal', async () => {
  const { service, caller, selection, submit, native, publish } = hostCommands();
  const preview = await service.prepare(caller, selection, 'reviewed-intent'); expect(publish).not.toHaveBeenCalled(); expect(native.around).not.toHaveBeenCalled();
  await expect(service.submit(caller, 'reviewed-intent', { ...submit(preview), reviewedDigest: '0'.repeat(64) })).rejects.toThrow('review_mismatch'); expect(publish).not.toHaveBeenCalled();
  const result = await service.submit(caller, 'reviewed-intent', submit(preview)); expect(result.state).toBe('completed'); expect(result.lifecycle?.gate).toBe('kept_closed');
  const status = await service.status(caller, 'reviewed-intent'); expect(status.state).toBe('completed');
  expect(status.targets?.[0].metadata?.[0]).toMatchObject({ publication: 'renamed', disk: 'observed', cache: 'accepted' });
  expect(status.artifacts.every(output => output.availability === 'available')).toBe(true);
  await expect(service.submit(caller, 'reviewed-intent', submit(preview))).rejects.toThrow('status_only');
  expect(native.around).toHaveBeenCalledOnce(); expect(native.runTarget).toHaveBeenCalledOnce(); expect(publish).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(path.join(worktree, 'tracked'), 'utf8')).toBe('working\n');
});
nativeIt('retains a reported partial stop on native preparation refusal without inventing any file effect or retrying it', async () => {
  const { service, caller, selection, submit, native } = hostCommands();
  native.around.mockImplementationOnce(async (input, admit, observe) => {
    const work = await admit(input.current); work.checkBeforeRuntime();
    observe({ gate: 'restored', stops: [{ agentId: 'agent', kind: 'root', requested: true, state: 'stopped' }] });
    throw new Error('private stop/identity drift');
  });
  const preview = await service.prepare(caller, selection, 'partial-stop'); const result = await service.submit(caller, 'partial-stop', submit(preview));
  expect(result.state).toBe('partial'); expect(result.lifecycle?.stops[0]).toMatchObject({ requested: true, state: 'stopped' });
  const read = await service.status(caller, 'partial-stop'); expect(read.state).toBe('partial'); expect(read.lifecycle).toEqual(result.lifecycle);
  expect(native.runTarget).not.toHaveBeenCalled(); expect(m.effects).toBe(0); expect(JSON.stringify(result)).not.toContain('private stop');
});
nativeIt.each(['gate', 'unrequested-stop'] as const)('preserves uncertain %s disposition instead of reporting a pre-effect refusal', async boundary => {
  const { service, caller, selection, submit, native } = hostCommands();
  native.around.mockImplementationOnce(async (_input, _admit, observe) => {
    observe({ gate: boundary === 'gate' ? 'unknown' : 'restored', stops: boundary === 'gate' ? [] : [{ agentId: 'agent', kind: 'root', requested: false, state: 'unknown' }] });
    throw new Error('inert uncertain native observation');
  });
  const preview = await service.prepare(caller, selection, `uncertain-${boundary}`), result = await service.submit(caller, preview.commandId, submit(preview));
  expect(result.state).toBe('unknown'); expect((await service.status(caller, preview.commandId)).state).toBe('unknown');
  expect(result.artifacts).toHaveLength(2); expect(native.runTarget).not.toHaveBeenCalled(); expect(m.effects).toBe(0);
});
nativeIt('keeps a lost native observation unknown; fresh review sends nothing and cannot replay the old command', async () => {
  const { service, caller, selection, submit, native } = hostCommands();
  native.runTarget.mockImplementationOnce(async target => {
    const row = JSON.parse(await fs.readFile(primary, 'utf8'))[0];
    const options = selectedPatchRemoval(target.original.projectPath, row)!; options.beforeEffect(options.original);
    m.effects++; throw new Error('inert lost observation');
  });
  const first = await service.prepare(caller, selection, 'unknown-intent'); expect((await service.submit(caller, 'unknown-intent', submit(first))).state).toBe('unknown');
  expect((await service.status(caller, 'unknown-intent')).state).toBe('unknown');
  const fresh = await service.prepare(caller, selection, 'fresh-human-intent'); expect(fresh.reviewId).not.toBe(first.reviewId); expect(m.effects).toBe(1);
  await expect(service.submit(caller, 'unknown-intent', submit(first))).rejects.toThrow('status_only'); expect(m.effects).toBe(1);
  expect(native.runTarget).toHaveBeenCalledOnce();
});
nativeIt('reads the retained original branch tip under inherited foreign Git context without refreshing either index', async () => {
  const foreign = path.join(m.root, 'foreign'); await fs.mkdir(foreign); await git(foreign, 'init', '--template=', '-b', 'other');
  await fs.writeFile(path.join(foreign, 'unrelated'), 'foreign\n'); await git(foreign, 'add', '.'); await git(foreign, 'commit', '-m', 'foreign fixture');
  const foreignIndex = await fs.readFile(path.join(foreign, '.git/index')), primaryIndex = await fs.readFile(path.join(project, '.git/index'));
  vi.stubEnv('GIT_DIR', path.join(foreign, '.git')); vi.stubEnv('GIT_WORK_TREE', foreign); vi.stubEnv('GIT_INDEX_FILE', path.join(foreign, '.git/index'));
  try {
    const report = vi.fn();
    expect(await deleteAgentBranch(project, { id: 'agent', branch: 'agent', branchOwned: true, branchStartSha: 'b'.repeat(40), worktreePath: worktree }, report, current, true)).toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith({ status: 'kept', reason: 'it has moved since the agent was created' });
    expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(path.join(project, '.git/index'))).toEqual(primaryIndex);
    expect(await fs.readFile(path.join(foreign, '.git/index'))).toEqual(foreignIndex); expect(m.native).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
nativeIt.each(['sleeping', 'running', 'clear-reload', 'unrelated-row', 'runtime-replacement', 'session-pointer', 'clear-pointer', 'expired-before-stop', 'expired-at-stop', 'expired-after-stop', 'expired-first-removal', 'expired-after-removal', 'expired-transaction'] as const)('uses actual typed receipt dispatch and retained outputs across %s exit bookkeeping', async mode => {
  const running = !['sleeping', 'expired-first-removal', 'expired-after-removal'].includes(mode);
  let elapsed = mode === 'expired-before-stop' ? 1_000 : 0;
  const helper = path.join(m.root, 'helper-worktree'); await git(project, 'worktree', 'add', '-b', 'helper', helper, base);
  await fs.writeFile(path.join(helper, 'tracked'), 'helper working\n');
  const helperIndex = path.resolve(helper, await git(helper, 'rev-parse', '--git-path', 'index')), originalHelperIndex = await fs.readFile(helperIndex);
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows.push({ id: 'helper', name: 'Original helper', color: 'blue', createdAt: 'original-helper',
    worktreePath: helper, branch: 'helper', branchStartSha: base, parentAgentId: 'agent' });
  if (running) for (const row of rows) { row.orchestrator = 'claude-code'; row.lastSessionId = `original-${row.id}-session`; }
  await fs.writeFile(primary, JSON.stringify(rows)); clearAgentConfigCache(project); await updateDurableConfig(project, 'missing', {});
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' }, caller = { owner, current };
  let releaseFlush!: () => void, enteredFlush!: (cached: ReturnType<typeof peekCachedDurableConfigs>) => void, waiting = false;
  const flushHeld = new Promise<void>(resolve => { releaseFlush = resolve; });
  const flushEntered = new Promise<ReturnType<typeof peekCachedDurableConfigs>>(resolve => { enteredFlush = resolve; });
  const runningIds = new Set(running ? ['agent', 'helper'] : []);
  if (running) {
    for (const row of rows) agentRegistry.register(row.id, { projectPath: project, cwd: row.worktreePath, orchestrator: 'claude-code', runtime: 'pty', nonce: `original-${row.id}` });
    vi.mocked(isAgentRunning).mockImplementation(id => runningIds.has(id));
    vi.mocked(killAgent).mockImplementation(async (id, root, _provider, _trigger, options) => {
      if (mode === 'expired-at-stop') elapsed = 300_000;
      options?.beforeStop?.();
      if (mode === 'expired-after-stop') elapsed = 301_000;
      if (mode === 'expired-transaction') elapsed = 599_000;
      runningIds.delete(id); agentRegistry.untrack(id); // Inert runtime stop, same original registration.
      await Promise.all([recordSleep(root, id, { reason: 'user', at: '2026-12-01T00:00:00.000Z' }),
        addSessionEntry(root, id, { sessionId: mode === 'session-pointer' ? `new-${id}-session` : `original-${id}-session`, startedAt: '2026-12-01T00:00:00.000Z', lastActiveAt: '2026-12-01T00:01:00.000Z', orchestrator: 'claude-code' })]);
      if (mode === 'clear-pointer') await updateDurableConfig(root, id, { lastSessionId: null });
    });
    m.beforeRename = ['expired-at-stop', 'expired-transaction'].includes(mode) ? undefined : async destination => {
      if (!waiting && destination === primary) {
        waiting = true;
        // Observe the pending bookkeeping at the held writer, before a later
        // clean-cache watcher echo can make an unrelated peek unavailable.
        enteredFlush(peekCachedDurableConfigs(project));
        await flushHeld;
      }
    };
  }
  const retained = vi.spyOn(store, 'publish'), remaining = new Set([worktree, helper]), order: string[] = [];
  const originalProjectIndex = await fs.readFile(path.join(project, '.git/index'));
  vi.stubEnv('GIT_DIR', path.join(project, '.git')); vi.stubEnv('GIT_WORK_TREE', project); vi.stubEnv('GIT_INDEX_FILE', path.join(project, '.git/index'));
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async original => remaining.has(original.path),
    gitRemove: async (original, before) => {
      expect(retained).toHaveBeenCalledTimes(4);
      for (const publication of await Promise.all(retained.mock.results.map(value => value.value))) expect((await store.status(owner, publication.id, current)).state).toBe('available');
      if (mode === 'expired-first-removal') elapsed = 300_000;
      before(); order.push(original.agentId); remaining.delete(original.path); // No real removal or process effects.
      if (mode === 'expired-after-removal') elapsed = 301_000;
    }, removeFolder: m.native });
  const actualAround = retainedPatchNativePort.around;
  const around = vi.spyOn(retainedPatchNativePort, 'around').mockImplementation(async (...args) => {
    expect(retained).toHaveBeenCalledTimes(4); // Before entry into the actual root lock/gate/stop lifecycle, not merely before modeled removal.
    for (const publication of await Promise.all(retained.mock.results.map(value => value.value))) expect((await store.status(owner, publication.id, current)).state).toBe('available');
    if (mode === 'expired-before-stop') elapsed = 300_000;
    return actualAround(...args);
  });
  const ledger = new MobileCommandService();
  let firstClock = true;
  const service = new HostDeletePatchCommands({ store, artifactRoot: path.join(m.root, 'retained'), epoch: () => ledger.epoch,
    monotonicNow: () => { if (firstClock) { firstClock = false; return 0; } return elapsed; }, native: retainedPatchNativePort }); handles.push(service);
  const selection = { projectId: 'project', agentId: 'agent', helpers: 'dispose' as const, force: true };
  const preview = await service.prepare(caller, selection, 'actual-retained-entry');
  expect(parseDeletePatchPreview(preview)).toEqual(preview);
  const submission = { ...selection, reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') };
  const dispatcher = new DeletePatchReceiptDispatcher({ host: service, epoch: () => ledger.epoch, enabled: () => true });
  const command: DeletePatchReceiptCommand = { ...submission, version: 1, type: 'agent.deleteWithPatch', epoch: preview.epoch, commandId: preview.commandId };
  const run = vi.fn((value: import('../../shared/mobile-control').MobileCommand) => dispatcher.submit(caller, value as DeletePatchReceiptCommand, ['delete-review-mode'], current));
  if (mode.startsWith('expired-')) elapsed = 299_000;
  const receipts = Promise.all([ledger.execute(owner.requester, command, run, 'mobile', 'original-pin', owner.pairing), ledger.execute(owner.requester, command, run, 'mobile', 'original-pin', owner.pairing)]);
  await preservingFailure(async () => {
    if (running && !['expired-before-stop', 'expired-at-stop', 'expired-transaction'].includes(mode)) {
      const cached = await Promise.race([flushEntered, receipts.then(() => { throw new Error('Receipt completed before the held bookkeeping flush'); })]);
      expect(waiting).toBe(true); expect(order).toEqual([]); expect(retained).toHaveBeenCalledTimes(4);
      expect(cached.state).toBe('loaded');
      if (cached.state === 'loaded') expect(cached.agents.find(row => row.id === 'helper')?.lastSleep?.reason).toBe('user');
      if (mode === 'clear-reload') {
        clearAgentConfigCache(project); await updateDurableConfig(project, 'missing', {});
        const equalBytes = peekCachedDurableConfigs(project); expect(equalBytes.state === 'loaded' && equalBytes.agents).toEqual(rows);
      }
      if (mode === 'unrelated-row') await updateDurableConfig(project, 'agent', { helperTemplateId: 'later-human-choice' });
      if (mode === 'runtime-replacement') agentRegistry.register('helper', { projectPath: project, cwd: helper, orchestrator: 'claude-code', runtime: 'pty', nonce: 'replacement' });
    }
  }, async () => {
    releaseFlush();
    await receipts;
  });
  const [receipt, duplicate] = await receipts;
  expect(duplicate).toEqual(receipt); expect(receipt.statusCode).toBe(200); expect(receipt.body.status).toBe('completed'); expect(run).toHaveBeenCalledOnce(); expect(around).toHaveBeenCalledOnce();
  const result = receipt.body.result as import('../../shared/delete-patch-command').DeletePatchOutcome;
  if (['expired-before-stop', 'expired-at-stop', 'expired-first-removal'].includes(mode)) {
    expect(order).toEqual([]); expect(m.effects).toBe(0);
    expect(killAgent).toHaveBeenCalledTimes(mode === 'expired-at-stop' ? 1 : 0);
    if (mode === 'expired-at-stop') {
      expect(result.lifecycle?.stops).toEqual([{ agentId: 'helper', kind: 'helper', requested: false, state: 'not_requested', stopError: 'stop_failed' }]);
      expect(isAgentRunning('helper')).toBe(true); expect(isAgentRunning('agent')).toBe(true);
    } else expect(result.lifecycle?.stops?.every(stop => !stop.requested && stop.state === 'already_stopped')).toBe(true);
    expect(result.lifecycle?.gate).toBe(mode === 'expired-before-stop' ? 'unchanged' : 'restored');
    expect(JSON.parse(await fs.readFile(primary, 'utf8'))).toEqual(rows); expect(result.artifacts).toHaveLength(4);
    for (const output of result.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
    expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(helperIndex)).toEqual(originalHelperIndex); return;
  }
  if (!['running', 'sleeping', 'session-pointer', 'clear-pointer', 'expired-after-stop', 'expired-after-removal'].includes(mode)) {
    expect(result.state).toBe(mode === 'runtime-replacement' ? 'unknown' : 'partial'); expect(order).toEqual([]); expect(m.effects).toBe(0); expect(result.artifacts).toHaveLength(4);
    expect(result.lifecycle?.stops).toEqual([{ agentId: 'helper', kind: 'helper', requested: true, state: 'stopped' }]);
    for (const output of result.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
    await flushAllAgentConfigs();
    const persisted = JSON.parse(await fs.readFile(primary, 'utf8'));
    expect(persisted.map((row: { id: string }) => row.id)).toEqual(['agent', 'helper']);
    expect(persisted[1]).toMatchObject({ lastSleep: { reason: 'user' }, sessionHistory: [{ sessionId: mode === 'session-pointer' ? 'new-helper-session' : 'original-helper-session' }] });
    if (mode === 'unrelated-row') expect(persisted[0].helperTemplateId).toBe('later-human-choice');
    expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(helperIndex)).toEqual(originalHelperIndex);
    expect((await service.status(caller, preview.commandId)).state).toBe(mode === 'runtime-replacement' ? 'unknown' : 'partial'); return;
  }
  expect(result.state, JSON.stringify({ lifecycle: result.lifecycle, targets: result.targets, order })).toBe('completed'); expect(order).toEqual(['helper', 'agent']);
  expect(parseDeletePatchOutcome(result, preview)).toEqual(result);
  expect(result.artifacts).toHaveLength(4); expect(result.lifecycle?.stops).toEqual([
    { agentId: 'helper', kind: 'helper', requested: running, state: running ? 'stopped' : 'already_stopped' }, { agentId: 'agent', kind: 'root', requested: running, state: running ? 'stopped' : 'already_stopped' }]);
  const saved = JSON.parse(await fs.readFile(primary, 'utf8'));
  expect(saved).toEqual([expect.objectContaining({ id: 'helper', disposedAt: expect.any(String) })]);
  if (running) {
    const nativeId = mode === 'session-pointer' ? 'new-helper-session' : 'original-helper-session';
    expect(saved[0]).toMatchObject({ lastSleep: { reason: 'user', at: '2026-12-01T00:00:00.000Z' },
      sessionHistory: [{ sessionId: nativeId, startedAt: '2026-12-01T00:00:00.000Z', lastActiveAt: '2026-12-01T00:01:00.000Z', orchestrator: 'claude-code' }] });
    if (mode === 'clear-pointer') expect(saved[0]).not.toHaveProperty('lastSessionId');
    else expect(saved[0].lastSessionId).toBe(nativeId);
    const cached = peekCachedDurableConfigs(project); expect(cached.state === 'loaded' && cached.agents).toEqual(saved);
  }
  expect(result.targets?.every(value => value.removal === 'observed' && value.membership === 'observed' && value.metadata?.[0].cache === 'accepted')).toBe(true);
  expect((await service.status(caller, preview.commandId)).state).toBe('completed'); expect(order).toEqual(['helper', 'agent']);
  expect(ledger.lookup(owner.requester, ledger.epoch, command.commandId, 'original-pin', owner.pairing).body).toMatchObject({ error: { code: 'receipt_unknown' } });
  await expect(service.submit(caller, preview.commandId, submission)).rejects.toThrow('status_only');
  expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(helperIndex)).toEqual(originalHelperIndex); expect(m.native).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(project, '.git/index'))).toEqual(originalProjectIndex);
});
nativeIt.each([false, true])('settles an admitted target across transaction expiry before refusing the next target (timers=%s)', async timers => {
  const helper = path.join(m.root, 'helper-worktree'); await git(project, 'worktree', 'add', '-b', 'helper', helper, base);
  await fs.writeFile(path.join(helper, 'tracked'), 'helper working\n');
  const helperIndex = path.resolve(helper, await git(helper, 'rev-parse', '--git-path', 'index')), originalHelperIndex = await fs.readFile(helperIndex);
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); rows.push({ id: 'helper', name: 'Original helper', color: 'blue', createdAt: 'original-helper',
    worktreePath: helper, branch: 'helper', branchStartSha: base, parentAgentId: 'agent' });
  await fs.writeFile(primary, JSON.stringify(rows)); clearAgentConfigCache(project); await updateDurableConfig(project, 'missing', {});
  if (timers) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let elapsed = 0;
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' }, caller = { owner, current }, remaining = new Set([worktree, helper]);
  const retained = vi.spyOn(store, 'publish'), order: string[] = [];
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async original => remaining.has(original.path),
    gitRemove: async (original, before) => {
      expect(retained).toHaveBeenCalledTimes(4); before();
      order.push(original.agentId); remaining.delete(original.path); m.effects++;
      // Cross the fixed transaction deadline immediately after the actual
      // first target's effect admission, before observation/branch/membership.
      elapsed = 599_000;
      if (timers) await vi.advanceTimersByTimeAsync(300_000);
    }, removeFolder: m.native });
  const service = new HostDeletePatchCommands({ store, artifactRoot: path.join(m.root, 'retained'), epoch: () => 'epoch', monotonicNow: () => elapsed, native: retainedPatchNativePort }); handles.push(service);
  const selection = { projectId: 'project', agentId: 'agent', helpers: 'dispose' as const, force: true };
  const preview = await service.prepare(caller, selection, `mid-target-${timers}`);
  elapsed = 299_000; if (timers) await vi.advanceTimersByTimeAsync(299_000);
  const result = await service.submit(caller, preview.commandId, { ...selection, reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') });
  expect(result.state).toBe('partial'); expect(order).toEqual(['helper']); expect(m.effects).toBe(1);
  expect(result.targets?.find(target => target.target.agentId === 'helper')).toMatchObject({ removal: 'observed', membership: 'observed',
    branch: { status: 'kept', reason: 'Clubhouse did not create it' }, metadata: [{ disk: 'observed', cache: 'accepted' }] });
  const persisted = JSON.parse(await fs.readFile(primary, 'utf8'));
  expect(persisted).toEqual([rows[0], expect.objectContaining({ id: 'helper', disposedAt: expect.any(String) })]);
  const cached = peekCachedDurableConfigs(project); expect(cached.state === 'loaded' && cached.agents).toEqual(persisted);
  expect(result.artifacts).toHaveLength(4); for (const output of result.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
  expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(helperIndex)).toEqual(originalHelperIndex);
  expect((await service.status(caller, preview.commandId)).state).toBe('partial'); expect(order).toEqual(['helper']);
  await expect(service.submit(caller, preview.commandId, { ...selection, reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') })).rejects.toThrow('status_only');
});
nativeIt('refuses actual ordinary cache drift after retained admission before gates or runtime/native effects and preserves the ordinary write', async () => {
  const owner = { host: 'host', requester: 'desktop', pairing: 'original' }, caller = { owner, current };
  const native = { ...retainedPatchNativePort,
    around: (input: Parameters<typeof retainedPatchNativePort.around>[0], admit: Parameters<typeof retainedPatchNativePort.around>[1], observe: Parameters<typeof retainedPatchNativePort.around>[2]) =>
      retainedPatchNativePort.around(input, async runtimeCurrent => {
        const work = await admit(runtimeCurrent); await updateDurableConfig(project, 'agent', { helperTemplateId: 'human-before-stop' }); return work;
      }, observe),
  };
  const service = new HostDeletePatchCommands({ store, artifactRoot: path.join(m.root, 'retained'), epoch: () => 'epoch', native }); handles.push(service);
  const selection = { projectId: 'project', agentId: 'agent', helpers: 'dispose' as const, force: true };
  const preview = await service.prepare(caller, selection, 'cache-before-stop');
  const result = await service.submit(caller, preview.commandId, { ...selection, reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') });
  expect(result.state).toBe('refused'); expect(result.lifecycle).toEqual({ gate: 'unchanged', stops: [] }); expect(m.effects).toBe(0); expect(m.native).not.toHaveBeenCalled();
  expect(result.artifacts).toHaveLength(2); await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0]).toMatchObject({ helperTemplateId: 'human-before-stop', worktreePath: worktree });
  expect(await fs.readFile(index)).toEqual(originalIndex);
});
