/**
 * A project that can't be read for a moment must not look like its agents were
 * deleted (#4350). Real files in a temp folder, the real agent config reads and
 * a real Actions engine; the watcher is a fake, so the backstop check finds
 * every change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const disk = vi.hoisted(() => ({ projects: [] as string[], denied: '', held: undefined as Promise<void> | undefined }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const watch = vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() }));
  return { ...actual, default: { ...actual, watch }, watch };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  /** Refuse reads under `disk.denied`, as a folder without permission does. */
  const guard = <F extends (...args: never[]) => Promise<unknown>>(real: F): F => (async (...args: Parameters<F>) => {
    if (disk.denied && String(args[0]).startsWith(disk.denied)) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return real(...args);
  }) as unknown as F;
  const stat = guard(actual.stat);
  /** The next look waits for `disk.held`, to leave a read under way across what a test does next. */
  const heldStat = (async (...args: Parameters<typeof stat>) => {
    const held = disk.held;
    disk.held = undefined;
    await held;
    return stat(...args);
  }) as typeof stat;
  const patched = { readFile: guard(actual.readFile), stat: heldStat, access: guard(actual.access) };
  return { ...actual, ...patched, default: { ...actual, ...patched } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => disk.projects.map((p, i) => ({ id: `p${i + 1}`, path: p }))) }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ applyAgentDefaults: vi.fn(), readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
vi.mock('./free-agent-settings', async (original) => ({ ...await original<typeof import('./free-agent-settings')>(), agentAccess: () => 'ask' }));

import type { Action, ActionOwner, ActionStep } from '../../shared/actions';
import {
  AGENTS_FILE_CHECK_INTERVAL_MS, clearAgentConfigCache, flushAgentConfig, renameDurable, settleAgentsFileChecksForTests,
} from './agent-config';
import { onAppEvent, publishAppEvent, resetAppEventBus, type AppEvent } from './app-event-bus';
import { diffProjectAgents, knownAgent, settleAgentDiffsForTests, startAppEventSources, stopAppEventSources } from './app-event-sources';
import { appLog } from './log-service';
import { ActionsEngine, type EngineState } from './actions/engine';

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', ...extra });

let root = '';
let project = '';
let agentsFile = '';
let events: AppEvent[] = [];

const save = (rows: unknown[], file = agentsFile) => fs.writeFileSync(file, JSON.stringify(rows, null, 2));
const lifecycle = () => events.flatMap((e) => (e.type === 'agent.created' || e.type === 'agent.deleted' ? [`${e.type} ${e.agentId}`] : []));

/** Run the 5 second backstop and everything it sets off. */
async function check(): Promise<void> {
  await settleAgentsFileChecksForTests();
  vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
  await settleAgentsFileChecksForTests();
  await settleAgentDiffsForTests();
  // For a change the backstop had already seen, which queues nothing.
  await diffProjectAgents(project);
}

/** An Actions engine fed by the bus, with Actions that name and belong to the agents. */
function actions() {
  let saved: Action[] = [];
  let state: EngineState = { nextAt: {}, waits: [] };
  let n = 0;
  const engine = new ActionsEngine({
    clock: { now: () => Date.now(), setTimeout: () => 0, clearTimeout: () => undefined },
    storage: { load: () => ({ actions: saved, state }), saveActions: (a) => { saved = a; }, saveState: (s) => { state = s; } },
    history: { put: () => undefined, list: () => [] },
    facts: {
      agentExists: (id) => !!knownAgent(id), isRunning: () => false, agentName: (id) => knownAgent(id)?.name,
      agentProjectId: () => 'p1', isQuickAgent: () => false, projectName: () => 'web', projectIdForPath: () => 'p1',
      repoOwner: () => ({ projectId: 'p1' }), dispatcherAgentId: () => undefined, isDispatcherOwnedAgent: () => false,
    },
    steps: { run: async (step) => ({ kind: step.kind, outcome: 'done', detail: 'ok' }) },
    rights: { checkStep: () => null, checkSource: () => null, maxActions: () => null },
    hooks: {},
    newId: () => String(++n),
  });
  engine.start();
  onAppEvent((event) => engine.handleEvent(event));
  const schedule = { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' } as const;
  const make = (step: ActionStep, owner: ActionOwner) => engine.create({ trigger: schedule, steps: [step] }, owner).id;
  const ids = {
    targets: make({ kind: 'wake', agentId: 'lead' }, { kind: 'user' }),
    owned: make({ kind: 'notify', text: 'hi' }, { kind: 'agent', agentId: 'lead' }),
    helperOwned: make({ kind: 'notify', text: 'hi' }, { kind: 'agent', agentId: 'helper', helper: true }),
  };
  const untouched = () => {
    expect(engine.get(ids.targets)).toMatchObject({ enabled: true });
    expect(engine.get(ids.owned)).toMatchObject({ enabled: true });
    expect(engine.get(ids.helperOwned)).toMatchObject({ enabled: true });
  };
  return { engine, ids, untouched, saved: () => JSON.stringify(saved) };
}

async function start() {
  await startAppEventSources();
  onAppEvent((e) => events.push(e));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-unreadable-'));
  project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  agentsFile = path.join(project, '.clubhouse', 'agents.json');
  save([row('lead'), row('helper', { parentAgentId: 'lead' })]);
  disk.projects = [project];
  disk.denied = '';
  disk.held = undefined;
  events = [];
  vi.mocked(appLog).mockClear();
});

afterEach(async () => {
  await settleAgentDiffsForTests();
  await settleAgentsFileChecksForTests();
  stopAppEventSources();
  resetAppEventBus();
  clearAgentConfigCache();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

const warnings = () => vi.mocked(appLog).mock.calls.filter(([namespace, level]) => namespace === 'core:app-events' && level === 'warn');

describe('agents that can’t be read for a moment (#4350)', () => {
  it.each(['project folder', '.clubhouse folder', 'agents file'] as const)('keeps agents and Actions while the %s is missing', async (what) => {
    await start();
    const a = actions();
    const before = a.saved();
    const target = { 'project folder': project, '.clubhouse folder': path.join(project, '.clubhouse'), 'agents file': agentsFile }[what];
    fs.renameSync(target, path.join(root, 'away'));

    await check();
    await check();
    expect(lifecycle()).toEqual([]);
    expect(knownAgent('lead')).toMatchObject({ name: 'lead' });
    a.untouched();
    expect(a.saved()).toBe(before);
    expect(warnings()).toHaveLength(1);

    fs.renameSync(path.join(root, 'away'), target);
    await check();
    expect(lifecycle()).toEqual([]);
    a.untouched();
  });

  it('keeps agents and Actions while reads are refused', async () => {
    await start();
    const a = actions();
    disk.denied = project;
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual([]);
    a.untouched();

    // Only the files refused: the folder itself can be looked at.
    disk.denied = path.join(project, '.clubhouse');
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual([]);
    a.untouched();

    disk.denied = '';
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual([]);
  });

  it('does not take an older backup, or a primary with unusable rows, as a deletion', async () => {
    save([row('lead')], `${agentsFile}.bak`);
    await start();
    const a = actions();
    fs.writeFileSync(agentsFile, '[{ half written');
    await check();
    expect(lifecycle()).toEqual([]);
    a.untouched();

    save([row('lead'), { name: 'helper, with its id lost' }]);
    await check();
    expect(lifecycle()).toEqual([]);
    a.untouched();
  });

  it('does not take an empty list loaded while the folder was away as a deletion', async () => {
    await start();
    const a = actions();
    fs.renameSync(project, path.join(root, 'away'));
    // A mutating call loads, and caches, the missing file as an empty list.
    await renameDurable(project, 'nobody', 'x');
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual([]);
    a.untouched();
  });

  it.each(['nothing', 'only the backup'] as const)('takes the first complete read as the baseline after starting with %s readable', async (readable) => {
    if (readable === 'nothing') fs.renameSync(project, path.join(root, 'away'));
    else {
      save([row('lead')], `${agentsFile}.bak`);
      fs.writeFileSync(agentsFile, '{ corrupt');
    }
    await start();
    expect(!!knownAgent('lead')).toBe(readable === 'only the backup');
    await diffProjectAgents(project);
    if (readable === 'nothing') fs.renameSync(path.join(root, 'away'), project);
    else save([row('helper')]);
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual([]);
    expect(knownAgent('helper')).toBeDefined();
    expect(!!knownAgent('lead')).toBe(readable === 'nothing');
  });
});

/** Start a diff and hold it at its first look, until the returned function is called. */
function holdDiff(): () => Promise<void> {
  let release = () => {};
  disk.held = new Promise<void>((resolve) => { release = resolve; });
  const diff = diffProjectAgents(project);
  return async () => { release(); await diff; await settleAgentsFileChecksForTests(); };
}

describe('a read still under way when its project is let go (#4649)', () => {
  it('logs and keeps nothing once the sources have stopped', async () => {
    await start();
    await settleAgentsFileChecksForTests();
    const finish = holdDiff();
    await vi.waitFor(() => expect(disk.held).toBeUndefined());
    stopAppEventSources();
    fs.renameSync(project, path.join(root, 'away'));
    vi.mocked(appLog).mockClear();
    await finish();
    expect(warnings()).toEqual([]);
    expect(knownAgent('lead')).toBeUndefined();
  });

  it('does not bring back the agents of a removed project', async () => {
    await start();
    await settleAgentsFileChecksForTests();
    const finish = holdDiff();
    await vi.waitFor(() => expect(disk.held).toBeUndefined());
    publishAppEvent({ type: 'project.removed', projectId: 'p1', projectPath: project });
    await finish();
    expect(knownAgent('lead')).toBeUndefined();
    expect(lifecycle()).toEqual([]);
  });
});

describe('real deletions (#4350)', () => {
  it('publishes an agent removed from a readable agents file once, and applies it to Actions', async () => {
    await start();
    const a = actions();
    save([row('helper', { parentAgentId: 'lead' })]);
    await check();
    await check();
    expect(lifecycle()).toEqual(['agent.deleted lead']);
    expect(a.engine.get(a.ids.targets)).toMatchObject({ enabled: false, offReason: 'Turned off: lead was deleted' });
    expect(a.engine.get(a.ids.owned)).toMatchObject({ enabled: false });
    expect(a.engine.get(a.ids.helperOwned)).toMatchObject({ enabled: true });
  });

  it('publishes the last agents removed, from the file or from the cache of an in-app write', async () => {
    await start();
    save([]);
    await check();
    expect(lifecycle()).toEqual(['agent.deleted lead', 'agent.deleted helper']);

    events = [];
    save([row('lead')]);
    await check();
    // Loads the cache; the diff then reads from it.
    await renameDurable(project, 'lead', 'renamed');
    await flushAgentConfig(project);
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual(['agent.created lead']);
  });

  it('reports the first agent of a project that has no agents file yet', async () => {
    fs.rmSync(agentsFile);
    await start();
    save([row('lead')]);
    await diffProjectAgents(project);
    expect(lifecycle()).toEqual(['agent.created lead']);
  });
});
