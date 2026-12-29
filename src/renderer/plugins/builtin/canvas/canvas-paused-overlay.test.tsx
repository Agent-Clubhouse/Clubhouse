import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: () => <div data-testid="agent-canvas-view-stub" />,
}));

import { canvasApi, workspaceProps } from './__test-utils__/canvas-workspace.qa';
import { CanvasWorkspace } from './CanvasWorkspace';
import { CanvasViewComponent } from './CanvasView';
import { CANVAS_Z } from './canvas-chrome';
import type { AgentCanvasView, CanvasView } from './canvas-types';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import { useProjectStore } from '../../../stores/projectStore';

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

const remoteApi = () => canvasApi({ projectId: 'remote||sat-1||proj-1' });

function renderWorkspace(views: CanvasView[] = [makeAgentView()]) {
  return render(<CanvasWorkspace {...workspaceProps({ views, api: remoteApi() })} />);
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
    cleanup();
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
        api={remoteApi()}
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
