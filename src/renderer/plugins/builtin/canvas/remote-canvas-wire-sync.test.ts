/**
 * Tests for remote canvas wire definition sync and agent card pending state.
 *
 * Covers:
 * - Wire definitions included in broadcast snapshots
 * - Wire definitions hydrated from remote state
 * - Wire definition ID namespacing on the controller
 * - Agent card "connecting" state when agent not yet in store
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { broadcastCanvasState } from './canvas-sync';
import { createCanvasStore } from './canvas-store';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { initAnnexClientListener, useAnnexClientStore } from '../../../stores/annexClientStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';

describe('remote canvas wire sync', () => {
  let store: ReturnType<typeof createCanvasStore>;
  let broadcastSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    store = createCanvasStore();
    broadcastSpy = vi.fn();
    window.clubhouse.window.broadcastCanvasState = broadcastSpy;
  });

  // ── broadcastCanvasState includes wireDefinitions ───────────────────

  describe('broadcastCanvasState wire definitions', () => {
    it('includes wireDefinitions in snapshot when wires exist', () => {
      const canvasId = store.getState().activeCanvasId;

      // Add a wire definition
      store.getState().addWireDefinition({
        agentId: 'agent-1',
        targetId: 'agent-2',
        targetKind: 'agent',
        label: 'Test Wire',
        agentName: 'Alpha',
        targetName: 'Beta',
      } as McpBindingEntry);

      broadcastCanvasState(store, canvasId);

      const snapshot = broadcastSpy.mock.calls[0][0];
      expect(snapshot.wireDefinitions).toBeDefined();
      expect(snapshot.wireDefinitions).toHaveLength(1);
      expect(snapshot.wireDefinitions[0]).toEqual(expect.objectContaining({
        agentId: 'agent-1',
        targetId: 'agent-2',
        targetKind: 'agent',
        label: 'Test Wire',
        agentName: 'Alpha',
        targetName: 'Beta',
      }));
    });

    it('says there are no wires once they are read, and nothing about them before', () => {
      const canvasId = store.getState().activeCanvasId;
      broadcastCanvasState(store, canvasId);
      expect(broadcastSpy.mock.calls[0][0].wireDefinitions).toBeUndefined();

      store.setState({ wiresLoaded: true });
      broadcastCanvasState(store, canvasId);
      expect(broadcastSpy.mock.calls[1][0].wireDefinitions).toEqual([]);
    });

    it('includes instructions and disabledTools when present', () => {
      const canvasId = store.getState().activeCanvasId;

      store.getState().addWireDefinition({
        agentId: 'agent-1',
        targetId: 'browser-1',
        targetKind: 'browser',
        label: 'Browse',
        instructions: { system: 'Be helpful' },
        disabledTools: ['screenshot'],
      } as McpBindingEntry);

      broadcastCanvasState(store, canvasId);

      const wire = broadcastSpy.mock.calls[0][0].wireDefinitions[0];
      expect(wire.instructions).toEqual({ system: 'Be helpful' });
      expect(wire.disabledTools).toEqual(['screenshot']);
    });

    it('omits empty instructions and disabledTools', () => {
      const canvasId = store.getState().activeCanvasId;

      store.getState().addWireDefinition({
        agentId: 'agent-1',
        targetId: 'agent-2',
        targetKind: 'agent',
        label: 'Wire',
        disabledTools: [],
      } as McpBindingEntry);

      broadcastCanvasState(store, canvasId);

      const wire = broadcastSpy.mock.calls[0][0].wireDefinitions[0];
      expect(wire.instructions).toBeUndefined();
      expect(wire.disabledTools).toBeUndefined();
    });
  });

  // ── hydrateFromRemote restores wireDefinitions ──────────────────────

  describe('hydrateFromRemote with wireDefinitions', () => {
    it('restores wire definitions from remote state', () => {
      const canvasId = 'remote-canvas-1';
      const wireDefinitions = [
        {
          agentId: 'remote||sat-1||agent-1',
          targetId: 'remote||sat-1||agent-2',
          targetKind: 'agent',
          label: 'Test Wire',
          agentName: 'Alpha',
          targetName: 'Beta',
        },
      ];

      store.getState().hydrateFromRemote(
        [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }],
        canvasId,
        wireDefinitions,
      );

      expect(store.getState().wireDefinitions).toHaveLength(1);
      expect(store.getState().wireDefinitions[0].agentId).toBe('remote||sat-1||agent-1');
      expect(store.getState().wireDefinitions[0].targetId).toBe('remote||sat-1||agent-2');
    });

    it('does not overwrite wires when remote state has no wireDefinitions', () => {
      // Pre-populate wires
      store.getState().addWireDefinition({
        agentId: 'existing-agent',
        targetId: 'existing-target',
        targetKind: 'agent',
        label: 'Existing',
      } as McpBindingEntry);

      const canvasId = 'remote-canvas-1';
      store.getState().hydrateFromRemote(
        [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }],
        canvasId,
        undefined,
      );

      // Existing wires should remain
      expect(store.getState().wireDefinitions).toHaveLength(1);
      expect(store.getState().wireDefinitions[0].agentId).toBe('existing-agent');
    });

    it('removes wires when the remote computer says it has none', () => {
      // Pre-populate
      store.getState().addWireDefinition({
        agentId: 'existing',
        targetId: 'target',
        targetKind: 'agent',
        label: 'Wire',
      } as McpBindingEntry);

      const canvasId = 'remote-canvas-1';
      store.getState().hydrateFromRemote(
        [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }],
        canvasId,
        [],
      );

      expect(store.getState().wireDefinitions).toEqual([]);
    });

    it('replaces wire definitions on subsequent hydrations with new wires', () => {
      const canvasId = 'remote-canvas-1';

      // First hydration with one wire
      store.getState().hydrateFromRemote(
        [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }],
        canvasId,
        [{ agentId: 'a1', targetId: 't1', targetKind: 'agent', label: 'Wire 1' }],
      );

      expect(store.getState().wireDefinitions).toHaveLength(1);

      // Second hydration with two wires
      store.getState().hydrateFromRemote(
        [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }],
        canvasId,
        [
          { agentId: 'a1', targetId: 't1', targetKind: 'agent', label: 'Wire 1' },
          { agentId: 'a2', targetId: 't2', targetKind: 'agent', label: 'Wire 2' },
        ],
      );

      expect(store.getState().wireDefinitions).toHaveLength(2);
    });

    it('takes binding wires, zone wires and host provenance from their own arguments, and resets omitted provenance', () => {
      const canvasId = 'remote-canvas-1';
      const canvases = [{ id: canvasId, name: 'Tab 1', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null }];
      const wires = [{ agentId: 'a1', targetId: 't1', targetKind: 'agent', label: 'Wire 1' }];
      const zoneWires = [{ id: 'zw_1', sourceZoneId: 'z1', targetId: 'a2', targetType: 'agent' }];
      const snapshot = { canvases };

      store.getState().hydrateFromRemote(canvases, canvasId, wires, zoneWires, { hostId: 'sat-1', snapshot });

      expect(store.getState().wireDefinitions).toEqual(wires);
      expect(store.getState().zoneWireDefinitions).toEqual(zoneWires);
      expect(store.getState().remoteSource?.hostId).toBe('sat-1');
      expect(store.getState().remoteSource?.snapshot).toBe(snapshot);

      store.getState().hydrateFromRemote(canvases, canvasId, wires, zoneWires);

      expect(store.getState().remoteSource).toBeNull();
    });
  });

  // ── Controller-side canvas:state namespacing (real annexClientStore) ─

  describe('canvas:state namespacing via annexClientStore', () => {
    let receive: (event: { satelliteId: string; type: string; payload: unknown }) => void;
    let cleanup: (() => void) | null = null;

    beforeEach(() => {
      Object.assign(window.clubhouse.annexClient, {
        getSatellites: vi.fn(async () => []),
        onSatellitesChanged: vi.fn(() => vi.fn()),
        onDiscoveredChanged: vi.fn(() => vi.fn()),
        onSatelliteEvent: vi.fn((cb: typeof receive) => {
          receive = cb;
          return vi.fn();
        }),
      });
      useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
      useRemoteProjectStore.setState({ remoteCanvasState: {}, remoteAppCanvasState: {} });
      cleanup = initAnnexClientListener();
    });

    afterEach(() => {
      cleanup?.();
      cleanup = null;
      useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
      useRemoteProjectStore.setState({ remoteCanvasState: {}, remoteAppCanvasState: {} });
    });

    function emitCanvasState(
      satelliteId: string,
      projectId: string,
      state: {
        views?: unknown[];
        wireDefinitions?: Array<{ agentId: string; targetId: string; targetKind: string; label: string }>;
        zoneWireDefinitions?: Array<{ id: string; sourceZoneId: string; targetId: string; targetType: string }>;
      },
    ) {
      vi.useFakeTimers();
      try {
        receive({
          satelliteId,
          type: 'canvas:state',
          payload: {
            projectId,
            state: {
              canvasId: 'c1',
              name: 'Main',
              views: state.views ?? [],
              viewport: { panX: 0, panY: 0, zoom: 1 },
              nextZIndex: 1,
              zoomedViewId: null,
              wireDefinitions: state.wireDefinitions,
              zoneWireDefinitions: state.zoneWireDefinitions,
            },
          },
        });
        vi.runOnlyPendingTimers();
      } finally {
        vi.useRealTimers();
      }
      return useRemoteProjectStore.getState().remoteCanvasState[`remote||${satelliteId}||${projectId}`];
    }

    it('namespaces view agentId, projectId, and metadata without double-namespacing', () => {
      const committed = emitCanvasState('sat-1', 'proj-1', {
        views: [
          {
            id: 'cv_1',
            type: 'agent',
            agentId: 'durable_foo',
            projectId: 'proj-123',
            metadata: { agentId: 'durable_foo', projectId: 'proj-123', agentName: 'Test' },
          },
          {
            id: 'cv_2',
            type: 'agent',
            agentId: 'remote||sat-1||already',
            projectId: 'remote||sat-1||proj-already',
          },
          {
            id: 'cv_3',
            type: 'agent',
            title: 'Empty',
          },
        ],
      });

      const views = (committed.canvases[0] as { views: Array<Record<string, unknown>> }).views;
      expect(views[0].agentId).toBe('remote||sat-1||durable_foo');
      expect(views[0].projectId).toBe('remote||sat-1||proj-123');
      expect(views[0].metadata).toEqual({
        agentId: 'remote||sat-1||durable_foo',
        projectId: 'remote||sat-1||proj-123',
        agentName: 'Test',
      });
      expect(views[1].agentId).toBe('remote||sat-1||already');
      expect(views[1].projectId).toBe('remote||sat-1||proj-already');
      expect(views[2].agentId).toBeUndefined();
      expect(views[2].projectId).toBeUndefined();
    });

    it('namespaces wire definition agent and group IDs without double-namespacing, and leaves browser cards verbatim', () => {
      const committed = emitCanvasState('sat-abc', 'proj-1', {
        wireDefinitions: [
          { agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'Wire' },
          { agentId: 'remote||sat-abc||agent-1', targetId: 'browser-view-1', targetKind: 'browser', label: 'Browse' },
          { agentId: 'agent-2', targetId: 'gp-123', targetKind: 'group-project', label: 'Group' },
        ],
      });

      const wires = committed.wireDefinitions as Array<{ agentId: string; targetId: string }>;
      expect(wires[0]).toMatchObject({
        agentId: 'remote||sat-abc||agent-1',
        targetId: 'remote||sat-abc||agent-2',
      });
      expect(wires[1]).toMatchObject({
        agentId: 'remote||sat-abc||agent-1',
        targetId: 'browser-view-1',
      });
      expect(wires[2]).toMatchObject({
        agentId: 'remote||sat-abc||agent-2',
        targetId: 'remote||sat-abc||gp-123',
      });
    });

    it('namespaces zone wire agent and group-project targets but leaves zone/browser targets and sourceZoneId verbatim', () => {
      const committed = emitCanvasState('sat-1', 'proj-1', {
        zoneWireDefinitions: [
          { id: 'a', sourceZoneId: 'z1', targetId: 'agent-2', targetType: 'agent' },
          { id: 'b', sourceZoneId: 'z1', targetId: 'gp-1', targetType: 'group-project' },
          { id: 'c', sourceZoneId: 'z1', targetId: 'z2', targetType: 'zone' },
          { id: 'd', sourceZoneId: 'z1', targetId: 'browser-1', targetType: 'browser' },
        ],
      });

      const zoneWires = committed.zoneWireDefinitions as Array<{ sourceZoneId: string; targetId: string }>;
      expect(zoneWires[0].targetId).toBe('remote||sat-1||agent-2');
      expect(zoneWires[1].targetId).toBe('remote||sat-1||gp-1');
      expect(zoneWires[2].targetId).toBe('z2');
      expect(zoneWires[3].targetId).toBe('browser-1');
      expect(zoneWires.every((w) => w.sourceZoneId === 'z1')).toBe(true);
    });
  });

  // ── Zone wire sync (item 8: survive the annex round-trip) ───────────

  describe('broadcastCanvasState zone wire definitions', () => {
    it('includes zoneWireDefinitions in the snapshot when zone wires exist', () => {
      const canvasId = store.getState().activeCanvasId;
      store.getState().addZoneWireDefinition({ sourceZoneId: 'z1', targetId: 'agent-2', targetType: 'agent' });

      broadcastCanvasState(store, canvasId);

      const snapshot = broadcastSpy.mock.calls[0][0];
      expect(snapshot.zoneWireDefinitions).toHaveLength(1);
      expect(snapshot.zoneWireDefinitions[0]).toEqual(expect.objectContaining({
        sourceZoneId: 'z1', targetId: 'agent-2', targetType: 'agent',
      }));
    });

    it('says there are no zone wires once the canvas is read, and nothing about them before', () => {
      const canvasId = store.getState().activeCanvasId;
      store.setState({ loaded: false });
      broadcastCanvasState(store, canvasId);
      expect(broadcastSpy.mock.calls[0][0].zoneWireDefinitions).toBeUndefined();

      store.setState({ loaded: true });
      broadcastCanvasState(store, canvasId);
      expect(broadcastSpy.mock.calls[1][0].zoneWireDefinitions).toEqual([]);
    });
  });
});
