import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import type { DurableAgentConfig } from '../../../shared/types';

const state = vi.hoisted(() => ({
  baseDir: '',
  userData: '',
  projects: [] as Array<{ id: string; name: string; path: string; displayName?: string }>,
}));

vi.mock('electron', async original => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'home' ? path.dirname(state.baseDir) : state.userData),
  },
  // Its Trash is a throwaway folder.
  shell: (await original<typeof import('electron')>()).shell,
}));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => state.baseDir }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async (p: string) => (p.endsWith('auto-off-repo') ? { helperAuto: 'off' } : {})),
  updateProjectAgentDefaults: vi.fn(async () => undefined),
}));
vi.mock('../project-store', () => ({
  list: vi.fn(async () => state.projects),
  peekProjects: vi.fn(async () => state.projects),
  peekProjectsChecked: vi.fn(async () => ({ readable: true, projects: state.projects })),
  onProjectsChanged: vi.fn((): (() => void) => () => undefined),
  projectPathKey: (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)),
}));
vi.mock('../agent-system', () => ({
  resolveOrchestrator: vi.fn(),
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async () => undefined),
}));
vi.mock('../chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
vi.mock('./dispatcher-service', () => ({
  isDispatcherIdentityAgentId: (id?: string | null) => id === 'controller_1' || id === 'chat_1',
  getDispatcherAgentId: () => 'controller_1',
  isDispatcherAgentId: (id?: string | null) => id === 'controller_1',
}));
vi.mock('../provider-quota', () => ({
  readProviderQuota: vi.fn(async () => ({ state: 'known', source: 'cli_query', asOf: new Date().toISOString(), weekly: { usedPercent: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } })),
  peekProviderQuota: vi.fn(() => ({ state: 'known', source: 'cli_query', asOf: new Date().toISOString(), weekly: { usedPercent: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } })),
  peekQuotaCalibrationPlan: vi.fn(() => undefined),
  forceProviderQuota: vi.fn(),
  isProviderCoolingDown: vi.fn(async () => false),
  isProviderCoolingDownNow: vi.fn(() => false),
  recheckProviderQuotaCooldown: vi.fn(async () => ({ coolingDown: false })),
}));
vi.mock('../model-check', () => ({
  checkHelperModel: vi.fn(async () => ({ ok: true })),
  checkHelperEffort: vi.fn(async () => ({ ok: true })),
  modelListFor: vi.fn(async () => null),
}));
vi.mock('../../orchestrators', () => ({
  getAllProviders: vi.fn(() => [
    { id: 'claude-code', checkAvailability: async () => ({ available: true }), getCapabilities: () => ({ headless: true }) },
    { id: 'codex-cli', checkAvailability: async () => ({ available: true }), getCapabilities: () => ({ headless: true }) },
  ]),
  getProvider: vi.fn((id: string) => {
    if (id === 'claude-code' || id === 'codex-cli') {
      return { id, checkAvailability: async () => ({ available: true }), getCapabilities: () => ({ headless: true }) };
    }
    return undefined;
  }),
}));
vi.mock('../orchestrator-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: ['claude-code', 'codex-cli'] })),
}));

import {
  beginDurableCreation,
  clearAgentConfigCache,
  disposeHelper,
  flushAllAgentConfigs,
  getDisposeChecks,
  listDurable,
} from '../agent-config';
import { resetAppEventBus, onAppEvent, publishAppEvent, type AppEvent } from '../app-event-bus';
import {
  knownAgent,
  settleAgentDiffs,
  startAppEventSources,
  stopAppEventSources,
} from '../app-event-sources';
import { clearHelperIndexCache, listHelpersEverywhere } from '../helper-index';
import { usageAgentInfo } from '../agent-runtime/usage-agent-info';
import { _resetUsageAttributionForTesting, startUsageAttributionLog } from '../agent-runtime/usage-attribution-log';
import { publishChatEvent, removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { resetAllSettingsStoresForTests } from '../settings-store';
import {
  getControllerHelperCap,
  getGlobalHelperCap,
  getSettings,
  saveAutoHelpers,
  saveCopilotAuto,
  savePresets,
  saveSettings,
} from '../orchestration-settings';
import { checkControllerHelperLimit, DEFAULT_CONTROLLER_HELPER_CAP } from '../../../shared/orchestration-policy';
import { checkControllerHelperLimitFor, checkHelperLimitFor } from '../orchestration-policy';
import {
  _resetHelperRoutingForTesting,
  decideAutoPlan,
  planControllerHelperStart,
  readHelperAuto,
  resolveAutoLevel,
} from '../helper-routing';
import {
  _resetDispatcherUsageForTesting,
  getDispatcherUsageSplit,
  startDispatcherUsage,
} from './dispatcher-usage';
import {
  getControllerHelperDir,
  getControllerHelperWorktreePath,
  getDispatcherHelpersPath,
  getDispatcherPath,
  isDispatcherHelpersPath,
} from './dispatcher-paths';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../clubhouse-mcp/orchestration-gate';

const CONTROLLER_ID = 'controller_1';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@clubhouse.local');
  git(dir, 'config', 'user.name', 'Clubhouse Test');
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'initial');
}

function seedController(): void {
  const dir = getDispatcherPath();
  fs.mkdirSync(path.join(dir, '.clubhouse'), { recursive: true });
  const controller: DurableAgentConfig = {
    id: CONTROLLER_ID,
    name: 'Dispatcher',
    color: 'indigo',
    createdAt: '2026-12-01T00:00:00.000Z',
    orchestrator: 'claude-code',
  };
  fs.writeFileSync(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify([controller], null, 2));
}

let tmpRoot: string;
let repoDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-ctrl-helpers-'));
  state.baseDir = path.join(tmpRoot, '.clubhouse-dev');
  state.userData = path.join(tmpRoot, 'userData');
  fs.mkdirSync(state.baseDir, { recursive: true });
  fs.mkdirSync(state.userData, { recursive: true });
  repoDir = path.join(tmpRoot, 'target-repo');
  initGitRepo(repoDir);
  state.projects = [{ id: 'proj_target', name: 'target-repo', path: repoDir }];
  seedController();
  clearAgentConfigCache();
  clearHelperIndexCache();
  resetAllSettingsStoresForTests();
  _resetOrchestrationGateForTesting();
  _resetHelperRoutingForTesting();
  _resetDispatcherUsageForTesting();
  _resetUsageAttributionForTesting();
  stopAppEventSources();
  resetAppEventBus();
  removeAllChatEventListeners();
});

afterEach(async () => {
  stopAppEventSources();
  resetAppEventBus();
  removeAllChatEventListeners();
  _resetDispatcherUsageForTesting();
  _resetUsageAttributionForTesting();
  _resetOrchestrationGateForTesting();
  _resetHelperRoutingForTesting();
  resetAllSettingsStoresForTests();
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  clearHelperIndexCache();
  removeTestTempDirSync(tmpRoot);
});

describe('Dispatcher controller helper isolated store & worktrees (#4749 PR 1)', () => {
  it('stores non-project controller helpers in <baseDir>/dispatcher-helpers/ with scratch dir and never writes to dispatcher or project agents.json', async () => {
    const storePath = getDispatcherHelpersPath();
    expect(storePath).toBe(path.join(state.baseDir, 'dispatcher-helpers'));
    expect(isDispatcherHelpersPath(storePath)).toBe(true);

    const handle = await beginDurableCreation(storePath, {
      name: 'triage-notes',
      color: 'cyan',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
    });
    const ready = await handle.done;
    await flushAllAgentConfigs();

    expect(ready.controllerHelper).toBe(true);
    expect(ready.targetProjectPath).toBeUndefined();
    expect(ready.branch).toBeUndefined();
    expect(ready.worktreePath).toBe(getControllerHelperDir(ready.id));
    expect(fs.existsSync(ready.worktreePath!)).toBe(true);
    expect(fs.existsSync(path.join(ready.worktreePath!, '.git'))).toBe(false);

    // Record is ONLY in <baseDir>/dispatcher-helpers/.clubhouse/agents.json
    const storeRecords = JSON.parse(fs.readFileSync(path.join(storePath, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
    expect(storeRecords.map((r) => r.id)).toEqual([ready.id]);

    // Dispatcher agents[0] stays strictly the controller
    const dispatcherRecords = JSON.parse(fs.readFileSync(path.join(getDispatcherPath(), '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
    expect(dispatcherRecords.map((r) => r.id)).toEqual([CONTROLLER_ID]);

    // Target project agents.json was never created or written
    expect(fs.existsSync(path.join(repoDir, '.clubhouse', 'agents.json'))).toBe(false);
    expect(await listDurable(repoDir)).toEqual([]);

    // Dispose checks succeed cleanly on a non-git scratch dir and disposal removes the scratch dir
    const checks = await getDisposeChecks(storePath, ready.id);
    expect(checks).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    const disposed = await disposeHelper(storePath, ready.id, { expectedParentId: CONTROLLER_ID });
    expect(disposed.ok).toBe(true);
    expect(fs.existsSync(ready.worktreePath!)).toBe(false);
  });

  it('creates project-targeted controller helpers with a git worktree under <baseDir>/dispatcher-helpers/<helperId>/worktree and record in the isolated store', async () => {
    const storePath = getDispatcherHelpersPath();
    const handle = await beginDurableCreation(storePath, {
      name: 'repo-audit',
      color: 'emerald',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
      targetProjectPath: repoDir,
    });
    const ready = await handle.done;
    await flushAllAgentConfigs();

    expect(ready.controllerHelper).toBe(true);
    expect(ready.targetProjectPath).toBe(repoDir);
    expect(ready.worktreePath).toBe(getControllerHelperWorktreePath(ready.id));
    expect(ready.branch).toBe('repo-audit/standby');
    expect(fs.existsSync(path.join(ready.worktreePath!, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(ready.worktreePath!, '.git'))).toBe(true);

    // Record is NEVER written to target project or dispatcher agents.json
    expect(fs.existsSync(path.join(repoDir, '.clubhouse', 'agents.json'))).toBe(false);
    const dispatcherRecords = JSON.parse(fs.readFileSync(path.join(getDispatcherPath(), '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
    expect(dispatcherRecords.map((r) => r.id)).toEqual([CONTROLLER_ID]);

    // Git worktree check and disposal remove worktree + branch from target repo and clean enclosing dir
    const checks = await getDisposeChecks(storePath, ready.id);
    expect(checks.error).toBeUndefined();
    expect(checks.dirty).toBe(0);
    const disposed = await disposeHelper(storePath, ready.id, { expectedParentId: CONTROLLER_ID });
    expect(disposed.ok).toBe(true);
    expect(fs.existsSync(getControllerHelperDir(ready.id))).toBe(false);
    expect(git(repoDir, 'branch', '--list', 'repo-audit/standby')).toBe('');
  });

  it('keeps the folder around a controller helper worktree when something else is in it', async () => {
    const storePath = getDispatcherHelpersPath();
    const handle = await beginDurableCreation(storePath, {
      name: 'repo-audit', color: 'emerald', parentAgentId: CONTROLLER_ID, parentProjectPath: getDispatcherPath(),
      disposable: true, controllerHelper: true, targetProjectPath: repoDir,
    });
    const ready = await handle.done;
    await flushAllAgentConfigs();
    const other = path.join(getControllerHelperDir(ready.id), 'other', 'work.txt');
    fs.mkdirSync(path.dirname(other));
    fs.writeFileSync(other, 'mine\n');

    expect((await disposeHelper(storePath, ready.id, { expectedParentId: CONTROLLER_ID })).ok).toBe(true);
    expect(fs.existsSync(ready.worktreePath!)).toBe(false);
    expect(fs.readFileSync(other, 'utf-8')).toBe('mine\n');
  });

  it('names a controller helper\'s left Git record in a way that works in the target project', async () => {
    const storePath = getDispatcherHelpersPath();
    const handle = await beginDurableCreation(storePath, {
      name: 'repo-audit', color: 'emerald', parentAgentId: CONTROLLER_ID, parentProjectPath: getDispatcherPath(),
      disposable: true, controllerHelper: true, targetProjectPath: repoDir,
    });
    const ready = await handle.done;
    await flushAllAgentConfigs();
    git(ready.worktreePath!, 'bisect', 'start');

    const { ok, folderNote } = await disposeHelper(storePath, ready.id, { expectedParentId: CONTROLLER_ID, force: true });

    expect(ok).toBe(true);
    expect(git(repoDir, 'worktree', 'list', '--porcelain')).toContain('locked');
    for (const [, command] of folderNote!.matchAll(/"git ([^"]+)"/g)) git(repoDir, ...command.split(' '));
    expect(git(repoDir, 'worktree', 'list', '--porcelain')).not.toContain('locked');
  });

  it('refuses writing a controller helper into dispatcher/.clubhouse/agents.json or a project store', async () => {
    await expect(beginDurableCreation(getDispatcherPath(), {
      name: 'bad-place',
      color: 'rose',
      parentAgentId: CONTROLLER_ID,
      disposable: true,
      controllerHelper: true,
    })).rejects.toThrow(/dispatcher-helpers/i);

    await expect(beginDurableCreation(repoDir, {
      name: 'bad-project',
      color: 'rose',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
    })).rejects.toThrow(/dispatcher-helpers/i);
  });
});

describe('helper-index indexes controller-helper store with controllerHelper: true (#4749 PR 1)', () => {
  it('lists controller helpers with controllerHelper: true while keeping project orchestrator listings isolated', async () => {
    const storePath = getDispatcherHelpersPath();
    const h1 = await (await beginDurableCreation(storePath, {
      name: 'scout',
      color: 'cyan',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
    })).done;
    const h2 = await (await beginDurableCreation(storePath, {
      name: 'repo-check',
      color: 'amber',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
      targetProjectPath: repoDir,
    })).done;

    const entries = await listHelpersEverywhere(getDispatcherPath(), CONTROLLER_ID);
    expect(entries.map((e) => ({ id: e.config.id, controllerHelper: e.controllerHelper, projectPath: e.projectPath }))).toEqual([
      { id: h1.id, controllerHelper: true, projectPath: storePath },
      { id: h2.id, controllerHelper: true, projectPath: storePath },
    ]);

    // Regular project agent lists never see them
    expect(await listDurable(repoDir)).toEqual([]);
    expect(await listHelpersEverywhere(repoDir, 'some-project-orch')).toEqual([]);
  });
});

describe('app-event-sources, core:usage, and dispatcher-usage for controller helpers (#4749 PR 1)', () => {
  it('emits normal app-event-bus events, core:usage attribution (role helper, parentAgentId controller), and rolls turns into Dispatcher background usage', async () => {
    const events: AppEvent[] = [];
    const usageLines: Array<{ msg: string; meta: Record<string, unknown> }> = [];
    await startAppEventSources();
    onAppEvent((e) => events.push(e));
    startDispatcherUsage();
    startUsageAttributionLog({ agentInfo: usageAgentInfo });

    const storePath = getDispatcherHelpersPath();
    const helper = await (await beginDurableCreation(storePath, {
      name: 'observer',
      color: 'teal',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
      targetProjectPath: repoDir,
    })).done;
    await settleAgentDiffs();

    expect(knownAgent(helper.id)).toMatchObject({
      projectPath: storePath,
      name: 'observer',
      parentAgentId: CONTROLLER_ID,
      controllerHelper: true,
      targetProjectPath: repoDir,
    });
    expect(events.some((e) => e.type === 'agent.created' && e.agentId === helper.id && e.parentAgentId === CONTROLLER_ID)).toBe(true);

    // Completing a turn emits helper.finished on the app event bus
    publishAppEvent({ type: 'turn.ended', agentId: helper.id, via: 'chat', outcome: 'completed' });
    expect(events.some((e) => e.type === 'helper.finished' && e.agentId === helper.id && e.parentAgentId === CONTROLLER_ID)).toBe(true);

    // core:usage logs role: 'helper' and parentAgentId: controllerId
    const { appLog } = await import('../log-service');
    vi.mocked(appLog).mockImplementation((ns, _level, msg, opts) => {
      if (ns === 'core:usage') usageLines.push({ msg, meta: (opts?.meta ?? {}) as Record<string, unknown> });
    });

    const now = Date.now();
    const emit = (type: string, data: unknown, turnId?: string) => {
      publishChatEvent({ v: 1, agentId: helper.id, sessionId: 'sess-1', seq: 1, ts: now, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
    };
    emit('session_started', { driver: 'claude-sdk', provider: 'claude-code', model: 'haiku' });
    emit('turn_started', { trigger: 'immediate' }, 't1');
    emit('usage', { scope: 'turn', tokens: { input: 250, output: 40 }, costUsd: 0.004 }, 't1');
    emit('turn_ended', { stopReason: 'end_turn' }, 't1');

    const turnLog = usageLines.find((l) => l.msg === 'Usage turn');
    expect(turnLog?.meta).toMatchObject({
      agentId: helper.id,
      role: 'helper',
      parentAgentId: CONTROLLER_ID,
      projectId: 'proj_target',
    });

    // dispatcher-usage rolls controller helper turns directly into background usage (never conversations)
    const split = getDispatcherUsageSplit();
    expect(split.background).toMatchObject({ turns: 1, input: 250, output: 40, costUsd: 0.004 });
    expect(split.conversations.turns).toBe(0);

    // Unrelated project helper is NOT rolled into Dispatcher usage
    publishChatEvent({ v: 1, agentId: 'unrelated_helper', sessionId: 's2', seq: 1, ts: now, type: 'session_started', data: { driver: 'claude-sdk', provider: 'claude-code', model: 'haiku' } } as unknown as ChatEvent);
    publishChatEvent({ v: 1, agentId: 'unrelated_helper', sessionId: 's2', seq: 2, ts: now, type: 'turn_started', data: { trigger: 'immediate' }, turnId: 'u1' } as unknown as ChatEvent);
    publishChatEvent({ v: 1, agentId: 'unrelated_helper', sessionId: 's2', seq: 3, ts: now, type: 'turn_ended', data: { stopReason: 'end_turn', usage: { input: 999 } }, turnId: 'u1' } as unknown as ChatEvent);
    expect(getDispatcherUsageSplit().background.turns).toBe(1);
    expect(getDispatcherUsageSplit().conversations.turns).toBe(0);

    // Disposing publishes agent.deleted
    await disposeHelper(storePath, helper.id, { expectedParentId: CONTROLLER_ID });
    await settleAgentDiffs();
    expect(events.some((e) => e.type === 'agent.deleted' && e.agentId === helper.id)).toBe(true);
  });
});

describe('controller-helper concurrency cap app setting (#4749 PR 1)', () => {
  it('defaults sensibly, validates writes, and never overwrites a saved value during unrelated saves', async () => {
    expect(DEFAULT_CONTROLLER_HELPER_CAP).toBeGreaterThanOrEqual(1);
    expect(getControllerHelperCap()).toBe(DEFAULT_CONTROLLER_HELPER_CAP);
    expect(getSettings()).toEqual({ globalHelperCap: 20 });

    await saveSettings({ globalHelperCap: 20, controllerHelperCap: 3 });
    expect(getControllerHelperCap()).toBe(3);

    // Unrelated saves preserve the saved controllerHelperCap
    await saveSettings({ globalHelperCap: 12 });
    await saveAutoHelpers(true);
    await saveCopilotAuto(false);
    await savePresets({});
    resetAllSettingsStoresForTests();
    expect(getControllerHelperCap()).toBe(3);
    expect(getGlobalHelperCap()).toBe(12);

    // Invalid caps are rejected without changing disk
    await expect(saveSettings({ globalHelperCap: 12, controllerHelperCap: 0 })).rejects.toThrow(/controllerHelperCap/);
    await expect(saveSettings({ globalHelperCap: 12, controllerHelperCap: 1.5 })).rejects.toThrow(/controllerHelperCap/);
    await expect(saveSettings({ globalHelperCap: 12, controllerHelperCap: 101 })).rejects.toThrow(/controllerHelperCap/);
    expect(getControllerHelperCap()).toBe(3);
  });

  it('enforces the controller cap separately from project orchestrator caps, returning a clear refusal without stopping active helpers', async () => {
    expect(checkControllerHelperLimit({ helperCount: 2, controllerCap: 3 })).toMatchObject({ ok: true });
    const refused = checkControllerHelperLimit({ helperCount: 3, controllerCap: 3 });
    expect(refused).toMatchObject({ ok: false, reason: 'controller-cap' });
    if (refused.ok === false) expect(refused.message).toMatch(/3 of 3/);

    await saveSettings({ globalHelperCap: 10, controllerHelperCap: 1 });
    setOrchestrationEnabled(CONTROLLER_ID, true, { crossProject: true, control: 'hands-off' });

    // Under cap before creating
    expect(await checkControllerHelperLimitFor(CONTROLLER_ID)).toMatchObject({ ok: true, helperCount: 0, maxHelpers: 1 });

    // Create 1 active controller helper -> hits cap of 1
    const storePath = getDispatcherHelpersPath();
    const first = await (await beginDurableCreation(storePath, {
      name: 'active-one',
      color: 'indigo',
      parentAgentId: CONTROLLER_ID,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
    })).done;

    const over = await checkHelperLimitFor(getDispatcherPath(), CONTROLLER_ID);
    expect(over).toMatchObject({ ok: false, reason: 'controller-cap', helperCount: 1, maxHelpers: 1 });

    // Active helper is untouched and not stopped or disposed
    const stillThere = await listHelpersEverywhere(getDispatcherPath(), CONTROLLER_ID);
    expect(stillThere.map((h) => h.config.id)).toEqual([first.id]);
  });
});

describe('controller-helper Auto routing policy (#4749 PR 1)', () => {
  it('replaces dispatcher_locked for controller helpers while keeping dispatcher chat locked', async () => {
    // App Auto off by default
    expect(await readHelperAuto({ dispatcherController: true })).toMatchObject({
      effective: false,
      source: 'default',
      reason: 'not_enabled',
    });

    await saveAutoHelpers(true);
    // Controller Auto enabled when app Auto is on (overrides dispatcher_locked)
    expect(await readHelperAuto({ dispatcher: true, dispatcherController: true })).toMatchObject({
      effective: true,
      source: 'app',
      scopes: { app: { value: true, editable: true }, agent: { value: null, editable: false } },
    });

    // Respects target project helperAuto: 'off'
    const optOutRepo = path.join(tmpRoot, 'auto-off-repo');
    expect(await readHelperAuto({ dispatcherController: true, projectPath: optOutRepo })).toMatchObject({
      effective: false,
      source: 'project',
      reason: 'project_off',
    });

    // Visible Dispatcher chat / mobile contract stays dispatcher_locked
    expect(await readHelperAuto({ dispatcher: true })).toMatchObject({
      effective: false,
      source: 'dispatcher_locked',
      reason: 'dispatcher_locked',
    });
  });

  it('supports provider "auto" + difficulty (easy/medium/hard) and resolveAutoLevel minimum/maximum for controller helpers', async () => {
    await saveAutoHelpers(true);
    await savePresets({
      'claude-code': {
        minimum: { model: 'haiku', effort: null },
        maximum: { model: 'opus', effort: 'max' },
      },
      'codex-cli': {
        minimum: { model: 'gpt-6-luna', effort: null },
        maximum: { model: 'gpt-6.1-sol', effort: 'xhigh' },
      },
    });

    // 1. provider "auto" + difficulty
    const easyPlan = await planControllerHelperStart({
      cli: 'auto',
      difficulty: 'medium',
      orchestratorCli: 'claude-code',
    });
    expect(easyPlan.ok).toBe(true);
    if (!easyPlan.ok || !easyPlan.plan) throw new Error('expected Auto plan');
    const decided = decideAutoPlan(easyPlan.plan, {});
    expect(decided.ok).toBe(true);
    if (decided.ok && decided.plan) {
      expect(decided.plan.routing.mode).toBe('auto');
      expect(decided.plan.routing.resolved.difficulty).toBe('medium');
    }

    // 2. resolveAutoLevel minimum & maximum on named provider
    const minNamed = await planControllerHelperStart({
      cli: 'claude-code',
      autoLevel: 'minimum',
    });
    expect(minNamed.ok).toBe(true);
    if (minNamed.ok && minNamed.plan) {
      expect(minNamed.plan.provider).toBe('claude-code');
      expect(minNamed.plan.model).toBe('haiku');
      expect(minNamed.plan.effort).toBeUndefined();
    }

    const maxNamed = await planControllerHelperStart({
      cli: 'claude-code',
      autoLevel: 'maximum',
    });
    expect(maxNamed.ok).toBe(true);
    if (maxNamed.ok && maxNamed.plan) {
      expect(maxNamed.plan.provider).toBe('claude-code');
      expect(maxNamed.plan.model).toBe('opus');
      expect(maxNamed.plan.effort).toBe('max');
    }

    // 3. provider "auto" with internal Clubhouse level minimum/maximum resolves through resolveAutoLevel
    const minAuto = await planControllerHelperStart({
      cli: 'auto',
      autoLevel: 'minimum',
    });
    expect(minAuto.ok).toBe(true);
    if (!minAuto.ok || !minAuto.plan) throw new Error('expected minimum Auto plan');
    const decidedMin = decideAutoPlan(minAuto.plan, {});
    expect(decidedMin.ok).toBe(true);
    if (decidedMin.ok && decidedMin.plan) {
      const expected = await resolveAutoLevel(decidedMin.plan.provider!, 'minimum');
      expect(expected.ok).toBe(true);
      if (expected.ok) {
        expect(decidedMin.plan.model).toBe(expected.model);
        expect(decidedMin.plan.effort ?? null).toBe(expected.effort);
      }
    }
  });
});
