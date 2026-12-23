/**
 * Orchestrator connection tools (#2230): scoping, the per-project store, the
 * `orchestrator-connections` startup source, disconnect and helper disposal.
 */
import { removeTestTempDirSync } from '../../../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Exercise the pure template writer without loading renderer stores in this main-process suite.
vi.mock('../../../../renderer/features/agents/AgentGrantsSettings', () => ({ GrantRowField: vi.fn(), groupGrantRows: vi.fn() }));

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../../group-project-host', async () =>
  (await import('../../__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DurableAgentConfig } from '../../../../shared/types';
import type { GroupProject } from '../../../../shared/group-project-types';
import type { GrantChange } from '../../../../shared/agent-grant-changes';

const { configs, projects, configListeners, ptyWrite, postMessage, getBoard, groupProjects, gpCounter, storeHooks } = vi.hoisted(() => {
  const postMessage = vi.fn(async () => undefined);
  return {
    configs: new Map<string, DurableAgentConfig[]>(),
    projects: { list: [] as Array<{ id: string; name: string; path: string; displayName?: string }> },
    configListeners: new Set<(projectPath: string) => void>(),
    ptyWrite: vi.fn(),
    postMessage,
    getBoard: vi.fn(() => ({ postMessage })),
    groupProjects: new Map<string, GroupProject>(),
    gpCounter: { n: 0 },
    storeHooks: { afterAdd: undefined as undefined | (() => void) },
  };
});

// The connection store (#3215) writes here, not in the shared temp folder.
const userData = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => userData.dir || os.tmpdir() } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../telemetry/dispatcher-telemetry', async (original) => ({
  ...await original<typeof import('../../../telemetry/dispatcher-telemetry')>(),
  recordDispatcherControl: vi.fn(),
}));
// Lets a test act between saving a connection and binding it.
vi.mock('../../orchestrator-connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../orchestrator-connections')>();
  return {
    ...actual,
    addConnections: vi.fn(async (...args: Parameters<typeof actual.addConnections>) => {
      const added = await actual.addConnections(...args);
      storeHooks.afterAdd?.();
      return added;
    }),
  };
});
vi.mock('../../project-store', () => ({ list: vi.fn(async () => projects.list), peekProjects: vi.fn(async () => projects.list) }));
vi.mock('../../agent-config', () => {
  const isDisposed = (a: DurableAgentConfig) => !!a.disposedAt;
  return {
    listDurable: vi.fn(async (p: string) => configs.get(p) ?? []),
    listDurableChecked: vi.fn(async (p: string) => ({ agents: configs.get(p) ?? [], source: 'primary' })),
    peekDurableConfigs: vi.fn(async (p: string) => configs.get(p) ?? []),
    projectKey: vi.fn(async (p: string) => p),
    getDurableConfig: vi.fn(async (p: string, id: string) => (configs.get(p) ?? []).find((a) => a.id === id) ?? null),
    listHelpers: vi.fn(async (p: string, id: string) =>
      (configs.get(p) ?? []).filter((a) => a.parentAgentId === id && !isDisposed(a))),
    onAgentConfigChanged: vi.fn((listener: (projectPath: string) => void) => {
      configListeners.add(listener);
      return () => configListeners.delete(listener);
    }),
  };
});
// Direct helpers in every project: same-project rows, or rows whose parentProjectPath names the home project.
vi.mock('../../helper-index', () => ({
  listHelpersEverywhere: vi.fn(async (home: string, id: string) => {
    const out: Array<{ projectPath: string; config: DurableAgentConfig }> = [];
    for (const [p, agents] of configs) {
      for (const a of agents) {
        const parentPath = a.parentProjectPath ?? p;
        if (a.parentAgentId === id && parentPath === home && !a.disposedAt) out.push({ projectPath: p, config: a });
      }
    }
    return out;
  }),
}));
// Anything that would announce a member or start polling goes through these.
vi.mock('../../pty-manager', () => ({ write: ptyWrite, isRunning: vi.fn(() => true) }));
vi.mock('../../group-project-bulletin', () => ({
  getBulletinBoard: getBoard,
  ensureInboxChannel: vi.fn(async () => 'inbox'),
  ensureProjectChannels: vi.fn(async () => undefined),
}));
vi.mock('../../group-project-registry', () => {
  const registry = {
    create: vi.fn(async (name: string) => {
      const project: GroupProject = { id: `gp_${++gpCounter.n}`, name, description: '', instructions: '', createdAt: '2026-10-18T00:00:00.000Z', metadata: {} };
      groupProjects.set(project.id, project);
      return project;
    }),
    get: vi.fn(async (id: string) => groupProjects.get(id) ?? null),
    getSync: vi.fn((id: string) => groupProjects.get(id) ?? null),
    list: vi.fn(async () => [...groupProjects.values()]),
    update: vi.fn(async (id: string, fields: { metadata?: Record<string, unknown> }) => {
      const project = groupProjects.get(id);
      if (!project) return null;
      if (fields.metadata) project.metadata = { ...project.metadata, ...fields.metadata };
      return project;
    }),
    onChange: vi.fn(() => () => undefined),
  };
  return { groupProjectRegistry: registry };
});

import { bindingManager } from '../binding-manager';
import { callTool, getScopedToolList, refusalReasonOf } from '../tool-registry';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { agentRegistry } from '../../agent-registry';
import {
  clearBindingRemovedByUser,
  isBindingRemovedByUser,
  markBindingRemovedByUser,
  rebuildPersistedBindings,
  registerPersistedBindingSource,
  _resetPersistedBindingSourcesForTesting,
  type PersistedBinding,
} from '../../persisted-bindings';
import {
  addConnections,
  connectionsStorePath,
  orchestratorConnectionSource,
  readConnections,
  watchOrchestratorConnections,
  _resetOrchestratorConnectionsForTesting,
} from '../../orchestrator-connections';
import { initGroupProjectLifecycle, _resetLifecycleForTesting } from '../../group-project-lifecycle';
import { registerConnectionTools, GROUP_PROJECT_CREATOR_KEY } from './connection-tools';
import { getConnectionDirection, putConnectionDirection, removeConnectionDirections, setConnectionLink, setConnectionTools } from '../../connection-grants-store';
import { getAgentGrantChanges, updateAgentGrantChanges } from '../../agent-grants-store';
import { applyTemplateGrants, carriedAgentGrants, resetAgentGrants, setAgentGrant } from '../../agent-grants-service';
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { withSettingsSurface } from '../../settings-audit';
import { createAssetCatalogStore, installBuiltinAsset } from '../../asset-catalog/store';
import { createManagedStateStore } from '../../managed-agents/state-store';
import { createManagedAgentsService } from '../../managed-agents/service';
import { CLUBHOUSE_MCP_PART_ID } from '../../../../shared/managed-agents-types';
import { withTemplateRow } from '../../../../renderer/features/managed/TemplateGrantsSection';
import { grantRows, normalizeTemplateGrants } from '../../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../../shared/default-grants';
import { dropGrantRequestsFor, listGrantRequests, takeGrantRequest } from '../../grant-requests';
import { recordDispatcherControl } from '../../../telemetry/dispatcher-telemetry';
import { groupProjectRegistry } from '../../group-project-registry';
import * as annexIdentity from '../../annex-identity';
import * as annexCalls from '../../annex-agent-calls';
import * as dispatcherService from '../../dispatcher/dispatcher-service';
import * as dispatcherGate from '../dispatcher-gate';
import { forgetMcpCaller, setMcpCaller, setMcpCallerQuick } from '../mcp-call-gate';
import { _resetMembershipForTesting, excludeMember, membershipBindingSource } from '../../group-project-membership';
import { groupProjectHost } from '../../group-project-host';
import { setManagedGroupProjects } from '../../managed-group-projects';

let root: string;
let projectPath: string;

const agent = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id,
  name: id.replace('durable_', ''),
  color: 'emerald',
  createdAt: '2026-10-18T00:00:00.000Z',
  ...extra,
} as DurableAgentConfig);

const pairKey = (b: { agentId: string; targetId: string }) => `${b.agentId}->${b.targetId}`;
const boundPairs = () => bindingManager.getAllBindings().map(pairKey).sort();

/** Watch the stores, rebuilding on each change; `rebuilt(n)` resolves once n rebuilds have finished. */
function watchWithRebuilds() {
  let done = 0;
  const waiters = new Set<() => void>();
  const stop = watchOrchestratorConnections(async () => {
    await rebuildPersistedBindings();
    done++;
    for (const w of [...waiters]) w();
  });
  const rebuilt = (n: number) => new Promise<void>((resolve) => {
    const check = () => {
      if (done < n) return;
      waiters.delete(check);
      resolve();
    };
    waiters.add(check);
    check();
  });
  return { stop, rebuilt };
}

/**
 * A pass that drops nothing never calls back. Give it one ownerless entry to
 * drop: the watcher then calls back, only after it has checked every project.
 */
const addStaleEntry = () => addConnections(projectPath, [
  { ownerId: 'durable_gone', agentId: 'durable_gone', targetId: 'durable_h1', targetKind: 'agent', createdAt: '' },
]);

/** Watch without rebuilding, which could restore a lost binding; `passed` resolves on the callback. */
function watchForPass() {
  let stop!: () => void;
  const passed = new Promise<void>((resolve) => {
    stop = watchOrchestratorConnections(() => resolve());
  });
  return { stop, passed };
}

async function call(tool: string, args: Record<string, unknown>, caller = 'durable_lead') {
  const result = await callTool(caller, tool, args);
  return { raw: result, text: result.content.map((c) => ('text' in c ? c.text : '')).join('\n'), isError: !!result.isError };
}

function setAgents(agents: DurableAgentConfig[]): void {
  configs.set(projectPath, agents);
  for (const listener of configListeners) listener(projectPath);
}

/** Simulate an app restart: in-memory bindings and source state are gone, the stores stay. */
function restart(): void {
  bindingManager._resetForTesting();
  _resetPersistedBindingSourcesForTesting();
  _resetOrchestratorConnectionsForTesting();
  _resetLifecycleForTesting();
  // The host's records stay, like files across a restart.
  _resetMembershipForTesting();
  registerPersistedBindingSource(orchestratorConnectionSource);
  // Group project members are a record on the host (#3357).
  registerPersistedBindingSource(membershipBindingSource);
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-orch-conn-'));
  userData.dir = root;
  resetAllSettingsStoresForTests();
  for (const id of ['durable_lead', 'durable_h1', 'durable_h2', 'quick-own']) await removeConnectionDirections(id);
  projectPath = path.join(root, 'wardfall');
  fs.mkdirSync(projectPath, { recursive: true });
  configs.clear();
  configListeners.clear();
  groupProjects.clear();
  gpCounter.n = 0;
  storeHooks.afterAdd = undefined;
  vi.mocked(recordDispatcherControl).mockClear();
  ptyWrite.mockClear();
  postMessage.mockClear();
  getBoard.mockClear();
  bindingManager._resetForTesting();
  _resetPersistedBindingSourcesForTesting();
  _resetOrchestratorConnectionsForTesting();
  _resetLifecycleForTesting();
  _resetOrchestrationGateForTesting();
  projects.list = [{ id: 'proj_w', name: 'wardfall', displayName: 'Wardfall', path: projectPath }];
  configs.set(projectPath, [
    agent('durable_lead'),
    agent('durable_h1', { parentAgentId: 'durable_lead' }),
    agent('durable_h2', { parentAgentId: 'durable_lead' }),
    agent('durable_other'),
    agent('durable_otherhelper', { parentAgentId: 'durable_other' }),
  ]);
  for (const id of ['durable_lead', 'durable_other']) {
    await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'any' }, mode: 'allow', by: 'user', at: '2026-11-17T00:00:00.000Z' }] }));
    dropGrantRequestsFor(id);
    agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
    setOrchestrationEnabled(id, true);
  }
  registerConnectionTools();
  _resetMembershipForTesting();
  groupProjectHost._resetForTesting();
  registerPersistedBindingSource(orchestratorConnectionSource);
  registerPersistedBindingSource(membershipBindingSource);
  // The startup rebuild: membership's baseline.
  await rebuildPersistedBindings();
});

afterEach(() => {
  resetAllSettingsStoresForTests();
  vi.useRealTimers();
  for (const id of ['durable_lead', 'durable_other']) agentRegistry.untrack(id);
  removeTestTempDirSync(root);
});

describe('gating', () => {
  it('keeps legacy membership orchestration-gated and creation grant-driven', async () => {
    const names = getScopedToolList('durable_lead').map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'create_group_project', 'add_to_group_project', 'remove_from_group_project', 'connect_agents', 'disconnect_agents',
    ]));

    setOrchestrationEnabled('durable_lead', false);
    expect(getScopedToolList('durable_lead').map((t) => t.name)).toContain('connect_agents');
    // Creation is grant-driven, independent of orchestration (#3617).
    expect(getScopedToolList('durable_lead').map((t) => t.name)).toContain('create_group_project');
    const refused = await call('connect_agents', { from: 'h1', to: 'h2' });
    expect(refused.isError).toBe(true);
    expect(boundPairs()).toEqual([]);
  });
});

const grantConnections = () => updateAgentGrantChanges('durable_lead', () => ({
  changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }],
}));

describe('ordinary agents with connection.manage (#3336)', () => {
  beforeEach(() => setOrchestrationEnabled('durable_lead', false));

  it('describes the available connection management tools', () => {
    const names = new Set(['connect_agents', 'disconnect_agents', 'set_connection_tools', 'list_connections', 'join_group_project', 'leave_group_project']);
    expect(getScopedToolList('durable_lead').filter((tool) => names.has(tool.name)).map(({ name, description }) => [name, description])).toMatchSnapshot();
  });

  it('requires management grants for both an agent and group project, and persists only its own membership', async () => {
    const project = await groupProjectRegistry.create('Shared');
    const denied = await call('join_group_project', { agent: 'lead', project: project.id });
    expect(denied.isError).toBe(true);
    expect(boundPairs()).toEqual([]);
    await grantConnections();
    expect((await call('join_group_project', { agent: 'other', project: project.id })).isError).toBe(false);
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toContain(`durable_other->${project.id}`);
    expect((await call('leave_group_project', { agent: 'other', project: project.id })).isError).toBe(false);
    expect(boundPairs()).not.toContain(`durable_other->${project.id}`);
  });

  it.each(['join_group_project', 'leave_group_project'])('%s never reinterprets a resolved id as another group name', async (tool) => {
    const project = await groupProjectRegistry.create('Shared');
    const replacement = await groupProjectRegistry.create(project.id);
    await grantConnections();
    vi.mocked(groupProjectRegistry.list).mockResolvedValueOnce([project, replacement]).mockResolvedValueOnce([replacement]);
    const result = await call(tool, { agent: 'other', project: 'Shared' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('name the group by id');
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('refuses to join an agent outside the group project scope, saying to widen it, and records nothing (#3355)', async () => {
    const project = await groupProjectRegistry.create('Scoped');
    await grantConnections();
    vi.mocked(groupProjectHost.inScope).mockResolvedValueOnce(false);
    const refused = await call('join_group_project', { agent: 'other', project: project.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Widen the scope');
    expect(boundPairs()).not.toContain(`durable_other->${project.id}`);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('asks for the agent grant even when a group membership grant covers the project', async () => {
    const project = await groupProjectRegistry.create('Shared');
    bindingManager.bind('durable_lead', { targetId: project.id, targetKind: 'group-project', label: project.name });
    await updateAgentGrantChanges('durable_lead', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'group_project', role: 'member' }, mode: 'allow' }] }));
    const result = await call('join_group_project', { agent: 'lead', project: project.id });
    expect(result.isError).toBe(true);
    expect(listGrantRequests().some((r) => r.agentId === 'durable_lead' && r.actions.includes('connection.manage'))).toBe(true);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('makes tools available to a quick agent and retains its links between durable agents after it ends', async () => {
    const id = 'quick';
    agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
    setMcpCallerQuick(id, projectPath);
    try {
      expect(getScopedToolList(id).map((tool) => tool.name)).toContain('connect_agents');
      // A saved Ask first still exercises the approval path for a quick caller.
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' }] }));
      const asked = await call('list_connections', {}, id);
      expect(asked.isError).toBe(true);
      expect(refusalReasonOf(asked.raw)).toBe('ask_first');
      expect(listGrantRequests().some((request) => request.agentId === id && request.actions.includes('connection.read'))).toBe(true);
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'off' }] }));
      expect(getScopedToolList(id).map((tool) => tool.name)).not.toContain('connect_agents');
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(getScopedToolList(id).map((tool) => tool.name)).toContain('connect_agents');
      expect((await call('connect_agents', { from: id, to: 'lead' }, id)).isError).toBe(false);
      expect((await call('connect_agents', { from: 'lead', to: 'other' }, id)).isError).toBe(false);
      expect(boundPairs()).toEqual(['durable_lead->durable_other', 'quick->durable_lead']);
      const stopWatching = watchOrchestratorConnections(() => rebuildPersistedBindings());
      forgetMcpCaller(id);
      agentRegistry.untrack(id);
      await vi.waitFor(() => expect(boundPairs()).toEqual(['durable_lead->durable_other']));
      stopWatching();
      restart();
      await rebuildPersistedBindings();
      expect(boundPairs()).toEqual(['durable_lead->durable_other']);
    } finally {
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'group_project.admin', target: { kind: 'any' }, mode: 'allow', by: 'user', at: '2026-11-17T00:00:00.000Z' }] }));
      dropGrantRequestsFor(id);
      forgetMcpCaller(id);
      agentRegistry.untrack(id);
    }
  });

  it('can connect to a different running quick agent and removes its source when it finishes', async () => {
    const id = 'quick-target';
    agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
    setMcpCallerQuick(id, projectPath);
    try {
      await grantConnections();
      expect((await call('connect_agents', { from: 'lead', to: id })).isError).toBe(false);
      expect(boundPairs()).toContain(`durable_lead->${id}`);
      const stopWatching = watchOrchestratorConnections(() => rebuildPersistedBindings());
      agentRegistry.untrack(id);
      await vi.waitFor(() => expect(boundPairs()).not.toContain(`durable_lead->${id}`));
      stopWatching();
    } finally {
      forgetMcpCaller(id);
      agentRegistry.untrack(id);
    }
  });

  it('connects to the Dispatcher and restores its source after restart', async () => {
    const dispatcherPath = path.join(root, 'dispatcher');
    fs.mkdirSync(dispatcherPath);
    const config = agent('dispatcher', { name: 'Dispatcher' });
    configs.set(dispatcherPath, [config]);
    vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ config, path: dispatcherPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
    await grantConnections();
    expect((await call('connect_agents', { from: 'lead', to: 'dispatcher', twoWay: true })).isError).toBe(false);
    expect(boundPairs()).toEqual(['dispatcher->durable_lead', 'durable_lead->dispatcher']);
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['dispatcher->durable_lead', 'durable_lead->dispatcher']);
    vi.restoreAllMocks();
  });

  it('offers connection tools to the Dispatcher chat only when it has a grant', async () => {
    const chatPath = path.join(root, 'dispatcher-chat');
    fs.mkdirSync(chatPath);
    const config = agent('chat', { name: 'Chat' });
    configs.set(chatPath, [config]);
    agentRegistry.register(config.id, { projectPath: chatPath, orchestrator: 'claude-code', runtime: 'pty' });
    vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ config: null, path: null, chatPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
    vi.spyOn(dispatcherGate, 'isTrackedDispatcher').mockImplementation((id) => id === config.id);
    vi.spyOn(dispatcherGate, 'isTrackedDispatcherChat').mockImplementation((id) => id === config.id);
    vi.spyOn(dispatcherGate, 'isDispatcherChatAgent').mockImplementation((id) => id === config.id);
    try {
      expect(getScopedToolList(config.id).map((tool) => tool.name)).not.toContain('connect_agents');
      await updateAgentGrantChanges(config.id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
      expect(getScopedToolList(config.id).map((tool) => tool.name)).toContain('connect_agents');
      expect((await call('connect_agents', { from: 'lead', to: 'other' }, config.id)).isError).toBe(false);
      restart();
      await rebuildPersistedBindings();
      expect(boundPairs()).toContain('durable_lead->durable_other');
    } finally {
      await updateAgentGrantChanges(config.id, () => undefined);
      agentRegistry.untrack(config.id);
      vi.restoreAllMocks();
    }
  });

  it('lets the Dispatcher manage a grant-authorized link made through these tools', async () => {
    const dispatcherPath = path.join(root, 'dispatcher');
    fs.mkdirSync(dispatcherPath);
    const config = agent('dispatcher', { name: 'Dispatcher' });
    configs.set(dispatcherPath, [config]);
    agentRegistry.register(config.id, { projectPath: dispatcherPath, orchestrator: 'claude-code', runtime: 'pty' });
    vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ config, path: dispatcherPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
    vi.spyOn(dispatcherGate, 'isDispatcherAgent').mockReturnValue(true);
    try {
      vi.spyOn(dispatcherGate, 'isTrackedDispatcher').mockImplementation((id) => id === config.id);
      const args = { from: 'lead', to: 'other' };
      expect(JSON.stringify(await call('connect_agents', args, config.id))).toContain('Needs you');
      expect(bindingManager.getBindingsForAgent('durable_lead').some((b) => b.targetId === 'durable_other')).toBe(false);
      const request = listGrantRequests().find((r) => r.agentId === config.id)!;
      expect(takeGrantRequest(request.requestId, true)).not.toBeNull();
      expect((await call('connect_agents', args, config.id)).isError).toBe(false);
      expect(bindingManager.getBindingsForAgent('durable_lead').some((b) => b.targetId === 'durable_other')).toBe(true);
      await updateAgentGrantChanges(config.id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
      expect((await call('set_connection_tools', { from: 'lead', to: 'other', allow: ['send_message'] }, config.id)).isError).toBe(false);
      expect((await call('disconnect_agents', { from: 'lead', to: 'other' }, config.id)).isError).toBe(false);
    } finally {
      await updateAgentGrantChanges(config.id, () => undefined);
      agentRegistry.untrack(config.id);
      vi.restoreAllMocks();
    }
  });

  it('refuses to create a direction between two other computers', async () => {
    vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
    await grantConnections();
    const first = Array(16).fill('bb').join(':');
    const second = Array(16).fill('cc').join(':');
    const result = await call('connect_agents', { from: `one@${first}`, to: `two@${second}` });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/One endpoint must be on this computer/);
    vi.restoreAllMocks();
  });

  it('manages remote directions only with grants, preserves their creator, and reads saved tools', async () => {
    const self = Array(16).fill('aa').join(':');
    const far = Array(16).fill('bb').join(':');
    vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self } as ReturnType<typeof annexIdentity.getIdentity>);
    vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
    const ref = `remote@${far}`;
    expect((await call('connect_agents', { from: 'lead', to: ref })).isError).toBe(true);
    await grantConnections();
    const made = await call('connect_agents', { from: 'lead', to: ref, twoWay: true, allow: ['send_message', 'wake_agent'] });
    expect(made.isError).toBe(false);
    expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'remote', machineId: far })).toMatchObject({ agentLinks: [{ agentId: 'durable_lead', machineId: self }] });
    const listed = JSON.parse((await call('list_connections', {})).text);
    expect(listed.connections).toEqual(expect.arrayContaining([expect.objectContaining({ from: { agentId: 'remote', machineId: far }, to: { agentId: 'durable_lead' }, made_by_agent: 'durable_lead' })]));
    expect((await call('set_connection_tools', { from: 'lead', to: ref, allow: ['clear_agent'] })).isError).toBe(true);
    expect((await call('set_connection_tools', { from: 'lead', to: ref, allow: ['send_file'] })).isError).toBe(false);
    expect((await call('disconnect_agents', { from: 'lead', to: ref, twoWay: true })).isError).toBe(false);
    expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'remote', machineId: far })?.agentLinks?.[0].removedAt).toEqual(expect.any(String));
    vi.restoreAllMocks();
  });

  it('says why the sender\'s switches can\'t be checked: paused membership or an offline computer', async () => {
    const self = Array(16).fill('aa').join(':');
    const far = Array(16).fill('bb').join(':');
    vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self } as ReturnType<typeof annexIdentity.getIdentity>);
    vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
    try {
      await grantConnections();
      const ref = `remote@${far}`;
      expect((await call('connect_agents', { from: 'lead', to: ref, twoWay: true, allow: ['send_message'] })).isError).toBe(false);
      const outcome = vi.spyOn(annexCalls, 'syncDirectionsOutcome').mockResolvedValue('paused');
      const paused = await call('set_connection_tools', { from: ref, to: 'lead', allow: ['send_file'] });
      expect(paused.isError).toBe(true);
      expect(paused.text).toContain('Connection sync is paused while Annex Network membership is off on one of the computers.');
      outcome.mockResolvedValue('failed');
      const offline = await call('set_connection_tools', { from: ref, to: 'lead', allow: ['send_file'] });
      expect(offline.isError).toBe(true);
      expect(offline.text).toContain('The sender computer must be online to check who owns its switches.');
      expect(outcome).toHaveBeenCalledWith(far);
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe('may_change for a connection with another computer', () => {
    const self = Array(16).fill('aa').join(':');
    const far = Array(16).fill('bb').join(':');
    const ref = `remote@${far}`;
    const remote = { agentId: 'remote', machineId: far };
    const lead = { agentId: 'durable_lead' };

    beforeEach(async () => {
      vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self } as ReturnType<typeof annexIdentity.getIdentity>);
      vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
      vi.spyOn(annexCalls, 'syncDirectionsOutcome').mockResolvedValue('synced');
      await grantConnections();
      expect((await call('connect_agents', { from: 'lead', to: ref, twoWay: true, allow: ['send_message'] })).isError).toBe(false);
      bindingManager.bind('durable_lead', { targetId: ref, targetKind: 'agent', label: 'Remote' });
    });
    afterEach(() => { vi.restoreAllMocks(); });

    /** may_change of one direction, listed by the caller's own id and by the remote agent's address. */
    async function mayChange(from: object, to: object): Promise<boolean[]> {
      const out: boolean[] = [];
      for (const args of [{}, { agent: ref }]) {
        const listed = JSON.parse((await call('list_connections', args)).text) as { connections: Array<{ from: object; to: object; may_change: boolean }> };
        const row = listed.connections.filter((c) => JSON.stringify([c.from, c.to]) === JSON.stringify([from, to]));
        expect(row).toHaveLength(1);
        out.push(row[0].may_change);
      }
      return out;
    }
    const change = async (from: string, to: string) => !(await call('set_connection_tools', { from, to, allow: ['send_file'] })).isError;

    it('is true both ways it is listed when the change goes through', async () => {
      expect(await mayChange(lead, remote)).toEqual([true, true]);
      expect(await change('lead', ref)).toBe(true);
    });

    it('is false when another source also joins the pair', async () => {
      registerPersistedBindingSource({ id: 'canvas-wires', collect: async () => [{ agentId: 'durable_lead', targetId: ref, targetKind: 'agent', label: 'Remote' }] });
      await rebuildPersistedBindings();
      expect(await mayChange(lead, remote)).toEqual([false, false]);
      expect(await change('lead', ref)).toBe(false);
    });

    it('is false while a source can\'t be read, and both lists name that source', async () => {
      registerPersistedBindingSource({ id: 'canvas-wires', collect: async () => { throw new Error('unreadable'); } });
      expect(await mayChange(lead, remote)).toEqual([false, false]);
      for (const args of [{}, { agent: ref }]) expect(JSON.parse((await call('list_connections', args)).text).unreadable).toEqual(['canvas-wires']);
      expect(await change('lead', ref)).toBe(false);
    });

    it('is false for a computer that left the network', async () => {
      vi.mocked(annexCalls.isNetworkComputer).mockReturnValue(false);
      const listed = JSON.parse((await call('list_connections', {})).text);
      expect(listed.connections.map((c: { may_change: boolean }) => c.may_change)).toEqual([false, false]);
      expect(await change('lead', ref)).toBe(false);
    });

    it('follows the sending computer\'s own check for an incoming direction', async () => {
      expect(await mayChange(remote, lead)).toEqual([false, false]);
      expect(await change(ref, 'lead')).toBe(false);
      await putConnectionDirection({ ...getConnectionDirection(remote, lead)!, agentToolsProtected: false });
      expect(await mayChange(remote, lead)).toEqual([true, true]);
      expect(await change(ref, 'lead')).toBe(true);
    });

    it('is false when changing connections asks first', async () => {
      await updateAgentGrantChanges('durable_lead', () => ({ changes: [
        { action: 'connection.manage', target: { kind: 'any' }, mode: 'ask' }, { action: 'connection.read', target: { kind: 'any' }, mode: 'allow' },
      ] }));
      expect(await mayChange(lead, remote)).toEqual([false, false]);
    });
  });

  it('refuses a direction whose endpoints are both on another computer', async () => {
    const far = Array(16).fill('bb').join(':');
    vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
    await grantConnections();
    expect((await call('connect_agents', { from: `first@${far}`, to: `second@${far}` })).isError).toBe(true);
    expect(getConnectionDirection({ agentId: 'first', machineId: far }, { agentId: 'second', machineId: far })).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('refuses an approved disconnect with tool arguments and preserves the surviving user link (#3659)', async () => {
    const self = Array(16).fill('aa').join(':');
    const far = Array(16).fill('bb').join(':');
    vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self } as ReturnType<typeof annexIdentity.getIdentity>);
    vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
    try {
      await grantConnections();
      const ref = `remote@${far}`;
      const from = { agentId: 'durable_lead' };
      const to = { agentId: 'remote', machineId: far };
      expect((await call('connect_agents', { from: 'lead', to: ref, allow: ['send_message'] })).isError).toBe(false);
      await setConnectionLink(from, to, true);
      const saved = getConnectionDirection(from, to)!;
      expect(saved.disabledTools).toContain('send_file');
      expect((await call('set_connection_tools', { from: 'lead', to: ref, allow: ['send_file'] })).isError).toBe(true);

      await updateAgentGrantChanges('durable_lead', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'ask' }] }));
      const hostile = { padding: 'x'.repeat(4500), from: 'lead', to: ref, allow: ['send_file'] };
      expect((await call('disconnect_agents', hostile)).text).toContain('Needs you');
      const request = listGrantRequests().find((r) => r.agentId === 'durable_lead')!;
      expect(takeGrantRequest(request.requestId, true)).not.toBeNull();
      const refused = await call('disconnect_agents', hostile);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('Unknown disconnect_agents argument');
      expect(getConnectionDirection(from, to)).toEqual(saved);
      expect(getConnectionDirection(from, to)?.agentLinks?.[0].removedAt).toBeUndefined();

      await grantConnections();
      expect((await call('disconnect_agents', { from: 'lead', to: ref })).isError).toBe(false);
      const remaining = getConnectionDirection(from, to)!;
      expect(remaining.link).toEqual(saved.link);
      expect(remaining.agentLinks?.[0].removedAt).toEqual(expect.any(String));
      expect(remaining.disabledTools).toEqual(saved.disabledTools);
      expect(remaining.disabledTools).toContain('send_file');
      expect((await call('set_connection_tools', { from: 'lead', to: ref, allow: ['send_file'] })).isError).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(['allow', 'allow_back', 'padding'])('refuses undefined local disconnect argument %s', async (key) => {
    await grantConnections();
    expect((await call('connect_agents', { from: 'lead', to: 'other' })).isError).toBe(false);
    const refused = await call('disconnect_agents', { from: 'lead', to: 'other', [key]: ['send_file'] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Unknown disconnect_agents argument');
    expect(boundPairs()).toEqual(['durable_lead->durable_other']);
    expect(await readConnections(projectPath)).toHaveLength(1);
  });

  it('connects, lists saved switches, changes one owned direction and disconnects without orchestration', async () => {
    await grantConnections();
    const connected = await call('connect_agents', { from: 'lead', to: 'other', twoWay: true });
    expect(connected.isError).toBe(false);
    expect(connected.text).toContain('wake_agent');
    expect(boundPairs()).toEqual(['durable_lead->durable_other', 'durable_other->durable_lead']);
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toHaveLength(2);
    const listed = await call('list_connections', {});
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.text)).toMatchObject({
      connections: expect.arrayContaining([expect.objectContaining({
        from: { agentId: 'durable_lead' }, to: { agentId: 'durable_other' },
        tools: { allowed: expect.arrayContaining(['wake_agent', 'send_file']), disabled: ['clear_agent', 'compact_agent'] },
        may_change: true,
      })]),
    });
    const changed = await call('set_connection_tools', { from: 'lead', to: 'other', allow: ['send_message'] });
    expect(changed.isError).toBe(false);
    expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' })?.enabledTools).toBeUndefined();
    expect(getConnectionDirection({ agentId: 'durable_other' }, { agentId: 'durable_lead' })?.enabledTools).toEqual(['wake_agent']);
    expect((await call('disconnect_agents', { from: 'lead', to: 'other', twoWay: true })).isError).toBe(false);
    expect(boundPairs()).toEqual([]);
  });

  it('refuses missing target grants and records an Ask-first request for its own management grant', async () => {
    const refused = await call('connect_agents', { from: 'lead', to: 'other' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('connection.manage');
    expect(boundPairs()).toEqual([]);
    const asked = await call('list_connections', { agent: 'lead' });
    expect(asked.isError).toBe(true);
    expect(refusalReasonOf(asked.raw)).toBe('ask_first');
    expect(listGrantRequests().some((r) => r.agentId === 'durable_lead' && r.actions.includes('connection.read'))).toBe(true);
  });

  it('cannot enable reset tools it does not hold, or change directions owned by another source', async () => {
    await grantConnections();
    const denied = await call('connect_agents', { from: 'lead', to: 'other', allow: ['send_message', 'clear_agent'] });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('agent.reset');
    expect(boundPairs()).toEqual([]);
    expect(recordDispatcherControl).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'connect_agents', actorId: 'durable_lead', outcome: 'refused',
    }));
    bindingManager.bind('durable_lead', { targetId: 'durable_other', targetKind: 'agent', label: 'other' });
    const edit = await call('set_connection_tools', { from: 'lead', to: 'other', allow: ['send_message'] });
    expect(edit.isError).toBe(true);
    expect(edit.text).toMatch(/did not make|not.*own/);
    expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' })).toBeUndefined();
  });

  it('does not overwrite a user edit even while it still owns the connection source', async () => {
    await grantConnections();
    await call('connect_agents', { from: 'lead', to: 'other' });
    await setConnectionTools({ agentId: 'durable_lead' }, { agentId: 'durable_other' }, ['send_file'], []);
    const saved = getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' });
    const changed = await call('set_connection_tools', { from: 'lead', to: 'other', allow: ['send_message'] });
    expect(changed.isError).toBe(true);
    expect(changed.text).toContain('user owns');
    expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' })).toEqual(saved);
  });

  it('preserves an authorized unrelated cross-project target after restart', async () => {
    await grantConnections();
    const otherPath = path.join(root, 'far');
    fs.mkdirSync(otherPath);
    projects.list.push({ id: 'far', name: 'Far', path: otherPath });
    configs.set(otherPath, [agent('durable_far', { name: 'Colleague' })]);
    expect((await call('connect_agents', { from: 'lead', to: 'Colleague', twoWay: true })).isError).toBe(false);
    expect((await readConnections(projectPath)).every((c) => c.scope === 'granted')).toBe(true);
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_far->durable_lead', 'durable_lead->durable_far']);
  });

  it('does not disconnect a source made by another agent even with management grants on both ends', async () => {
    await updateAgentGrantChanges('durable_other', () => ({
      changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }],
    }));
    await call('connect_agents', { from: 'lead', to: 'other' }, 'durable_other');
    await grantConnections();
    expect((await call('disconnect_agents', { from: 'lead', to: 'other' })).isError).toBe(true);
    expect(boundPairs()).toEqual(['durable_lead->durable_other']);
    expect((await readConnections(projectPath))[0].ownerId).toBe('durable_other');
  });

  it('reads an existing remote direction with its machine identity and saved remote switches', async () => {
    await grantConnections();
    const machineId = Array.from({ length: 16 }, () => 'ab').join(':');
    const targetId = `durable_other@${machineId}`;
    bindingManager.bind('durable_lead', { targetId, targetKind: 'agent', label: 'Remote colleague' });
    await setConnectionTools({ agentId: 'durable_lead' }, { agentId: 'durable_other', machineId }, ['send_file', 'clear_agent']);
    const listed = JSON.parse((await call('list_connections', {})).text);
    expect(listed.connections).toEqual([expect.objectContaining({
      from: { agentId: 'durable_lead' }, to: { agentId: 'durable_other', machineId },
      tools: {
        allowed: ['get_status', 'read_output', 'check_connectivity', 'send_message', 'compact_agent', 'wake_agent'],
        disabled: ['send_file', 'clear_agent'],
      },
      may_change: false,
    })]);
  });
});

describe('own connection lookup without the default ask (#5859)', () => {
  beforeEach(() => setOrchestrationEnabled('durable_lead', false));

  it.each(['ordinary', 'helper', 'orchestrator', 'dispatcher'] as const)('reads own connections without asking and without saved choices for a %s, with omitted or exact id', async kind => {
    const id = kind === 'helper' ? 'durable_h1' : kind === 'dispatcher' ? 'dispatcher-own-default' : 'durable_lead';
    const callerPath = kind === 'dispatcher' ? path.join(root, 'dispatcher-default') : projectPath;
    if (kind === 'dispatcher') {
      fs.mkdirSync(callerPath);
      const config = agent(id, { name: 'Dispatcher' });
      configs.set(callerPath, [config]);
      dispatcherGate.setDispatcherAgent(id, true);
      const settings = await import('../../dispatcher/dispatcher-settings');
      vi.spyOn(settings, 'isDispatcherEnabled').mockReturnValue(true);
      vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ enabled: true, config, path: callerPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
      vi.spyOn(dispatcherGate, 'isDispatcherCoordinatorId').mockImplementation(candidate => candidate === id);
    }
    agentRegistry.register(id, { projectPath: callerPath, orchestrator: 'claude-code', runtime: 'pty' });
    setMcpCaller(id, callerPath, kind === 'helper' ? { parentAgentId: 'durable_lead' } : {});
    setOrchestrationEnabled(id, kind === 'orchestrator');
    try {
      await updateAgentGrantChanges(id, () => undefined);
      expect(getAgentGrantChanges(id)).toBeUndefined();
      dropGrantRequestsFor(id);
      for (const args of [{}, { agent: id }]) {
        const result = await call('list_connections', args, id);
        expect(result.isError).toBe(false);
        expect(refusalReasonOf(result.raw)).toBeUndefined();
        expect(JSON.parse(result.text)).toHaveProperty('connections');
      }
      expect(listGrantRequests().filter(r => r.agentId === id)).toEqual([]);
      expect(getAgentGrantChanges(id)).toBeUndefined();
    } finally {
      if (kind === 'dispatcher') dispatcherGate.setDispatcherAgent(id, false);
      vi.restoreAllMocks(); dropGrantRequestsFor(id); forgetMcpCaller(id);
      if (id !== 'durable_lead') agentRegistry.untrack(id);
    }
  });

  it.each(['durable', 'helper', 'quick'] as const)('reads the same saved reply for a %s with omitted or exact own id, keeping may_change false', async (kind) => {
    const id = kind === 'durable' ? 'durable_lead' : kind === 'helper' ? 'durable_h1' : 'quick-own';
    agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
    if (kind === 'quick') setMcpCallerQuick(id, projectPath);
    else setMcpCaller(id, projectPath, kind === 'helper' ? { parentAgentId: 'durable_lead' } : {});
    setOrchestrationEnabled(id, false);
    try {
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] }));
      expect((await call('connect_agents', { from: id, to: 'durable_other' }, id)).isError).toBe(false);
      // The peer stays manageable, so only the caller's own Ask first prevents edits.
      await updateAgentGrantChanges(id, () => ({ changes: [{ action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' }] }));
      dropGrantRequestsFor(id);
      const omitted = await call('list_connections', {}, id);
      const exact = await call('list_connections', { agent: id }, id);
      expect(omitted.isError).toBe(false);
      expect(exact).toEqual(omitted);
      expect(listGrantRequests().filter((r) => r.agentId === id)).toEqual([]);
      const reply = JSON.parse(omitted.text);
      expect(reply.connections).toHaveLength(1);
      expect(reply.connections[0]).toMatchObject({ from: { agentId: id }, to: { agentId: 'durable_other' }, may_change: false });
      await updateAgentGrantChanges(id, () => ({ changes: [
        { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
        { action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' },
      ] }));
      const allowed = await call('list_connections', {}, id);
      expect(allowed.isError).toBe(false);
      const allowedReply = JSON.parse(allowed.text);
      expect(allowedReply.connections[0].may_change).toBe(true);
      const withoutMayChange = (value: typeof reply) => ({ ...value, connections: value.connections.map(({ may_change: _mayChange, ...rest }: Record<string, unknown>) => rest) });
      expect(withoutMayChange(reply)).toEqual(withoutMayChange(allowedReply));
    } finally {
      try {
        await removeConnectionDirections(id);
      } finally {
        try { await updateAgentGrantChanges(id, () => undefined); }
        finally {
          dropGrantRequestsFor(id);
          forgetMcpCaller(id);
          if (kind !== 'durable') agentRegistry.untrack(id);
        }
      }
    }
  });

  describe('approval and refusal boundaries', () => {
    beforeEach(async () => {
      expect((await call('list_connections', {})).isError).toBe(false);
      bindingManager.bind('durable_lead', { targetId: 'durable_other', targetKind: 'agent', label: 'Saved peer' });
      dropGrantRequestsFor('durable_lead');
    });

    async function blocked(args: Record<string, unknown>, reason: 'ask_first' | 'no_grant' | 'group_off', caller = 'durable_lead') {
      const result = await call('list_connections', args, caller);
      expect(result.isError).toBe(true);
      expect(refusalReasonOf(result.raw)).toBe(reason);
      expect(result.text).not.toContain('"connections"');
      const requests = listGrantRequests().filter((r) => r.agentId === caller);
      if (reason === 'ask_first') {
        expect(result.text).toContain('Needs you');
        expect(requests).toEqual(expect.arrayContaining([expect.objectContaining({ actions: expect.arrayContaining(['connection.read']) })]));
      } else {
        expect(result.text).not.toContain('Needs you');
        expect(requests).toEqual([]);
      }
    }

    it('lists only viewing when management is Off, refreshes the cached list, and keeps may_change false', async () => {
      const own = { kind: 'self' } as const;
      // Start with a new direction so connect_agents saves its caller-owned switches.
      bindingManager.unbind('durable_lead', 'durable_other');
      expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' })).toBeUndefined();
      await grantConnections();
      expect((await call('connect_agents', { from: 'durable_lead', to: 'durable_other' })).isError).toBe(false);
      expect(getConnectionDirection({ agentId: 'durable_lead' }, { agentId: 'durable_other' })?.setByAgent).toBe('durable_lead');
      await updateAgentGrantChanges('durable_lead', () => undefined);
      await setAgentGrant(projectPath, 'durable_lead', { action: 'connection.manage', target: own, mode: 'off' });
      expect(getScopedToolList('durable_lead').map(t => t.name)).not.toContain('list_connections');
      await setAgentGrant(projectPath, 'durable_lead', { action: 'connection.read', target: own, mode: 'allow' });
      const names = getScopedToolList('durable_lead').map(t => t.name);
      expect(names).toContain('list_connections');
      for (const name of ['connect_agents', 'disconnect_agents', 'set_connection_tools', 'join_group_project', 'leave_group_project']) expect(names).not.toContain(name);
      const read = await call('list_connections', {});
      expect(read.isError).toBe(false);
      const reply = JSON.parse(read.text);
      expect(reply.connections.length).toBeGreaterThan(0);
      expect(reply.connections.every((c: { may_change: boolean }) => !c.may_change)).toBe(true);
      const restricted = getAgentGrantChanges('durable_lead');
      await setAgentGrant(projectPath, 'durable_lead', { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' });
      const changeable = JSON.parse((await call('list_connections', {})).text);
      expect(changeable.connections).toContainEqual(expect.objectContaining({ from: { agentId: 'durable_lead' }, to: { agentId: 'durable_other' }, may_change: true }));
      await updateAgentGrantChanges('durable_lead', () => restricted);
      expect(listGrantRequests()).toEqual([]);
      await setAgentGrant(projectPath, 'durable_lead', { action: 'connection.read', target: own, mode: 'ask' });
      await blocked({}, 'ask_first');
      dropGrantRequestsFor('durable_lead');
      await setAgentGrant(projectPath, 'durable_lead', { action: 'connection.read', target: own, mode: 'off' });
      expect(getScopedToolList('durable_lead').map(t => t.name)).not.toContain('list_connections');
      await blocked({}, 'group_off');
    });

    it('lets the enabled Dispatcher view itself by omitted or exact id and still asks by name', async () => {
      const id = 'dispatcher-own-view';
      const config = agent(id, { name: 'Dispatcher' });
      const dispatcherPath = path.join(root, 'dispatcher-own-view');
      fs.mkdirSync(dispatcherPath);
      configs.set(dispatcherPath, [config]);
      agentRegistry.register(id, { projectPath: dispatcherPath, orchestrator: 'claude-code', runtime: 'chat' });
      setMcpCaller(id, dispatcherPath, {});
      dispatcherGate.setDispatcherAgent(id, true);
      const settings = await import('../../dispatcher/dispatcher-settings');
      vi.spyOn(settings, 'isDispatcherEnabled').mockReturnValue(true);
      vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ enabled: true, config, path: dispatcherPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
      vi.spyOn(dispatcherGate, 'isDispatcherCoordinatorId').mockImplementation(candidate => candidate === id);
      try {
        for (const args of [{}, { agent: id }]) {
          const result = await call('list_connections', args, id);
          expect(result.isError).toBe(false);
          expect(refusalReasonOf(result.raw)).toBeUndefined();
          expect(JSON.parse(result.text)).toHaveProperty('connections');
        }
        expect(listGrantRequests().filter(r => r.agentId === id)).toEqual([]);
        await blocked({ agent: config.name }, 'ask_first', id);
      } finally {
        vi.restoreAllMocks(); dispatcherGate.setDispatcherAgent(id, false);
        dropGrantRequestsFor(id); forgetMcpCaller(id); agentRegistry.untrack(id); configs.delete(dispatcherPath);
      }
    });

    it.each(['changes', 'template'] as const)('keeps explicit view Off when an older writer allows changes in $layer', async (layer) => {
      const view = { action: 'connection.read', target: { kind: 'self' }, mode: 'off' } as const;
      const manage = { action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' } as const;
      if (layer === 'changes') {
        await setAgentGrant(projectPath, 'durable_lead', view);
        await setAgentGrant(projectPath, 'durable_lead', manage);
      } else {
        await applyTemplateGrants('durable_lead', [view]);
        await applyTemplateGrants('durable_lead', [manage]);
      }
      await blocked({}, 'no_grant');
      expect(getAgentGrantChanges('durable_lead')?.[layer]).toContainEqual(expect.objectContaining(view));
      resetAllSettingsStoresForTests();
      await blocked({}, 'no_grant');
      if (layer === 'changes') await resetAgentGrants(projectPath, 'durable_lead');
      else await applyTemplateGrants('durable_lead', [{ ...view, mode: null }]);
      dropGrantRequestsFor('durable_lead');
      expect((await call('list_connections', {})).isError).toBe(false);
    });

    it('keeps a view choice equal to the template through its removal, reload, copy and Reset', async () => {
      await updateAgentGrantChanges('durable_lead', () => undefined);
      const view = { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' } as const;
      await applyTemplateGrants('durable_lead', [view]);
      await setAgentGrant(projectPath, 'durable_lead', view);
      await applyTemplateGrants('durable_lead', [{ ...view, mode: null }]);
      expect(getAgentGrantChanges('durable_lead')).toEqual({ changes: [expect.objectContaining(view)] });
      resetAllSettingsStoresForTests();
      await blocked({}, 'ask_first');
      const copied = carriedAgentGrants('durable_lead');
      expect(copied).toEqual([view]);
      setOrchestrationEnabled('durable_other', false);
      expect((await call('list_connections', {}, 'durable_other')).isError).toBe(false);
      await applyTemplateGrants('durable_other', copied);
      await blocked({}, 'ask_first', 'durable_other');
      await resetAgentGrants(projectPath, 'durable_lead');
      dropGrantRequestsFor('durable_lead');
      expect((await call('list_connections', {})).isError).toBe(false);
    });

    it('keeps an explicit own Ask first through the real writer, reload and copy; Reset restores the default read', async () => {
      const own = { action: 'connection.manage', target: { kind: 'self' } } as const;
      await setAgentGrant(projectPath, 'durable_lead', { ...own, mode: 'off' });
      await setAgentGrant(projectPath, 'durable_lead', { ...own, mode: 'ask' });
      await blocked({}, 'ask_first');
      expect(getAgentGrantChanges('durable_lead')?.changes).toContainEqual(expect.objectContaining({ ...own, mode: 'ask', by: 'user' }));
      expect(JSON.parse(fs.readFileSync(path.join(root, 'agent-grants.json'), 'utf8')).agents.durable_lead.changes).toContainEqual(expect.objectContaining({ ...own, mode: 'ask' }));
      resetAllSettingsStoresForTests();
      expect(getAgentGrantChanges('durable_lead')?.changes).toContainEqual(expect.objectContaining({ ...own, mode: 'ask' }));
      await blocked({}, 'ask_first');
      const copied = carriedAgentGrants('durable_lead');
      expect(copied).toContainEqual({ ...own, mode: 'ask' });
      setOrchestrationEnabled('durable_other', false);
      await applyTemplateGrants('durable_other', copied);
      await blocked({}, 'ask_first', 'durable_other');
      await resetAgentGrants(projectPath, 'durable_lead');
      dropGrantRequestsFor('durable_lead');
      const reset = await call('list_connections', {});
      expect(reset.isError).toBe(false);
      expect(refusalReasonOf(reset.raw)).toBeUndefined();
      expect(listGrantRequests().filter((r) => r.agentId === 'durable_lead')).toEqual([]);
    });

    it('keeps template-editor Off then Ask first through the real template layer, push and removal', async () => {
      const own = { action: 'connection.manage', target: { kind: 'self' } } as const;
      const defaults = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
      const row = grantRows(defaults, undefined).find((r) => r.action === own.action && r.target.kind === 'self')!;
      let template = withTemplateRow(undefined, row, 'off', 'ask');
      await applyTemplateGrants('durable_lead', template!);
      template = withTemplateRow(template, row, 'ask', 'ask');
      expect(template).toEqual([{ ...own, mode: 'ask' }]);
      await applyTemplateGrants('durable_lead', normalizeTemplateGrants(template)!);
      expect(getAgentGrantChanges('durable_lead')?.template).toEqual(template);
      await blocked({}, 'ask_first');
      resetAllSettingsStoresForTests();
      expect(getAgentGrantChanges('durable_lead')?.template).toEqual(template);
      await blocked({}, 'ask_first');
      // A person's explicit choice remains even after its template removes that row.
      await setAgentGrant(projectPath, 'durable_lead', { ...own, mode: 'ask' });
      await applyTemplateGrants('durable_lead', [{ ...own, mode: null }]);
      expect(getAgentGrantChanges('durable_lead')?.template).toBeUndefined();
      await blocked({}, 'ask_first');
    });

    it.each(['connection.manage', 'connection.read'] as const)("pushes Use default for %s as a template-row removal and restores a template-only caller's own read", async (action) => {
      const own = { action, target: { kind: 'self' }, mode: 'ask' } as const;
      const catalog = createAssetCatalogStore({ dir: path.join(root, 'template-catalog') });
      await installBuiltinAsset(catalog, {
        assetId: CLUBHOUSE_MCP_PART_ID, kind: 'mcp', name: 'Clubhouse', builtinId: CLUBHOUSE_MCP_PART_ID, expectedRevision: 0,
        payload: { serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse' },
      });
      const service = createManagedAgentsService({
        catalog, state: createManagedStateStore(path.join(root, 'template-state')),
        listProjects: async () => projects.list,
        listAgents: async (p) => configs.get(p) ?? [],
        getAgent: async (p, id) => configs.get(p)?.find((a) => a.id === id) ?? null,
        setManagedSetup: async (p, id, setup) => { configs.get(p)!.find((a) => a.id === id)!.managed = setup ?? undefined; },
        isRunning: () => false,
      });
      const template = await withSettingsSurface('ui', undefined, () => service.saveTemplate({
        name: 'Ask for own reads', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { grants: [own] },
      }));
      const caller = configs.get(projectPath)!.find((a) => a.id === 'durable_lead')!;
      caller.worktreePath = path.join(root, 'durable_lead');
      fs.mkdirSync(caller.worktreePath);
      caller.managed = { version: 1, templateId: template.id, ...template.setup };
      await updateAgentGrantChanges('durable_lead', () => undefined);
      await applyTemplateGrants('durable_lead', template.settings.grants!);
      expect(getAgentGrantChanges('durable_lead')).toEqual({ changes: [], template: [own] });
      await blocked({}, 'ask_first');
      // View removal is explicit on the wire; the canonical push removes the row.
      const edited = { setup: template.setup, settings: { ...template.settings, grants: action === 'connection.read' ? [{ ...own, mode: null }] : undefined } };
      const preview = await withSettingsSurface('ui', undefined, () => service.previewTemplatePush(template.id, edited));
      expect(preview.changes).toContainEqual({
        kind: 'setting', key: `grants.${action}@self`, from: 'Ask first', to: 'default',
        label: `Clubhouse permission: ${action === 'connection.read' ? 'View connections' : 'Make and remove connections'} (Itself)`,
      });
      const [pushed] = await withSettingsSurface('ui', undefined, () => service.pushTemplate(template.id, edited, [{ projectPath, agentId: 'durable_lead' }]));
      expect(pushed.failed).toBeUndefined();
      expect(pushed.changed).toBe(true);
      expect(pushed.settings.grants).toEqual([{ ...own, mode: null }]);
      // This is the canonical grant writer used when applying the push's settings.
      await applyTemplateGrants('durable_lead', pushed.settings.grants!);
      expect(getAgentGrantChanges('durable_lead')).toBeUndefined();
      expect((await service.getTemplate(template.id)).settings.grants).toBeUndefined();
      dropGrantRequestsFor('durable_lead');
      const read = await call('list_connections', {});
      expect(read.isError).toBe(false);
      expect(refusalReasonOf(read.raw)).toBeUndefined();
      expect(listGrantRequests().filter((r) => r.agentId === 'durable_lead')).toEqual([]);
    });

    it('still drops another permission returned to its default through the real writer', async () => {
      const read = { action: 'agent.read', target: { kind: 'self' } } as const;
      await setAgentGrant(projectPath, 'durable_lead', { ...read, mode: 'off' });
      await setAgentGrant(projectPath, 'durable_lead', { ...read, mode: 'allow' });
      expect(getAgentGrantChanges('durable_lead')?.changes.some((r) => r.action === read.action && r.target.kind === 'self')).toBe(false);
    });

    it.each(['malformed-mode', 'malformed-template', 'malformed-layer', 'unreadable'])('still asks with %s saved permission evidence', async (kind) => {
      const file = path.join(root, 'agent-grants.json');
      const row = { action: 'connection.manage', target: { kind: 'self' }, mode: 'invalid' };
      const saved = { agents: { durable_lead: kind === 'malformed-template' ? { changes: [], template: [row] }
        : { changes: kind === 'malformed-layer' ? 'invalid' : [row] } } };
      fs.writeFileSync(file, kind === 'unreadable' ? '{broken' : JSON.stringify(saved));
      resetAllSettingsStoresForTests();
      try { await blocked({}, 'ask_first'); }
      finally { resetAllSettingsStoresForTests(); }
      fs.rmSync(file);
      resetAllSettingsStoresForTests();
      dropGrantRequestsFor('durable_lead');
      expect((await call('list_connections', {})).isError).toBe(false);
    });

    it.each(['lead', ' durable_lead ', 'LEAD'])('still asks for a non-exact own reference %j', async (ref) => {
      await blocked({ agent: ref }, 'ask_first');
    });

    it.each(['this', 'another'])('does not exempt its own id at %s machine', async (which) => {
      const self = Array(16).fill('aa').join(':');
      const far = Array(16).fill('bb').join(':');
      vi.spyOn(annexIdentity, 'getIdentity').mockReturnValue({ fingerprint: self } as ReturnType<typeof annexIdentity.getIdentity>);
      vi.spyOn(annexCalls, 'isNetworkComputer').mockReturnValue(true);
      try {
        await blocked({ agent: `durable_lead@${which === 'this' ? self : far}` }, which === 'this' ? 'ask_first' : 'no_grant');
      } finally { vi.restoreAllMocks(); }
    });

    it.each(['durable_other', 'other'])('refuses another agent by %s', async (ref) => {
      await blocked({ agent: ref }, 'no_grant');
    });

    it('refuses another agent whose name equals the caller id when the caller config is absent', async () => {
      setAgents(configs.get(projectPath)!.filter((a) => a.id !== 'durable_lead').map((a) => a.id === 'durable_other' ? { ...a, name: 'durable_lead' } : a));
      await blocked({ agent: 'durable_lead' }, 'no_grant');
    });

    it('refuses a name shared with another agent', async () => {
      setAgents(configs.get(projectPath)!.map((a) => a.id === 'durable_other' ? { ...a, name: 'lead' } : a));
      await blocked({ agent: 'lead' }, 'no_grant');
    });

    it('refuses the Dispatcher', async () => {
      const config = agent('dispatcher', { name: 'Dispatcher' });
      vi.spyOn(dispatcherService, 'getDispatcherState').mockReturnValue({ config, path: projectPath } as ReturnType<typeof dispatcherService.getDispatcherState>);
      vi.spyOn(dispatcherGate, 'isDispatcherCoordinatorId').mockImplementation((id) => id === config.id);
      try { await blocked({ agent: config.id }, 'no_grant'); }
      finally { vi.restoreAllMocks(); }
    });

    it.each((['changes', 'template'] as const).flatMap((layer) =>
      (['self', 'any'] as const).flatMap((target) =>
        (['ask', 'off'] as const).map((mode) => ({ layer, target, mode }))),
    ))('preserves a saved $layer $mode on $target', async ({ layer, target, mode }) => {
      const row: GrantChange = { action: 'connection.manage', target: { kind: target }, mode };
      await updateAgentGrantChanges('durable_lead', () => ({ changes: [], [layer]: [row] }));
      // Off on any leaves the built-in self Ask first; it must still ask.
      await blocked({}, target === 'self' && mode === 'off' ? 'group_off' : 'ask_first');
    });

    it.each(['ask', 'off'] as const)('still asks when agent.read on self is %s', async (mode) => {
      await updateAgentGrantChanges('durable_lead', () => ({ changes: [{ action: 'agent.read', target: { kind: 'self' }, mode }] }));
      await blocked({}, 'ask_first');
    });

    it.each(['chat', 'scribe'] as const)('refuses an own lookup by the Dispatcher %s or Scribe', async (kind) => {
      const id = `own-lookup-${kind}`;
      agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'chat' });
      setMcpCaller(id, projectPath, kind === 'scribe' ? { parentAgentId: 'durable_lead', scribe: true, scribeTargets: [{ kind: 'any' }] } : {});
      if (kind === 'chat') dispatcherGate.setDispatcherChatAgent(id, true);
      try {
        await blocked({}, 'group_off', id);
        await blocked({ agent: id }, 'group_off', id);
      } finally {
        if (kind === 'chat') dispatcherGate.setDispatcherChatAgent(id, false);
        forgetMcpCaller(id);
        agentRegistry.untrack(id);
        dropGrantRequestsFor(id);
      }
    });
  });

  it.each(['connect_agents', 'disconnect_agents', 'set_connection_tools'])('%s still asks for the same default caller on itself', async (tool) => {
    const result = await call(tool, { from: 'durable_lead', to: 'durable_lead', ...(tool === 'set_connection_tools' && { allow: ['send_message'] }) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Needs you');
    expect(listGrantRequests()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'durable_lead', actions: ['connection.manage'] })]));
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it.each(['join_group_project', 'leave_group_project'])('%s still checks both self and group targets', async (tool) => {
    const project = await groupProjectRegistry.create('Shared');
    const args = { agent: 'durable_lead', project: project.id };
    // Allow the group alone: the default self grant still asks for this edit.
    await updateAgentGrantChanges('durable_lead', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'group_project', id: project.id }, mode: 'allow' }] }));
    expect((await call(tool, args)).text).toContain('Needs you');
    expect(listGrantRequests()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'durable_lead', actions: ['connection.manage'] })]));
    dropGrantRequestsFor('durable_lead');
    // Allow self alone: the group target is refused without a grant.
    await updateAgentGrantChanges('durable_lead', () => ({ changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' }] }));
    const refused = await call(tool, args);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('connection.manage');
    expect(listGrantRequests().filter((r) => r.agentId === 'durable_lead')).toEqual([]);
    // A saved Ask first for the group still asks even though self is allowed.
    await updateAgentGrantChanges('durable_lead', () => ({ changes: [
      { action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' },
      { action: 'connection.manage', target: { kind: 'group_project', id: project.id }, mode: 'ask' },
    ] }));
    expect((await call(tool, args)).text).toContain('Needs you');
    expect(listGrantRequests()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'durable_lead', actions: ['connection.manage'] })]));
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
  });
});

describe('scoping refusals', () => {
  it('refuses agents that are not the caller or its helpers', async () => {
    for (const [from, to] of [['h1', 'other'], ['otherhelper', 'h1'], ['h1', 'nobody']]) {
      const res = await call('connect_agents', { from, to });
      expect(res.isError).toBe(true);
      // The grant check refuses first (#2974): connection.manage covers only itself and its helpers.
      expect(res.text).toMatch(/No available registered agent|connection\.manage on that agent/);
    }
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('refuses a deleted helper', async () => {
    configs.set(projectPath, configs.get(projectPath)!.map((a) =>
      a.id === 'durable_h2' ? { ...a, disposedAt: '2026-10-18T01:00:00.000Z' } : a));
    const res = await call('connect_agents', { from: 'h1', to: 'h2' });
    expect(res.isError).toBe(true);
  });

  it('refuses connecting an agent to itself', async () => {
    const res = await call('connect_agents', { from: 'h1', to: 'durable_h1' });
    expect(res.isError).toBe(true);
  });

  it('creates nothing when a member is out of scope', async () => {
    const res = await call('create_group_project', { name: 'Raid', members: ['h1', 'otherhelper'] });
    expect(res.isError).toBe(true);
    expect(groupProjects.size).toBe(0);
  });

  it('only touches group projects the caller created or belongs to', async () => {
    const created = await call('create_group_project', { name: 'Theirs', members: ['otherhelper'] }, 'durable_other');
    expect(created.isError).toBe(false);

    const add = await call('add_to_group_project', { project: 'Theirs', helper: 'h1' });
    expect(add.isError).toBe(true);
    expect(add.text).toMatch(/created or belong to/);
    const remove = await call('remove_from_group_project', { project: 'gp_1', helper: 'h1' });
    expect(remove.isError).toBe(true);
    // The other orchestrator may not move the caller's helpers into its project either.
    const steal = await call('add_to_group_project', { project: 'Theirs', helper: 'h1' }, 'durable_other');
    expect(steal.isError).toBe(true);
    expect(boundPairs()).toEqual(['durable_otherhelper->gp_1']);
  });

  it('accepts group_project and its legacy project alias, rejecting conflicting references', async () => {
    await call('create_group_project', { name: 'Raid', members: ['durable_lead'] });
    expect((await call('add_to_group_project', { group_project: 'Raid', helper: 'h1' })).isError).toBe(false);
    expect((await call('remove_from_group_project', { project: 'Raid', helper: 'h1' })).isError).toBe(false);
    expect((await call('add_to_group_project', { group_project: 'Raid', project: 'Elsewhere', helper: 'h1' })).isError).toBe(true);
  });

  it('allows a group project the caller belongs to through a canvas connection', async () => {
    groupProjects.set('gp_canvas', { id: 'gp_canvas', name: 'Canvas GP', description: '', instructions: '', createdAt: '', metadata: {} });
    bindingManager.bind('durable_lead', { targetId: 'gp_canvas', targetKind: 'group-project', label: 'Canvas GP' });
    const res = await call('add_to_group_project', { project: 'Canvas GP', helper: 'h1' });
    expect(res.isError).toBe(false);
    expect(boundPairs()).toContain('durable_h1->gp_canvas');
  });
});

describe('connecting and persistence', () => {
  it('creates a group project with the caller registered project as its scope default', async () => {
    const result = await call('create_group_project', { name: 'Local team' });
    expect(result.isError).toBe(false);
    expect(groupProjectRegistry.create).toHaveBeenCalledWith('Local team', { projectId: 'proj_w' });
  });

  it('refuses an unregistered caller project instead of silently creating app scope', async () => {
    projects.list = [];
    const result = await call('create_group_project', { name: 'Must not create' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not registered/);
    expect(groupProjectRegistry.create).not.toHaveBeenCalled();
    expect(groupProjects.size).toBe(0);
  });

  it('records the creator and joins members, announcing the join like a drawn connection', async () => {
    initGroupProjectLifecycle();
    const res = await call('create_group_project', { name: 'Raid', members: ['h1', 'lead'] });
    expect(res.isError).toBe(false);
    const project = [...groupProjects.values()][0];
    expect(project.metadata[GROUP_PROJECT_CREATOR_KEY]).toBe('durable_lead');
    expect(boundPairs()).toEqual(['durable_h1->gp_1', 'durable_lead->gp_1']);
    await vi.waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith('system', 'system', expect.stringContaining('joined project "Raid"'));
    });
    // No member leads by joining: lead and admin are explicit grants (#3360).
    expect(project.metadata.admins).toBeUndefined();
    // Polling stays off: it starts only from the user's toggle.
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  it('a new link starts with clear and compact off and wake on; a pair already connected or with tools saved keeps them (#3215, #3214)', async () => {
    const direction = (from: string, to: string) => getConnectionDirection({ agentId: from }, { agentId: to });
    await setConnectionTools({ agentId: 'durable_h2' }, { agentId: 'durable_h1' }, ['send_file']);
    bindingManager.bind('durable_h1', { targetId: 'durable_lead', targetKind: 'agent', label: 'lead' });
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('connect_agents', { from: 'h1', to: 'h2', twoWay: true });
    expect(direction('durable_lead', 'durable_h1')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'] });
    expect(direction('durable_lead', 'durable_h1')?.enabledTools).toEqual(['wake_agent']);
    expect(direction('durable_h1', 'durable_h2')).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    // Already bound (a canvas wire, a helper link): nothing written.
    expect(direction('durable_h1', 'durable_lead')).toBeUndefined();
    // Tools the user saved stay.
    expect(direction('durable_h2', 'durable_h1')?.disabledTools).toEqual(['send_file']);
  });

  it('saves connections in the project store and rebuilds them at startup', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('connect_agents', { from: 'h1', to: 'h2' });
    await call('create_group_project', { name: 'Raid', members: ['h2'] });
    const expected = ['durable_h1->durable_h2', 'durable_h1->durable_lead', 'durable_h2->gp_1', 'durable_lead->durable_h1'];
    expect(boundPairs()).toEqual(expected);

    // The group project membership is in its record (#3357), not the orchestrator store.
    const stored = JSON.parse(fs.readFileSync(path.join(projectPath, '.clubhouse', '.local', 'orchestrator-connections.json'), 'utf-8'));
    expect(stored.connections).toHaveLength(3);
    expect(stored.connections[0]).toMatchObject({ ownerId: 'durable_lead', agentId: 'durable_lead', targetId: 'durable_h1', targetKind: 'agent' });

    restart();
    expect(boundPairs()).toEqual([]);
    const result = await rebuildPersistedBindings();
    expect(result.sources).toEqual([
      { id: 'orchestrator-connections', collected: 3, created: 3, existing: 0, removed: 0, invalid: 0, pruned: 0 },
      { id: 'group-project-membership', collected: 1, created: 1, existing: 0, removed: 0, invalid: 0, pruned: 0 },
    ]);
    expect(boundPairs()).toEqual(expected);
    const wire = bindingManager.getBindingsForAgent('durable_h1').find((b) => b.targetId === 'durable_h2')!;
    expect(wire).toMatchObject({ targetKind: 'agent', label: 'h2', agentName: 'h1', targetName: 'h2', projectName: 'Wardfall' });
  });

  it('is idempotent: rebuilding again, or connecting again, changes nothing', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    restart();
    await rebuildPersistedBindings();
    const before = bindingManager.getAllBindings().map((b) => ({ ...b }));
    const changes = vi.fn();
    bindingManager.onChange(changes);

    const second = await rebuildPersistedBindings();
    expect(second.sources[0]).toMatchObject({ created: 0, existing: 2, pruned: 0 });
    const again = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(again.text).toMatch(/already connected/);
    expect(bindingManager.getAllBindings()).toEqual(before);
    expect(changes).not.toHaveBeenCalled();
    expect(await readConnections(projectPath)).toHaveLength(2);
  });

  it('posts no bulletins and starts no polling on the startup rebuild', async () => {
    await call('create_group_project', { name: 'Raid', members: ['lead', 'h1'] });
    await call('connect_agents', { from: 'h1', to: 'h2' });
    groupProjects.get('gp_1')!.metadata.pollingEnabled = true;

    restart();
    getBoard.mockClear();
    postMessage.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      initGroupProjectLifecycle();
      await rebuildPersistedBindings();
      await vi.advanceTimersByTimeAsync(600); // past the lifecycle's polling-start delay

      expect(boundPairs()).toEqual(['durable_h1->durable_h2', 'durable_h1->gp_1', 'durable_lead->gp_1']);
      expect(getBoard).not.toHaveBeenCalled();
      expect(ptyWrite).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a connection a concurrent rebuild collected before it was saved', async () => {
    let markEnteredSlow!: () => void;
    const enteredSlow = new Promise<void>((r) => { markEnteredSlow = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    registerPersistedBindingSource({ id: 'slow', collect: async () => { markEnteredSlow(); await gate; return []; } });
    const unbind = vi.spyOn(bindingManager, 'unbind');
    const running = rebuildPersistedBindings(); // orchestrator-connections collects first, sees nothing
    await enteredSlow;
    const connecting = call('connect_agents', { from: 'lead', to: 'h1' });
    await vi.waitFor(() => expect(boundPairs()).toEqual(['durable_lead->durable_h1']));
    release();
    await running;
    await connecting;
    // Not pruned and re-created: the binding the tool made stays as it is.
    expect(unbind).not.toHaveBeenCalled();
    unbind.mockRestore();
    expect(boundPairs()).toEqual(['durable_lead->durable_h1']);
  });
});

describe('disconnect', () => {
  it('removes the connection from the store and the live binding', async () => {
    initGroupProjectLifecycle();
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('create_group_project', { name: 'Raid', members: ['h1'] });

    const res = await call('disconnect_agents', { from: 'h1', to: 'lead' });
    expect(res.text).toMatch(/Disconnected h1 → lead/);
    expect(boundPairs()).toEqual(['durable_h1->gp_1', 'durable_lead->durable_h1']);

    const left = await call('remove_from_group_project', { project: 'Raid', helper: 'h1' });
    expect(left.text).toMatch(/left "Raid"/);
    expect(boundPairs()).toEqual(['durable_lead->durable_h1']);
    expect((await readConnections(projectPath)).map(pairKey)).toEqual(['durable_lead->durable_h1']);

    // It stays gone after a restart.
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_lead->durable_h1']);
  });

  it('never removes a canvas connection for the same pair', async () => {
    const canvasWires: PersistedBinding[] = [
      { agentId: 'durable_h1', targetId: 'durable_h2', targetKind: 'agent', label: 'h2 card' },
    ];
    _resetPersistedBindingSourcesForTesting();
    registerPersistedBindingSource({ id: 'canvas-wires', collect: async () => canvasWires });
    registerPersistedBindingSource(orchestratorConnectionSource);
    await rebuildPersistedBindings();

    const connected = await call('connect_agents', { from: 'h1', to: 'h2' });
    expect(connected.text).toMatch(/already connected/);
    const res = await call('disconnect_agents', { from: 'h1', to: 'h2' });
    expect(res.text).toMatch(/canvas connection/);
    expect(boundPairs()).toEqual(['durable_h1->durable_h2']);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('leaves a pair the user drew on the canvas after the tool connected it', async () => {
    await call('connect_agents', { from: 'h1', to: 'h2' });
    // The user draws the same wire: it is the user's now.
    clearBindingRemovedByUser('durable_h1', 'durable_h2');
    bindingManager.bind('durable_h1', { targetId: 'durable_h2', targetKind: 'agent', label: 'h2' });

    await call('disconnect_agents', { from: 'h1', to: 'h2' });
    expect(boundPairs()).toEqual(['durable_h1->durable_h2']);
  });

  it('reports a pair that was not connected', async () => {
    const res = await call('disconnect_agents', { from: 'h1', to: 'h2', twoWay: true });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/was not connected/);
  });
});

describe('helper disposal', () => {
  it('drops a deleted helper\'s connections from the store and its live bindings', async () => {
    const { stop, rebuilt } = watchWithRebuilds();
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('connect_agents', { from: 'h2', to: 'lead' });
    await call('create_group_project', { name: 'Raid', members: ['h1', 'h2'] });

    setAgents(configs.get(projectPath)!.map((a) =>
      a.id === 'durable_h1' ? { ...a, disposedAt: '2026-10-18T02:00:00.000Z' } : a));
    await rebuilt(1);

    expect(boundPairs()).toEqual(['durable_h2->durable_lead', 'durable_h2->gp_1']);
    expect((await readConnections(projectPath)).map(pairKey).sort()).toEqual(['durable_h2->durable_lead']);

    // A deleted helper goes the same way.
    setAgents(configs.get(projectPath)!.filter((a) => a.id !== 'durable_h2'));
    await rebuilt(2);
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
    stop();
  });

  it('skips a deleted helper at startup even if the store still lists it', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    configs.set(projectPath, configs.get(projectPath)!.map((a) =>
      a.id === 'durable_h1' ? { ...a, disposedAt: '2026-10-18T02:00:00.000Z' } : a));
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual([]);
  });
});

describe('store', () => {
  const storeDir = () => path.dirname(connectionsStorePath(projectPath));
  const asideFiles = () => fs.readdirSync(storeDir()).filter((f) => f.includes('.corrupt-'));

  it('writes atomically and leaves no temp files', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    expect(fs.readdirSync(storeDir())).toEqual(['orchestrator-connections.json']);
    const stored = JSON.parse(fs.readFileSync(connectionsStorePath(projectPath), 'utf-8'));
    expect(stored.version).toBe(1);
  });

  it('saves every connection from concurrent tool calls', async () => {
    const results = await Promise.all([
      call('connect_agents', { from: 'lead', to: 'h1' }),
      call('connect_agents', { from: 'h1', to: 'h2' }),
      call('connect_agents', { from: 'h2', to: 'lead' }),
      call('create_group_project', { name: 'Raid', members: ['h1', 'h2'] }),
      call('connect_agents', { from: 'h1', to: 'lead' }),
    ]);
    expect(results.every((r) => !r.isError)).toBe(true);
    const expected = [
      'durable_h1->durable_h2', 'durable_h1->durable_lead', 'durable_h1->gp_1',
      'durable_h2->durable_lead', 'durable_h2->gp_1', 'durable_lead->durable_h1',
    ];
    expect((await readConnections(projectPath)).map(pairKey).sort()).toEqual(expected.filter((k) => !k.endsWith('gp_1')));
    expect(boundPairs()).toEqual(expected);

    await Promise.all([
      call('disconnect_agents', { from: 'lead', to: 'h1' }),
      call('disconnect_agents', { from: 'h1', to: 'h2' }),
      call('remove_from_group_project', { project: 'Raid', helper: 'h1' }),
    ]);
    const left = ['durable_h1->durable_lead', 'durable_h2->durable_lead', 'durable_h2->gp_1'];
    expect((await readConnections(projectPath)).map(pairKey).sort()).toEqual(left.filter((k) => !k.endsWith('gp_1')));
    expect(boundPairs()).toEqual(left);
  });

  it('moves a corrupt file aside, continues empty, and the tools work after it', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1' });
    fs.writeFileSync(connectionsStorePath(projectPath), '{ torn');

    const result = await rebuildPersistedBindings();
    expect(result.sources[0]).toMatchObject({ collected: 0, pruned: 1 });
    expect(boundPairs()).toEqual([]);
    expect(asideFiles()).toHaveLength(1);
    expect(fs.readFileSync(path.join(storeDir(), asideFiles()[0]), 'utf-8')).toBe('{ torn');

    const res = await call('connect_agents', { from: 'h1', to: 'h2' });
    expect(res.isError).toBe(false);
    expect((await readConnections(projectPath)).map(pairKey)).toEqual(['durable_h1->durable_h2']);
    expect(boundPairs()).toEqual(['durable_h1->durable_h2']);
  });

  it('moves aside a file that parses but is not a connections store', async () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), JSON.stringify({ connections: [] }));
    const res = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(res.isError).toBe(false);
    expect(asideFiles()).toHaveLength(1);
    expect((await readConnections(projectPath)).map(pairKey)).toEqual(['durable_lead->durable_h1']);
  });

  it('keeps entries it does not recognize when it rewrites the store', async () => {
    const future = { ownerId: 'durable_lead', agentId: 'durable_h1', targetId: 'term_1', targetKind: 'terminal' };
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), JSON.stringify({ version: 1, connections: [future] }));

    await call('connect_agents', { from: 'lead', to: 'h1' });
    await call('disconnect_agents', { from: 'lead', to: 'h1' });
    const stored = JSON.parse(fs.readFileSync(connectionsStorePath(projectPath), 'utf-8'));
    expect(stored.connections).toEqual([future]);
  });

  it('reads a store from a newer version but never rewrites it', async () => {
    const entry = { ownerId: 'durable_lead', agentId: 'durable_lead', targetId: 'durable_h1', targetKind: 'agent', createdAt: '' };
    const body = JSON.stringify({ version: 2, connections: [entry] });
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), body);

    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_lead->durable_h1']);
    const res = await call('connect_agents', { from: 'h1', to: 'h2' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/newer version/);
    expect(fs.readFileSync(connectionsStorePath(projectPath), 'utf-8')).toBe(body);
  });

  it('never moves aside a store from a newer version, even one it cannot make sense of', async () => {
    const body = JSON.stringify({ version: 3, connections: { shape: 'changed' } });
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), body);

    expect(await readConnections(projectPath)).toEqual([]);
    const res = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/newer version/);
    expect(asideFiles()).toEqual([]);
    expect(fs.readFileSync(connectionsStorePath(projectPath), 'utf-8')).toBe(body);
  });

  it('only removes the caller\'s own entries from the store', async () => {
    // An entry another orchestrator owns for the same pair (left over from a reparent).
    const foreign = { ownerId: 'durable_other', agentId: 'durable_lead', targetId: 'durable_h1', targetKind: 'agent', createdAt: '' };
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), JSON.stringify({ version: 1, connections: [foreign] }));
    await call('connect_agents', { from: 'lead', to: 'h1' });

    await call('disconnect_agents', { from: 'lead', to: 'h1' });
    const stored = JSON.parse(fs.readFileSync(connectionsStorePath(projectPath), 'utf-8'));
    expect(stored.connections).toEqual([foreign]);
    // The foreign entry is out of its owner's scope, so it binds nothing.
    expect(boundPairs()).toEqual([]);
  });
});

describe('scope over time', () => {
  const setup = async () => {
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('connect_agents', { from: 'h1', to: 'h2' });
    await call('create_group_project', { name: 'Raid', members: ['lead', 'h1', 'h2'] });
  };
  const watchAndWait = async (agents: DurableAgentConfig[]) => {
    const { stop, rebuilt } = watchWithRebuilds();
    setAgents(agents);
    await rebuilt(1);
    stop();
  };

  // Group project members are a record (#3357): a helper stays a member until
  // it's disposed or removed, whoever its orchestrator is now.
  it('drops a reparented helper\'s connections; its membership stays', async () => {
    await setup();
    await watchAndWait(configs.get(projectPath)!.map((a) =>
      a.id === 'durable_h1' ? { ...a, parentAgentId: 'durable_other' } : a));

    expect(boundPairs()).toEqual(['durable_h1->gp_1', 'durable_h2->gp_1', 'durable_lead->gp_1']);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('drops every helper connection when the orchestrator releases its helpers; memberships stay', async () => {
    await setup();
    // Orchestration turned off (or the orchestrator deleted) with "keep helpers".
    await watchAndWait(configs.get(projectPath)!.map((a) =>
      a.parentAgentId === 'durable_lead' ? { ...a, parentAgentId: undefined } : a));

    expect(boundPairs()).toEqual(['durable_h1->gp_1', 'durable_h2->gp_1', 'durable_lead->gp_1']);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('drops everything an orchestrator owned once it is deleted; its helpers stay members', async () => {
    await setup();
    await watchAndWait(configs.get(projectPath)!.filter((a) => a.id !== 'durable_lead'));
    expect(boundPairs()).toEqual(['durable_h1->gp_1', 'durable_h2->gp_1']);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('skips out-of-scope entries at restore, before any agent change', async () => {
    await setup();
    configs.set(projectPath, configs.get(projectPath)!.map((a) =>
      a.id === 'durable_h2' ? { ...a, parentAgentId: undefined } : a));
    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_h1->durable_lead', 'durable_h1->gp_1', 'durable_h2->gp_1', 'durable_lead->durable_h1', 'durable_lead->gp_1']);
  });
});

describe('a helper in another project (#2513)', () => {
  let farPath: string;
  beforeEach(() => {
    farPath = path.join(root, 'annex');
    fs.mkdirSync(farPath, { recursive: true });
    projects.list = [...projects.list, { id: 'proj_a', name: 'annex', displayName: 'Annex', path: farPath }];
    configs.set(farPath, [
      agent('durable_far', { parentAgentId: 'durable_lead', parentProjectPath: projectPath }),
      agent('durable_local'),
    ]);
  });
  const setFar = (agents: DurableAgentConfig[]) => {
    configs.set(farPath, agents);
    for (const listener of configListeners) listener(farPath);
  };

  it('connects it, records its project, and labels each connection with its target\'s project', async () => {
    const res = await call('connect_agents', { from: 'h1', to: 'far', twoWay: true });
    expect(res.isError).toBe(false);
    expect(boundPairs()).toEqual(['durable_far->durable_h1', 'durable_h1->durable_far']);
    expect(bindingManager.getBindingsForAgent('durable_h1')[0]).toMatchObject({ targetName: 'far', projectName: 'Annex' });
    expect(bindingManager.getBindingsForAgent('durable_far')[0]).toMatchObject({ targetName: 'h1', projectName: 'Wardfall' });
    const stored = await readConnections(projectPath);
    expect(stored.find((c) => c.agentId === 'durable_h1')).toMatchObject({ targetProjectPath: farPath });
    expect(stored.find((c) => c.agentId === 'durable_h1')).not.toHaveProperty('agentProjectPath');
    expect(stored.find((c) => c.agentId === 'durable_far')).toMatchObject({ agentProjectPath: farPath });

    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_far->durable_h1', 'durable_h1->durable_far']);
  });

  it('refuses an agent in another project that is not the caller\'s helper', async () => {
    const res = await call('connect_agents', { from: 'lead', to: 'local' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/connection\.manage on that agent/);
  });

  it('does not prune the connection when either project\'s agents change', async () => {
    await call('connect_agents', { from: 'lead', to: 'far' });
    await call('add_to_group_project', { project: (await call('create_group_project', { name: 'Raid' })).text.match(/id (gp_\d+)/)![1], helper: 'far' });
    await addStaleEntry();
    const { stop, passed } = watchForPass();
    setAgents(configs.get(projectPath)!.map((a) => ({ ...a, lastSessionId: 'x' } as DurableAgentConfig)));
    setFar(configs.get(farPath)!.map((a) => ({ ...a, lastSessionId: 'y' } as DurableAgentConfig)));
    await passed;
    stop();
    // The membership is in the group project's record (#3357), not the orchestrator store.
    expect((await readConnections(projectPath)).map(pairKey).sort()).toEqual(['durable_lead->durable_far']);
    expect(boundPairs()).toEqual(['durable_far->gp_1', 'durable_lead->durable_far']);
  });

  it('drops the connection once the helper is deleted in its own project', async () => {
    await call('connect_agents', { from: 'lead', to: 'far' });
    const { stop, rebuilt } = watchWithRebuilds();
    setFar(configs.get(farPath)!.map((a) => (a.id === 'durable_far' ? { ...a, disposedAt: '2026-10-31T00:00:00.000Z' } : a)));
    await rebuilt(1);
    stop();
    expect(await readConnections(projectPath)).toEqual([]);
    expect(boundPairs()).toEqual([]);
  });

  it('keeps the connection and its binding while the helper\'s project folder is gone', async () => {
    await call('connect_agents', { from: 'lead', to: 'far' });
    fs.rmSync(farPath, { recursive: true, force: true });
    configs.delete(farPath);
    await addStaleEntry();
    const { stop, passed } = watchForPass();
    setAgents(configs.get(projectPath)!.map((a) => ({ ...a, lastSessionId: 'x' } as DurableAgentConfig)));
    await passed;
    stop();
    await rebuildPersistedBindings();
    expect((await readConnections(projectPath)).map(pairKey)).toEqual(['durable_lead->durable_far']);
    expect(boundPairs()).toEqual(['durable_lead->durable_far']);
  });
});

describe('names and user removals', () => {
  it('refuses an ambiguous name and lists the matching ids', async () => {
    configs.set(projectPath, [...configs.get(projectPath)!, agent('durable_h1c', { name: 'h1', parentAgentId: 'durable_lead' })]);
    const res = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/More than one/);
    expect(res.text).toContain('durable_h1, durable_h1c');
    expect(await readConnections(projectPath)).toEqual([]);

    // Case-insensitive matches are ambiguous too; an id always works.
    expect((await call('connect_agents', { from: 'lead', to: 'H1' })).isError).toBe(true);
    expect((await call('connect_agents', { from: 'lead', to: 'durable_h1c' })).isError).toBe(false);
  });

  it('refuses a connection the user removed this session, and saves nothing', async () => {
    await call('connect_agents', { from: 'lead', to: 'h1' });
    // The user deletes the wire in the UI.
    bindingManager.unbind('durable_lead', 'durable_h1');
    markBindingRemovedByUser('durable_lead', 'durable_h1');
    await call('disconnect_agents', { from: 'lead', to: 'h1' });

    const res = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^The user removed this connection\./);
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
    expect(isBindingRemovedByUser('durable_lead', 'durable_h1')).toBe(true);
  });
  it('drops the saved entry when the user removes the pair while the tool is binding it', async () => {
    storeHooks.afterAdd = () => markBindingRemovedByUser('durable_lead', 'durable_h1');
    const res = await call('connect_agents', { from: 'lead', to: 'h1' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/The user removed this connection/);
    expect(boundPairs()).toEqual([]);
    expect(await readConnections(projectPath)).toEqual([]);
  });

  it('keeps a tool-made connection the user deleted in the UI deleted across restarts', async () => {
    const { stop } = watchWithRebuilds();
    await call('connect_agents', { from: 'lead', to: 'h1', twoWay: true });
    await call('create_group_project', { name: 'Raid', members: ['h1'] });

    // The user deletes lead -> h1 and h1's membership in the UI (IPC UNBIND,
    // which takes a member out of the group project's record, #3357).
    for (const [agentId, targetId] of [['durable_lead', 'durable_h1'], ['durable_h1', 'gp_1']]) {
      bindingManager.unbind(agentId, targetId);
      markBindingRemovedByUser(agentId, targetId);
    }
    await excludeMember('gp_1', 'durable_h1');
    await vi.waitFor(async () => {
      expect((await readConnections(projectPath)).map(pairKey)).toEqual(['durable_h1->durable_lead']);
    });
    stop();

    restart();
    await rebuildPersistedBindings();
    expect(boundPairs()).toEqual(['durable_h1->durable_lead']);
  });
});

describe('group projects whose members are a record (#3357)', () => {
  afterEach(() => setManagedGroupProjects(null));

  it('the orchestrator store no longer holds their legacy memberships', async () => {
    groupProjects.set('gp_legacy', { id: 'gp_legacy', name: 'Legacy', description: '', instructions: '', createdAt: '2026-01-01T00:00:00.000Z', metadata: {} });
    fs.mkdirSync(path.dirname(connectionsStorePath(projectPath)), { recursive: true });
    fs.writeFileSync(connectionsStorePath(projectPath), JSON.stringify({ version: 1, connections: [
      { ownerId: 'durable_lead', agentId: 'durable_h1', targetId: 'gp_legacy', targetKind: 'group-project', createdAt: '' },
      { ownerId: 'durable_lead', agentId: 'durable_lead', targetId: 'durable_h1', targetKind: 'agent', createdAt: '' },
    ] }));
    const before = await orchestratorConnectionSource.collect();
    expect((Array.isArray(before) ? before : before.bindings).map(pairKey).sort()).toEqual(['durable_h1->gp_legacy', 'durable_lead->durable_h1']);

    setManagedGroupProjects(async () => new Set(['gp_legacy']));
    const after = await orchestratorConnectionSource.collect();
    expect((Array.isArray(after) ? after : after.bindings).map(pairKey)).toEqual(['durable_lead->durable_h1']);
  });
});
