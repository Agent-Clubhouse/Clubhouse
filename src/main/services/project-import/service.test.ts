import { afterAll, afterEach, beforeAll, beforeEach as rawBeforeEach, describe, expect, it as rawIt, onTestFailed, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import type { DurableAgentConfig, Project } from '../../../shared/types';
import { CheckpointFixtureLifetime } from '../../../../test/checkpoint-fixture-lifetime';
import { deferredVoid } from '../../../../test/deferred';
import { ownedRegistration, preservingFailure } from '../../../../test/dispatcher-work-owner';

const lifetime = vi.hoisted(() => ({
  current: undefined as CheckpointFixtureLifetime | undefined,
  caseOwner: undefined as CheckpointFixtureLifetime | undefined,
  closing: false,
  controllers: new Set<AbortController>(),
  activePerforms: new Set<string>(),
  releases: [] as Array<() => void>,
  restores: [] as Array<() => void>,
  directories: [] as string[],
  ignores: new Map<string, typeof import('../agent-config').ensureGitignore>(),
}));

const temp = vi.hoisted(() => {
  const f = require('fs') as typeof import('fs');
  const p = require('path') as typeof import('path');
  const o = require('os') as typeof import('os');
  const root = f.realpathSync.native(f.mkdtempSync(p.join(o.tmpdir(), 'project-import-')));
  return { root, base: p.join(root, 'app') };
});
const executions = vi.hoisted(() => ({
  active: false, blocked: [] as string[],
  denied: [] as Array<{ api: string; command: string }>,
  allowed: [] as Array<{ api: string; command: string }>,
}));

vi.mock('child_process', async (original) => {
  const child = await original<typeof import('child_process')>();
  const { ownCheckpointExecFile } = await import('../../../../test/checkpoint-fixture-lifetime');
  const paths = await import('path');
  const key = (command: string) => process.platform === 'win32' ? paths.normalize(command).toLowerCase() : paths.normalize(command);
  const admit = (api: string, command: string) => {
    if (!executions.active) return;
    if (executions.blocked.some((blocked) => key(blocked) === key(command))) {
      executions.denied.push({ api, command });
      throw new Error('test-only untrusted Git admission');
    }
    executions.allowed.push({ api, command });
  };
  return {
    ...child,
    execFile: ownCheckpointExecFile(child.execFile, () => lifetime.current),
    spawn: (...args: Parameters<typeof child.spawn>) => { admit('spawn', args[0]); return child.spawn(...args); },
    execFileSync: (...args: Parameters<typeof child.execFileSync>) => { admit('execFileSync', args[0]); return child.execFileSync(...args); },
  };
});
vi.mock('../base-dir', () => ({ getBaseDirPath: () => temp.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./change-signal', () => ({ markImportsChanged: vi.fn() }));
vi.mock('../sound-service', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('../agent-config', () => ({
  ensureGitignore: vi.fn((folder: string, guard?: () => void) => {
    const implementation = lifetime.ignores.get(folder);
    if (!implementation || !lifetime.current) throw new Error('Ignore write has no destination-bound fixture owner');
    return lifetime.current.observeDirect(implementation(folder, guard));
  }),
}));

import { ProjectImportService, type ImportAuthorization } from './service';
import { ImportStore, IMPORT_HISTORY_MAX, IMPORT_STATE_MAX_BYTES } from './store';
import { randomUUID } from 'crypto';
import { createImportGit, importGitEnvironment, parseRemoteIdentity, type ImportGit } from './git';
import { ACTIVE_PHASES, IMPORT_EFFECTS, ImportError, type ImportPlan, type ImportReceipt } from './types';
import * as projectStore from '../project-store';
import { registerProjectFolder } from '../project-add';
import { ensureGitignore } from '../agent-config';
import { markImportsChanged } from './change-signal';

function owner(): CheckpointFixtureLifetime {
  if (!lifetime.current) throw new Error('Import fixture is missing');
  return lifetime.current;
}
const it = ownedRegistration(rawIt, 1, (promise) => { owner().observeRaw(promise); });
const beforeEach = ownedRegistration(rawBeforeEach, 0, (promise) => { owner().observeRaw(promise); });

// start() intentionally detaches perform(). Capture that full causal root, not
// just its terminal store update, without changing production or its scheduling.
const performDescriptor = Object.getOwnPropertyDescriptor(ProjectImportService.prototype, 'perform');
if (!performDescriptor || typeof performDescriptor.value !== 'function') throw new Error('Import job observation is unavailable');
Object.defineProperty(ProjectImportService.prototype, 'perform', {
  ...performDescriptor,
  value: new Proxy(performDescriptor.value, {
    apply(target, receiver, args: unknown[]) {
      const receipt = args[0] as ImportReceipt | undefined;
      const controller = args[1];
      if (!receipt || typeof receipt.id !== 'string') throw new Error('Import job has no owned receipt');
      if (!(controller instanceof AbortController)) throw new Error('Import job has no owned controller');
      const current = owner();
      lifetime.controllers.add(controller);
      if (lifetime.closing) controller.abort();
      const result: unknown = Reflect.apply(target, receiver, args);
      if (!(result instanceof Promise)) throw new Error('Import job has no completion promise');
      lifetime.activePerforms.add(receipt.id);
      const tracked = result.finally(() => {
        lifetime.activePerforms.delete(receipt.id);
        const terminal = terminalUpdates.get(receipt.id);
        if (terminal && !terminal.settled) {
          terminal.reject(new Error(`Import did not persist a terminal outcome: phase=${receipt.phase}, reason=${receipt.reason ?? 'none'}`));
        }
      });
      return current.observeDirect(tracked);
    },
  }),
});

let n = 0;
let caseNumber = 0;
const environment = () => ({ PATH: process.env.PATH, HOME: temp.root, USERPROFILE: temp.root, XDG_CONFIG_HOME: path.join(temp.root, 'xdg') });
const fixtureConfig = path.join(temp.root, 'empty.config');
fs.writeFileSync(fixtureConfig, '', { flag: 'wx', mode: 0o600 });
const fixturePath = (process.env.PATH ?? '').split(path.delimiter).filter((directory) => path.isAbsolute(directory));
const gitProgram = process.platform === 'win32' ? 'git.exe' : 'git';
const fixtureCandidate = fixturePath.map((directory) => path.join(directory, gitProgram)).find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
if (!fixtureCandidate) throw new Error('The fixture requires Git in the existing absolute PATH');
const fixtureBinary = fs.realpathSync.native(fixtureCandidate);
const fixtureEnv = importGitEnvironment({ ...environment(), PATH: fixturePath.join(path.delimiter) }, fixtureConfig);
const git = (cwd: string, ...args: string[]) => execFileSync(fixtureBinary, ['-c', 'protocol.file.allow=always', ...args], { cwd, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const assertCurrent = async (): Promise<void> => {};
const authorized: ImportAuthorization = vi.fn<ImportAuthorization>(async () => ({ kind: 'approved', assertCurrent }));
const projects: Project[] = [];
interface TerminalUpdate {
  promise: Promise<void>;
  settled: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}
const terminalUpdates = new Map<string, TerminalUpdate>();
function terminalUpdateFor(id: string): TerminalUpdate {
  let terminal = terminalUpdates.get(id);
  if (!terminal) {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((complete, fail) => {
      resolve = () => {
        if (terminal!.settled) return;
        terminal!.settled = true;
        complete();
      };
      reject = (error: Error) => {
        if (terminal!.settled) return;
        terminal!.settled = true;
        fail(error);
      };
    });
    // Tests that inspect unpersisted failures via status() do not await finished().
    void promise.catch((): void => {});
    terminal = { promise, settled: false, resolve, reject };
    terminalUpdates.set(id, terminal);
  }
  return terminal;
}
const seed = path.join(temp.root, 'source-baseline');
let seedCommit: string;
let seedRefs: string;
let actualEnsureGitignore: typeof ensureGitignore;

beforeAll(async () => {
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '--initial-branch=trunk', '--template=');
  fs.writeFileSync(path.join(seed, 'readme.txt'), 'hello\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'initial');
  seedCommit = git(seed, 'rev-parse', 'HEAD');
  seedRefs = git(seed, 'ls-remote', '--symref', seed, 'HEAD', 'refs/heads/*');
  actualEnsureGitignore = (await vi.importActual<typeof import('../agent-config')>('../agent-config')).ensureGitignore;
});

function realRegistration(f: ReturnType<typeof fixture>): void {
  lifetime.ignores.set(f.destination, actualEnsureGitignore);
  f.service = new ProjectImportService({ store: f.store, git: f.runner, listProjects: async () => [], register: registerProjectFolder });
}

function gitAdmission(source: string, destination: string) {
  executions.active = true;
  executions.blocked = [source, destination, 'git', 'git.exe'];
  return {
    // This observes pre-launch admission, not native launchability of Windows script bytes.
    probe: (file: string) => {
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(() => spawn(file, ['--version'])).toThrow('test-only untrusted Git admission');
      expect(() => execFileSync(file, ['--version'])).toThrow('test-only untrusted Git admission');
      expect(executions.denied).toEqual([{ api: 'spawn', command: file }, { api: 'execFileSync', command: file }]);
      executions.denied.length = 0;
      executions.allowed.length = 0;
    },
    verify: () => {
      expect(executions.denied).toEqual([]);
      const observed = executions.allowed.filter((call) => call.api === 'spawn');
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((call) => path.isAbsolute(call.command))).toBe(true);
    },
    close: () => { executions.active = false; },
  };
}

// Cases with source refs fixed through approval may use a prepared advertisement.
// Cases exercising ref edits during approval retain real remote discovery.
function fixture(sourceEnvironment = environment, preparedRefs?: string) {
  const work = path.join(temp.root, `case-${++n}`);
  lifetime.directories.push(work);
  const source = path.join(work, 'source');
  fs.cpSync(seed, source, { recursive: true });
  const commit = seedCommit;
  const destination = path.join(work, 'imported');
  const url = 'https://github.com/example/repository.git';
  const safeGit = createImportGit(sourceEnvironment);
  const runner: ImportGit = {
    remote: vi.fn<ImportGit['remote']>(async (remote, branch) => parseRemoteIdentity(remote, preparedRefs ?? git(source, 'ls-remote', '--symref', source, 'HEAD', 'refs/heads/*'), branch)),
    run: vi.fn<ImportGit['run']>(async (args, options) => {
      // Only this test adapter permits local fixture transport. Production never enables file://.
      if (args[0] === 'fetch') {
        args = ['-c', 'protocol.file.allow=always', ...args.map((arg) => arg === 'origin' ? source : arg)];
      }
      return safeGit.run(args, options);
    }),
  };
  const store = new ImportStore(path.join(work, 'state.json'));
  const update = store.update.bind(store);
  vi.spyOn(store, 'update').mockImplementation(async (fn) => {
    const state = await update(fn);
    for (const receipt of state.receipts) {
      const terminal = terminalUpdateFor(receipt.id);
      if (!ACTIVE_PHASES.has(receipt.phase)) terminal.resolve();
    }
    return state;
  });
  const register = vi.fn(async (folder: string): ReturnType<typeof registerProjectFolder> => {
    const project: Project = { id: `proj_${n}`, name: path.basename(folder), path: folder };
    projects.push(project);
    return { project, created: true, gitignore: 'updated' as const };
  });
  const listProjects = vi.fn(async () => projects);
  const service = new ProjectImportService({ store, git: runner, listProjects, origin: async () => url, register, reserveMembership: vi.fn(async () => {}) });
  return { service, store, runner, register, source, destination, url, commit, work, listProjects };
}

async function preview(f: ReturnType<typeof fixture>) {
  const result = await f.service.preview('dispatcher', { url: f.url, destination: f.destination });
  if (result.status !== 'ready') throw new Error('expected ready');
  return result.plan;
}

async function start(f: ReturnType<typeof fixture>, approval = authorized) {
  const plan = await preview(f);
  const result = await f.service.start('dispatcher', plan.id, plan.destination, approval);
  if (!('receipt' in result)) throw new Error('expected receipt');
  return { plan, receipt: result.receipt };
}

async function finished(service: ProjectImportService, id: string): Promise<Awaited<ReturnType<ProjectImportService['status']>>> {
  const terminal = terminalUpdates.get(id);
  if (!terminal) throw new Error('Import has no persisted receipt/completion observable');
  onTestFailed(async () => {
    if (terminal.settled) return;
    const receipt = await service.status('dispatcher', id);
    console.error(`Import did not persist a terminal outcome before the test deadline: phase=${receipt.phase}, reason=${receipt.reason ?? 'none'}`);
  });
  await terminal.promise;
  return service.status('dispatcher', id);
}

beforeEach(() => {
  lifetime.current?.assertRetired();
  lifetime.current = new CheckpointFixtureLifetime();
  lifetime.caseOwner = lifetime.current;
  lifetime.closing = false;
  lifetime.controllers.clear();
  lifetime.activePerforms.clear();
  lifetime.releases = [];
  lifetime.restores = [];
  lifetime.directories = [];
  lifetime.ignores.clear();
  temp.base = path.join(temp.root, `registry-${++caseNumber}`);
  lifetime.directories.push(temp.base);
  projects.length = 0;
  terminalUpdates.clear();
  executions.active = false;
  executions.denied.length = 0;
  executions.allowed.length = 0;
  vi.mocked(authorized).mockResolvedValue({ kind: 'approved', assertCurrent });
});

function stopImports(): void {
  lifetime.closing = true;
  for (const controller of lifetime.controllers) controller.abort();
  for (const release of lifetime.releases) release();
}

function rejectOrphanedTerminals(): void {
  for (const [id, terminal] of terminalUpdates) {
    if (!terminal.settled && !lifetime.activePerforms.has(id)) {
      terminal.reject(new Error('Import fixture closed before a terminal outcome was persisted'));
    }
  }
}

function settleImports(): Promise<void> {
  stopImports();
  return owner().settleEpoch(() => Promise.resolve());
}

afterEach(async () => {
  const caseOwner = lifetime.caseOwner;
  lifetime.caseOwner = undefined;
  if (!caseOwner) return;
  const directories = lifetime.directories;
  const restores = lifetime.restores;
  stopImports();
  rejectOrphanedTerminals();
  await caseOwner.close(() => Promise.resolve(), () => {
    for (const restore of restores) restore();
    lifetime.ignores.clear();
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
  });
});

afterAll(() => {
  lifetime.current?.assertRetired();
  Object.defineProperty(ProjectImportService.prototype, 'perform', performDescriptor);
  fs.rmSync(temp.root, { recursive: true, force: true });
});

/**
 * Budget for the tests in a describe that drive real Git (ls-remote, init, fetch,
 * checkout) plus guarded registration. Process creation is the cost, and a
 * loaded hosted Windows runner took over the 5s default for these (preview,
 * cancel, receipts). It is set on those describes only; a test with its own
 * longer budget keeps it. Locally each takes well under a second or two.
 */
const REAL_GIT_FLOW_BUDGET_MS = 20_000;

describe('bounded import user flow using isolated real Git fixtures', { timeout: REAL_GIT_FLOW_BUDGET_MS }, () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(environment, seedRefs); });
  it('previews actual trunk/tip without a checkout, reuses the same preview and requires a real approval decision', async () => {
    const first = await preview(f);
    const again = await preview(f);
    expect(again.id).toBe(first.id);
    expect(first).toMatchObject({ branch: 'trunk', defaultBranch: 'trunk', commit: f.commit, destination: f.destination });
    expect(fs.existsSync(f.destination)).toBe(false);
    const ask = vi.fn<ImportAuthorization>(async () => ({ kind: 'asked', text: 'Needs you' }));
    expect(await f.service.start('dispatcher', first.id, first.destination, ask)).toEqual({ status: 'approval_required', message: 'Needs you' });
    expect(ask).toHaveBeenCalledWith(first);
    expect(fs.existsSync(f.destination)).toBe(false);
    expect(f.register).not.toHaveBeenCalled();
  });

  it('downloads the approved tip, registers once, reports no agent creation/start and returns the receipt on repeat', async () => {
    const { plan, receipt } = await start(f);
    const result = await finished(f.service, receipt.id);
    expect(result).toMatchObject({ phase: 'completed', cloneCompleted: true, projectId: `proj_${n}`, agentCreated: false, agentStarted: false });
    expect(fs.readFileSync(path.join(f.destination, 'readme.txt'), 'utf8')).toBe('hello\n');
    expect(git(f.destination, 'rev-parse', 'HEAD')).toBe(f.commit);
    expect(git(f.destination, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
    expect(git(f.destination, 'config', '--get', 'remote.origin.url')).toBe(f.url);
    expect(f.register).toHaveBeenCalledTimes(1);
    const again = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    expect(again.status).toBe('existing_import');
    expect('receipt' in again && again.receipt.id).toBe(receipt.id);
    expect(authorized).toHaveBeenCalledTimes(1);
    expect(f.register).toHaveBeenCalledTimes(1);
  }, 10_000); // Complete real Git checkout and guarded registration.

  it('marks progress it holds only in memory, once for each new value (#5470)', async () => {
    const run = vi.mocked(f.runner.run).getMockImplementation()!;
    let marks = -1;
    vi.mocked(f.runner.run).mockImplementation(async (args, options) => {
      if (args[0] === 'fetch') {
        const before = vi.mocked(markImportsChanged).mock.calls.length;
        for (const percent of [40, 40, 41]) options.onProgress?.(percent);
        marks = vi.mocked(markImportsChanged).mock.calls.length - before;
      }
      return run(args, options);
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'completed' });
    expect(marks).toBe(2);
  });

  it('uses the existing project registration implementation and preserves the registered id on ignore-rule failure', async () => {
    lifetime.ignores.set(f.destination, async () => { throw new Error('unwritable'); });
    const service = new ProjectImportService({ store: f.store, git: f.runner, listProjects: projectStore.list, register: registerProjectFolder });
    const planResult = await service.preview('dispatcher', { url: f.url, destination: f.destination });
    if (planResult.status !== 'ready') throw new Error('expected ready');
    const started = await service.start('dispatcher', planResult.plan.id, f.destination, authorized);
    if (!('receipt' in started)) throw new Error('expected receipt');
    const result = await finished(service, started.receipt.id);
    expect(result).toMatchObject({ phase: 'partial', cloneCompleted: true, gitignore: 'failed', reason: 'gitignore_failed', agentCreated: false });
    expect(result.projectId).toMatch(/^proj_/);
    expect(await projectStore.findByPath(f.destination)).toMatchObject({ id: result.projectId });
    const again = await service.start('dispatcher', planResult.plan.id, f.destination, authorized);
    expect('receipt' in again && again.receipt.projectId).toBe(result.projectId);
  }, 10_000); // Complete real Git checkout and guarded registration.

  it('preserves completed checkout and precise partial recovery when project registration fails', async () => {
    f.register.mockRejectedValueOnce(new Error('private diagnostic must not escape'));
    const { receipt } = await start(f);
    const result = await finished(f.service, receipt.id);
    expect(result).toMatchObject({ phase: 'partial', cloneCompleted: true, failedAt: 'registering', reason: 'operation_failed' });
    expect(result.projectId).toBeUndefined();
    expect(result.recovery).toContain('add_project');
    expect(JSON.stringify(result)).not.toContain('private diagnostic');
    expect(fs.readFileSync(path.join(f.destination, 'readme.txt'), 'utf8')).toBe('hello\n');
  }); // Windows CI took 10,450ms for this real Git recovery flow.

  describe('a prepared explicitly selected branch', () => {
    beforeEach(() => {
      git(f.source, 'branch', 'release/stable');
      const refs = git(f.source, 'ls-remote', '--symref', f.source, 'HEAD', 'refs/heads/*');
      f.runner.remote = vi.fn(async (remote, branch) => parseRemoteIdentity(remote, refs, branch));
    });

    it('uses an explicitly chosen existing branch without changing the advertised default', async () => {
      const result = await f.service.preview('dispatcher', { url: f.url, destination: f.destination, branch: 'release/stable' });
      if (result.status !== 'ready') throw new Error('expected ready');
      expect(result.plan).toMatchObject({ branch: 'release/stable', defaultBranch: 'trunk' });
      const started = await f.service.start('dispatcher', result.plan.id, f.destination, authorized);
      if (!('receipt' in started)) throw new Error('expected receipt');
      expect(await finished(f.service, started.receipt.id)).toMatchObject({ phase: 'completed', cloneCompleted: true });
      expect(git(f.destination, 'symbolic-ref', '--short', 'HEAD')).toBe('release/stable');
    }, 10_000); // Complete real Git checkout and guarded registration.
  });

  it('refuses another caller’s status, cancellation, preview reuse and import receipt', async () => {
    const { plan, receipt } = await start(f);
    await finished(f.service, receipt.id);
    await expect(f.service.status('different-agent', receipt.id)).rejects.toMatchObject({ reason: 'import_not_found' });
    await expect(f.service.cancel('different-agent', receipt.id, f.destination)).rejects.toMatchObject({ reason: 'import_not_found' });
    await expect(f.service.start('different-agent', plan.id, plan.destination, authorized)).rejects.toMatchObject({ reason: 'plan_mismatch' });
  }, 10_000); // Complete real Git checkout and guarded registration.
});

describe('finished imports never use up import capacity (#4523)', { timeout: REAL_GIT_FLOW_BUDGET_MS }, () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(environment, seedRefs); });

  /** Fills the ledger to just under its byte cap, so the next preview or start has to make room. */
  function bytes(state: import('./types').ImportState, layout: 'compact' | 'pretty'): number {
    return Buffer.byteLength(layout === 'compact' ? JSON.stringify(state) : `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  function fill(state: import('./types').ImportState, next: (i: number) => ImportReceipt, layout: 'compact' | 'pretty' = 'compact'): void {
    for (let i = 1; ; i++) {
      state.receipts.push(next(i));
      if (bytes(state, layout) > IMPORT_STATE_MAX_BYTES - 200) { state.receipts.pop(); return; }
    }
  }

  function earlier(kind: 'completed' | 'failed', updatedAt: number): ImportReceipt {
    const id = randomUUID();
    const parent = path.join(f.work, `earlier-${id}`);
    const plan = {
      id: randomUUID(), agentId: 'dispatcher', url: f.url, branch: 'trunk', defaultBranch: 'trunk', commit: f.commit, headCommit: f.commit,
      parent, destination: path.join(parent, 'repo'), parentIdentity: '1:2', createdAt: 1, expiresAt: 2, effects: IMPORT_EFFECTS,
    };
    const receipt: ImportReceipt = { id, plan, phase: 'completed', updatedAt, cloneCompleted: true, projectId: `proj_${id}`, agentCreated: false, agentStarted: false };
    if (kind === 'completed') return receipt;
    return { ...receipt, phase: 'failed', failedAt: 'reserved', reason: 'git_failed', cloneCompleted: false, projectId: undefined };
  }

  const recent = Date.now() - 60_000;

  it(`previews and starts after ${IMPORT_HISTORY_MAX} earlier imports that completed, failed or were cancelled`, async () => {
    await f.store.update((state) => {
      for (let i = 0; i < IMPORT_HISTORY_MAX; i++) {
        const r = earlier(i % 2 ? 'completed' : 'failed', recent + i);
        state.receipts.push(r);
        state.plans.push(structuredClone(r.plan));
      }
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'completed', cloneCompleted: true });
    const state = await f.store.get();
    expect(state.receipts).toHaveLength(IMPORT_HISTORY_MAX + 1);
    // Finished receipts keep their own copy of the plan; the ledger keeps no second one.
    expect(state.plans.map((p) => p.id)).toEqual([receipt.plan.id]);
  }, 10_000); // Complete real Git checkout and guarded registration.

  it('a ledger near its byte cap with stopped attempts still starts, keeping every other receipt', async () => {
    const completed = earlier('completed', 0);
    await f.store.update((state) => {
      state.receipts.push(completed);
      fill(state, (i) => earlier('failed', recent + i));
    });
    const before = (await f.store.get()).receipts;
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'completed', cloneCompleted: true });
    const after = (await f.store.get()).receipts;
    expect(after.map((r) => r.id)).toContain(completed.id);
    expect(after.map((r) => r.id)).toContain(receipt.id);
    // Only the oldest stopped attempts made room.
    const stopped = before.filter((r) => r.phase === 'failed');
    const kept = after.filter((r) => r.phase === 'failed');
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(stopped.length);
    expect(kept.map((r) => r.id)).toEqual(stopped.slice(stopped.length - kept.length).map((r) => r.id));
  });

  it('a ledger near its byte cap completes with a long destination parent path (#6764)', async () => {
    const longParent = path.join(f.work, 'nested-parent-segment-'.repeat(4));
    fs.mkdirSync(longParent, { recursive: true });
    f.destination = path.join(longParent, 'imported');
    const completed = earlier('completed', 0);
    await f.store.update((state) => {
      state.receipts.push(completed);
      fill(state, (i) => earlier('failed', recent + i));
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'completed', cloneCompleted: true });
    const after = (await f.store.get()).receipts;
    expect(after.map((r) => r.id)).toContain(completed.id);
    expect(after.map((r) => r.id)).toContain(receipt.id);
  });

  async function fillForReservation(plan: ImportPlan, freeBytes: number, layout: 'compact' | 'pretty', ...preserved: ImportReceipt[]) {
    const next: ImportReceipt = {
      id: randomUUID(), plan, phase: 'reserved', updatedAt: Date.now(),
      cloneCompleted: false, agentCreated: false, agentStarted: false,
    };
    await f.store.update((state) => {
      state.receipts.push(...preserved);
      fill(state, (i) => earlier('completed', recent + i), layout);
      // Account for the serialized reservation and platform-dependent path lengths.
      const remaining = () => IMPORT_STATE_MAX_BYTES - freeBytes - bytes(state, layout);
      state.receipts.push(next);
      while (remaining() < 0) state.receipts.splice(-2, 1);
      state.receipts.at(-2)!.plan.destination += 'x'.repeat(remaining());
      state.receipts.pop();
    });
    return f.store.get();
  }

  it('persists checkout and registration when the reserved receipt nearly fills the ledger', async () => {
    const plan = await preview(f);
    const stopped = earlier('failed', recent + 2);
    stopped.plan.destination += 'x'.repeat(1000);
    const live: ImportReceipt = { ...earlier('completed', recent), phase: 'fetching', cloneCompleted: false, projectId: undefined };
    const before = await fillForReservation(plan, 8, 'compact', stopped, live);
    const result = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    if (result.status !== 'started') throw new Error('expected started');
    await expect(finished(f.service, result.receipt.id)).resolves.toMatchObject({ phase: 'completed', cloneCompleted: true });
    const after = await f.store.get();
    expect(after.receipts.filter((r) => r.id !== result.receipt.id)).toEqual(before.receipts.filter((r) => r.id !== stopped.id));
  });

  it.each([true, false])('completes with 700 bytes remaining after reservation (stopped receipt: %s)', async (hasStopped) => {
    const plan = await preview(f);
    const before = await fillForReservation(plan, 700, 'pretty', ...(hasStopped ? [earlier('failed', recent)] : []));
    const result = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    if (result.status !== 'started') throw new Error('expected started');
    await expect(finished(f.service, result.receipt.id)).resolves.toMatchObject({ phase: 'completed' });
    expect((await f.store.get()).receipts.filter((r) => r.id !== result.receipt.id)).toEqual(before.receipts);
  });

  it.each([
    { layout: 'pretty', freeBytes: 1870, admitImport: true },
    { layout: 'compact', freeBytes: 3200, admitImport: true },
    { layout: 'compact', freeBytes: 1900, admitImport: false },
  ] as const)('protects an admitted agent link ($layout, $freeBytes bytes)', async ({ layout, freeBytes, admitImport }) => {
    const plan = await preview(f);
    const previous = earlier('completed', recent);
    // The agent callback is controlled here so the test isolates receipt capacity and write order.
    vi.spyOn(f.service, 'projectForAgent').mockResolvedValue({
      id: previous.projectId!, name: 'earlier', path: previous.plan.destination,
    });
    await fillForReservation(plan, freeBytes, layout, previous);
    const creating = deferredVoid();
    const releaseAgent = deferredVoid();
    const registering = deferredVoid();
    const releaseImport = deferredVoid();
    lifetime.releases.push(creating.resolve, releaseAgent.resolve, registering.resolve, releaseImport.resolve);
    const created = { id: 'a'.repeat(200) } as DurableAgentConfig;
    const agent = owner().observeDirect(f.service.createAgentOnce('dispatcher', previous.id, 'a'.repeat(64), async () => [], async () => {
      creating.resolve();
      await releaseAgent.promise;
      return created;
    }));
    const outcome = Promise.allSettled([agent]);
    f.register.mockImplementationOnce(async (folder) => {
      registering.resolve();
      await releaseImport.promise;
      return { project: { id: 'project', name: 'imported', path: folder }, created: true, gitignore: 'updated' };
    });
    try {
      await creating.promise;
      const startImport = f.service.start('dispatcher', plan.id, plan.destination, authorized);
      if (admitImport) {
        const result = await startImport;
        if (result.status !== 'started') throw new Error('expected started');
        await registering.promise;
        releaseAgent.resolve();
        expect(await outcome).toEqual([{ status: 'fulfilled', value: created }]);
        releaseImport.resolve();
        await expect(finished(f.service, result.receipt.id)).resolves.toMatchObject({ phase: 'completed' });
      } else {
        await expect(startImport).rejects.toMatchObject({ reason: 'history_limit' });
        expect(fs.existsSync(f.destination)).toBe(false);
        releaseAgent.resolve();
        expect(await outcome).toEqual([{ status: 'fulfilled', value: created }]);
      }
      expect((await f.store.get()).receipts.find((r) => r.id === previous.id)?.agentCreation).toMatchObject({
        phase: 'completed', agentId: created.id,
      });
    } finally {
      releaseAgent.resolve();
      releaseImport.resolve();
    }
  });

  it('refuses before checkout or history writes when only the reserved receipt fits', async () => {
    const plan = await preview(f);
    await fillForReservation(plan, 8, 'compact');
    const file = path.join(f.work, 'state.json');
    const before = fs.readFileSync(file);
    await expect(f.service.start('dispatcher', plan.id, plan.destination, authorized)).rejects.toMatchObject({
      reason: 'history_limit', message: expect.stringContaining('Import history reached its byte limit'),
    });
    expect(fs.readFileSync(file)).toEqual(before);
    expect(f.runner.run).not.toHaveBeenCalled();
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('protects space for a late failure receipt against a concurrent preview', async () => {
    const plan = await preview(f);
    const stopped = earlier('failed', recent + 1);
    stopped.plan.destination += 'x'.repeat(1000);
    await fillForReservation(plan, 8, 'compact', stopped);
    const registering = deferredVoid();
    const release = deferredVoid();
    lifetime.releases.push(registering.resolve, release.resolve);
    const projectId = '\ud800'.repeat(200);
    f.register.mockImplementationOnce(async (folder) => {
      registering.resolve();
      await release.promise;
      return { project: { id: projectId, name: 'imported', path: folder }, created: true, gitignore: 'failed' };
    });
    const result = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    if (result.status !== 'started') throw new Error('expected started');
    try {
      await registering.promise;
      await expect(f.service.preview('dispatcher', {
        url: f.url, destination: path.join(f.work, 'another-preview'),
      })).rejects.toMatchObject({ reason: 'history_limit' });
    } finally {
      release.resolve();
    }
    await expect(finished(f.service, result.receipt.id)).resolves.toMatchObject({
      phase: 'partial', cloneCompleted: true, projectId, gitignore: 'failed', reason: 'gitignore_failed', failedAt: 'registering',
    });
    expect((await f.store.get()).plans.map((p) => p.id)).toEqual([plan.id]);
  });

  it('a ledger full of completed imports still refuses, and keeps them all', async () => {
    await f.store.update((state) => fill(state, (i) => earlier('completed', i)));
    const before = (await f.store.get()).receipts.map((r) => r.id);
    await expect(start(f)).rejects.toMatchObject({ reason: 'history_limit' });
    expect((await f.store.get()).receipts.map((r) => r.id)).toEqual(before);
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('still lists old stopped attempts when their records cannot be dropped, and drops them at a later read', async () => {
    const old = earlier('failed', 1);
    const completed = earlier('completed', 1);
    await f.store.update((state) => { state.receipts.push(old, completed); });
    vi.mocked(f.store.update).mockRejectedValueOnce(new ImportError('history_unavailable', 'not saved'));
    expect((await f.service.listForUser()).map((r) => r.id)).toEqual([old.id, completed.id]);
    expect((await f.service.listForUser()).map((r) => r.id)).toEqual([completed.id]);
    expect((await f.store.get()).receipts.map((r) => r.id)).toEqual([completed.id]);
  });

  it('previews a destination again once its old stopped attempt is due to be dropped', async () => {
    const old = earlier('failed', 1);
    await f.store.update((state) => { state.receipts.push({ ...old, plan: { ...old.plan, parent: path.dirname(f.destination), destination: f.destination } }); });
    expect((await f.service.preview('dispatcher', { url: f.url, destination: f.destination })).status).toBe('ready');
    expect((await f.store.get()).receipts).toEqual([]);
  });

  it('keeps an attempt whose failure could not be saved until the app restarts', async () => {
    const save = vi.mocked(f.store.update).getMockImplementation()!;
    const plan = await preview(f);
    vi.mocked(f.store.update).mockImplementationOnce(save).mockRejectedValue(new ImportError('history_unavailable', 'not saved'));
    const result = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    if (!('receipt' in result)) throw new Error('expected receipt');
    const { id } = result.receipt;
    await vi.waitFor(async () => expect(await f.service.status('dispatcher', id)).toMatchObject({ phase: 'failed', reason: 'history_unavailable' }));
    vi.mocked(f.store.update).mockImplementation(save);
    await f.store.update((state) => { state.receipts[0].updatedAt = 1; });
    expect((await f.store.get()).receipts[0].phase).toBe('reserved');
    expect((await f.service.listForUser()).map((r) => r.id)).toEqual([id]);
    const restarted = new ProjectImportService({ store: f.store, git: f.runner, listProjects: async () => [] });
    expect(await restarted.listForUser()).toEqual([]);
  });
});

describe('approval and placement change invalidation', { timeout: REAL_GIT_FLOW_BUDGET_MS }, () => {
  it('refuses model-changed destination and another caller before approval', async () => {
    const f = fixture();
    const plan = await preview(f);
    await expect(f.service.start('dispatcher', plan.id, `${f.destination}-other`, authorized)).rejects.toMatchObject({ reason: 'plan_mismatch' });
    await expect(f.service.start('other', plan.id, f.destination, authorized)).rejects.toMatchObject({ reason: 'plan_mismatch' });
    expect(authorized).not.toHaveBeenCalled();
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('refuses a new destination conflict created during approval and preserves its content', async () => {
    const f = fixture();
    const plan = await preview(f);
    const approval: ImportAuthorization = async () => {
      fs.mkdirSync(f.destination);
      fs.writeFileSync(path.join(f.destination, 'user.txt'), 'keep');
      return { kind: 'approved', assertCurrent };
    };
    await expect(f.service.start('dispatcher', plan.id, f.destination, approval)).rejects.toMatchObject({ reason: 'destination_exists' });
    expect(fs.readFileSync(path.join(f.destination, 'user.txt'), 'utf8')).toBe('keep');
    expect(f.register).not.toHaveBeenCalled();
  });

  it('refuses changed remote tip after approval without creating a directory', async () => {
    const f = fixture();
    const plan = await preview(f);
    const approval: ImportAuthorization = async () => {
      fs.writeFileSync(path.join(f.source, 'readme.txt'), 'changed');
      git(f.source, 'add', '.');
      git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'changed');
      return { kind: 'approved', assertCurrent };
    };
    await expect(f.service.start('dispatcher', plan.id, f.destination, approval)).rejects.toMatchObject({ reason: 'remote_changed' });
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('refuses a changed advertised default branch even when the selected commit is unchanged', async () => {
    const f = fixture();
    const plan = await preview(f);
    git(f.source, 'branch', 'next');
    git(f.source, 'symbolic-ref', 'HEAD', 'refs/heads/next');
    await expect(f.service.start('dispatcher', plan.id, f.destination, authorized)).rejects.toMatchObject({ reason: 'remote_changed' });
    expect(authorized).not.toHaveBeenCalled();
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('refuses expired previews before asking', async () => {
    const f = fixture();
    const plan = await preview(f);
    const later = new ProjectImportService({ store: f.store, git: f.runner, now: () => plan.expiresAt, listProjects: async () => [] });
    await expect(later.start('dispatcher', plan.id, f.destination, authorized)).rejects.toMatchObject({ reason: 'plan_expired' });
    expect(authorized).not.toHaveBeenCalled();
  });

  it('detects a changed canonical parent identity after approval', async () => {
    const f = fixture();
    const parent = path.join(f.work, 'parent');
    fs.mkdirSync(parent);
    const result = await f.service.preview('dispatcher', { url: f.url, destination: path.join(parent, 'repo') });
    if (result.status !== 'ready') throw new Error('expected ready');
    const approval: ImportAuthorization = async () => {
      fs.renameSync(parent, `${parent}-old`);
      fs.mkdirSync(parent);
      return { kind: 'approved', assertCurrent };
    };
    await expect(f.service.start('dispatcher', result.plan.id, result.plan.destination, approval)).rejects.toMatchObject({ reason: 'placement_changed' });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('reuses an existing registered repository instead of cloning another copy', async () => {
    const f = fixture();
    projects.push({ id: 'proj_existing', name: 'Existing', path: f.source });
    const result = await f.service.preview('dispatcher', { url: f.url, destination: f.destination });
    expect(result).toMatchObject({ status: 'existing_project', projectId: 'proj_existing' });
    expect(f.runner.remote).not.toHaveBeenCalled();
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it.each(['existing-empty', 'existing-content', 'symlink'])('never repurposes an %s destination', async (kind) => {
    const f = fixture();
    if (kind === 'symlink') fs.symlinkSync(f.source, f.destination, 'junction');
    else {
      fs.mkdirSync(f.destination);
      if (kind === 'existing-content') fs.writeFileSync(path.join(f.destination, 'user.txt'), 'keep');
    }
    await expect(preview(f)).rejects.toMatchObject({ reason: 'destination_exists' });
    expect(f.runner.remote).not.toHaveBeenCalled();
    expect(fs.existsSync(f.destination)).toBe(true);
  });

  it.each(['relative/path', '/tmp/.clubhouse/agents/repo', '/tmp/.clubhouse-dev/repo'])('refuses unsafe placement %s before network access', async (destination) => {
    const f = fixture();
    await expect(f.service.preview('dispatcher', { url: f.url, destination })).rejects.toBeInstanceOf(ImportError);
    expect(f.runner.remote).not.toHaveBeenCalled();
  });
});

describe('QA engine regressions with real Git and harmless isolated markers', { timeout: 30_000 }, () => {
  it('keeps a late previous registration from consuming another destination\'s real ignore writer', async () => {
    const previous = fixture();
    const next = fixture();
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    lifetime.releases.push(release, entered);
    lifetime.ignores.set(previous.source, async () => { throw new Error('previous destination refused'); });
    lifetime.ignores.set(next.source, actualEnsureGitignore);
    const late = owner().observeDirect(registerProjectFolder(previous.source, {
      beforeGitignore: async () => { entered(); await paused; }, assertSafe: () => {},
    }));
    await preservingFailure(async () => {
      await Promise.race([ready, late.then(() => { throw new Error('Previous registration settled before its gate'); })]);
      const result = await registerProjectFolder(next.source, { beforeGitignore: assertCurrent, assertSafe: () => {} });
      expect(result).toMatchObject({ created: true, gitignore: 'updated' });
      expect(fs.readFileSync(path.join(next.source, '.gitignore'), 'utf8')).toContain('.clubhouse/agents/');
      release();
      expect(await late).toMatchObject({ created: true, gitignore: 'failed' });
      expect(fs.existsSync(path.join(previous.source, '.gitignore'))).toBe(false);
      expect(vi.mocked(ensureGitignore).mock.calls.map(([folder]) => folder)).toEqual([next.source, previous.source]);
      expect(fs.readFileSync(path.join(previous.source, 'readme.txt'), 'utf8')).toBe('hello\n');
    }, async () => { release(); await late; });
  });

  it('drains a detached approved job before permitting registry removal after its caller stops waiting', async () => {
    const f = fixture();
    realRegistration(f);
    fs.mkdirSync(temp.base);
    const marker = path.join(temp.base, 'keep.txt');
    fs.writeFileSync(marker, 'owned registry bytes\n');
    let checks = 0;
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    lifetime.releases.push(release, entered);
    const approval: ImportAuthorization = async () => ({
      kind: 'approved',
      assertCurrent: async () => { if (++checks === 2) { entered(); await paused; } },
    });
    const { receipt } = await start(f, approval);
    const terminal = terminalUpdates.get(receipt.id);
    if (!terminal) throw new Error('Detached job has no terminal persistence observable');
    await preservingFailure(async () => {
      await Promise.race([ready, terminal.promise.then(() => { throw new Error('Detached job settled before its gate'); })]);
      expect(owner().evidence().teardown.directPending).toBeGreaterThan(0);
      expect(() => owner().mutateEpoch(() => { fs.rmSync(temp.base, { recursive: true }); })).toThrow('accounting is incomplete');
      expect(fs.readFileSync(marker, 'utf8')).toBe('owned registry bytes\n');
      await settleImports();
      expect(await f.service.status('dispatcher', receipt.id)).toMatchObject({ phase: 'cancelled', cloneCompleted: false });
      expect(fs.existsSync(f.destination)).toBe(false);
      expect(ensureGitignore).not.toHaveBeenCalled();
      const late = fixture();
      const admitted = await start(late);
      expect(await finished(late.service, admitted.receipt.id)).toMatchObject({ phase: 'cancelled', cloneCompleted: false });
      expect(fs.existsSync(late.destination)).toBe(false);
      await settleImports();
      owner().mutateEpoch(() => { fs.rmSync(temp.base, { recursive: true }); });
      expect(fs.existsSync(temp.base)).toBe(false);
    }, async () => { await settleImports(); await terminal.promise; });
  });

  it('rejects finished() and retires cleanly when perform() cannot persist a terminal outcome (#6764)', async () => {
    const f = fixture();
    const save = vi.mocked(f.store.update).getMockImplementation()!;
    const plan = await preview(f);
    vi.mocked(f.store.update).mockImplementationOnce(save).mockRejectedValue(new ImportError('history_unavailable', 'not saved'));
    const started = await f.service.start('dispatcher', plan.id, plan.destination, authorized);
    if (!('receipt' in started)) throw new Error('expected receipt');
    await expect(finished(f.service, started.receipt.id)).rejects.toThrow(
      'Import did not persist a terminal outcome: phase=failed, reason=history_unavailable',
    );
    await settleImports();
    expect(owner().evidence().teardown.directPending).toBe(0);
  });

  it('awaits actual terminal persistence while a completed Git status callback remains pending beyond 300 polling turns', async () => {
    const f = fixture();
    let release!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const statusCompleted = new Promise<void>((resolve) => { reached = resolve; });
    lifetime.releases.push(() => { vi.useRealTimers(); release(); reached(); });
    const run = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await run(args, options);
      if (args[0] === 'status') { reached(); await blocked; }
      return result;
    });
    const { receipt } = await start(f);
    const terminalSaved = terminalUpdates.get(receipt.id);
    if (!terminalSaved) throw new Error('Import has no persisted receipt/completion observable');
    await statusCompleted;
    expect(await f.service.status('dispatcher', receipt.id)).toMatchObject({ phase: 'cloned', cloneCompleted: true });
    vi.useFakeTimers();
    let outcome = 'pending';
    const waiting = finished(f.service, receipt.id).then(
      (result) => { outcome = 'finished'; return result; },
      (error: unknown) => { outcome = 'rejected'; return error; },
    );
    try {
      await vi.advanceTimersByTimeAsync(3_100);
      expect(outcome).toBe('pending');
    } finally {
      vi.useRealTimers();
      release();
      await terminalSaved.promise;
    }
    expect(await waiting).toMatchObject({ phase: 'completed', cloneCompleted: true });
    expect(f.register).toHaveBeenCalledOnce();
  });

  describe('a prepared inherited script shim', () => {
    let f: ReturnType<typeof fixture>;
    let marker: string;
    let program: string;
    let admission: ReturnType<typeof gitAdmission>;
    beforeEach(() => {
      let wrapper = '';
      f = fixture(() => ({ ...environment(), PATH: `${wrapper}${path.delimiter}${fixtureEnv.PATH ?? ''}` }), seedRefs);
      wrapper = f.source;
      marker = path.join(f.work, 'executed-wrapper');
      program = path.join(wrapper, gitProgram);
      fs.writeFileSync(program, `#!/bin/sh\nprintf ran > '${marker}'\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
      admission = gitAdmission(program, path.join(f.destination, gitProgram));
      lifetime.restores.push(() => admission.close());
    });

    it('skips inherited script shims instead of treating an absolute wrapper path as a native Git pin', async () => {
      try {
        admission.probe(program);
        const { receipt } = await start(f);
        expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'completed', cloneCompleted: true });
        expect(fs.existsSync(marker)).toBe(false);
        expect(f.register).toHaveBeenCalledOnce();
        admission.verify();
      } finally { admission.close(); }
    }, 10_000); // Real Git admission, fetch and completed checkout.
  });

  describe('a prepared checked-out Git program', () => {
    let f: ReturnType<typeof fixture>;
    let marker: string;
    let program: string;
    let admission: ReturnType<typeof gitAdmission>;
    beforeEach(() => {
      f = fixture(() => ({ ...environment(), PATH: `.${path.delimiter}${fixtureEnv.PATH ?? ''}` }));
      marker = path.join(f.work, 'executed-git');
      program = path.join(f.source, gitProgram);
      fs.writeFileSync(program, `#!/bin/sh\nprintf ran > '${marker}'\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
      git(f.source, 'add', '.');
      git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'untrusted git executable');
      admission = gitAdmission(program, path.join(f.destination, gitProgram));
      lifetime.restores.push(() => admission.close());
    });

    it('does not execute a checked-out git program through a cwd-relative inherited PATH', async () => {
      try {
        admission.probe(program);
        const { receipt } = await start(f);
        const result = await finished(f.service, receipt.id);
        expect(fs.existsSync(marker)).toBe(false);
        expect(result.phase).toBe('completed');
        expect(f.register).toHaveBeenCalledTimes(1);
        admission.verify();
        admission.probe(path.join(f.destination, gitProgram));
      } finally { admission.close(); }
    }, 10_000); // Real Git admission, fetch and completed checkout.
  });

  it('seals regular local Git configuration against an after-fetch smudge filter injection', async () => {
    const f = fixture();
    const marker = path.join(f.work, 'executed-filter');
    fs.writeFileSync(path.join(f.source, '.gitattributes'), 'readme.txt filter=danger\n');
    git(f.source, 'add', '.');
    git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'untrusted filter name');
    const original = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await original(args, options);
      if (args[0] === 'fetch') fs.appendFileSync(path.join(f.destination, '.git', 'config'), `\n[filter "danger"]\n smudge = ${JSON.stringify(`sh -c 'printf ran > "${marker}"; cat'`)}\n`);
      return result;
    });
    const { receipt } = await start(f);
    const result = await finished(f.service, receipt.id);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result).toMatchObject({ phase: 'failed', cloneCompleted: false, reason: 'checkout_changed' });
    expect(f.register).not.toHaveBeenCalled();
  });

  it('rechecks the approved parent after the final asynchronous authority assertion and creates nothing in a replacement symlink target', async () => {
    const f = fixture();
    const parent = path.join(f.work, 'approved-parent');
    const other = path.join(f.work, 'unapproved-parent');
    fs.mkdirSync(parent);
    fs.mkdirSync(other);
    f.destination = path.join(parent, 'repo');
    let checks = 0;
    const policy: ImportAuthorization = async () => ({
      kind: 'approved',
      assertCurrent: async () => {
        if (++checks === 2) {
          await Promise.resolve();
          fs.renameSync(parent, `${parent}-old`);
          fs.symlinkSync(other, parent, 'junction');
        }
      },
    });
    const { receipt } = await start(f, policy);
    const result = await finished(f.service, receipt.id);
    expect(fs.existsSync(path.join(other, 'repo'))).toBe(false);
    expect(result.phase).toBe('failed');
    expect(f.register).not.toHaveBeenCalled();
  });

  it('does not register an origin changed after checkout as a completed approved import', async () => {
    const f = fixture();
    const original = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await original(args, options);
      if (args[0] === 'checkout') git(f.destination, 'remote', 'set-url', 'origin', 'https://github.com/example/other.git');
      return result;
    });
    const { receipt } = await start(f);
    const result = await finished(f.service, receipt.id);
    expect(f.register).not.toHaveBeenCalled();
    expect(result).toMatchObject({ phase: 'partial', cloneCompleted: true });
    expect(git(f.destination, 'config', '--get', 'remote.origin.url')).toBe('https://github.com/example/other.git');
  });

  describe('credential preparation with an owned source fixture', () => {
    let f: ReturnType<typeof fixture>;
    beforeEach(() => {
      let inject: (() => void) | undefined;
      f = fixture(() => {
        inject?.();
        inject = undefined;
        return environment();
      }, seedRefs);
      const original = f.runner.run;
      f.runner.run = vi.fn(async (args, options) => {
        if (args[0] === 'checkout') inject = () => fs.appendFileSync(path.join(f.destination, '.git', 'config'), '\n[filter "danger"]\n smudge = unexpected-command\n');
        return original(args, options);
      });
    });

    it('rejects configuration injected during credential preparation, after the earlier ownership checkpoint', async () => {
      const { receipt } = await start(f);
      expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'failed', reason: 'checkout_changed', cloneCompleted: false });
      expect(fs.existsSync(path.join(f.destination, 'readme.txt'))).toBe(false);
      expect(f.register).not.toHaveBeenCalled();
    }, 10_000); // Real init/fetch and security checkpoints on busy Windows runners.
  });

  describe.each(['commondir', 'objects', 'refs'])('after-fetch Git %s indirection with an owned source fixture', (changed) => {
    let f: ReturnType<typeof fixture>;
    beforeEach(() => {
      f = fixture(environment, seedRefs);
      const original = f.runner.run;
      f.runner.run = vi.fn(async (args, options) => {
        const result = await original(args, options);
        if (args[0] === 'fetch') {
          const target = path.join(f.destination, '.git', changed);
          if (changed === 'commondir') fs.writeFileSync(target, `${path.join(f.source, '.git')}\n`);
          else {
            fs.renameSync(target, `${target}-owned`);
            fs.symlinkSync(path.join(f.source, '.git', changed), target, 'junction');
          }
        }
        return result;
      });
    });

    it('rejects indirection without using or replacing its outside target', async () => {
      const { receipt } = await start(f);
      expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'failed', cloneCompleted: false, reason: changed === 'commondir' ? 'checkout_changed' : 'owned_directory_changed' });
      expect(f.register).not.toHaveBeenCalled();
      expect(git(f.source, 'rev-parse', 'HEAD')).toBe(f.commit);
    }, 10_000); // Real fetch plus on-disk ownership checks.
  });

  describe('final registration identity after prepared checkout', () => {
    let f: ReturnType<typeof fixture>;
    let receipt: ImportReceipt;
    let marker: string;
    let resume!: () => void;
    let waiting: boolean;
    beforeEach(async () => {
      f = fixture();
      waiting = false;
      let finalRemoteChecked = false;
      let arrived!: () => void;
      const entered = new Promise<void>((resolve) => { arrived = resolve; });
      const released = new Promise<void>((resolve) => { resume = resolve; });
      lifetime.releases.push(() => { resume(); arrived(); });
      const original = f.runner.remote;
      f.runner.remote = vi.fn<ImportGit['remote']>(async (...args) => {
        const result = await original(...args);
        if ((await f.store.get()).receipts.some((entry) => entry.phase === 'registering')) finalRemoteChecked = true;
        return result;
      });
      marker = path.join(f.work, 'preserved-user-file');
      fs.writeFileSync(marker, 'keep');
      const approval: ImportAuthorization = async () => ({
        kind: 'approved',
        assertCurrent: async () => {
          if (!finalRemoteChecked || waiting) return;
          waiting = true;
          arrived();
          await released;
        },
      });
      ({ receipt } = await start(f, approval));
      await entered;
    });

    it.each(['origin', 'HEAD', 'branch', 'gitignore'])('rechecks actual %s after the final registration authority await', async (changed) => {
      expect(waiting).toBe(true);
      if (changed === 'origin') git(f.destination, 'remote', 'set-url', 'origin', 'https://github.com/example/other.git');
      if (changed === 'HEAD') fs.writeFileSync(path.join(f.destination, '.git', 'HEAD'), `${f.commit}\n`);
      if (changed === 'branch') fs.writeFileSync(path.join(f.destination, '.git', 'refs', 'heads', 'trunk'), `${'b'.repeat(40)}\n`);
      if (changed === 'gitignore') fs.symlinkSync(marker, path.join(f.destination, '.gitignore'));
      resume();
      expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'partial', cloneCompleted: true, reason: changed === 'gitignore' ? 'unsafe_gitignore' : 'checkout_changed' });
      expect(f.register).not.toHaveBeenCalled();
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
    });
  });

  describe('cancellation at a prepared final registration boundary', () => {
    let f: ReturnType<typeof fixture>;
    let receipt: ImportReceipt;
    let release!: () => void;
    beforeEach(async () => {
      f = fixture(environment, seedRefs);
      let finalRemote = false;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      const paused = new Promise<void>((resolve) => { release = resolve; });
      lifetime.releases.push(() => { release(); entered(); });
      const remote = f.runner.remote;
      f.runner.remote = vi.fn<ImportGit['remote']>(async (...args) => {
        const result = await remote(...args);
        if ((await f.store.get()).receipts.some((receipt) => receipt.phase === 'registering')) finalRemote = true;
        return result;
      });
      const approval: ImportAuthorization = async () => ({
        kind: 'approved',
        assertCurrent: async () => { if (finalRemote) { entered(); await paused; } },
      });
      ({ receipt } = await start(f, approval));
      await ready;
    }, 20_000);

    it('honors cancellation while the final registration authority assertion is awaiting', async () => {
      expect(await f.service.cancel('dispatcher', receipt.id, f.destination)).toMatchObject({ status: 'cancellation_requested' });
      release();
      expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'cancelled', cloneCompleted: true, reason: 'cancelled' });
      expect(f.register).not.toHaveBeenCalled();
    });
  });

  it.each(['tracked-file', 'runtime-state', 'ignored-content'])('preserves and refuses %s changes during the last registration authority await', async (changed) => {
    const f = fixture();
    fs.writeFileSync(path.join(f.source, '.gitignore'), 'scratch/\n');
    git(f.source, 'add', '.');
    git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'ignored fixture directory');
    let finalRemote = false;
    let injected = false;
    const remote = f.runner.remote;
    f.runner.remote = vi.fn<ImportGit['remote']>(async (...args) => {
      const result = await remote(...args);
      if ((await f.store.get()).receipts.some((receipt) => receipt.phase === 'registering')) finalRemote = true;
      return result;
    });
    const file = changed === 'tracked-file' ? path.join(f.destination, 'readme.txt')
      : path.join(f.destination, changed === 'runtime-state' ? '.clubhouse' : 'scratch', 'user.txt');
    const approval: ImportAuthorization = async () => ({
      kind: 'approved',
      assertCurrent: async () => {
        if (!finalRemote || injected) return;
        await Promise.resolve();
        injected = true;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'user edit\n');
      },
    });
    const { receipt } = await start(f, approval);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'partial', cloneCompleted: true });
    expect(injected).toBe(true);
    expect(f.register).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('user edit\n');
  });

  it.each(['logs/HEAD', 'logs/refs/heads/trunk'])('rejects a post-fetch %s file symlink before checkout can append outside the import', async (relative) => {
    const f = fixture();
    const outside = path.join(f.work, 'outside-user-file');
    fs.writeFileSync(outside, 'keep\n');
    const run = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await run(args, options);
      if (args[0] === 'fetch') {
        const target = path.join(f.destination, '.git', relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.symlinkSync(outside, target);
      }
      return result;
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'failed', cloneCompleted: false });
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(f.register).not.toHaveBeenCalled();
  });

  describe('real registration with prepared checkout sources', () => {
    let f: ReturnType<typeof fixture>;
    beforeEach(() => {
      f = fixture();
      realRegistration(f);
    });

    describe('gitignore identity replacement', () => {
      let outside: string;
      beforeEach(() => {
        fs.writeFileSync(path.join(f.source, '.gitignore'), '# fixture\n');
        git(f.source, 'add', '.');
        git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'gitignore fixture');
        outside = path.join(f.work, 'outside-user-file');
        fs.writeFileSync(outside, 'keep\n');
        const addProject = projectStore.addProject;
        const spy = vi.spyOn(projectStore, 'addProject').mockImplementation(async (folder) => {
          const result = await addProject(folder);
          fs.renameSync(path.join(folder, '.gitignore'), path.join(f.work, 'original-ignore'));
          fs.symlinkSync(outside, path.join(folder, '.gitignore'));
          return result;
        });
        lifetime.restores.push(() => { spy.mockRestore(); });
      });

      it('preserves the registered id and refuses a gitignore symlink swapped during real addProject', async () => {
        const { receipt } = await start(f);
        const result = await finished(f.service, receipt.id);
        expect(result).toMatchObject({ phase: 'partial', cloneCompleted: true, gitignore: 'failed' });
        expect(result.projectId).toBeDefined();
        expect(await projectStore.findByPath(f.destination)).toMatchObject({ id: result.projectId });
        expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
      });
    });

    it('registers a normal checkout through real addProject and guarded creation of its missing gitignore', async () => {
      const { receipt } = await start(f);
      const result = await finished(f.service, receipt.id);
      expect(result).toMatchObject({ phase: 'completed', cloneCompleted: true, gitignore: 'updated' });
      expect(await projectStore.findByPath(f.destination)).toMatchObject({ id: result.projectId });
      expect(fs.readFileSync(path.join(f.destination, '.gitignore'), 'utf8')).toContain('.clubhouse/agents/');
      expect(ensureGitignore).toHaveBeenCalledExactlyOnceWith(f.destination, expect.any(Function));
    });
  });

  it('retains the real project id and reports partial cancellation after the actual registry commit', async () => {
    const f = fixture();
    realRegistration(f);
    let importId = '';
    const addProject = projectStore.addProject;
    const spy = vi.spyOn(projectStore, 'addProject').mockImplementation(async (folder) => {
      const result = await addProject(folder);
      expect(await f.service.cancel('dispatcher', importId, folder)).toMatchObject({ status: 'cancellation_requested' });
      return result;
    });
    lifetime.restores.push(() => { spy.mockRestore(); });
    const { receipt } = await start(f);
    importId = receipt.id;
    const result = await finished(f.service, receipt.id);
    expect(result).toMatchObject({ phase: 'partial', reason: 'cancelled', gitignore: 'failed', cloneCompleted: true });
    expect(result.projectId).toBeDefined();
    expect(await projectStore.findByPath(f.destination)).toMatchObject({ id: result.projectId });
    expect(fs.existsSync(path.join(f.destination, '.gitignore'))).toBe(false);
  });

  it('rejects index replacement during read-only status rather than accepting it as an optional index refresh', async () => {
    const f = fixture();
    const run = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await run(args, options);
      if (args[0] === 'status') {
        const index = path.join(f.destination, '.git', 'index');
        fs.renameSync(index, `${index}-original`);
        fs.copyFileSync(`${index}-original`, index);
      }
      return result;
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'partial', cloneCompleted: true, reason: 'checkout_changed' });
    expect(f.register).not.toHaveBeenCalled();
  });

  it('rejects regular control-file replacement not written by fetch instead of adopting its new identity', async () => {
    const f = fixture();
    const run = f.runner.run;
    let replaced = '';
    f.runner.run = vi.fn(async (args, options) => {
      const result = await run(args, options);
      if (args[0] === 'fetch') {
        const head = path.join(f.destination, '.git', 'HEAD');
        replaced = fs.readFileSync(head, 'utf8');
        fs.renameSync(head, `${head}-original`);
        fs.writeFileSync(head, replaced);
      }
      return result;
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'failed', cloneCompleted: false, reason: 'checkout_changed' });
    expect(fs.readFileSync(path.join(f.destination, '.git', 'HEAD'), 'utf8')).toBe(replaced);
    expect(f.register).not.toHaveBeenCalled();
  });

  it.each(['HEAD', 'index', 'shallow', 'packed-refs'])('rejects a post-fetch %s symlink without modifying its outside target', async (relative) => {
    const f = fixture();
    const outside = path.join(f.work, 'outside-user-file');
    fs.writeFileSync(outside, 'keep\n');
    const run = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await run(args, options);
      if (args[0] === 'fetch') {
        const target = path.join(f.destination, '.git', relative);
        if (fs.existsSync(target)) fs.renameSync(target, `${target}-original`);
        fs.symlinkSync(outside, target);
      }
      return result;
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'failed', cloneCompleted: false, reason: 'owned_directory_changed' });
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(f.register).not.toHaveBeenCalled();
  });
});

describe('guarded standard ignore writes', () => {
  it.each([false, true])('preserves ordinary formatting with an initially existing gitignore: %s', async (exists) => {
    const f = fixture();
    const ordinary = path.join(f.work, 'ordinary');
    const guarded = path.join(f.work, 'guarded');
    fs.mkdirSync(ordinary);
    fs.mkdirSync(guarded);
    if (exists) {
      fs.writeFileSync(path.join(ordinary, '.gitignore'), '# existing\nnode_modules/\n');
      fs.writeFileSync(path.join(guarded, '.gitignore'), '# existing\nnode_modules/\n');
    }
    const actual = await vi.importActual<typeof import('../agent-config')>('../agent-config');
    expect(await actual.ensureGitignore(guarded, () => {})).toBe(await actual.ensureGitignore(ordinary));
    expect(fs.readFileSync(path.join(guarded, '.gitignore'), 'utf8')).toBe(fs.readFileSync(path.join(ordinary, '.gitignore'), 'utf8'));
  });

  it.each(['symlink', 'hardlink'])('refuses a gitignore %s without modifying either target', async (kind) => {
    const f = fixture();
    const outside = path.join(f.work, 'outside');
    const ignore = path.join(f.source, '.gitignore');
    fs.writeFileSync(outside, 'keep\n');
    if (kind === 'symlink') fs.symlinkSync(outside, ignore);
    else fs.linkSync(outside, ignore);
    const actual = await vi.importActual<typeof import('../agent-config')>('../agent-config');
    await expect(actual.ensureGitignore(f.source, () => {})).rejects.toThrow('singly linked regular file');
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
  });

  it('accepts a complete 1 MiB ignore file, rejects one more byte and refuses an append past the same bound', async () => {
    const f = fixture();
    const actual = await vi.importActual<typeof import('../agent-config')>('../agent-config');
    await actual.ensureGitignore(f.source);
    await actual.ensureGitignore(f.source);
    const ignore = path.join(f.source, '.gitignore');
    const content = fs.readFileSync(ignore, 'utf8');
    const limit = 1024 * 1024;
    fs.writeFileSync(ignore, `${content}${'x'.repeat(limit - Buffer.byteLength(content))}`);
    expect(await actual.ensureGitignore(f.source, () => {})).toBe(false);
    fs.appendFileSync(ignore, 'x');
    await expect(actual.ensureGitignore(f.source, () => {})).rejects.toThrow('bounded');
    expect(fs.statSync(ignore).size).toBe(limit + 1);
    fs.writeFileSync(ignore, 'x'.repeat(limit));
    await expect(actual.ensureGitignore(f.source, () => {})).rejects.toThrow('bounded');
    expect(fs.readFileSync(ignore, 'utf8')).toBe('x'.repeat(limit));
  });

  it('exclusively creates a missing ignore file and preserves a user file appearing at the final guard', async () => {
    const f = fixture();
    const ignore = path.join(f.source, '.gitignore');
    const actual = await vi.importActual<typeof import('../agent-config')>('../agent-config');
    let checks = 0;
    await expect(actual.ensureGitignore(f.source, () => {
      if (++checks === 2) fs.writeFileSync(ignore, 'keep\n');
    })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(ignore, 'utf8')).toBe('keep\n');
  });
});

// Real Git imports, like the QA engine block: about 2 s each on Windows CI, and one passed the 5 s default (#3603).
describe('cancellation, interruption and unsafe incidental execution', { timeout: 30_000 }, () => {
  it('cancels only the tracked owned import, preserves partial state and does not re-clone on retry', async () => {
    const f = fixture();
    const original = f.runner.run;
    let fetching!: () => void;
    const atFetch = new Promise<void>((resolve) => { fetching = resolve; });
    lifetime.releases.push(fetching);
    f.runner.run = vi.fn(async (args, options) => {
      if (args[0] !== 'fetch') return original(args, options);
      fetching();
      await new Promise<void>((_resolve, reject) => {
        options.signal!.throwIfAborted();
        options.signal!.addEventListener('abort', () => reject(new ImportError('cancelled', 'cancelled')), { once: true });
      });

      return '';
    });
    const { plan, receipt } = await start(f);
    await atFetch;
    await expect(f.service.cancel('dispatcher', receipt.id, `${f.destination}-wrong`)).rejects.toMatchObject({ reason: 'plan_mismatch' });
    expect((await f.service.cancel('dispatcher', receipt.id, f.destination)).status).toBe('cancellation_requested');
    const result = await finished(f.service, receipt.id);
    expect(result).toMatchObject({ phase: 'cancelled', cloneCompleted: false, failedAt: 'fetching' });
    expect(fs.existsSync(path.join(f.destination, '.git'))).toBe(true);
    expect(f.register).not.toHaveBeenCalled();
    expect((await f.service.start('dispatcher', plan.id, f.destination, authorized)).status).toBe('existing_import');
    expect((await f.service.cancel('dispatcher', receipt.id, f.destination)).status).toBe('not_running');
  });

  it('reports an interrupted receipt without silently restarting or treating the preview as approval', async () => {
    const f = fixture();
    const plan = await preview(f);
    const receipt: ImportReceipt = { id: crypto.randomUUID(), plan, phase: 'fetching', cloneCompleted: false, updatedAt: Date.now(), agentCreated: false, agentStarted: false };
    await f.store.update((state) => { state.receipts.push(receipt); });
    const restarted = new ProjectImportService({ store: f.store, git: f.runner, listProjects: async () => [] });
    expect(await restarted.status('dispatcher', receipt.id)).toMatchObject({ phase: 'interrupted', reason: 'app_interrupted' });
    expect((await restarted.start('dispatcher', plan.id, f.destination, authorized)).status).toBe('existing_import');
    expect(authorized).not.toHaveBeenCalled();
    expect(f.runner.run).not.toHaveBeenCalled();
  });

  it('preserves registered project identity when interruption occurred before recording the final receipt', async () => {
    const f = fixture();
    const plan = await preview(f);
    projects.push({ id: 'proj_done', name: 'repo', path: f.destination });
    const receipt: ImportReceipt = { id: crypto.randomUUID(), plan, phase: 'registering', cloneCompleted: true, updatedAt: Date.now(), agentCreated: false, agentStarted: false };
    await f.store.update((state) => { state.receipts.push(receipt); });
    expect(await f.service.status('dispatcher', receipt.id)).toMatchObject({ phase: 'partial', projectId: 'proj_done', reason: 'registration_receipt_interrupted' });
  });

  describe('inherited hooks, templates and attribute filters', { timeout: 30_000 }, () => {
    let f: ReturnType<typeof fixture>;
    let marker: string;
    let config: string;
    let commit: string;
    beforeEach(() => {
      f = fixture();
      marker = path.join(f.work, 'executed');
      const hooks = path.join(f.work, 'hooks');
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      config = path.join(temp.root, '.gitconfig');
      fs.writeFileSync(config, '', { flag: 'wx', mode: 0o600 });
      const windowsPath = String.raw`C:\Users\fixture\AppData\Local\Temp\hooks`;
      git(f.source, 'config', '--file', config, 'core.hooksPath', windowsPath);
      expect(git(f.source, 'config', '--file', config, '--get', 'core.hooksPath')).toBe(windowsPath);
      for (const [key, value] of [
        ['core.hooksPath', hooks], ['init.templateDir', hooks],
        ['filter.danger.smudge', `touch '${marker}'`], ['filter.danger.required', 'true'],
        ['url.file:///unexpected/.insteadOf', 'https://github.com/'],
      ]) {
        git(f.source, 'config', '--file', config, key, value);
        expect(git(f.source, 'config', '--file', config, '--get', key)).toBe(value);
      }
      fs.writeFileSync(path.join(f.source, '.gitattributes'), 'readme.txt filter=danger\n');
      fs.symlinkSync(marker, path.join(f.source, 'link'));
      git(f.source, 'add', '.');
      git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'untrusted attributes');
      commit = git(f.source, 'rev-parse', 'HEAD');
    });
    afterEach(() => { if (config) fs.rmSync(config, { force: true }); });

    it('does not execute inherited configuration and materializes symlinks inertly', async () => {
      const { plan, receipt } = await start(f);
      expect(plan).toMatchObject({ branch: 'trunk', defaultBranch: 'trunk', commit, headCommit: commit });
      const outcome = await finished(f.service, receipt.id);
      expect(outcome.phase, `Import terminal phase=${outcome.phase}, failedAt=${outcome.failedAt ?? 'none'}, reason=${outcome.reason ?? 'none'}`).toBe('completed');
      expect(outcome.cloneCompleted).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.lstatSync(path.join(f.destination, 'link')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(f.destination, 'readme.txt'), 'utf8')).toBe('hello\n');
      expect(fs.existsSync(path.join(f.destination, '.git', 'hooks', 'post-checkout'))).toBe(false);
    });
  });

  describe.each(['.clubhouse', '.ClubHouse', '.clubhouse.'])('repository-provided %s runtime state', (folder) => {
    let f: ReturnType<typeof fixture>;
    let commit: string;
    beforeEach(() => {
      f = fixture();
      const inputGit = (input: string, ...args: string[]) => execFileSync(fixtureBinary, ['-c', 'protocol.file.allow=always', ...args], {
        cwd: f.source, env: fixtureEnv, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      const payload = '{"agents":[]}';
      const blob = inputGit(payload, 'hash-object', '-w', '--stdin');
      const runtimeTree = inputGit(`100644 blob ${blob}\tagents.json\n`, 'mktree');
      const tree = inputGit(`${git(f.source, 'ls-tree', 'HEAD')}\n040000 tree ${runtimeTree}\t${folder}\n`, 'mktree');
      commit = git(f.source, '-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit-tree', tree, '-p', f.commit, '-m', 'runtime state');
      git(f.source, 'update-ref', 'refs/heads/trunk', commit, f.commit);
      expect(git(f.source, 'ls-tree', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean)).toEqual([folder, 'readme.txt']);
      expect(git(f.source, 'cat-file', 'blob', `${commit}:${folder}/agents.json`)).toBe(payload);
      expect(git(f.source, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
      expect(git(f.source, 'rev-parse', 'HEAD')).toBe(commit);
      expect(fs.readdirSync(f.source).sort()).toEqual(['.git', 'readme.txt']);
    });

    it('refuses runtime state before checkout or registration', async () => {
      const { plan, receipt } = await start(f);
      expect(plan).toMatchObject({ branch: 'trunk', defaultBranch: 'trunk', commit, headCommit: commit });
      const result = await finished(f.service, receipt.id);
      expect(result).toMatchObject({ phase: 'failed', cloneCompleted: false, reason: 'repository_app_state' });
      expect(vi.mocked(f.runner.run).mock.calls.some(([args]) => args[0] === 'checkout')).toBe(false);
      expect(fs.readdirSync(f.destination)).toEqual(['.git']);
      expect(fs.existsSync(path.join(f.destination, '.clubhouse'))).toBe(false);
      expect(f.register).not.toHaveBeenCalled();
    });
  });

  it('reports sanitized actionable missing-access errors and creates no checkout', async () => {
    const f = fixture();
    vi.mocked(f.runner.remote).mockRejectedValueOnce(new ImportError('git_failed', 'Restore existing authorized GitHub sign-in outside messages; do not send credentials.'));
    await expect(preview(f)).rejects.toMatchObject({ reason: 'git_failed', message: expect.stringContaining('sign-in') });
    expect(fs.existsSync(f.destination)).toBe(false);
  });

  it('preserves user changes made during checkout rather than registering or resetting them', async () => {
    const f = fixture();
    const original = f.runner.run;
    f.runner.run = vi.fn(async (args, options) => {
      const result = await original(args, options);
      if (args[0] === 'checkout') fs.writeFileSync(path.join(f.destination, 'user.txt'), 'keep');
      return result;
    });
    const { receipt } = await start(f);
    expect(await finished(f.service, receipt.id)).toMatchObject({ phase: 'partial', reason: 'checkout_changed', cloneCompleted: true });
    expect(fs.readFileSync(path.join(f.destination, 'user.txt'), 'utf8')).toBe('keep');
    expect(f.register).not.toHaveBeenCalled();
  });
});
