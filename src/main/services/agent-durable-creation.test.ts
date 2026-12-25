import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, DurableAgentCreation, DurableCreationEvent, StartDurableCreationParams } from '../../shared/types';
import { errorTypeOf } from '../telemetry/types';
import { durableConfigFailure } from './agent-config-failures';
import { forgetDelivery } from './managed-agents/delivery-records';
import { witnessWorktree, forgetDeliveredFiles } from './clubhouse-delivered-files';
import { agentIdOwners, generateDurableId } from './agent-ids';
import { buildAgentsById, configCache, newCacheEntry, recordAgentFieldWriters } from './agent-config-cache';
import { AgentConfigBackupGuardError, flushAgentConfig, projectInitializations, writeAgents } from './agent-config-store';
import { peekDurableConfigs } from './agent-config-queries';
import { contextWindowCheck } from './context-window';
import { execGitFileAsync, withDurableCreationGit } from './agent-git';
import { isInsideGitRepo } from './git-service';
import { pathExists } from './fs-utils';
import { deleteAgentBranch } from './agent-worktree-removal';
import { afterDeletion, releaseForeignHelpersOf } from './agent-ending';
import { ensureLocalExcludes } from './local-excludes';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import {
  beginDurableCreation, checkDurableCreation, creationInProgressResult, DurableCreationCancelledError,
  finishImportedCreation, INTERRUPTED_CREATION_REASON, isCreationOwnedElsewhere, isDurableCreationActive,
  onDurableCreationEvent, recoverInterruptedCreations, stopDurableCreation, writeCreationMutation,
} from './agent-durable-creation';

const disk = vi.hoisted(() => ({ mkdir: vi.fn(), rm: vi.fn() }));
vi.mock('fs/promises', () => disk);
const importDisk = vi.hoisted(() => ({ lstatSync: vi.fn(), mkdirSync: vi.fn(), realpathSync: { native: vi.fn() } }));
vi.mock('fs', () => importDisk);
vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.resolve('test-base') }));
vi.mock('./agent-git', async importOriginal => ({
  ...await importOriginal<typeof import('./agent-git')>(), execGitFileAsync: vi.fn(), ensureCreationDirectory: vi.fn(),
}));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn() }));
vi.mock('./agent-ids', () => ({
  generateDurableId: vi.fn(), agentIdOwners: new Map(),
  isSameProject: async (a: string, b: string) => path.resolve(a) === path.resolve(b),
}));
vi.mock('./agent-config-store', async () => ({
  ...await import('./agent-config-cache'), ...await import('./agent-config-failures'),
  AgentConfigBackupGuardError: class extends Error {},
  projectInitializations: new Map(), writeAgents: vi.fn(), flushAgentConfig: vi.fn(),
  readAgents: async (root: string) => entry(root).agents,
  readAgentsEntry: async (root: string) => entry(root),
}));
vi.mock('./agent-config-queries', () => ({ peekDurableConfigs: vi.fn() }));
vi.mock('./agent-ending', () => ({
  afterDeletion: vi.fn(), helpersEnded: vi.fn(), releaseForeignHelpersOf: vi.fn(),
  releaseHelpersOf: (agents: DurableAgentConfig[]) => agents,
}));
vi.mock('./agent-worktree-removal', () => ({ deleteAgentBranch: vi.fn() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./clubhouse-delivered-files', () => ({ witnessWorktree: vi.fn(), forgetDeliveredFiles: vi.fn() }));
vi.mock('./context-window', () => ({ contextWindowCheck: vi.fn() }));
vi.mock('./local-excludes', () => ({ ensureLocalExcludes: vi.fn() }));
vi.mock('./fs-utils', () => ({ pathExists: vi.fn() }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: (p: StartDurableCreationParams) => p.access ?? 'ask' }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../telemetry/workspace', () => ({ stepUnderFlow: (_: string, run: () => unknown) => run() }));
vi.mock('./main-stall-monitor', () => ({ trackOperation: (_: string, run: () => unknown) => run() }));

const project = path.resolve('project');
const other = path.resolve('other');
const helpers = getDispatcherHelpersPath();
const worktree = (folder: string) => path.join(project, '.clubhouse', 'agents', folder);
const request = { name: 'Pilot', color: 'blue' };
const sha = 'a'.repeat(40);
const createdAt = '2026-01-02T00:00:00.000Z';
const git = vi.mocked(execGitFileAsync);
const events: DurableCreationEvent[] = [];
const flushed: DurableAgentConfig[][] = [];
let unsubscribe: () => void;

function agent(id: string, fields: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { ...request, id, createdAt, ...fields };
}

function seed(root: string, ...agents: DurableAgentConfig[]) {
  const cache = newCacheEntry(agents, JSON.stringify(agents), false);
  configCache.set(root, cache);
  return cache;
}

function entry(root = project) {
  return configCache.get(root) ?? seed(root);
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

beforeEach(() => {
  let id = 0;
  vi.mocked(generateDurableId).mockImplementation(() => 'agent-' + ++id);
  vi.mocked(isInsideGitRepo).mockResolvedValue(true);
  vi.mocked(contextWindowCheck).mockResolvedValue({ state: 'ok' });
  vi.mocked(pathExists).mockResolvedValue(false);
  vi.mocked(peekDurableConfigs).mockResolvedValue([]);
  vi.mocked(witnessWorktree).mockResolvedValue(null);
  vi.mocked(releaseForeignHelpersOf).mockResolvedValue(undefined);
  disk.rm.mockResolvedValue(undefined);
  git.mockResolvedValue(sha + '\n');

  // Keep real field ownership and cache identity. A flush snapshots exactly what recovery would see.
  vi.mocked(writeAgents).mockImplementation(async (root, agents, _defer, accepted, persistence, written, guard) => {
    guard?.check();
    const cache = entry(root);
    cache.agents = agents;
    cache.agentsById = buildAgentsById(agents);
    cache.revision++;
    recordAgentFieldWriters(cache, persistence, written);
    accepted?.();
  });
  vi.mocked(flushAgentConfig).mockImplementation(async root => {
    flushed.push(structuredClone(entry(root).agents));
  });
  unsubscribe = onDurableCreationEvent(event => events.push(event));
});

afterEach(() => {
  unsubscribe();
  events.length = flushed.length = 0;
  configCache.clear();
  projectInitializations.clear();
  agentIdOwners.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('admission before creating a record', () => {
  it.each([
    [{ name: '../escape' }, /agent name/],
    [{ folderName: 'sub/dir' }, /agent name/],
    [{ folderName: 'CoN' }, /reserved/],
    [{ branchName: 'safe/--orphan' }, /branch name/],
    [{ branchFrom: '--help' }, /cannot start/],
    [{ branchFrom: 'main\nHEAD' }, /control characters/],
    [{ controllerHelper: true as const }, /dispatcher-helpers/],
  ] as const)('refuses %j in both preflight and creation', async (fields, message) => {
    const params = { ...request, ...fields };
    await expect(checkDurableCreation(project, params)).rejects.toThrow(message);
    await expect(beginDurableCreation(project, params)).rejects.toThrow(message);
    expect(writeAgents).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it('suggests the first free suffix and rejects a taken branch even under a different folder', async () => {
    seed(project, agent('old', { worktreePath: worktree('Pilot-2'), branch: 'reserved' }));
    vi.mocked(pathExists).mockResolvedValueOnce(true);
    await expect(checkDurableCreation(project, request)).rejects.toThrow(/left over.*Pilot-3/);
    await expect(beginDurableCreation(project, { ...request, branchName: 'reserved' })).rejects.toThrow(/uses the branch/);
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('verifies the parent in its own project, including for agents without worktrees', async () => {
    const params = { ...request, useWorktree: false, parentAgentId: 'lead', parentProjectPath: other, disposable: true };
    seed(project, agent('lead'));
    await expect(checkDurableCreation(project, params)).rejects.toThrow('Parent agent not found');
    seed(other, agent('lead', { disposedAt: createdAt }));
    await expect(beginDurableCreation(project, params)).rejects.toThrow(/disposed/);
    seed(other, agent('lead'));
    const handle = await beginDurableCreation(project, params);
    expect(await handle.done).toMatchObject({ parentAgentId: 'lead', parentProjectPath: other, disposable: true });
    expect(git).not.toHaveBeenCalled();
    expect(flushAgentConfig).not.toHaveBeenCalled();
  });

  it.each([{ sandbox: null }, { approvalPolicy: 'sometimes' }])('refuses corrupt policy %j before any record write', async fields => {
    await expect(beginDurableCreation(project, { ...request, ...fields } as unknown as StartDurableCreationParams))
      .rejects.toThrow(/polic/);
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('requires a fresh context confirmation and resolves default model to the CLI default', async () => {
    vi.mocked(contextWindowCheck).mockResolvedValue({ state: 'unknown', message: 'offline' });
    await expect(beginDurableCreation(project, { ...request, model: 'default', orchestrator: 'codex' }, { contextWindow: 'large' }))
      .rejects.toThrow(/not confirmed.*offline/);
    expect(contextWindowCheck).toHaveBeenCalledWith(project, 'codex', undefined, 'large', { refresh: true });
    expect(writeAgents).not.toHaveBeenCalled();
  });
});

describe('creation and ownership', () => {
  it('persists policy and ownership before Git advances and only reports ready after injection', async () => {
    const params: StartDurableCreationParams = {
      ...request, folderName: 'pilot-dir', branchName: 'team/work', branchFrom: 'origin/main',
      creationRequestId: 'ui', orchestrator: 'codex', model: 'large', effort: 'high', access: 'auto',
      sandbox: 'read-only', approvalPolicy: 'on-request', mcpIds: ['files'], mcpConfigs: { files: { root: 'src' } },
    };
    const wt = worktree('pilot-dir');
    const inject = vi.fn(async (snapshot: DurableAgentConfig) => { snapshot.name = 'mutated'; });
    const barriers: number[] = [];
    git.mockImplementation(async () => { barriers.push(flushed.length); return sha + '\n'; });
    const handle = await beginDurableCreation(project, params, {
      contextWindow: 'extended', connectToDispatcher: false, inject, emitEvents: true,
    });
    const ready = await handle.done;
    expect(flushed[0]).toEqual([handle.config]);
    expect(handle.config).toMatchObject({
      ...request, branch: 'team/work', branchOwned: false, worktreePath: wt, access: 'auto', freeAgentMode: true,
      sandbox: 'read-only', approvalPolicy: 'on-request', orchestrator: 'codex', model: 'large', effort: 'high',
      contextWindow: 'extended', orchestration: { connectToDispatcher: false }, mcpIds: ['files'], mcpConfigs: params.mcpConfigs,
      creation: { requestId: 'ui', stage: 'config_created', state: 'creating', owner: { pid: process.pid },
        startedAt: handle.config.createdAt, heartbeatAt: handle.config.createdAt },
    });
    expect(ensureLocalExcludes).toHaveBeenCalledWith(project, expect.any(Function));
    expect(barriers).toEqual([1, 1, 1, 3]);
    expect(git.mock.calls.map(([args]) => args)).toEqual([
      ['rev-parse', 'HEAD'], ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}'],
      ['branch', '--no-track', '--', 'team/work', sha], ['worktree', 'add', '--', wt, 'team/work'],
    ]);
    const signal = git.mock.calls[1][3];
    expect(signal).toBeInstanceOf(AbortSignal);
    for (const [, cwd, , passed] of git.mock.calls.slice(1)) {
      expect(cwd).toBe(project);
      expect(passed).toBe(signal);
    }
    expect(flushed[1][0]).toMatchObject({ branchOwned: true, branchStartSha: sha, createdFromCommit: sha });
    expect(flushed[1][0].creation).not.toHaveProperty('folderOwned');
    expect(flushed[2][0].creation?.folderOwned).toBe(true);
    expect(disk.mkdir).toHaveBeenCalledWith(wt, undefined);
    expect(inject).toHaveBeenCalledOnce();
    expect(events.map(e => e.stage)).toEqual(['config_created', 'worktree_added', 'config_injected', 'ready']);
    expect(events.map(e => e.config?.creation?.stage)).toEqual(['config_created', 'worktree_added', 'config_injected', undefined]);
    expect(ready).toMatchObject({ ...request, branchOwned: true, branchStartSha: sha });
    expect(ready).not.toHaveProperty('creation');
    expect(flushed[3]).toEqual([ready]);
    expect(creationInProgressResult(ready.id)).toBeNull();
  });

  it('creates isolated controller scratch space without a git branch even with useWorktree off', async () => {
    const handle = await beginDurableCreation(helpers, { ...request, controllerHelper: true, useWorktree: false });
    const ready = await handle.done;
    const scratch = path.join(helpers, ready.id);
    expect(ready).toMatchObject({ worktreePath: scratch, controllerHelper: true });
    expect(ready).not.toHaveProperty('branch');
    expect(disk.mkdir).toHaveBeenCalledWith(scratch, { mode: 0o700 });
    expect(flushed[1][0].creation?.folderOwned).toBe(true);
    expect(ensureLocalExcludes).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it('checks target-repo agents and runs controller helper git in the target, keeping records separate', async () => {
    const params = { ...request, controllerHelper: true as const, targetProjectPath: project };
    vi.mocked(peekDurableConfigs).mockResolvedValueOnce([agent('other', { branch: 'Pilot/standby', worktreePath: worktree('taken') })]);
    await expect(checkDurableCreation(helpers, params)).rejects.toThrow(/uses the branch/);
    const ready = await (await beginDurableCreation(helpers, params)).done;
    const wt = path.join(helpers, ready.id, 'worktree');
    expect(ready).toMatchObject({ targetProjectPath: project, worktreePath: wt, controllerHelper: true });
    expect(git.mock.calls.map(([, cwd]) => cwd)).toEqual([project, project, project, project]);
    expect(disk.mkdir).toHaveBeenCalledWith(wt, { mode: 0o700 });
    expect(entry(helpers).agents).toEqual([ready]);
    expect(entry().agents).toEqual([]);
  });

  it('reuses only the implicit standby branch and records its own tip without claiming it', async () => {
    const tip = 'f'.repeat(64);
    git.mockImplementation(async ([cmd, ...args]) => {
      if (cmd === 'branch') throw new Error('exists');
      return args.at(-1) === 'refs/heads/Pilot/standby^{commit}' ? tip + '\n' : sha;
    });
    const ready = await (await beginDurableCreation(project, request)).done;
    expect(ready).toMatchObject({ branchOwned: false, createdFromCommit: tip });
    expect(ready).not.toHaveProperty('branchStartSha');
  });

  it.each([{ branchName: 'named' }, { branchFrom: 'main' }])('never adopts a branch for %j', async fields => {
    git.mockImplementation(async ([cmd]) => {
      if (cmd === 'branch') throw new Error('exists');
      return sha;
    });
    const handle = await beginDurableCreation(project, { ...request, ...fields });
    await expect(handle.done).rejects.toThrow(/Could not create.*exists/);
    expect(disk.mkdir).not.toHaveBeenCalled();
    expect(deleteAgentBranch).not.toHaveBeenCalled();
    expect(entry().agents).toEqual([]);
  });
});

describe('cancellation and rollback', () => {
  it('reserves the folder and branch through cleanup, scopes cancellation to the project, then permits retry', async () => {
    const adding = gate(), cleaning = gate(), release = gate();
    git.mockImplementation(async ([cmd, action], _root, _buffer, signal) => {
      if (cmd !== 'worktree' || action !== 'add') return sha;
      adding.open();
      return new Promise<string>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    disk.rm.mockImplementationOnce(async () => { cleaning.open(); await release.wait; });
    const handle = await beginDurableCreation(project, request, { keepFailedRecord: true });
    await adding.wait;
    const { id } = handle.config;
    expect(creationInProgressResult(id)).toMatchObject({ ok: false });
    const wrongProject = stopDurableCreation(other, id);
    const wrongProjectAborted = git.mock.calls.at(-1)![3]?.aborted;
    const stopped = stopDurableCreation(project, id);
    await cleaning.wait;
    try {
      expect(isDurableCreationActive(id)).toBe(true);
      await expect(checkDurableCreation(project, request)).rejects.toThrow(/being created/);
      await expect(beginDurableCreation(project, { ...request, name: 'different', branchName: 'Pilot/standby' }))
        .rejects.toThrow(/uses the branch/);
    } finally {
      release.open();
    }
    expect(await stopped).toBe(true);
    expect(wrongProjectAborted).toBe(false);
    expect(await wrongProject).toBe(false);
    expect(entry().agents).toEqual([]);
    expect(isDurableCreationActive(id)).toBe(false);
    await expect(handle.done).rejects.toBeInstanceOf(DurableCreationCancelledError);
    expect(git).toHaveBeenCalledWith(['worktree', 'remove', '--force', '--', worktree('Pilot')], project);
    expect(disk.rm).toHaveBeenCalledWith(worktree('Pilot'), { recursive: true, force: true });
    expect(deleteAgentBranch).toHaveBeenCalledWith(project, { id, branch: 'Pilot/standby', branchOwned: true, branchStartSha: sha });
    expect(afterDeletion).toHaveBeenCalledWith(id);
    expect(forgetDelivery).toHaveBeenCalledWith(id);
    expect(events.map(e => e.stage)).toEqual(['cancelled']);
    expect(await stopDurableCreation(project, id)).toBe(false);
    await expect(checkDurableCreation(project, request)).resolves.toBeUndefined();
  });

  it('leaves a racing folder intact, releasing just the new branch and invalidating stale ownership fields', async () => {
    disk.mkdir.mockRejectedValueOnce(Object.assign(new Error('collision'), { code: 'EEXIST' }));
    const handle = await beginDurableCreation(project, request, { keepFailedRecord: true, emitEvents: true });
    await expect(handle.done).rejects.toThrow(/appeared/);
    expect(disk.rm).not.toHaveBeenCalled();
    expect(deleteAgentBranch).toHaveBeenCalledOnce();
    expect(entry().agents).toHaveLength(1);
    const failed = entry().agents[0];
    for (const field of ['branch', 'branchOwned', 'branchStartSha', 'createdFromCommit', 'worktreePath']) {
      expect(failed).not.toHaveProperty(field);
    }
    expect(failed.creation).toEqual({
      startedAt: handle.config.createdAt, state: 'failed', stage: 'failed', reason: expect.stringContaining('appeared'),
    });
    expect(flushed.at(-1)).toEqual([failed]);
    expect(events.at(-1)).toMatchObject({ stage: 'failed', config: failed, reason: failed.creation!.reason });
  });

  it('keeps the original worktree failure even if unregistering and releasing foreign helpers fail', async () => {
    git.mockImplementation(async ([cmd]) => {
      if (cmd === 'worktree') throw new Error('checkout refused');
      return sha;
    });
    vi.mocked(releaseForeignHelpersOf).mockRejectedValueOnce(new Error('offline'));
    const handle = await beginDurableCreation(project, request);
    await expect(handle.done).rejects.toThrow(/Failed to create git worktree.*checkout refused/);
    expect(disk.rm).toHaveBeenCalledOnce();
    expect(entry().agents).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ stage: 'failed', agentId: handle.config.id, reason: expect.stringContaining('checkout refused') })]);
    expect(events[0]).not.toHaveProperty('config');
  });

  it('rolls back a required setup error but tolerates optional setup failure', async () => {
    const inject = async () => { throw new Error('template missing'); };
    const sibling = agent('sibling');
    seed(project, sibling);
    const required = await beginDurableCreation(project, request, { inject, injectRequired: true });
    await expect(required.done).rejects.toThrow(/Could not set up.*template missing/);
    expect(entry().agents).toEqual([sibling]);
    const optional = await beginDurableCreation(project, request, { inject });
    await expect(optional.done).resolves.toMatchObject(request);
    expect(entry().agents).toHaveLength(2);
  });

  it('releases claims on a failed first flush and never starts git', async () => {
    const failure = new Error('disk full');
    vi.mocked(flushAgentConfig).mockRejectedValueOnce(failure);
    await expect(beginDurableCreation(project, request)).rejects.toBe(failure);
    expect(entry().agents).toEqual([]);
    expect(git).not.toHaveBeenCalled();
    await expect(checkDurableCreation(project, request)).resolves.toBeUndefined();
  });
});

describe('interrupted creation recovery', () => {
  const creating: DurableAgentCreation = { startedAt: createdAt, state: 'creating', folderOwned: true };
  const owned = { ...creating, owner: { pid: process.pid + 1, instanceId: 'elsewhere' } };

  it('requires a live foreign owner and a heartbeat strictly younger than two minutes', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.setSystemTime(Date.parse(createdAt) + 120_000);
    expect(isCreationOwnedElsewhere(owned)).toBe(false);
    expect(isCreationOwnedElsewhere({ ...owned, heartbeatAt: new Date(Date.now() - 119_999).toISOString() })).toBe(true);
    expect(kill).toHaveBeenCalledWith(owned.owner.pid, 0);
    expect(isCreationOwnedElsewhere({ ...owned, heartbeatAt: 'bad' })).toBe(false);
    vi.setSystemTime(Date.parse(createdAt));
    expect(isCreationOwnedElsewhere({ ...owned, owner: { ...owned.owner, pid: process.pid } })).toBe(false);
    kill.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
    expect(isCreationOwnedElsewhere(owned)).toBe(true);
    kill.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
    expect(isCreationOwnedElsewhere(owned)).toBe(false);
    expect(isCreationOwnedElsewhere({ ...owned, owner: { ...owned.owner, pid: 0 } })).toBe(false);
  });

  it('deletes only claimed direct child folders and owned branches with a full starting commit', async () => {
    seed(project,
      agent('good', { creation: creating, worktreePath: worktree('good'), branchOwned: true, branchStartSha: sha, branch: 'mine' }),
      agent('outside', { creation: creating, worktreePath: path.join(other, 'good'), branchOwned: false, branchStartSha: sha, branch: 'other' }),
      agent('nested', { creation: creating, worktreePath: path.join(worktree('nest'), 'child') }),
      agent('invalid', { creation: creating, worktreePath: worktree('bad.name') }),
      agent('raced', { creation: { ...creating, folderOwned: false }, worktreePath: worktree('raced'), branchOwned: true, branchStartSha: 'abc' }),
      agent('ready'), agent('failed', { creation: { ...creating, state: 'failed' } }),
    );
    const ids = ['good', 'outside', 'nested', 'invalid', 'raced'];
    await expect(recoverInterruptedCreations(project)).resolves.toEqual(ids);
    expect(disk.rm.mock.calls).toEqual([[worktree('good'), { recursive: true, force: true }]]);
    expect(deleteAgentBranch).toHaveBeenCalledExactlyOnceWith(project, { id: 'good', branch: 'mine', branchOwned: true, branchStartSha: sha });
    expect(events.map(e => e.agentId)).toEqual(ids);
    for (const event of events) {
      expect(event).toMatchObject({ stage: 'failed', reason: INTERRUPTED_CREATION_REASON, config: { creation: { state: 'failed' } } });
    }
    expect(await recoverInterruptedCreations(project)).toEqual([]);
  });

  it('preserves interrupted imports for inspection, stripping lease data but retaining ownership', async () => {
    const fields = { worktreePath: worktree('imported'), branch: 'main', branchStartSha: sha, branchOwned: true };
    seed(project, agent('import', { ...fields, creation: { ...owned, owner: { pid: process.pid, instanceId: 'old' },
      heartbeatAt: createdAt, preserveOnInterruption: true } }));
    expect(await recoverInterruptedCreations(project)).toEqual(['import']);
    expect(disk.rm).not.toHaveBeenCalled();
    expect(deleteAgentBranch).not.toHaveBeenCalled();
    expect(entry().agents[0]).toMatchObject(fields);
    expect(entry().agents[0].creation).toEqual({
      ...creating, preserveOnInterruption: true, state: 'failed', stage: 'failed', reason: expect.stringContaining('preserved'),
    });
    expect(events[0].config).toEqual(entry().agents[0]);
  });
});

describe('commit fences and write ownership', () => {
  it('checks before mutating the shared list, again on acceptance, and carries the original fence to ready', async () => {
    const refused = new Error('authority retired');
    const check = vi.fn(() => { throw refused; });
    await expect(beginDurableCreation(project, request, { writePrecondition: { check } })).rejects.toBe(refused);
    expect(writeAgents).not.toHaveBeenCalled();
    expect(entry().agents).toEqual([]);

    const fence = { check: vi.fn(), committed: vi.fn() };
    const handle = await beginDurableCreation(project, request, { writePrecondition: fence });
    await handle.done;
    const writes = vi.mocked(writeAgents).mock.calls;
    expect(writes[0][6]).toEqual({ check: expect.any(Function) });
    expect(writes.at(-1)![6]).toBe(fence);
    expect(fence.committed).toHaveBeenCalledOnce();
    expect(writes.map(call => !!call[2])).toEqual([false, false, false, true, true, true]);
  });

  it('honors a revoked precondition between base probing and branch creation', async () => {
    let revoked = false;
    const check = () => { if (revoked) throw new Error('revoked'); };
    git.mockImplementationOnce(async () => { revoked = true; return sha; });
    const handle = await beginDurableCreation(project, request, { writePrecondition: { check } });
    await expect(handle.done).rejects.toThrow('revoked');
    expect(git).toHaveBeenCalledOnce();
    expect(entry().agents).toEqual([]);
    expect(disk.mkdir).not.toHaveBeenCalled();
  });

  it.each([false, true])('rolls back a rejected write only in its original cache generation (advanced = %s)', async advanced => {
    const before = agent('record', { model: 'old' });
    const current = agent('record', { effort: 'high' });
    const cache = seed(project, current);
    vi.mocked(writeAgents).mockImplementationOnce(async () => {
      if (advanced) {
        cache.revision++;
        current.model = 'newer';
      }
      throw new Error('refused');
    });
    await expect(writeCreationMutation(project, cache.agents, current, before, {})).rejects.toThrow('refused');
    expect(current).toEqual(advanced ? agent('record', { effort: 'high', model: 'newer' }) : before);
    expect(flushAgentConfig).not.toHaveBeenCalled();
  });

  it('retires only failed fields while preserving a later writer even with the same value', async () => {
    const before = agent('record');
    const current = agent('record', { model: 'new', effort: 'high' });
    const cache = seed(project, current);
    const accepted = vi.fn();
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    vi.mocked(flushAgentConfig).mockImplementationOnce(async () => {
      await writeAgents(project, cache.agents, true, undefined, undefined, { agentId: current.id, fields: ['model'] });
      throw failure;
    });
    await expect(writeCreationMutation(project, cache.agents, current, before, { accepted })).rejects.toBe(failure);
    expect(accepted.mock.calls[0][0]).not.toBe(current);
    expect(accepted.mock.calls[0][0]).toEqual(agent('record', { model: 'new', effort: 'high' }));
    expect(cache.agents).toEqual([agent('record', { model: 'new' })]);
    expect(durableConfigFailure(failure)).toMatchObject({ kind: 'operational', stage: 'flush', code: 'ENOSPC' });
  });

  it('reports a committed primary when backup authority retires and does not undo it', async () => {
    const current = agent('record', { model: 'new' });
    const cache = seed(project, current);
    const failure = new AgentConfigBackupGuardError();
    vi.mocked(flushAgentConfig).mockRejectedValueOnce(failure);
    const writePrecondition = { check: vi.fn(), committed: vi.fn() };
    await expect(writeCreationMutation(project, cache.agents, current, agent('record'), { writePrecondition })).rejects.toBe(failure);
    expect(writePrecondition.committed).toHaveBeenCalledOnce();
    expect(cache.agents).toEqual([agent('record', { model: 'new' })]);
  });
});

describe('import association', () => {
  const operation = { importId: 'import', requestId: 'request', key: 'builder', state: 'creating' as const };
  const scope = {
    operation, preserveOnFailure: true as const, run: async () => 'true', assertCurrent: async () => {},
    assertFilesystem: vi.fn(), assertConsent: vi.fn(),
  };

  it.each([
    { importId: 'changed' }, { requestId: 'changed' }, { key: 'changed' }, { state: 'failed' as const },
  ])('refuses to complete a changed association %j', async change => {
    seed(project, agent('import', { repositoryImportCreation: { ...operation, ...change } }));
    await expect(withDurableCreationGit(scope, () => finishImportedCreation(project, 'import'))).rejects.toThrow(/association changed/);
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('completes a matching import only after the agent is ready', async () => {
    const record = agent('import', { repositoryImportCreation: { ...operation }, creation: { state: 'creating', startedAt: createdAt } });
    seed(project, record);
    await withDurableCreationGit(scope, async () => {
      await expect(finishImportedCreation(project, 'import')).rejects.toThrow(/not ready/);
      delete record.creation;
      await finishImportedCreation(project, 'import');
    });
    expect(flushed.at(-1)![0].repositoryImportCreation).toEqual({ ...operation, state: 'completed' });
  });

  it.each(['replaced', 'non-directory', 'redirected'])('refuses to claim an imported folder under a %s parent', async change => {
    const original = { dev: 1n, ino: 9007199254740992n };
    importDisk.lstatSync.mockReturnValueOnce(original).mockReturnValueOnce({
      dev: original.dev, ino: change === 'replaced' ? original.ino + 1n : original.ino,
      isDirectory: () => change !== 'non-directory', isSymbolicLink: () => false,
    });
    importDisk.realpathSync.native.mockReturnValue(change === 'redirected' ? other : path.dirname(worktree('Pilot')));
    await withDurableCreationGit(scope, async () => {
      const handle = await beginDurableCreation(project, request);
      await expect(handle.done).rejects.toThrow('Imported worktree parent changed');
    });
    expect(importDisk.mkdirSync).not.toHaveBeenCalled();
    expect(disk.rm).not.toHaveBeenCalled();
    expect(deleteAgentBranch).not.toHaveBeenCalled();
    expect(entry().agents[0]).toMatchObject({ branchOwned: true, branchStartSha: sha, creation: { state: 'failed' } });
  });

  it('preserves failures under records-only authority without bootstrapping an imported checkout', async () => {
    const failure = new Error('HEAD unavailable');
    git.mockRejectedValueOnce(failure);
    await withDurableCreationGit(scope, async () => {
      const handle = await beginDurableCreation(project, request, { emitEvents: true });
      expect(handle.config.creation?.preserveOnInterruption).toBe(true);
      await expect(handle.done).rejects.toBe(failure);
    });
    expect(ensureLocalExcludes).not.toHaveBeenCalled();
    expect(git).toHaveBeenCalledOnce();
    expect(disk.rm).not.toHaveBeenCalled();
    expect(scope.assertFilesystem).toHaveBeenCalledWith(true);
    expect(flushed.at(-1)![0]).toMatchObject({
      worktreePath: worktree('Pilot'), repositoryImportCreation: { ...operation, state: 'failed' },
      creation: { state: 'failed', preserveOnInterruption: true },
    });
    expect(events.at(-1)).toMatchObject({ stage: 'failed', reason: expect.stringContaining('preserved') });
  });
});

describe('helper identity and defaults', () => {
  it('waits for project initialization before reading existing folder claims', async () => {
    const pending = gate();
    projectInitializations.set(project, pending.wait);
    const creating = beginDurableCreation(project, request);
    expect(generateDurableId).not.toHaveBeenCalled();
    seed(project, agent('taken', { worktreePath: worktree('Pilot') }));
    pending.open();
    await expect(creating).rejects.toThrow(/already uses.*Pilot/);
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('skips claimed ids and omits default, empty and parent-only settings for an ordinary agent', async () => {
    agentIdOwners.set('agent-1', other);
    const handle = await beginDurableCreation(project, {
      ...request, useWorktree: false, disposable: true, parentProjectPath: other, model: 'default', mcpIds: [], mcpConfigs: {},
    });
    expect(await handle.done).toEqual({ ...request, id: 'agent-2', access: 'ask', createdAt: handle.config.createdAt });
    expect(events).toEqual([]);
  });

  it('requires a nonempty context choice before consulting the CLI', async () => {
    await expect(beginDurableCreation(project, request, { contextWindow: '' })).rejects.toThrow(/Context must/);
    expect(contextWindowCheck).not.toHaveBeenCalled();
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('keeps the routing decision and an independent copy of the scribe watch list', async () => {
    const settings: NonNullable<StartDurableCreationParams['routing']>['requested'] = { provider: 'codex', model: 'large', effort: 'high', difficulty: null };
    const routing: StartDurableCreationParams['routing'] = {
      mode: 'explicit', balanced: false, decidedAt: createdAt, policyVersion: 1, requested: settings, resolved: settings,
      source: { provider: 'request', model: 'request', effort: 'request' }, reason: 'explicit_request',
      fallback: 'none', context: { status: 'none' },
    };
    const scribeRun: StartDurableCreationParams['scribeRun'] = {
      title: 'Review', brief: 'Take notes', agentIds: ['lead'], projectIds: [], remoteAgents: [],
      startedAt: 1, endsAt: 100, wakeMinutes: 5,
    };
    const handle = await beginDurableCreation(helpers, { ...request, controllerHelper: true, scribe: true, scribeRun, routing });
    await handle.done;
    scribeRun.agentIds.push('unexpected');
    expect(entry(helpers).agents[0]).toMatchObject({ scribe: true, scribeRun: { agentIds: ['lead'] }, routing });
  });

  it('checks both the repository and helper store, scoping matching branch names to a target', async () => {
    const params = { ...request, targetProjectPath: project, controllerHelper: true as const };
    const existing = agent('existing', { branch: 'Pilot/standby', worktreePath: path.join(helpers, 'existing', 'worktree') });
    vi.mocked(peekDurableConfigs).mockResolvedValueOnce([existing]);
    await expect(beginDurableCreation(helpers, params)).rejects.toThrow(/uses the branch/);
    seed(helpers, { ...existing, targetProjectPath: other });
    await expect(checkDurableCreation(helpers, params)).resolves.toBeUndefined();
    seed(helpers, { ...existing, targetProjectPath: project });
    await expect(checkDurableCreation(helpers, params)).rejects.toThrow(/uses the branch/);
  });

  it('holds a target branch against ordinary project creations until controller cleanup completes', async () => {
    const injecting = gate(), release = gate();
    const params = { ...request, controllerHelper: true as const, targetProjectPath: project };
    const handle = await beginDurableCreation(helpers, params, {
      injectRequired: true, inject: async () => { injecting.open(); await release.wait; throw new Error('setup failed'); },
    });
    await injecting.wait;
    try {
      await expect(checkDurableCreation(project, request)).rejects.toThrow(/uses the branch/);
      await expect(checkDurableCreation(other, request)).resolves.toBeUndefined();
    } finally {
      release.open();
    }
    await expect(handle.done).rejects.toThrow('setup failed');
    const root = path.join(helpers, handle.config.id);
    expect(disk.rm.mock.calls.map(([dir]) => dir)).toEqual([path.join(root, 'worktree'), root]);
    expect(deleteAgentBranch).toHaveBeenCalledWith(project, expect.objectContaining({ branch: 'Pilot/standby' }));
    await expect(checkDurableCreation(project, request)).resolves.toBeUndefined();
  });

  it('refuses a non-git target for a project helper instead of falling back to a plain folder', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValue(false);
    const handle = await beginDurableCreation(helpers, { ...request, controllerHelper: true, targetProjectPath: project });
    await expect(handle.done).rejects.toThrow(/not a git repository/);
    expect(git).not.toHaveBeenCalled();
    expect(entry(helpers).agents).toEqual([]);
  });
});

describe('Git fallbacks', () => {
  it('bootstraps an empty local repository and stages only its existing gitignore', async () => {
    git.mockRejectedValueOnce(new Error('unborn HEAD'));
    vi.mocked(pathExists).mockImplementation(async file => file === path.join(project, '.gitignore'));
    await (await beginDurableCreation(project, request)).done;
    expect(git.mock.calls.slice(1, 4).map(([args]) => args)).toEqual([
      ['add', '--', '.gitignore'], ['commit', '--allow-empty', '-m', 'Clubhouse - Initial Commit'],
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    ]);
  });

  it.each([
    [undefined, 'worktree_failed', 'current commit'],
    ['origin/missing', 'validation', 'origin/missing'],
  ] as const)('rejects an invalid resolved SHA for %s before creating a branch', async (branchFrom, type, message) => {
    git.mockResolvedValueOnce(sha).mockResolvedValueOnce('a'.repeat(39));
    const { done } = await beginDurableCreation(project, { ...request, branchFrom });
    await expect(done).rejects.toThrow(message);
    expect(await done.catch(errorTypeOf)).toBe(type);
    expect(git).toHaveBeenCalledTimes(2);
    expect(deleteAgentBranch).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'missing'])('does not attribute the base commit to a reused branch with %s tip', async kind => {
    git.mockResolvedValueOnce(sha).mockResolvedValueOnce(sha).mockRejectedValueOnce(new Error('exists'));
    if (kind === 'missing') git.mockRejectedValueOnce(new Error('unavailable'));
    else git.mockResolvedValueOnce('a'.repeat(41));
    const ready = await (await beginDurableCreation(project, request)).done;
    expect(ready.branchOwned).toBe(false);
    expect(ready).not.toHaveProperty('createdFromCommit');
    expect(ready).not.toHaveProperty('branchStartSha');
  });
});

describe('in-flight changes and recovery boundaries', () => {
  it('refreshes and flushes the lease at 30 seconds and stops the heartbeat at ready', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.parse(createdAt));
    const pending = gate();
    const handle = await beginDurableCreation(project, { ...request, useWorktree: false }, { inject: () => pending.wait });
    try {
      expect(await recoverInterruptedCreations(project)).toEqual([]);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(flushed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(flushed[0][0].creation?.heartbeatAt).toBe(new Date(Date.parse(createdAt) + 30_000).toISOString());
    } finally {
      pending.open();
      await handle.done;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('cancels during injection even if required setup also fails (failure = %s)', async failure => {
    const injecting = gate(), release = gate();
    const handle = await beginDurableCreation(project, request, {
      injectRequired: true, emitEvents: true, inject: async () => {
        injecting.open();
        await release.wait;
        if (failure) throw new Error('setup stopped');
      },
    });
    await injecting.wait;
    const stopping = stopDurableCreation(project, handle.config.id);
    release.open();
    await expect(handle.done).rejects.toBeInstanceOf(DurableCreationCancelledError);
    expect(await stopping).toBe(true);
    expect(events.map(e => e.stage)).toEqual(['config_created', 'worktree_added', 'cancelled']);
  });

  it('treats a record removed during setup as cancellation and does not resurrect it', async () => {
    const handle = await beginDurableCreation(project, request, { inject: async () => { seed(project); }, keepFailedRecord: true });
    await expect(handle.done).rejects.toBeInstanceOf(DurableCreationCancelledError);
    expect(entry().agents).toEqual([]);
    expect(events.at(-1)?.stage).toBe('cancelled');
  });

  it('leaves live owners alone and rechecks interrupted state after asynchronous cleanup', async () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    const creation: DurableAgentCreation = { state: 'creating', startedAt: new Date().toISOString() };
    const live = agent('live', { creation: { ...creation, owner: { instanceId: 'other', pid: process.pid + 1 } } });
    const stale = agent('stale', { creation });
    const replaced = agent('stale', { creation: { ...creation, state: 'failed', reason: 'setup failed elsewhere' } });
    seed(project, live, stale);
    vi.mocked(isInsideGitRepo).mockImplementationOnce(async () => {
      seed(project, live, structuredClone(replaced));
      return true;
    });
    expect(await recoverInterruptedCreations(project)).toEqual([]);
    expect(entry().agents).toEqual([live, replaced]);
    expect(events).toEqual([]);
  });

  it('requires literal ownership flags and confines controller recovery to the helpers store', async () => {
    const creation: DurableAgentCreation = { state: 'creating', startedAt: createdAt, folderOwned: true };
    const corrupt = agent('corrupt', { worktreePath: worktree('bad'), branch: 'bad', branchStartSha: sha });
    seed(project, Object.assign(corrupt, { creation: { ...creation, folderOwned: 'false' }, branchOwned: 'false' }));
    await recoverInterruptedCreations(project);
    const inside = path.join(helpers, 'safe', 'worktree');
    seed(helpers, agent('inside', { worktreePath: inside, creation }), agent('outside', { worktreePath: worktree('unsafe'), creation }));
    await recoverInterruptedCreations(helpers);
    expect(disk.rm.mock.calls.map(([dir]) => dir)).toEqual([inside]);
    expect(deleteAgentBranch).not.toHaveBeenCalled();
  });

  it('removes an owned folder and delivery receipt without issuing git commands outside a repository', async () => {
    const wt = worktree('plain');
    const delivery = { real: wt, file: path.join(wt, 'receipt'), identity: 'id' };
    vi.mocked(witnessWorktree).mockResolvedValue(delivery);
    vi.mocked(isInsideGitRepo).mockResolvedValue(false);
    seed(project, agent('plain', {
      creation: { state: 'creating', startedAt: createdAt, folderOwned: true },
      worktreePath: wt, branchOwned: true, branch: 'old', branchStartSha: sha,
    }));
    await recoverInterruptedCreations(project);
    expect(disk.rm).toHaveBeenCalledWith(wt, { recursive: true, force: true });
    expect(forgetDeliveredFiles).toHaveBeenCalledWith(delivery);
    expect(git).not.toHaveBeenCalled();
    expect(deleteAgentBranch).not.toHaveBeenCalled();
  });
});
