/**
 * A member's turned-off tools on a copy of a group project (#5096 follow-up):
 * two in-process desktops, the real tool registry on the copy, and a real call
 * at the end of every case.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedPairedPeers } from '../../../test/paired-peers-fixture';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readSyncResponse, readWriteRequest, readWriteResponse, readSyncRequest, supportsMemberTools } from '../../shared/group-project-network';
import type { GroupProjectMembership } from '../../shared/group-project-types';

const world = vi.hoisted(() => ({
  als: null as unknown as AsyncLocalStorage<{ home: string; fp: string; projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }> }>,
  fallbackHome: '',
  grants: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => world.als?.getStore()?.home ?? world.fallbackHome } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('./annex-identity', () => ({ getIdentity: () => (world.als?.getStore() ? { fingerprint: world.als.getStore()!.fp } : null) }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true, getSettings: () => ({ alias: '', deviceName: 'Studio' }) }));
const projectsHere = () => world.als?.getStore()?.projects ?? [];
vi.mock('./project-store', () => ({
  list: vi.fn(async () => projectsHere().map(({ id, name, path }) => ({ id, name, path }))),
  onProjectsChanged: vi.fn(() => () => {}),
  peekProjects: vi.fn(() => projectsHere()),
}));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => ({ groups: () => [], onChange: () => () => {} }) }));
vi.mock('./annex-client', () => ({
  getSatellites: () => machines.filter((m) => m.fp !== world.als?.getStore()?.fp).map((m) => ({
    fingerprint: m.fp, alias: m.name, state: down.has(m.name) ? 'disconnected' : 'connected',
    snapshot: { projects: m.projects, agents: Object.fromEntries((m.projects ?? []).map((p) => [p.id, p.agents])), quickAgents: {} },
  })),
  onSatelliteSnapshot: () => () => {},
}));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => new Map() }));
vi.mock('./canvas-store-reader', () => ({ readAllCanvasStores: async () => [] }));
vi.mock('./canvas-wire-source', () => ({ canvasWireBindingSource: { id: 'canvas-wires', collect: async () => [], inspect: async () => [] } }));
vi.mock('./agent-config', () => ({
  listDurable: vi.fn(async (projectPath: string) => (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' }))),
  listDurableChecked: vi.fn(async (projectPath: string) => ({ agents: (projectsHere().find((p) => p.path === projectPath)?.agents ?? [])
    .map((a) => ({ ...a, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z' })), source: 'primary' })),
  onAgentConfigChanged: vi.fn(() => () => {}),
  peekDurableConfigs: vi.fn(async (projectPath: string) => projectsHere().find((p) => p.path === projectPath)?.agents ?? []),
  peekDurableConfigsChecked: vi.fn(async (projectPath: string) => ({ agents: projectsHere().find((p) => p.path === projectPath)?.agents ?? [], readable: true })),
  projectKey: vi.fn(async (projectPath: string) => projectsHere().find((p) => p.path === projectPath)?.key ?? 'unknown'),
  getDurableConfig: vi.fn(async () => null),
}));
vi.mock('./clubhouse-mcp/mcp-call-gate', async (original) => ({ ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('./agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => world.grants.get(id),
  getAgentGrantRevision: (id: string) => JSON.stringify(world.grants.get(id)) ?? 'legacy',
  listAgentsWithGrantChanges: () => [...world.grants.keys()],
  onAgentGrantsChanged: () => () => {},
  updateAgentGrantChanges: async (id: string, fn: (current: unknown) => unknown) => {
    const next = fn(world.grants.get(id));
    if (next) world.grants.set(id, next); else world.grants.delete(id);
    return next;
  },
}));

interface Machine {
  name: string; fp: string; home: string;
  projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }>;
  host?: typeof import('./group-project-host');
  registry?: typeof import('./group-project-registry');
  membership?: typeof import('./group-project-membership');
  persisted?: typeof import('./persisted-bindings');
  bindings?: typeof import('./clubhouse-mcp/binding-manager');
  tools?: typeof import('./clubhouse-mcp/tool-registry');
  grants?: typeof import('./connection-grants');
}

const fp = (n: string) => Array.from({ length: 32 }, () => n).join(':');
const A: Machine = { name: 'Desk', fp: fp('aa'), home: '' };
const B: Machine = { name: 'Studio', fp: fp('bb'), home: '' };
const machines = [A, B];
const byFp = (f: string) => machines.find((m) => m.fp === f.toLowerCase())!;
const down = new Set<string>();
/** Computers whose syncs fail while their writes still go through. */
const noSync = new Set<string>();

function as<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
  return world.als.run({ home: m.home, fp: m.fp, projects: m.projects }, fn);
}
const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));
function linkFor(self: Machine) {
  return {
    connected: (machine: string) => !down.has(byFp(machine).name) && !down.has(self.name),
    isMember: (machine: string) => machines.some((m) => m.fp === machine.toLowerCase()),
    machineName: (machine: string) => byFp(machine).name,
    sync: async (machine: string, request: unknown) => {
      if (!linkFor(self).connected(machine) || noSync.has(self.name)) throw new Error('Satellite not connected');
      const other = byFp(machine);
      const body = await as(other, () => other.host!.groupProjectHost.networkSnapshot(readSyncRequest(wire(request))));
      return readSyncResponse(wire(body), other.fp);
    },
    // `old`: a host from before per-member changes. `rolled-back`: it said it takes them, and no longer does.
    memberToolsSupport: async () => hostAge.value !== 'old' && supportsMemberTools(wire(hostSays.body)),
    defaultToolsSupport: async () => hostAge.value !== 'old',
    sendWrites: async (machine: string, writes: unknown[]) => {
      if (!linkFor(self).connected(machine)) throw new Error('Satellite not connected');
      const other = byFp(machine);
      const request = wire({ v: 1, writes }) as { writes: Array<{ id: string; write: { patch?: { memberTools?: Record<string, { held?: unknown; on?: string[] }> }; fields?: { defaultTools?: unknown } } }> };
      sent.count += 1;
      sent.switches += request.writes.filter((item) => item.write.patch?.memberTools).length;
      onSend.run?.();
      if (sendFault.value === 'refuse') return readWriteResponse(wire({ v: 1, results: request.writes.map(({ id }) => ({ id, status: 'refused', reason: HOST_WORDS })) }));
      // An older host reads past a field it doesn't know.
      if (hostAge.value === 'old' || hostAge.value === 'rolled-back') for (const item of request.writes) { delete item.write.patch?.memberTools; delete item.write.fields?.defaultTools; }
      if (hostAge.value === 'before-held') for (const item of request.writes) for (const change of Object.values(item.write.patch?.memberTools ?? {})) delete change.held;
      // It never reached the host.
      if (sendFault.value === 'vanish') throw new Error('socket hang up');
      const refused = sendFault.value === 'refuse-turn-ons' ? request.writes.filter((item) => Object.values(item.write.patch?.memberTools ?? {}).some((change) => change.on?.length)) : [];
      request.writes = request.writes.filter((item) => !refused.includes(item));
      const body = await as(other, () => other.host!.groupProjectHost.applyRemoteWrites(self.fp, readWriteRequest(request)));
      if (hostAge.value === 'before-held') for (const result of body.results) delete (result as { result?: { heldTools?: number } }).result?.heldTools;
      // The host applied it, and its answer never arrived.
      if (sendFault.value === 'lost') throw new Error('socket hang up');
      return readWriteResponse(wire({ ...body, results: [...refused.map(({ id }) => ({ id, status: 'refused', reason: 'Not allowed.' })), ...body.results] }));
    },
    notifyRefusal: () => {},
  };
}

// `before-held`: it takes per-member changes, but not what the connection has off.
const hostAge: { value: 'new' | 'old' | 'rolled-back' | 'before-held' } = { value: 'new' };
const sendFault: { value: null | 'refuse' | 'lost' | 'vanish' | 'refuse-turn-ons' } = { value: null };
const sent = { count: 0, switches: 0 };
/** The host's capability answer. */
const CURRENT_HOST = { v: 1, memberTools: 2 };
const hostSays: { body: unknown } = { body: CURRENT_HOST };
/** Runs while a change is on its way to the host. */
const onSend: { run: null | (() => void) } = { run: null };
const HOST_WORDS = `text the host wrote about /Users/someone/private\nand C:\\\\Users\\\\someone ${'more '.repeat(200)}`;

const stops: Array<() => void> = [];

beforeEach(async () => {
  world.als = new AsyncLocalStorage();
  world.grants.clear();
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  await fsp.mkdir(cache, { recursive: true });
  world.fallbackHome = await fsp.mkdtemp(path.join(cache, 'gp-ct-none-'));
  down.clear();
  noSync.clear();
  hostAge.value = 'new';
  sendFault.value = null;
  sent.count = 0;
  sent.switches = 0;
  hostSays.body = CURRENT_HOST;
  onSend.run = null;
  A.projects = [{ id: 'proj_a', name: 'App', path: '/a/app', key: 'github.com/org/app', agents: [{ id: 'lead', name: 'lead' }] }];
  B.projects = [{ id: 'proj_b', name: 'App', path: '/b/app', key: 'github.com/org/app', agents: [{ id: 'builder', name: 'builder' }, { id: 'admin', name: 'admin' }] }];
  for (const m of machines) {
    m.home = await fsp.mkdtemp(path.join(cache, `gp-ct-${m.name}-`));
    vi.resetModules();
    m.host = await import('./group-project-host');
    m.registry = await import('./group-project-registry');
    m.membership = await import('./group-project-membership');
    m.persisted = await import('./persisted-bindings');
    m.bindings = await import('./clubhouse-mcp/binding-manager');
    m.host.groupProjectHost.setNetworkLink(linkFor(m));
    const { remoteGroupProjectGrantGate } = await import('./group-project-remote-grants');
    m.host.groupProjectHost.setRemoteWriteGate(remoteGroupProjectGrantGate);
    await seedPairedPeers(() => m.fp);
    if (m !== A) continue;
    // The host's own tools, for calls by its own agent.
    A.tools = await import('./clubhouse-mcp/tool-registry');
    A.grants = await import('./connection-grants');
    (await import('./clubhouse-mcp/tools/group-project-tools')).registerGroupProjectTools();
    (await import('./agent-registry')).agentRegistry.register('lead', { projectPath: '/a/app', orchestrator: 'claude-code', runtime: 'pty' } as never);
  }
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const m of machines) {
    await as(m, async () => { await m.host!.groupProjectHost.flushRegistry(); await m.host!.groupProjectHost.flushBoards(); });
    m.host!.groupProjectHost._resetForTesting();
    m.registry!.groupProjectRegistry._resetForTesting();
    m.membership!._resetMembershipForTesting();
    m.persisted!._resetPersistedBindingSourcesForTesting();
    m.bindings!.bindingManager._resetForTesting();
    await fsp.rm(m.home, { recursive: true, force: true });
  }
  await fsp.rm(world.fallbackHome, { recursive: true, force: true });
});

const SWITCHED = ['read_topic', 'post_bulletin'];
const ALLOWED = { advertised: SWITCHED, results: ['allowed', 'allowed'] };
const DENIED = { advertised: [], results: SWITCHED.map((tool) => `${tool} is turned off on this connection.`) };

/** B's tools as they are loaded now (again after a restart). */
let registry: typeof import('./clubhouse-mcp/tool-registry');
let grants: typeof import('./connection-grants');
const startB = async () => {
  registry = await import('./clubhouse-mcp/tool-registry');
  grants = await import('./connection-grants');
  (await import('./clubhouse-mcp/tools/group-project-tools')).registerGroupProjectTools();
  (await import('./clubhouse-mcp/tools/group-project-management-tools')).registerGroupProjectManagementTools();
  const { agentRegistry } = await import('./agent-registry');
  for (const agent of ['builder', 'admin']) agentRegistry.register(agent, { projectPath: '/b/app', orchestrator: 'claude-code', runtime: 'pty' } as never);
};
const bindB = () => as(B, async () => {
  B.persisted!.registerPersistedBindingSource(B.membership!.membershipBindingSource);
  await B.persisted!.rebuildPersistedBindings();
});
/** Every module of B loaded again, so only what is on disk survives. */
const restartB = async () => {
  await as(B, async () => { await B.host!.groupProjectHost.flushRegistry(); await B.host!.groupProjectHost.flushBoards(); });
  B.host!.groupProjectHost._resetForTesting();
  B.registry!.groupProjectRegistry._resetForTesting();
  vi.resetModules();
  B.host = await import('./group-project-host');
  B.registry = await import('./group-project-registry');
  B.membership = await import('./group-project-membership');
  B.persisted = await import('./persisted-bindings');
  B.bindings = await import('./clubhouse-mcp/binding-manager');
  B.host.groupProjectHost.setNetworkLink(linkFor(B));
  B.host.groupProjectHost.setRemoteWriteGate((await import('./group-project-remote-grants')).remoteGroupProjectGrantGate);
  await seedPairedPeers(() => B.fp);
  await startB();
  await bindB();
};
/** A management tool called by `admin` on B, with its parsed reply. */
const manageB = async (id: string, tool: string, args: Record<string, unknown>) => {
  const result = await as(B, () => registry.callTool('admin', tool, { group_project: id, ...args }));
  return { isError: !!result.isError, reply: JSON.parse((result.content[0] as { text: string }).text) };
};

/** A copy (B) of a group project A hosts, with B's agents bound from the record and the real tools. */
async function copy() {
  const project = await as(A, () => A.host!.groupProjectHost.create('Launch', { scope: { level: 'app', reach: 'network' } }));
  const id = project.id;
  await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));
  await as(B, () => B.host!.groupProjectHost.updateMembership(id, (m) => {
    for (const agent of ['builder', 'admin']) m.explicit.push({ address: `${agent}@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
  }));
  for (const caller of ['admin', `admin@${B.fp}`]) {
    world.grants.set(caller, { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id }, mode: 'allow', by: 'user' })) });
  }

  // B was loaded last, so imports from here on share its modules.
  const bind = bindB;
  await startB();
  await bind();
  await as(A, () => A.host!.groupProjectHost.post(id, 'user', 'work', 'on the board', { author: { label: 'user' } }));
  await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));

  const live = () => B.bindings!.bindingManager.getBindingsForAgent('builder').find((b) => b.targetId === id);
  /** What `builder` is offered, and what a call to each switched tool does. */
  const call = async () => {
    const listed = registry.getScopedToolList('builder').map((t) => t.name);
    const results: string[] = [];
    for (const tool of SWITCHED) {
      const result = await as(B, () => registry.callTool('builder', registry.buildToolName(live()!, tool), { topic: 'work', body: 'from builder' }));
      results.push(result.isError ? (result.content[0] as { text: string }).text : 'allowed');
    }
    return { advertised: SWITCHED.filter((tool) => listed.includes(registry.buildToolName(live()!, tool))), results };
  };
  const manage = async (tool: string, args: Record<string, unknown>) => {
    const result = await as(B, () => registry.callTool('admin', tool, { group_project: id, ...args }));
    expect(result.isError, (result.content[0] as { text: string }).text).toBeFalsy();
  };
  /** A save from the tools dialog: `opened` is what was off when it opened. */
  const save = (opened: string[], tools: string[]) => as(B, () => grants.applyConnectionTools('builder', id, [...tools], { turnOn: opened.filter((tool) => !tools.includes(tool)) }));
  const switchOff = (tools: string[] = SWITCHED) => save(live()?.disabledTools ?? [], tools);
  const hostSets = (tools: string[]) => as(A, () => A.host!.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, [`builder@${B.fp}`]: tools }; }));
  const hostRecord = async () => (await as(A, () => A.host!.groupProjectHost.getMembership(id))).disabledTools?.[`builder@${B.fp}`];
  const sync = () => as(B, async () => { await B.host!.groupProjectHost.syncFrom(A.fp); await B.membership!.reconcileMembership(); });
  const reconnect = async () => {
    down.delete('Desk');
    await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp));
    await sync();
  };
  const offAt = (tools: string[]) => vi.waitFor(() => expect(live()?.disabledTools ?? []).toEqual(tools));
  /** Waits for the switches themselves; a call inside the wait could use up all of it. */
  const switched = (off: boolean) => vi.waitFor(() => {
    expect(live()).toBeDefined();
    expect(SWITCHED.filter((tool) => live()!.disabledTools?.includes(tool))).toEqual(off ? SWITCHED : []);
  }, { timeout: 4_000 });
  const restart = restartB;
  const rebindRemoved = async () => {
    B.bindings!.bindingManager.unbind('builder', id);
    await bind();
  };
  const watch = () => { stops.push(B.membership!.watchGroupProjectMembership()); };
  const hostMap = async () => (await as(A, () => A.host!.groupProjectHost.getMembership(id))).disabledTools ?? {};
  const hostMapSets = (map: Record<string, string[]>) => as(A, () => A.host!.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = map; }));
  const operations = () => as(B, () => B.host!.groupProjectHost.operations(id));
  /** The write a computer from before per-member changes sends: every member's list, as it last saw them. */
  const olderCopySends = async (map: Record<string, string[]>, author: { label: string; agentId?: string } = { label: 'membership' }) => {
    const write = { op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { disabledTools: map } } };
    const item = { id: `older-${Math.random().toString(36).slice(2)}`, groupProjectId: id, author, queuedAt: new Date().toISOString(), write };
    const answer = await as(A, () => A.host!.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [item] }))));
    return answer.results[0];
  };
  return { id, call, manage, switchOff, save, hostSets, hostRecord, hostMap, hostMapSets, operations, olderCopySends, sync, reconnect, offAt, switched, restart, bind, rebindRemoved, watch, live };
}

const own = (agent: string) => `${agent}@${B.fp}`;
const forgetHostAge = () => B.host!.groupProjectHost.forgetHostSupport(A.fp);

describe('tools the host’s record turns off', () => {
  it('go off on a live binding when the copy catches up, and stay off', async () => {
    const c = await copy();
    expect(await c.call()).toEqual(ALLOWED);
    await c.hostSets(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
    await c.bind();
    expect(await c.call()).toEqual(DENIED);
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it('go off on the sync alone, while membership is watched', async () => {
    const c = await copy();
    c.watch();
    await c.hostSets(SWITCHED);
    await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('are not turned on again by a sync alone', async () => {
    const c = await copy();
    await c.hostSets(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    await c.hostSets([]);
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });
});

describe('a turn-off still waiting for the host', () => {
  it('stays off through reconnect and acceptance', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    expect(await c.call()).toEqual(DENIED);
    down.delete('Desk');
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('stays off when persisted bindings are rebuilt', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.bind();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is off on a binding that was removed and made again', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.rebindRemoved();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is off after a restart, and still off once the host has accepted it', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.restart();
    expect(await c.hostRecord()).toBeUndefined();
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not undone after a restart while a later turn-on is also waiting', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.restart();
    await c.switchOff([]);
    expect(await c.call()).toEqual(DENIED);
  });

  it('queued by another writer goes off on a live binding as it is queued', async () => {
    const c = await copy();
    c.watch();
    down.add('Desk');
    await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { [`builder@${B.fp}`]: [...SWITCHED] }; }));
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

describe.each([
  ['member settings', (c: Awaited<ReturnType<typeof copy>>, tools: string[]) => c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: tools })],
  ['default tools applied to existing members', (c: Awaited<ReturnType<typeof copy>>, tools: string[]) => c.manage('set_group_project_default_tools', { disabled_tools: tools, apply_to_existing: true })],
])('the management tool for %s on a copy', (_name, set) => {
  it('turns tools off at once when the host takes the change', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns tools off at once while the change waits, and keeps them off afterwards', async () => {
    const c = await copy();
    down.add('Desk');
    await set(c, SWITCHED);
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns nothing on from a list that only leaves tools out', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    await set(c, []);
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

describe('member settings that name what to turn on, on a copy', () => {
  const set = (c: Awaited<ReturnType<typeof copy>>, disabled: string[], enable?: string[]) =>
    c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: disabled, ...(enable && { enable_tools: enable }) });

  it('turns them on when the host takes the change', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    await set(c, [], SWITCHED);
    expect(await c.hostRecord()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('turns nothing on while the change waits', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    down.add('Desk');
    await set(c, [], SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

it('member settings change nothing once the member’s connection is gone', async () => {
  const c = await copy();
  const host = B.host!.groupProjectHost;
  const get = host.get.bind(host);
  const spy = vi.spyOn(host, 'get').mockImplementation(async (id) => {
    B.bindings!.bindingManager.unbind('builder', id);
    return get(id);
  });
  const registry = await import('./clubhouse-mcp/tool-registry');
  const result = await as(B, () => registry.callTool('admin', 'set_group_project_member_settings', { group_project: c.id, agent: 'builder', disabled_tools: SWITCHED }));
  spy.mockRestore();
  expect((result.content[0] as { text: string }).text).toContain('no local membership connection');
  const connections = await import('./connection-grants-store');
  expect(connections.listAllConnectionDirections()).toEqual([]);
});

/** The copy’s own files made unreadable, and put back. */
async function broken(file: (paths: typeof import('./group-project-paths')) => string, content = 'not json') {
  const target = await as(B, async () => file(await import('./group-project-paths')));
  const before = await fsp.readFile(target, 'utf-8').catch(() => undefined);
  await fsp.writeFile(target, content);
  return () => before === undefined ? fsp.rm(target) : fsp.writeFile(target, before);
}

describe('a copy whose saved state can’t be read', () => {
  it('has every tool off after a restart with an unreadable queue, until it reads', async () => {
    const c = await copy();
    const repair = await broken((paths) => paths.networkOutboxPath());
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
    await repair();
    await c.sync();
    await c.switched(false);
    expect(await c.call()).toEqual(ALLOWED);
  });

  const row = { groupProjectId: 'gp', address: 'member', tools: [], seq: 1 };
  it.each([
    ['applied switches without a group project', 'networkAcceptedPath' as const, { ...row, groupProjectId: 1 }],
    ['applied switches without a member', 'networkAcceptedPath' as const, { ...row, address: null }],
    ['switches kept here without a member', 'networkKeptToolsPath' as const, { ...row, address: undefined }],
  ])('has every tool off after a restart with a file of %s', async (_name, path, item) => {
    const c = await copy();
    await broken((paths) => paths[path](), JSON.stringify({ version: 1, items: [item] }));
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['the queue', (id: string) => (paths: typeof import('./group-project-paths')) => (void id, paths.networkOutboxPath())],
    ['the record', (id: string) => (paths: typeof import('./group-project-paths')) => paths.membershipPath(id)],
  ])('holds every tool off a wire bound again while %s is unreadable', async (_name, file) => {
    const c = await copy();
    await c.restart();
    const repair = await broken(file(c.id));
    const wired = async () => {
      c.watch();
      const grants = await import('./connection-grants');
      B.bindings!.bindingManager.unbind('builder', c.id);
      B.bindings!.bindingManager.bind('builder', { targetId: c.id, targetKind: 'group-project', label: 'Launch' });
      return grants;
    };
    B.host!.groupProjectHost._resetForTesting();
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    const grants = await as(B, wired);
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
    // Neither restoring the wire nor turning everything on opens one.
    // A save that fails is reported as before; either way nothing opens.
    await as(B, () => grants.applyConnectionTools('builder', c.id, [], { restore: true }).catch(() => []));
    expect(await c.call()).toEqual(DENIED);
    await as(B, () => grants.applyConnectionTools('builder', c.id, []).catch(() => []));
    expect(await c.call()).toEqual(DENIED);
    await repair();
  });
});

describe('a turn-off the host applied that the copy hasn’t caught up with', () => {
  it.each([
    ['sent at once', false],
    ['sent from the queue', true],
  ])('stays off after a restart when %s', async (_name, queued) => {
    const c = await copy();
    if (queued) down.add('Desk');
    if (queued) await c.switchOff();
    down.delete('Desk');
    noSync.add('Studio');
    // The flush sends the change, then fails to catch up.
    if (queued) await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp).catch(() => {}));
    else await c.switchOff();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);

    noSync.delete('Studio');
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
    // Once caught up, the record decides again.
    await c.hostSets([]);
    await c.sync();
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('keeps off only what a later change left off', async () => {
    const c = await copy();
    noSync.add('Studio');
    await c.switchOff();
    await c.switchOff(['read_topic']);
    await c.restart();
    await vi.waitFor(() => expect(c.live()?.disabledTools ?? []).toEqual(['read_topic']), { timeout: 4_000 });
    noSync.delete('Studio');
    await c.sync();
    expect(c.live()?.disabledTools ?? []).toEqual(['read_topic']);
    expect((await c.call()).results).toEqual(['read_topic is turned off on this connection.', 'allowed']);
  });

  it('is replaced by a later turn-on the host applied', async () => {
    const c = await copy();
    noSync.add('Studio');
    await c.switchOff();
    await c.switchOff([]);
    noSync.delete('Studio');
    await c.sync();
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });
});

it('a change to the group project’s defaults alone leaves an existing member’s live tools as they are', async () => {
  const c = await copy();
  const held = vi.spyOn(B.membership!, 'recordedMemberToolsOff');
  await as(A, () => A.host!.groupProjectHost.update(c.id, { metadata: { defaultDisabledTools: SWITCHED, defaultDisabledToolsVersion: 2 } }));
  await c.sync();
  // The hold that follows the sync has read the record and applied it.
  await vi.waitFor(() => expect(held).toHaveBeenCalled());
  await Promise.all(held.mock.results.map((result) => result.value));
  await new Promise((resolve) => setImmediate(resolve));
  expect(c.live()?.disabledTools ?? []).toEqual([]);
  expect(await c.call()).toEqual(ALLOWED);
});

it('a waiting turn-on from member settings applies once the host has accepted it', async () => {
  const c = await copy();
  await c.switchOff();
  down.add('Desk');
  await c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: [], enable_tools: SWITCHED });
  expect(await c.call()).toEqual(DENIED);
  await c.reconnect();
  await c.offAt([]);
  expect(await c.call()).toEqual(ALLOWED);
});

describe('a new copy with a new host', () => {
  it('keeps both members’ turn-offs made while the host was away', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await as(B, async () => (await import('./connection-grants')).applyConnectionTools('admin', c.id, [...SWITCHED]));
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ [own('builder')]: SWITCHED, [own('admin')]: SWITCHED });
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['the app’s switches', (c: Awaited<ReturnType<typeof copy>>) => c.switchOff(['post_bulletin'])],
    ['the management tool', (c: Awaited<ReturnType<typeof copy>>) => c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: ['post_bulletin'] })],
  ])('leaves what the host turned off for others when the change comes from %s', async (_name, change) => {
    const c = await copy();
    down.add('Desk');
    await c.hostMapSets({ lead: SWITCHED, [own('admin')]: SWITCHED });
    await change(c);
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ lead: SWITCHED, [own('admin')]: SWITCHED, [own('builder')]: ['post_bulletin'] });
    expect((await c.call()).results).toEqual(['allowed', DENIED.results[1]]);
  });

  it('turns on only what the copy turned on, not what the host has since turned off', async () => {
    const c = await copy();
    await c.switchOff(['post_bulletin']);
    down.add('Desk');
    await c.hostSets(SWITCHED);
    await c.switchOff([]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(['read_topic']);
    await c.offAt(['read_topic']);
    expect((await c.call()).results).toEqual([DENIED.results[0], 'allowed']);
  });

  it('turns no member’s tools on from a default list that only leaves them out', async () => {
    const c = await copy();
    await c.manage('set_group_project_default_tools', { disabled_tools: SWITCHED, apply_to_existing: true });
    down.add('Desk');
    await c.manage('set_group_project_default_tools', { disabled_tools: [], apply_to_existing: true });
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ [own('builder')]: SWITCHED, [own('admin')]: SWITCHED });
    expect(await c.call()).toEqual(DENIED);
  });
});

describe('only a tool that was asked for is turned on', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  /** The host's defaults change; the copy catches up only if `synced`. */
  const hostDefaults = async (c: Awaited<ReturnType<typeof copy>>, tools: string[], synced = true) => {
    await as(A, () => A.host!.groupProjectHost.update(c.id, { metadata: { defaultDisabledTools: tools, defaultDisabledToolsVersion: 1 } }));
    if (synced) await c.sync();
  };

  it.each([['before the copy has seen it', false], ['after the copy has seen it', true]])(
    'keeps a default turn-off added after the binding was made, %s',
    async (_when, synced) => {
      const c = await copy();
      await hostDefaults(c, [X], synced);
      await c.switchOff([Y]);
      expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Y]));
      expect(await arrive(c.id, WRITES[0][1]('late'), BUILDER)).toMatchObject(turnedOffFor(X));
      await c.sync();
      expect((await c.call()).results).toEqual([`${Y} is turned off on this connection.`, `${X} is turned off on this connection.`]);
    },
  );

  it('keeps a default turn-off that came while the change waited, through a restart and a new binding', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff([Y]);
    down.delete('Desk');
    await hostDefaults(c, [X], false);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Y]));
    await c.restart();
    await c.rebindRemoved();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not changed by a save from a dialog opened before the host turned a tool off', async () => {
    const c = await copy();
    await c.hostSets([X]);
    await c.sync();
    await c.save([], [Y]);
    expect(await c.hostRecord()).toEqual([X, Y]);
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not changed by saving the same older list again', async () => {
    const c = await copy();
    await c.save([], [Y]);
    await c.hostSets([X, Y]);
    await c.sync();
    await c.save([], [Y]);
    await c.save([], [Y]);
    expect(await c.hostRecord()).toEqual([X, Y]);
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns on that tool alone, over a later turn-off of it at the host', async () => {
    const c = await copy();
    await c.switchOff([X, Y]);
    down.add('Desk');
    await c.save([X, Y], [Y]);
    await c.hostSets([X, Y, 'delete_messages']);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y, 'delete_messages']);
  });

  it('takes a restored wire’s list as turn-offs only', async () => {
    const c = await copy();
    await c.switchOff();
    await as(B, async () => (await import('./connection-grants')).applyConnectionTools('builder', c.id, [], { restore: true }));
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

/** A turn-off the host didn't take: off here, through a restart, and not in the host's record. */
async function expectKeptHere(c: Awaited<ReturnType<typeof copy>>) {
  expect(await c.hostRecord()).toBeUndefined();
  await c.offAt(SWITCHED);
  expect(await c.call()).toEqual(DENIED);
  await c.restart();
  expect(await c.call()).toEqual(DENIED);
  expect((await c.operations()).keptOff).toEqual([{ agentId: 'builder', tools: SWITCHED, host: 'Desk' }]);
}

const OLDER = 'Desk runs an older Clubhouse that can’t take this change. Update Clubhouse on Desk.';
const KEPT = 'Tools you turned off stay off on this computer only.';

describe('a new copy with an older host', () => {
  it('sends nothing, says so, and keeps the tools off here', async () => {
    hostAge.value = 'old';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(`Desk didn’t take this change: ${OLDER} ${KEPT}`);
    await expectKeptHere(c);
  });

  it('does the same for a change that waited for the host', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    hostAge.value = 'old';
    forgetHostAge();
    await c.reconnect();
    const refused = (await c.operations()).operations.find((op) => op.outcome.status === 'refused');
    expect(refused?.outcome).toMatchObject({ reason: `${OLDER} ${KEPT}` });
    await expectKeptHere(c);
  });

  it('does not take an answer from a host that dropped the change', async () => {
    hostAge.value = 'rolled-back';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(`${OLDER} ${KEPT}`);
    await expectKeptHere(c);
  });

  it('does not turn them back on from here until the host takes a change that does', async () => {
    hostAge.value = 'old';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(KEPT);
    await expect(c.switchOff([])).rejects.toThrow(OLDER);
    expect(await c.call()).toEqual(DENIED);
    hostAge.value = 'new';
    forgetHostAge();
    await c.switchOff([]);
    expect(await c.hostRecord()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
    expect((await c.operations()).keptOff).toBeUndefined();
  });

  it('says the rest of a change was saved when only its switches were dropped', async () => {
    hostAge.value = 'rolled-back';
    const c = await copy();
    const third = `third@${B.fp}`;
    await expect(as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => {
      m.explicit.push({ address: third, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
      m.disabledTools = { ...m.disabledTools, [own('builder')]: SWITCHED };
    }))).rejects.toThrow(`can’t take the tool switches in this change. The rest of it was saved there. Update Clubhouse on Desk. ${KEPT}`);
    expect((await as(A, () => A.host!.groupProjectHost.getMembership(c.id))).explicit.map((e) => e.address)).toContain(third);
  });
});

it('keeps every member’s tools off here, however many members there are', async () => {
  hostAge.value = 'old';
  const c = await copy();
  await expect(c.switchOff()).rejects.toThrow(KEPT);
  const file = await as(B, async () => (await import('./group-project-paths')).networkKeptToolsPath());
  const saved = JSON.parse(await fsp.readFile(file, 'utf-8')) as { version: 1; items: unknown[] };
  // The oldest row is builder's; these come after it.
  saved.items.push(...Array.from({ length: 999 }, (_, i) => ({ groupProjectId: c.id, address: own(`other-${i}`), tools: ['read_topic'] })));
  await fsp.writeFile(file, JSON.stringify(saved));
  await c.restart();
  await expect(as(B, async () => (await import('./connection-grants')).applyConnectionTools('admin', c.id, ['read_topic']))).rejects.toThrow(KEPT);
  expect((JSON.parse(await fsp.readFile(file, 'utf-8')) as { items: unknown[] }).items).toHaveLength(1001);
  await c.restart();
  expect(await c.call()).toEqual(DENIED);
});

describe('a switch change whose draft spells a member another way', () => {
  const upper = () => `builder@${B.fp.toUpperCase()}`;

  it('keeps the member’s tools off here while it waits', async () => {
    const c = await copy();
    down.add('Desk');
    await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, [upper()]: SWITCHED }; }));
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it('sends nothing when it adds nothing', async () => {
    const c = await copy();
    await c.hostSets(SWITCHED);
    await c.sync();
    expect(await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, [upper()]: SWITCHED }; })))
      .toMatchObject({ unchanged: true });
  });
});

it('keeps tools off here when the host refuses the change for another reason', async () => {
  const c = await copy();
  world.grants.set(`admin@${B.fp}`, { changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: c.id }, mode: 'off', by: 'user' }] });
  const registry = await import('./clubhouse-mcp/tool-registry');
  const result = await as(B, () => registry.callTool('admin', 'set_group_project_member_settings', { group_project: c.id, agent: 'builder', disabled_tools: SWITCHED }));
  expect(result.isError).toBe(true);
  expect((result.content[0] as { text: string }).text).toContain(KEPT);
  await expectKeptHere(c);
});

describe('an older copy with a new host', () => {
  it('takes a whole list that only turns tools off', async () => {
    const c = await copy();
    expect(await c.olderCopySends({ [own('builder')]: SWITCHED })).toMatchObject({ status: 'applied' });
    expect(await c.hostRecord()).toEqual(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['its own computer’s member', { label: 'membership' }],
    ['the host’s member', { label: 'admin', agentId: 'admin' }],
  ])('refuses a whole list that would turn a tool back on for %s', async (whose, author) => {
    const c = await copy();
    const held = { lead: SWITCHED, [own('builder')]: SWITCHED };
    await c.hostMapSets(held);
    // Made from a view without those entries: for the system author, its own members' are what it replaces.
    const sent = whose === 'its own computer’s member' ? { [own('admin')]: ['post_bulletin'] } : { [own('builder')]: SWITCHED };
    const answer = await c.olderCopySends(sent, author);
    expect(answer).toMatchObject({ status: 'refused' });
    expect((answer as { reason: string }).reason).toContain('Update Clubhouse on Studio');
    expect(await c.hostMap()).toEqual(held);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

/** A write as another computer's request arrives at the host, whatever version of the app made it. */
async function arrive(groupProjectId: string, write: unknown, author: { label: string; agentId?: string }, read = true) {
  const item = { id: `sent-${Math.random().toString(36).slice(2)}`, groupProjectId, author, queuedAt: new Date().toISOString(), write };
  const request = wire({ v: 1, writes: [item] });
  const answer = await as(A, () => A.host!.groupProjectHost.applyRemoteWrites(B.fp, read ? readWriteRequest(request) : request as never));
  return answer.results[0];
}

/** What a write could change on the host. */
const onHost = (id: string) => as(A, async () => {
  const host = A.host!.groupProjectHost;
  const { description, instructions } = (await host.get(id))!;
  const messages = (await host.readTopic(id, 'work')).map((message) => message.body);
  return { description, instructions, messages, subscriptions: (await host.getMembership(id)).subscriptions };
});

const BUILDER = { agentId: 'builder', label: 'builder' };
const membershipWrite = (set: Record<string, unknown>) => ({ op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set } });
const turnedOffFor = (tool: string) => ({ status: 'refused', reason: `${tool} is turned off for this member on this group project.` });

const WRITES: Array<[string, (messageId: string) => unknown, { label: string; agentId?: string }]> = [
  ['post_bulletin', () => ({ op: 'post', sender: 'builder', topic: 'work', body: 'from builder' }), BUILDER],
  ['delete_messages', (messageId) => ({ op: 'deleteMessage', topic: 'work', messageId }), BUILDER],
  ['clear_topic', () => ({ op: 'deleteTopic', topic: 'work' }), BUILDER],
  ['set_project_info', () => ({ op: 'update', fields: { description: 'Changed' } }), BUILDER],
  ['subscribe_topic', () => membershipWrite({ subscriptions: { [own('builder')]: { add: ['releases'], remove: [] } } }), { label: 'membership' }],
];

describe('a write from another computer, at the host', () => {
  const setup = async () => {
    const c = await copy();
    // Grants that would allow every one of these, so only the switch decides.
    world.grants.set(own('builder'), { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id: c.id }, mode: 'allow', by: 'user' })) });
    const messageId = (await as(A, () => A.host!.groupProjectHost.readTopic(c.id, 'work')))[0].id;
    return { ...c, messageId };
  };

  it.each(WRITES)('is refused with no effect when %s is off for that member', async (tool, write, author) => {
    const c = await setup();
    await c.hostSets([tool]);
    const before = await onHost(c.id);
    expect(await arrive(c.id, write(c.messageId), author)).toMatchObject(turnedOffFor(tool));
    expect(await onHost(c.id)).toEqual(before);
  });

  it.each(WRITES)('is applied when %s is on, whatever else is off', async (tool, write, author) => {
    const c = await setup();
    await c.hostSets(WRITES.map(([other]) => other).filter((other) => other !== tool));
    const before = await onHost(c.id);
    expect(await arrive(c.id, write(c.messageId), author)).toMatchObject({ status: 'applied' });
    expect(await onHost(c.id)).not.toEqual(before);
  });

  it('asks nobody about a change the switch refuses', async () => {
    const c = await setup();
    world.grants.set(own('builder'), { changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: c.id }, mode: 'ask', by: 'user' }] });
    await c.hostSets(['set_project_info']);
    expect(await arrive(c.id, { op: 'update', fields: { instructions: 'Changed' } }, BUILDER)).toMatchObject(turnedOffFor('set_project_info'));
  });

  it.each([
    ['its full address', `builder@${B.fp}`, `builder@${B.fp}`],
    ['its address in capitals', `builder@${B.fp.toUpperCase()}`, `builder@${B.fp}`],
    ['a record keyed in capitals', 'builder', `builder@${B.fp.toUpperCase()}`],
  ])('is refused however the member is named: %s', async (_name, agentId, key) => {
    const c = await setup();
    await c.hostMapSets({ [key]: ['post_bulletin'] });
    const before = await onHost(c.id);
    expect(await arrive(c.id, WRITES[0][1](c.messageId), { agentId, label: 'builder' })).toMatchObject(turnedOffFor('post_bulletin'));
    expect(await onHost(c.id)).toEqual(before);
  });

  it.each([
    ['another computer’s agent', `builder@${A.fp}`],
    ['the host’s agent', 'lead'],
    ['an agent that is no member', 'ghost'],
  ])('is refused when it claims to be from %s', async (_name, agentId) => {
    const c = await setup();
    const before = await onHost(c.id);
    expect(await arrive(c.id, WRITES[0][1](c.messageId), { agentId, label: agentId })).toMatchObject({ status: 'refused' });
    expect(await onHost(c.id)).toEqual(before);
  });

  it('is refused when it is a kind of change the host doesn’t know', async () => {
    const c = await setup();
    expect(await arrive(c.id, { op: 'somethingNew' }, BUILDER, false)).toMatchObject({ status: 'refused', reason: 'This computer can’t check that kind of change.' });
  });

  it('is still refused after an older computer’s list tries to turn the tool back on', async () => {
    const c = await setup();
    await c.hostSets(['post_bulletin']);
    expect(await arrive(c.id, membershipWrite({ disabledTools: { [own('builder')]: [] } }), { label: 'membership' })).toMatchObject({ status: 'refused' });
    expect(await arrive(c.id, WRITES[0][1](c.messageId), BUILDER)).toMatchObject(turnedOffFor('post_bulletin'));
  });

  it('from a person there is not held to a member’s switches', async () => {
    const c = await setup();
    await c.hostSets(['post_bulletin']);
    expect(await arrive(c.id, { op: 'post', sender: 'user', topic: 'work', body: 'from a person' }, { label: 'user' })).toMatchObject({ status: 'applied' });
  });
});

describe('a copy’s turn-off for the host’s own agent', () => {
  const setup = async () => {
    const c = await copy();
    await as(A, async () => {
      // With an entry of its own, which is how a copy's change names it by bare id.
      await A.host!.groupProjectHost.updateMembership(c.id, (m) => {
        m.explicit.push({ address: 'lead', kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
        m.disabledTools = { ...m.disabledTools, lead: [] };
      });
      A.persisted!.registerPersistedBindingSource(A.membership!.membershipBindingSource);
      await A.persisted!.rebuildPersistedBindings();
    });
    await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));
    const binding = () => A.bindings!.bindingManager.getBindingsForAgent('lead').find((b) => b.targetId === c.id)!;
    const use = async (tool: string) => {
      const name = A.tools!.buildToolName(binding(), tool);
      const result = await as(A, () => A.tools!.callTool('lead', name, { topic: 'work', body: 'from lead' }));
      return result.isError ? (result.content[0] as { text: string }).text : 'allowed';
    };
    const post = () => use('post_bulletin');
    const uses = async () => [await use('read_topic'), await use('post_bulletin')];
    const turnOff = () => as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, lead: SWITCHED }; }, { author: { agentId: 'admin', label: 'admin' } }));
    /** A save from the host's own tools dialog. */
    const saveHere = (tools: string[], turnOn: string[]) => as(A, () => A.grants!.applyConnectionTools('lead', c.id, tools, { turnOn }));
    const recorded = async () => (await as(A, () => A.host!.groupProjectHost.getMembership(c.id))).disabledTools?.lead;
    return { ...c, binding, post, uses, turnOff, saveHere, recorded };
  };
  const OFF = 'post_bulletin is turned off on this connection.';

  it('applies to its live binding at once, for reading and posting', async () => {
    const c = await setup();
    expect(await c.uses()).toEqual(['allowed', 'allowed']);
    await c.turnOff();
    expect(c.binding().disabledTools).toEqual(expect.arrayContaining(SWITCHED));
    expect(await c.uses()).toEqual(DENIED.results);
  });

  it('is not undone by a save from a dialog on the host opened before it', async () => {
    const c = await setup();
    await c.turnOff();
    await c.saveHere(['delete_messages'], []);
    expect(await c.recorded()).toEqual(expect.arrayContaining([...SWITCHED, 'delete_messages']));
    expect(await c.uses()).toEqual(DENIED.results);
  });

  it('is undone for the tool the host turns on', async () => {
    const c = await setup();
    await c.turnOff();
    await c.saveHere([], ['read_topic']);
    expect(await c.recorded()).toEqual(['post_bulletin']);
    expect(await c.uses()).toEqual(['allowed', OFF]);
  });

  it('is applied again after an earlier change on the host that was still landing', async () => {
    const c = await setup();
    await c.turnOff();
    A.bindings!.bindingManager.setDisabledTools('lead', c.id, []);
    await as(A, async () => { A.grants!.holdCopyMemberTools(c.id); });
    await vi.waitFor(() => expect(c.binding().disabledTools).toContain('post_bulletin'), { timeout: 4_000 });
    expect(await c.post()).toBe(OFF);
  });
});

const BACK_ON = 'This would turn default tools back on that are off on this group project. Change those switches from an up to date Clubhouse.';
const wholeList = (tools: string[]) => ({ metadata: { defaultDisabledTools: tools, defaultDisabledToolsVersion: 2 } });

describe('default switches changed from a copy', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const setup = async (hostOff: string[] = [], synced = true) => {
    const c = await copy();
    await as(A, () => A.host!.groupProjectHost.update(c.id, wholeList(hostOff)));
    if (synced) await c.sync();
    const defaults = async () => (await as(A, () => A.host!.groupProjectHost.get(c.id)))!.metadata.defaultDisabledTools;
    const set = (disabled: string[], enable?: string[], apply = false) => manageB(c.id, 'set_group_project_default_tools', { disabled_tools: disabled, apply_to_existing: apply, ...(enable && { enable_tools: enable }) });
    return { ...c, defaults, set };
  };

  it('are merged into the host’s current ones while the copy is behind', async () => {
    const c = await setup([X], false);
    expect((await c.set([Y])).isError).toBe(false);
    expect(await c.defaults()).toEqual([X, Y]);
  });

  it('turn on only what enable_tools names', async () => {
    const c = await setup([X, Y]);
    await c.set([]);
    expect(await c.defaults()).toEqual([X, Y]);
    const { reply } = await c.set([], [X]);
    expect(await c.defaults()).toEqual([Y]);
    expect(reply.result.defaults).toMatchObject({ disabledTools: [Y], stillOff: [] });
  });

  it('report a turn-on that is waiting as still off', async () => {
    const c = await setup([X]);
    down.add('Desk');
    const { reply } = await c.set([], [X]);
    expect(reply.result.defaults).toMatchObject({ disabledTools: [X], stillOff: [X] });
    await c.reconnect();
    expect(await c.defaults()).toEqual([]);
  });

  it('need the host’s admin grant', async () => {
    const c = await setup([X]);
    world.grants.delete(own('admin'));
    expect((await c.set([], [X])).isError).toBe(true);
    expect(await c.defaults()).toEqual([X]);
  });

  it.each(['old', 'rolled-back'] as const)('are never taken as applied by a %s host', async (age) => {
    const c = await setup([X]);
    hostAge.value = age;
    forgetHostAge();
    const { isError, reply } = await c.set([Y], [X]);
    expect(isError).toBe(true);
    expect(reply.error.message).toContain('older Clubhouse');
    expect(await c.defaults()).toEqual([X]);
  });

  it('leave the rest of a save that doesn’t touch them going to an older host', async () => {
    const c = await setup([X]);
    hostAge.value = 'old';
    forgetHostAge();
    await as(B, () => B.host!.groupProjectHost.update(c.id, { description: 'New', ...wholeList([X]), defaultToolsOn: [] }, { author: { label: 'user' } }));
    expect((await as(A, () => A.host!.groupProjectHost.get(c.id)))!.description).toBe('New');
    expect(await c.defaults()).toEqual([X]);
  });

  it('refuses a whole list from this computer that would turn one back on', async () => {
    const c = await setup([X]);
    await expect(as(B, () => B.host!.groupProjectHost.update(c.id, wholeList([]), { author: { label: 'user' } }))).rejects.toThrow(BACK_ON);
    expect((await c.operations()).operations.filter((operation) => operation.op === 'update')).toEqual([]);
  });

  it('are refused by the host as a whole list from another computer unless it only adds', async () => {
    const c = await setup([X]);
    expect(await arrive(c.id, { op: 'update', fields: wholeList([Y]) }, { label: 'user' })).toMatchObject({ status: 'refused', reason: BACK_ON });
    expect(await c.defaults()).toEqual([X]);
    expect(await arrive(c.id, { op: 'update', fields: wholeList([X, Y]) }, { label: 'user' })).toMatchObject({ status: 'applied' });
    expect(await c.defaults()).toEqual([X, Y]);
  });

  it('turn a named tool on for existing members only when applied to them', async () => {
    const c = await setup([X, Y]);
    await c.switchOff([X, Y]);
    await c.set([], [X]);
    expect((await c.call()).results).toEqual([DENIED.results[0], DENIED.results[1]]);
    const { reply } = await c.set([], [X], true);
    expect(await c.hostRecord()).toEqual([Y]);
    await c.offAt([Y]);
    expect(reply.result.members).toContainEqual(expect.objectContaining({ agentId: 'builder', disabledTools: [Y], stillOff: [] }));
  });
});

/** A group project B itself holds, with its two agents as members bound from the record. */
async function hosted(defaults: string[]) {
  await startB();
  const { id } = await as(B, () => B.host!.groupProjectHost.create('Local', { scope: { level: 'app', reach: 'local' } }));
  await as(B, () => B.host!.groupProjectHost.update(id, wholeList(defaults)));
  await as(B, () => B.host!.groupProjectHost.updateMembership(id, (m) => {
    for (const agent of ['builder', 'admin']) m.explicit.push({ address: agent, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
  }));
  world.grants.set('admin', { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id }, mode: 'allow', by: 'user' })) });
  await bindB();
  const live = () => B.bindings!.bindingManager.getBindingsForAgent('builder').find((b) => b.targetId === id)!;
  const own = async () => (await as(B, () => B.host!.groupProjectHost.getMembership(id))).disabledTools?.builder;
  const settings = (disabled: string[], enable?: string[]) => manageB(id, 'set_group_project_member_settings', { agent: 'builder', disabled_tools: disabled, ...(enable && { enable_tools: enable }) });
  const setDefaults = (disabled: string[], apply: boolean, enable?: string[]) => manageB(id, 'set_group_project_default_tools', { disabled_tools: disabled, apply_to_existing: apply, ...(enable && { enable_tools: enable }) });
  const use = async (tool: string) => {
    const result = await as(B, () => registry.callTool('builder', registry.buildToolName(live(), tool), { topic: 'work', body: 'from builder' }));
    return result.isError ? (result.content[0] as { text: string }).text : 'allowed';
  };
  return { id, live, own, settings, setDefaults, use };
}

describe('switches changed on the computer that holds the group project', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const OFF = `${X} is turned off on this connection.`;

  it('keep an inherited default off for a member with no list of its own, through a restart', async () => {
    const h = await hosted([X]);
    expect(await h.own()).toBeUndefined();
    expect((await h.settings([Y])).reply.result.disabledTools).toEqual(expect.arrayContaining([X, Y]));
    expect(await h.own()).toEqual(expect.arrayContaining([X, Y]));
    await restartB();
    expect(await h.use(X)).toBe(OFF);
  });

  it('keep what a member was connected with off after the defaults change', async () => {
    const h = await hosted([X]);
    await h.setDefaults([], false, [X]);
    expect(await h.use(X)).toBe(OFF);
    await h.settings([Y]);
    await restartB();
    expect(await h.use(X)).toBe(OFF);
  });

  it('don’t give an existing member a default turned off after it was connected', async () => {
    const h = await hosted([]);
    await h.setDefaults([X], false);
    expect(await h.use(X)).toBe('allowed');
    await h.settings([Y]);
    expect(await h.own()).toEqual([Y]);
    await restartB();
    expect(await h.use(X)).toBe('allowed');
  });

  it('turn on only what enable_tools names', async () => {
    const h = await hosted([]);
    await h.settings([X, Y]);
    await h.settings([]);
    expect(await h.own()).toEqual([X, Y]);
    const { reply } = await h.settings([], [X]);
    expect(await h.own()).toEqual([Y]);
    expect(reply.result).toMatchObject({ disabledTools: [Y], stillOff: [] });
    expect(await h.use(X)).toBe('allowed');
  });

  it('do the same when defaults are applied to existing members', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await h.setDefaults([Y], true);
    expect(await h.own()).toEqual(expect.arrayContaining([X, Y]));
    expect(await h.use(X)).toBe(OFF);
    await h.setDefaults([], true, [X]);
    expect(await h.own()).toEqual([Y]);
    expect(await h.use(X)).toBe('allowed');
  });

  it('are refused with nothing changed for a member with neither a list nor a connection here', async () => {
    const h = await hosted([X]);
    await as(B, () => B.host!.groupProjectHost.updateMembership(h.id, (m) => {
      m.explicit.push({ address: `lead@${A.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    })).catch(() => undefined);
    const before = await as(B, () => B.host!.groupProjectHost.getMembership(h.id));
    await expect(as(B, () => B.membership!.recordMemberDisabledTools(h.id, `lead@${A.fp}`, [Y], { turnOn: [] }))).rejects.toThrow('Nothing was changed.');
    expect(await as(B, () => B.host!.groupProjectHost.getMembership(h.id))).toEqual(before);
  });
});

const UNAVAILABLE = { status: 409, body: { error: 'set_disabled_tools_enable_unavailable' } };

describe('a copy’s member changed from another device', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async (off: string[] = [X]) => {
    const c = await copy();
    if (off.length) await c.switchOff(off);
    const remote = async (disabledTools: string[], options?: Record<string, unknown>, authorized = () => true) => {
      const parity = (await import('./annex-connections-parity')).createDefaultAnnexConnectionsParityHost();
      return as(B, () => parity.setDisabledToolsForRemote({ agentId: 'builder', targetId: c.id, disabledTools, ...(options && { options }) }, authorized));
    };
    const state = async () => ({ record: await c.hostMap(), live: c.live()?.disabledTools, operations: await c.operations(), sends: sent.count });
    return { ...c, remote, state };
  };

  it('takes a list that only turns tools off, and says what is off', async () => {
    const c = await setup();
    expect(await c.remote([X, Z])).toEqual({ status: 200, body: { ok: true, disabledTools: expect.arrayContaining([X, Z]) } });
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
  });

  it.each([
    ['an older client leaving it out', undefined],
    ['a client naming another tool', { turnOn: [Y] }],
  ])('refuses the whole change, touching nothing, for %s', async (_name, options) => {
    const c = await setup();
    const before = await c.state();
    expect(await c.remote([Z], options)).toMatchObject(UNAVAILABLE);
    expect(await c.state()).toEqual(before);
    await c.restart();
    expect(await c.remote([Z], options)).toMatchObject(UNAVAILABLE);
    expect(await c.hostRecord()).toEqual([X]);
  });

  it('refuses the whole change toward a host that can’t take a turn-on', async () => {
    const c = await setup();
    hostAge.value = 'old';
    forgetHostAge();
    const before = await c.state();
    expect(await c.remote([Z], { turnOn: [X] })).toMatchObject(UNAVAILABLE);
    expect(await c.state()).toEqual(before);
  });

  it('refuses it while the saved switches can’t be read', async () => {
    const c = await setup();
    const repair = await broken((paths) => paths.networkOutboxPath());
    await c.restart();
    expect(await c.remote([])).toMatchObject(UNAVAILABLE);
    await repair();
  });

  it('turns on a named tool the host takes', async () => {
    const c = await setup();
    expect(await c.remote([], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true, disabledTools: [] } });
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('answers a named turn-on as pending while the host is away', async () => {
    const c = await setup();
    down.add('Desk');
    expect(await c.remote([Z], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true, disabledTools: expect.arrayContaining([X, Z]), waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    await c.restart();
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Z]);
  });

  it.each([
    ['refuses it', () => { sendFault.value = 'refuse'; }],
    ['no longer takes switches after saying it did', () => { hostAge.value = 'rolled-back'; }],
  ])('says what stays off when the host %s', async (_name, break_) => {
    const c = await setup();
    // As the app runs it: what is kept off goes off on the live connection too.
    c.watch();
    break_();
    const reply = await c.remote([Z], { turnOn: [X] });
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', disabledTools: expect.arrayContaining([X, Z]), keptOff: [Z] } });
    const body = reply.body as { message: string; operationId: string };
    expect(body.message).toBe('The group project’s computer didn’t take this change. Tools you turned off stay off for this member on that computer.');
    expect(JSON.stringify(reply.body)).not.toContain(HOST_WORDS);
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: body.operationId, outcome: expect.objectContaining({ status: 'refused' }) }));
    await c.offAt(expect.arrayContaining([X, Z]) as unknown as string[]);
    await c.restart();
    expect(c.live()?.disabledTools).toContain(Z);
  });

  it('says it is unconfirmed when the host’s answer is lost, and doesn’t send it again', async () => {
    const c = await setup();
    sendFault.value = 'lost';
    const reply = await c.remote([Z], { turnOn: [X] });
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_unconfirmed', disabledTools: expect.arrayContaining([X, Z]) } });
    const body = reply.body as { message: string; operationId: string };
    expect(body.message).toContain('may have applied');
    expect((await c.operations()).operations.map((operation) => operation.id)).toContain(body.operationId);
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    sendFault.value = null;
    const sends = sent.count;
    await c.reconnect();
    expect(sent.count).toBe(sends);
  });

  it('keeps the offs and says so when an older host can’t take an off-only change', async () => {
    const c = await setup();
    c.watch();
    hostAge.value = 'old';
    forgetHostAge();
    const reply = await c.remote([X, Z]);
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', disabledTools: expect.arrayContaining([X, Z]), keptOff: [Z] } });
    expect(await c.hostRecord()).toEqual([X]);
    await c.restart();
    expect((await c.operations()).keptOff).toEqual([{ agentId: 'builder', tools: [Z], host: 'Desk' }]);
    expect(c.live()?.disabledTools).toEqual(expect.arrayContaining([X, Z]));
  });

  it('shows the host’s reason bounded, on one line and without its file paths', async () => {
    const c = await setup();
    sendFault.value = 'refuse';
    await c.remote([X, Z]);
    const reasons = (await c.operations()).operations.flatMap((operation) => (operation.outcome.status === 'refused' ? [operation.outcome.reason] : []));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('text the host wrote about (a file) and (a file)');
    expect(reasons[0]).not.toContain('someone');
    expect(reasons[0]).not.toContain('\n');
    expect(reasons[0].length).toBeLessThan(400);
  });

  // The host's answer, the route's reply, this app's own reading of it and the change list.
  it('is unknown at every step when the answer is lost, under one change id, also after a restart', async () => {
    const c = await setup();
    sendFault.value = 'lost';
    const reply = await c.remote([Z], { turnOn: [X] });
    const { readSetDisabledToolsReply } = await import('../../shared/remote-connections-parity');
    let read: unknown;
    try { readSetDisabledToolsReply(reply.status, JSON.stringify(reply.body)); } catch (err) { read = err; }
    expect(read).toMatchObject({ outcome: 'unknown', details: { code: 'set_disabled_tools_unconfirmed', operationId: expect.any(String) } });
    const operationId = (read as { details: { operationId: string } }).details.operationId;
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'unknown' }) }));
    sendFault.value = null;
    await c.restart();
    // A further change waits behind the unknown one: it names itself, and the unknown one stays listed.
    const after = await c.remote([X, Z]);
    expect(after).toMatchObject({ status: 200, body: { ok: true, unconfirmed: true, waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'unknown' }) }));
  });

  it('still says a queued turn-on is waiting after a restart, under the same id', async () => {
    const c = await setup();
    down.add('Desk');
    const first = await c.remote([], { turnOn: [X] });
    expect(first).toMatchObject({ status: 200, body: { waitingForHost: true, operationId: expect.any(String) } });
    const { operationId } = first.body as { operationId: string };
    await c.restart();
    expect(await c.remote([X])).toMatchObject({ status: 200, body: { ok: true, disabledTools: [X], waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.operations()).operations.map((operation) => operation.id)).toContain(operationId);
  });

  const unwire = (c: { id: string }) => B.bindings!.bindingManager.unbind('builder', c.id);
  const reading = async (reply: { status: number; body: unknown }) => {
    const { readSetDisabledToolsReply } = await import('../../shared/remote-connections-parity');
    try { return readSetDisabledToolsReply(reply.status, JSON.stringify(reply.body)); } catch (err) { return err; }
  };

  it.each([
    ['the answer is lost', 'lost' as const, 'unknown', 'unknown', 'set_disabled_tools_unconfirmed'],
    ['the host doesn’t take it', 'refuse' as const, 'refused', 'refused', 'set_disabled_tools_refused'],
  ])('keeps the change’s id and its own words when the connection is removed and %s', async (_name, fault, outcome, listed, error) => {
    const c = await setup();
    sendFault.value = fault;
    onSend.run = () => unwire(c);
    const reply = await c.remote([X, Z]);
    expect(reply).toMatchObject({ status: 409, body: { error, operationId: expect.any(String) } });
    expect(JSON.stringify(reply.body)).not.toContain('text the host wrote');
    expect(await reading(reply)).toMatchObject({ outcome });
    const { operationId } = reply.body as { operationId: string };
    const sends = sent.count;
    sendFault.value = null;
    onSend.run = null;
    await c.restart();
    await c.reconnect();
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: listed }) }));
    expect(sent.count).toBe(sends);
  });

  it('says a change is waiting, with its id, when the connection is removed before the reply', async () => {
    const c = await setup();
    down.add('Desk');
    const stop = B.host!.groupProjectHost.onOperationsChanged(() => unwire(c));
    const reply = await c.remote([X, Z]);
    stop();
    expect(c.live()).toBeUndefined();
    expect(reply).toEqual({ status: 200, body: { ok: true, waitingForHost: true, operationId: expect.any(String) } });
    const { operationId } = reply.body as { operationId: string };
    const switchesSent = sent.switches;
    await c.restart();
    await c.reconnect();
    await c.reconnect();
    expect(sent.switches).toBe(switchesSent + 1);
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'applied' }) }));
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
  });

  it('stays a 403 for a caller that isn’t authorized', async () => {
    const c = await setup();
    expect(await c.remote([], undefined, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });
});

describe('a member connected under a default the host has since allowed', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async () => {
    const c = await copy();
    const hostDefaults = (off: string[], on: string[] = []) => as(A, () => A.host!.groupProjectHost.update(c.id, { ...wholeList(off), defaultToolsOn: on }));
    await hostDefaults([X]);
    await c.sync();
    await c.rebindRemoved();
    expect(c.live()?.disabledTools).toEqual([X]);
    await hostDefaults([], [X]);
    await c.sync();
    const rebound = async () => {
      await c.restart();
      await c.rebindRemoved();
      return c.live()?.disabledTools ?? [];
    };
    return { ...c, hostDefaults, rebound };
  };
  const sorted = async (tools: Promise<string[] | undefined>) => [...(await tools) ?? []].sort();
  const BOTH = [X, Y].sort();
  const hostPost = (id: string) => arrive(id, WRITES[0][1]('late'), BUILDER);
  const switches = (change: Record<string, unknown>, address = own('builder')) => ({
    op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, memberTools: { [address]: { off: [], on: [], ...change } } },
  });

  // What the change below is measured against: with no change, the host's default decides at the next binding.
  it('comes back on at the next binding when nothing is changed', async () => {
    const c = await setup();
    expect(await hostPost(c.id)).toMatchObject({ status: 'applied' });
    expect(await c.rebound()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('stays off, here and at the host, when a different tool is turned off', async () => {
    const c = await setup();
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await c.call()).toEqual(DENIED);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    await c.sync();
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await c.call()).toEqual(DENIED);
    expect(await c.operations()).not.toHaveProperty('keptOff');
  });

  it('stays off through a restart while the change waits', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([], [Y]);
    expect((await c.rebound()).sort()).toEqual(BOTH);
    await c.reconnect();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is the same after saving the same list again, whatever the defaults do next', async () => {
    const c = await setup();
    await c.save([], [Y]);
    await c.save([], [Y]);
    await c.sync();
    await c.hostDefaults([Z]);
    await c.sync();
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
  });

  it('keeps a default turned off since, as well', async () => {
    const c = await setup();
    await c.hostDefaults([Z]);
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual([X, Y, Z].sort());
  });

  it('is not added to the member’s list by a canvas wire bound again', async () => {
    const c = await setup();
    await as(B, () => grants.applyConnectionTools('builder', c.id, [], { restore: true }));
    expect(await c.hostRecord()).toEqual([]);
    await c.restart();
    await c.sync();
    expect(await c.hostRecord()).toEqual([]);
  });

  it('stays off when defaults are applied to existing connections', async () => {
    const c = await setup();
    await c.manage('set_group_project_default_tools', { disabled_tools: [Y], apply_to_existing: true });
    await c.sync();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect((await c.rebound()).sort()).toEqual(BOTH);
    // The other member was connected without it, and gets only what was asked.
    expect((await c.hostMap())[own('admin')]).toEqual([Y]);
  });

  it('comes on when it is named to turn on', async () => {
    const c = await setup();
    await c.save([X], [Y]);
    expect(await c.hostRecord()).toEqual([Y]);
    expect(await c.rebound()).toEqual([Y]);
  });

  it('is not taken back off by a change made while its turn-on waits', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([X], []);
    await c.save([], [Y]);
    await c.restart();
    await c.save([], [Y]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
  });

  it('is kept off here when the host refuses the change', async () => {
    const c = await setup();
    sendFault.value = 'refuse';
    await c.save([], [Y]).catch(() => {});
    sendFault.value = null;
    expect(await c.hostRecord()).toBeUndefined();
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is kept off here when the host reads past what the connection has off', async () => {
    const c = await setup();
    hostAge.value = 'before-held';
    await c.save([], [Y]).catch(() => {});
    expect(await c.hostRecord()).toEqual([Y]);
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is not sent, and nothing is turned on, while what is off here can’t be read', async () => {
    const c = await setup();
    const repair = await broken((paths) => paths.networkKeptToolsPath());
    await c.restart();
    await c.switched(true);
    const before = sent.count;
    const refused = await c.save([], [Y]).then(() => undefined, (err: Error) => err);
    expect(refused?.message).toContain('can’t read what is off');
    // Refused before there was a change, so it names none.
    expect(refused).not.toHaveProperty('operationId');
    expect(sent.count).toBe(before);
    expect(await c.call()).toEqual(DENIED);
    await repair();
  });

  it.each([
    ['an empty list', { held: [] }],
    ['a partial list', { held: [Y] }],
    ['no list', {}],
    ['a list of unknown tools', { held: ['nothing_here'] }],
  ])('and other denies the host has accepted are not removed by %s', async (_name, change) => {
    const c = await setup();
    await c.hostSets([X, Z]);
    expect(await arrive(c.id, switches(change), { label: 'membership' })).toMatchObject({ status: 'applied' });
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
    expect(await c.hostRecord()).not.toContain('nothing_here');
  });

  it('can’t be named as off for a member by another computer’s say-so', async () => {
    const c = await setup();
    const refused = { status: 'refused', reason: 'What is off for a member can only come from its own computer, while it is a member.' };
    for (const address of ['lead', `stranger@${B.fp}`]) {
      expect(await arrive(c.id, switches({ held: [X] }, address), { label: 'user' })).toMatchObject(refused);
    }
    expect(await c.hostMap()).toEqual({});
  });

  it('is never turned on by what the connection has off', async () => {
    const c = await setup();
    await c.hostSets([Z]);
    await arrive(c.id, switches({ held: [Z] }), { label: 'membership' });
    expect(await c.hostRecord()).toEqual([Z]);
    expect(await c.hostMap()).toEqual({ [own('builder')]: [Z] });
  });

  // A named turn-on is a request. Until the host accepts it, a change captures the tool as off.
  const xHere = async (c: Awaited<ReturnType<typeof setup>>) => (await c.call()).results[1];
  const X_OFF = `${X} is turned off on this connection.`;
  const turnOnX = (c: Awaited<ReturnType<typeof setup>>) => c.save([X], []).catch(() => {});
  const turnOffY = (c: Awaited<ReturnType<typeof setup>>) => c.save([], [Y]).catch(() => {});
  const unknownIds = async (c: Awaited<ReturnType<typeof setup>>) => (await c.operations()).operations.filter((operation) => operation.outcome.status === 'unknown').map((operation) => operation.id);

  it.each([
    ['on the way to the host', 'vanish' as const],
    ['on the way back, after the host applied it', 'lost' as const],
  ])('stays off when its turn-on is lost %s', async (_name, fault) => {
    const c = await setup();
    sendFault.value = fault;
    await turnOnX(c);
    sendFault.value = null;
    const [unknown] = await unknownIds(c);
    await turnOffY(c);
    expect(await xHere(c)).toBe(X_OFF);
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    await c.reconnect();
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    // The same change stays unknown, and the turn-on went once.
    expect(await unknownIds(c)).toEqual([unknown]);
    expect(sent.switches).toBe(1);
  });

  it('stays off, here and at the host, when its turn-on is refused', async () => {
    const c = await setup();
    sendFault.value = 'refuse-turn-ons';
    await turnOnX(c);
    sendFault.value = null;
    await turnOffY(c);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await xHere(c)).toBe(X_OFF);
  });

  it('stays off when its waiting turn-on is refused, with the other change waiting behind it', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    sendFault.value = 'refuse-turn-ons';
    await c.reconnect();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await xHere(c)).toBe(X_OFF);
  });

  it('stays off when its waiting turn-on is lost, with the other change waiting behind it', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    sendFault.value = 'vanish';
    down.delete('Desk');
    await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    sendFault.value = null;
    await c.reconnect();
    expect(await c.hostRecord()).toBeUndefined();
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    expect(await unknownIds(c)).toHaveLength(1);
  });

  it.each([
    ['at once', false, false],
    ['from the queue, with the other change behind it', true, false],
    ['from the queue, while this copy hasn’t caught up', true, true],
  ])('is on, and stays on, once the host accepts its turn-on %s', async (_name, queued, behind) => {
    const c = await setup();
    if (queued) down.add('Desk');
    await turnOnX(c);
    if (behind) {
      noSync.add('Studio');
      down.delete('Desk');
      await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    }
    await turnOffY(c);
    noSync.clear();
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
    expect(await hostPost(c.id)).toMatchObject({ status: 'applied' });
    expect(await c.rebound()).toEqual([Y]);
    expect(await xHere(c)).toBe('allowed');
  });

  const queueFile = () => as(B, async () => (await import('./group-project-paths')).networkOutboxPath());
  const queued = async () => (JSON.parse(await fsp.readFile(await queueFile(), 'utf-8')) as { items: Array<Record<string, unknown>> }).items;
  const heldIn = (item: Record<string, unknown>) => (
    Object.values((item.write as { patch: { memberTools: Record<string, { held?: string[] }> } }).patch.memberTools)[0].held?.slice().sort());
  /** The host takes what is sent first, then goes away before anything else leaves. */
  const sendOnlyTheFirst = async () => {
    onSend.run = () => down.add('Desk');
    down.delete('Desk');
    await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    onSend.run = null;
  };

  it('keeps the edit to a waiting change through a restart, under its id and author', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [, before] = await queued();
    expect(heldIn(before)).toEqual(BOTH);
    await sendOnlyTheFirst();
    await c.restart();
    const [left, ...more] = await queued();
    expect(more).toEqual([]);
    expect(left).toMatchObject({ id: before.id, author: before.author, queuedAt: before.queuedAt, groupProjectId: before.groupProjectId });
    // Only what this change turns off itself is left.
    expect(heldIn(left)).toEqual([Y]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
    expect((await c.operations()).operations.find((operation) => operation.id === before.id)?.outcome.status).toBe('applied');
  });

  type Queued = Record<string, unknown>;
  /** A later change that can't leave yet: another author's, behind one of theirs still unanswered. */
  const stuck = (off: Queued, over: Queued = {}) => {
    const waiting: Queued = { ...off, ...over, id: 'behind', author: { label: 'builder', agentId: 'builder' } };
    return [{ ...waiting, id: 'unanswered', attempt: { version: 1, batchId: 'sent', since: new Date().toISOString(), sourceMachine: B.fp, host: A.fp, payloadHash: 'x' } }, waiting];
  };
  it.each<[string, (on: Queued, off: Queued) => Queued[], boolean, number]>([
    ['the change behind it holds the tool off', (on, off) => [on, off], false, 1],
    ['only another group project’s change holds it off', (on, off) => [on, ...stuck(off, { groupProjectId: 'gp_other' })], false, 0],
    ['only a change ahead of it holds it off', (on, off) => [...stuck(off), on], false, 0],
    ['the change holding it off is gone once the queue is locked', (on) => [on], true, 0],
  ])('saves the queue after an applied turn-on only when it changes it: %s', async (_name, arrange, seenBefore, saves) => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [on, off] = await queued();
    await fsp.writeFile(await queueFile(), JSON.stringify({ version: 1, items: arrange(on, off) }));
    await c.restart();
    type Internals = { releaseHeld(...args: unknown[]): Promise<void>; saveOutbox(...args: unknown[]): Promise<void>; loadOutbox(): Promise<unknown[]> };
    const host = B.host!.groupProjectHost as unknown as Internals;
    const save = vi.spyOn(host, 'saveOutbox');
    const release = host.releaseHeld.bind(host);
    const made: number[] = [];
    const spy = vi.spyOn(host, 'releaseHeld').mockImplementation(async (...args) => {
      // The first read sees a change that the read under the lock doesn't.
      if (seenBefore) vi.spyOn(host, 'loadOutbox').mockResolvedValueOnce([...await host.loadOutbox(), off]);
      const before = save.mock.calls.length;
      await release(...args);
      made.push(save.mock.calls.length - before);
    });
    await sendOnlyTheFirst();
    spy.mockRestore();
    save.mockRestore();
    expect(made).toEqual([saves]);
  });

  it.each([
    // Another author's, so its missing answer doesn't also hold up the turn-on.
    ['waiting for its answer',() => ({ author: { label: 'builder', agentId: 'builder' }, attempt: { version: 1, batchId: 'sent', since: new Date().toISOString(), sourceMachine: B.fp, host: A.fp, payloadHash: 'x' } })],
    ['sent once and waiting to go again', () => ({ membershipQualified: true })],
  ])('does not edit a change that is %s', async (_name, sentOnce) => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [on, off] = await queued();
    await fsp.writeFile(await queueFile(), JSON.stringify({ version: 1, items: [on, { ...off, ...sentOnce() }] }));
    await c.restart();
    const [, before] = await queued();
    await sendOnlyTheFirst();
    expect(await queued()).toEqual([before]);
  });

  it.each([
    ['says version 1', { v: 1, memberTools: 1 }],
    ['leaves it out', { v: 1 }],
  ])('sends nothing to a host whose capability answer %s', async (_name, body) => {
    const c = await setup();
    hostSays.body = body;
    await as(B, async () => B.host!.groupProjectHost.forgetHostSupport(A.fp));
    const before = sent.count;
    await turnOffY(c);
    await c.reconnect();
    expect(sent.count).toBe(before);
    expect(await c.hostRecord()).toBeUndefined();
    expect([...c.live()?.disabledTools ?? []].sort()).toEqual(BOTH);
  });

  it('keeps both members’ changes made while the host was away', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([], [Y]);
    await as(B, () => grants.applyConnectionTools('admin', c.id, [Z], { turnOn: [] }));
    await c.reconnect();
    const map = await c.hostMap();
    expect([...map[own('builder')]].sort()).toEqual(BOTH);
    expect(map[own('admin')]).toEqual([Z]);
  });
});

describe('default switches saved as the app or another device saves them', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const setup = async () => {
    const h = await hosted([X]);
    const saved = async () => (await as(B, () => B.host!.groupProjectHost.get(h.id)))!;
    const save = (fields: Parameters<typeof import('./group-project-host')['groupProjectHost']['update']>[1]) => as(B, () => B.host!.groupProjectHost.update(h.id, fields, { author: { label: 'user' } }));
    return { ...h, saved, save };
  };

  it('takes a list that only turns tools off', async () => {
    const h = await setup();
    await h.save(wholeList([X, Y]));
    expect((await h.saved()).metadata.defaultDisabledTools).toEqual([X, Y]);
  });

  it.each([
    ['leaving a default out', wholeList([])],
    ['turning one off and leaving another out', wholeList([Y])],
    ['naming them in something other than a list', { metadata: { ...wholeList([]).metadata, defaultToolsOn: X } }],
  ])('refuses the whole save, its other fields included, when %s', async (_name, fields) => {
    const h = await setup();
    const before = await h.saved();
    await expect(h.save({ name: 'Renamed', description: 'New', ...fields })).rejects.toThrow(BACK_ON);
    expect(await h.saved()).toEqual(before);
  });

  it('turns on what a device elsewhere names with the list, and doesn’t save the names', async () => {
    const h = await setup();
    await h.save({ metadata: { ...wholeList([Y]).metadata, defaultToolsOn: [X] } });
    const { metadata } = await h.saved();
    expect(metadata.defaultDisabledTools).toEqual([Y]);
    expect(metadata).not.toHaveProperty('defaultToolsOn');
  });
});

describe('a member of a group project held here, changed from another device', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async () => {
    const h = await hosted([]);
    await h.settings([X]);
    const parity = (await import('./annex-connections-parity')).createDefaultAnnexConnectionsParityHost();
    const remote = (disabledTools: string[], options?: Record<string, unknown>) => as(B, () => parity.setDisabledToolsForRemote(
      { agentId: 'builder', targetId: h.id, disabledTools, ...(options && { options }) }, () => true));
    const record = h.own;
    const live = () => [...h.live().disabledTools ?? []].sort();
    const state = async () => ({ record: await record(), live: live(), operations: await as(B, () => B.host!.groupProjectHost.operations(h.id)) });
    return { ...h, remote, record, live, state };
  };

  it('takes a list that only turns tools off', async () => {
    const h = await setup();
    expect(await h.remote([X, Z])).toEqual({ status: 200, body: { ok: true } });
    expect([...await h.record() ?? []].sort()).toEqual([X, Z].sort());
    expect(h.live()).toEqual([X, Z].sort());
  });

  it.each([
    ['leaves out a tool that is off', [], undefined],
    ['turns one off and leaves another out', [Z], undefined],
    ['names another tool', [Z], { turnOn: [Y] }],
    ['draws the wire anew without it', [], { start: true }],
  ])('refuses the whole change, touching nothing, when it %s', async (_name, disabled, options) => {
    const h = await setup();
    const before = await h.state();
    expect(await h.remote(disabled, options)).toMatchObject(UNAVAILABLE);
    expect(await h.state()).toEqual(before);
    await restartB();
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X]);
  });

  it('turns on what it names', async () => {
    const h = await setup();
    expect(await h.remote([], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true } });
    expect(await h.record()).toEqual([]);
    expect(h.live()).toEqual([]);
  });

  it('counts a tool only the live connection has off', async () => {
    const h = await setup();
    B.bindings!.bindingManager.setDisabledTools('builder', h.id, [X, Y]);
    expect(await h.remote([X])).toMatchObject(UNAVAILABLE);
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X, Y].sort());
  });

  it('refuses a list that a switch turned off meanwhile makes a turn-on', async () => {
    const h = await setup();
    const host = B.host!.groupProjectHost;
    const write = host.updateMembership.bind(host);
    const spy = vi.spyOn(host, 'updateMembership').mockImplementationOnce(async (...args) => {
      // Someone else turns a tool off after the request was checked.
      await write(h.id, (m: GroupProjectMembership) => { m.disabledTools = { ...m.disabledTools, builder: [X, Y] }; });
      return write(...args);
    });
    expect(await h.remote([X, Z])).toMatchObject(UNAVAILABLE);
    spy.mockRestore();
    expect([...await h.record() ?? []].sort()).toEqual([X, Y].sort());
  });

  it('refuses a change for a member with no connection here, saving it nowhere', async () => {
    const h = await setup();
    B.bindings!.bindingManager.unbind('builder', h.id);
    const store = await import('./connection-grants-store');
    expect(await h.remote([X, Z])).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', message: expect.stringContaining('Nothing was changed.') } });
    await expect(as(B, () => grants.applyConnectionTools('builder', h.id, [X, Z]))).rejects.toThrow('Nothing was changed.');
    expect(await h.record()).toEqual([X]);
    expect(store.getConnectionDirection({ agentId: 'builder' }, { agentId: h.id })).toBeUndefined();
    // An agent connection that isn't bound now is still saved.
    await as(B, () => grants.applyConnectionTools('builder', 'admin', [Z]));
    expect(store.getConnectionDirection({ agentId: 'builder' }, { agentId: 'admin' })?.disabledTools).toEqual([Z]);
  });

  it('leaves the record standing for a wire bound again', async () => {
    const h = await setup();
    expect(await h.remote([], { restore: true })).toEqual({ status: 200, body: { ok: true } });
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X]);
  });
});

describe('a connection of another kind under the same id', () => {
  const X = 'post_bulletin', Z = 'delete_messages';
  /** Off on an agent connection: names no group project list would keep. */
  const THEIRS = ['send_message', 'wake_agent'];
  /** `builder`'s connection under this id replaced by one of this kind, with these off. */
  const replace = (id: string, targetKind: 'agent' | 'browser' | 'group-project', off: string[]) => {
    const { bindingManager } = B.bindings!;
    bindingManager.unbind('builder', id);
    bindingManager.bind('builder', { targetId: id, targetKind, label: 'Other' });
    bindingManager.setDisabledTools('builder', id, [...off]);
  };
  const offOf = (id: string) => B.bindings!.bindingManager.getBindingsForAgent('builder').find((b) => b.targetId === id)?.disabledTools ?? [];
  const store = () => import('./connection-grants-store');
  /** An authorization whose `prepare` runs this first. */
  const during = (change: () => void) => ({ prepare: async () => { change(); }, check: () => {} });

  it.each([
    ['agent', [X, ...THEIRS]],
    ['group-project', [] as string[]],
  ] as const)('a turn-on the host accepts later, with a %s connection there by then', async (kind, expected) => {
    const c = await copy();
    await c.switchOff([X]);
    down.add('Desk');
    // The watch for the host's answer stops once the answer has been followed.
    const host = B.host!.groupProjectHost;
    const subscribe = host.onOperationsChanged.bind(host);
    const followed = vi.fn();
    const spy = vi.spyOn(host, 'onOperationsChanged').mockImplementationOnce((listener) => {
      const stop = subscribe(listener);
      return () => { followed(); stop(); };
    });
    await c.save([X, ...THEIRS], []);
    replace(c.id, kind, [X, ...THEIRS]);
    await c.reconnect();
    await vi.waitFor(() => expect(followed).toHaveBeenCalled(), { timeout: 4_000 });
    spy.mockRestore();
    expect(await c.hostRecord()).toEqual([]);
    expect(offOf(c.id)).toEqual(expected);
  });

  it.each([
    ['turns a tool on', [X, ...THEIRS]],
    ['only turns tools off', []],
  ])('a member change that %s, replaced before it is saved', async (_name, turnOn) => {
    const h = await hosted([]);
    await h.settings([X]);
    const change = as(B, () => {
      const pending = grants.applyConnectionTools('builder', h.id, turnOn.length ? [Z] : [X, Z], { turnOn: [...turnOn] });
      replace(h.id, 'agent', THEIRS);
      return pending;
    });
    if (turnOn.length) {
      await expect(change).rejects.toThrow('Nothing was changed.');
      expect(await h.own()).toEqual([X]);
    } else {
      await change;
      expect([...await h.own() ?? []].sort()).toEqual([X, Z].sort());
    }
    expect(offOf(h.id)).toEqual(THEIRS);
  });

  it('turns nothing on for a member change whose connection is removed before it is saved', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await expect(as(B, () => {
      const pending = grants.applyConnectionTools('builder', h.id, [], { turnOn: [X] });
      B.bindings!.bindingManager.unbind('builder', h.id);
      return pending;
    })).rejects.toThrow('Nothing was changed.');
    expect(await h.own()).toEqual([X]);
  });

  it('is still turned on and off by a member change when it is the group project’s', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await as(B, () => grants.applyConnectionTools('builder', h.id, [Z], { turnOn: [X] }));
    expect(await h.own()).toEqual([Z]);
    expect(offOf(h.id)).toEqual([Z]);
  });

  it('keeps a member’s tools off when agent switches under that id change', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    stops.push(grants.startConnectionGrants());
    const { setConnectionTools, removeConnectionDirection } = await store();
    await as(B, () => setConnectionTools({ agentId: 'builder' }, { agentId: h.id }, [Z]));
    expect(offOf(h.id)).toEqual([X]);
    await as(B, () => removeConnectionDirection({ agentId: 'builder' }, { agentId: h.id }));
    expect(offOf(h.id)).toEqual([X]);
  });

  it('keeps a member’s tools off when a source restores an agent connection under that id', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await as(B, async () => {
      B.persisted!.applyPersistedBinding({
        agentId: 'builder', targetId: h.id, targetKind: 'agent', label: 'Other',
        ...B.persisted!.startingTools({ disabledTools: [], enabledTools: [] }),
      });
    });
    expect(offOf(h.id)).toEqual([X]);
  });

  it.each([
    ['restored from saved agent switches', 'agent', true],
    ['restored with nothing saved', 'agent', false],
    ['of another sort', 'browser', false],
  ] as const)('keeps a member’s tools off when a connection %s is replaced while its change is authorized', async (_name, kind, saved) => {
    await hosted([]);
    const id = 'other-id';
    const { setConnectionTools } = await store();
    if (saved) await as(B, () => setConnectionTools({ agentId: 'builder' }, { agentId: id }, []));
    replace(id, kind, []);
    const precondition = during(() => replace(id, 'group-project', [X]));
    await as(B, () => grants.applyConnectionTools('builder', id, [], { restore: kind === 'agent', precondition }));
    expect(offOf(id)).toEqual([X]);
  });
});
