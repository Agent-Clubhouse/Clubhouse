import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { SatelliteDashboard } from './SatelliteDashboard';
import type { SatelliteConnection } from '../../stores/annexClientStore';
import type { RemoteProject } from '../../stores/remoteProjectStore';

function makeSatellite(overrides: Partial<SatelliteConnection> = {}): SatelliteConnection {
  return {
    id: 'sat-1',
    alias: 'Office Mac',
    icon: '',
    color: 'emerald',
    fingerprint: 'sat-1',
    state: 'connected',
    host: '192.168.1.100',
    mainPort: 9090,
    pairingPort: 9091,
    snapshot: null,
    lastError: null,
    ...overrides,
  };
}

function makeRemoteProject(overrides: Partial<RemoteProject> = {}): RemoteProject {
  return {
    id: 'remote||sat-1||proj-1',
    name: 'remote-project',
    path: '__remote__',
    remote: true,
    satelliteId: 'sat-1',
    satelliteName: 'Office Mac',
    ...overrides,
  };
}

function resetStores() {
  useAnnexClientStore.setState({
    satellites: [],
    sendAgentKill: vi.fn(),
    sendAgentWake: vi.fn(),
  });
  useRemoteProjectStore.setState({
    satelliteProjects: {},
    remoteAgents: {},
    remoteAgentDetailedStatus: {},
    remoteAgentIcons: {},
    remoteProjectIcons: {},
  });
  useProjectStore.setState({
    projects: [],
    activeProjectId: null,
  });
}

describe('SatelliteDashboard', () => {
  beforeEach(resetStores);

  it('renders the satellite name and connected status', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('Office Mac')).toBeTruthy();
    expect(screen.getByText(/Connected/)).toBeTruthy();
  });

  it('shows empty state when satellite has no projects', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [] } });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('No projects on Office Mac')).toBeTruthy();
  });

  it('says that computer in the empty state when the computer has no name (#2766)', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ alias: '' })] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [] } });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('No projects on that computer')).toBeTruthy();
  });

  it('shows an incomplete catalog while remaining connected, without claiming empty or retrying', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ catalogIncomplete: true })] });
    render(<SatelliteDashboard activeHostId="sat-1" />);
    expect(screen.getByText(/Connected/)).toBeTruthy();
    expect(screen.getByText('Project catalog is incomplete')).toBeTruthy();
    expect(screen.getByText('Waiting for a fresh project snapshot.')).toBeTruthy();
    expect(screen.queryByText(/No projects on/)).toBeNull();
    expect(screen.queryByText(/Retrying/)).toBeNull();
  });

  it('preserves known rows while marking incomplete updates', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ catalogIncomplete: true })] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [makeRemoteProject()] } });
    render(<SatelliteDashboard activeHostId="sat-1" />);
    expect(screen.getByText('remote-project')).toBeTruthy();
    expect(screen.getByText('Project updates are incomplete. Waiting for a fresh project snapshot.')).toBeTruthy();
  });

  it('says it is retrying, not that there are no projects, when a satellite cannot build a snapshot', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ snapshotUnavailable: true, snapshot: null })] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [] } });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText("Can't load Office Mac yet")).toBeTruthy();
    expect(screen.queryByText(/No projects on/)).toBeNull();
  });

  it('marks what it shows as possibly out of date while a satellite cannot build a snapshot', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ snapshotUnavailable: true })] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [{ id: 'remote||sat-1||p1', name: 'App', path: '/app' } as never] } });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('This may be out of date. Retrying to load the latest.')).toBeTruthy();
  });

  it('shows neither once a snapshot arrives', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [{ id: 'remote||sat-1||p1', name: 'App', path: '/app' } as never] } });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.queryByText('This may be out of date. Retrying to load the latest.')).toBeNull();
    expect(screen.queryByText(/Can't load/)).toBeNull();
  });

  it('renders project cards for satellite projects', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [
          makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' }),
          makeRemoteProject({ id: 'remote||sat-1||p2', name: 'Beta' }),
        ],
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Beta')).toBeTruthy();
  });

  it('shows agent names in project card rows', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' })],
      },
      remoteAgents: {
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'remote||sat-1||p1',
          name: 'builder',
          kind: 'durable',
          status: 'running',
          color: 'emerald',
        },
        'remote||sat-1||agent-2': {
          id: 'remote||sat-1||agent-2',
          projectId: 'remote||sat-1||p1',
          name: 'tester',
          kind: 'durable',
          status: 'sleeping',
          color: 'amber',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('builder')).toBeTruthy();
    expect(screen.getByText('tester')).toBeTruthy();
  });

  it('renders stats overview with project and agent counts', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [
          makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' }),
          makeRemoteProject({ id: 'remote||sat-1||p2', name: 'Beta' }),
        ],
      },
      remoteAgents: {
        'remote||sat-1||a1': {
          id: 'remote||sat-1||a1',
          projectId: 'remote||sat-1||p1',
          name: 'builder',
          kind: 'durable',
          status: 'running',
          color: 'emerald',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    // Stats labels (matching local Dashboard style)
    expect(screen.getAllByText('Projects').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Working')).toBeTruthy();
    expect(screen.getByText('Sleeping')).toBeTruthy();
    expect(screen.getByText('Attention')).toBeTruthy();
  });

  it('shows agent rows inside project cards', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' })],
      },
      remoteAgents: {
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'remote||sat-1||p1',
          name: 'mega-fox',
          kind: 'durable',
          status: 'running',
          color: 'indigo',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText('mega-fox')).toBeTruthy();
    expect(screen.getByTestId('satellite-agent-row-remote||sat-1||agent-1')).toBeTruthy();
  });

  it("shows the computer's name with an Other computer badge in the header (#2766)", () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Office Mac');
    expect(screen.getByTestId('satellite-dashboard-badge').textContent).toBe('Other computer');
  });

  it("uses the snapshot's name when the computer has no alias", () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ alias: '', snapshot: { machine: { fingerprint: 'sat-1', name: 'Mac mini' } } as never })] });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Mac mini');
  });

  it('shows host address in header', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ host: '10.0.0.5' })] });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByText(/10\.0\.0\.5/)).toBeTruthy();
  });

  it('clicking agent row navigates to that agent', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' })],
      },
      remoteAgents: {
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'remote||sat-1||p1',
          name: 'mega-fox',
          kind: 'durable',
          status: 'running',
          color: 'indigo',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    const agentRow = screen.getByTestId('satellite-agent-row-remote||sat-1||agent-1');
    fireEvent.click(agentRow);

    expect(useProjectStore.getState().activeProjectId).toBe('remote||sat-1||p1');
  });

  it.each(['sleeping', 'running'] as const)('handles host failure and success for a %s agent', async (status) => {
    const action = vi.fn().mockRejectedValueOnce(new Error('Host refused')).mockResolvedValueOnce(undefined);
    useAnnexClientStore.setState({ satellites: [makeSatellite()], sendAgentWake: action, sendAgentKill: action });
    useRemoteProjectStore.setState({ satelliteProjects: { 'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1' })] }, remoteAgents: {
      'remote||sat-1||a': { id: 'remote||sat-1||a', projectId: 'remote||sat-1||p1', name: 'Agent', kind: 'durable', status, color: 'blue' },
    } });
    render(<SatelliteDashboard activeHostId="sat-1" />);
    const button = screen.getByTestId(`satellite-action-${status === 'running' ? 'stop' : 'wake'}`);
    fireEvent.click(button);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    fireEvent.click(button);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  });

  it('shows wake button for sleeping durable agents', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' })],
      },
      remoteAgents: {
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'remote||sat-1||p1',
          name: 'sleeper',
          kind: 'durable',
          status: 'sleeping',
          color: 'emerald',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByTestId('satellite-action-wake')).toBeTruthy();
  });

  it('shows stop button for running agents', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [makeRemoteProject({ id: 'remote||sat-1||p1', name: 'Alpha' })],
      },
      remoteAgents: {
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'remote||sat-1||p1',
          name: 'runner',
          kind: 'durable',
          status: 'running',
          color: 'emerald',
        },
      },
    });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    // Ending a durable agent's CLI puts it to sleep, so the button says Sleep (#2764).
    expect(screen.getByTestId('satellite-action-stop')).toHaveAttribute('title', 'Sleep');
    expect(screen.getByTestId('satellite-action-stop').querySelector('path[d^="M21 12.79"]')).not.toBeNull();
  });

  it('falls back to "Other computer" name when the computer is not in the store', () => {
    useAnnexClientStore.setState({ satellites: [] });

    render(<SatelliteDashboard activeHostId="sat-unknown" />);

    // The title says Other computer, so it doesn't repeat as a badge.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Other computer');
    expect(screen.getAllByText('Other computer')).toHaveLength(1);
    expect(screen.queryByTestId('satellite-dashboard-badge')).toBeNull();
  });

  it('has the satellite-dashboard test id', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite()] });

    render(<SatelliteDashboard activeHostId="sat-1" />);

    expect(screen.getByTestId('satellite-dashboard')).toBeTruthy();
  });
});
