import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../test/deferred';
import type { AgentArtifactMetadata } from '../../../shared/agent-artifact-types';
import type { GrantRequest } from '../../../shared/grant-requests';
import type { ProjectOverview } from '../../../shared/project-overview';
import type { Agent, Project } from '../../../shared/types';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore } from '../../stores/helperStartRequestStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { namespacedAgentId, namespacedProjectId, useRemoteProjectStore, type RemoteProject } from '../../stores/remoteProjectStore';
import { panelScopeKey, useAgentPanelStore } from '../agentPanelStore';
import { useChromeStore } from '../chromeStore';
import { ProjectOverviewDashboard } from './ProjectOverviewDashboard';

const project = { id: 'work', name: 'Clubhouse', path: '/work/clubhouse' } as Project;
const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  id, projectId: project.id, name: id, status: 'running', kind: 'durable', color: 'blue',
  orchestrator: 'codex-cli', branch: `agent/${id}`, model: 'gpt-5.4', ...extra,
});
const grant = (requestId: string, agentId: string, projectPath = project.path): GrantRequest => ({
  requestId, agentId, agentName: agentId, kind: 'call', projectPath, actions: ['agent.message'],
  where: 'your agents', createdAt: '2026-12-30T12:00:00Z', expiresAt: '2026-12-31T12:00:00Z',
});
const artifact = (artifactId: string, extra: Partial<AgentArtifactMetadata> = {}): AgentArtifactMetadata => ({
  hostId: 'local', pairingIncarnation: '', projectId: project.id, agentId: 'runner', artifactId,
  title: artifactId, latestVersion: 2, versions: [1, 2], versionDetails: [{ version: 2, createdAt: Date.now(), bytes: 200 }],
  ...extra,
});
const local: ProjectOverview = { pullRequests: { status: 'local_only', items: [] }, repository: { branch: 'main', commits: [], dirty: false } };
const empty: ProjectOverview = { pullRequests: { status: 'ready', items: [] }, repository: { branch: 'main', commits: [] } };

beforeEach(() => {
  useAgentStore.setState({ agents: {}, agentDetailedStatus: {}, agentSpawnedAt: {}, loadingAgentLists: {}, activeAgentId: null, projectActiveAgent: {} });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null });
  useHelperStartRequestStore.setState({ requests: {} });
  usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ remoteAgents: {}, remoteAgentDetailedStatus: {}, satelliteProjects: {} });
  useAgentDetailsStore.setState({ focus: null });
  useChromeStore.setState({ projectScopeId: project.id });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
});

describe('ProjectOverviewDashboard', () => {
  it('shows only this project’s pending approvals and attention states, and removes the strip after resolution', async () => {
    useAgentStore.setState({
      agents: { runner: agent('runner'), waiting: agent('waiting'), outsider: agent('outsider', { projectId: 'other' }) },
      agentDetailedStatus: {
        runner: { state: 'waiting_input', message: 'Confirm the target', timestamp: 2 },
        waiting: { state: 'waiting_input', message: 'Choose a target branch', timestamp: 3 },
        outsider: { state: 'tool_error', message: 'Other work failed', timestamp: 4 },
      },
    });
    useGrantRequestStore.setState({ requests: { a: grant('a', 'runner'), b: grant('b', 'outsider', '/work/other') } });
    render(<ProjectOverviewDashboard project={project} />);
    const strip = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(strip.getByRole('button', { name: /runner.*Review/ })).toBeInTheDocument();
    expect(strip.getAllByRole('button', { name: /runner/ })).toHaveLength(1);
    expect(strip.queryByText(/Confirm the target/)).not.toBeInTheDocument();
    expect(strip.queryByText('outsider')).not.toBeInTheDocument();
    fireEvent.click(strip.getByRole('button', { name: /runner.*Review/ }));
    expect(useGrantRequestStore.getState().reviewing).toBe('runner');

    fireEvent.click(strip.getByRole('button', { name: /waiting.*Choose a target branch/ }));
    expect(useAgentStore.getState().projectActiveAgent[project.id]).toBe('waiting');
    expect(useChromeStore.getState().projectScopeId).toBeNull();
    act(() => {
      useGrantRequestStore.getState().remove(['a']);
      useAgentStore.setState({ agentDetailedStatus: {} });
    });
    expect(screen.queryByRole('heading', { name: 'Needs you' })).not.toBeInTheDocument();
    await screen.findByText('No sealed artifacts in this project yet.');
  });

  it.each(['tool_error', 'waiting_input', 'needs_permission', 'error'] as const)(
    'keeps owned helper %s with its owner while surfacing a top-level terminal wait',
    async (condition) => {
      useAgentStore.setState({
        agents: {
          lead: agent('lead'),
          helper: agent('helper', { parentAgentId: 'lead', status: condition === 'error' ? 'error' : 'running' }),
        },
        agentDetailedStatus: {
          lead: { state: 'waiting_input', message: 'Choose a branch', timestamp: 2 },
          ...(condition === 'error' ? {} : { helper: { state: condition, message: 'Needs its owner', timestamp: 1 } }),
        },
      });
      render(<ProjectOverviewDashboard project={project} />);
      const strip = within(screen.getByRole('region', { name: 'Needs you' }));
      expect(strip.getByRole('button', { name: /lead.*Choose a branch/ })).toBeInTheDocument();
      expect(strip.queryByRole('button', { name: /helper/ })).not.toBeInTheDocument();
      await screen.findByText('No sealed artifacts in this project yet.');
    },
  );

  it('uses the connected host’s attention queue and filters it to the remote project', () => {
    const host = 'satellite';
    const remote: RemoteProject = {
      ...project, id: namespacedProjectId(host, 'work'), remote: true, satelliteId: host, satelliteName: 'Build host',
    };
    const other = { ...remote, id: namespacedProjectId(host, 'other') };
    const leader = namespacedAgentId(host, 'lead');
    const helper = namespacedAgentId(host, 'helper');
    const outsider = namespacedAgentId(host, 'outsider');
    useAnnexClientStore.setState({
      satellites: [{
        id: host, alias: 'Build host', state: 'connected', fingerprint: 'remote-host', host: 'build.local',
        icon: '', color: 'blue', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null,
      }],
    });
    useRemoteProjectStore.setState({
      satelliteProjects: { [host]: [remote, other] },
      remoteAgents: {
        [leader]: agent(leader, { name: 'Remote lead', projectId: remote.id }),
        [helper]: agent(helper, { name: 'Remote helper', projectId: remote.id, parentAgentId: leader }),
        [outsider]: agent(outsider, { name: 'Remote outsider', projectId: other.id }),
      },
      remoteAgentDetailedStatus: {
        [leader]: { state: 'waiting_input', message: 'Pick a build', timestamp: 1 },
        [helper]: { state: 'tool_error', message: 'Ask the owner', timestamp: 2 },
        [outsider]: { state: 'waiting_input', message: 'For the other project', timestamp: 3 },
      },
    });
    render(<ProjectOverviewDashboard project={remote} />);
    const strip = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(strip.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(strip.getByRole('button', { name: /Remote lead.*Build host.*Pick a build/ }));
    expect(useAgentStore.getState().projectActiveAgent[remote.id]).toBe(leader);
  });

  it('opens a helper’s exact pending CLI approval alongside a separate Clubhouse grant', async () => {
    useAgentStore.setState({ agents: { helper: agent('helper', { parentAgentId: 'lead' }) } });
    useGrantRequestStore.getState().add(grant('grant-to-review', 'helper'));
    usePendingPermissionStore.getState().addPending({
      requestId: 'cli-to-review', agentId: 'helper', toolName: 'Bash',
      message: 'Run local build', createdAt: 1, timeoutMs: 30_000,
    });
    render(<ProjectOverviewDashboard project={project} />);
    const strip = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(strip.getAllByRole('button', { name: /helper.*Review/ })).toHaveLength(2);
    fireEvent.click(strip.getByRole('button', { name: /Run local build.*Review/ }));
    expect(usePendingPermissionStore.getState().selectedTarget).toMatchObject({
      agentId: 'helper', requestId: 'cli-to-review', kind: 'permission', source: 'queue',
    });
    expect(useGrantRequestStore.getState().reviewing).toBeNull();
    await screen.findByText('No sealed artifacts in this project yet.');
  });

  it('routes helper-start and helper-dispose requests to their review surfaces', async () => {
    useAgentStore.setState({ agents: { lead: agent('lead'), helper: agent('helper', { parentAgentId: 'lead' }) } });
    useHelperStartRequestStore.getState().add({
      requestId: 'start', projectPath: project.path, orchestratorId: 'lead', orchestratorName: 'lead',
      args: { name: 'new-helper', task: 'Review changes' }, createdAt: '2026-12-30T12:00:00Z', expiresAt: '2026-12-31T12:00:00Z',
    });
    useHelperDisposeRequestStore.getState().add({
      projectPath: project.path, orchestratorId: 'lead', helperId: 'helper', helperName: 'helper',
      checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    }, 'lead');
    render(<ProjectOverviewDashboard project={project} />);
    const strip = within(screen.getByRole('region', { name: 'Needs you' }));
    fireEvent.click(strip.getByRole('button', { name: /Wants to start the helper new-helper/ }));
    expect(useAgentDetailsStore.getState().focus).toMatchObject({ agentId: 'lead', card: 'helpers' });
    fireEvent.click(strip.getByRole('button', { name: /asked to delete this helper.*Review/ }));
    expect(useHelperDisposeRequestStore.getState().reviewing).toBe('helper');
    await screen.findByText('No sealed artifacts in this project yet.');
  });

  it('lists live durable and quick agents with status while keeping sleeping agents behind a disclosure', async () => {
    useAgentStore.setState({
      agents: {
        runner: agent('runner'), helper: agent('helper', { kind: 'quick', parentAgentId: 'runner', status: 'spawning' }),
        sleeper: agent('sleeper', { status: 'sleeping' }),
      },
      agentDetailedStatus: { runner: { state: 'working', message: 'Checking diffs', timestamp: Date.now() } },
    });
    render(<ProjectOverviewDashboard project={project} />);
    const section = within(screen.getByRole('region', { name: 'Agents in flight' }));
    expect(section.getByRole('button', { name: /runner.*Checking diffs/ })).toHaveTextContent('Codex · Gpt-5.4');
    expect(section.getByRole('img', { name: 'Starting' })).toBeInTheDocument();
    expect(section.getByText('sleeper')).not.toBeVisible();
    fireEvent.click(section.getByText('1 sleeping'));
    fireEvent.click(section.getByRole('button', { name: /sleeper/ }));
    expect(useAgentStore.getState().projectActiveAgent[project.id]).toBe('sleeper');
    await screen.findByText('No sealed artifacts in this project yet.');
  });

  it('shows CI and uses the host’s validated PR opener', async () => {
    const url = 'https://github.com/Agent-Clubhouse/Clubhouse/pull/12';
    window.clubhouse.git.projectOverview = vi.fn<typeof window.clubhouse.git.projectOverview>(async () => ({
      ...empty, pullRequests: { status: 'ready', items: [{ number: 12, url, title: 'Reduce startup time', author: 'swift', updatedAt: new Date().toISOString(), state: 'draft', checks: 'failing' }] },
    }));
    window.clubhouse.git.openPullRequest = vi.fn(async () => ({ ok: false, message: 'Refused' }));
    render(<ProjectOverviewDashboard project={project} />);
    const row = await screen.findByRole('button', { name: /#12 Reduce startup time/ });
    expect(within(row).getByRole('img', { name: 'Checks failing' })).toBeInTheDocument();
    expect(row).toHaveTextContent('Draft');
    fireEvent.click(row);
    expect(window.clubhouse.git.openPullRequest).toHaveBeenCalledWith(project.path, url);
    expect(await screen.findByRole('status')).toHaveTextContent('Couldn’t open this pull request.');
  });

  it('ignores a stale project reply and skips local reads for remote projects', async () => {
    const old = deferred<ProjectOverview>();
    const next = { id: 'other', name: 'Other', path: '/other' } as Project;
    const remote = { ...next, id: namespacedProjectId('host', 'p'), path: '/path-on-remote-host' };
    const git = vi.fn<typeof window.clubhouse.git.projectOverview>()
      .mockReturnValueOnce(old.promise).mockResolvedValueOnce(local);
    const artifacts = vi.fn<typeof window.clubhouse.agentArtifact.list>().mockResolvedValue([]);
    window.clubhouse.git.projectOverview = git;
    window.clubhouse.agentArtifact.list = artifacts;
    const { rerender } = render(<ProjectOverviewDashboard project={project} />);
    rerender(<ProjectOverviewDashboard project={next} />);
    expect(await screen.findByText('Local repository · no GitHub remote.')).toBeInTheDocument();
    await act(async () => old.resolve(empty));
    expect(screen.queryByText('No recent pull requests.')).not.toBeInTheDocument();
    expect(git.mock.calls).toEqual([[project.path, false], [next.path, false]]);

    rerender(<ProjectOverviewDashboard project={remote} />);
    expect(screen.getByText('Pull requests are available on the project’s host.')).toBeInTheDocument();
    expect(git).toHaveBeenCalledTimes(2);
    expect(artifacts).toHaveBeenCalledTimes(2);
  });

  it('offers Retry after an IPC rejection and keeps “no pull requests” distinct from unavailable', async () => {
    const git = vi.fn<typeof window.clubhouse.git.projectOverview>()
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(empty);
    window.clubhouse.git.projectOverview = git;
    render(<ProjectOverviewDashboard project={project} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText('Pull requests are currently unavailable.')).toBeInTheDocument();
    fireEvent.click(retry);
    expect(await screen.findByText('No recent pull requests.')).toBeInTheDocument();
    expect(git.mock.calls).toEqual([[project.path, false], [project.path, true]]);
  });

  it('shows only this project’s sealed artifacts and opens the exact owner and version', async () => {
    useAgentStore.setState({ agents: { runner: agent('runner') } });
    window.clubhouse.agentArtifact.list = vi.fn(async () => [
      artifact('Other project', { projectId: 'other' }),
      artifact('Unsealed', { versions: [], latestVersion: 0 }),
      artifact('Older notes', { versionDetails: [{ version: 2, createdAt: 1, bytes: 50 }] }),
      artifact('release-map', { title: 'Release map' }),
    ]);
    render(<ProjectOverviewDashboard project={project} />);
    const section = within(screen.getByRole('region', { name: 'Recent project artifacts' }));
    const row = await section.findByRole('button', { name: /Release map.*runner.*v2/ });
    expect(section.getAllByRole('button')[0]).toBe(row);
    expect(section.queryByText('Other project')).not.toBeInTheDocument();
    expect(section.queryByText('Unsealed')).not.toBeInTheDocument();

    fireEvent.click(row);
    expect(useAgentStore.getState().projectActiveAgent[project.id]).toBe('runner');
    expect(useChromeStore.getState().projectScopeId).toBeNull();
    const key = panelScopeKey({ hostId: 'local', projectId: project.id, agentId: 'runner' });
    expect(useAgentPanelStore.getState().panels[key]).toMatchObject({
      open: true, surface: 'artifacts',
      innerTabs: { artifacts: { activeTab: 'release-map', tabs: [{ artifactId: 'release-map', version: 2 }] } },
    });
  });
});
