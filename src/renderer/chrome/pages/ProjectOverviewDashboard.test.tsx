import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../test/deferred';
import type { AgentArtifactMetadata } from '../../../shared/agent-artifact-types';
import type { GrantRequest } from '../../../shared/grant-requests';
import type { ProjectOverview } from '../../../shared/project-overview';
import type { Agent, Project } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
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
  useChromeStore.setState({ projectScopeId: project.id });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
});

describe('ProjectOverviewDashboard', () => {
  it('shows only this project’s pending approvals and attention states, and removes the strip after resolution', async () => {
    useAgentStore.setState({
      agents: { runner: agent('runner'), waiting: agent('waiting'), outsider: agent('outsider', { projectId: 'other' }) },
      agentDetailedStatus: {
        waiting: { state: 'waiting_input', message: 'Choose a target branch', timestamp: 3 },
        outsider: { state: 'tool_error', message: 'Other work failed', timestamp: 4 },
      },
    });
    useGrantRequestStore.setState({ requests: { a: grant('a', 'runner'), b: grant('b', 'outsider', '/work/other') } });
    render(<ProjectOverviewDashboard project={project} />);
    const strip = within(screen.getByRole('region', { name: 'Needs you' }));
    expect(strip.getByRole('button', { name: /runner.*Review/ })).toBeInTheDocument();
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
