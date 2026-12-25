/**
 * The Dispatcher's controls over connected orchestrators (#2661), end to end
 * through the tool registry, the real binding manager and persisted bindings,
 * and a real store and audit file in a temp folder. Only the agents, projects and
 * policies are faked. A restart is simulated by forgetting everything in memory.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach as rawBeforeEach, describe, expect, it as rawIt, vi } from 'vitest';
import { FixtureWork, ownedRegistration } from '../../../test/dispatcher-work-owner';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('./clubhouse-mcp/mcp-call-gate', async (original) => ({ ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import type { DurableAgentConfig } from '../../shared/types';

const state = vi.hoisted(() => ({
  base: '',
  projects: [] as Array<{ id: string; name: string; path: string }>,
  agents: new Map<string, unknown[]>(),
  /** Stored policy fields by agent id, resolved over connected-orchestrator defaults. */
  policies: new Map<string, Record<string, unknown>>(),
  dispatcherOn: true,
  resolveConnectionTargets: false,
  globalCap: 20,
  helpers: new Map<string, unknown[]>(),
  unreadable: new Set<string>(),
  /** Runs just before a policy write's precondition: a user change arriving in the gap. */
  beforeWrite: null as null | (() => void),
  /** Which file writes fail, by the temp file's path. */
  failWrite: null as null | ((file: string) => boolean),
  /** Which file reads fail. */
  failRead: null as null | ((file: string) => boolean),
  /** Runs once after the next successful rename into place. */
  afterRename: null as null | (() => void),
  /** Test-owned gate before a selected removal; ordinary calls delegate unchanged. */
  beforeRemove: null as null | ((file: string) => Promise<void>),
  /** Optional override for setOrchestrationPolicy outcome or thrown error. */
  policyOverride: null as null | (() => Promise<Record<string, unknown>>),
  kept: 0,
  dispatcherListeners: new Set<() => void>(),
  agentListeners: new Set<(p: string) => void>(),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const failed = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (state.failWrite?.(String(args[0]))) throw failed('ENOSPC');
      return actual.writeFile(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (state.failWrite?.(String(args[0]))) throw failed('ENOSPC');
      return actual.open(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (state.failRead?.(String(args[0]))) throw failed('EACCES');
      return actual.readFile(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (state.beforeRemove) await state.beforeRemove(String(args[0]));
      return actual.rm(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await actual.rename(...args);
      const after = state.afterRename;
      state.afterRename = null;
      after?.();
    },
  };
});
// The connection store (#3215) lives in this test's folder too.
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.base || os.tmpdir() } }));
// The local telemetry record (#2920), in this test's folder: what list_orchestrator_controls reads back.
const record = vi.hoisted(() => ({ salt: Buffer.alloc(32, 7), recorder: null as { flush(): Promise<void>; stop(): Promise<void> } | null }));
vi.mock('../telemetry/local-control', async () => {
  const reader = await vi.importActual<typeof import('../telemetry/local-record-reader')>('../telemetry/local-record-reader');
  return {
    localRecordSalt: () => record.salt,
    readLocalEvents: async (name: Parameters<typeof reader.readRecordedEvents>[1], limit: number) => {
      await record.recorder?.flush();
      return reader.readRecordedEvents(path.join(state.base, 'telemetry-record'), name, limit);
    },
  };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.base }));
vi.mock('./project-store', () => ({
  list: vi.fn(async () => [...state.projects]),
  peekProjects: vi.fn(async () => state.resolveConnectionTargets ? [...state.projects] : []),
  peekProjectsChecked: vi.fn(async () => ({ projects: [...state.projects], readable: true })),
  onProjectsChanged: vi.fn((): (() => void) => (): undefined => undefined),
}));
vi.mock('./fs-utils', () => ({ pathExists: vi.fn(async () => true) }));
vi.mock('./agent-config', () => ({
  listDurable: vi.fn(async (p: string) => {
    if (state.unreadable.has(p)) throw new Error('EACCES');
    return state.agents.get(p) ?? [];
  }),
  peekDurableConfigs: vi.fn(async (p: string) => state.resolveConnectionTargets ? (state.agents.get(p) as Array<{ id: string }> | undefined)?.map((agent) => ({ ...agent, orchestration: state.policies.get(agent.id) })) ?? [] : []),
  peekDurableConfigsChecked: vi.fn(async (p: string) => ({
    agents: (state.agents.get(p) as Array<{ id: string }> | undefined)?.map((agent) => ({
      ...agent, orchestration: state.policies.get(agent.id),
    })) ?? [],
    readable: !state.unreadable.has(p),
  })),
  onAgentConfigChanged: vi.fn((listener: (p: string) => void) => {
    state.agentListeners.add(listener);
    return () => state.agentListeners.delete(listener);
  }),
}));
vi.mock('./helper-index', () => ({
  listHelpersEverywhere: vi.fn(async (_p: string, id: string) => state.helpers.get(id) ?? []),
}));
vi.mock('./orchestration-settings', () => ({
  getAutoHelpers: vi.fn(() => false), getGlobalHelperCap: () => state.globalCap }));
vi.mock('./orchestration-policy', () => {
  const resolve = (id: string) => {
    const stored = state.policies.get(id) ?? {};
    const policy = {
      orchestrate: stored.orchestrate ?? true,
      connectToDispatcher: stored.connectToDispatcher ?? true,
      crossProjectHelpers: stored.crossProjectHelpers ?? false,
      maxHelpers: stored.maxHelpers ?? 5,
      sources: { crossProjectHelpers: stored.crossProjectHelpers === undefined ? 'default' : 'agent', maxHelpers: stored.maxHelpers === undefined ? 'default' : 'agent' },
    };
    return policy;
  };
  return {
    resolveOrchestrationPolicies: vi.fn(async (_p: string, agents: Array<{ id: string }>) => new Map(agents.map((a) => [a.id, resolve(a.id)]))),
    getHelperSummary: vi.fn(async (_p: string, id: string) => ({ hasHelpers: false, helperIds: (state.helpers.get(id) ?? []).map((_, i) => `h${i}`), projects: [] })),
    setOrchestrationPolicy: vi.fn(async (p: string, id: string, patch: Record<string, unknown>, options: { precondition?: (a: unknown, c: unknown) => void }) => {
      state.beforeWrite?.();
      const agent = (state.agents.get(p) as Array<{ id: string }>).find((a) => a.id === id);
      options.precondition?.(agent, resolve(id));
      if (state.policyOverride) {
        const override = state.policyOverride;
        state.policyOverride = null;
        return override();
      }
      state.policies.set(id, { ...state.policies.get(id), ...patch });
      return { ok: true, message: 'Saved', policy: resolve(id), ...(state.kept > 0 && { crossProjectHelpersKept: state.kept }) };
    }),
  };
});
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherEnabled: () => state.dispatcherOn,
  isDispatcherAgentId: (id: string) => id === 'dispatcher',
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher',
  isDispatcherPath: () => false,
  onDispatcherChanged: vi.fn((listener: () => void) => {
    state.dispatcherListeners.add(listener);
    return () => state.dispatcherListeners.delete(listener);
  }),
}));
vi.mock('./clubhouse-mcp/dispatcher-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('./clubhouse-mcp/dispatcher-gate')>(),
  isDispatcherAgent: (id: string) => id === 'dispatcher' && state.dispatcherOn,
}));

import { bindingManager } from './clubhouse-mcp/binding-manager';
import { callTool, getScopedToolList, _resetForTesting } from './clubhouse-mcp/tool-registry';
import { registerDispatcherControlTools } from './clubhouse-mcp/tools/dispatcher-control-tools';
import { registerConnectionTools } from './clubhouse-mcp/tools/connection-tools';
import { agentRegistry } from './agent-registry';
import { type AuditRow } from '../telemetry/dispatcher-telemetry';
import { captureAuditEvents, type AuditCapture } from '../telemetry/__test-utils__/audit-capture';
import {
  dispatcherConnectionSource,
  clearUserRemoval as actualClearUserRemoval,
  dispatcherConnectionsPath,
  dispatcherPendingRemovalsPath,
  isRemovalUnsaved as actualIsRemovalUnsaved,
  listDispatcherLinksForUser as actualListDispatcherLinksForUser,
  readDispatcherConnections as actualReadDispatcherConnections,
  watchDispatcherConnections,
  MAX_DISPATCHER_LINKS_PER_AGENT,
  _resetDispatcherConnectionsForTesting,
} from './dispatcher-connections';
import {
  connectOrchestrators as actualConnectOrchestrators,
  disconnectOrchestrators as actualDisconnectOrchestrators,
  listOrchestratorControls as actualListOrchestratorControls,
  setConnectionToolsForLink as actualSetConnectionToolsForLink,
  setOrchestratorHelpers as actualSetOrchestratorHelpers,
} from './dispatcher-controls';
import { getConnectionGuidance, previewConnectionGuidance, saveConnectionGuidance, startConnectionGuidance } from './connection-guidance';
import { getConnectionDirection, putConnectionDirection, removeConnectionDirections, setConnectionTools, connectionMigrationDone, _forgetConnectionMigrationForTesting } from './connection-grants-store';
import { DISPATCHER_LINK_DEFAULTS_MIGRATION, migrateDispatcherLinkTools } from './dispatcher-controls';
import {
  clearBindingRemovedByUser,
  markBindingRemovedByUser,
  rebuildPersistedBindings as actualRebuildPersistedBindings,
  registerPersistedBindingSource,
  _resetPersistedBindingSourcesForTesting,
  type PersistedBinding,
} from './persisted-bindings';

const P1 = path.join(path.sep, 'tmp', 'p1');
const P2 = path.join(path.sep, 'tmp', 'p2');

const agent = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id, name: `${id}-name`, color: 'teal', createdAt: '', ...extra,
} as DurableAgentConfig);

let stopWatching: (() => void) | null = null;
/** User wires the canvas source lists, as canvas storage would. */
let canvasWires: PersistedBinding[] = [];

/** One serial Vitest case; the old object survives timeout until its raw work ends. */
interface HarnessCase {
  work: FixtureWork;
  base?: string;
  epoch?: ReturnType<FixtureWork['epoch']>;
  watcherRejected: boolean;
  watcherError?: unknown;
  teardownComplete: boolean;
}
let currentCase: HarnessCase | undefined;

function fixture(): HarnessCase {
  if (!currentCase) throw new Error('Dispatcher fixture has not started');
  return currentCase;
}
function epochWork() {
  const epoch = fixture().epoch;
  if (!epoch) throw new Error('Dispatcher fixture has no epoch');
  return epoch.work;
}
function observeCase(promise: Promise<unknown>): void { fixture().work.roots.observe(promise); }

// Raw callback promises, including async waitFor predicates, outlive Vitest's
// timeout wrappers. Never put teardown/restart controllers in scopes they await.
const it = ownedRegistration(rawIt, 1, observeCase);
const beforeEach = ownedRegistration(rawBeforeEach, 0, observeCase);
const waitFor = ownedRegistration(vi.waitFor, 0, observeCase);
/**
 * How long a poll may wait for the store, the bindings or a timer to settle. A
 * passing poll returns on its first success, so this only bounds a failure. The
 * default 1s was too short for the saves behind these checks on a loaded hosted
 * Windows runner ('an end disposed: dropped for good' failed there).
 */
const SETTLE = { timeout: 10_000 };

/** Return the original operation promise; retain its complete store/audit tail. */
function ownOperation<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
  return function (this: unknown, ...args: A): Promise<R> {
    const work = epochWork(); // Capture before invocation, never after an await.
    return work.observe(operation.apply(this, args));
  };
}
const clearUserRemoval = ownOperation(actualClearUserRemoval);
const isRemovalUnsaved = ownOperation(actualIsRemovalUnsaved);
const listDispatcherLinksForUser = ownOperation(actualListDispatcherLinksForUser);
const readDispatcherConnections = ownOperation(actualReadDispatcherConnections);
const connectOrchestrators = ownOperation(actualConnectOrchestrators);
const disconnectOrchestrators = ownOperation(actualDisconnectOrchestrators);
const listOrchestratorControls = ownOperation(actualListOrchestratorControls);
const setConnectionToolsForLink = ownOperation(actualSetConnectionToolsForLink);
const setOrchestratorHelpers = ownOperation(actualSetOrchestratorHelpers);
const rebuildPersistedBindings = ownOperation(actualRebuildPersistedBindings);

function assertRetired(owner: HarnessCase): void {
  owner.work.assertSettled();
  if (owner.watcherRejected) throw owner.watcherError; // Including rejected undefined.
  if (!owner.teardownComplete) throw new Error('Previous Dispatcher fixture teardown is incomplete');
}

function startApp(): void {
  const owner = fixture();
  let stop: (() => void) | undefined;
  const epoch = owner.work.epoch(() => stop?.());
  owner.epoch = epoch;
  registerPersistedBindingSource({ id: 'canvas', collect: async () => canvasWires });
  registerPersistedBindingSource(dispatcherConnectionSource);
  stop = watchDispatcherConnections(
    () => epoch.work.observe(actualRebuildPersistedBindings()),
    (_kind, terminal) => {
      epoch.work.observe(terminal);
      // Public operation rejections may be expected by .rejects. A rejected full
      // watcher tail is unexpected: retain it explicitly, rather than hiding an
      // unhandled rejection by enabling the ownership observer.
      void terminal.then((): undefined => undefined, (error: unknown) => {
        owner.watcherRejected = true;
        owner.watcherError = error;
      });
      return undefined;
    },
  );
  stopWatching = stop;
}

/** Retire the old epoch before forgetting memory; case/setup roots stay outside it. */
async function restart(): Promise<void> {
  const owner = fixture();
  const resetAndStart = (): undefined => {
    for (const { agentId } of bindingManager.getAllBindings()) bindingManager.unbindAgent(agentId);
    _resetPersistedBindingSourcesForTesting();
    _resetDispatcherConnectionsForTesting();
    audit?.clear();
    startApp();
    return undefined;
  };
  if (owner.epoch) await owner.work.restart(owner.epoch, resetAndStart);
  else owner.work.start(resetAndStart);
  await rebuildPersistedBindings();
}

const text = (r: { content: Array<{ text?: string }> }) => r.content[0].text ?? '';
const call = ownOperation(async (name: string, args: Record<string, unknown> = {}, caller: Parameters<typeof callTool>[0] = 'dispatcher') => {
  state.resolveConnectionTargets = name === 'set_connection_tools';
  try { return await callTool(caller, name, args); } finally { state.resolveConnectionTargets = false; }
});
const isBound = (a: string, b: string) => bindingManager.getBindingsForAgent(a).some((x) => x.targetId === b);
const storedPairs = async () => (await readDispatcherConnections()).map((c) => `${c.agentId}>${c.targetId}`);

// The Dispatcher's audit rows (#2920): the audit events the local recorder receives, oldest first.
let audit: AuditCapture | undefined;
rawBeforeEach(() => { audit = captureAuditEvents(); });
afterEach(() => { audit?.stop(); audit = undefined; });
function auditRows(): AuditRow[] {
  return (audit?.controls() ?? []) as AuditRow[];
}
const lastAudit = () => auditRows().at(-1)!;

function storeFile(): Record<string, unknown[]> {
  return JSON.parse(fs.readFileSync(dispatcherConnectionsPath(), 'utf-8'));
}

/** A user drew a wire on the canvas. */
function userDraws(a: string, b: string): void {
  clearBindingRemovedByUser(a, b);
  bindingManager.bind(a, { targetId: b, targetKind: 'agent', label: b });
  canvasWires.push({ agentId: a, targetId: b, targetKind: 'agent', label: b });
}

/** A user deleted a wire in the UI, as the UNBIND handler does. */
async function userRemoves(a: string, b: string): Promise<void> {
  bindingManager.unbind(a, b);
  canvasWires = canvasWires.filter((w) => !(w.agentId === a && w.targetId === b));
  markBindingRemovedByUser(a, b);
  await waitFor(async () => expect(await storedPairs()).not.toContain(`${a}>${b}`), SETTLE);
}

const controls = async (args: Record<string, unknown> = {}) => JSON.parse(text(await call('list_orchestrator_controls', args)));
const linkRow = async (from: string, to: string) => (await controls()).links.find((l: { from: string; to: string }) => l.from === from && l.to === to);

function agentChanged(): void {
  for (const listener of state.agentListeners) listener(P1);
}

beforeEach(async () => {
  // Fail CLOSED before changing base/maps/hooks if a timed-out prior callback or
  // its teardown is still running, or accounting was incomplete.
  if (currentCase) assertRetired(currentCase);
  const owner: HarnessCase = { work: new FixtureWork(), watcherRejected: false, teardownComplete: false };
  currentCase = owner;
  owner.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-controls-'));
  state.base = owner.base;
  state.projects = [{ id: 'p1', name: 'one', path: P1 }, { id: 'p2', name: 'two', path: P2 }];
  state.agents = new Map<string, unknown[]>([
    [P1, [agent('a'), agent('b'), agent('plain'), agent('worker'), agent('helper', { parentAgentId: 'a' }), agent('gone', { disposedAt: '2026-01-01' } as Partial<DurableAgentConfig>)]],
    [P2, [agent('c'), agent('worker2')]],
  ]);
  // plain: connected to nothing. worker, worker2: connected to the Dispatcher, but they don't orchestrate (#3248).
  state.policies = new Map([
    ['plain', { orchestrate: false, connectToDispatcher: false }],
    ['worker', { orchestrate: false, connectToDispatcher: true }],
    ['worker2', { orchestrate: false, connectToDispatcher: true }],
  ]);
  state.dispatcherOn = true;
  state.globalCap = 20;
  state.helpers = new Map();
  state.unreadable = new Set();
  state.beforeWrite = null;
  state.failWrite = null;
  state.failRead = null;
  state.afterRename = null;
  state.beforeRemove = null;
  state.policyOverride = null;
  state.kept = 0;
  state.dispatcherListeners.clear();
  state.agentListeners.clear();
  canvasWires = [];
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  _resetForTesting();
  registerDispatcherControlTools();
  registerConnectionTools();
  agentRegistry.register('a', { projectPath: P1, orchestrator: 'claude-code', runtime: 'chat' });
  agentRegistry.register('dispatcher', { projectPath: state.base, orchestrator: 'claude-code', runtime: 'chat' });
  // The connection store keeps its entries in memory between cases: start each with none.
  for (const id of ['a', 'b', 'c']) await removeConnectionDirections(id);
  await _forgetConnectionMigrationForTesting(DISPATCHER_LINK_DEFAULTS_MIGRATION);
  await restart();
});

afterEach(async () => {
  const owner = fixture();
  // Closing synchronously stops every watcher and releases explicit fixture
  // gates. Await RAW bodies/setup/predicates before sealing their epoch children.
  // A hook timeout cannot admit another base: teardownComplete stays false.
  await owner.work.close();
  if (owner.watcherRejected) throw owner.watcherError;
  owner.work.admitNext(() => {
    if (owner.base) fs.rmSync(owner.base, { recursive: true, force: true });
    stopWatching = null;
    owner.teardownComplete = true;
    return undefined;
  });
});

describe('callers', () => {
  const TOOLS = ['set_orchestrator_helpers', 'connect_orchestrators', 'disconnect_orchestrators', 'set_connection_tools', 'list_orchestrator_controls'];

  it('keeps Dispatcher-only controls gated while connection switches use grants', () => {
    expect(getScopedToolList('dispatcher').map((t) => t.name)).toEqual(expect.arrayContaining(TOOLS));
    const others = getScopedToolList('a').map((t) => t.name);
    for (const tool of TOOLS.filter((t) => t !== 'set_connection_tools')) expect(others).not.toContain(tool);
    expect(others).toContain('set_connection_tools');
  });

  it.each(TOOLS)('refuses %s from any other agent, changing nothing', async (tool) => {
    const result = await call(tool, { agent_id: 'b', max_helpers: 3, from: 'a', to: 'b' }, 'a');
    expect(result.isError).toBe(true);
    expect(state.policies.get('b')).toBeUndefined();
    expect(isBound('a', 'b')).toBe(false);
  });

  it('refuses a Dispatcher that was turned off, on the next call', async () => {
    state.dispatcherOn = false;
    const result = await call('connect_orchestrators', { from: 'a', to: 'b' });
    expect(result.isError).toBe(true);
    expect(isBound('a', 'b')).toBe(false);
  });

  it('refuses and audits at the service too, past the registry', async () => {
    await expect(setOrchestratorHelpers('a', { agent_id: 'b', max_helpers: 3 })).rejects.toMatchObject({ code: 'not_dispatcher' });
    expect(state.policies.get('b')).toBeUndefined();
    expect(lastAudit()).toMatchObject({ actorId: 'a', outcome: 'refused', code: 'not_dispatcher' });
    await expect(listOrchestratorControls('a', {})).rejects.toMatchObject({ code: 'not_dispatcher' });
  });
});

describe('set_orchestrator_helpers', () => {
  it('sets both fields, reads them back and audits before and after', async () => {
    const result = await call('set_orchestrator_helpers', { agent_id: 'a', cross_project_helpers: true, max_helpers: 7 });
    const parsed = JSON.parse(text(result));
    expect(parsed).toMatchObject({ id: 'a', cross_project_helpers: true, max_helpers: 7, live_helpers: 0, global_cap: 20 });
    expect(parsed.audit_warning).toBeUndefined();
    expect(parsed.helpersOverCap).toBeUndefined();
    expect(state.policies.get('a')).toEqual({ crossProjectHelpers: true, maxHelpers: 7 });
    expect(lastAudit()).toMatchObject({
      tool: 'set_orchestrator_helpers', actorId: 'dispatcher', targets: ['a'], outcome: 'ok',
      before: { crossProjectHelpers: false, maxHelpers: 5 }, after: { crossProjectHelpers: true, maxHelpers: 7 },
    });
  });

  it('refuses forbidden fields by name and changes nothing', async () => {
    for (const field of ['orchestrate', 'connectToDispatcher', 'connect_to_dispatcher', 'access', 'control']) {
      const result = await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 3, [field]: false });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(field);
      expect(state.policies.get('a')).toBeUndefined();
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'unknown_field' });
    }
  });

  it('refuses invalid target kinds with specific refusal codes and messages', async () => {
    const cases: Array<[string, string, string]> = [
      ['a helper', 'helper', 'helper'],
      ['a deleted agent', 'gone', 'unknown_agent'],
      ['an agent not connected to the Dispatcher', 'plain', 'not_connected_to_dispatcher'],
      ['a connected agent that doesn\'t orchestrate', 'worker', 'not_connected_orchestrator'],
      ['an unknown id', 'nobody', 'unknown_agent'],
      ['itself', 'dispatcher', 'dispatcher_wire'],
    ];
    for (const [_name, id, code] of cases) {
      const result = await call('set_orchestrator_helpers', { agent_id: id, max_helpers: 3 });
      expect(result.isError).toBe(true);
      if (id === 'worker') expect(text(result)).toContain("doesn't orchestrate");
      expect(state.policies.get(id)?.maxHelpers).toBeUndefined();
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code });
    }
  });

  it('refuses an orchestrator connected in name only: the switch off', async () => {
    state.policies.set('a', { connectToDispatcher: false });
    expect((await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 3 })).isError).toBe(true);
    expect(state.policies.get('a')?.maxHelpers).toBeUndefined();
  });

  it('refuses when the user disconnects the target between the check and the write', async () => {
    state.beforeWrite = () => state.policies.set('a', { connectToDispatcher: false });
    const result = await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 3 });
    expect(result.isError).toBe(true);
    expect(state.policies.get('a')?.maxHelpers).toBeUndefined();
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'not_connected_orchestrator' });
  });

  it('refuses a max_helpers of the wrong type at the registry, before any audit row', async () => {
    for (const value of ['5', null]) {
      expect((await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: value })).isError).toBe(true);
    }
    expect(state.policies.get('a')).toBeUndefined();
  });

  it('refuses out-of-range max_helpers values under an app cap of 20', async () => {
    for (const value of [0, -1, 21, 1.5]) {
      const result = await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: value });
      expect(result.isError).toBe(true);
      expect(state.policies.get('a')).toBeUndefined();
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'max_helpers_out_of_range' });
    }
  });

  it('validates direct service arguments, policy refusals, and unexpected non-control errors', async () => {
    // Non-string and blank agent_id directly at service boundary.
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: 123, max_helpers: 3 })).rejects.toMatchObject({ code: 'invalid_args' });
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'invalid_args', targets: [] });
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: '   ', max_helpers: 3 })).rejects.toMatchObject({ code: 'invalid_args' });
    // Non-boolean flag directly at service boundary must not leak into audit requested values.
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: 'a', cross_project_helpers: 'yes' })).rejects.toMatchObject({ code: 'invalid_args' });
    expect(lastAudit().requested?.cross_project_helpers).toBeUndefined();

    // Policy service refusal (ok: false or missing policy).
    state.policyOverride = async () => ({ ok: false, message: 'Blocked by policy gate', policy: { crossProjectHelpers: false, maxHelpers: 5 } });
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: 'a', max_helpers: 3 })).rejects.toMatchObject({ code: 'policy_refused' });
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'policy_refused' });

    state.policyOverride = async () => ({ ok: true, message: 'Policy missing' });
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: 'a', max_helpers: 3 })).rejects.toMatchObject({ code: 'policy_refused' });
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'policy_refused' });

    // Unexpected error carrying a `.code` must be audited as outcome: 'error' without treating `.code` as a refusal.
    state.policyOverride = async () => { throw Object.assign(new Error('disk boom'), { code: 'EIO' }); };
    await expect(setOrchestratorHelpers('dispatcher', { agent_id: 'a', max_helpers: 3 })).rejects.toThrow('disk boom');
    expect(lastAudit()).toMatchObject({ outcome: 'error' });
    expect(lastAudit().code).toBeUndefined();
  });

  it('accepts the ceiling itself', async () => {
    expect((await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 20 })).isError).toBeFalsy();
    expect(state.policies.get('a')?.maxHelpers).toBe(20);
  });

  it('needs something to set', async () => {
    expect((await call('set_orchestrator_helpers', { agent_id: 'a' })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'invalid_args' });
  });

  it('reports a cap below the live helpers, without stopping any', async () => {
    state.helpers.set('a', [{}, {}, {}]);
    const result = JSON.parse(text(await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 1 })));
    expect(result).toMatchObject({ max_helpers: 1, live_helpers: 3, helpersOverCap: 2 });
  });

  it('says what keeps running when cross-project helpers go off', async () => {
    state.kept = 2;
    const result = JSON.parse(text(await call('set_orchestrator_helpers', { agent_id: 'a', cross_project_helpers: false })));
    expect(result.crossProjectHelpersKept).toBe(2);
  });
});

describe('connect_orchestrators', () => {
  it('inspects actual committed suspended-connection guidance read-only without a collector, binding or write', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'c' });
    startConnectionGuidance();
    const before = await getConnectionGuidance('a', 'c');
    await saveConnectionGuidance('a', 'c', { instructions: { '*': 'Saved offline routing', future_tool: 'Saved absent replacement' }, revision: before.revision });
    state.dispatcherOn = false;
    await rebuildPersistedBindings();
    expect(isBound('a', 'c')).toBe(false);
    const linkBytes = fs.readFileSync(dispatcherConnectionsPath(), 'utf8');
    const guidanceFile = path.join(state.base, 'connection-instructions.json');
    const guidanceBytes = fs.readFileSync(guidanceFile, 'utf8');
    const collect = vi.spyOn(dispatcherConnectionSource, 'collect');
    const bind = vi.spyOn(bindingManager, 'bind');
    let writes = 0;
    state.failWrite = () => { writes += 1; return true; };
    try {
      const offline = await getConnectionGuidance('a', 'c');
      expect(offline).toMatchObject({
        offline: true, readOnly: true, hasOverride: true,
        instructions: { '*': 'Saved offline routing', future_tool: 'Saved absent replacement' },
        sources: [{ sourceId: 'dispatcher-connections' }],
      });
      expect(offline.notice).toContain('No session or tool client was started');
      await expect(saveConnectionGuidance('a', 'c', { instructions: {}, revision: offline.revision })).rejects.toThrow('no longer connected');
      expect(() => previewConnectionGuidance('a', 'c', {})).toThrow('no longer connected');
      expect(collect).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(writes).toBe(0);
      expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf8')).toBe(linkBytes);
      expect(fs.readFileSync(guidanceFile, 'utf8')).toBe(guidanceBytes);
      state.unreadable.add(P1);
      await expect(getConnectionGuidance('a', 'c')).rejects.toThrow('sources could not be checked');
    } finally {
      state.failWrite = null;
      bindingManager.setConnectionInstructionsSource(null);
      collect.mockRestore();
      bind.mockRestore();
    }
  });

  it('binds across projects and saves provenance', async () => {
    const result = await call('connect_orchestrators', { from: 'a', to: 'c' });
    expect(JSON.parse(text(result)).links[0]).toMatchObject({ from: 'a', to: 'c', outcome: 'created' });
    expect(isBound('a', 'c')).toBe(true);
    expect(isBound('c', 'a')).toBe(false);
    const [entry] = await readDispatcherConnections();
    expect(entry).toMatchObject({ agentId: 'a', targetId: 'c', agentProjectPath: P1, targetProjectPath: P2, createdBy: 'dispatcher' });
    expect(lastAudit()).toMatchObject({ tool: 'connect_orchestrators', outcome: 'ok', targets: ['a', 'c'], code: 'created' });
  });

  it('is a no-op for a connection it already made without rewriting saved tools', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    state.failWrite = (file) => file.includes('connection-grants');
    try {
      const again = await call('connect_orchestrators', { from: 'a', to: 'b' });
      expect(again.isError).toBeFalsy();
      expect(await storedPairs()).toEqual(['a>b']);
    } finally {
      state.failWrite = null;
    }
  });

  it('refuses invalid ends in either position and validates direct link arguments', async () => {
    const cases: Array<[string, string, string]> = [
      ['a helper', 'helper', 'helper'],
      ['a deleted agent', 'gone', 'unknown_agent'],
      ['an unknown id', 'nobody', 'unknown_agent'],
      ['an agent with Connect to Dispatcher off', 'plain', 'not_connected_to_dispatcher'],
      ['the Dispatcher', 'dispatcher', 'dispatcher_wire'],
    ];
    for (const [_name, id, code] of cases) {
      for (const args of [{ from: 'a', to: id }, { from: id, to: 'a' }]) {
        expect((await call('connect_orchestrators', args)).isError).toBe(true);
        expect(lastAudit()).toMatchObject({ outcome: 'refused', code });
      }
    }
    await expect(connectOrchestrators('dispatcher', { from: 'a', to: 'a' })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(connectOrchestrators('dispatcher', { from: 'a', to: 'b', two_way: 'yes' })).rejects.toMatchObject({ code: 'invalid_args' });
    expect(lastAudit().requested?.two_way).toBeUndefined();
    await expect(connectOrchestrators('dispatcher', { from: 'a', to: 'b', allow: 'send_message' })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(connectOrchestrators('dispatcher', { from: 'a', to: 'b', allow: ['send_message', 3] })).rejects.toMatchObject({ code: 'invalid_args' });
    expect(fs.existsSync(dispatcherConnectionsPath())).toBe(false);
    expect(bindingManager.getBindingsForAgent('a')).toEqual([]);
  });

  it('refuses a user connection rather than claiming it, even when another link shares the same sender', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'c' });
    userDraws('a', 'b');
    const result = await call('connect_orchestrators', { from: 'a', to: 'b' });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'already_linked' });
    expect(await storedPairs()).toEqual(['a>c']);
    expect(isBound('a', 'b')).toBe(true);
    // Disconnect and set_connection_tools must also check both endpoints, never matching a>c for a>b.
    await expect(disconnectOrchestrators('dispatcher', { from: 'a', to: 'b' })).rejects.toMatchObject({ code: 'not_dispatcher_owned' });
    await expect(setConnectionToolsForLink('dispatcher', { from: 'a', to: 'b', allow: ['send_message'] })).rejects.toMatchObject({ code: 'not_dispatcher_owned' });
    expect(isBound('a', 'b')).toBe(true);
  });

  it('propagates non-refusal store write errors from connectOrchestrators as outcome error', async () => {
    state.failWrite = (file) => file.includes('dispatcher-connections');
    try {
      await expect(connectOrchestrators('dispatcher', { from: 'a', to: 'b' })).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(lastAudit()).toMatchObject({ outcome: 'error' });
      expect(lastAudit().code).toBeUndefined();
    } finally {
      state.failWrite = null;
    }
  });

  it('refuses the outgoing connection past the per-agent limit', async () => {
    const extra = Array.from({ length: MAX_DISPATCHER_LINKS_PER_AGENT + 1 }, (_, i) => agent(`x${i}`));
    state.agents.set(P2, [agent('c'), ...extra]);
    for (const target of extra.slice(0, MAX_DISPATCHER_LINKS_PER_AGENT)) {
      expect((await call('connect_orchestrators', { from: 'a', to: target.id })).isError).toBeFalsy();
    }
    const over = await call('connect_orchestrators', { from: 'a', to: extra[MAX_DISPATCHER_LINKS_PER_AGENT].id });
    expect(over.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'link_limit' });
    expect(await storedPairs()).toHaveLength(MAX_DISPATCHER_LINKS_PER_AGENT);
    expect(isBound('a', extra[MAX_DISPATCHER_LINKS_PER_AGENT].id)).toBe(false);
  });

  it('refuses the connection past the total limit', async () => {
    const entries = [];
    for (let i = 0; i < 50; i++) {
      entries.push({ agentId: `s${i}`, targetId: `t${i}`, agentProjectPath: P1, targetProjectPath: P1, createdAt: '', createdBy: 'dispatcher' });
    }
    fs.writeFileSync(dispatcherConnectionsPath(), JSON.stringify({ version: 1, connections: entries, removedByUser: [] }));
    expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'link_limit' });
    expect(isBound('a', 'b')).toBe(false);
  });
});

describe('two_way is all or nothing', () => {
  it('makes both directions when both are clear', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true });
    expect(isBound('a', 'b') && isBound('b', 'a')).toBe(true);
    expect((await storedPairs()).sort()).toEqual(['a>b', 'b>a']);
  });

  it('writes neither leg when the reverse leg is a user connection', async () => {
    userDraws('b', 'a');
    const result = await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'already_linked' });
    expect(await storedPairs()).toEqual([]);
    expect(isBound('a', 'b')).toBe(false);
    expect(isBound('b', 'a')).toBe(true);
  });

  it('writes neither leg when the reverse leg was removed by the user', async () => {
    await call('connect_orchestrators', { from: 'b', to: 'a' });
    await userRemoves('b', 'a');
    const result = await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
    expect(await storedPairs()).toEqual([]);
    expect(isBound('a', 'b')).toBe(false);
  });

  it('writes neither leg when only one leg fits the limit', async () => {
    const entries = Array.from({ length: 49 }, (_, i) => (
      { agentId: `s${i}`, targetId: `t${i}`, agentProjectPath: P1, targetProjectPath: P1, createdAt: '', createdBy: 'dispatcher' }
    ));
    fs.writeFileSync(dispatcherConnectionsPath(), JSON.stringify({ version: 1, connections: entries, removedByUser: [] }));
    expect((await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'link_limit' });
    expect(await storedPairs()).toHaveLength(49);
    expect(isBound('a', 'b') || isBound('b', 'a')).toBe(false);
  });

  it('removes neither leg when one leg of a disconnect is not its own', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    userDraws('b', 'a');
    const result = await call('disconnect_orchestrators', { from: 'a', to: 'b', two_way: true });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'not_dispatcher_owned' });
    expect(await storedPairs()).toEqual(['a>b']);
    expect(isBound('a', 'b') && isBound('b', 'a')).toBe(true);
  });
});

describe('disconnect_orchestrators', () => {
  it('severs a connection it made', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    const result = await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    expect(JSON.parse(text(result)).links[0].outcome).toBe('unbound');
    expect(isBound('a', 'b')).toBe(false);
    expect(await storedPairs()).toEqual([]);
    expect(lastAudit()).toMatchObject({ tool: 'disconnect_orchestrators', outcome: 'ok', code: 'unbound' });
  });

  it('refuses a user-created connection and leaves it bound', async () => {
    userDraws('a', 'b');
    const result = await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'not_dispatcher_owned' });
    expect(isBound('a', 'b')).toBe(true);
    await rebuildPersistedBindings();
    expect(isBound('a', 'b')).toBe(true);
  });

  it('refuses the Dispatcher\'s own connections, so a target stays connected to it', async () => {
    bindingManager.bind('dispatcher', { targetId: 'a', targetKind: 'agent', label: 'a' });
    bindingManager.bind('a', { targetId: 'dispatcher', targetKind: 'agent', label: 'Dispatcher' });
    for (const args of [{ from: 'dispatcher', to: 'a' }, { from: 'a', to: 'dispatcher' }, { from: 'a', to: 'dispatcher', two_way: true }]) {
      expect((await call('disconnect_orchestrators', args)).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'dispatcher_wire' });
    }
    expect(isBound('dispatcher', 'a') && isBound('a', 'dispatcher')).toBe(true);
  });

  it('drops its entry but keeps the connection when the user also drew the pair, and rebuilds non-pruning sources', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    userDraws('a', 'b');
    const result = await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    expect(JSON.parse(text(result)).links[0].outcome).toBe('kept');
    expect(await storedPairs()).toEqual([]);
    expect(isBound('a', 'b')).toBe(true);

    // When a non-pruning source (canvas) lists a pair while Dispatcher still owns the binding,
    // disconnect's rebuildPersistedBindings restores the binding from that source immediately.
    await call('connect_orchestrators', { from: 'a', to: 'c' });
    canvasWires.push({ agentId: 'a', targetId: 'c', targetKind: 'agent', label: 'c' });
    const rebuilt = await call('disconnect_orchestrators', { from: 'a', to: 'c' });
    expect(rebuilt.isError).toBeFalsy();
    expect(isBound('a', 'c')).toBe(true);
  });

  it('has no way to name a wider disconnect', async () => {
    const result = await call('disconnect_orchestrators', { from: 'a', to: 'b', all: true });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'unknown_field' });
  });
});

describe('tools on its connections (#3215)', () => {
  const READ_AND_MESSAGE = ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file'];
  const ONLY = ['get_status', 'read_output', 'send_message', 'wake_agent'];
  const links = async (args: Record<string, unknown>, tool = 'connect_orchestrators') => {
    const result = await call(tool, args);
    expect(result.isError, text(result)).toBeFalsy();
    return JSON.parse(text(result)).links as Array<{ from: string; to: string; tools: { allowed: string[]; disabled: string[] }; tools_yours: boolean }>;
  };
  const entry = (from: string, to: string) => getConnectionDirection({ agentId: from }, { agentId: to });

  it('a new connection starts with clear and compact off and wake on, read back on each direction (2026-11-09 defaults)', async () => {
    const made = await links({ from: 'a', to: 'b', two_way: true });
    for (const link of made) {
      expect(link.tools).toEqual({ allowed: [...READ_AND_MESSAGE, 'wake_agent'], disabled: ['clear_agent', 'compact_agent'] });
      expect(link.tools_yours).toBe(true);
    }
    for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
      expect(entry(from, to)).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], setBy: 'dispatcher' });
    }
  });

  it('an explicit allow still wins over the defaults: wake left out stays off', async () => {
    const [link] = await links({ from: 'a', to: 'b', allow: ['get_status', 'send_message'] });
    expect(link.tools.disabled).toEqual(['read_output', 'check_connectivity', 'send_file', 'clear_agent', 'compact_agent', 'wake_agent']);
    expect(entry('a', 'b')?.enabledTools).toBeUndefined();
  });

  it('takes the tools to allow on each direction: allow there, allow_back for the way back', async () => {
    const made = await links({ from: 'a', to: 'b', two_way: true, allow: ONLY, allow_back: ['send_message'] });
    expect(made[0].tools).toEqual({ allowed: ONLY, disabled: ['check_connectivity', 'send_file', 'clear_agent', 'compact_agent'] });
    expect(made[1].tools.allowed).toEqual(['send_message']);
    expect(entry('a', 'b')).toMatchObject({ enabledTools: ['wake_agent'], setBy: 'dispatcher' });
    // Without allow_back, the way back gets the same tools.
    await call('disconnect_orchestrators', { from: 'a', to: 'b', two_way: true });
    const same = await links({ from: 'a', to: 'b', two_way: true, allow: ONLY });
    expect(same.map((l) => l.tools.allowed)).toEqual([ONLY, ONLY]);
  });

  it('refuses invalid allow and allow_back arguments, connecting nothing', async () => {
    const cases: Array<Record<string, unknown>> = [
      { from: 'a', to: 'b', allow: ['send_message', 'sleep_agent'] },
      { from: 'a', to: 'b', allow: ['send_message', 3] },
      { from: 'a', to: 'b', allow_back: ['send_message'] },
    ];
    for (const args of cases) {
      const result = await call('connect_orchestrators', args);
      expect(result.isError).toBe(true);
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'invalid_args' });
    }
    expect(isBound('a', 'b')).toBe(false);
    expect(entry('a', 'b')).toBeUndefined();
  });

  it('keeps tools the user saved on a direction, and refuses to name new ones for it', async () => {
    await setConnectionTools({ agentId: 'a' }, { agentId: 'b' }, ['send_file']);
    const refused = await call('connect_orchestrators', { from: 'a', to: 'b', allow: ONLY });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('stay theirs');
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'user_tools' });
    expect(isBound('a', 'b')).toBe(false);
    const [link] = await links({ from: 'a', to: 'b' });
    expect(link.tools.disabled).toEqual(['send_file', 'wake_agent']);
    expect(link.tools_yours).toBe(false);
    expect(entry('a', 'b')?.setBy).toBeUndefined();
  });

  it('connecting a connection it made again keeps its tools unless the call names new ones', async () => {
    await links({ from: 'a', to: 'b', allow: ONLY });
    expect((await links({ from: 'a', to: 'b' }))[0].tools.allowed).toEqual(ONLY);
    expect((await links({ from: 'a', to: 'b', allow: ['get_status'] }))[0].tools.allowed).toEqual(['get_status']);
  });

  it('set_connection_tools changes its own connection, reads labels back, and falls back to ids when census lacks an agent', async () => {
    await links({ from: 'a', to: 'b', two_way: true });
    const set = await links({ from: 'a', to: 'b', two_way: true, allow: ONLY }, 'set_connection_tools');
    expect(set.map((l) => [l.from, l.to, l.tools.allowed])).toEqual([['a', 'b', ONLY], ['b', 'a', ONLY]]);
    expect((set[0] as unknown as { label: string }).label).toBe('a-name → b-name');
    expect(lastAudit()).toMatchObject({ tool: 'set_connection_tools', outcome: 'ok', requested: { allow: ONLY } });
    expect(await linkRow('a', 'b')).toMatchObject({ tools: { allowed: ONLY }, tools_yours: true });

    // When a target's project is unreadable in census, label falls back to its id rather than undefined.
    await links({ from: 'a', to: 'c' });
    state.unreadable.add(P2);
    try {
      const res = await setConnectionToolsForLink('dispatcher', { from: 'a', to: 'c', allow: ['send_message'] }) as { links: Array<{ label: string }> };
      expect(res.links[0].label).toBe('a-name → c');
    } finally {
      state.unreadable.delete(P2);
    }
  });

  it('set_connection_tools needs allow (including directly at service), and refuses sleep', async () => {
    await links({ from: 'a', to: 'b', two_way: true });
    expect((await call('set_connection_tools', { from: 'a', to: 'b' })).isError).toBe(true);
    await expect(setConnectionToolsForLink('dispatcher', { from: 'a', to: 'b' })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(setConnectionToolsForLink('dispatcher', { from: 'a', to: 'b', two_way: true, allow_back: ['send_message'] })).rejects.toMatchObject({ code: 'invalid_args' });
    expect((await call('set_connection_tools', { from: 'a', to: 'b', allow: ['sleep_agent'] })).isError).toBe(true);
    expect(entry('a', 'b')?.disabledTools).toEqual(['clear_agent', 'compact_agent']);
  });

  it('set_connection_tools refuses a connection it didn\'t make', async () => {
    userDraws('a', 'b');
    const result = await call('set_connection_tools', { from: 'a', to: 'b', allow: ONLY });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'not_dispatcher_owned' });
    expect(entry('a', 'b')).toBeUndefined();
  });

  it('set_connection_tools refuses its own connection once the user changed the tools, changing neither direction', async () => {
    await links({ from: 'a', to: 'b', two_way: true });
    // The user turned a switch on the Connections card: their write, with no Dispatcher mark.
    await setConnectionTools({ agentId: 'b' }, { agentId: 'a' }, ['clear_agent']);
    const result = await call('set_connection_tools', { from: 'a', to: 'b', two_way: true, allow: ONLY });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Connections card');
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'user_tools' });
    expect(entry('a', 'b')?.disabledTools).toEqual(['clear_agent', 'compact_agent']);
    expect(entry('b', 'a')?.disabledTools).toEqual(['clear_agent']);
    expect(await linkRow('b', 'a')).toMatchObject({ tools_yours: false });
  });

  it('set_connection_tools and connect_orchestrators refuse tools on a shared user wire or user-linked direction, even when another link shares the sender', async () => {
    await links({ from: 'a', to: 'c' });
    await links({ from: 'a', to: 'b' });
    userDraws('a', 'b');
    expect((await call('set_connection_tools', { from: 'a', to: 'b', allow: ONLY })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'user_tools' });
    // Re-calling connect_orchestrators with explicit allow on a shared user wire must also refuse user_tools.
    expect((await call('connect_orchestrators', { from: 'a', to: 'b', allow: ONLY })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'user_tools' });
    expect(await linkRow('a', 'b')).toMatchObject({ also_user_wire: true, tools_yours: false });
    expect(entry('a', 'b')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });

    // Direction carrying link or cardLink even with setBy: 'dispatcher' counts as user-owned tools.
    const futureTs = new Date(Date.now() + 60_000).toISOString();
    for (const extra of [{ link: { createdAt: futureTs } }, { cardLink: { createdAt: futureTs } }]) {
      await removeConnectionDirections('c');
      await putConnectionDirection({
        from: { agentId: 'c' }, to: { agentId: 'b' },
        disabledTools: ['send_file'], setBy: 'dispatcher', ...extra, updatedAt: futureTs,
      });
      expect((await call('connect_orchestrators', { from: 'c', to: 'b', allow: ONLY })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'user_tools' });
      // Connecting without allow keeps the direction untouched and reports tools_yours: false.
      const connected = await links({ from: 'c', to: 'b' });
      expect(connected[0].tools_yours).toBe(false);
      expect((await call('set_connection_tools', { from: 'c', to: 'b', allow: ONLY })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'user_tools' });
      await call('disconnect_orchestrators', { from: 'c', to: 'b' });
    }
  });

  it('disconnecting drops the tools it set; while the user\'s connection still holds the pair it goes back to a new connection\'s defaults, the user\'s', async () => {
    await links({ from: 'a', to: 'b', allow: ONLY });
    await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    expect(entry('a', 'b')).toBeUndefined();
    await links({ from: 'a', to: 'b', allow: ONLY });
    userDraws('a', 'b');
    await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    expect(isBound('a', 'b')).toBe(true);
    expect(entry('a', 'b')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(entry('a', 'b')?.setBy).toBeUndefined();
  });
});

describe('wake the Dispatcher set never outlives its connection (#3215 QA)', () => {
  const entry = (from: string, to: string) => getConnectionDirection({ agentId: from }, { agentId: to });
  const wakeOf = (from: string, to: string) => (entry(from, to)?.enabledTools ?? []).includes('wake_agent');

  it('migrate, set tools, the user draws the pair, disconnect: the connection is handed back at the defaults, the user\'s, and stays so when removed and redrawn', async () => {
    fs.writeFileSync(dispatcherConnectionsPath(), JSON.stringify({ version: 1, connections: [
      { agentId: 'a', targetId: 'b', agentProjectPath: P1, targetProjectPath: P1, createdAt: '', createdBy: 'dispatcher' },
    ], removedByUser: [] }));
    await restart();
    expect(await migrateDispatcherLinkTools()).toBe('done');
    expect((await call('set_connection_tools', { from: 'a', to: 'b', allow: ['send_message', 'clear_agent'] })).isError).toBeFalsy();
    expect(wakeOf('a', 'b')).toBe(false);
    userDraws('a', 'b');
    await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    // Still bound by the user's wire: a new connection's defaults (2026-11-09), the user's now. What the Dispatcher set is gone.
    expect(isBound('a', 'b')).toBe(true);
    expect(entry('a', 'b')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(entry('a', 'b')?.setBy).toBeUndefined();
    // The user's entry now: removing and redrawing the wire leaves it.
    await userRemoves('a', 'b');
    userDraws('a', 'b');
    expect(entry('a', 'b')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(wakeOf('a', 'b')).toBe(true);
  });

  it('a switch or link the user turns between the check and the write refuses the connection, and nothing is saved', async () => {
    // Lands right after the Dispatcher's store takes the link, before its tools are written.
    state.afterRename = () => { void setConnectionTools({ agentId: 'b' }, { agentId: 'a' }, ['send_file']); };
    const result = await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true, allow: ['send_message', 'wake_agent'] });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('b-name → a-name');
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'user_tools' });
    expect(entry('b', 'a')).toMatchObject({ disabledTools: ['send_file'] });
    expect(entry('b', 'a')?.setBy).toBeUndefined();
    // All or nothing: the other direction got nothing either, and neither link is made.
    expect(entry('a', 'b')).toBeUndefined();
    expect(await storedPairs()).toEqual([]);
    expect(isBound('a', 'b') || isBound('b', 'a')).toBe(false);

    // Same lock-time guard when a direction gains a link or cardLink (even with setBy: 'dispatcher').
    for (const extra of [{ link: { createdAt: new Date(Date.now() + 60_000).toISOString() } }, { cardLink: { createdAt: new Date(Date.now() + 60_000).toISOString() } }]) {
      await removeConnectionDirections('a');
      await removeConnectionDirections('c');
      state.afterRename = () => {
        void putConnectionDirection({
          from: { agentId: 'a' }, to: { agentId: 'c' },
          disabledTools: ['send_file'], setBy: 'dispatcher', ...extra,
          updatedAt: new Date(Date.now() + 60_000).toISOString(),
        });
      };
      const raced = await call('connect_orchestrators', { from: 'a', to: 'c', allow: ['send_message'] });
      expect(raced.isError).toBe(true);
      expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'user_tools' });
      expect(await storedPairs()).toEqual([]);
      expect(isBound('a', 'c')).toBe(false);
    }
  });
});

describe('connections made before #3215 get the new defaults once', () => {
  const entry = (from: string, to: string) => getConnectionDirection({ agentId: from }, { agentId: to });
  /** Links saved by a build before #3215: in the Dispatcher's store, with no tools saved. */
  async function olderLinks(pairs: Array<[string, string]>): Promise<void> {
    const connections = pairs.map(([agentId, targetId]) => ({
      agentId, targetId, agentProjectPath: agentId === 'c' ? P2 : P1, targetProjectPath: targetId === 'c' ? P2 : P1, createdAt: '', createdBy: 'dispatcher',
    }));
    fs.writeFileSync(dispatcherConnectionsPath(), JSON.stringify({ version: 1, connections, removedByUser: [] }));
    await restart();
  }

  it('a connection only the Dispatcher holds, with nothing saved, gets clear and compact off and wake on, marked as its own', async () => {
    await olderLinks([['a', 'b'], ['b', 'a']]);
    expect(isBound('a', 'b')).toBe(true);
    expect(entry('a', 'b')).toBeUndefined();
    expect(await migrateDispatcherLinkTools()).toBe('done');
    for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
      expect(entry(from, to)).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], setBy: 'dispatcher' });
    }
    expect(connectionMigrationDone(DISPATCHER_LINK_DEFAULTS_MIGRATION)).toBe(true);
    expect(await linkRow('a', 'b')).toMatchObject({ tools: { disabled: ['clear_agent', 'compact_agent'] }, tools_yours: true });
  });

  it('waits while a source can\'t be read, since it might list the pair, and runs once it can', async () => {
    await olderLinks([['a', 'b']]);
    let broken = true;
    const unregister = registerPersistedBindingSource({ id: 'unreadable', collect: async () => { if (broken) throw new Error('EACCES'); return []; } });
    try {
      await rebuildPersistedBindings();
      expect(await migrateDispatcherLinkTools()).toBe('deferred');
      expect(entry('a', 'b')).toBeUndefined();
      expect(connectionMigrationDone(DISPATCHER_LINK_DEFAULTS_MIGRATION)).toBe(false);
      broken = false;
      await rebuildPersistedBindings();
      expect(await migrateDispatcherLinkTools()).toBe('done');
      expect(entry('a', 'b')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], setBy: 'dispatcher' });
    } finally {
      unregister();
    }
  });

  it('never touches a direction with saved tools or a pair the user connects too, and runs only once', async () => {
    await olderLinks([['a', 'b'], ['a', 'c'], ['b', 'a']]);
    await setConnectionTools({ agentId: 'a' }, { agentId: 'b' }, ['send_file']);
    userDraws('a', 'c');
    await rebuildPersistedBindings();
    expect(await migrateDispatcherLinkTools()).toBe('done');
    expect(entry('a', 'b')).toEqual(expect.objectContaining({ disabledTools: ['send_file'] }));
    expect(entry('a', 'b')?.setBy).toBeUndefined();
    expect(entry('a', 'c')).toBeUndefined();
    expect(entry('b', 'a')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], setBy: 'dispatcher' });
    // Done: a link that lost its tools since isn't given them again.
    await removeConnectionDirections('b');
    expect(await migrateDispatcherLinkTools()).toBe('already');
    expect(entry('b', 'a')).toBeUndefined();
  });
});

describe('provenance across a restart', () => {
  it('restores its connection, still its own to sever', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'c', two_way: true });
    await restart();
    expect(isBound('a', 'c') && isBound('c', 'a')).toBe(true);
    await call('disconnect_orchestrators', { from: 'a', to: 'c' });
    expect(isBound('a', 'c')).toBe(false);
    expect(isBound('c', 'a')).toBe(true);
    await restart();
    expect(isBound('a', 'c')).toBe(false);
    expect(isBound('c', 'a')).toBe(true);
  });

  it('still refuses a user connection after a restart', async () => {
    userDraws('a', 'b');
    await restart();
    expect(isBound('a', 'b')).toBe(true);
    expect((await call('disconnect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
    expect(isBound('a', 'b')).toBe(true);
  });

  it('leaves the binding the user\'s when the user also drew a pair it made', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    userDraws('a', 'b');
    await restart();
    expect(JSON.parse(text(await call('disconnect_orchestrators', { from: 'a', to: 'b' }))).links[0].outcome).toBe('kept');
    expect(isBound('a', 'b')).toBe(true);
  });
});

describe('a connection the user removes stays removed', () => {
  beforeEach(async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    await userRemoves('a', 'b');
  });

  const expectRefused = async () => {
    const result = await call('connect_orchestrators', { from: 'a', to: 'b' });
    expect(result.isError).toBe(true);
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'removed_by_user' });
    expect(isBound('a', 'b')).toBe(false);
  };

  it('drops the entry and writes a tombstone', async () => {
    expect(storeFile().connections).toEqual([]);
    expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b' })]);
    await expectRefused();
  });

  it('holds across a restart', async () => {
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();
  });

  it('holds across the Dispatcher going off and on', async () => {
    state.dispatcherOn = false;
    await rebuildPersistedBindings();
    state.dispatcherOn = true;
    await rebuildPersistedBindings();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();
  });

  it('holds across the Dispatcher going off and on with a restart in between', async () => {
    state.dispatcherOn = false;
    await restart();
    state.dispatcherOn = true;
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect(storeFile().removedByUser).toHaveLength(1);
    await expectRefused();
  });

  it('only covers that direction', async () => {
    expect((await call('connect_orchestrators', { from: 'b', to: 'a' })).isError).toBeFalsy();
  });

  it('ends when the user draws the pair', async () => {
    userDraws('a', 'b');
    await waitFor(() => expect(storeFile().removedByUser).toEqual([]), SETTLE);
    await restart();
    expect(isBound('a', 'b')).toBe(true);
    // It is the user's now: the Dispatcher still can't claim or remove it.
    expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'already_linked' });
  });

  it('leaves no tombstone for a connection the Dispatcher never made', async () => {
    userDraws('b', 'c');
    await userRemoves('b', 'c');
    expect(storeFile().removedByUser).toHaveLength(1);
  });
});

describe('a removal the store can\'t take', () => {
  /** Only the store file refuses, as a store from a stuck volume or a bad path would. */
  const storeRefuses = (file: string) => file.includes('dispatcher-connections.json.tmp');
  /** Nothing in the folder can be written. */
  const folderRefuses = (file: string) => file.includes('dispatcher-connections');

  beforeEach(async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
  });

  /** What the UNBIND handler does, without the canvas forgetting the wire. */
  const removeWire = async (a: string, b: string): Promise<boolean> => {
    bindingManager.unbind(a, b);
    markBindingRemovedByUser(a, b);
    return isRemovalUnsaved({ agentId: a, targetId: b });
  };
  const expectRefused = async () => {
    expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ outcome: 'refused', code: 'removed_by_user' });
    expect(isBound('a', 'b')).toBe(false);
  };
  const pendingFile = () => fs.existsSync(dispatcherPendingRemovalsPath());

  it('stays removed across restarts when only the store refuses, then lands when it takes writes', async () => {
    state.failWrite = storeRefuses;
    expect(await removeWire('a', 'b')).toBe(false);
    expect(storeFile().connections).toHaveLength(1);
    expect(pendingFile()).toBe(true);

    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect(await storedPairs()).toEqual([]);
    expect(await listDispatcherLinksForUser()).toEqual([]);
    expect((await controls()).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'a' })).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'b' })).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'c' })).unconfirmed_removals).toBeUndefined();
    await expectRefused();
    expect((await call('disconnect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
    expect(lastAudit()).toMatchObject({ code: 'not_dispatcher_owned' });

    state.failWrite = null;
    await restart();
    await waitFor(() => expect(pendingFile()).toBe(false), SETTLE);
    expect(storeFile().connections).toEqual([]);
    expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b', agentProjectPath: P1 })]);
    expect((await controls()).unconfirmed_removals).toBeUndefined();
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();
  });

  it('holds in the session and says it isn\'t saved when nothing can be written, and lands on the retry', async () => {
    state.failWrite = folderRefuses;
    expect(await removeWire('a', 'b')).toBe(true);
    expect((await controls()).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: false }]);
    await rebuildPersistedBindings();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();

    state.failWrite = null;
    agentChanged();
    await waitFor(() => expect(storeFile().removedByUser).toHaveLength(1), SETTLE);
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();
  });

  it('retries by itself', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    state.failWrite = folderRefuses;
    await removeWire('a', 'b');
    await waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms === 30_000)).toBe(true), SETTLE);
    const retryIndex = timers.mock.calls.findIndex(([, ms]) => ms === 30_000);
    const retry = timers.mock.calls[retryIndex][0] as () => void;
    const retryHandle = timers.mock.results[retryIndex];
    timers.mockRestore();
    expect(retryHandle.type).toBe('return');
    clearTimeout(retryHandle.value as ReturnType<typeof setTimeout>);
    state.failWrite = null;
    retry();
    await waitFor(() => expect(storeFile().removedByUser).toHaveLength(1), SETTLE);
  });

  it('restores nothing while the folder still takes no writes after a restart, and says why', async () => {
    state.failWrite = folderRefuses;
    expect(await removeWire('a', 'b')).toBe(true);

    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'suspended', reason: 'store_unwritable' });
    expect(await listDispatcherLinksForUser()).toEqual([expect.objectContaining({ status: 'suspended', reason: 'store_unwritable' })]);

    // The limit the user was told about: with no record at all, it returns once writes do.
    state.failWrite = null;
    agentChanged();
    await waitFor(() => expect(isBound('a', 'b')).toBe(true), SETTLE);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'active' });
  });

  it('holds when the store can\'t even be read at the time of removal', async () => {
    state.failRead = (file) => file.endsWith('dispatcher-connections.json');
    expect(await removeWire('a', 'b')).toBe(false);
    state.failRead = null;
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    await waitFor(() => expect(pendingFile()).toBe(false), SETTLE);
    expect(storeFile().connections).toEqual([]);
    expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b', agentProjectPath: P1 })]);
  });

  it('holds on a store from a newer Clubhouse, which stays unchanged', async () => {
    const body = JSON.stringify({ ...storeFile(), version: 99 });
    fs.writeFileSync(dispatcherConnectionsPath(), body);
    expect(await removeWire('a', 'b')).toBe(false);
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect(await storedPairs()).toEqual([]);
    expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf-8')).toBe(body);
    expect(pendingFile()).toBe(true);
  });

  it('restores nothing past a pending file it can\'t read, and doesn\'t overwrite it', async () => {
    fs.writeFileSync(dispatcherPendingRemovalsPath(), '{ torn');
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect((await call('connect_orchestrators', { from: 'a', to: 'c' })).isError).toBe(true);
    expect(await removeWire('a', 'b')).toBe(true);
    expect(fs.readFileSync(dispatcherPendingRemovalsPath(), 'utf-8')).toBe('{ torn');
    expect(storeFile().connections).toHaveLength(1);
  });

  it('holds when the user removes the pair between connect\'s check and its claim, and the write fails', async () => {
    await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    state.afterRename = () => {
      state.failWrite = storeRefuses;
      markBindingRemovedByUser('a', 'b');
    };
    const result = await call('connect_orchestrators', { from: 'a', to: 'b' });
    expect(result.isError).toBe(true);
    expect(isBound('a', 'b')).toBe(false);
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    await expectRefused();
  });

  it('tombstones only the removed direction and rolls back bindings and tools immediately when that race hits a two-way connect', async () => {
    await call('disconnect_orchestrators', { from: 'a', to: 'b' });
    // Stop watcher so connectOrchestrators itself is solely responsible for recording the tombstone.
    stopWatching?.();
    stopWatching = null;
    state.afterRename = () => markBindingRemovedByUser('a', 'b');
    expect((await call('connect_orchestrators', { from: 'a', to: 'b', two_way: true })).isError).toBe(true);
    expect(isBound('a', 'b')).toBe(false);
    expect(isBound('b', 'a')).toBe(false);
    expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'b' })).toBeUndefined();
    expect(getConnectionDirection({ agentId: 'b' }, { agentId: 'a' })).toBeUndefined();
    expect(await storedPairs()).toEqual([]);
    expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b' })]);
    await restart();
    expect(isBound('a', 'b') || isBound('b', 'a')).toBe(false);
    await expectRefused();
  });

  describe('also_user_wire', () => {
    beforeEach(() => {
      userDraws('a', 'b');
      userDraws('b', 'a');
    });

    it.each([
      ['only the store refuses', storeRefuses],
      ['nothing can be written', folderRefuses],
    ])('%s: a user connection the canvas still lists comes back as the user\'s', async (_name, failWrite) => {
      state.failWrite = failWrite;
      await removeWire('a', 'b');
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(isBound('b', 'a')).toBe(true);
      await rebuildPersistedBindings();
      expect(isBound('a', 'b')).toBe(true);
    });

    it('the Dispatcher can\'t claim or drop the user\'s connection while the removal is pending', async () => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      await restart();
      expect(await storedPairs()).toEqual([]);
      expect(await linkRow('a', 'b')).toBeUndefined();
      expect((await call('disconnect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'not_dispatcher_owned' });
      expect(isBound('a', 'b')).toBe(true);
    });

    it('a user connection stays up, and stays the user\'s, while the store is suspended', async () => {
      state.failWrite = folderRefuses;
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(await linkRow('a', 'b')).toMatchObject({ status: 'suspended', reason: 'store_unwritable', also_user_wire: true });
      expect(await listDispatcherLinksForUser()).toEqual([]);
      state.failWrite = null;
      agentChanged();
      await waitFor(async () => expect(await linkRow('a', 'b')).toMatchObject({ status: 'active' }), SETTLE);
      expect(isBound('a', 'b')).toBe(true);
      expect(JSON.parse(text(await call('disconnect_orchestrators', { from: 'a', to: 'b' }))).links[0].outcome).toBe('kept');
      expect(isBound('a', 'b')).toBe(true);
    });

    it('drawing the pair again ends a pending removal once it can be saved', async () => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      state.failWrite = null;
      userDraws('a', 'b');
      await waitFor(() => {
        expect(storeFile().connections).toEqual([]);
        expect(storeFile().removedByUser).toEqual([]);
        expect(pendingFile()).toBe(false);
      }, SETTLE);
      await restart();
      expect(isBound('a', 'b')).toBe(true);
    });

    it('a redraw folds its tombstone before pending cleanup; interruption preserves the user connection and fails closed', async () => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      expect(pendingFile()).toBe(true);
      state.failWrite = null;

      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      fixture().work.releaseOnClose(release);
      let captured: { store: Buffer; pending: Buffer } | undefined;
      state.beforeRemove = async (file) => {
        if (file !== dispatcherPendingRemovalsPath()) return;
        state.beforeRemove = null;
        captured = {
          store: fs.readFileSync(dispatcherConnectionsPath()),
          pending: fs.readFileSync(dispatcherPendingRemovalsPath()),
        };
        await held;
      };
      let boundaryFailed = false;
      let boundaryError: unknown;
      let drainFailed = false;
      let drainError: unknown;
      try {
        userDraws('a', 'b');
        await waitFor(() => expect(captured).toBeDefined(), SETTLE);
        expect(storeFile().connections).toEqual([]);
        expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b' })]);
        expect(pendingFile()).toBe(true);
        expect(isBound('a', 'b')).toBe(true);
      } catch (error) {
        boundaryFailed = true;
        boundaryError = error;
      } finally {
        release();
        state.beforeRemove = null;
        // Queue behind the fire-and-forget redraw's store lock before any reset.
        try {
          await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
        } catch (error) {
          drainFailed = true;
          drainError = error;
        }
      }
      if (boundaryFailed) throw boundaryError;
      if (drainFailed) throw drainError;
      expect(pendingFile()).toBe(false);
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(storeFile().removedByUser).toEqual([]);

      // Replay the captured disk boundary only after the original operation drained.
      // This models interruption before cleanup, not a successful acknowledged save.
      // restart() retains synthetic canvasWires; it does not test canvas disk persistence.
      stopWatching?.();
      stopWatching = null;
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      // Also retire the full watcher/startup/rebuild tails before replacing the
      // exact crash-boundary bytes. One store barrier alone is not quiescence.
      const owner = fixture();
      owner.epoch!.stop();
      await owner.epoch!.work.settle();
      owner.work.start(() => {
        fs.writeFileSync(dispatcherConnectionsPath(), captured!.store);
        fs.writeFileSync(dispatcherPendingRemovalsPath(), captured!.pending);
        return undefined;
      });
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(await storedPairs()).toEqual([]);
      expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
      expect(isBound('a', 'b')).toBe(true);

      userDraws('a', 'b');
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      expect(pendingFile()).toBe(false);
      expect(storeFile().removedByUser).toEqual([]);
      await restart();
      expect(isBound('a', 'b')).toBe(true);
    });

    it('a redraw rejects failed pending cleanup and retains both removal records', async () => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      const pendingBefore = fs.readFileSync(dispatcherPendingRemovalsPath());
      state.failWrite = null;
      stopWatching?.();
      stopWatching = null;
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      state.beforeRemove = async (file) => {
        if (file !== dispatcherPendingRemovalsPath()) return;
        state.beforeRemove = null;
        throw Object.assign(new Error('EACCES: injected pending cleanup refusal'), { code: 'EACCES' });
      };
      try {
        // Invoke the same listener operation directly so its actual completion is observable.
        // The real event handler discards this boolean; it is not a UI saved acknowledgement.
        userDraws('a', 'b');
        await expect(clearUserRemoval({ agentId: 'a', targetId: 'b' })).rejects.toMatchObject({ code: 'EACCES' });
        expect(storeFile().connections).toEqual([]);
        expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b' })]);
        expect(fs.readFileSync(dispatcherPendingRemovalsPath())).toEqual(pendingBefore);
      } finally {
        state.beforeRemove = null;
      }
      // Retained synthetic canvas wires isolate Dispatcher replay, not canvas persistence.
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
      expect(isBound('a', 'b')).toBe(true);
      userDraws('a', 'b');
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      expect(pendingFile()).toBe(false);
      expect(storeFile().removedByUser).toEqual([]);
    });

    it.each([1, 2])('redraw store write %i failure keeps removal durable across restart', async (failedWrite) => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      const pendingBefore = fs.readFileSync(dispatcherPendingRemovalsPath());
      const storeBefore = fs.readFileSync(dispatcherConnectionsPath());
      stopWatching?.();
      stopWatching = null;
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      let writes = 0;
      state.failWrite = (file) => storeRefuses(file) && ++writes === failedWrite;
      userDraws('a', 'b');
      await expect(clearUserRemoval({ agentId: 'a', targetId: 'b' })).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(writes).toBe(failedWrite);
      if (failedWrite === 1) {
        expect(fs.readFileSync(dispatcherConnectionsPath())).toEqual(storeBefore);
        expect(fs.readFileSync(dispatcherPendingRemovalsPath())).toEqual(pendingBefore);
      } else {
        // The fold committed and pending deletion completed, but target clear did not.
        expect(pendingFile()).toBe(false);
        expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b' })]);
      }
      state.failWrite = null;
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect((await call('connect_orchestrators', { from: 'a', to: 'b' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
      userDraws('a', 'b');
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      expect(storeFile().removedByUser).toEqual([]);
      expect(pendingFile()).toBe(false);
    });

    it('redrawing one pending pair preserves the other pair across restart', async () => {
      expect((await call('connect_orchestrators', { from: 'a', to: 'c' })).isError).not.toBe(true);
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      await removeWire('a', 'c');
      state.failWrite = null;
      userDraws('a', 'b');
      await isRemovalUnsaved({ agentId: 'a', targetId: 'b' });
      expect(pendingFile()).toBe(false);
      expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'c' })]);
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(isBound('a', 'c')).toBe(false);
      expect((await call('connect_orchestrators', { from: 'a', to: 'c' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
    });

    it('a removal callback during redraw cleanup queues behind the fold and is not erased', async () => {
      expect((await call('connect_orchestrators', { from: 'a', to: 'c' })).isError).not.toBe(true);
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      state.failWrite = null;
      let queued = false;
      state.beforeRemove = async (file) => {
        if (file !== dispatcherPendingRemovalsPath()) return;
        state.beforeRemove = null;
        // Runs inside awaited rm. The real listener queues, rather than mutating pending state.
        bindingManager.unbind('a', 'c');
        markBindingRemovedByUser('a', 'c');
        queued = true;
      };
      let boundaryFailed = false;
      let boundaryError: unknown;
      let drainFailed = false;
      let drainError: unknown;
      try {
        userDraws('a', 'b');
        await waitFor(() => expect(queued).toBe(true), SETTLE);
        await isRemovalUnsaved({ agentId: 'a', targetId: 'c' });
        expect(storeFile().removedByUser).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'c' })]);
        expect(pendingFile()).toBe(false);
      } catch (error) {
        boundaryFailed = true;
        boundaryError = error;
      } finally {
        state.beforeRemove = null;
        // Drain even if the callback wait or an assertion failed before its barrier.
        try {
          await isRemovalUnsaved({ agentId: 'a', targetId: 'c' });
        } catch (error) {
          drainFailed = true;
          drainError = error;
        }
      }
      if (boundaryFailed) throw boundaryError;
      if (drainFailed) throw drainError;
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(isBound('a', 'c')).toBe(false);
      expect((await call('connect_orchestrators', { from: 'a', to: 'c' })).isError).toBe(true);
      expect(lastAudit()).toMatchObject({ code: 'removed_by_user' });
    });

    it('drawing the pair while nothing can be saved keeps the Dispatcher refused and leaves the connection', async () => {
      state.failWrite = storeRefuses;
      await removeWire('a', 'b');
      userDraws('a', 'b');
      await restart();
      expect(isBound('a', 'b')).toBe(true);
      expect(await storedPairs()).toEqual([]);
      expect((await controls()).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'a' })).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'b' })).unconfirmed_removals).toEqual([{ from: 'a', to: 'b', saved: true }]);
    expect((await controls({ agent_id: 'c' })).unconfirmed_removals).toBeUndefined();
    });
  });
});

describe('connections between agents that don\'t orchestrate (#3248)', () => {
  it('connections two connected agents across projects, both ways, with a new connection\'s tools', async () => {
    const result = await call('connect_orchestrators', { from: 'worker', to: 'worker2', two_way: true });
    expect(result.isError).toBeFalsy();
    const { links } = JSON.parse(text(result));
    expect(links.map((l: { from: string; to: string; outcome: string }) => `${l.from}>${l.to}:${l.outcome}`)).toEqual(['worker>worker2:created', 'worker2>worker:created']);
    expect(links[0].tools.disabled).toEqual(expect.arrayContaining(['clear_agent', 'compact_agent']));
    expect(links[0].tools.allowed).toEqual(expect.arrayContaining(['send_message', 'wake_agent']));
    expect(isBound('worker', 'worker2') && isBound('worker2', 'worker')).toBe(true);
    expect(await storedPairs()).toEqual(['worker>worker2', 'worker2>worker']);
    expect(lastAudit()).toMatchObject({ tool: 'connect_orchestrators', outcome: 'ok', targets: ['worker', 'worker2'] });
  });

  it('connections an orchestrator to an agent that doesn\'t orchestrate, and sets and removes it', async () => {
    expect((await call('connect_orchestrators', { from: 'a', to: 'worker', allow: ['get_status'] })).isError).toBeFalsy();
    expect(isBound('a', 'worker')).toBe(true);
    expect((await call('set_connection_tools', { from: 'a', to: 'worker', allow: ['send_message'] })).isError).toBeFalsy();
    expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'worker' })).toMatchObject({ setBy: 'dispatcher' });
    expect((await call('disconnect_orchestrators', { from: 'a', to: 'worker' })).isError).toBeFalsy();
    expect(isBound('a', 'worker')).toBe(false);
    expect(await storedPairs()).toEqual([]);
  });

  it('gives each kind of end a refusal of its own', async () => {
    const refusal = async (to: string) => {
      const result = await call('connect_orchestrators', { from: 'worker', to });
      expect(result.isError).toBe(true);
      return { code: lastAudit().code, message: text(result) };
    };
    const cases = [];
    for (const id of ['plain', 'nobody', 'gone', 'helper', 'dispatcher']) cases.push(await refusal(id));
    expect(cases.map((c) => c.code)).toEqual(['not_connected_to_dispatcher', 'unknown_agent', 'unknown_agent', 'helper', 'dispatcher_wire']);
    expect(cases[0].message).toContain('Connect to Dispatcher');
    expect(cases[1].message).toContain('No agent on this computer has the id "nobody"');
    expect(cases[1].message).toContain('Connections can only join agents on this computer.');
    expect(cases[3].message).toContain('is a helper');
    expect(new Set([cases[0].message, cases[1].message, cases[3].message, cases[4].message]).size).toBe(4);
    expect(await storedPairs()).toEqual([]);
  });

  it.each([
    ['off for an end that orchestrated', 'a', { orchestrate: false }],
    ['on for an end that didn\'t', 'worker', { orchestrate: true, connectToDispatcher: true }],
  ])('orchestration turned %s leaves the connection alone', async (_name, id, policy) => {
    await call('connect_orchestrators', { from: 'a', to: 'worker', two_way: true });
    state.policies.set(id, policy);
    agentChanged();
    await rebuildPersistedBindings();
    expect(isBound('a', 'worker') && isBound('worker', 'a')).toBe(true);
    expect(await storedPairs()).toEqual(['a>worker', 'worker>a']);
    expect(await linkRow('a', 'worker')).toMatchObject({ status: 'active' });
    expect((await linkRow('a', 'worker')).reason).toBeUndefined();
    expect(await listDispatcherLinksForUser()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'a', targetId: 'worker', status: 'active' })]));
    // Survives a restart the same way.
    await restart();
    expect(isBound('a', 'worker') && isBound('worker', 'a')).toBe(true);
  });

  it('turning orchestration on creates no connection', async () => {
    state.policies.set('worker', { orchestrate: true, connectToDispatcher: true });
    state.policies.set('worker2', { orchestrate: true, connectToDispatcher: true });
    agentChanged();
    await rebuildPersistedBindings();
    expect(await storedPairs()).toEqual([]);
    expect(isBound('worker', 'worker2')).toBe(false);
  });

  it('lists the connections of an agent that doesn\'t orchestrate, without helper settings for it', async () => {
    await call('connect_orchestrators', { from: 'worker', to: 'c' });
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    const result = await controls({ agent_id: 'worker' });
    expect(result.orchestrators).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.links).toEqual([expect.objectContaining({ from: 'worker', to: 'c', status: 'active', from_name: 'worker-name' })]);
    expect((await controls()).orchestrators.map((o: { id: string }) => o.id)).toEqual(['a', 'b', 'c']);
  });

  it('refuses list_orchestrator_controls for an agent not connected to the Dispatcher', async () => {
    const result = await call('list_orchestrator_controls', { agent_id: 'plain' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Connect to Dispatcher');
  });
});

describe('suspended connections', () => {
  beforeEach(async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
  });

  it.each([
    ['Connect to Dispatcher off', { connectToDispatcher: false }, 'not_connected_to_dispatcher'],
    ['both switches off', { orchestrate: false, connectToDispatcher: false }, 'not_connected_to_dispatcher'],
  ])('%s: the binding goes, the entry stays, readback says why, and it returns', async (_name, policy, reason) => {
    state.policies.set('b', policy);
    agentChanged();
    await waitFor(() => expect(isBound('a', 'b')).toBe(false), SETTLE);
    expect(await storedPairs()).toEqual(['a>b']);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'suspended', reason, reason_agent: 'b' });
    expect(await listDispatcherLinksForUser()).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'b', status: 'suspended', reason })]);

    state.policies.delete('b');
    agentChanged();
    await waitFor(() => expect(isBound('a', 'b')).toBe(true), SETTLE);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'active' });
    expect((await linkRow('a', 'b')).reason).toBeUndefined();
  });

  it('the Dispatcher off: lists nothing, names the reason, restores when on', async () => {
    state.dispatcherOn = false;
    for (const listener of state.dispatcherListeners) listener();
    await waitFor(() => expect(isBound('a', 'b')).toBe(false), SETTLE);
    expect(await storedPairs()).toEqual(['a>b']);
    expect(await listDispatcherLinksForUser()).toEqual([expect.objectContaining({ status: 'suspended', reason: 'dispatcher_off' })]);

    state.dispatcherOn = true;
    for (const listener of state.dispatcherListeners) listener();
    await waitFor(() => expect(isBound('a', 'b')).toBe(true), SETTLE);
  });

  it('stays suspended across a restart, and lets the Dispatcher sever it', async () => {
    state.policies.set('b', { orchestrate: false, connectToDispatcher: false });
    await restart();
    expect(isBound('a', 'b')).toBe(false);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'suspended', reason: 'not_connected_to_dispatcher' });
    expect((await call('disconnect_orchestrators', { from: 'a', to: 'b' })).isError).toBeFalsy();
    expect(await storedPairs()).toEqual([]);
  });

  it('can be removed by the user, and then stays removed', async () => {
    state.policies.set('b', { orchestrate: false, connectToDispatcher: false });
    agentChanged();
    await waitFor(() => expect(isBound('a', 'b')).toBe(false), SETTLE);
    await userRemoves('a', 'b');
    expect(await listDispatcherLinksForUser()).toEqual([]);
    state.policies.delete('b');
    await restart();
    expect(isBound('a', 'b')).toBe(false);
  });

  it.each([
    ['disposed', () => state.agents.set(P1, [agent('a'), agent('b', { disposedAt: '2026-01-01' } as Partial<DurableAgentConfig>), agent('plain')])],
    ['deleted', () => state.agents.set(P1, [agent('a'), agent('plain')])],
    ['became a helper', () => state.agents.set(P1, [agent('a'), agent('b', { parentAgentId: 'a' }), agent('plain')])],
  ])('an end %s: dropped for good', async (_name, change) => {
    change();
    agentChanged();
    await waitFor(async () => expect(await storedPairs()).toEqual([]), SETTLE);
    await waitFor(() => expect(isBound('a', 'b')).toBe(false), SETTLE);
  });

  it('a project unregistered: dropped for good', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'c' });
    state.projects = state.projects.filter((p) => p.path !== P2);
    agentChanged();
    await waitFor(async () => expect(await storedPairs()).toEqual(['a>b']), SETTLE);
    await waitFor(() => expect(isBound('a', 'c')).toBe(false), SETTLE);
  });

  it('an unreadable project: entry and binding stay, and readback says unverified with null endpoint names', async () => {
    state.unreadable.add(P1);
    agentChanged();
    await rebuildPersistedBindings();
    expect(isBound('a', 'b')).toBe(true);
    expect(await storedPairs()).toEqual(['a>b']);
    expect((await readDispatcherConnections())[0].agentProjectPath).toBe(P1);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'unverified', from_name: null, to_name: null });
  });
});

describe('readback', () => {
  it('never claims an external connection', async () => {
    userDraws('b', 'a');
    bindingManager.bind('dispatcher', { targetId: 'a', targetKind: 'agent', label: 'a' });
    await call('connect_orchestrators', { from: 'a', to: 'c' });
    const { links } = await controls();
    expect(links.map((l: { from: string; to: string }) => `${l.from}>${l.to}`)).toEqual(['a>c']);
    expect(links[0]).toMatchObject({ from_name: 'a-name', to_name: 'c-name' });
    expect(await listDispatcherLinksForUser()).toEqual([expect.objectContaining({ agentId: 'a', targetId: 'c', status: 'active' })]);
  });

  it('marks a pair the user also drew, and the card treats it as an ordinary connection', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    userDraws('a', 'b');
    expect(await linkRow('a', 'b')).toMatchObject({ also_user_wire: true });
    expect(await listDispatcherLinksForUser()).toEqual([]);
  });

  it('does not say suspended about a user connection that stays up', async () => {
    await call('connect_orchestrators', { from: 'a', to: 'b' });
    userDraws('a', 'b');
    state.policies.set('b', { connectToDispatcher: false });
    await rebuildPersistedBindings();
    expect(isBound('a', 'b')).toBe(true);
    expect(await linkRow('a', 'b')).toMatchObject({ status: 'suspended', also_user_wire: true });
    expect(await listDispatcherLinksForUser()).toEqual([]);
  });

  it('lists only connected orchestrators, with sources', async () => {
    const { orchestrators, global_cap, max_helpers_ceiling } = await controls();
    expect(orchestrators.map((o: { id: string }) => o.id)).toEqual(['a', 'b', 'c']);
    expect(orchestrators[0]).toMatchObject({ project: 'one', cross_project_helpers: { value: false, source: 'default' }, max_helpers: { value: 5, source: 'default' } });
    expect([global_cap, max_helpers_ceiling]).toEqual([20, 20]);
  });

  it('pages, handles exact boundaries, and refuses a page or audit size past its bound', async () => {
    const first = await controls({ limit: 2 });
    expect(first.orchestrators).toHaveLength(2);
    expect(first.total).toBe(3);
    const second = await controls({ limit: 2, cursor: first.next_cursor });
    expect(second.orchestrators.map((o: { id: string }) => o.id)).toEqual(['c']);
    expect(second.next_cursor).toBeUndefined();
    // Exact boundary values for limit (1, 3 === total, 25) and audit (0, 50).
    expect((await controls({ limit: 3 })).next_cursor).toBeUndefined();
    expect((await listOrchestratorControls('dispatcher', { limit: 1, audit: 0 })).orchestrators).toHaveLength(1);
    expect((await listOrchestratorControls('dispatcher', { limit: 25, audit: 50 })).total).toBe(3);
    for (const bad of [{ limit: 26 }, { limit: 0 }, { limit: 1.5 }, { audit: 51 }, { cursor: 'x' }, { everything: true }]) {
      expect((await call('list_orchestrator_controls', bad)).isError).toBe(true);
    }
    await expect(listOrchestratorControls('dispatcher', { limit: '5' })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(listOrchestratorControls('dispatcher', { limit: 1.5 })).rejects.toMatchObject({ code: 'invalid_args' });
  });

  it('refuses a helper as the agent_id', async () => {
    expect((await call('list_orchestrator_controls', { agent_id: 'helper' })).isError).toBe(true);
  });

  it('returns the newest audit rows first, on request only, from the local telemetry record (#2920)', async () => {
    const { createLocalRecorder } = await import('../telemetry/local-recorder');
    const { createScrubber } = await import('../telemetry/scrubber');
    const { setLocalSink } = await import('../telemetry/facade');
    const recorder = createLocalRecorder({
      dir: path.join(state.base, 'telemetry-record'), fileBase: '2026-11-08T00-00-00.000', level: 'standard', hashSalt: record.salt,
      scrub: createScrubber({ homeDir: os.homedir(), username: 'tester', hostname: 'host' }),
      session: { appVersion: '1.0.0', platform: 'darwin', arch: 'arm64', uiChrome: 'v2' }, flushIntervalMs: 60_000,
    });
    record.recorder = recorder;
    setLocalSink(recorder);
    try {
      await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 2 });
      await call('set_orchestrator_helpers', { agent_id: 'b', max_helpers: 3 });
      expect((await controls()).audit).toBeUndefined();
      const { audit } = await controls({ audit: 1 });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tool: 'set_orchestrator_helpers', actorId: 'dispatcher', targets: ['b'], outcome: 'ok', requested: { max_helpers: 3 } });
      const both = (await controls({ audit: 5 })).audit;
      expect(both.map((r: AuditRow) => r.targets[0])).toEqual(['b', 'a']);
      // A row hashed under another salt (another build's, or from before a reset) can't be matched, so it's left out.
      fs.writeFileSync(path.join(state.base, 'telemetry-record', 'telemetry-2026-11-09T00-00-00.000.jsonl'),
        `${JSON.stringify({ t: 'event', ts: 'later', name: 'clubhouse.audit.dispatcher_control', severity: 'info', attrs: { 'clubhouse.audit.actor.id_hash': '0123456789abcdef', 'clubhouse.audit.outcome': 'ok' }, detail: { tool: 'connect_orchestrators', targets: [] } })}\n`);
      expect((await controls({ audit: 5 })).audit.map((r: AuditRow) => r.targets[0])).toEqual(['b', 'a']);
      // The ids are hashed in the file; only a known agent's hash maps back to it.
      const files = fs.readdirSync(path.join(state.base, 'telemetry-record'));
      const text = files.map((f) => fs.readFileSync(path.join(state.base, 'telemetry-record', f), 'utf-8')).join('');
      expect(text).toContain('clubhouse.audit.dispatcher_control');
      expect(text).not.toMatch(/"targets":\["b"\]/);
    } finally {
      setLocalSink(null);
      record.recorder = null;
      await recorder.stop();
    }
  });
});

describe('audit', () => {
  it('keeps no value the caller supplied beyond a short allowlist', async () => {
    await call('set_orchestrator_helpers', { agent_id: 'x'.repeat(500), max_helpers: 3, note: 'secret text' });
    const row = lastAudit();
    expect(row.targets[0]).toHaveLength(100);
    expect(JSON.stringify(row)).not.toContain('secret text');
    expect(row.requested?.fields).toEqual(['max_helpers', 'note']);
  });

  it('keeps the change and warns when local telemetry recording is off, so nothing records it', async () => {
    audit?.stop();
    const result = JSON.parse(text(await call('set_orchestrator_helpers', { agent_id: 'a', max_helpers: 3 })));
    expect(state.policies.get('a')?.maxHelpers).toBe(3);
    expect(result.audit_warning).toEqual(expect.stringContaining('recording is off'));
  });
});

describe('the store', () => {
  it('moves a corrupt file aside and carries on empty', async () => {
    fs.writeFileSync(dispatcherConnectionsPath(), '{ not json');
    expect(await readDispatcherConnections()).toEqual([]);
    expect(fs.readdirSync(state.base).some((f) => f.startsWith('dispatcher-connections.json.corrupt-'))).toBe(true);
  });

  it('reads a newer store but won\'t rewrite it', async () => {
    const body = JSON.stringify({ version: 99, connections: [{ agentId: 'a', targetId: 'b', agentProjectPath: P1, targetProjectPath: P1, createdBy: 'd' }] });
    fs.writeFileSync(dispatcherConnectionsPath(), body);
    expect(await storedPairs()).toEqual(['a>b']);
    expect((await call('connect_orchestrators', { from: 'b', to: 'c' })).isError).toBe(true);
    expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf-8')).toBe(body);
  });

  it('lives outside the Dispatcher\'s working folder', () => {
    expect(dispatcherConnectionsPath().startsWith(path.join(state.base, 'dispatcher') + path.sep)).toBe(false);
  });
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const promises = await import('fs/promises');
  return { ...actual, promises };
});
