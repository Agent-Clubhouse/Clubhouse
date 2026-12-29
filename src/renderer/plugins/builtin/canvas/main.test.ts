import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { validateBuiltinPlugin } from '../builtin-plugin-testing';
import { manifest } from './manifest';
import * as canvasModule from './main';
import { createMockContext, createMockAPI } from '../../testing';
import { createCommandsAPI } from '../../plugin-api-ui';
import { useUIStore } from '../../../stores/uiStore';
import * as logger from '../../renderer-logger';
import * as agentCardQueue from './agent-card-queue';
import { queueAgentCard } from './agent-card-queue';
import { requestCanvasSelection } from './canvas-hub-selection';
import { CANVAS_PERSISTENCE_TIMEOUT_MS } from './canvas-persistence-timeout';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useMcpBindingStore, type McpBindingEntry } from '../../../stores/mcpBindingStore';
import { MCP_BIND_RESTORE, MCP_UNBIND_CANVAS_CLEANUP } from '../../../../shared/mcp-unbind';
import type { PluginAPI } from '../../../../shared/plugin-types';
import { registerCanvasWidgetType, isWidgetPending, _resetRegistryForTesting } from '../../canvas-widget-registry';
import { createCanvasStore } from './canvas-store';
import { CanvasViewComponent } from './CanvasView';
import type { PluginCanvasView } from './canvas-types';

// The New agent page can't open in these tests unless a test turns it on.
const openNewAgentPage = vi.fn((..._args: unknown[]) => false);
vi.mock('../../../chrome/startPage', () => ({
  openNewAgentPage: (...args: unknown[]) => openNewAgentPage(...args),
}));

// Records the props MainPanel hands CanvasWorkspace, then renders the real one,
// so a test can call the callbacks the workspace would call.
const workspaceSpy = vi.hoisted(() => ({ props: null as Record<string, any> | null }));
vi.mock('./CanvasWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./CanvasWorkspace')>();
  const { createElement } = await import('react');
  return {
    ...actual,
    CanvasWorkspace: (props: Record<string, any>) => {
      workspaceSpy.props = props;
      return createElement(actual.CanvasWorkspace, props as never);
    },
  };
});

describe('canvas main', () => {
  it('passes validateBuiltinPlugin', () => {
    const result = validateBuiltinPlugin({ manifest, module: canvasModule });
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('activate registers only the reset-viewport command (app scope)', () => {
    const ctx = createMockContext({ pluginId: 'canvas', scope: 'dual' });
    const registerFn = vi.fn(() => ({ dispose: () => {} }));
    const api = createMockAPI({
      commands: { register: registerFn, execute: async () => {}, registerWithHotkey: () => ({ dispose: () => {} }), getBinding: () => null, clearBinding: () => {} },
      context: { mode: 'app', projectId: undefined, projectPath: undefined },
    });

    canvasModule.activate(ctx, api);

    expect(registerFn).toHaveBeenCalledExactlyOnceWith('reset-viewport', expect.any(Function));
  });

  it('activate pushes disposables to ctx.subscriptions (app scope)', () => {
    const ctx = createMockContext({ pluginId: 'canvas', scope: 'dual' });
    const api = createMockAPI({
      // The real ones: registering a command adds it to the subscriptions.
      commands: createCommandsAPI(ctx),
      context: { mode: 'app', projectId: undefined, projectPath: undefined },
    });

    canvasModule.activate(ctx, api);

    // The canvas query provider, the connection store sync of wire copies (D129) and the command.
    expect(ctx.subscriptions).toHaveLength(3);
    for (const sub of ctx.subscriptions) {
      expect(typeof sub.dispose).toBe('function');
      sub.dispose();
    }
  });

  it('deactivate does not throw', () => {
    expect(() => canvasModule.deactivate()).not.toThrow();
  });

  it('exports MainPanel component', () => {
    expect(canvasModule.MainPanel).toBeDefined();
    expect(typeof canvasModule.MainPanel).toBe('function');
  });

  it('exports getProjectCanvasStore function', () => {
    expect(canvasModule.getProjectCanvasStore).toBeDefined();
    expect(typeof canvasModule.getProjectCanvasStore).toBe('function');
  });

  it('exports hasProjectCanvasStore function', () => {
    expect(canvasModule.hasProjectCanvasStore).toBeDefined();
    expect(typeof canvasModule.hasProjectCanvasStore).toBe('function');
  });

  it('hasProjectCanvasStore returns false for unknown project', () => {
    expect(canvasModule.hasProjectCanvasStore('nonexistent-project')).toBe(false);
  });

  it('hasProjectCanvasStore returns false for null', () => {
    expect(canvasModule.hasProjectCanvasStore(null)).toBe(false);
  });

  it('hasProjectCanvasStore returns true after store is created', () => {
    const projectId = 'canvas-proj-has-check';
    expect(canvasModule.hasProjectCanvasStore(projectId)).toBe(false);
    canvasModule.getProjectCanvasStore(projectId);
    expect(canvasModule.hasProjectCanvasStore(projectId)).toBe(true);
  });

  it('getProjectCanvasStore returns the same store for the same projectId', () => {
    const store1 = canvasModule.getProjectCanvasStore('canvas-proj-1');
    const store2 = canvasModule.getProjectCanvasStore('canvas-proj-1');
    expect(store1).toBe(store2);
  });

  it('getProjectCanvasStore returns different stores for different projectIds', () => {
    const storeA = canvasModule.getProjectCanvasStore('canvas-proj-a');
    const storeB = canvasModule.getProjectCanvasStore('canvas-proj-b');
    expect(storeA).not.toBe(storeB);
  });

  // Mission 71 — Regression test for the new-canvas + button.
  //
  // MainPanel reads its store on every render via:
  //   const store = isAppMode ? useAppCanvasStore
  //                           : getProjectCanvasStore(api.context.projectId ?? null);
  //
  // If the projectId is ever null/undefined while mode is NOT 'app', the
  // pre-fix `getProjectCanvasStore(null)` returned a brand-new transient
  // store on every call (`return createCanvasStore()`). That made every
  // re-render of MainPanel observe a fresh store with the initial canvas,
  // so any addCanvas() the user triggered on the previous render's store
  // was discarded — the "+ button does nothing" symptom Mason reported.
  //
  // The contract should be: same input → same store. Repeated calls with
  // null must return the same instance, just like repeated calls with the
  // same project id do.
  it('getProjectCanvasStore returns a stable store for null projectId across calls', () => {
    const store1 = canvasModule.getProjectCanvasStore(null);
    const store2 = canvasModule.getProjectCanvasStore(null);
    expect(store1).toBe(store2);
  });

  it('getProjectCanvasStore null fallback preserves state across calls (addCanvas survives re-resolution)', () => {
    // Reproduces the + button bug at the store layer: if the fallback
    // store is fresh on every call, an addCanvas mutation on the first
    // resolution is invisible to the second resolution.
    const storeA = canvasModule.getProjectCanvasStore(null);
    const initialCount = storeA.getState().canvases.length;

    storeA.getState().addCanvas();
    expect(storeA.getState().canvases.length).toBe(initialCount + 1);

    // Re-resolve as MainPanel does on its next render — this MUST observe
    // the same canvases array, otherwise the click-add was visually a no-op.
    const storeB = canvasModule.getProjectCanvasStore(null);
    expect(storeB.getState().canvases.length).toBe(initialCount + 1);
  });

  // The structural source reads that used to sit here (#4524) are behavioral
  // now: each drives the real MainPanel through its storage, the bridge and the
  // props it hands to CanvasWorkspace, and checks what happens.
  describe('MainPanel wiring (behavioral)', () => {
    function behaviorStorage(gate?: Promise<void>) {
      const files = new Map<string, unknown>();
      const reads: string[] = [];
      return {
        files,
        reads,
        read: vi.fn(async (key: string) => {
          reads.push(key);
          if (gate && key.startsWith('canvas-instances')) await gate;
          return files.get(key);
        }),
        write: vi.fn(async (key: string, value: unknown) => { files.set(key, value); }),
        delete: vi.fn(async (key: string) => { files.delete(key); }),
        list: vi.fn(async () => [...files.keys()]),
      };
    }

    function projectApi(projectId: string, storage: ReturnType<typeof behaviorStorage>) {
      return createMockAPI({
        context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
    }

    function pauseRead(storage: ReturnType<typeof behaviorStorage>, pendingKey: string) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const read = storage.read.getMockImplementation()!;
      storage.read.mockClear().mockImplementation(async (key) => {
        if (key === pendingKey) await gate;
        return read(key);
      });
      return release;
    }

    /** Mount MainPanel for a local project and wait until its canvas and wires have loaded. */
    async function mountLoaded(projectId: string, storage = behaviorStorage()) {
      const store = canvasModule.getProjectCanvasStore(projectId);
      const view = render(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) }));
      await waitFor(() => expect(store.getState().wiresLoaded).toBe(true));
      await waitFor(() => expect(workspaceSpy.props).not.toBeNull());
      return { store, storage, view };
    }

    const agentWire = (agentId: string, targetId: string, extra: Partial<McpBindingEntry> = {}): McpBindingEntry =>
      ({ agentId, targetId, targetKind: 'agent', label: targetId, ...extra });

    beforeEach(() => {
      workspaceSpy.props = null;
      useMcpBindingStore.setState({ bindings: [] });
    });

    afterEach(() => {
      cleanup();
      workspaceSpy.props = null;
      useMcpBindingStore.setState({ bindings: [] });
      useRemoteProjectStore.setState({ remoteCanvasState: {} });
      _resetRegistryForTesting();
    });

    it('does not read wires until the canvas has loaded, then reads them', async () => {
      // A wire load that overlaps the canvas load let auto-save overwrite
      // persisted wires with incomplete bindings.
      let releaseCanvas!: () => void;
      const canvasGate = new Promise<void>((resolve) => { releaseCanvas = resolve; });
      const storage = behaviorStorage(canvasGate);
      const store = canvasModule.getProjectCanvasStore('mp-load-order');
      render(React.createElement(canvasModule.MainPanel, { api: projectApi('mp-load-order', storage) }));

      await waitFor(() => expect(storage.reads).toContain('canvas-instances'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(storage.reads).not.toContain('canvas-wires');
      expect(store.getState().wiresLoaded).toBe(false);

      await act(async () => { releaseCanvas(); });
      await waitFor(() => expect(store.getState().wiresLoaded).toBe(true));
      expect(storage.reads).toContain('canvas-wires');
      expect(storage.reads.indexOf('canvas-wires')).toBeGreaterThan(storage.reads.indexOf('canvas-instances'));
    });

    it.each(['reopening', 'switching projects'])('waits for the current board and hub selection before mounting or broadcasting when %s', async (action) => {
      const projectId = `mp-warm-${action}`;
      const store = canvasModule.getProjectCanvasStore(projectId);
      const storage = behaviorStorage();
      await store.getState().loadCanvas(storage);
      await store.getState().loadWires(storage);
      const cached = store.getState().activeCanvas();
      const target = { ...cached, id: 'selected-board', name: 'Selected board' };
      storage.files.set('canvas-instances', [cached, target]);
      storage.files.set('canvas-active-id', cached.id);

      // A store can still have loaded and wiresLoaded set from the last visit.
      // Even after reading the tabs, a pending wire read delays the hub selection.
      const release = pauseRead(storage, 'canvas-wires');
      const previous = action === 'switching projects' ? await mountLoaded('mp-switch-from') : null;
      workspaceSpy.props = null;
      const broadcast = vi.spyOn(window.clubhouse.window, 'broadcastCanvasState');
      try {
        requestCanvasSelection(projectId, target.id);
        const panel = React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) });
        if (previous) previous.view.rerender(panel);
        else render(panel);
        await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-wires'));
        expect(screen.queryByTestId('canvas-add-button')).toBeNull();
        expect(workspaceSpy.props).toBeNull();
        expect(broadcast).not.toHaveBeenCalled();

        await act(async () => { release(); });
        expect(await screen.findByTestId('canvas-add-button')).toBeTruthy();
        expect(store.getState().activeCanvasId).toBe(target.id);
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
          projectId, canvasId: target.id, activeCanvasId: target.id, wireDefinitions: [],
        }));
        fireEvent.click(screen.getByTestId('canvas-add-button'));
        expect(store.getState().canvases).toHaveLength(3);
      } finally {
        release();
        broadcast.mockRestore();
      }
    });

    it('does not flush the previous visit over saved wires if the user leaves during a reload', async () => {
      const projectId = 'mp-abandon-reopen';
      const store = canvasModule.getProjectCanvasStore(projectId);
      const storage = behaviorStorage();
      await store.getState().loadCanvas(storage);
      await store.getState().loadWires(storage);
      storage.files.set('canvas-wires', [agentWire('on-disk', 'other')]);
      const release = pauseRead(storage, 'canvas-zone-wires');
      const broadcast = vi.spyOn(window.clubhouse.window, 'broadcastCanvasState');
      try {
        const panel = render(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) }));
        await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-zone-wires'));
        expect(screen.queryByTestId('canvas-add-button')).toBeNull();
        panel.unmount();
        await act(async () => { release(); });
        expect(storage.write).not.toHaveBeenCalled();
        expect(broadcast).not.toHaveBeenCalled();
      } finally {
        release();
        broadcast.mockRestore();
      }
    });

    it('keeps an edit when switching back before the other project loads or the debounce fires', async () => {
      const projectId = 'mp-switch-back';
      const { store, storage, view } = await mountLoaded(projectId);
      const next = behaviorStorage();
      const release = pauseRead(next, 'canvas-zone-wires');
      try {
        const seq = store.getState().hydrationSeq;
        act(() => { store.getState().addView('agent', { x: 200, y: 100 }); });
        const edits = store.getState().views;
        view.rerender(React.createElement(canvasModule.MainPanel, { api: projectApi('mp-still-loading', next) }));
        await waitFor(() => expect(next.read).toHaveBeenCalledWith('canvas-zone-wires'));
        view.rerender(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) }));
        await waitFor(() => expect(store.getState().hydrationSeq).toBeGreaterThan(seq));
        expect(store.getState().views).toEqual(edits);
      } finally {
        release();
      }
    });

    it('includes edits still in the debounce window when the previous mount finishes saving', async () => {
      const projectId = 'mp-quick-flush';
      const { store, storage, view } = await mountLoaded(projectId);
      const seq = store.getState().hydrationSeq;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.write.getMockImplementation()!;
      storage.write.mockImplementation(async (key, value) => {
        if (key === 'canvas-instances-backup') await gate;
        return write(key, value);
      });
      try {
        act(() => { store.getState().addView('agent', { x: 100, y: 100 }); });
        view.unmount();
        render(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) }));
        await waitFor(() => expect(storage.write).toHaveBeenCalledWith('canvas-instances-backup', expect.anything()));
        act(() => { store.getState().addView('agent', { x: 200, y: 200 }); });
        const edits = store.getState().views;
        await act(async () => { release(); });
        await waitFor(() => expect(store.getState().hydrationSeq).toBeGreaterThan(seq));
        expect(store.getState().views).toEqual(edits);
      } finally {
        release();
      }
    });

    it('shows saved wires while a bind is pending and honors edits made before it finishes', async () => {
      const storage = behaviorStorage();
      storage.files.set('canvas-wires', [
        agentWire('a', 'b', { instructions: { '*': 'Original' } }),
        agentWire('a', 'c'),
      ]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const bind = vi.spyOn(window.clubhouse.mcpBinding, 'bind').mockImplementation(async () => {
        await gate;
        return undefined;
      });
      const instructions = vi.spyOn(window.clubhouse.mcpBinding, 'setInstructions');
      const tools = vi.spyOn(window.clubhouse.mcpBinding, 'setDisabledTools');
      try {
        const { store } = await mountLoaded('mp-slow-reconnect', storage);
        expect(screen.getByTestId('canvas-add-button')).toBeTruthy();
        expect(store.getState().wireDefinitions).toHaveLength(2);
        expect(bind).toHaveBeenCalledTimes(1);
        act(() => {
          store.getState().updateWireDefinition('a', 'b', { instructions: { '*': 'Edited' }, disabledTools: ['broadcast'] });
          store.getState().removeWireDefinition('a', 'c');
        });
        await act(async () => { release(); });
        expect(bind).toHaveBeenCalledTimes(1);
        expect(instructions).toHaveBeenCalledWith('a', 'b', { '*': 'Edited' });
        expect(tools).toHaveBeenCalledWith('a', 'b', ['broadcast'], { restore: true });
        expect(store.getState().wireDefinitions.map((wire) => wire.targetId)).toEqual(['b']);
      } finally {
        release();
        bind.mockRestore();
        instructions.mockRestore();
        tools.mockRestore();
      }
    });

    it('reconciles other wires during a stalled restore and applies edits to the late bind', async () => {
      const projectId = 'mp-stalled-reconnect';
      const store = canvasModule.getProjectCanvasStore(projectId);
      const storage = behaviorStorage();
      storage.files.set('canvas-wires', [agentWire('a', 'slow'), agentWire('a', 'next')]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const bind = vi.spyOn(window.clubhouse.mcpBinding, 'bind').mockImplementationOnce(async () => {
        await gate;
        return undefined;
      });
      const tools = vi.spyOn(window.clubhouse.mcpBinding, 'setDisabledTools');
      vi.useFakeTimers();
      try {
        render(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, storage) }));
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(screen.getByTestId('canvas-add-button')).toBeTruthy();
        act(() => { store.getState().addWireDefinition(agentWire('a', 'new')); });
        await act(async () => { await vi.advanceTimersByTimeAsync(CANVAS_PERSISTENCE_TIMEOUT_MS + 1); });
        const targets = bind.mock.calls.map(([, target]) => target.targetId);
        expect(targets.filter((id) => id === 'slow')).toHaveLength(1);
        expect(targets).toContain('next');
        expect(targets).toContain('new');
        act(() => { store.getState().updateWireDefinition('a', 'slow', { disabledTools: ['broadcast'] }); });
        await act(async () => { release(); });
        expect(tools).toHaveBeenCalledWith('a', 'slow', ['broadcast'], { restore: true });
      } finally {
        release();
        bind.mockRestore();
        tools.mockRestore();
        vi.useRealTimers();
      }
    });

    describe('selecting a view', () => {
      it('forwards selectView to the satellite for a remote project', async () => {
        const projectId = 'remote||sat-select||proj-orig';
        // A canvas with one card, as the satellite would send it.
        const seed = createCanvasStore();
        const viewId = seed.getState().addView('anchor', { x: 10, y: 10 });
        const canvas = seed.getState().canvases[0];
        useRemoteProjectStore.setState({ remoteCanvasState: { [projectId]: { canvases: [canvas], activeCanvasId: canvas.id, wireDefinitions: [] } } });
        const forwarded = vi.spyOn(window.clubhouse.annexClient, 'canvasMutation');
        const store = canvasModule.getProjectCanvasStore(projectId);
        render(React.createElement(canvasModule.MainPanel, { api: projectApi(projectId, behaviorStorage()) }));
        await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
        await waitFor(() => expect(workspaceSpy.props).not.toBeNull());

        act(() => { workspaceSpy.props!.onSelectView(viewId); });

        expect(forwarded).toHaveBeenCalledWith('sat-select', 'proj-orig', canvas.id, 'project', { type: 'selectView', viewId });
        // The controller still shows the selection straight away.
        expect(store.getState().selectedViewId).toBe(viewId);
      });

      it('keeps selection local for a project on this computer', async () => {
        const forwarded = vi.spyOn(window.clubhouse.annexClient, 'canvasMutation');
        const { store } = await mountLoaded('mp-select-local');
        let viewId = '';
        act(() => { viewId = store.getState().addView('anchor', { x: 10, y: 10 }); });

        act(() => { workspaceSpy.props!.onSelectView(viewId); });

        expect(store.getState().selectedViewId).toBe(viewId);
        expect(forwarded).not.toHaveBeenCalled();
      });
    });

    it('CanvasView shows a "not available" fallback for a plugin widget whose component is null', () => {
      // React error #130: a registered widget with component: null that is not a
      // pending placeholder gets past isWidgetPending, so CanvasView must guard.
      registerCanvasWidgetType(
        'null-plugin',
        { id: 'ghost', label: 'Ghost Widget', icon: '<svg/>' },
        { id: 'ghost', component: null as unknown as React.ComponentType<any> },
      );
      expect(isWidgetPending('plugin:null-plugin:ghost')).toBe(false);
      const view: PluginCanvasView = {
        id: 'cv_ghost',
        type: 'plugin',
        title: 'Ghost',
        displayName: 'Ghost',
        position: { x: 0, y: 0 },
        size: { width: 480, height: 480 },
        zIndex: 1,
        metadata: {},
        pluginWidgetType: 'plugin:null-plugin:ghost',
        pluginId: 'null-plugin',
      };
      const noop = () => {};
      const api = {
        agents: { list: () => [], onAnyChange: () => ({ dispose: () => {} }), getDetailedStatus: () => null },
        projects: { list: () => [] },
        context: { mode: 'project', projectId: 'p1' },
        widgets: { AgentAvatar: () => null, AgentTerminal: () => null, SleepingAgent: () => null },
        settings: { get: () => undefined, getAll: () => ({}), set: () => {}, onChange: () => ({ dispose: () => {} }) },
      } as unknown as PluginAPI;

      render(React.createElement(CanvasViewComponent, {
        view, api, onClose: noop, onFocus: noop, onSelect: noop, onToggleSelect: noop, onCenterView: noop,
        onZoomView: noop, onDragStart: noop, onDragEnd: noop, onResizeEnd: noop, onUpdate: noop,
      }));

      expect(screen.getByText(/Ghost Widget is not available/)).toBeTruthy();
    });

    it('auto-save persists the wire definitions even though no live MCP bindings exist', async () => {
      // Definitions must survive agent sleep cycles: saving live bindings would
      // write an empty list once the agents have exited.
      const { store, storage } = await mountLoaded('mp-autosave-wires');
      expect(useMcpBindingStore.getState().bindings).toEqual([]);

      act(() => {
        store.getState().addWireDefinition(agentWire('save-a', 'save-b', { instructions: { '*': 'Be brief' }, disabledTools: ['broadcast'] }));
      });

      await waitFor(() => expect(storage.files.get('canvas-wires')).toEqual([
        expect.objectContaining({ agentId: 'save-a', targetId: 'save-b', instructions: { '*': 'Be brief' }, disabledTools: ['broadcast'] }),
      ]), { timeout: 3000 });
      expect(useMcpBindingStore.getState().bindings).toEqual([]);
    });

    it('hands CanvasWorkspace the wire definitions and callbacks that edit them', async () => {
      const { store } = await mountLoaded('mp-workspace-wires');
      act(() => { store.getState().addWireDefinition(agentWire('ws-a', 'ws-b')); });
      await waitFor(() => expect(workspaceSpy.props!.wireDefinitions).toEqual([expect.objectContaining({ agentId: 'ws-a', targetId: 'ws-b' })]));

      act(() => { workspaceSpy.props!.onAddWireDefinition(agentWire('ws-b', 'ws-a')); });
      expect(store.getState().wireDefinitions.map((w) => `${w.agentId}>${w.targetId}`)).toEqual(['ws-a>ws-b', 'ws-b>ws-a']);

      act(() => { workspaceSpy.props!.onUpdateWireDefinition('ws-a', 'ws-b', { disabledTools: ['broadcast'] }); });
      expect(store.getState().wireDefinitions.find((w) => w.agentId === 'ws-a')?.disabledTools).toEqual(['broadcast']);
      await waitFor(() => expect(workspaceSpy.props!.wireDefinitions.find((w: { agentId: string }) => w.agentId === 'ws-a')?.disabledTools).toEqual(['broadcast']));

      const routes = new Map([['ws-a', new Map([['ws-b', 'M 1 2 L 3 4']])]]);
      act(() => { workspaceSpy.props!.onRouteWires(routes); });
      const routed = store.getState().wireDefinitions;
      expect(routed[0]).toMatchObject({ routedPath: 'M 1 2 L 3 4', disabledTools: ['broadcast'] });
      expect(routed[1].routedPath).toBeUndefined();
      act(() => { workspaceSpy.props!.onRouteWires(routes); });
      expect(store.getState().wireDefinitions).toBe(routed);

      act(() => { workspaceSpy.props!.onRemoveWireDefinition('ws-a', 'ws-b'); });
      expect(store.getState().wireDefinitions.map((w) => `${w.agentId}>${w.targetId}`)).toEqual(['ws-b>ws-a']);
      await waitFor(() => expect(workspaceSpy.props!.wireDefinitions).toHaveLength(1));
    });

    it('binds a wire definition again, with its instructions and disabled tools, when it has no live binding', async () => {
      // An agent's bindings are cleaned up while it sleeps; the reconcile loop
      // (every 2 s) brings the wire back from its definition once it wakes.
      const bind = vi.spyOn(window.clubhouse.mcpBinding, 'bind');
      const setInstructions = vi.spyOn(window.clubhouse.mcpBinding, 'setInstructions');
      const setDisabledTools = vi.spyOn(window.clubhouse.mcpBinding, 'setDisabledTools');
      const { store } = await mountLoaded('mp-wake-reconcile');
      // One wire still has its live binding; the other lost it.
      useMcpBindingStore.setState({ bindings: [{ agentId: 'awake-a', targetId: 'awake-b', targetKind: 'agent', label: 'awake-b' }] });
      act(() => {
        store.getState().addWireDefinition(agentWire('awake-a', 'awake-b'));
        store.getState().addWireDefinition(agentWire('wake-a', 'wake-b', { instructions: { '*': 'Be brief' }, disabledTools: ['broadcast'] }));
      });

      await waitFor(() => expect(setDisabledTools).toHaveBeenCalledWith('wake-a', 'wake-b', ['broadcast'], { restore: true }), { timeout: 5000 });
      expect(bind).toHaveBeenCalledWith('wake-a', expect.objectContaining({ targetId: 'wake-b', targetKind: 'agent' }), MCP_BIND_RESTORE);
      expect(setInstructions).toHaveBeenCalledWith('wake-a', 'wake-b', { '*': 'Be brief' });
      expect(bind).not.toHaveBeenCalledWith('awake-a', expect.anything(), expect.anything());
    });

    it('leaves privileged group-project tools to the admin role: a new group-project wire carries no disabled tools', async () => {
      const { store } = await mountLoaded('mp-group-wire');

      act(() => {
        workspaceSpy.props!.onAddWireDefinition({ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project', label: 'Group' });
      });

      const wire = store.getState().wireDefinitions.find((w) => w.targetId === 'gp-1');
      expect(wire).toEqual({ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project', label: 'Group' });
      expect(wire?.disabledTools).toBeUndefined();
    });

    it('removing a view unbinds its connections (as cleanup) and drops their wire definitions', async () => {
      const unbind = vi.spyOn(window.clubhouse.mcpBinding, 'unbind');
      const { store } = await mountLoaded('mp-remove-view');
      let viewId = '';
      act(() => { viewId = store.getState().addPluginView('browser', 'plugin:browser:webview', 'Browser', { x: 0, y: 0 }); });
      const wire = { agentId: 'rv-agent', targetId: viewId, targetKind: 'browser' as const, label: 'Browser' };
      act(() => {
        useMcpBindingStore.setState({ bindings: [wire] });
        store.getState().addWireDefinition(wire);
      });
      await waitFor(() => expect(workspaceSpy.props!.wireDefinitions).toHaveLength(1));

      act(() => { workspaceSpy.props!.onRemoveView(viewId); });

      expect(unbind).toHaveBeenCalledWith('rv-agent', viewId, MCP_UNBIND_CANVAS_CLEANUP);
      expect(store.getState().wireDefinitions).toEqual([]);
      expect(store.getState().views.some((v) => v.id === viewId)).toBe(false);
      await waitFor(() => expect(useMcpBindingStore.getState().bindings).toEqual([]));
    });
  });

  it('shows a load error (not an empty, autosaving canvas) when canvas storage is unreadable', async () => {
    const read = vi.fn(async (key: string) => {
      if (key.startsWith('canvas-instances')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return undefined;
    });
    const write = vi.fn(async () => {});
    const storage = { read, write, delete: vi.fn(async () => {}), list: vi.fn(async () => []) };
    const api = createMockAPI({
      context: { mode: 'project', projectId: 'proj-load-error', projectPath: '/tmp/proj-load-error' },
      storage: { project: storage, projectLocal: storage, global: storage },
    });
    render(React.createElement(canvasModule.MainPanel, { api }));

    expect(await screen.findByTestId('canvas-load-error', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalledWith('canvas-wires');

    read.mockResolvedValue(undefined);
    fireEvent.click(screen.getByText('Retry'));
    expect(await screen.findByTestId('canvas-add-button')).toBeTruthy();
    expect(read).toHaveBeenCalledWith('canvas-wires');
    expect(screen.queryByTestId('canvas-load-error')).toBeNull();
  });

  it('per-project stores have isolated state', () => {
    const storeA = canvasModule.getProjectCanvasStore('canvas-proj-iso-a');
    const storeB = canvasModule.getProjectCanvasStore('canvas-proj-iso-b');

    // Add a view to store A
    storeA.getState().addView('agent', { x: 100, y: 100 });
    expect(storeA.getState().views).toHaveLength(1);

    // Store B should be unaffected
    expect(storeB.getState().views).toHaveLength(0);
  });

  describe('GH-1453: dual-scope activation does not register commands twice', () => {
    it('app-scope activation registers commands', () => {
      const ctx = createMockContext({ pluginId: 'canvas', scope: 'dual' });
      const registerFn = vi.fn(() => ({ dispose: vi.fn() }));
      const api = createMockAPI({
        commands: { register: registerFn, execute: async () => {}, registerWithHotkey: () => ({ dispose: () => {} }), getBinding: () => null, clearBinding: () => {} },
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
      });

      canvasModule.activate(ctx, api);

      expect(registerFn).toHaveBeenCalledWith('reset-viewport', expect.any(Function));
    });

    it('project-scope activation does NOT register commands', () => {
      const ctx = createMockContext({ pluginId: 'canvas', scope: 'dual', projectId: 'proj-123' });
      const registerFn = vi.fn(() => ({ dispose: vi.fn() }));
      const api = createMockAPI({
        commands: { register: registerFn, execute: async () => {}, registerWithHotkey: () => ({ dispose: () => {} }), getBinding: () => null, clearBinding: () => {} },
        context: { mode: 'project', projectId: 'proj-123', projectPath: '/tmp/proj-123' },
      });

      canvasModule.activate(ctx, api);

      expect(registerFn).not.toHaveBeenCalled();
    });

    it('dual activation emits no overwrite warning', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const appCtx = createMockContext({ pluginId: 'canvas', scope: 'dual' });
      const appApi = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
      });
      canvasModule.activate(appCtx, appApi);

      const projCtx = createMockContext({ pluginId: 'canvas', scope: 'dual', projectId: 'proj-456' });
      const projApi = createMockAPI({
        context: { mode: 'project', projectId: 'proj-456', projectPath: '/tmp/proj-456' },
      });
      canvasModule.activate(projCtx, projApi);

      const overwriteWarnings = warnSpy.mock.calls.filter(
        (args) => String(args[0]).includes('Overwriting existing command'),
      );
      expect(overwriteWarnings).toHaveLength(0);

      warnSpy.mockRestore();
    });
  });

  // #2020: New agent from a card's picker opens the New agent page, which
  // replaces the pane, so the canvas unmounts. A remount reloads the canvas
  // from disk, so a card added while it was away would be lost. Cards are
  // queued instead and placed once the remounted canvas has loaded.
  describe('sibling cards from the New agent page', () => {
    function memoryStorage(fail = { value: false }) {
      const files = new Map<string, unknown>();
      return {
        files,
        fail,
        read: vi.fn(async (key: string) => {
          if (fail.value && key.startsWith('canvas-instances')) {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
          return files.get(key);
        }),
        write: vi.fn(async (key: string, value: unknown) => { files.set(key, value); }),
        delete: vi.fn(async (key: string) => { files.delete(key); }),
        list: vi.fn(async () => [...files.keys()]),
      };
    }

    function setup(projectId: string, storage = memoryStorage()) {
      const api = createMockAPI({
        context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.getProjectCanvasStore(projectId);
      const mount = () => render(React.createElement(canvasModule.MainPanel, { api }));
      // A mount's reload is done once it has read the wires (the last step).
      const readsWires = () => storage.read.mock.calls.filter(([k]) => k === 'canvas-wires').length;
      async function mountAndLoad() {
        const before = readsWires();
        const view = mount();
        await waitFor(() => expect(readsWires()).toBeGreaterThan(before));
        await waitFor(() => expect(store.getState().loaded).toBe(true));
        return view;
      }
      return { api, store, storage, mount, mountAndLoad };
    }

    it.each(['canvas-instances-backup', 'canvas-instances', 'canvas-active-id', 'canvas-zone-wires', 'canvas-wires'])(
      'catches and logs a rejected %s autosave, keeps edits on remount, and retries', async (failedKey) => {
        const { store, storage, mount, mountAndLoad } = setup(`autosave-failure-${failedKey}`);
        const log = vi.spyOn(logger, 'rendererLog');
        const unhandled = vi.fn();
        window.addEventListener('unhandledrejection', unhandled);
        const write = storage.write.getMockImplementation()!;
        let failing = true;
        storage.write.mockImplementation(async (key, value) => {
          if (failing && key === failedKey) throw new Error('disk full');
          return write(key, value);
        });
        try {
          const first = await mountAndLoad();
          act(() => { store.getState().addView('agent', { x: 123, y: 456 }); });
          const edits = store.getState().canvases;
          expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
          expect(log).toHaveBeenCalledWith('canvas', 'error', 'Canvas changes not saved', {
            meta: { error: 'disk full' },
          });
          first.unmount();
          const second = mount();
          await waitFor(() => expect(screen.getByText('Canvas changes not saved')).toBeTruthy());
          expect(store.getState().canvases).toBe(edits);
          failing = false;
          fireEvent.click(screen.getByText('Retry'));
          await waitFor(() => expect(screen.queryByText('Canvas changes not saved')).toBeNull());
          expect(storage.files.get('canvas-instances')).toEqual(expect.arrayContaining([
            expect.objectContaining({ views: expect.arrayContaining([expect.objectContaining({ position: edits[0].views[0].position })]) }),
          ]));
          expect(storage.delete).not.toHaveBeenCalled();
          expect(unhandled).not.toHaveBeenCalled();
          second.unmount();
        } finally {
          window.removeEventListener('unhandledrejection', unhandled);
          log.mockRestore();
        }
      },
    );

    it.each(['canvas-instances', 'canvas-instances-backup'])(
      'shows a failed %s empty-canvas confirm, keeps edits on remount, and retries', async (failedKey) => {
        const { store, storage, mount, mountAndLoad } = setup(`confirm-failure-${failedKey}`);
        const first = await mountAndLoad();
        const read = storage.read.getMockImplementation()!;
        let failing = true;
        storage.read.mockImplementation(async (key) => {
          if (failing && key === failedKey) throw new Error('confirm read failed');
          return read(key);
        });
        act(() => { store.getState().addView('agent', { x: 123, y: 456 }); });
        const edits = store.getState().canvases;

        expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
        expect(storage.write.mock.calls.filter(([key]) => key !== 'canvas-wires')).toEqual([]);
        expect(store.getState().canvases).toBe(edits);
        first.unmount();
        const reads = storage.read.mock.calls.length;
        const second = mount();
        try {
          await waitFor(() => expect(screen.getByText('Canvas changes not saved')).toBeTruthy());
          expect(store.getState().canvases).toBe(edits);
          expect(storage.read.mock.calls.length).toBe(reads);

          failing = false;
          fireEvent.click(screen.getByText('Retry'));
          await waitFor(() => expect(screen.queryByText('Canvas changes not saved')).toBeNull());
          expect(storage.files.get('canvas-instances')).toEqual(expect.arrayContaining([
            expect.objectContaining({ views: edits[0].views }),
          ]));
        } finally {
          second.unmount();
        }
      },
    );

    it.each(['write', 'confirm-read'])(
      'retains unsaved Home cards and wires across a remote switch after a failed %s flush', async (failure) => {
        const storage = memoryStorage();
        const api = createMockAPI({
          context: { mode: 'app', projectId: undefined, projectPath: undefined },
          storage: { project: storage, projectLocal: storage, global: storage },
        });
        const store = canvasModule.useAppCanvasStore;
        act(() => { useUIStore.setState({ activeHostId: null }); store.setState({ autosaveFailed: false }); });
        const panel = render(React.createElement(canvasModule.MainPanel, { api }));
        await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-wires'));
        const read = storage.read.getMockImplementation()!;
        const write = storage.write.getMockImplementation()!;
        let rejectFlush!: (error: Error) => void;
        const flushGate = new Promise<void>((_resolve, reject) => { rejectFlush = reject; });
        let failing = true;
        storage.read.mockImplementation(async (key) => {
          if (failing && failure === 'confirm-read' && key === 'canvas-instances') await flushGate;
          return read(key);
        });
        storage.write.mockImplementation(async (key, value) => {
          if (failing && failure === 'write' && key === 'canvas-instances-backup') await flushGate;
          return write(key, value);
        });
        act(() => {
          store.getState().addView('agent', { x: 123, y: 456 });
          store.getState().addWireDefinition({ agentId: 'local-a', targetId: 'local-b', targetKind: 'agent', label: 'Local wire' });
          store.getState().addZoneWireDefinition({ sourceZoneId: 'local-zone', targetId: 'local-a', targetType: 'agent' });
        });
        const edits = store.getState();
        const remote = {
          canvases: [{ ...edits.canvases[0], id: 'remote-board', name: 'Remote', views: [] }],
          activeCanvasId: 'remote-board',
          wireDefinitions: [{ agentId: 'remote-a', targetId: 'remote-b', targetKind: 'agent', label: 'Remote wire' }],
          zoneWireDefinitions: [],
        };
        try {
          act(() => {
            useRemoteProjectStore.setState({ remoteAppCanvasState: { 'sat-flush': remote } });
            useUIStore.setState({ activeHostId: 'sat-flush' });
          });
          // A live update must not bypass the outstanding flush either.
          act(() => { useRemoteProjectStore.setState({ remoteAppCanvasState: { 'sat-flush': { ...remote, canvases: [{ ...remote.canvases[0], name: 'Latest remote' }] } } }); });
          expect(store.getState().dataOrigin).toBe('local');
          expect(store.getState().canvases).toBe(edits.canvases);
          expect(screen.getByText('Loading canvas...')).toBeTruthy();
          expect(screen.queryByTestId('canvas-add-button')).toBeNull();
          await act(async () => { rejectFlush(new Error('flush failed')); });
          await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
          expect(store.getState().activeCanvasId).toBe('remote-board');
          expect(store.getState().canvases[0].name).toBe('Latest remote');
          act(() => { useRemoteProjectStore.setState({ remoteAppCanvasState: { 'sat-flush': { ...remote } } }); });
          const writes = storage.write.mock.calls.length;
          await store.getState().saveCanvas(storage);
          await store.getState().saveWires(storage);
          expect(storage.write.mock.calls).toHaveLength(writes);

          act(() => { useUIStore.setState({ activeHostId: null }); });
          expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
          expect(store.getState().canvases).toBe(edits.canvases);
          expect(store.getState().wireDefinitions).toBe(edits.wireDefinitions);
          expect(store.getState().zoneWireDefinitions).toBe(edits.zoneWireDefinitions);
          failing = false;
          fireEvent.click(screen.getByText('Retry'));
          await waitFor(() => expect(screen.queryByText('Canvas changes not saved')).toBeNull());
          expect((storage.files.get('canvas-instances') as any[])[0].views).toEqual(edits.views);
          expect(storage.files.get('canvas-wires')).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'local-a' })]));
          expect(storage.files.get('canvas-zone-wires')).toEqual(edits.zoneWireDefinitions);
          for (const [, value] of storage.write.mock.calls) expect(JSON.stringify(value)).not.toContain('remote-');
          expect(storage.delete).not.toHaveBeenCalled();
        } finally {
          panel.unmount();
          act(() => { useUIStore.setState({ activeHostId: null }); });
        }
      },
    );

    it('retains at most two save snapshots behind a wedged storage key', async () => {
      const { store, storage, mountAndLoad } = setup('bounded-wedged-saves');
      const panel = await mountAndLoad();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.write.getMockImplementation()!;
      let held = false;
      storage.write.mockImplementation(async (key, value) => {
        if (key === 'canvas-instances-backup' && !held) { held = true; await gate; }
        return write(key, value);
      });
      const tokens: WeakRef<{ cancelled: boolean }>[] = [];
      const viewports: WeakRef<object>[] = [];
      const saveCanvas = store.getState().saveCanvas;
      store.setState({ saveCanvas: async (storage, token) => {
        if (token) {
          tokens.push(new WeakRef(token));
          viewports.push(new WeakRef(store.getState().viewport));
        }
        return saveCanvas(storage, token);
      } });
      const v8 = await import('node:v8');
      const vm = await import('node:vm');
      const timers = await import('node:timers/promises');
      v8.setFlagsFromString('--expose_gc');
      const collect = vm.runInNewContext('gc') as () => void;
      vi.useFakeTimers();
      try {
        for (let i = 0; i < 200; i++) {
          act(() => { store.getState().setViewport({ panX: i + 1 }); });
          await act(async () => { await vi.advanceTimersByTimeAsync(501); });
          const token = tokens.at(-1)?.deref();
          if (i < 199 && token) act(() => { store.getState().markSaveTimedOut(token); });
        }
        expect(held).toBe(true);
        expect(tokens.length).toBeGreaterThanOrEqual(200);
        expect(storage.write.mock.calls.filter(([key]) => key === 'canvas-instances-backup')).toHaveLength(1);
        await timers.setImmediate();
        collect();
        collect();
        await timers.setImmediate();
        expect(tokens.filter((ref) => ref.deref() !== undefined)).toHaveLength(2);
        expect(viewports.filter((ref) => ref.deref() !== undefined)).toHaveLength(2);
        await act(async () => { release(); await gate; });
        expect((storage.files.get('canvas-instances') as { viewport: { panX: number } }[])[0].viewport.panX).toBe(200);
        expect(store.getState().autosaveFailed).toBe(false);
      } finally {
        await act(async () => { release(); await gate; for (let i = 0; i < 500; i++) await Promise.resolve(); });
        store.setState({ saveCanvas });
        panel.unmount();
        vi.useRealTimers();
        v8.setFlagsFromString('--no-expose-gc');
      }
    });

    it.each([
      ['canvas-instances', false], ['canvas-instances', true],
      ['canvas-zone-wires', false], ['canvas-zone-wires', true],
    ] as const)('orders a newer save behind an issued %s write (newer also times out: %s)', async (heldKey, timeOutNewer) => {
      const { store, storage, mount, mountAndLoad } = setup(`issued-write-order-${heldKey}-${timeOutNewer}`);
      const panel = await mountAndLoad();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.write.getMockImplementation()!;
      let held = false;
      storage.write.mockImplementation(async (key, value) => {
        if (key === heldKey && !held) { held = true; await gate; }
        return write(key, value);
      });
      let remount: ReturnType<typeof mount> | undefined;
      vi.useFakeTimers();
      try {
        act(() => { store.getState().addView('agent', { x: 7, y: 9 }); });
        panel.unmount();
        remount = mount();
        await act(async () => { await Promise.resolve(); });
        expect(held).toBe(true); // A's write is already inside storage.
        act(() => {
          store.getState().addView('agent', { x: 17, y: 19 });
          store.getState().addZoneWireDefinition({ sourceZoneId: 'new-zone', targetId: 'local-agent', targetType: 'agent' });
        });
        const expected = store.getState();
        await act(async () => { await vi.advanceTimersByTimeAsync(5_002); });
        // B cannot issue its write to this key while A's IPC is outstanding.
        expect(storage.write.mock.calls.filter(([key]) => key === heldKey)).toHaveLength(1);
        expect(store.getState().views).toBe(expected.views);
        if (timeOutNewer) {
          await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
          expect(screen.getByText('Canvas changes not saved')).toBeTruthy();
          expect(store.getState().autosaveFailed).toBe(true);
        }
        await act(async () => { release(); await gate; });
        if (timeOutNewer) {
          expect(store.getState().autosaveFailed).toBe(true);
          await act(async () => { fireEvent.click(screen.getByText('Retry')); await vi.advanceTimersByTimeAsync(501); });
        }
        expect(storage.files.get('canvas-instances')).toEqual(expect.arrayContaining([
          expect.objectContaining({ views: expected.views }),
        ]));
        expect(storage.files.get('canvas-zone-wires')).toEqual(expected.zoneWireDefinitions);
        expect(store.getState().autosaveFailed).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(501); });
        remount.unmount();
        remount = mount();
        await act(async () => { await Promise.resolve(); });
        expect(store.getState().views).toEqual(expected.views);
        expect(store.getState().zoneWireDefinitions).toEqual(expected.zoneWireDefinitions);
        expect(screen.queryByText('Canvas changes not saved')).toBeNull();
        expect(storage.delete).not.toHaveBeenCalled();
      } finally {
        release();
        remount?.unmount();
        panel.unmount();
        vi.useRealTimers();
      }
    });

    it.each([false, true])('does not cancel a newer local save when an older save times out (newer still writing: %s)', async (holdNewer) => {
      const { store, storage, mount, mountAndLoad } = setup(`older-save-timeout-${holdNewer}`);
      const panel = await mountAndLoad();
      let releaseOld!: () => void;
      let releaseNew!: () => void;
      const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
      const newGate = new Promise<void>((resolve) => { releaseNew = resolve; });
      const write = storage.write.getMockImplementation()!;
      const read = storage.read.getMockImplementation()!;
      let oldReadStarted = false;
      storage.read.mockImplementation(async (key) => {
        if (key === 'canvas-instances' && !oldReadStarted) {
          oldReadStarted = true;
          await oldGate;
        }
        return read(key);
      });
      let primaryStarted = false;
      storage.write.mockImplementation(async (key, value) => {
        if (key === 'canvas-instances') {
          primaryStarted = true;
          if (holdNewer) await newGate;
        }
        return write(key, value);
      });
      let remount: ReturnType<typeof mount> | undefined;
      vi.useFakeTimers();
      try {
        act(() => { store.getState().addView('agent', { x: 7, y: 9 }); });
        panel.unmount(); // Save A is stuck confirming the empty disk before writing.
        remount = mount(); // This hydration waiter still owns A.
        await act(async () => { await Promise.resolve(); });
        act(() => {
          store.getState().addView('agent', { x: 17, y: 19 });
          store.getState().addZoneWireDefinition({ sourceZoneId: 'new-zone', targetId: 'local-agent', targetType: 'agent' });
        });
        const expected = store.getState();
        await act(async () => { await vi.advanceTimersByTimeAsync(501); });
        expect(primaryStarted).toBe(true); // Save B has reached its primary write.
        await act(async () => { await vi.advanceTimersByTimeAsync(4_501); });
        expect(store.getState().autosaveFailed).toBe(false);
        await act(async () => { releaseNew(); await newGate; });
        expect(storage.files.get('canvas-active-id')).toBe(expected.activeCanvasId);
        expect(storage.files.get('canvas-zone-wires')).toEqual(expected.zoneWireDefinitions);
        expect(storage.files.get('canvas-instances')).toEqual(expect.arrayContaining([
          expect.objectContaining({ views: expected.views }),
        ]));
        const newerPrimary = storage.files.get('canvas-instances');
        await act(async () => { releaseOld(); await oldGate; });
        expect(storage.files.get('canvas-instances')).toBe(newerPrimary);
        expect(store.getState().autosaveFailed).toBe(false);
        expect(screen.queryByText('Canvas changes not saved')).toBeNull();
      } finally {
        releaseOld();
        releaseNew();
        remount?.unmount();
        panel.unmount();
        vi.useRealTimers();
      }
    });

    it.each(['write', 'read'])('opens remote after a hung local %s and ignores its late completion', async (kind) => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      act(() => { useUIStore.setState({ activeHostId: null }); store.setState({ autosaveFailed: false }); });
      const panel = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-wires'));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const read = storage.read.getMockImplementation()!;
      const write = storage.write.getMockImplementation()!;
      storage.read.mockImplementation(async (key) => { if (kind === 'read' && key === 'canvas-instances') await gate; return read(key); });
      storage.write.mockImplementation(async (key, value) => { if (kind === 'write' && key === 'canvas-instances-backup') await gate; return write(key, value); });
      vi.useFakeTimers();
      try {
        act(() => { store.getState().addView('agent', { x: 7, y: 9 }); });
        const edits = store.getState().canvases;
        act(() => {
          useRemoteProjectStore.setState({ remoteAppCanvasState: { 'hung-satellite': {
            canvases: [{ ...edits[0], id: 'remote-hung-board', views: [] }], activeCanvasId: 'remote-hung-board', wireDefinitions: [],
          } } });
          useUIStore.setState({ activeHostId: 'hung-satellite' });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
        expect(store.getState().dataOrigin).toBe('remote');
        expect(store.getState().activeCanvasId).toBe('remote-hung-board');
        expect(store.getState().autosaveFailed).toBe(true);
        await act(async () => { release(); await gate; });
        vi.useRealTimers();
        await act(async () => { await Promise.resolve(); });
        expect(store.getState().autosaveFailed).toBe(true);
        act(() => { useUIStore.setState({ activeHostId: null }); });
        expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
        expect(store.getState().canvases).toBe(edits);
        for (const [, value] of storage.write.mock.calls) expect(JSON.stringify(value)).not.toContain('remote-hung-board');
        fireEvent.click(screen.getByText('Retry'));
        await waitFor(() => expect(screen.queryByText('Canvas changes not saved')).toBeNull());
      } finally {
        release();
        vi.useRealTimers();
        panel.unmount();
        act(() => { useUIStore.setState({ activeHostId: null }); });
      }
    });

    it.each([false, true])('invalidates a hung writer without a remote snapshot (return local first: %s)', async (returnFirst) => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      act(() => { useUIStore.setState({ activeHostId: null }); store.setState({ autosaveFailed: false, unsavedRecoveryCopy: false }); useRemoteProjectStore.setState({ remoteAppCanvasState: {} }); });
      const panel = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-wires'));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.write.getMockImplementation()!;
      storage.write.mockImplementation(async (key, value) => { if (key === 'canvas-instances-backup') await gate; return write(key, value); });
      vi.useFakeTimers();
      try {
        act(() => { store.getState().addView('agent', { x: 7, y: 9 }); });
        act(() => { useUIStore.setState({ activeHostId: 'no-snapshot-host' }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
        expect(store.getState().autosaveFailed).toBe(true);
        if (returnFirst) await act(async () => { useUIStore.setState({ activeHostId: null }); await Promise.resolve(); });
        const newer = [{ ...store.getState().canvases[0], name: 'NEWER-DISK-DATA' }];
        storage.files.set('canvas-instances', newer);
        await act(async () => { release(); await gate; });
        expect(storage.files.get('canvas-instances')).toBe(newer);
        expect(store.getState().autosaveFailed).toBe(true);
        vi.useRealTimers();
        if (!returnFirst) act(() => { useUIStore.setState({ activeHostId: null }); });
        fireEvent.click(await screen.findByText('Retry'));
        expect(await screen.findByText('Your unsaved canvas changes were kept as a recovery copy.')).toBeTruthy();
        await waitFor(() => expect(store.getState().canvases[0].name).toBe('NEWER-DISK-DATA'));
      } finally {
        release();
        vi.useRealTimers();
        panel.unmount();
        act(() => { useUIStore.setState({ activeHostId: null }); });
      }
    });

    it('keeps remote wires out of recovery copies through real panel source switches', async () => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      const local = { ...store.getState().canvases[0], id: 'local-provenance', name: 'old-local', views: [] };
      storage.files.set('canvas-instances', [local]);
      storage.files.set('canvas-instances-backup', [local]);
      act(() => {
        store.setState({ autosaveFailed: false });
        useRemoteProjectStore.setState({ remoteAppCanvasState: { 'provenance-host': {
          canvases: [{ ...local, id: 'remote-provenance' }], activeCanvasId: 'remote-provenance',
          wireDefinitions: [{ agentId: 'REMOTE-SECRET', targetId: 'remote-target', targetKind: 'agent', label: 'Remote wire' }],
        } } });
        useUIStore.setState({ activeHostId: 'provenance-host' });
      });
      const panel = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const read = storage.read.getMockImplementation()!;
      const write = storage.write.getMockImplementation()!;
      let failing = true;
      storage.read.mockImplementation(async (key) => { if (key === 'canvas-wires' && failing) { await gate; throw new Error('wire read failed'); } return read(key); });
      storage.write.mockImplementation(async (key, value) => { if (failing && key === 'canvas-instances-backup') throw new Error('disk full'); return write(key, value); });
      try {
        act(() => { useUIStore.setState({ activeHostId: null }); });
        await waitFor(() => expect(store.getState().dataOrigin).toBe('local'));
        expect(store.getState().wireDefinitions).toEqual([]);
        expect(store.getState().wiresLoaded).toBe(false);
        expect(storage.write).not.toHaveBeenCalled();
        act(() => { store.getState().addView('agent', { x: 1, y: 2 }); });
        await act(async () => { release(); await gate; });
        await waitFor(() => expect(store.getState().autosaveFailed).toBe(true), { timeout: 3_000 });
        act(() => { useUIStore.setState({ activeHostId: 'provenance-host' }); });
        await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
        storage.files.set('canvas-instances', [{ ...local, name: 'newer-local' }]);
        storage.files.set('canvas-instances-backup', [{ ...local, name: 'newer-local' }]);
        failing = false;
        act(() => { useUIStore.setState({ activeHostId: null }); });
        expect(await screen.findByText('Your unsaved canvas changes were kept as a recovery copy.')).toBeTruthy();
        const copy = [...storage.files.entries()].find(([key]) => key.startsWith('canvas-unsaved-copy-'));
        expect(copy).toBeDefined();
        expect(JSON.stringify(copy?.[1])).not.toContain('REMOTE-SECRET');
      } finally {
        release();
        panel.unmount();
        act(() => { useUIStore.setState({ activeHostId: null }); });
      }
    });

    it('keeps the remote canvas when a superseded local reload completes later', async () => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      const local = { ...store.getState().canvases[0], id: 'local-race', views: [] };
      storage.files.set('canvas-instances', [local]);
      act(() => {
        store.setState({ autosaveFailed: false });
        useRemoteProjectStore.setState({ remoteAppCanvasState: { 'race-satellite': {
          canvases: [{ ...local, id: 'remote-race' }], activeCanvasId: 'remote-race', wireDefinitions: [],
        } } });
        useUIStore.setState({ activeHostId: 'race-satellite' });
      });
      const panel = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const read = storage.read.getMockImplementation()!;
      storage.read.mockImplementation(async (key) => { if (key === 'canvas-instances') await gate; return read(key); });
      try {
        act(() => { useUIStore.setState({ activeHostId: null }); });
        await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-instances'));
        act(() => { useUIStore.setState({ activeHostId: 'race-satellite' }); });
        await act(async () => { await Promise.resolve(); });
        await act(async () => { release(); await gate; });
        expect(store.getState().dataOrigin).toBe('remote');
        expect(store.getState().activeCanvasId).toBe('remote-race');
        expect(screen.queryByText('Loading canvas...')).toBeNull();
        expect(storage.write).not.toHaveBeenCalled();
      } finally {
        panel.unmount();
        act(() => { useUIStore.setState({ activeHostId: null }); });
      }
    });

    it('shows the recovery notice and keeps newer disk data when returning from remote', async () => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      act(() => { useUIStore.setState({ activeHostId: null }); store.setState({ autosaveFailed: false, unsavedRecoveryCopy: false }); });
      const panel = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(storage.read).toHaveBeenCalledWith('canvas-wires'));
      const write = storage.write.getMockImplementation()!;
      let failing = true;
      storage.write.mockImplementation(async (key, value) => { if (failing && key === 'canvas-instances-backup') throw new Error('disk full'); return write(key, value); });
      act(() => { store.getState().addView('agent', { x: 1, y: 2 }); });
      const local = store.getState();
      act(() => {
        useRemoteProjectStore.setState({ remoteAppCanvasState: { 'recovery-satellite': {
          canvases: [{ ...local.canvases[0], id: 'remote-recovery', views: [] }], activeCanvasId: 'remote-recovery', wireDefinitions: [],
        } } });
        useUIStore.setState({ activeHostId: 'recovery-satellite' });
      });
      try {
        await waitFor(() => expect(store.getState().dataOrigin).toBe('remote'));
        const newer = [{ ...local.canvases[0], views: [{ ...local.views[0], id: 'newer-on-disk' }] }];
        storage.files.set('canvas-instances', newer);
        storage.files.set('canvas-instances-backup', newer);
        failing = false;
        act(() => { useUIStore.setState({ activeHostId: null }); });
        expect(await screen.findByText('Your unsaved canvas changes were kept as a recovery copy.')).toBeTruthy();
        expect(store.getState().views.map((v) => v.id)).toEqual(['newer-on-disk']);
        expect(screen.queryByText('Canvas changes not saved')).toBeNull();
        expect(screen.queryByText(/canvas-unsaved-copy-/)).toBeNull();
        const copies = [...storage.files.keys()].filter((key) => key.startsWith('canvas-unsaved-copy-'));
        expect(copies).toHaveLength(1);
        expect(storage.files.get(copies[0])).toEqual(expect.objectContaining({ version: 1, canvases: local.canvases }));
        expect(storage.files.get('canvas-instances')).toBe(newer);
      } finally {
        panel.unmount();
      }
    });

    it('keeps failed local project edits in their own store while visiting a satellite project', async () => {
      const { api, store, storage, mountAndLoad } = setup('project-remote-flush');
      const panel = await mountAndLoad();
      let failing = true;
      const write = storage.write.getMockImplementation()!;
      storage.write.mockImplementation(async (key, value) => {
        if (failing && key === 'canvas-instances-backup') throw new Error('disk full');
        return write(key, value);
      });
      act(() => { store.getState().addView('agent', { x: 11, y: 22 }); });
      const edits = store.getState().canvases;
      const projectId = 'remote||sat-project-flush||project';
      const remoteStore = canvasModule.getProjectCanvasStore(projectId);
      act(() => {
        useRemoteProjectStore.setState({ remoteCanvasState: { [projectId]: {
          canvases: [{ ...edits[0], id: 'remote-project-board', views: [] }],
          activeCanvasId: 'remote-project-board', wireDefinitions: [],
        } } });
      });
      const remoteApi = createMockAPI({
        context: { mode: 'project', projectId, projectPath: '/remote/project' },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      try {
        panel.rerender(React.createElement(canvasModule.MainPanel, { api: remoteApi }));
        await waitFor(() => expect(remoteStore.getState().dataOrigin).toBe('remote'));
        expect(remoteStore.getState().remoteSource?.hostId).toBe('sat-project-flush');
        expect(remoteStore.getState().remoteSource?.snapshot).toBe(useRemoteProjectStore.getState().remoteCanvasState[projectId]);
        await waitFor(() => expect(store.getState().autosaveFailed).toBe(true));
        panel.rerender(React.createElement(canvasModule.MainPanel, { api }));
        expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
        expect(store.getState().canvases).toBe(edits);
        failing = false;
        fireEvent.click(screen.getByText('Retry'));
        await waitFor(() => expect(screen.queryByText('Canvas changes not saved')).toBeNull());
        for (const [, value] of storage.write.mock.calls) expect(JSON.stringify(value)).not.toContain('remote-project-board');
      } finally {
        panel.unmount();
      }
    });

    it.each(['canvas-wires', 'canvas-zone-wires'])(
      'shows not-saved status and retains pending edits after an unreadable %s load', async (key) => {
        const storage = memoryStorage();
        const read = storage.read.getMockImplementation()!;
        storage.read.mockImplementation(async (k) => {
          if (k === key) throw new Error('wire read failed');
          return read(k);
        });
        const { store, mount, mountAndLoad } = setup(`unreadable-${key}`, storage);
        const panel = await mountAndLoad();
        await waitFor(() => expect(store.getState().wiresLoaded).toBe(true));
        act(() => {
          if (key === 'canvas-wires') {
            store.getState().addWireDefinition({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'B' });
          } else {
            store.getState().addZoneWireDefinition({ sourceZoneId: 'z', targetId: 'a', targetType: 'agent' });
          }
        });
        const edits = store.getState();
        expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
        expect(storage.write.mock.calls.some(([k]) => k === key)).toBe(false);
        panel.unmount();
        const remount = mount();
        try {
          expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
          expect(store.getState().wireDefinitions).toBe(edits.wireDefinitions);
          expect(store.getState().zoneWireDefinitions).toBe(edits.zoneWireDefinitions);
          fireEvent.click(screen.getByText('Retry'));
          await waitFor(() => expect(store.getState().autosaveFailed).toBe(true));
          expect(storage.write.mock.calls.some(([k]) => k === key)).toBe(false);
          expect(storage.delete).not.toHaveBeenCalled();
        } finally {
          remount.unmount();
        }
      },
    );

    it('waits for the other writer after a failed save before allowing remount hydration', async () => {
      const { store, storage, mount, mountAndLoad } = setup('autosave-failure-inflight');
      const first = await mountAndLoad();
      await store.getState().saveCanvas(storage);
      act(() => { store.getState().addView('agent', { x: 100, y: 200 }); });
      const edits = store.getState().canvases;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = storage.write.getMockImplementation()!;
      storage.write.mockImplementation(async (key, value) => {
        if (key === 'canvas-instances-backup') throw new Error('disk full');
        if (key === 'canvas-wires') await gate;
        return write(key, value);
      });
      first.unmount();
      const reads = storage.read.mock.calls.length;
      const second = mount();
      await act(async () => { await Promise.resolve(); });
      expect(storage.read.mock.calls.length).toBe(reads);
      await act(async () => { release(); await gate; });
      expect(await screen.findByText('Canvas changes not saved')).toBeTruthy();
      expect(store.getState().canvases).toBe(edits);
      expect(storage.read.mock.calls.length).toBe(reads);
      second.unmount();
    });

    it('does not surface an older save failure after a newer save succeeded', async () => {
      const { store, mountAndLoad } = setup('autosave-stale-failure');
      const view = await mountAndLoad();
      let rejectOlder!: (error: Error) => void;
      const older = new Promise<void>((_resolve, reject) => { rejectOlder = reject; });
      const original = { saveCanvas: store.getState().saveCanvas, saveWires: store.getState().saveWires };
      const saveCanvas = vi.fn().mockImplementationOnce(() => older).mockResolvedValue(undefined);
      const saveWires = vi.fn().mockResolvedValue(undefined);
      act(() => { store.setState({ saveCanvas, saveWires }); });
      try {
        act(() => { store.getState().addView('agent', { x: 100, y: 200 }); });
        await waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1));
        act(() => { store.getState().addView('agent', { x: 300, y: 400 }); });
        await waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(2));
        await act(async () => { rejectOlder(new Error('older write failed')); });
        expect(store.getState().autosaveFailed).toBe(false);
        expect(screen.queryByText('Canvas changes not saved')).toBeNull();
      } finally {
        act(() => { store.setState(original); });
        view.unmount();
      }
    });

    const placedFor = (store: ReturnType<typeof canvasModule.getProjectCanvasStore>, agentId: string) =>
      store.getState().canvases.flatMap((c) => c.views.map((v) => ({ canvasId: c.id, view: v })))
        .find(({ view }) => (view as { agentId?: string }).agentId === agentId);

    async function addParent(store: ReturnType<typeof canvasModule.getProjectCanvasStore>, storage: ReturnType<typeof memoryStorage>) {
      let parentId = '';
      act(() => { parentId = store.getState().addView('agent', { x: 100, y: 100 }); });
      await store.getState().saveCanvas(storage);
      return store.getState().views.find((v) => v.id === parentId)!;
    }

    it('places a card queued while the canvas was unmounted, after it reloads', async () => {
      const { store, storage, mountAndLoad } = setup('proj-card-queue-reload');
      const first = await mountAndLoad();
      const parent = await addParent(store, storage);
      first.unmount();

      queueAgentCard(store, { canvasId: store.getState().activeCanvasId, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-made-on-page' });

      await mountAndLoad();
      await waitFor(() => expect(placedFor(store, 'agent-made-on-page')).toBeDefined());
      expect(placedFor(store, 'agent-made-on-page')!.view.position.x).toBeGreaterThanOrEqual(parent.position.x + parent.size.width);
      expect(store.getState().views.find((v) => v.id === parent.id)).toBeDefined();
    });

    it('keeps a placed card when the canvas unmounts again right away (before the autosave debounce)', async () => {
      const { store, storage, mount, mountAndLoad } = setup('proj-card-queue-fast-unmount');
      const first = await mountAndLoad();
      const parent = await addParent(store, storage);
      first.unmount();

      queueAgentCard(store, { canvasId: store.getState().activeCanvasId, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-1' });
      // Hold the clock so the autosave debounce cannot fire before the unmount.
      vi.useFakeTimers();
      try {
        const second = mount();
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(placedFor(store, 'agent-1')).toBeDefined();
        // New agent again straight away: the page replaces the pane well inside 500 ms.
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        second.unmount();
      } finally {
        vi.useRealTimers();
      }

      await mountAndLoad();
      expect(placedFor(store, 'agent-1')).toBeDefined();
    });

    it('keeps a moved card when the canvas unmounts before the autosave debounce', async () => {
      const { store, storage, mountAndLoad } = setup('proj-card-queue-fast-move');
      const first = await mountAndLoad();
      const parent = await addParent(store, storage);
      act(() => { store.getState().moveView(parent.id, { x: 700, y: 400 }); });
      first.unmount();

      await mountAndLoad();
      expect(store.getState().views.find((v) => v.id === parent.id)?.position).toEqual({ x: 700, y: 400 });
    });

    it('puts the card on the parent\'s canvas, not the canvas that is active when the agent is made', async () => {
      const { store, storage, mountAndLoad } = setup('proj-card-queue-other-canvas');
      const first = await mountAndLoad();
      const parent = await addParent(store, storage);
      const parentCanvas = store.getState().activeCanvasId;
      queueAgentCard(store, { canvasId: parentCanvas, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-elsewhere' });
      // Queued while the parent's canvas is active, so it's placed there at once.
      await waitFor(() => expect(placedFor(store, 'agent-elsewhere')?.canvasId).toBe(parentCanvas));

      // Now queue one while another canvas is active: it waits for the parent's canvas.
      let otherCanvas = '';
      act(() => { otherCanvas = store.getState().addCanvas(); store.getState().setActiveCanvas(otherCanvas); });
      queueAgentCard(store, { canvasId: parentCanvas, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-later' });
      await act(async () => { await Promise.resolve(); });
      expect(placedFor(store, 'agent-later')).toBeUndefined();

      act(() => { store.getState().setActiveCanvas(parentCanvas); });
      await waitFor(() => expect(placedFor(store, 'agent-later')?.canvasId).toBe(parentCanvas));
      first.unmount();
    });

    it('focuses the agent\'s existing card instead of placing a second one (#2415)', async () => {
      const { store, storage, mountAndLoad } = setup('proj-card-queue-duplicate');
      const view = await mountAndLoad();
      const parent = await addParent(store, storage);
      let existingId = '';
      act(() => {
        existingId = store.getState().addView('agent', { x: 900, y: 100 });
        store.getState().updateView(existingId, { agentId: 'agent-on-canvas' } as Record<string, unknown>);
      });

      queueAgentCard(store, { canvasId: store.getState().activeCanvasId, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-on-canvas' });
      await act(async () => { await Promise.resolve(); });

      const cards = store.getState().views.filter((v) => (v as { agentId?: string }).agentId === 'agent-on-canvas');
      expect(cards.map((v) => v.id)).toEqual([existingId]);
      view.unmount();
    });

    it('picking an agent that already has a card focuses that card and closes the picker (#2415)', async () => {
      const storage = memoryStorage();
      const api = createMockAPI({
        context: { mode: 'project', projectId: 'proj-picker-duplicate', projectPath: '/tmp/proj-picker-duplicate' },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const agent = { id: 'agent-on-canvas', name: 'on-canvas', kind: 'durable', status: 'sleeping', projectId: 'proj-picker-duplicate' };
      api.agents.list = () => [agent] as unknown as ReturnType<typeof api.agents.list>;
      const store = canvasModule.getProjectCanvasStore('proj-picker-duplicate');
      const view = render(React.createElement(canvasModule.MainPanel, { api }));
      await waitFor(() => expect(store.getState().loaded).toBe(true));

      let existingId = '';
      let pickerId = '';
      act(() => {
        existingId = store.getState().addView('agent', { x: 900, y: 100 });
        store.getState().updateView(existingId, { agentId: agent.id } as Record<string, unknown>);
        pickerId = store.getState().addView('agent', { x: 100, y: 100 });
      });

      fireEvent.click(await screen.findByTestId(`canvas-agent-pick-${agent.id}`));

      await waitFor(() => expect(store.getState().views.find((v) => v.id === pickerId)).toBeUndefined());
      const cards = store.getState().views.filter((v) => (v as { agentId?: string }).agentId === agent.id);
      expect(cards.map((v) => v.id)).toEqual([existingId]);
      view.unmount();
    });

    it('keeps cards queued through a failed load and places them once the canvas loads', async () => {
      const storage = memoryStorage();
      const { store, mount, mountAndLoad } = setup('proj-card-queue-load-error', storage);
      const first = await mountAndLoad();
      const parent = await addParent(store, storage);
      first.unmount();

      queueAgentCard(store, { canvasId: store.getState().activeCanvasId, parentViewId: parent.id, fallback: { position: parent.position, size: parent.size }, agentId: 'agent-after-error' });

      storage.fail.value = true;
      const failed = mount();
      expect(await screen.findByTestId('canvas-load-error', {}, { timeout: 3000 })).toBeTruthy();
      expect(placedFor(store, 'agent-after-error')).toBeUndefined();
      failed.unmount();

      storage.fail.value = false;
      await mountAndLoad();
      await waitFor(() => expect(placedFor(store, 'agent-after-error')).toBeDefined());
    });

    it('reads after a save the previous mount flushed is written, not before', async () => {
      const storage = memoryStorage();
      const { store, mountAndLoad } = setup('proj-card-queue-inflight', storage);
      const first = await mountAndLoad();

      // Writes hang until released, like a slow disk.
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const write = storage.write.getMockImplementation()!;
      storage.write.mockImplementation(async (key: string, value: unknown) => { await gate; return write(key, value); });

      let cardId = '';
      act(() => { cardId = store.getState().addView('agent', { x: 300, y: 300 }); });
      first.unmount(); // flushes the pending save, which is now stuck writing

      const readsBefore = storage.read.mock.calls.filter(([k]) => k === 'canvas-instances').length;
      const timers = await import('node:timers/promises');
      const second = await act(async () => render(React.createElement(canvasModule.MainPanel, { api: setup('proj-card-queue-inflight', storage).api })));
      try {
        // One event-loop turn lets any read the remount has queued run.
        await act(async () => { await timers.setImmediate(); });
        // The remount hasn't read the canvas while the save is still writing.
        expect(storage.read.mock.calls.filter(([k]) => k === 'canvas-instances').length).toBe(readsBefore);
      } finally {
        release();
      }

      await waitFor(() => expect(storage.read.mock.calls.filter(([k]) => k === 'canvas-instances').length).toBeGreaterThan(readsBefore));
      await waitFor(() => expect(store.getState().views.find((v) => v.id === cardId)).toBeDefined());
      second.unmount();
    });

    it('places the card on the parent\'s canvas end to end, from the picker\'s New agent', async () => {
      const projectId = 'proj-card-queue-e2e';
      const storage = memoryStorage();
      const agents: Array<{ id: string; name: string; kind: string; status: string; projectId: string; color: string }> = [];
      const api = createMockAPI({
        context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` },
        storage: { project: storage, projectLocal: storage, global: storage },
        projects: { list: () => [{ id: projectId, name: 'E2E', path: `/tmp/${projectId}` }], getActive: () => null },
      } as never);
      (api.agents as unknown as { list: () => unknown[] }).list = () => agents;
      const store = canvasModule.getProjectCanvasStore(projectId);
      const mountAndLoad = async () => {
        const view = render(React.createElement(canvasModule.MainPanel, { api }));
        await waitFor(() => expect(store.getState().loaded).toBe(true));
        return view;
      };

      const first = await mountAndLoad();
      let parentId = '';
      act(() => { parentId = store.getState().addView('agent', { x: 100, y: 100 }); });
      const parentCanvas = store.getState().activeCanvasId;

      openNewAgentPage.mockReturnValue(true);
      fireEvent.click(await screen.findByTestId('canvas-create-agent'));
      openNewAgentPage.mockReturnValue(false);
      expect(openNewAgentPage).toHaveBeenCalledWith('durable', projectId, expect.objectContaining({ stayInView: true }));
      const { onCreated } = openNewAgentPage.mock.calls.at(-1)![2] as { onCreated: (id: string) => void };

      // The page replaces the pane; meanwhile the user switches to another canvas.
      first.unmount();
      let otherCanvas = '';
      act(() => { otherCanvas = store.getState().addCanvas(); store.getState().setActiveCanvas(otherCanvas); });
      agents.push({ id: 'agent-e2e', name: 'gallant-swift', kind: 'durable', status: 'sleeping', projectId, color: 'emerald' });
      onCreated('agent-e2e');

      const takeCards = vi.spyOn(agentCardQueue, 'takeAgentCards');
      const second = await mountAndLoad();
      const findCard = () => store.getState().canvases.flatMap((c) => c.views.map((v) => ({ canvasId: c.id, view: v })))
        .find(({ view }) => (view as { agentId?: string }).agentId === 'agent-e2e');
      // The reloaded canvas has checked the queue with the other canvas active.
      await waitFor(() => expect(takeCards).toHaveBeenCalledWith(store, otherCanvas, expect.any(Array)));
      expect(findCard()).toBeUndefined(); // not on the canvas that happens to be active

      act(() => { store.getState().setActiveCanvas(parentCanvas); });
      await waitFor(() => expect(findCard()?.canvasId).toBe(parentCanvas));
      const parent = store.getState().views.find((v) => v.id === parentId)!;
      expect(findCard()!.view.position.x).toBeGreaterThanOrEqual(parent.position.x + parent.size.width);
      expect(findCard()!.view.displayName).toBe('gallant-swift');
      second.unmount();
    });
  });

  // #2076 review: the app canvas store is shared by the local and remote
  // (satellite) views. Switching to a remote host must never write the
  // satellite's canvas into this machine's storage.
  it('does not write a satellite canvas into local storage when switching to a remote host', async () => {
    const files = new Map<string, unknown>();
    const storage = {
      read: vi.fn(async (key: string) => files.get(key)),
      write: vi.fn(async (key: string, value: unknown) => { files.set(key, value); }),
      delete: vi.fn(async (key: string) => { files.delete(key); }),
      list: vi.fn(async () => [...files.keys()]),
    };
    const api = createMockAPI({
      context: { mode: 'app', projectId: undefined, projectPath: undefined },
      storage: { project: storage, projectLocal: storage, global: storage },
    });
    const store = canvasModule.useAppCanvasStore;
    useUIStore.setState({ activeHostId: null });
    useRemoteProjectStore.setState({ remoteAppCanvasState: {} });

    const view = render(React.createElement(canvasModule.MainPanel, { api }));
    await waitFor(() => expect(storage.read.mock.calls.some(([k]) => k === 'canvas-wires')).toBe(true));
    await waitFor(() => expect(store.getState().loaded).toBe(true));
    // Local canvas on disk, then a local change whose save is still pending.
    await act(async () => { store.getState().addView('agent', { x: 0, y: 0 }); await store.getState().saveCanvas(storage); });
    // Hold the clock so this change's debounced save is still pending at the switch.
    vi.useFakeTimers();
    try {
      act(() => { store.getState().addView('agent', { x: 600, y: 0 }); });

      act(() => {
        useRemoteProjectStore.setState({
          remoteAppCanvasState: {
            'sat-1': {
              canvases: [{ id: 'REMOTE-CANVAS', name: 'Remote', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0 }],
              activeCanvasId: 'REMOTE-CANVAS',
            },
          },
        });
        useUIStore.setState({ activeHostId: 'sat-1' });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(store.getState().activeCanvasId).toBe('REMOTE-CANVAS');
      expect(store.getState().remoteSource?.hostId).toBe('sat-1');
      expect(store.getState().remoteSource?.snapshot).toBe(useRemoteProjectStore.getState().remoteAppCanvasState['sat-1']);
      // Past the autosave debounce, then away from the canvas (which flushes).
      await act(async () => { await vi.advanceTimersByTimeAsync(650); });
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    } finally {
      vi.useRealTimers();
    }

    for (const key of ['canvas-instances', 'canvas-instances-backup', 'canvas-active-id']) {
      expect(JSON.stringify(files.get(key) ?? null)).not.toContain('REMOTE-CANVAS');
    }
    useUIStore.setState({ activeHostId: null });
    useRemoteProjectStore.setState({ remoteAppCanvasState: {} });
  });

  // #2076 re-verification: switching between local and a remote host must
  // keep local edits and never write anything of the satellite's locally.
  describe('switching the app canvas between local and a remote host', () => {
    const REMOTE = {
      canvases: [{ id: 'REMOTE-CANVAS', name: 'Remote', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0 }],
      activeCanvasId: 'REMOTE-CANVAS',
      wireDefinitions: [{ agentId: 'REMOTE-AGENT', targetId: 'remote-target', targetKind: 'agent', label: 'Remote wire' }],
      zoneWireDefinitions: [{ id: 'REMOTE-ZONE-WIRE', sourceZoneId: 'z', targetId: 't', targetType: 'agent' }],
    };
    const sleep = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

    function appSetup() {
      const files = new Map<string, unknown>();
      const slow = new Map<string, number>();
      const storage = {
        read: vi.fn(async (key: string) => {
          const ms = slow.get(key);
          if (ms) await new Promise((r) => setTimeout(r, ms));
          return files.get(key);
        }),
        write: vi.fn(async (key: string, value: unknown) => { files.set(key, value); }),
        delete: vi.fn(async (key: string) => { files.delete(key); }),
        list: vi.fn(async () => [...files.keys()]),
      };
      const api = createMockAPI({
        context: { mode: 'app', projectId: undefined, projectPath: undefined },
        storage: { project: storage, projectLocal: storage, global: storage },
      });
      const store = canvasModule.useAppCanvasStore;
      const wireReads = () => storage.read.mock.calls.filter(([k]) => k === 'canvas-wires').length;
      const nothingRemoteSaved = () => {
        const saved = JSON.stringify([...files.entries()]);
        expect(saved).not.toContain('REMOTE-CANVAS');
        expect(saved).not.toContain('REMOTE-AGENT');
        expect(saved).not.toContain('REMOTE-ZONE-WIRE');
      };
      const goRemote = () => act(() => {
        useRemoteProjectStore.setState({ remoteAppCanvasState: { 'sat-1': REMOTE } });
        useUIStore.setState({ activeHostId: 'sat-1' });
      });
      const goLocal = () => act(() => { useUIStore.setState({ activeHostId: null }); });
      return { files, slow, storage, api, store, wireReads, nothingRemoteSaved, goRemote, goLocal };
    }

    async function mountLocal(env: ReturnType<typeof appSetup>) {
      useUIStore.setState({ activeHostId: null });
      useRemoteProjectStore.setState({ remoteAppCanvasState: {} });
      const before = env.wireReads();
      const view = render(React.createElement(canvasModule.MainPanel, { api: env.api }));
      await waitFor(() => expect(env.wireReads()).toBeGreaterThan(before));
      await waitFor(() => expect(env.store.getState().loaded).toBe(true));
      // A local canvas on disk.
      await act(async () => { env.store.getState().addView('agent', { x: 0, y: 0 }); await env.store.getState().saveCanvas(env.storage); });
      return view;
    }

    afterEach(() => {
      useUIStore.setState({ activeHostId: null });
      useRemoteProjectStore.setState({ remoteAppCanvasState: {} });
    });

    it('keeps a local edit made just before switching to a remote host', async () => {
      const env = appSetup();
      const view = await mountLocal(env);
      let editId = '';
      act(() => { editId = env.store.getState().addView('agent', { x: 900, y: 0 }); });
      env.goRemote(); // well inside the 500 ms autosave debounce
      await waitFor(() => expect(env.store.getState().activeCanvasId).toBe('REMOTE-CANVAS'));
      await sleep(650);
      view.unmount();
      await sleep(20);

      expect(JSON.stringify(env.files.get('canvas-instances'))).toContain(editId);
      env.nothingRemoteSaved();
    });

    it('keeps a local edit made just before switching to a host whose canvas has not loaded yet', async () => {
      const env = appSetup();
      const view = await mountLocal(env);
      let editId = '';
      act(() => { editId = env.store.getState().addView('agent', { x: 900, y: 0 }); });
      // A host with no canvas state yet: the load effect has nothing to hydrate.
      act(() => { useUIStore.setState({ activeHostId: 'sat-not-loaded' }); });
      await sleep(650);
      view.unmount();
      await sleep(20);

      expect(JSON.stringify(env.files.get('canvas-instances'))).toContain(editId);
      env.nothingRemoteSaved();
    });

    it('writes nothing remote while a slow local load runs on the switch back', async () => {
      const env = appSetup();
      const view = await mountLocal(env);
      env.goRemote();
      await waitFor(() => expect(env.store.getState().activeCanvasId).toBe('REMOTE-CANVAS'));

      // Back to local, with a load slower than the autosave debounce.
      env.slow.set('canvas-active-id', 800);
      env.goLocal();
      await sleep(1000); // the switch-back autosave fires mid-load
      env.nothingRemoteSaved();
      await waitFor(() => expect(env.store.getState().activeCanvasId).not.toBe('REMOTE-CANVAS'), { timeout: 3000 });
      await sleep(650);
      view.unmount();
      await sleep(20);
      env.nothingRemoteSaved();
    });

    it.each([false, true])('does not keep satellite wires on returning local with failed-save status %s', async (failed) => {
      const env = appSetup();
      env.files.set('canvas-wires', []);
      const view = await mountLocal(env);
      env.goRemote();
      await waitFor(() => expect(env.store.getState().wireDefinitions.some((w) => w.agentId === 'REMOTE-AGENT')).toBe(true));

      act(() => { env.store.setState({ autosaveFailed: failed }); });
      const before = env.wireReads();
      env.goLocal();
      await waitFor(() => expect(env.wireReads()).toBeGreaterThan(before));
      await waitFor(() => expect(env.store.getState().wireDefinitions.some((w) => w.agentId === 'REMOTE-AGENT')).toBe(false));
      await sleep(650);
      view.unmount();
      await sleep(20);
      env.nothingRemoteSaved();
    });
  });
});
