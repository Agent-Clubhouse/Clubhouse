import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { AgentConnectionSources, ConnectionPairSources } from '../../shared/connection-sources';
import type { RemoteConnectionPageSource } from '../../shared/remote-details-query';
import { directionKey } from '../../shared/connection-grants';
import type { DispatcherLink } from '../../shared/types';

const m = vi.hoisted(() => ({
  root: '',
  /** The names Clubhouse knows, by agent address, computer and group project. */
  agents: new Map<string, string>(), devices: new Map<string, string>(), groups: new Map<string, string>(),
  projects: [] as Array<{ id: string; name: string; path: string }>,
  links: [] as DispatcherLink[],
  /** Set: what listing answers instead of reading the sources. */
  sources: null as null | (() => AgentConnectionSources),
  listings: 0,
  satellites: new Map<string, { state: string }>(),
  peers: null as null | Array<{ fingerprint: string; lastSeen: string }>,
  /** Whether the pairing a saved direction belongs to has ended, or for which directions. */
  ended: false as boolean | ((direction: string) => boolean),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => m.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-client', () => ({ getSatellite: (id: string) => m.satellites.get(id) }));
vi.mock('./annex-peers', async (importOriginal) => ({ ...await importOriginal<typeof import('./annex-peers')>(), peekStatusPeers: () => m.peers }));
vi.mock('./actions/details-names', () => ({ actionDetailsNames: () => ({
  names: { agent: (id: string) => m.agents.get(id), device: (id: string) => m.devices.get(id), groupProject: (id: string) => m.groups.get(id), project: () => undefined, dispatcher: () => 'Dispatcher' },
  notices: () => [],
}) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'disp', isDispatcherIdentityAgentId: (id: string) => id === 'disp', dispatcherDisplayName: () => 'Dispatcher' }));
vi.mock('./dispatcher-connections', () => ({ listDispatcherLinksForUser: async () => m.links, isRemovalUnsaved: async () => false, recordUserRemoval: vi.fn() }));
vi.mock('./dispatcher-wire-source', () => ({ saveWireRemoval: vi.fn() }));
vi.mock('./orchestrator-connections', () => ({ removeStoredPair: vi.fn() }));
vi.mock('./connection-card', () => ({ CARD_CONNECTION_SOURCE_ID: 'connections-card', removeCardConnection: vi.fn() }));
vi.mock('./connection-grants', async () => {
  const { parseAgentAddress } = await import('../../shared/agent-address');
  return { forgetDispatcherDirection: vi.fn(), removeUserLink: vi.fn(),
    connectionEnd: (id: string) => { const { agentId, machine } = parseAgentAddress(id); return { agentId, ...(machine && { machineId: machine }) }; } };
});
vi.mock('./project-store', () => ({ list: async () => m.projects, peekProjectsChecked: async () => ({ projects: m.projects, readable: true }) }));
vi.mock('./group-project-host', async () => (await import('./__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('./group-project-registry', () => {
  const list = async () => [...m.groups].map(([id, name]) => ({ id, name }));
  return { groupProjectRegistry: { list, peek: list } };
});
vi.mock('./pairing-bindings', async (importOriginal) => {
  const original = await importOriginal<typeof import('./pairing-bindings')>();
  return { ...original, recordActive: (_store: string, key: string) => !(typeof m.ended === 'function' ? m.ended(key) : m.ended) };
});
vi.mock('./connection-sources', async (importOriginal) => {
  const original = await importOriginal<typeof import('./connection-sources')>();
  return { ...original, inspectConnectionSources: async (id: string) => { m.listings++; return m.sources ? { wires: new Map(), ...m.sources() } : original.inspectConnectionSources(id); } };
});

import { globalCanvasKvDir, projectCanvasKvDir } from './canvas-store-reader';
import { canvasWireBindingSource } from './canvas-wire-source';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { setManagedGroupProjects } from './managed-group-projects';
import {
  _resetPersistedBindingSourcesForTesting, markBindingRemovedByUser, rebuildPersistedBindings, registerPersistedBindingSource, type PersistedBinding,
} from './persisted-bindings';
import { readConnectionCard, type ConnectionCardReadOptions } from './remote-connection-card';
import { card } from './remote-details-presentation';

const STUDIO = Array.from({ length: 16 }, () => 'ab').join(':');
const remote = (id: string) => `${id}@${STUDIO}`;
const GRANTS = 'connection-grants.json';
const NOW = '2026-12-01T00:00:00.000Z';
const NO_SOURCE = 'Connected now, but no saved source lists it.';

const read = async (options: Partial<ConnectionCardReadOptions> = {}) => {
  const c = card('connections', 'Connections');
  await readConnectionCard(c, 'lead', { authorized: () => true, ...options });
  return c;
};
const page = (source: RemoteConnectionPageSource, offset = 0, projectOffset = 0) => read({ page: { card: 'connections', source, offset, projectOffset } });
/** Each row without its switches. */
const rowsOf = (c: Awaited<ReturnType<typeof read>>) => Object.fromEntries(c.rows.map((r) => [r.label, r.value.split(' · To ')[0]]));
const labels = (c: Awaited<ReturnType<typeof read>>) => c.rows.map((r) => r.label);

const agentWire = (agentId: string, targetId: string, extra: Partial<PersistedBinding> = {}): PersistedBinding => ({
  agentId, targetId, targetKind: 'agent', label: `Label of ${targetId}`, agentName: m.agents.get(agentId) ?? agentId, targetName: m.agents.get(targetId) ?? targetId, ...extra,
});
const bothWays = (a: string, b: string) => [agentWire(a, b), agentWire(b, a)];
const saved = (from: string, to: string, extra: Record<string, unknown> = {}) => {
  const end = (id: string) => { const [agentId, machineId] = id.split('@'); return { agentId, ...(machineId && { machineId }) }; };
  return { from: end(from), to: end(to), disabledTools: [], updatedAt: NOW, ...extra };
};
const writeGrants = (...directions: unknown[]) => fs.writeFileSync(path.join(m.root, GRANTS), JSON.stringify({ version: 1, directions }));
const listing = (...pairs: Array<Pick<ConnectionPairSources, 'agentId' | 'targetId'> & Partial<ConnectionPairSources>>) => {
  m.sources = () => ({ pairs: pairs.map((p) => ({ bound: false, sources: [], ...p })), unreadable: [] });
};

/** sha256 of every file under the data folder and the projects, to prove nothing was written. */
function snapshotTree(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else out[path.relative(m.root, file)] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  walk(m.root);
  return out;
}

const reset = () => {
  bindingManager._resetForTesting();
  bindingManager.setConnectionToolsSource(null, null);
  bindingManager.setConnectionInstructionsSource(null);
  _resetPersistedBindingSourcesForTesting();
  setManagedGroupProjects(null);
};
beforeEach(() => {
  m.root = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-card-'));
  m.agents = new Map([['lead', 'Lead'], ['disp', 'Dispatcher']]);
  m.devices = new Map([[STUDIO, 'Studio']]);
  m.groups = new Map();
  Object.assign(m, { projects: [], links: [], sources: null, listings: 0, ended: false, satellites: new Map(), peers: null });
  reset();
});
afterEach(() => { reset(); removeTestTempDirSync(m.root); });

describe('a profile with every kind of connection', () => {
  /** Another project's agents and folder: nothing about them belongs in this agent's card. */
  const PRIVATE = [agentWire('PRIVATE_A', 'PRIVATE_B'), agentWire('PRIVATE_B', 'PRIVATE_A')];
  let collected: string[] = [];
  const register = (id: string, bindings: PersistedBinding[], inspected = false) => {
    const list = async () => [...bindings, ...PRIVATE];
    registerPersistedBindingSource({ id, collect: async () => { collected.push(id); return list(); }, ...(inspected && { inspect: list }) });
  };
  const writeCanvas = (dir: string, views: unknown[], wires: unknown[]) => {
    fs.mkdirSync(dir, { recursive: true });
    const canvases = [{ id: 'cv', name: 'PRIVATE_CANVAS', views, viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 1 }];
    for (const [name, value] of [['canvas-instances', canvases], ['canvas-wires', wires]] as const) {
      for (const suffix of ['.json', '.json.bak']) fs.writeFileSync(path.join(dir, `${name}${suffix}`), JSON.stringify(value));
    }
  };
  const agentCard = (agentId: string) => ({ id: `card_${agentId}`, type: 'agent', agentId, metadata: {} });
  const widget = (id: string, type: string, metadata = {}) => ({ id, type: 'plugin', pluginWidgetType: `plugin:${type}`, metadata });

  beforeEach(async () => {
    for (const [id, name] of [
      ['parent', 'Orchestrator'], ['helper', 'Helper one'], ['canvas_peer', 'Canvas peer'], ['canvas_in', 'Canvas sender'], ['closed', 'Closed agent'], ['tool_peer', 'Tool peer'],
      ['dl_peer', 'Linked peer'], ['dl_off', 'Suspended peer'], ['user_peer', 'Your peer'], ['card_peer', 'Card peer'], ['zone_peer', 'Zone peer'],
      [remote('r_user'), 'Remote user on Studio'], [remote('r_tool'), 'Remote tool on Studio'], [remote('r_in'), 'Remote sender on Studio'], [remote('r_disp'), 'Remote Dispatcher on Studio'],
    ]) m.agents.set(id, name);
    m.groups.set('gp_wire', 'Team one').set('gp_member', 'Team two');
    const project = path.join(m.root, 'PRIVATE_FOLDER');
    m.projects = [{ id: 'proj', name: 'PRIVATE_PROJECT', path: project }];
    const targets = ['canvas_peer', 'closed'].map((id) => agentWire('lead', id));
    writeCanvas(globalCanvasKvDir(), [
      ...['lead', 'canvas_peer', 'canvas_in', 'closed'].map(agentCard),
      widget('gp_card', 'group-project:group-project', { groupProjectId: 'gp_wire' }), widget('page', 'browser:webview'), widget('shell', 'terminal:shell'),
    ], [
      ...targets, agentWire('canvas_in', 'lead', { instructions: { '*': 'PRIVATE_INSTRUCTIONS' } }),
      agentWire('lead', 'gp_wire', { targetKind: 'group-project' }),
      agentWire('lead', 'page', { targetKind: 'browser', targetName: 'Docs page' }), agentWire('lead', 'shell', { targetKind: 'terminal', targetName: 'Build shell' }),
    ]);
    writeCanvas(projectCanvasKvDir(project), ['PRIVATE_A', 'PRIVATE_B'].map(agentCard), PRIVATE);

    registerPersistedBindingSource(canvasWireBindingSource);
    register('helper-wires', [...bothWays('lead', 'helper'), ...bothWays('parent', 'lead')]);
    register('orchestrator-connections', bothWays('lead', 'tool_peer'));
    register('dispatcher-wires', bothWays('lead', 'disp'), true);
    register('dispatcher-connections', bothWays('lead', 'dl_peer'), true);
    register('user-connections', bothWays('lead', 'user_peer'));
    register('connections-card', [agentWire('lead', 'card_peer')]);
    register('network-connections', [agentWire('lead', remote('r_user'))]);
    register('network-agent-connections', [agentWire('lead', remote('r_tool'))]);
    register('dispatcher-federation', [agentWire('lead', remote('r_disp'))]);
    register('group-project-membership', [agentWire('lead', 'gp_member', { targetKind: 'group-project', projectName: 'Team two' })]);
    m.links = [
      { agentId: 'lead', targetId: 'dl_off', agentName: 'Lead', targetName: 'Suspended peer', status: 'suspended', reason: 'dispatcher_off' },
      { agentId: 'PRIVATE_A', targetId: 'PRIVATE_B', agentName: 'PRIVATE_A', targetName: 'PRIVATE_B', status: 'suspended', reason: 'dispatcher_off' },
    ] as DispatcherLink[];
    writeGrants(
      saved('lead', remote('r_user'), { link: { createdAt: NOW } }), saved(remote('r_user'), 'lead', { link: { createdAt: NOW } }),
      saved('lead', remote('r_tool'), { agentLinks: [{ agentId: 'maker', machineId: STUDIO, createdAt: NOW, name: 'Maker' }] }),
      saved(remote('r_in'), 'lead', { cardLink: { createdAt: NOW } }),
      // Switches kept from a connection that is gone: not one now.
      saved('lead', remote('r_gone')),
      saved('lead', 'user_peer', { disabledTools: ['read_output'] }),
      saved('PRIVATE_A', 'PRIVATE_B', { link: { createdAt: NOW } }),
    );
    await rebuildPersistedBindings();
    collected = [];
    // Saved, but its wire is gone since.
    bindingManager.unbind('lead', 'closed');
    // Wires no saved source lists: a plugin's, and a zone's.
    bindingManager.bind('lead', { targetId: 'panel', targetKind: 'plugin', label: 'Plugin panel' });
    for (const wire of bothWays('lead', 'zone_peer')) bindingManager.bind(wire.agentId, wire);
    // A widget that happens to carry this agent's id isn't this agent.
    bindingManager.bind('PRIVATE_A', { targetId: 'lead', targetKind: 'browser', label: 'PRIVATE_WIDGET', agentName: 'PRIVATE_A' });
  });
  const family = { parentId: 'parent', helperIds: new Set(['helper']) };

  it('lists every pair the separate lists held, once, with its direction and what holds it', async () => {
    const c = await read({ family });
    expect(rowsOf(c)).toEqual({
      Orchestrator: 'orchestrator, two-way · From: Helper',
      'Helper one': 'helper, two-way · From: Helper',
      'Team one': 'group project · From: Canvas connection',
      'Team two': 'group project · From: Group project member',
      'Canvas peer': 'sends to it · From: Canvas connection',
      'Canvas sender': 'sends to this agent · From: Canvas connection',
      'Closed agent': 'sends to it · not connected now · From: Canvas connection',
      'Docs page': 'browser · From: Canvas connection',
      'Build shell': 'terminal · From: Canvas connection',
      'Tool peer': 'two-way · From: Made by an agent',
      Dispatcher: 'two-way · From: Connect to Dispatcher',
      'Linked peer': 'two-way · From: Made by the Dispatcher',
      'Suspended peer': 'sends to it · not connected now · From: Made by the Dispatcher (The Dispatcher is off.)',
      'Your peer': 'two-way · From: Made by you',
      'Card peer': 'sends to it · From: Made in Connections',
      'Plugin panel': `plugin · ${NO_SOURCE}`,
      'Zone peer': `two-way · ${NO_SOURCE}`,
      'Remote user on Studio': 'two-way · From: Made by you',
      'Remote tool on Studio': 'sends to it · From: Made by an agent · Made by Maker on Studio',
      'Remote Dispatcher on Studio': 'sends to it · From: Annex Network controllers',
      'Remote sender on Studio': 'sends to this agent · From: Made in Connections',
    });
    expect(c).toMatchObject({ state: 'ok', summary: '21', notes: [], omitted: 0 });
    expect(c.rows).toHaveLength(21);
  });

  it('still says what a saved canvas connection leads to when it isn’t connected now', async () => {
    for (const id of ['page', 'shell', 'gp_wire']) bindingManager.unbind('lead', id);
    expect(rowsOf(await read({ family }))).toMatchObject({
      'Docs page': 'browser · not connected now · From: Canvas connection',
      'Build shell': 'terminal · not connected now · From: Canvas connection',
      'Team one': 'group project · not connected now · From: Canvas connection',
    });
  });

  // What each list of an earlier version held for this profile.
  const OLD_LISTS: Array<[Exclude<RemoteConnectionPageSource, 'zone-records'>, string[]]> = [
    ['outgoing', ['Build shell', 'Canvas peer', 'Card peer', 'Closed agent', 'Dispatcher', 'Docs page', 'Helper one', 'Linked peer', 'Orchestrator', 'Plugin panel', 'Remote Dispatcher on Studio', 'Remote tool on Studio', 'Remote user on Studio', 'Suspended peer', 'Team one', 'Team two', 'Tool peer', 'Your peer', 'Zone peer']],
    ['incoming', ['Canvas sender', 'Dispatcher', 'Helper one', 'Linked peer', 'Orchestrator', 'Remote sender on Studio', 'Remote user on Studio', 'Tool peer', 'Your peer', 'Zone peer']],
    ['directions', ['Remote sender on Studio', 'Remote tool on Studio', 'Remote user on Studio', 'Your peer']],
    ['sources', ['Build shell', 'Canvas peer', 'Canvas sender', 'Card peer', 'Closed agent', 'Dispatcher', 'Docs page', 'Helper one', 'Linked peer', 'Orchestrator', 'Remote Dispatcher on Studio', 'Remote sender on Studio', 'Remote tool on Studio', 'Remote user on Studio', 'Suspended peer', 'Team one', 'Team two', 'Tool peer', 'Your peer']],
    ['manual-dispatcher', ['Linked peer', 'Suspended peer']],
    ['dispatcher-auto', ['Dispatcher']],
    ['tool-records', ['Remote tool on Studio', 'Tool peer']],
    ['canvas-records', ['Build shell', 'Canvas peer', 'Canvas sender', 'Closed agent', 'Docs page', 'Team one']],
    ['helpers', ['Helper one']],
    ['helper-parent', ['Orchestrator']],
    ['group-records', ['Team one', 'Team two']],
  ];
  it.each(OLD_LISTS)('still answers a viewer that asks for the %s list, from the same rows', async (source, names) => {
    const overview = await read({ family });
    const c = await read({ family, page: { card: 'connections', source } });
    expect(labels(c).sort()).toEqual(names);
    expect(c.connectionPage).toEqual({ source, offset: 0, projectOffset: 0, known: names.length, complete: true, next: null });
    for (const row of c.rows) expect(overview.rows).toContainEqual(row);
  });
  it('leaves no connection out of the two pages it offers', async () => {
    const offered = [...labels(await page('outgoing')), ...labels(await page('incoming'))];
    expect([...new Set(offered)].sort()).toEqual(labels(await read()).sort());
  });

  it('shows nothing of other agents, folders, instructions or removed connections', async () => {
    const text = JSON.stringify([await read({ family }), ...await Promise.all(OLD_LISTS.map(([source]) => page(source)))]);
    expect(text).not.toContain('PRIVATE');
    expect(text).not.toContain('r_gone');
    expect(text).not.toContain(m.root);
    expect(text).not.toContain(STUDIO);
  });

  it('writes no file, asks no source to collect again and changes no wire', async () => {
    const files = snapshotTree(), version = bindingManager.getVersion();
    expect(Object.keys(files)).toContain(GRANTS);
    await read({ family });
    for (const [source] of OLD_LISTS) await page(source);
    expect(snapshotTree()).toEqual(files);
    expect(collected).toEqual([]);
    expect(bindingManager.getVersion()).toBe(version);
  });
});

describe('names', () => {
  it('uses the group project’s name, and never this agent’s own label for the agent that sends to it', async () => {
    listing();
    bindingManager.bind('lead', { targetId: 'gp', targetKind: 'group-project', label: 'Card label', targetName: 'Card name', projectName: 'Team' });
    bindingManager.bind('sender', { targetId: 'lead', targetKind: 'agent', label: 'Lead label', targetName: 'Lead' });
    expect(labels(await read())).toEqual(['Team', 'sender']);
  });
  it('keeps the Dispatcher’s one name, whatever a wire recorded', async () => {
    listing();
    bindingManager.bind('lead', { targetId: 'disp', targetKind: 'agent', label: 'Old label', targetName: 'Old name' });
    expect(labels(await read())).toEqual(['Dispatcher']);
  });
  it('names the computer of an agent whose name isn’t known here, never its address', async () => {
    listing();
    writeGrants(saved('lead', remote('r_unknown'), { link: { createdAt: NOW } }));
    expect(labels(await read())).toEqual(['r_unknown on Studio']);
    m.devices.clear();
    expect(labels(await read())).toEqual(['r_unknown on another computer']);
  });
  it('lists family first, then group projects, this computer’s agents and other computers', async () => {
    m.agents.set(remote('a'), 'A on Studio');
    writeGrants(saved('lead', remote('a'), { link: { createdAt: NOW } }));
    listing();
    for (const [targetId, targetName] of [['z', 'Zed'], ['b', 'Bee'], ['helper', 'Helper'], ['parent', 'Parent']]) bindingManager.bind('lead', { targetId, targetKind: 'agent', label: targetName, targetName });
    bindingManager.bind('lead', { targetId: 'gp', targetKind: 'group-project', label: 'Team', projectName: 'Team' });
    expect(labels(await read({ family: { parentId: 'parent', helperIds: new Set(['helper']) } }))).toEqual(['Parent', 'Helper', 'Team', 'Bee', 'Zed', 'A on Studio']);
  });
  it('redacts a secret in a name', async () => {
    listing();
    bindingManager.bind('lead', { targetId: 'peer', targetKind: 'agent', label: 'apiKey="PRIVATE_SECRET"' });
    const c = await read();
    expect(c.rows).toHaveLength(1);
    expect(JSON.stringify(c)).not.toContain('PRIVATE_SECRET');
  });
});

describe('switches', () => {
  const ALL = 'See status, Read output, Check it is reachable, Send messages, Send files, Clear its context, Compact its context, Wake it';
  const only = async () => { const c = await read(); expect(c.rows).toHaveLength(1); return c.rows[0].value; };

  it('shows each direction’s own, a saved one over the wire’s', async () => {
    listing();
    bindingManager.bind('lead', { targetId: 'peer', targetKind: 'agent', label: 'Peer' });
    bindingManager.bind('peer', { targetId: 'lead', targetKind: 'agent', label: 'Lead', agentName: 'Peer' });
    bindingManager.setDisabledTools('lead', 'peer', ['send_file']);
    bindingManager.setDisabledTools('peer', 'lead', ['send_file']);
    writeGrants(saved('lead', 'peer', { disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] }));
    expect(await only()).toBe(`two-way · ${NO_SOURCE}`
      + ' · To it, on: See status, Read output, Check it is reachable, Send messages, Send files, Wake it; off: Clear its context, Compact its context'
      + ' · To this agent, on: See status, Read output, Check it is reachable, Send messages, Clear its context, Compact its context; off: Send files, Wake it');
  });
  it('shows wake as on between computers unless it was turned off', async () => {
    listing();
    writeGrants(saved('lead', remote('r'), { link: { createdAt: NOW } }));
    expect(await only()).toBe(`sends to it · From: Made by you · To it, on: ${ALL}; off: none`);
  });
  it('shows a controller connection’s fixed switches from its wire', async () => {
    listing({ agentId: 'lead', targetId: remote('r'), bound: true, sources: [{ kind: 'dispatcher_federation', sourceId: 'dispatcher-federation' }] });
    bindingManager.bind('lead', { targetId: remote('r'), targetKind: 'agent', label: 'Remote' });
    bindingManager.setDisabledTools('lead', remote('r'), ['wake_agent']);
    writeGrants(saved('lead', remote('r')));
    expect(await only()).toMatch(/; off: Wake it$/);
  });
  it('shows no switches for a connection whose computer was removed or paired again', async () => {
    listing();
    writeGrants(saved('lead', remote('r'), { link: { createdAt: NOW } }));
    m.ended = true;
    expect(await only()).toBe('sends to it · Off since Studio was removed or paired again · From: Made by you');
  });
  it('names the direction that is off when the other one isn’t', async () => {
    listing();
    writeGrants(saved('lead', remote('r'), { link: { createdAt: NOW } }), saved(remote('r'), 'lead', { link: { createdAt: NOW } }));
    m.satellites.set(STUDIO, { state: 'connected' });
    m.ended = (direction) => direction === directionKey({ agentId: 'lead' }, { agentId: 'r', machineId: STUDIO });
    expect(await only()).toBe(`two-way · To it, off since Studio was removed or paired again · its computer is connected · From: Made by you · To this agent, on: ${ALL}; off: none`);
  });
});

describe('what can’t be read or isn’t connected', () => {
  it('says why a saved connection isn’t connected now', async () => {
    listing({ agentId: 'lead', targetId: 'disp', sources: [{ kind: 'dispatcher_auto', sourceId: 'dispatcher-wires', suspended: 'Configured, but not connected now.' }], inspection: { targetKind: 'agent', agentName: 'Lead', targetName: 'Dispatcher' } });
    expect(rowsOf(await read())).toEqual({ Dispatcher: 'sends to it · not connected now · From: Connect to Dispatcher (Configured, but not connected now.)' });
  });
  it('leaves out a pair the person removed that its source hasn’t dropped yet', async () => {
    listing({ agentId: 'lead', targetId: 'peer', sources: [{ kind: 'canvas', sourceId: 'canvas-wires' }] });
    expect((await read()).rows).toHaveLength(1);
    markBindingRemovedByUser('lead', 'peer');
    expect(await read()).toMatchObject({ rows: [], summary: 'none', state: 'ok' });
  });
  it('names the sources it couldn’t read and still lists the rest', async () => {
    m.sources = () => ({ pairs: [{ agentId: 'lead', targetId: 'peer', bound: true, sources: [] }], unreadable: ['canvas-wires', 'user-connections', 'network-connections'] });
    bindingManager.bind('lead', { targetId: 'peer', targetKind: 'agent', label: 'Peer' });
    const c = await page('outgoing');
    expect(c).toMatchObject({ state: 'ok', summary: '1', notes: ['Couldn’t check saved connection sources: Canvas connection, Made by you.'], connectionPage: { known: 1, complete: false } });
    expect(labels(c)).toEqual(['Peer']);
  });
  it('never calls an unread list empty', async () => {
    m.sources = () => ({ pairs: [], unreadable: ['canvas-wires'] });
    expect(await read()).toMatchObject({ state: 'error', summary: 'Connection information incomplete', rows: [] });
    listing();
    expect(await read()).toMatchObject({ state: 'ok', summary: 'none', notes: [], rows: [] });
  });
  it('says whether an agent’s computer is connected, or when it was last seen', async () => {
    listing();
    writeGrants(saved('lead', remote('far'), { link: { createdAt: NOW } }));
    const far = async () => (await read()).rows[0].value;
    expect(await far()).not.toMatch(/its computer/);
    m.peers = [{ fingerprint: STUDIO.toUpperCase(), lastSeen: NOW }];
    m.satellites.set(STUDIO, { state: 'disconnected' });
    expect(await far()).toContain(` · its computer was last seen ${NOW} · `);
    m.satellites.set(STUDIO, { state: 'connected' });
    expect(await far()).toContain(' · its computer is connected · ');
    m.ended = true;
    expect(await far()).not.toMatch(/its computer/);
  });
  it('says saved switches are unreadable instead of showing the wire’s, and leaves the file alone', async () => {
    listing();
    bindingManager.bind('lead', { targetId: 'peer', targetKind: 'agent', label: 'Peer' });
    const file = path.join(m.root, GRANTS);
    fs.writeFileSync(file, '{"directions": [');
    expect(await read()).toMatchObject({ state: 'ok', notes: ['Couldn’t read the saved switches and links to agents on other computers.'], rows: [{ label: 'Peer', value: `sends to it · ${NO_SOURCE}` }] });
    expect(fs.readdirSync(m.root)).toEqual([GRANTS]);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"directions": [');
  });
});

describe('how much it sends', () => {
  const many = (count: number) => listing(...Array.from({ length: count }, (_, i) => ({ agentId: 'lead', targetId: `peer ${String(i).padStart(4, '0')}`, sources: [{ kind: 'canvas' as const, sourceId: 'canvas-wires' }] })));

  it('stops the overview at 100 rows and counts the rest', async () => {
    many(300);
    const c = await read();
    expect(c.rows).toHaveLength(100);
    expect(c).toMatchObject({ summary: '300', omitted: 200 });
    expect(m.listings).toBe(1);
  });
  it('pages 50 rows at a time', async () => {
    many(120);
    const seen: string[] = [];
    let next: { offset: number; projectOffset: number } | null = { offset: 0, projectOffset: 0 };
    for (let pages = 0; next && pages < 5; pages++) {
      const c = await page('outgoing', next.offset, next.projectOffset);
      expect(c.connectionPage).toMatchObject({ known: 120, complete: true, offset: pages * 50 });
      expect(c.rows.length).toBe(pages < 2 ? 50 : 20);
      seen.push(...labels(c));
      next = c.connectionPage?.next ?? null;
    }
    expect(next).toBeNull();
    expect(new Set(seen).size).toBe(120);
  });
  it('has nothing on a later project page of a list that was paged by project', async () => {
    many(3);
    expect((await page('canvas-records')).rows).toHaveLength(3);
    expect(await page('canvas-records', 0, 1)).toMatchObject({ rows: [], connectionPage: { projectOffset: 1, known: 0, next: null } });
  });
  it('offers no page past the largest offset a viewer may ask for', async () => {
    many(4200);
    expect((await page('outgoing', 4000)).connectionPage?.next).toEqual({ offset: 4050, projectOffset: 0 });
    expect((await page('outgoing', 4050)).connectionPage).toMatchObject({ known: 4200, next: null });
  });
});

describe('a viewer whose access ended', () => {
  it('reads nothing when it ended before', async () => {
    await expect(read({ authorized: () => false })).rejects.toThrow('revoked');
    expect(m.listings).toBe(0);
  });
  it('gets nothing when it ends during the read', async () => {
    const c = card('connections', 'Connections');
    let allowed = true;
    m.sources = () => { allowed = false; return { pairs: [{ agentId: 'lead', targetId: 'peer', bound: true, sources: [] }], unreadable: [] }; };
    await expect(readConnectionCard(c, 'lead', { authorized: () => allowed })).rejects.toThrow('revoked');
    expect(c).toMatchObject({ rows: [], notes: [], summary: '' });
  });
});
