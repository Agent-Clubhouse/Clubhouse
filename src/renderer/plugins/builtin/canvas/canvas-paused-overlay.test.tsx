import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: () => <div data-testid="agent-canvas-view-stub" />,
}));

import { CanvasWorkspace } from './CanvasWorkspace';
import { CanvasViewComponent } from './CanvasView';
import { CANVAS_Z } from './canvas-chrome';
import type { AgentCanvasView, CanvasView, Viewport } from './canvas-types';
import type { PluginAPI } from '../../../../shared/plugin-types';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import { useProjectStore } from '../../../stores/projectStore';

const DEFAULT_VIEWPORT: Viewport = { panX: 0, panY: 0, zoom: 1 };

function makeAgentView(id = 'cv_1'): AgentCanvasView {
  return {
    id,
    type: 'agent',
    title: 'Agent',
    displayName: 'Alpha',
    position: { x: 100, y: 100 },
    size: { width: 400, height: 300 },
    zIndex: 1,
    metadata: {},
    agentId: 'remote||sat-1||agent-1',
  };
}

function stubApi(): PluginAPI {
  return {
    agents: {
      list: () => [],
      onAnyChange: () => ({ dispose: () => {} }),
      getDetailedStatus: () => null,
    },
    projects: { list: () => [] },
    context: { mode: 'project', projectId: 'remote||sat-1||proj-1' },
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
}

function renderWorkspace(views: CanvasView[] = [makeAgentView()]) {
  const noop = vi.fn();
  return render(
    <CanvasWorkspace
      views={views}
      viewport={DEFAULT_VIEWPORT}
      zoomedViewId={null}
      selectedViewId={null}
      selectedViewIds={[]}
      wireDefinitions={[]}
      onAddWireDefinition={noop}
      onRemoveWireDefinition={noop}
      onUpdateWireDefinition={noop}
      api={stubApi()}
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

function makeSatellite(id: string, alias: string): SatelliteConnection {
  return {
    id,
    fingerprint: id,
    alias,
    icon: '',
    color: '',
    state: 'connected',
    host: '127.0.0.1',
    mainPort: 7443,
    pairingPort: 7444,
    snapshot: null,
    lastError: null,
  };
}

describe('Canvas paused overlay — project-aware detection & full-canvas coverage', () => {
  beforeEach(() => {
    useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
    useProjectStore.setState({ activeProjectId: null });
  });

  afterEach(() => {
    useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
    useProjectStore.setState({ activeProjectId: null });
  });

  it('shows full-canvas overlay with computer name when active remote project satellite is paused', () => {
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||proj-1' });
    useAnnexClientStore.setState({
      satellites: [makeSatellite('sat-1', 'Studio Mac')],
      satellitePaused: { 'sat-1': true },
    });

    renderWorkspace();

    const overlay = screen.getByTestId('canvas-satellite-paused-overlay');
    expect(overlay).toBeInTheDocument();
    expect(overlay.className).toContain('absolute');
    expect(overlay.className).toContain('inset-0');
    expect(overlay.style.zIndex).toBe(String(CANVAS_Z.paneOverlay));
    expect(overlay).toHaveTextContent('Remote control paused');
    expect(overlay).not.toHaveTextContent('Session paused');
    expect(overlay).toHaveTextContent('Studio Mac has paused remote control.');

    // Overlay sits at workspace level, not inside an individual card
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card.contains(overlay)).toBe(false);
  });

  it('falls back to "That computer" when the paused satellite name is unknown', () => {
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||proj-1' });
    useAnnexClientStore.setState({
      satellites: [],
      satellitePaused: { 'sat-1': true },
    });

    renderWorkspace();

    const overlay = screen.getByTestId('canvas-satellite-paused-overlay');
    expect(overlay).toHaveTextContent('That computer has paused remote control.');
  });

  it('does NOT show overlay when activeProjectId is null even if a satellite is paused', () => {
    useProjectStore.setState({ activeProjectId: null });
    useAnnexClientStore.setState({ satellitePaused: { 'sat-1': true } });

    renderWorkspace();

    expect(screen.queryByTestId('canvas-satellite-paused-overlay')).not.toBeInTheDocument();
  });

  it('does NOT show overlay for a local project even if a satellite is paused', () => {
    useProjectStore.setState({ activeProjectId: 'local-proj-1' });
    useAnnexClientStore.setState({ satellitePaused: { 'sat-1': true } });

    renderWorkspace();

    expect(screen.queryByTestId('canvas-satellite-paused-overlay')).not.toBeInTheDocument();
  });

  it('does NOT show overlay when a different satellite is paused than the active remote project', () => {
    useProjectStore.setState({ activeProjectId: 'remote||sat-2||proj-2' });
    useAnnexClientStore.setState({
      satellites: [makeSatellite('sat-1', 'Paused Mac'), makeSatellite('sat-2', 'Active Mac')],
      satellitePaused: { 'sat-1': true, 'sat-2': false },
    });

    renderWorkspace();

    expect(screen.queryByTestId('canvas-satellite-paused-overlay')).not.toBeInTheDocument();
  });

  it('does NOT show overlay when the active remote project satellite is not paused', () => {
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||proj-1' });
    useAnnexClientStore.setState({ satellitePaused: { 'sat-1': false } });

    renderWorkspace();

    expect(screen.queryByTestId('canvas-satellite-paused-overlay')).not.toBeInTheDocument();
  });

  it('does NOT render a per-card paused overlay inside CanvasViewComponent', () => {
    useProjectStore.setState({ activeProjectId: 'remote||sat-1||proj-1' });
    useAnnexClientStore.setState({ satellitePaused: { 'sat-1': true } });

    const noop = () => {};
    render(
      <CanvasViewComponent
        view={makeAgentView()}
        api={stubApi()}
        onClose={noop}
        onFocus={noop}
        onSelect={noop}
        onToggleSelect={noop}
        onCenterView={noop}
        onZoomView={noop}
        onDragStart={noop}
        onDragEnd={noop}
        onResizeEnd={noop}
        onUpdate={noop}
      />,
    );

    expect(screen.queryByTestId('canvas-satellite-paused-overlay')).not.toBeInTheDocument();
  });
});
