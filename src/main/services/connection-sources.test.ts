import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFederation } from './dispatcher-federation-policy';
import type { ConnectionDirection } from '../../shared/connection-grants';

const { key } = vi.hoisted(() => ({ key: (a: string, t: string) => `${a}\u0000${t}` }));
const state = vi.hoisted(() => ({
  bySource: new Map<string, Set<string>>(),
  failed: [] as string[],
  collectCalls: [] as Array<unknown>,
  bound: new Set<string>(),
  extraBindings: [] as Array<{ agentId: string; targetId: string; targetKind: string }>,
  links: [] as Array<{ agentId: string; targetId: string; agentName: string; targetName: string; status: 'active' | 'suspended'; reason?: string }>,
  listLinksError: null as Error | null,
  listLinksCalls: [] as Array<unknown>,
  calls: [] as string[],
  unsaved: false,
  unsavedError: null as Error | null,
  saveWireResult: true,
  removePairError: null as unknown,
  forgetDispatcherError: null as Error | null,
  removedByUser: new Set<string>(),
  directions: new Map<string, ConnectionDirection>(),
  inspected: {} as Record<string, unknown>,
  automatic: [] as Array<{ agentId: string; targetId: string; targetKind: 'agent'; label: string; agentName: string; targetName: string }>,
  canvas: undefined as undefined | Array<{ agentId: string; targetId: string; targetKind: 'agent' | 'browser'; label: string }>,
}));

vi.mock('./persisted-bindings', () => ({
  collectSourcesByPair: async (opts?: unknown) => {
    state.collectCalls.push(opts);
    return { bySource: state.bySource, failed: state.failed };
  },
  inspectPersistedBindingSource: async (id: string) => {
    if (Object.prototype.hasOwnProperty.call(state.inspected, id)) {
      const entry = state.inspected[id];
      if (entry instanceof Error) throw entry;
      return entry;
    }
    if (id === 'canvas-wires') return state.canvas;
    if (id === 'dispatcher-wires' && state.automatic.length > 0) return state.automatic;
    return undefined;
  },
  isBindingRemovedByUser: (a: string, t: string) => state.removedByUser.has(key(a, t)),
  persistedPairKey: key,
  releaseSourceBinding: (sourceId: string, a: string, t: string) => { state.calls.push(`release:${sourceId}:${a}>${t}`); return 'unbound'; },
  rebuildPersistedBindings: async () => { state.calls.push('rebuild'); },
  markBindingRemovedByUser: (a: string, t: string) => { state.calls.push(`removed-by-user:${a}>${t}`); },
  markSourceRemovedByUser: (id: string, a: string, t: string) => { state.calls.push(`source-removed:${id}:${a}>${t}`); },
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({
  bindingManager: {
    getAllBindings: () => [
      ...[...state.bound].map((k) => { const [agentId, targetId] = k.split('\u0000'); return { agentId, targetId, targetKind: 'agent' }; }),
      ...state.extraBindings,
    ],
    getBindingsForAgent: (a: string) => [...state.bound].filter((k) => k.startsWith(`${a}\u0000`)).map((k) => ({ targetId: k.split('\u0000')[1] })),
    unbind: (a: string, t: string) => { state.calls.push(`unbind:${a}>${t}`); state.bound.delete(key(a, t)); },
  },
}));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'disp' }));
vi.mock('./dispatcher-connections', () => ({
  DISPATCHER_CONNECTION_SOURCE_ID: 'dispatcher-connections',
  listDispatcherLinksForUser: async (opts?: unknown) => {
    state.listLinksCalls.push(opts);
    if (state.listLinksError) throw state.listLinksError;
    return state.links;
  },
  isRemovalUnsaved: async () => {
    if (state.unsavedError) throw state.unsavedError;
    return state.unsaved;
  },
  recordUserRemoval: async (p: { agentId: string; targetId: string }) => {
    if (state.removePairError !== null) throw state.removePairError;
    state.calls.push(`tombstone:${p.agentId}>${p.targetId}`);
    state.bySource.get('dispatcher-connections')?.delete(key(p.agentId, p.targetId));
    state.links = state.links.filter((l) => !(l.agentId === p.agentId && l.targetId === p.targetId));
    return true;
  },
}));
vi.mock('./dispatcher-wire-source', () => ({
  DISPATCHER_WIRE_SOURCE_ID: 'dispatcher-wires',
  saveWireRemoval: async (id: string) => {
    state.calls.push(`connect-to-dispatcher-off:${id}`);
    if (!state.saveWireResult) return false;
    state.bySource.delete('dispatcher-wires');
    return true;
  },
}));
vi.mock('./orchestrator-connections', () => ({
  ORCHESTRATOR_CONNECTION_SOURCE_ID: 'orchestrator-connections',
  removeStoredPair: async (a: string, t: string) => {
    if (state.removePairError !== null) throw state.removePairError;
    state.calls.push(`drop-tool-link:${a}>${t}`);
    state.bySource.get('orchestrator-connections')?.delete(key(a, t));
    return 1;
  },
}));
vi.mock('./connection-grants', () => ({
  connectionEnd: (id: string) => ({ agentId: id }),
  forgetDispatcherDirection: async (a: string, t: string) => {
    state.calls.push(`forget-dispatcher:${a}>${t}`);
    if (state.forgetDispatcherError) throw state.forgetDispatcherError;
  },
  removeUserLink: async (a: string, t: string) => {
    state.calls.push(`remove-user-link:${a}>${t}`);
    state.bySource.get('user-connections')?.delete(key(a, t));
  },
}));
vi.mock('./connection-card', () => ({
  CARD_CONNECTION_SOURCE_ID: 'connections-card',
  removeCardConnection: async (a: string, t: string) => {
    state.calls.push(`remove-card-link:${a}>${t}`);
    state.bySource.get('connections-card')?.delete(key(a, t));
  },
}));
vi.mock('./connection-grants-store', () => ({
  getConnectionDirection: (from: { agentId: string }, to: { agentId: string }) => state.directions.get(key(from.agentId, to.agentId)),
  removeAgentNetworkSources: async (from: { agentId: string }, to: { agentId: string }) => {
    state.calls.push(`remove-agent-network:${from.agentId}>${to.agentId}`);
    state.bySource.get('network-agent-connections')?.delete(key(from.agentId, to.agentId));
    return null;
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { inspectConnectionSources, listConnectionSources, removeConnectionSource } from './connection-sources';

function holds(sourceId: string, ...pairs: Array<[string, string]>) {
  state.bySource.set(sourceId, new Set(pairs.map(([a, t]) => key(a, t))));
}

let resetFederationStatus: (() => void) | undefined;

beforeEach(() => {
  state.bySource = new Map();
  state.failed = [];
  state.collectCalls = [];
  state.bound = new Set();
  state.extraBindings = [];
  state.links = [];
  state.listLinksError = null;
  state.listLinksCalls = [];
  state.calls = [];
  state.unsaved = false;
  state.unsavedError = null;
  state.saveWireResult = true;
  state.removePairError = null;
  state.forgetDispatcherError = null;
  state.removedByUser = new Set();
  state.directions = new Map();
  state.inspected = {};
  state.automatic = [];
  state.canvas = undefined;
});

afterEach(() => {
  resetFederationStatus?.();
  resetFederationStatus = undefined;
  vi.restoreAllMocks();
});

describe('the sources behind a connection (#2744)', () => {
  it('lists both directions with every source that holds each, from what is saved', async () => {
    holds('canvas-wires', ['lead', 'rev']);
    holds('orchestrator-connections', ['lead', 'rev'], ['rev', 'lead']);
    holds('helper-wires', ['lead', 'h1'], ['h1', 'lead']);
    holds('helper-wires-elsewhere', ['x', 'y']);
    state.bound = new Set([key('lead', 'rev'), key('rev', 'lead'), key('lead', 'h1'), key('h1', 'lead'), key('lead', 'stray'), key('x', 'y')]);
    state.extraBindings = [{ agentId: 'lead', targetId: 'tab-1', targetKind: 'browser' }];
    state.links = [{ agentId: 'x', targetId: 'y', agentName: 'x', targetName: 'y', status: 'active' }];
    const { pairs } = await listConnectionSources('lead');
    expect(state.collectCalls).toEqual([{ cachedOnly: true }]);
    expect(state.listLinksCalls).toEqual([{ strict: true }]);
    const of = (a: string, t: string) => pairs.find((p) => p.agentId === a && p.targetId === t);
    expect(of('lead', 'rev')?.sources.map((s) => s.kind)).toEqual(['canvas', 'tool_link']);
    expect(of('rev', 'lead')?.sources.map((s) => s.kind)).toEqual(['tool_link']);
    expect(of('h1', 'lead')?.sources.map((s) => s.kind)).toEqual(['helper']);
    // Bound, but no source lists it: unresolved, never guessed.
    expect(of('lead', 'stray')).toMatchObject({ bound: true, sources: [], unresolved: true });
    expect(of('x', 'y')).toBeUndefined();
    expect(of('lead', 'tab-1')).toBeUndefined();
  });

  it('includes active and suspended Dispatcher links with mapped or fallback reasons without leaking to other sources', async () => {
    holds('dispatcher-connections', ['lead', 'rev'], ['lead', 'unk']);
    holds('canvas-wires', ['lead', 'rev']);
    state.links = [
      { agentId: 'lead', targetId: 'rev', agentName: 'lead', targetName: 'rev', status: 'suspended', reason: 'store_unwritable' },
      { agentId: 'lead', targetId: 'unk', agentName: 'lead', targetName: 'unk', status: 'suspended' },
      { agentId: 'lead', targetId: 'only-link-susp', agentName: 'lead', targetName: 'only-link-susp', status: 'suspended', reason: 'not_connected_to_dispatcher' },
      { agentId: 'lead', targetId: 'only-link-unk', agentName: 'lead', targetName: 'only-link-unk', status: 'suspended' },
      { agentId: 'lead', targetId: 'only-link-active', agentName: 'lead', targetName: 'only-link-active', status: 'active' },
    ];
    const { pairs } = await listConnectionSources('lead');
    const of = (a: string, t: string) => pairs.find((p) => p.agentId === a && p.targetId === t);
    expect(of('lead', 'rev')?.sources).toEqual([
      { kind: 'dispatcher_link', sourceId: 'dispatcher-connections', suspended: 'Clubhouse can’t save to its connections file.' },
      { kind: 'canvas', sourceId: 'canvas-wires' },
    ]);
    expect(of('lead', 'unk')?.sources).toEqual([
      { kind: 'dispatcher_link', sourceId: 'dispatcher-connections', suspended: 'Suspended.' },
    ]);
    expect(of('lead', 'only-link-susp')).toEqual({
      agentId: 'lead', targetId: 'only-link-susp', bound: false,
      sources: [{ kind: 'dispatcher_link', sourceId: 'dispatcher-connections', suspended: 'One of these agents is not connected to the Dispatcher.' }],
    });
    expect(of('lead', 'only-link-unk')).toEqual({
      agentId: 'lead', targetId: 'only-link-unk', bound: false,
      sources: [{ kind: 'dispatcher_link', sourceId: 'dispatcher-connections', suspended: 'Suspended.' }],
    });
    expect(of('lead', 'only-link-active')).toEqual({
      agentId: 'lead', targetId: 'only-link-active', bound: false,
      sources: [{ kind: 'dispatcher_link', sourceId: 'dispatcher-connections' }],
    });
  });

  it('leaves out a saved wire to a widget that carries this agent\'s id and returns saved canvas wires map', async () => {
    state.canvas = [
      { agentId: 'other', targetId: 'lead', targetKind: 'browser', label: 'Page' },
      { agentId: 'rev', targetId: 'lead', targetKind: 'agent', label: 'Lead' },
      { agentId: 'lead', targetId: 'page', targetKind: 'browser', label: 'Page' },
    ];
    const inspected = await inspectConnectionSources('lead');
    expect(inspected.pairs.map((p) => `${p.agentId}>${p.targetId}`)).toEqual(['rev>lead', 'lead>page']);
    expect([...inspected.wires.keys()]).toEqual([key('rev', 'lead'), key('lead', 'page')]);

    state.canvas = undefined;
    const empty = await inspectConnectionSources('lead');
    expect(empty.wires.size).toBe(0);
  });

  it('reports sources it couldn\'t read and fails closed on unknown or malformed inspected metadata', async () => {
    state.failed = ['canvas-wires'];
    expect((await listConnectionSources('lead')).unreadable).toEqual(['canvas-wires']);

    // Object shape with empty unverified succeeds and clears unreadable.
    state.inspected = {
      'canvas-wires': { bindings: [{ agentId: 'rev', targetId: 'lead', targetKind: 'agent', label: 'Lead' }], unverified: [] },
    };
    const validObj = await inspectConnectionSources('lead');
    expect(validObj.unreadable).toEqual([]);
    expect(validObj.pairs.map((p) => `${p.agentId}>${p.targetId}`)).toEqual(['rev>lead']);

    // Object shape with non-empty unverified fails closed and strips bySource.
    holds('canvas-wires', ['lead', 'stale']);
    state.inspected = {
      'canvas-wires': { bindings: [{ agentId: 'rev', targetId: 'lead', targetKind: 'agent', label: 'Lead' }], unverified: ['unknown-item'] },
    };
    const unverified = await listConnectionSources('lead');
    expect(unverified.unreadable).toEqual(['canvas-wires']);
    expect(unverified.pairs).toEqual([]);

    // Malformed fields in inspected metadata each fail closed independently.
    const badCases: Array<[string, unknown]> = [
      ['canvas-wires', [{ agentId: '', targetId: 'lead', targetKind: 'agent', label: 'Lead' }]],
      ['canvas-wires', [{ agentId: 'rev', targetId: '', targetKind: 'agent', label: 'Lead' }]],
      ['canvas-wires', [{ agentId: 'rev', targetId: 'lead', targetKind: 'agent', label: '   ' }]],
      ['dispatcher-wires', [{ agentId: 'disp', targetId: 'lead', targetKind: 'browser', label: 'Lead', agentName: 'Disp', targetName: 'Lead' }]],
      ['dispatcher-wires', [{ agentId: 'disp', targetId: 'lead', targetKind: 'agent', label: 'Lead', agentName: '  ', targetName: 'Lead' }]],
      ['dispatcher-wires', [{ agentId: 'disp', targetId: 'lead', targetKind: 'agent', label: 'Lead', agentName: 'Disp', targetName: ' ' }]],
    ];
    for (const [sourceId, payload] of badCases) {
      state.bySource = new Map([[sourceId, new Set([key('lead', 'other')])]]);
      state.failed = [];
      state.inspected = { [sourceId]: payload };
      const res = await listConnectionSources('lead');
      expect(res.unreadable).toContain(sourceId);
      expect(res.pairs).toEqual([]);
    }

    // listDispatcherLinksForUser failure marks dispatcher-connections unreadable and strips cached entries.
    state.bySource = new Map([['dispatcher-connections', new Set([key('lead', 'rev')])]]);
    state.inspected = {};
    state.listLinksError = new Error('corrupt links');
    const failedLinks = await listConnectionSources('lead');
    expect(failedLinks.unreadable).toEqual(['dispatcher-connections']);
    expect(failedLinks.pairs).toEqual([]);
  });

  it('lists proven automatic saved-only directions separately from manual links without changing runtime ownership', async () => {
    state.failed = ['dispatcher-wires'];
    holds('canvas-wires', ['disp', 'lead']);
    state.automatic = [
      { agentId: 'disp', targetId: 'lead', targetKind: 'agent', label: 'Lead', agentName: 'Dispatcher controller', targetName: 'Lead' },
      { agentId: 'lead', targetId: 'disp', targetKind: 'agent', label: 'Dispatcher', agentName: 'Lead', targetName: 'Dispatcher' },
    ];
    // Bind only lead->disp to prove bound automatic directions are NOT marked saved-only suspended,
    // and canvas-wires on disp->lead is NOT marked suspended either.
    state.bound = new Set([key('lead', 'disp')]);
    const listed = await listConnectionSources('lead');
    expect(listed.unreadable).toEqual([]);
    expect(listed.pairs).toHaveLength(2);
    const dispToLead = listed.pairs.find((p) => p.agentId === 'disp' && p.targetId === 'lead')!;
    expect(dispToLead).toMatchObject({
      bound: false,
      inspection: { targetKind: 'agent', agentName: 'Dispatcher controller', targetName: 'Lead' },
      sources: [
        { kind: 'canvas', sourceId: 'canvas-wires' },
        { kind: 'dispatcher_auto', sourceId: 'dispatcher-wires', suspended: 'Configured, but not connected now.' },
      ],
    });
    expect(dispToLead.sources[0]).not.toHaveProperty('suspended');
    const leadToDisp = listed.pairs.find((p) => p.agentId === 'lead' && p.targetId === 'disp')!;
    expect(leadToDisp).toEqual({
      agentId: 'lead', targetId: 'disp', bound: true,
      sources: [{ kind: 'dispatcher_auto', sourceId: 'dispatcher-wires' }],
    });
    expect(state.calls).toEqual([]);

    // Uninspected dispatcher-wires in bySource (not bound, no automatic map) is not marked saved-only.
    state.automatic = [];
    state.bound = new Set();
    state.bySource = new Map([['dispatcher-wires', new Set([key('disp', 'lead')])]]);
    const uninspected = await listConnectionSources('lead');
    expect(uninspected.pairs[0].sources).toEqual([{ kind: 'dispatcher_auto', sourceId: 'dispatcher-wires' }]);
  });

  it('attaches network agent makers and federation suspension only to their matching source kinds', async () => {
    holds('network-agent-connections', ['lead', 'remote'], ['lead', 'empty-makers']);
    holds('canvas-wires', ['lead', 'remote'], ['lead', 'fed-paused']);
    holds('dispatcher-federation', ['lead', 'fed-paused'], ['lead', 'fed-active']);
    const maker = { agentId: 'creator', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', name: 'Creator' };
    state.directions.set(key('lead', 'remote'), {
      from: { agentId: 'lead' }, to: { agentId: 'remote' }, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z',
      agentLinks: [maker, { agentId: 'old', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z' }],
    });
    state.directions.set(key('lead', 'empty-makers'), {
      from: { agentId: 'lead' }, to: { agentId: 'empty-makers' }, disabledTools: [], updatedAt: '2026-01-01T00:00:00.000Z',
      agentLinks: [{ agentId: 'old', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z' }],
    });
    resetFederationStatus = startFederation({
      status: (_from, to) => (
        to.agentId === 'fed-paused' ? { state: 'paused', reason: 'Controller is paused.' } : undefined
      ),
    });

    const { pairs } = await listConnectionSources('lead');
    const of = (a: string, t: string) => pairs.find((p) => p.agentId === a && p.targetId === t)!;
    expect(of('lead', 'remote').sources).toEqual([
      { kind: 'tool_link', sourceId: 'network-agent-connections', makers: [maker] },
      { kind: 'canvas', sourceId: 'canvas-wires' },
    ]);
    expect(of('lead', 'empty-makers').sources).toEqual([
      { kind: 'tool_link', sourceId: 'network-agent-connections' },
    ]);
    expect(of('lead', 'empty-makers').sources[0]).not.toHaveProperty('makers');
    expect(of('lead', 'fed-paused').sources).toEqual([
      { kind: 'canvas', sourceId: 'canvas-wires' },
      { kind: 'dispatcher_federation', sourceId: 'dispatcher-federation', suspended: 'Controller is paused.' },
    ]);
    expect(of('lead', 'fed-active').sources).toEqual([
      { kind: 'dispatcher_federation', sourceId: 'dispatcher-federation' },
    ]);
    expect(of('lead', 'fed-active').sources[0]).not.toHaveProperty('suspended');
  });
});

describe('removing one source (#2744)', () => {
  it('drops an orchestrator\'s link and leaves the canvas wire holding it; not a user removal', async () => {
    holds('canvas-wires', ['lead', 'rev']);
    holds('orchestrator-connections', ['lead', 'rev']);
    state.bound = new Set([key('lead', 'rev')]);
    const result = await removeConnectionSource('lead', 'rev', 'tool_link');
    expect(state.calls).toContain('drop-tool-link:lead>rev');
    expect(state.calls).toContain('release:orchestrator-connections:lead>rev');
    expect(result).toEqual({ ok: true, stillConnected: true, remaining: [{ kind: 'canvas', sourceId: 'canvas-wires' }] });
    expect(state.calls.some((c) => c.startsWith('removed-by-user') || c.startsWith('unbind'))).toBe(false);
    expect(state.calls.some((c) => c.startsWith('forget-dispatcher'))).toBe(false);
    // The orchestrator can't add its link back this session.
    expect(state.calls).toContain('source-removed:orchestrator-connections:lead>rev');
    expect(state.calls).toContain('rebuild');
  });

  it('the last source gone counts as the user\'s removal, so it can\'t be made again this session', async () => {
    holds('dispatcher-connections', ['lead', 'rev']);
    state.links = [{ agentId: 'lead', targetId: 'rev', agentName: 'lead', targetName: 'rev', status: 'active' }];
    state.bound = new Set([key('lead', 'rev')]);
    const result = await removeConnectionSource('lead', 'rev', 'dispatcher_link');
    expect(state.calls).toEqual(expect.arrayContaining([
      'tombstone:lead>rev', 'release:dispatcher-connections:lead>rev', 'removed-by-user:lead>rev', 'unbind:lead>rev', 'forget-dispatcher:lead>rev',
    ]));
    expect(result).toEqual({ ok: true, remaining: [], stillConnected: false });

    // Removing a dispatcher_link while another source holds it does not mark orchestrator-connections removed.
    state.calls = [];
    holds('dispatcher-connections', ['lead', 'rev']);
    holds('canvas-wires', ['lead', 'rev']);
    state.links = [{ agentId: 'lead', targetId: 'rev', agentName: 'lead', targetName: 'rev', status: 'active' }];
    state.forgetDispatcherError = new Error('store busy');
    const kept = await removeConnectionSource('lead', 'rev', 'dispatcher_link');
    expect(kept).toEqual({ ok: true, remaining: [{ kind: 'canvas', sourceId: 'canvas-wires' }], stillConnected: true });
    expect(state.calls).toContain('forget-dispatcher:lead>rev');
    expect(state.calls.some((c) => c.startsWith('source-removed:orchestrator-connections'))).toBe(false);
  });

  it('says when a Dispatcher link removal couldn\'t be saved, and defaults notSaved to false if check rejects', async () => {
    holds('dispatcher-connections', ['lead', 'rev']);
    state.unsaved = true;
    expect(await removeConnectionSource('lead', 'rev', 'dispatcher_link')).toMatchObject({ ok: true, notSaved: true });

    holds('dispatcher-connections', ['lead', 'rev']);
    state.unsaved = false;
    state.unsavedError = new Error('check failed');
    const res = await removeConnectionSource('lead', 'rev', 'dispatcher_link');
    expect(res).toEqual({ ok: true, remaining: [], stillConnected: false });
  });

  it('a source that couldn\'t be read may still hold it: no user removal, and it says so', async () => {
    holds('orchestrator-connections', ['lead', 'rev']);
    state.failed = ['canvas-wires'];
    state.bound = new Set([key('lead', 'rev')]);
    const result = await removeConnectionSource('lead', 'rev', 'tool_link');
    expect(result).toMatchObject({ ok: true, unreadable: ['canvas-wires'] });
    expect(state.calls.some((c) => c.startsWith('removed-by-user') || c.startsWith('unbind'))).toBe(false);
  });

  it('a suspended Dispatcher link doesn\'t count as still connected, and skips unbind when already unbound', async () => {
    holds('orchestrator-connections', ['lead', 'rev']);
    state.links = [{ agentId: 'lead', targetId: 'rev', agentName: 'lead', targetName: 'rev', status: 'suspended', reason: 'dispatcher_off' }];
    const result = await removeConnectionSource('lead', 'rev', 'tool_link');
    expect(result).toMatchObject({ ok: true, stillConnected: false });
    expect(state.calls.some((c) => c.startsWith('unbind'))).toBe(false);
  });

  it('removes network-agent-connections, card_link, and user_link through their dedicated stores', async () => {
    holds('network-agent-connections', ['lead', 'remote']);
    expect(await removeConnectionSource('lead', 'remote', 'tool_link')).toEqual({ ok: true, remaining: [], stillConnected: false });
    expect(state.calls).toContain('remove-agent-network:lead>remote');
    expect(state.calls).toContain('source-removed:network-agent-connections:lead>remote');
    expect(state.calls.some((c) => c.startsWith('drop-tool-link'))).toBe(false);

    state.calls = [];
    holds('connections-card', ['lead', 'rev']);
    expect(await removeConnectionSource('lead', 'rev', 'card_link')).toEqual({ ok: true, remaining: [], stillConnected: false });
    expect(state.calls).toContain('remove-card-link:lead>rev');
    expect(state.calls).toContain('source-removed:connections-card:lead>rev');

    state.calls = [];
    holds('user-connections', ['lead', 'rev']);
    expect(await removeConnectionSource('lead', 'rev', 'user_link')).toEqual({ ok: true, remaining: [], stillConnected: false });
    expect(state.calls).toContain('remove-user-link:lead>rev');
    expect(state.calls.some((c) => c.startsWith('connect-to-dispatcher-off'))).toBe(false);
  });

  it('Connect to Dispatcher goes off on the agent at the other end in either direction without user-removal tombstone', async () => {
    holds('dispatcher-wires', ['disp', 'lead'], ['lead', 'disp']);
    state.bound = new Set([key('disp', 'lead')]);
    expect((await removeConnectionSource('disp', 'lead', 'dispatcher_auto')).ok).toBe(true);
    expect(state.calls).toEqual(expect.arrayContaining(['connect-to-dispatcher-off:lead', 'rebuild']));
    expect(state.calls.some((c) => c.startsWith('removed-by-user'))).toBe(false);

    // Reversed direction: targetId === dispatcherId
    state.calls = [];
    holds('dispatcher-wires', ['lead', 'disp']);
    expect((await removeConnectionSource('lead', 'disp', 'dispatcher_auto')).ok).toBe(true);
    expect(state.calls).toContain('connect-to-dispatcher-off:lead');
    expect(state.calls).not.toContain('connect-to-dispatcher-off:disp');

    // Neither end is Dispatcher -> refused
    state.calls = [];
    holds('dispatcher-wires', ['lead', 'rev']);
    expect(await removeConnectionSource('lead', 'rev', 'dispatcher_auto')).toEqual({
      ok: false, error: 'This isn’t a connection to the Dispatcher.',
    });
    expect(state.calls).toEqual([]);

    // saveWireRemoval returns false -> refused before rebuild
    holds('dispatcher-wires', ['disp', 'lead']);
    state.saveWireResult = false;
    expect(await removeConnectionSource('disp', 'lead', 'dispatcher_auto')).toMatchObject({
      ok: false, error: expect.stringContaining('Couldn’t find that agent'),
    });
    expect(state.calls).not.toContain('rebuild');
  });

  it('refuses canvas wires, helper links, non-removable routes, and directional mismatches', async () => {
    holds('canvas-wires', ['lead', 'rev']);
    holds('helper-wires', ['lead', 'h1']);
    holds('orchestrator-connections', ['rev', 'lead'], ['lead', 'other']);
    holds('group-project-membership', ['lead', 'rev']);
    expect(await removeConnectionSource('lead', 'rev', 'canvas')).toMatchObject({ ok: false, error: expect.stringContaining('canvas') });
    expect(await removeConnectionSource('lead', 'h1', 'helper')).toMatchObject({ ok: false, error: expect.stringContaining('Helpers card') });
    expect(await removeConnectionSource('lead', 'rev', 'group_member')).toMatchObject({ ok: false, error: expect.stringContaining('can’t be removed here') });
    expect(await removeConnectionSource('lead', 'rev', 'tool_link')).toMatchObject({ ok: false, error: expect.stringContaining('no longer holds') });
    // Even when lead->other is the only source holding tool_link, removing lead->unlinked must not match it.
    state.bySource = new Map();
    holds('orchestrator-connections', ['lead', 'other']);
    expect(await removeConnectionSource('lead', 'unlinked', 'tool_link')).toMatchObject({ ok: false, error: expect.stringContaining('no longer holds') });
    expect(state.calls).toEqual([]);
  });

  it('returns structured errors for ordinary failures and rethrows revocation errors at both precondition and write stages (#4664)', async () => {
    const { ConnectionsAuthorizationRevokedError } = await import('./connection-auth-fence');
    const persisted = await import('./persisted-bindings');

    // Ordinary Error and non-Error thrown inside try block return { ok: false, error }.
    holds('orchestrator-connections', ['lead', 'rev']);
    state.removePairError = new Error('disk busy');
    expect(await removeConnectionSource('lead', 'rev', 'tool_link')).toEqual({ ok: false, error: 'disk busy' });

    state.removePairError = 'raw string failure';
    expect(await removeConnectionSource('lead', 'rev', 'tool_link')).toEqual({ ok: false, error: 'raw string failure' });

    // Revocation error thrown inside the try block is rethrown rather than swallowed as { ok: false }.
    state.removePairError = new ConnectionsAuthorizationRevokedError();
    await expect(removeConnectionSource('lead', 'rev', 'tool_link')).rejects.toThrow(ConnectionsAuthorizationRevokedError);
    state.removePairError = null;

    // Precondition.check() revocation after prepare() succeeds rethrows and writes nothing.
    holds('dispatcher-connections', ['lead', 'rev']);
    state.bound = new Set([key('lead', 'rev')]);
    await expect(removeConnectionSource('lead', 'rev', 'dispatcher_link', {
      prepare: async () => {},
      check: () => { throw new ConnectionsAuthorizationRevokedError(); },
    })).rejects.toThrow(ConnectionsAuthorizationRevokedError);
    expect(state.calls).toEqual([]);

    // Precondition.prepare() revocation after read rethrows and writes nothing.
    let authorized = true;
    vi.spyOn(persisted, 'collectSourcesByPair').mockImplementationOnce(async () => {
      authorized = false;
      return { bySource: new Map([['dispatcher-connections', new Set([key('lead', 'rev')])]]), failed: [] };
    });
    const precondition = {
      prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
      check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    };
    await expect(removeConnectionSource('lead', 'rev', 'dispatcher_link', precondition)).rejects.toThrow(ConnectionsAuthorizationRevokedError);
    expect(state.calls).toEqual([]);
  });
});

describe('source ids', () => {
  it('match the registered persisted sources', async () => {
    const [{ HELPER_WIRE_SOURCE_ID }, { DISPATCHER_WIRE_SOURCE_ID }, { ORCHESTRATOR_CONNECTION_SOURCE_ID }, { DISPATCHER_CONNECTION_SOURCE_ID }, { CARD_CONNECTION_SOURCE_ID }] = await Promise.all([
      vi.importActual<typeof import('./helper-wire-source')>('./helper-wire-source'),
      vi.importActual<typeof import('./dispatcher-wire-source')>('./dispatcher-wire-source'),
      vi.importActual<typeof import('./orchestrator-connections')>('./orchestrator-connections'),
      vi.importActual<typeof import('./dispatcher-connections')>('./dispatcher-connections'),
      vi.importActual<typeof import('./connection-card')>('./connection-card'),
    ]);
    expect([HELPER_WIRE_SOURCE_ID, DISPATCHER_WIRE_SOURCE_ID, ORCHESTRATOR_CONNECTION_SOURCE_ID, DISPATCHER_CONNECTION_SOURCE_ID, CARD_CONNECTION_SOURCE_ID])
      .toEqual(['helper-wires', 'dispatcher-wires', 'orchestrator-connections', 'dispatcher-connections', 'connections-card']);
    // Loading the real source modules transforms a large part of main on a cold run.
  }, 60_000); // imports five real source modules, which transforms a large part of main on a cold run
});
