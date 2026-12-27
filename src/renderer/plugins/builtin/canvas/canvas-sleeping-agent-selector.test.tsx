import React from 'react';
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const wireSpy = vi.hoisted(() => ({
  allSets: [] as Array<ReadonlySet<string> | undefined>,
  memoRenders: 0,
}));

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: () => <div data-testid="agent-canvas-view-stub" />,
}));

vi.mock('./WireOverlay', () => {
  const MemoWireOverlay = React.memo(function MemoWireOverlay({
    sleepingAgentIds,
  }: {
    sleepingAgentIds?: ReadonlySet<string>;
  }) {
    wireSpy.memoRenders += 1;
    return <div data-testid="wire-overlay-stub" data-sleeping-count={sleepingAgentIds?.size ?? 0} />;
  });
  return {
    WireOverlay: (props: { sleepingAgentIds?: ReadonlySet<string> }) => {
      wireSpy.allSets.push(props.sleepingAgentIds);
      return <MemoWireOverlay {...props} />;
    },
  };
});

import { CanvasWorkspace } from './CanvasWorkspace';
import type { CanvasView, Viewport } from './canvas-types';
import type { ZoneWireDefinition } from './zone-wire-store';
import type { PluginAPI } from '../../../../shared/plugin-types';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';

const EMPTY_VIEWS: CanvasView[] = [];
const EMPTY_ZONE_WIRES: ZoneWireDefinition[] = [];
const DEFAULT_VIEWPORT: Viewport = { panX: 0, panY: 0, zoom: 1 };

interface FakeAgent {
  id: string;
  name: string;
  status: string;
  kind: string;
  projectId: string;
}

function createAgentHarness(initialAgents: FakeAgent[]) {
  let agents = [...initialAgents];
  const listeners = new Set<() => void>();
  const disposeSpies: Array<ReturnType<typeof vi.fn>> = [];

  const api = {
    agents: {
      list: () => agents,
      getDetailedStatus: () => null,
      onAnyChange: (cb: () => void) => {
        listeners.add(cb);
        const dispose = vi.fn(() => {
          listeners.delete(cb);
        });
        disposeSpies.push(dispose);
        return { dispose };
      },
    },
    projects: { list: () => [] },
    context: { mode: 'project', projectId: 'p1' },
    widgets: {
      AgentAvatar: () => null,
      AgentTerminal: () => null,
      SleepingAgent: () => null,
    },
    settings: {
      get: () => undefined,
      getAll: () => ({}),
      set: () => {},
      onChange: () => ({ dispose: () => {} }),
    },
  } as unknown as PluginAPI;

  return {
    api,
    setAgents(next: FakeAgent[]) {
      agents = [...next];
    },
    fireChange() {
      for (const cb of [...listeners]) cb();
    },
    disposeSpies,
  };
}

function renderWorkspace(api: PluginAPI) {
  const noop = vi.fn();
  return render(
    <CanvasWorkspace
      views={EMPTY_VIEWS}
      viewport={DEFAULT_VIEWPORT}
      zoomedViewId={null}
      selectedViewId={null}
      selectedViewIds={[]}
      wireDefinitions={[]}
      zoneWireDefinitions={EMPTY_ZONE_WIRES}
      onAddWireDefinition={noop}
      onRemoveWireDefinition={noop}
      onUpdateWireDefinition={noop}
      api={api}
      onViewportChange={noop}
      onAddView={noop}
      onAddPluginView={noop}
      onRemoveView={noop}
      onMoveView={noop}
      onMoveViews={noop}
      onResizeView={noop}
      onFocusView={noop}
      onUpdateView={noop}
      onZoomView={noop}
      onSelectView={noop}
      onToggleSelectView={noop}
      onSetSelectedViewIds={noop}
      onClearSelection={noop}
      onRemoveZone={noop}
      onUpdateZoneTheme={noop}
      minimapAutoHide={false}
      onMinimapAutoHideChange={noop}
      elkAlgorithm="layered"
      elkDirection="RIGHT"
      layoutCenterId={null}
      onElkAlgorithmChange={noop}
      onElkDirectionChange={noop}
      onSetLayoutCenterId={noop}
    />,
  );
}

describe('CanvasWorkspace — granular sleeping-agent selector (PERF-1) & remote wake tracking', () => {
  beforeEach(() => {
    wireSpy.allSets = [];
    wireSpy.memoRenders = 0;
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });

  afterEach(() => {
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });

  it('initializes sleepingAgentIds on mount with sleeping and error agents only', () => {
    const harness = createAgentHarness([
      { id: 'a-sleep', name: 'Sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1' },
      { id: 'a-err', name: 'Broken', status: 'error', kind: 'durable', projectId: 'p1' },
      { id: 'a-run', name: 'Active', status: 'running', kind: 'durable', projectId: 'p1' },
      { id: 'a-new', name: 'Booting', status: 'creating', kind: 'durable', projectId: 'p1' },
    ]);

    renderWorkspace(harness.api);

    const initialSet = wireSpy.allSets.at(-1);
    expect(Array.from(initialSet ?? []).sort()).toEqual(['a-err', 'a-sleep']);
  });

  it('preserves sleepingAgentIds identity and avoids memoized WireOverlay re-render when sleeping/error set is unchanged', () => {
    const harness = createAgentHarness([
      { id: 'a-sleep', name: 'Sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1' },
      { id: 'a-run', name: 'Active', status: 'running', kind: 'durable', projectId: 'p1' },
    ]);

    renderWorkspace(harness.api);

    const initialSet = wireSpy.allSets.at(-1);
    const initialCalls = wireSpy.allSets.length;
    const initialMemoRenders = wireSpy.memoRenders;

    // Unrelated change: a new running agent appears while sleeping set stays identical
    harness.setAgents([
      { id: 'a-sleep', name: 'Sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1' },
      { id: 'a-run', name: 'Active', status: 'running', kind: 'durable', projectId: 'p1' },
      { id: 'a-run-2', name: 'Active 2', status: 'creating', kind: 'durable', projectId: 'p1' },
    ]);
    act(() => {
      harness.fireChange();
    });

    expect(wireSpy.allSets.length).toBe(initialCalls);
    expect(wireSpy.allSets.at(-1)).toBe(initialSet);
    expect(wireSpy.memoRenders).toBe(initialMemoRenders);
  });

  it('updates sleepingAgentIds and re-renders WireOverlay when local agents sleep, error, or wake', () => {
    const harness = createAgentHarness([
      { id: 'a-1', name: 'Alpha', status: 'running', kind: 'durable', projectId: 'p1' },
      { id: 'a-2', name: 'Beta', status: 'sleeping', kind: 'durable', projectId: 'p1' },
    ]);

    renderWorkspace(harness.api);
    const firstSet = wireSpy.allSets.at(-1);
    expect(Array.from(firstSet ?? [])).toEqual(['a-2']);

    // a-1 transitions to error -> added to sleepingAgentIds
    harness.setAgents([
      { id: 'a-1', name: 'Alpha', status: 'error', kind: 'durable', projectId: 'p1' },
      { id: 'a-2', name: 'Beta', status: 'sleeping', kind: 'durable', projectId: 'p1' },
    ]);
    act(() => {
      harness.fireChange();
    });
    const secondSet = wireSpy.allSets.at(-1);
    expect(secondSet).not.toBe(firstSet);
    expect(Array.from(secondSet ?? []).sort()).toEqual(['a-1', 'a-2']);

    // a-2 wakes up -> removed from sleepingAgentIds
    harness.setAgents([
      { id: 'a-1', name: 'Alpha', status: 'error', kind: 'durable', projectId: 'p1' },
      { id: 'a-2', name: 'Beta', status: 'running', kind: 'durable', projectId: 'p1' },
    ]);
    act(() => {
      harness.fireChange();
    });
    const thirdSet = wireSpy.allSets.at(-1);
    expect(thirdSet).not.toBe(secondSet);
    expect(Array.from(thirdSet ?? [])).toEqual(['a-1']);
  });

  it('tracks remote agents in sleepingAgentIds and re-renders WireOverlay when a remote agent wakes or errors', () => {
    const remoteSleepId = 'remote||sat-1||agent-r1';
    const remoteRunId = 'remote||sat-1||agent-r2';
    useRemoteProjectStore.setState({
      remoteAgents: {
        [remoteSleepId]: {
          id: remoteSleepId,
          projectId: 'remote||sat-1||p1',
          name: 'RemoteSleep',
          kind: 'durable',
          status: 'sleeping',
          color: 'indigo',
        },
        [remoteRunId]: {
          id: remoteRunId,
          projectId: 'remote||sat-1||p1',
          name: 'RemoteRun',
          kind: 'durable',
          status: 'running',
          color: 'emerald',
        },
      },
    });

    const harness = createAgentHarness([]);
    renderWorkspace(harness.api);

    expect(Array.from(wireSpy.allSets.at(-1) ?? [])).toEqual([remoteSleepId]);
    const rendersBeforeWake = wireSpy.memoRenders;

    act(() => {
      useRemoteProjectStore.setState(({ remoteAgents }) => ({
        remoteAgents: { ...remoteAgents, [remoteSleepId]: { ...remoteAgents[remoteSleepId], name: 'Renamed' } },
      }));
    });
    expect(wireSpy.memoRenders).toBe(rendersBeforeWake);

    // Remote agent wakes -> removed from sleepingAgentIds and WireOverlay re-renders
    act(() => {
      useRemoteProjectStore.setState({
        remoteAgents: {
          [remoteSleepId]: {
            id: remoteSleepId,
            projectId: 'remote||sat-1||p1',
            name: 'RemoteSleep',
            kind: 'durable',
            status: 'running',
            color: 'indigo',
          },
          [remoteRunId]: {
            id: remoteRunId,
            projectId: 'remote||sat-1||p1',
            name: 'RemoteRun',
            kind: 'durable',
            status: 'error',
            color: 'emerald',
          },
        },
      });
    });

    expect(wireSpy.memoRenders).toBeGreaterThan(rendersBeforeWake);
    expect(Array.from(wireSpy.allSets.at(-1) ?? [])).toEqual([remoteRunId]);
  });

  it('disposes the onAnyChange subscription on unmount', () => {
    const harness = createAgentHarness([]);
    const { unmount } = renderWorkspace(harness.api);
    expect(harness.disposeSpies.length).toBeGreaterThan(0);

    unmount();
    for (const dispose of harness.disposeSpies) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });
});
