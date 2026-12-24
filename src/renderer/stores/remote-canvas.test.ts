import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteSnapshot } from '../../shared/types';
import type { CanvasChange } from '../../shared/canvas-change';
import { initAnnexClientListener, useAnnexClientStore } from './annexClientStore';
import { remoteCanvasAfterChange, remoteCanvasState, type RemoteCanvasState } from './remote-canvas';
import { useRemoteProjectStore } from './remoteProjectStore';
import type { McpBindingEntry } from './mcpBindingStore';
import type { CanvasView } from '../plugins/builtin/canvas/canvas-types';
import { buildViewIndex, resolveBindingWireViews } from '../plugins/builtin/canvas/wire-render-contract';

const here = (id: string) => `remote||sat||${id}`;
const look = { viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 1, zoomedViewId: null as string | null };
const change = (canvasId: string, over: Partial<CanvasChange> = {}): CanvasChange => ({ canvasId, name: canvasId, views: [], ...look, ...over });

const VIEWS = [
  { id: 'v1', type: 'agent', agentId: 'agent-1', projectId: 'proj', metadata: { agentId: 'agent-1', projectId: 'proj', groupProjectId: 'gp', note: 'agent-1' } },
  { id: 'v2', type: 'agent', agentId: here('agent-2'), projectId: '', metadata: { agentId: null } },
  { id: 'v3', type: 'note' },
];
const VIEWS_HERE = [
  { id: 'v1', type: 'agent', agentId: here('agent-1'), projectId: here('proj'), metadata: { agentId: here('agent-1'), projectId: here('proj'), groupProjectId: here('gp'), note: 'agent-1' } },
  { id: 'v2', type: 'agent', agentId: here('agent-2'), projectId: '', metadata: { agentId: null } },
  { id: 'v3', type: 'note' },
];
const WIRES = {
  wireDefinitions: [{ agentId: 'agent-1', targetId: here('agent-2'), targetKind: 'agent', label: 'agent-1' }, { agentId: here('agent-2'), targetId: 'gp', targetKind: 'group-project', label: 'gp' }],
  zoneWireDefinitions: [
    { id: 'z1', sourceZoneId: 'zone-1', targetId: 'agent-1', targetType: 'agent' },
    { id: 'z2', sourceZoneId: 'zone-1', targetId: 'gp', targetType: 'group-project' },
    { id: 'z3', sourceZoneId: 'zone-1', targetId: 'zone-2', targetType: 'zone' },
    { id: 'z4', sourceZoneId: 'zone-1', targetId: 'v4', targetType: 'browser' },
  ],
};
const WIRES_HERE = {
  wireDefinitions: [{ agentId: here('agent-1'), targetId: here('agent-2'), targetKind: 'agent', label: 'agent-1' }, { agentId: here('agent-2'), targetId: here('gp'), targetKind: 'group-project', label: 'gp' }],
  zoneWireDefinitions: [
    { id: 'z1', sourceZoneId: 'zone-1', targetId: here('agent-1'), targetType: 'agent' },
    { id: 'z2', sourceZoneId: 'zone-1', targetId: here('gp'), targetType: 'group-project' },
    { id: 'z3', sourceZoneId: 'zone-1', targetId: 'zone-2', targetType: 'zone' },
    { id: 'z4', sourceZoneId: 'zone-1', targetId: 'v4', targetType: 'browser' },
  ],
};

describe('a connected computer\'s canvases', () => {
  it('a snapshot and a live change rewrite the same ids', () => {
    const fromSnapshot = remoteCanvasState('sat', { canvases: [{ id: 'c1', name: 'c1', views: VIEWS, ...look, selectedViewId: null }], activeCanvasId: 'c1', ...WIRES });
    expect(fromSnapshot).toEqual({ canvases: [{ id: 'c1', name: 'c1', views: VIEWS_HERE, ...look, selectedViewId: null }], activeCanvasId: 'c1', ...WIRES_HERE });
    expect(remoteCanvasAfterChange('sat', change('c1', { views: VIEWS, ...WIRES }))).toEqual(fromSnapshot);
  });

  it('a snapshot without wires, or with something else in their place, has none', () => {
    const state = { canvases: [{ id: 'c1' }], activeCanvasId: 'c1' };
    expect(remoteCanvasState('sat', state)).toEqual(state);
    expect(remoteCanvasState('sat', { ...state, wireDefinitions: [null], zoneWireDefinitions: [null] })).toMatchObject({ wireDefinitions: [{}], zoneWireDefinitions: [{}] });
    expect(() => remoteCanvasState('sat', { ...state, wireDefinitions: 'x' as unknown as unknown[] })).not.toThrow();
  });

  it('a change that lists the tabs decides the active one; only one that has wires decides those', () => {
    const known: RemoteCanvasState = { canvases: [{ id: 'c1' }, { id: 'c2' }], activeCanvasId: 'c1', ...WIRES_HERE };
    const allCanvasTabs = [{ id: 'c1', name: 'c1' }, { id: 'c2', name: 'c2' }];
    expect(remoteCanvasAfterChange('sat', change('c2'), known)).toMatchObject({ activeCanvasId: 'c1', ...WIRES_HERE });
    expect(remoteCanvasAfterChange('sat', change('c2', { wireDefinitions: [], zoneWireDefinitions: [] }), known)).toMatchObject({ wireDefinitions: [], zoneWireDefinitions: [] });
    const listed = remoteCanvasAfterChange('sat', change('c2', { allCanvasTabs }), known);
    expect(listed).toMatchObject({ canvases: [{ id: 'c1' }, { id: 'c2', name: 'c2' }], activeCanvasId: 'c2' });
    expect(listed).toMatchObject(WIRES_HERE);
    expect(remoteCanvasAfterChange('sat', change('c2', { allCanvasTabs, wireDefinitions: [], zoneWireDefinitions: [] }), known)).toMatchObject({ wireDefinitions: [], zoneWireDefinitions: [] });
    expect(remoteCanvasAfterChange('sat', change('c2', { allCanvasTabs, activeCanvasId: 'c1' }), known).activeCanvasId).toBe('c1');
    expect(remoteCanvasAfterChange('sat', change('c2', { activeCanvasId: 'c1' })).activeCanvasId).toBe('c2');
  });
});

describe('wires on a connected computer\'s cards', () => {
  const cards = [
    { id: 'a', type: 'agent', agentId: 'agent-1' }, { id: 'b', type: 'agent', agentId: 'agent-2' },
    { id: 'web', type: 'plugin', metadata: {} }, { id: 'group', type: 'plugin', metadata: { groupProjectId: 'gp' } },
  ];

  it.each([['agent', 'agent-2', 'b'], ['group-project', 'gp', 'group'], ['browser', 'web', 'web'], ['terminal', 'web', 'web'], ['plugin', 'web', 'web']])(
    'a wire to a %s finds its card', (targetKind, targetId, card) => {
      const state = remoteCanvasState('sat', { canvases: [{ id: 'c1', views: cards }], activeCanvasId: 'c1', wireDefinitions: [{ agentId: 'agent-1', targetId, targetKind, label: '' }] });
      const [canvas] = state.canvases as Array<{ views: CanvasView[] }>;
      const [wire] = state.wireDefinitions as McpBindingEntry[];
      expect(resolveBindingWireViews(wire, buildViewIndex(canvas.views)).map(({ source, target }) => [source.id, target.id])).toEqual([['a', card]]);
    });
});

describe('canvases in the store', () => {
  let send: (type: string, payload: unknown) => void;
  let stop: () => void;
  const clear = () => {
    useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
    useRemoteProjectStore.setState({ remoteCanvasState: {}, remoteAppCanvasState: {} });
  };
  const project = () => useRemoteProjectStore.getState().remoteCanvasState[here('proj')];
  const views = (state: RemoteCanvasState) => (state.canvases as Array<{ id: string; views: unknown[] }>).map((canvas) => [canvas.id, canvas.views.length]);

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(window.clubhouse.annexClient, {
      getSatellites: vi.fn(async () => []),
      onSatellitesChanged: vi.fn(() => vi.fn()),
      onDiscoveredChanged: vi.fn(() => vi.fn()),
      onSatelliteEvent: vi.fn((listener: (event: unknown) => void) => {
        send = (type, payload) => listener({ satelliteId: 'sat', type, payload });
        return vi.fn();
      }),
    });
    clear();
    stop = initAnnexClientListener();
  });
  afterEach(() => { stop(); clear(); vi.useRealTimers(); });

  it('wires from a snapshot match its cards, for a project and for the app', () => {
    const state = { canvases: [{ id: 'c1', name: 'c1', views: VIEWS, ...look }], activeCanvasId: 'c1', ...WIRES };
    useRemoteProjectStore.getState().applySatelliteSnapshot('sat', 'Studio', { projects: [], agents: {}, quickAgents: {}, canvasState: { proj: state }, appCanvasState: state } as unknown as SatelliteSnapshot);
    for (const kept of [project(), useRemoteProjectStore.getState().remoteAppCanvasState.sat]) {
      expect(kept).toMatchObject({ canvases: [{ views: VIEWS_HERE }], ...WIRES_HERE });
    }
  });

  it('two canvases that change before either is stored both keep their change', () => {
    const allCanvasTabs = [{ id: 'c1', name: 'c1' }, { id: 'c2', name: 'c2' }];
    send('canvas:state', { projectId: 'proj', state: change('c1', { views: VIEWS, allCanvasTabs }) });
    send('canvas:state', { projectId: 'proj', state: change('c2', { views: VIEWS.slice(1), allCanvasTabs }) });
    expect(project()).toBeUndefined();
    vi.runOnlyPendingTimers();
    expect(views(project())).toEqual([['c1', 3], ['c2', 2]]);
  });

  it('stores the app\'s canvases apart from a project\'s, and ignores a change that names neither', () => {
    send('canvas:state', { projectId: null, scope: 'global', state: change('app') });
    send('canvas:state', { projectId: 'proj', scope: 'project-local', state: change('mine') });
    send('canvas:state', { projectId: null, state: change('lost') });
    send('canvas:state', { projectId: 'proj' });
    vi.runOnlyPendingTimers();
    expect(Object.keys(useRemoteProjectStore.getState().remoteCanvasState)).toEqual([here('proj')]);
    expect(views(project())).toEqual([['mine', 0]]);
    expect(views(useRemoteProjectStore.getState().remoteAppCanvasState.sat)).toEqual([['app', 0]]);
  });
});
