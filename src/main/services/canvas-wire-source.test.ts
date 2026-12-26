import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistedCanvasWire } from '../../shared/canvas-index-types';
import type { CanvasStoreSnapshot } from './canvas-store-reader';
import { bindingsFromCanvasStores, canvasWireBindingSource as source } from './canvas-wire-source';
import { setManagedGroupProjects } from './managed-group-projects';

const deps = vi.hoisted(() => ({
  stores: vi.fn<typeof import('./canvas-store-reader').readAllCanvasStores>(),
  list: vi.fn(), peek: vi.fn(), admits: vi.fn(), log: vi.fn(),
}));
vi.mock('./canvas-store-reader', () => ({ readAllCanvasStores: deps.stores }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { list: deps.list, peek: deps.peek } }));
vi.mock('./group-project-host', () => ({ groupProjectHost: { admits: deps.admits } }));
vi.mock('./log-service', () => ({ appLog: deps.log }));

afterEach(() => {
  setManagedGroupProjects(null);
  vi.resetAllMocks();
});

const home = { scope: 'app', kvDir: path.resolve('home', 'kv') } as const;
const project = {
  scope: 'project', projectId: 'p1', projectName: 'Garden',
  projectPath: path.resolve('garden'), kvDir: path.resolve('garden', 'kv'),
} as const;

function store(wires: PersistedCanvasWire[], location: CanvasStoreSnapshot['location'] = home): CanvasStoreSnapshot {
  return { location, wires, canvases: [], problems: [] };
}

function wire(targetId: string, targetKind = 'group-project'): PersistedCanvasWire {
  return { agentId: 'agent-1', targetId, targetKind, label: 'read', projectName: 'Saved' };
}

describe('bindingsFromCanvasStores', () => {
  it('restores supported wires before any views exist, preserving names and tool guidance', () => {
    const browser = {
      ...wire('web', 'browser'), agentName: 'Ada', targetName: 'Docs',
      instructions: { navigate: 'Stay on site' }, disabledTools: ['click'],
    };
    const valid = [browser, wire('shell', 'terminal'), wire('peer', 'agent'), wire('team')];
    const invalid = [wire('other', 'plugin'), { ...wire('broken'), label: '' }, wire('')];
    expect(bindingsFromCanvasStores([store([...invalid, ...valid])], null)).toEqual(valid);
  });

  it('omits malformed optional guidance without losing otherwise valid wires', () => {
    // Non-strict startup reads can contain unvalidated JSON.
    const malformed = [
      { ...wire('one'), instructions: 'plain text', disabledTools: 'click' },
      { ...wire('two'), instructions: null, disabledTools: {} },
    ] as unknown as PersistedCanvasWire[];
    expect(bindingsFromCanvasStores([store(malformed)], null)).toEqual([wire('one'), wire('two')]);
  });

  it('reconciles across canvases in one store without borrowing endpoints from another', () => {
    const local = wire('local', 'browser');
    const app = store([local, wire('elsewhere', 'browser')]);
    app.canvases = [
      { id: 'one', name: 'One', views: [{ id: 'card', type: 'agent', agentId: 'agent-1' }] },
      { id: 'two', name: 'Two', views: [{ id: 'local' }] },
    ];
    const other = store([wire('elsewhere', 'browser')], project);
    other.canvases = [{ id: 'three', name: 'Three', views: [{ id: 'elsewhere' }] }];
    expect(bindingsFromCanvasStores([app, other], null)).toEqual([local]);
  });

  it('uses the current group name, retains an unnamed group and drops deleted groups only', () => {
    const browser = wire('web', 'browser');
    const groups = new Map([['active', 'Renamed'], ['unnamed', '']]);
    const saved = store([wire('active'), wire('unnamed'), wire('gone'), browser]);
    expect(bindingsFromCanvasStores([saved], groups)).toEqual([
      { ...wire('active'), projectName: 'Renamed' }, wire('unnamed'), browser,
    ]);
  });

  it('deduplicates by the pair alone, keeping the first store even when kind or label differs', () => {
    const first = { ...wire('bc', 'browser'), agentId: 'a' };
    const peer = { ...first, agentId: 'ab' };
    const distinct = { ...peer, targetId: 'c' }; // Same concatenation as the first pair.
    const later = store([{ ...first, label: 'write', targetKind: 'terminal' }, peer, distinct], project);
    expect(bindingsFromCanvasStores([store([first]), later], null)).toEqual([first, peer, distinct]);
    expect(deps.log).toHaveBeenCalledWith('core:mcp', 'debug', expect.any(String), {
      meta: { agentId: 'a', targetId: 'bc', kept: 'app', ignored: 'project:p1' },
    });
  });

  it('skips unreadable stores and still restores the next store', () => {
    const good = wire('good');
    expect(bindingsFromCanvasStores([
      { ...store([wire('bad')]), canvases: null, problems: ['instances'] },
      { ...store([], project), wires: null, problems: ['wires'] },
      store([good], project),
    ], null)).toEqual([good]);
    expect(deps.log.mock.calls).toEqual([
      ['core:mcp', 'warn', expect.any(String), { meta: { store: 'app', problems: ['instances'] } }],
      ['core:mcp', 'warn', expect.any(String), { meta: { store: 'project:p1', problems: ['wires'] } }],
    ]);
  });
});

describe('canvas wire binding source', () => {
  it('collects read-only startup bindings after removing managed and excluded memberships', async () => {
    expect(source).toMatchObject({ id: 'canvas-wires', readOnlyCollect: true });
    const ids = ['managed', 'excluded', 'kept'];
    deps.stores.mockResolvedValue([store(ids.map(id => wire(id)))]);
    deps.list.mockResolvedValue([{ id: 'managed' }, { id: 'excluded' }, { id: 'kept', name: 'Current' }]);
    setManagedGroupProjects(async () => new Set(['managed']));
    deps.admits.mockImplementation(async (id: string) => id !== 'excluded');
    expect(await source.collect()).toEqual([{ ...wire('kept'), projectName: 'Current' }]);
    expect(deps.stores.mock.calls[0][0]?.strict).not.toBe(true);
    expect(deps.admits.mock.calls.map(([target]) => target)).toEqual(['excluded', 'kept']);
  });

  it('keeps saved group wires on a registry read failure during collection', async () => {
    deps.stores.mockResolvedValue([store([wire('team')])]);
    deps.list.mockRejectedValue(new Error('registry offline'));
    deps.admits.mockResolvedValue(true);
    expect(await source.collect()).toEqual([wire('team')]);
  });

  it('inspects unmanaged originals with provenance, using read-only membership and no scope check', async () => {
    const saved = wire('team');
    deps.stores.mockResolvedValue([store([saved, wire('managed')]), store([saved], project)]);
    deps.peek.mockResolvedValue([{ id: 'team', name: 'New' }, { id: 'managed', name: 'Managed' }]);
    deps.list.mockResolvedValue([]);
    deps.admits.mockResolvedValue(false);
    const memberships = vi.fn(async () => new Set(['managed']));
    setManagedGroupProjects(memberships);
    expect(await source.inspect!()).toEqual([
      { ...saved, projectName: 'New', sourceLabel: 'Home', sourceStoreId: 'app' },
      { ...saved, projectName: 'New', sourceLabel: 'Garden', sourceStoreId: 'project:p1' },
    ]);
    expect(deps.stores).toHaveBeenCalledWith({ strict: true });
    expect(deps.peek).toHaveBeenCalledWith({ strict: true });
    expect(memberships).toHaveBeenCalledWith({ inspect: true });
    expect(deps.list).not.toHaveBeenCalled();
    expect(deps.admits).not.toHaveBeenCalled();
  });

  it('rejects partial inspection when even one store is unreadable', async () => {
    deps.stores.mockResolvedValue([store([]), { ...store([], project), wires: null, problems: ['invalid'] }]);
    deps.peek.mockResolvedValue([]);
    await expect(source.inspect!()).rejects.toThrow('Some Canvas guidance could not be read');
  });

  it('propagates a strict registry failure', async () => {
    deps.stores.mockResolvedValue([]);
    deps.peek.mockRejectedValue(new Error('registry unavailable'));
    await expect(source.inspect!()).rejects.toThrow('registry unavailable');
  });

  it('propagates store read failures in both modes', async () => {
    deps.stores.mockRejectedValue(new Error('store unavailable'));
    deps.list.mockResolvedValue([]);
    deps.peek.mockResolvedValue([]);
    await expect(source.collect()).rejects.toThrow('store unavailable');
    await expect(source.inspect!()).rejects.toThrow('store unavailable');
  });
});
