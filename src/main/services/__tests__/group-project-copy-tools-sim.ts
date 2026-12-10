/**
 * Shared two-machine simulation fixture for the group-project copy-tools suites
 * (#5096 follow-up, split for #4526): two in-process desktops, the real tool
 * registry on the copy, and a real call at the end of every case.
 *
 * Import this first, straight after vitest, and call registerCopyToolsSimHooks()
 * at file top level. Retains the exact per-case two-machine vi.resetModules()
 * isolation, fresh temp homes, teardown and cold restartB behavior.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { seedPairedPeers } from '../../../../test/paired-peers-fixture';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readSyncResponse, readWriteRequest, readWriteResponse, readSyncRequest, supportsMemberTools, type MembershipPatch } from '../../../shared/group-project-network';
import type { CanvasStoreSnapshot } from '../canvas-store-reader';
import type { PersistedBinding } from '../persisted-bindings';

const world = vi.hoisted(() => ({
  als: null as unknown as AsyncLocalStorage<{ home: string; fp: string; projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }> }>,
  fallbackHome: '',
  grants: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => world.als?.getStore()?.home ?? world.fallbackHome } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../annex-network-profile', () => ({ annexEphemeralSession: () => false }));
vi.mock('../annex-identity', () => ({ getIdentity: () => (world.als?.getStore() ? { fingerprint: world.als.getStore()!.fp } : null) }));
vi.mock('../annex-settings', () => ({ networkEnabled: () => true, getSettings: () => ({ alias: '', deviceName: 'Studio' }) }));
const projectsHere = () => world.als?.getStore()?.projects ?? [];
vi.mock('../project-store', () => ({
  list: vi.fn(async () => projectsHere().map(({ id, name, path }) => ({ id, name, path }))),
  onProjectsChanged: vi.fn(() => () => {}),
  peekProjects: vi.fn(() => projectsHere()),
}));
vi.mock('../project-links-store', () => ({ projectLinksStore: () => ({ groups: (): Array<Array<{ machine: string; projectId: string }>> => [], onChange: () => () => {} }) }));
vi.mock('../annex-client', () => ({
  getSatellites: () => machines.filter((m) => m.fp !== world.als?.getStore()?.fp).map((m) => ({
    fingerprint: m.fp, alias: m.name, state: down.has(m.name) ? 'disconnected' : 'connected',
    snapshot: { projects: m.projects, agents: Object.fromEntries((m.projects ?? []).map((p) => [p.id, p.agents])), quickAgents: {} },
  })),
  onSatelliteSnapshot: () => () => {},
}));
vi.mock('../quick-agent-events', () => ({ knownQuickAgents: () => new Map() }));
vi.mock('../canvas-store-reader', () => ({ readAllCanvasStores: async (): Promise<CanvasStoreSnapshot[]> => [] }));
vi.mock('../canvas-wire-source', () => ({ canvasWireBindingSource: { id: 'canvas-wires', collect: async (): Promise<PersistedBinding[]> => [], inspect: async (): Promise<PersistedBinding[]> => [] } }));
vi.mock('../agent-config', () => ({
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
vi.mock('../clubhouse-mcp/mcp-call-gate', async (original) => ({ ...await original<typeof import('../clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../agent-grants-store', () => ({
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

export interface Machine {
  name: string; fp: string; home: string;
  projects?: Array<{ id: string; name: string; path: string; key: string; agents: Array<{ id: string; name: string }> }>;
  host?: typeof import('../group-project-host');
  registry?: typeof import('../group-project-registry');
  membership?: typeof import('../group-project-membership');
  bulletin?: typeof import('../group-project-bulletin');
  persisted?: typeof import('../persisted-bindings');
  bindings?: typeof import('../clubhouse-mcp/binding-manager');
  tools?: typeof import('../clubhouse-mcp/tool-registry');
  grants?: typeof import('../connection-grants');
}

const fp = (n: string) => Array.from({ length: 32 }, () => n).join(':');
export const A: Machine = { name: 'Desk', fp: fp('aa'), home: '' };
export const B: Machine = { name: 'Studio', fp: fp('bb'), home: '' };
const machines = [A, B];
const byFp = (f: string) => machines.find((m) => m.fp === f.toLowerCase())!;
export const down = new Set<string>();
/** Computers whose syncs fail while their writes still go through. */
export const noSync = new Set<string>();

export function as<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
  return world.als.run({ home: m.home, fp: m.fp, projects: m.projects }, fn);
}
export const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));
export function linkFor(self: Machine) {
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
export const hostAge: { value: 'new' | 'old' | 'rolled-back' | 'before-held' } = { value: 'new' };
export const sendFault: { value: null | 'refuse' | 'lost' | 'vanish' | 'refuse-turn-ons' } = { value: null };
export const sent = { count: 0, switches: 0 };
/** The host's capability answer. */
const CURRENT_HOST = { v: 1, memberTools: 2 };
export const hostSays: { body: unknown } = { body: CURRENT_HOST };
/** Runs while a change is on its way to the host. */
export const onSend: { run: null | (() => void) } = { run: null };
export const HOST_WORDS = `text the host wrote about /Users/someone/private\nand C:\\\\Users\\\\someone ${'more '.repeat(200)}`;

export const stops: Array<() => void> = [];
export const worldGrants = (): Map<string, unknown> => world.grants;

export function registerCopyToolsSimHooks(): void {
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
      m.host = await import('../group-project-host');
      m.registry = await import('../group-project-registry');
      m.membership = await import('../group-project-membership');
      m.bulletin = await import('../group-project-bulletin');
      m.persisted = await import('../persisted-bindings');
      m.bindings = await import('../clubhouse-mcp/binding-manager');
      m.host.groupProjectHost.setNetworkLink(linkFor(m));
      const { remoteGroupProjectGrantGate } = await import('../group-project-remote-grants');
      m.host.groupProjectHost.setRemoteWriteGate(remoteGroupProjectGrantGate);
      await seedPairedPeers(() => m.fp);
      if (m !== A) continue;
      // The host's own tools, for calls by its own agent.
      A.tools = await import('../clubhouse-mcp/tool-registry');
      A.grants = await import('../connection-grants');
      (await import('../clubhouse-mcp/tools/group-project-tools')).registerGroupProjectTools();
      (await import('../agent-registry')).agentRegistry.register('lead', { projectPath: '/a/app', orchestrator: 'claude-code', runtime: 'pty' } as never);
    }
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    // Every computer is quiet before any home goes: one's late write can reach another's.
    for (const m of machines) await settle(m);
    for (const m of machines) {
      m.host!.groupProjectHost._resetForTesting();
      m.registry!.groupProjectRegistry._resetForTesting();
      m.membership!._resetMembershipForTesting();
      m.persisted!._resetPersistedBindingSourcesForTesting();
      m.bindings!.bindingManager._resetForTesting();
      await fsp.rm(m.home, { recursive: true, force: true });
    }
    await fsp.rm(world.fallbackHome, { recursive: true, force: true });
  });
}

/**
 * Finish what `m` still has to write (#5398): the startup migration and any running
 * reconcile first, then the registry and boards they may have changed. Dropping the
 * boards also clears their debounced write timers. Stop watchers before this.
 */
async function settle(m: Machine): Promise<void> {
  await m.membership!._whenMembershipIdleForTesting();
  await as(m, async () => { await m.host!.groupProjectHost.flushRegistry(); await m.host!.groupProjectHost.flushBoards(); });
  m.bulletin!._resetAllBoardsForTesting();
}

export const SWITCHED = ['read_topic', 'post_bulletin'];
export const ALLOWED = { advertised: SWITCHED, results: ['allowed', 'allowed'] };
export const DENIED: { advertised: string[]; results: string[] } = { advertised: [], results: SWITCHED.map((tool) => `${tool} is turned off on this connection.`) };

/** B's tools as they are loaded now (again after a restart). */
export const startB = async () => {
  B.tools = await import('../clubhouse-mcp/tool-registry');
  B.grants = await import('../connection-grants');
  (await import('../clubhouse-mcp/tools/group-project-tools')).registerGroupProjectTools();
  (await import('../clubhouse-mcp/tools/group-project-management-tools')).registerGroupProjectManagementTools();
  const { agentRegistry } = await import('../agent-registry');
  for (const agent of ['builder', 'admin']) agentRegistry.register(agent, { projectPath: '/b/app', orchestrator: 'claude-code', runtime: 'pty' } as never);
};
export const bindB = () => as(B, async () => {
  B.persisted!.registerPersistedBindingSource(B.membership!.membershipBindingSource);
  await B.persisted!.rebuildPersistedBindings();
});
/** Every module of B loaded again, so only what is on disk survives. */
export const restartB = async () => {
  // A quit ends the watchers; left on, the old modules could write after this.
  for (const stop of stops.splice(0)) stop();
  await settle(B);
  B.host!.groupProjectHost._resetForTesting();
  B.registry!.groupProjectRegistry._resetForTesting();
  vi.resetModules();
  B.host = await import('../group-project-host');
  B.registry = await import('../group-project-registry');
  B.membership = await import('../group-project-membership');
  B.bulletin = await import('../group-project-bulletin');
  B.persisted = await import('../persisted-bindings');
  B.bindings = await import('../clubhouse-mcp/binding-manager');
  B.host.groupProjectHost.setNetworkLink(linkFor(B));
  B.host.groupProjectHost.setRemoteWriteGate((await import('../group-project-remote-grants')).remoteGroupProjectGrantGate);
  await seedPairedPeers(() => B.fp);
  await startB();
  await bindB();
};
/** A management tool called by `admin` on B, with its parsed reply. */
export const manageB = async (id: string, tool: string, args: Record<string, unknown>) => {
  const result = await as(B, () => B.tools!.callTool('admin', tool, { group_project: id, ...args }));
  return { isError: !!result.isError, reply: JSON.parse((result.content[0] as { text: string }).text) };
};

/** A copy (B) of a group project A hosts, with B's agents bound from the record and the real tools. */
export async function copy() {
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
    const listed = B.tools!.getScopedToolList('builder').map((t) => t.name);
    const results: string[] = [];
    for (const tool of SWITCHED) {
      const result = await as(B, () => B.tools!.callTool('builder', B.tools!.buildToolName(live()!, tool), { topic: 'work', body: 'from builder' }));
      results.push(result.isError ? (result.content[0] as { text: string }).text : 'allowed');
    }
    return { advertised: SWITCHED.filter((tool) => listed.includes(B.tools!.buildToolName(live()!, tool))), results };
  };
  const manage = async (tool: string, args: Record<string, unknown>) => {
    const result = await as(B, () => B.tools!.callTool('admin', tool, { group_project: id, ...args }));
    expect(result.isError, (result.content[0] as { text: string }).text).toBeFalsy();
  };
  /** A save from the tools dialog: `opened` is what was off when it opened. */
  const save = (opened: string[], tools: string[]) => as(B, () => B.grants!.applyConnectionTools('builder', id, [...tools], { turnOn: opened.filter((tool) => !tools.includes(tool)) }));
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
    const patch: MembershipPatch = { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { disabledTools: map } };
    const write = { op: 'membership', patch };
    const item = { id: `older-${Math.random().toString(36).slice(2)}`, groupProjectId: id, author, queuedAt: new Date().toISOString(), write };
    const answer = await as(A, () => A.host!.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [item] }))));
    return answer.results[0];
  };
  return { id, call, manage, switchOff, save, hostSets, hostRecord, hostMap, hostMapSets, operations, olderCopySends, sync, reconnect, offAt, switched, restart, bind, rebindRemoved, watch, live };
}

export const own = (agent: string) => `${agent}@${B.fp}`;
export const forgetHostAge = () => B.host!.groupProjectHost.forgetHostSupport(A.fp);

/** The copy’s own files made unreadable, and put back. */
export async function broken(file: (paths: typeof import('../group-project-paths')) => string, content = 'not json') {
  const target = await as(B, async () => file(await import('../group-project-paths')));
  const before = await fsp.readFile(target, 'utf-8').catch((): undefined => undefined);
  await fsp.writeFile(target, content);
  return () => before === undefined ? fsp.rm(target) : fsp.writeFile(target, before);
}

/** A write as another computer's request arrives at the host, whatever version of the app made it. */
export async function arrive(groupProjectId: string, write: unknown, author: { label: string; agentId?: string }, read = true) {
  const item = { id: `sent-${Math.random().toString(36).slice(2)}`, groupProjectId, author, queuedAt: new Date().toISOString(), write };
  const request = wire({ v: 1, writes: [item] });
  const answer = await as(A, () => A.host!.groupProjectHost.applyRemoteWrites(B.fp, read ? readWriteRequest(request) : request as never));
  return answer.results[0];
}

/** What a write could change on the host. */
export const onHost = (id: string) => as(A, async () => {
  const host = A.host!.groupProjectHost;
  const { description, instructions } = (await host.get(id))!;
  const messages = (await host.readTopic(id, 'work')).map((message) => message.body);
  return { description, instructions, messages, subscriptions: (await host.getMembership(id)).subscriptions };
});

export const BUILDER = { agentId: 'builder', label: 'builder' };
export const membershipWrite = (set: Record<string, unknown>): { op: 'membership'; patch: MembershipPatch } => ({ op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set } });
export const turnedOffFor = (tool: string) => ({ status: 'refused', reason: `${tool} is turned off for this member on this group project.` });

export const WRITES: Array<[string, (messageId: string) => unknown, { label: string; agentId?: string }]> = [
  ['post_bulletin', () => ({ op: 'post', sender: 'builder', topic: 'work', body: 'from builder' }), BUILDER],
  ['delete_messages', (messageId) => ({ op: 'deleteMessage', topic: 'work', messageId }), BUILDER],
  ['clear_topic', () => ({ op: 'deleteTopic', topic: 'work' }), BUILDER],
  ['set_project_info', () => ({ op: 'update', fields: { description: 'Changed' } }), BUILDER],
  ['subscribe_topic', () => membershipWrite({ subscriptions: { [own('builder')]: { add: ['releases'], remove: [] } } }), { label: 'membership' }],
];

export const BACK_ON = 'This would turn default tools back on that are off on this group project. Change those switches from an up to date Clubhouse.';
export const wholeList = (tools: string[]) => ({ metadata: { defaultDisabledTools: tools, defaultDisabledToolsVersion: 2 } });

/** A group project B itself holds, with its two agents as members bound from the record. */
export async function hosted(defaults: string[]) {
  await startB();
  const { id } = await as(B, () => B.host!.groupProjectHost.create('Local', { scope: { level: 'app', reach: 'local' } }));
  await as(B, () => B.host!.groupProjectHost.update(id, wholeList(defaults)));
  await as(B, () => B.host!.groupProjectHost.updateMembership(id, (m) => {
    for (const agent of ['builder', 'admin']) m.explicit.push({ address: agent, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
  }));
  world.grants.set('admin', { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id }, mode: 'allow', by: 'user' })) });
  await bindB();
  const live = () => B.bindings!.bindingManager.getBindingsForAgent('builder').find((b) => b.targetId === id)!;
  const ownDisabled = async () => (await as(B, () => B.host!.groupProjectHost.getMembership(id))).disabledTools?.builder;
  const settings = (disabled: string[], enable?: string[]) => manageB(id, 'set_group_project_member_settings', { agent: 'builder', disabled_tools: disabled, ...(enable && { enable_tools: enable }) });
  const setDefaults = (disabled: string[], apply: boolean, enable?: string[]) => manageB(id, 'set_group_project_default_tools', { disabled_tools: disabled, apply_to_existing: apply, ...(enable && { enable_tools: enable }) });
  const use = async (tool: string) => {
    const result = await as(B, () => B.tools!.callTool('builder', B.tools!.buildToolName(live(), tool), { topic: 'work', body: 'from builder' }));
    return result.isError ? (result.content[0] as { text: string }).text : 'allowed';
  };
  return { id, live, own: ownDisabled, settings, setDefaults, use };
}

export const UNAVAILABLE = { status: 409, body: { error: 'set_disabled_tools_enable_unavailable' } };
