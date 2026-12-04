import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCanvasStore } from './canvas-store';
import { applyCanvasMutation } from './canvas-sync';
import { DELETED_CANVAS_KEY_PREFIX, MAX_DELETED_CANVAS_COPIES, deletedCanvasKey, discardDeletedCanvasCopy, saveDeletedCanvasCopy } from './canvas-deleted-copies';
import { useMcpBindingStore, type McpBindingEntry } from '../../../stores/mcpBindingStore';
import { MCP_UNBIND_CANVAS_CLEANUP } from '../../../../shared/mcp-unbind';
import type { ScopedStorage } from '../../../../shared/plugin-types';
import type { AgentCanvasView } from './canvas-types';

const kill = vi.fn();
const unbind = vi.fn();
const original = useMcpBindingStore.getState();

const wire = (agentId: string, targetId: string): McpBindingEntry => ({ agentId, targetId, targetKind: 'agent', label: `${agentId} to ${targetId}` });

/** Two canvases. "Review" (second) holds two wired agent cards, a terminal and a note. */
function setup() {
  const store = createCanvasStore();
  const keep = store.getState().activeCanvasId;
  const review = store.getState().addCanvas();
  store.getState().renameCanvas(review, 'Review');
  const a = store.getState().addView('agent', { x: 0, y: 0 });
  const b = store.getState().addView('agent', { x: 400, y: 0 });
  store.getState().updateView(a, { agentId: 'agent-a' } as Partial<AgentCanvasView>);
  store.getState().updateView(b, { agentId: 'agent-b' } as Partial<AgentCanvasView>);
  const terminal = store.getState().addPluginView('terminal', 'plugin:terminal:shell', 'Terminal', { x: 0, y: 400 }, { cwd: '/project' });
  store.getState().addView('anchor', { x: 400, y: 400 });
  store.getState().setViewport({ panX: 120, panY: -40, zoom: 0.8 });
  // a→b is bound; b→outside is saved for a sleeping agent and not bound; x→y is another canvas's.
  store.getState().addWireDefinition(wire('agent-a', 'agent-b'));
  store.getState().addWireDefinition(wire('agent-b', 'outside'));
  store.getState().addWireDefinition(wire('agent-x', 'agent-y'));
  useMcpBindingStore.setState({ bindings: [wire('agent-a', 'agent-b'), wire('agent-x', 'agent-y')], unbind });
  return { store, keep, review, terminal };
}

beforeEach(() => {
  // Implementations here: the config resets mocks between tests.
  kill.mockResolvedValue(undefined);
  unbind.mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'kill').mockImplementation(kill);
  window.clubhouse.window.broadcastCanvasState = vi.fn();
});
afterEach(() => {
  useMcpBindingStore.setState(original, true);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('removeCanvasAndConnections and Undo (#4467)', () => {
  it('removes the canvas, its connections and terminals, and Undo restores id, name, views, viewport and definitions', () => {
    const { store, keep, review, terminal } = setup();
    const before = structuredClone(store.getState().canvases.find((c) => c.id === review)!);
    const deleted = store.getState().removeCanvasAndConnections(review)!;

    expect(store.getState().canvases.map((c) => c.id)).toEqual([keep]);
    expect(unbind.mock.calls).toEqual([['agent-a', 'agent-b', MCP_UNBIND_CANVAS_CLEANUP]]);
    expect(store.getState().wireDefinitions).toEqual([wire('agent-x', 'agent-y')]);
    expect(kill.mock.calls).toEqual([[`canvas-widget-terminal:${terminal}`]]);
    expect(deleted.index).toBe(1);
    expect(deleted.wireDefinitions).toEqual([wire('agent-a', 'agent-b'), wire('agent-b', 'outside')]);

    expect(store.getState().restoreDeletedCanvas(deleted)).toBe(true);
    const restored = store.getState().canvases.find((c) => c.id === review)!;
    expect(store.getState().canvases.map((c) => c.id)).toEqual([keep, review]);
    expect(store.getState().activeCanvasId).toBe(review);
    expect(restored).toEqual({ ...before, selectedViewId: null });
    expect(store.getState().views).toEqual(before.views);
    expect(store.getState().viewport).toEqual({ panX: 120, panY: -40, zoom: 0.8 });
    expect(store.getState().wireDefinitions).toEqual([wire('agent-x', 'agent-y'), wire('agent-a', 'agent-b'), wire('agent-b', 'outside')]);
    // A second Undo of the same copy changes nothing.
    expect(store.getState().restoreDeletedCanvas(deleted)).toBe(false);
    expect(store.getState().canvases).toHaveLength(2);
  });

  it('a forwarded removeCanvas mutation removes the same connection definitions as the local path', () => {
    const { store, keep, review } = setup();
    applyCanvasMutation(store, keep, { type: 'removeCanvas', canvasId: review });
    expect(store.getState().canvases.map((c) => c.id)).toEqual([keep]);
    expect(store.getState().wireDefinitions).toEqual([wire('agent-x', 'agent-y')]);
    expect(unbind.mock.calls).toEqual([['agent-a', 'agent-b', MCP_UNBIND_CANVAS_CLEANUP]]);
  });

  it('an unknown canvas id changes nothing', () => {
    const { store } = setup();
    const before = store.getState().canvases;
    expect(store.getState().removeCanvasAndConnections('missing')).toBeUndefined();
    expect(store.getState().canvases).toBe(before);
    expect(unbind).not.toHaveBeenCalled();
    expect(store.getState().wireDefinitions).toHaveLength(3);
  });
});

function memoryStorage(): ScopedStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    read: async (key) => structuredClone(data.get(key)),
    write: async (key, value) => { data.set(key, structuredClone(value)); },
    delete: async (key) => { data.delete(key); },
    list: async () => [...data.keys()],
  };
}

describe('deleted canvas copies (#4467)', () => {
  it('keeps at most five copies per store, dropping the oldest, and leaves other keys alone', async () => {
    const { store } = setup();
    const storage = memoryStorage();
    storage.data.set('canvas-instances', []);
    storage.data.set('canvas-instances-recovery-1', []);
    for (let i = 0; i < MAX_DELETED_CANVAS_COPIES + 3; i++) {
      const id = store.getState().addCanvas();
      store.getState().addView('anchor', { x: i, y: 0 });
      await saveDeletedCanvasCopy(storage, store.getState().removeCanvasAndConnections(id)!, 1_000 + i);
    }
    const copies = [...storage.data.keys()].filter((key) => key.startsWith(DELETED_CANVAS_KEY_PREFIX));
    expect(copies).toHaveLength(MAX_DELETED_CANVAS_COPIES);
    expect(copies.map((key) => (storage.data.get(key) as { deletedAt: number }).deletedAt).sort()).toEqual([1_003, 1_004, 1_005, 1_006, 1_007]);
    expect(storage.data.has('canvas-instances')).toBe(true);
    expect(storage.data.has('canvas-instances-recovery-1')).toBe(true);
    expect(DELETED_CANVAS_KEY_PREFIX.startsWith('canvas-instances')).toBe(false);
  });

  it('stores the canvas data and its connection definitions, and Undo discards the copy', async () => {
    const { store, review } = setup();
    const storage = memoryStorage();
    const deleted = store.getState().removeCanvasAndConnections(review)!;
    await saveDeletedCanvasCopy(storage, deleted, 42);
    expect(storage.data.get(deletedCanvasKey(review))).toMatchObject({
      version: 1, deletedAt: 42, index: 1,
      canvas: { id: review, name: 'Review', views: deleted.canvas.views, viewport: { panX: 120, panY: -40, zoom: 0.8 } },
      wireDefinitions: deleted.wireDefinitions,
    });
    await discardDeletedCanvasCopy(storage, review);
    expect(storage.data.has(deletedCanvasKey(review))).toBe(false);
  });
});
