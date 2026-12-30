// @vitest-environment jsdom
import '../../../test/setup-renderer';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ProjectHome } from '../../renderer/chrome/pages/ProjectChanges';
import { ProjectStartPage } from '../../renderer/chrome/pages/ProjectStartPage';
import { panelScopeKey, useAgentPanelStore } from '../../renderer/chrome/agentPanelStore';
import { useChromeStore } from '../../renderer/chrome/chromeStore';
import { useAgentStore } from '../../renderer/stores/agentStore';
import { useGrantRequestStore } from '../../renderer/stores/grantRequestStore';
import type { AgentArtifactMetadata } from '../../shared/agent-artifact-types';
import { OVERVIEW_PR_REFRESH_COOLDOWN_MS, OVERVIEW_PR_SUCCESS_TTL_MS } from '../../shared/project-overview';
import type { Agent, Project } from '../../shared/types';
import { createProjectOverviewService } from '../services/project-overview-service';

const scenarios = [
  'See only the items in this project that need my attention',
  'Find working and sleeping agents',
  'See recent pull requests without idle network requests',
  'Keep Overview useful when pull requests are unavailable',
  'Check the repository pulse and go to Changes',
  'Open a recent sealed artifact in its owning agent',
] as const;

let root: string;
let project: Project;
let now: number;
const runGithub = vi.fn<(dirPath: string, args: string[]) => Promise<string | null>>();
const agent = (id: string, fields: Partial<Agent> = {}): Agent => ({
  id, name: id, projectId: project.id, kind: 'durable', status: 'running', color: 'blue',
  branch: `agent/${id}`, ...fields,
});

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function gitProject(name: string, remote?: string) {
  const path = join(root, name);
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.email', 'spec@example.com');
  git(path, 'config', 'user.name', 'Overview spec');
  git(path, 'config', 'commit.gpgsign', 'false');
  if (remote) git(path, 'remote', 'add', 'origin', remote);
  git(path, 'commit', '--allow-empty', '-qm', 'First commit');
  return { id: name, path, name } as Project;
}

function home(p = project) {
  return createElement(ProjectHome, {
    key: p.id, project: p,
    overview: (onOpenChanges: () => void) => createElement(ProjectStartPage, { project: p, onOpenChanges }),
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'overview-spec-'));
  project = { id: 'app', name: 'App', path: root } as Project;
  now = Date.parse('2026-12-30T12:00:00Z');
  runGithub.mockResolvedValue(null);
  const service = createProjectOverviewService({ github: runGithub, now: () => now });
  window.clubhouse.git.projectOverview = vi.fn(service.get);
  useAgentStore.setState({ agents: {}, agentDetailedStatus: {}, projectActiveAgent: {}, activeAgentId: null });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useChromeStore.setState({ projectScopeId: project.id });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
});

afterEach(() => {
  vi.useRealTimers();
  removeTestTempDirSync(root);
});

it('binds every feature scenario to the executable acceptance cases', () => {
  const specs = join(__dirname, '../../../specs');
  const source = readFileSync(join(specs, 'project-overview-dashboard.feature'), 'utf8');
  expect([...source.matchAll(/^ {2}Scenario: (.*)$/gm)].map((match) => match[1])).toEqual(scenarios);
  const index = readFileSync(join(specs, 'INDEX.md'), 'utf8');
  const statusCells = [...index.matchAll(/\| (Done · [^|]+) \|$/gm)].map((match) => match[1]).join('\n');
  const linked = [...statusCells.matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map((match) => match[1]).sort();
  expect(linked).toEqual(readdirSync(specs).filter((name) => name.endsWith('.feature')).sort());
});

it(scenarios[0], async () => {
  useAgentStore.setState({
    agents: { builder: agent('builder'), reader: agent('reader'), other: agent('other', { projectId: 'elsewhere', status: 'error' }) },
    agentDetailedStatus: { reader: { state: 'waiting_input', message: 'Choose the branch', timestamp: now } },
  });
  useGrantRequestStore.getState().add({
    requestId: 'review', agentId: 'builder', agentName: 'builder', projectPath: project.path, where: 'your agents',
    kind: 'call', actions: ['agent.message'], createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86400_000).toISOString(),
  });
  render(home());
  const needs = within(screen.getByRole('region', { name: 'Needs you' }));
  expect(needs.queryByText('other')).toBeNull();
  fireEvent.click(needs.getByRole('button', { name: /builder.*Review/ }));
  expect(useGrantRequestStore.getState().reviewing).toBe('builder');
  fireEvent.click(needs.getByRole('button', { name: /reader.*Choose the branch/ }));
  expect(useAgentStore.getState().activeAgentId).toBe('reader');
  act(() => {
    useGrantRequestStore.getState().remove(['review']);
    useAgentStore.setState({ agentDetailedStatus: {} });
  });
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  await within(screen.getByRole('region', { name: 'Recent pull requests' })).findByText('This folder has no Git repository.');
});

it(scenarios[1], async () => {
  useAgentStore.setState({
    agents: { builder: agent('builder'), helper: agent('helper', { kind: 'quick', parentAgentId: 'builder' }), sleeper: agent('sleeper', { status: 'sleeping' }) },
    agentDetailedStatus: { builder: { state: 'working', message: 'Updating the design', timestamp: now } },
  });
  render(home());
  const agents = within(screen.getByRole('region', { name: 'Agents in flight' }));
  expect(agents.getByText(/agent\/builder/)).toBeVisible();
  expect(agents.getByText(/Updating the design/)).toBeVisible();
  expect(agents.getByRole('button', { name: /helper/ })).toBeVisible();
  expect(agents.getByText('sleeper')).not.toBeVisible();
  fireEvent.click(agents.getByText('1 sleeping'));
  fireEvent.click(agents.getByRole('button', { name: /sleeper/ }));
  expect(useAgentStore.getState().activeAgentId).toBe('sleeper');
  await screen.findByText('No sealed artifacts in this project yet.');
});

it(scenarios[2], async () => {
  project = gitProject('github', 'https://github.com/club/app.git');
  const pr = (number: number, state: string, checkState: string, isDraft = false) => ({
    number, state, isDraft, title: ['Menu polish', 'Keyboard support', 'Navigation tests'][number - 1],
    url: `https://github.com/club/app/pull/${number}`, updatedAt: new Date(now + number * 1000).toISOString(),
    author: { login: 'swift' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: checkState } } }] },
  });
  runGithub.mockResolvedValue(JSON.stringify({
    data: {
      repository: { open: { nodes: [pr(1, 'OPEN', 'PENDING', true), pr(3, 'OPEN', 'SUCCESS')] } },
      merged: { nodes: [pr(2, 'MERGED', 'FAILURE')] },
    },
  }));
  window.clubhouse.git.openPullRequest = vi.fn(async () => ({ ok: true, message: '' }));
  render(home());
  const feed = within(screen.getByRole('region', { name: 'Recent pull requests' }));
  const open = await feed.findByRole('button', { name: /#3 Navigation tests/ });
  const rows = feed.getAllByRole('listitem');
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent('Open');
  expect(rows[1]).toHaveTextContent('Merged');
  expect(rows[2]).toHaveTextContent('Draft');
  expect(within(open).getByRole('img', { name: 'Checks passing' })).toBeInTheDocument();
  fireEvent.click(open);
  expect(window.clubhouse.git.openPullRequest).toHaveBeenCalledWith(project.path, 'https://github.com/club/app/pull/3');

  vi.useFakeTimers();
  await act(async () => { await vi.advanceTimersByTimeAsync(OVERVIEW_PR_SUCCESS_TTL_MS * 2); });
  vi.useRealTimers();
  expect(window.clubhouse.git.projectOverview).toHaveBeenCalledTimes(1);
  expect(runGithub).toHaveBeenCalledTimes(1);
  now += OVERVIEW_PR_REFRESH_COOLDOWN_MS;
  fireEvent.click(feed.getByRole('button', { name: 'Refresh' }));
  await feed.findByRole('button', { name: 'Refresh' });
  expect(runGithub).toHaveBeenCalledTimes(2);
});

it(scenarios[3], async () => {
  const local = gitProject('local', 'https://git.example.com/club/app.git');
  const github = gitProject('offline', 'https://github.com/club/app.git');
  const { rerender } = render(home(local));
  expect(await screen.findByText(/Local repository/)).toBeVisible();
  expect(runGithub).not.toHaveBeenCalled();
  rerender(home(github));
  expect(await screen.findByText('Pull requests are currently unavailable.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  const pulse = within(screen.getByRole('region', { name: 'Repository & branch' }));
  expect(pulse.getByText('main')).toBeVisible();
  expect(pulse.getByText('First commit')).toBeVisible();
});

it(scenarios[4], async () => {
  project = gitProject('working-tree');
  for (let i = 1; i <= 6; i++) git(project.path, 'commit', '--allow-empty', '-qm', `Follow-up ${i}`);
  git(project.path, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  git(project.path, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(project.path, 'switch', '-qc', 'feature');
  writeFileSync(join(project.path, 'draft.txt'), 'Untracked draft');
  render(home());
  const pulse = within(screen.getByRole('region', { name: 'Repository & branch' }));
  expect(await pulse.findByText('Uncommitted changes')).toBeVisible();
  expect(pulse.getByText('feature')).toBeVisible();
  expect(pulse.getByText('Default: main')).toBeVisible();
  expect(within(pulse.getByRole('list', { name: 'Recent commits' })).getAllByRole('listitem')).toHaveLength(5);
  expect(pulse.getByText('Follow-up 6')).toBeVisible();
  expect(pulse.getByRole('button', { name: 'Project settings' })).toBeEnabled();
  expect(pulse.getByRole('button', { name: 'Group projects' })).toBeEnabled();
  fireEvent.click(pulse.getByRole('button', { name: 'Changes' }));
  expect(screen.getByRole('radio', { name: 'Changes' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByTestId('start-page')).toBeNull();
});

it(scenarios[5], async () => {
  useAgentStore.setState({ agents: { builder: agent('builder') } });
  const artifact = (artifactId: string, title: string, createdAt: number, options: Partial<AgentArtifactMetadata> = {}): AgentArtifactMetadata => ({
    artifactId, title, hostId: 'local', pairingIncarnation: '', projectId: project.id, agentId: 'builder',
    latestVersion: 2, versions: [1, 2], versionDetails: [{ version: 2, createdAt, bytes: 100 }], ...options,
  });
  window.clubhouse.agentArtifact.list = vi.fn(async () => [
    artifact('old', 'Old report', now - 1000),
    artifact('elsewhere', 'Different project', now, { projectId: 'elsewhere' }),
    artifact('draft', 'Unsealed draft', now, { versions: [], latestVersion: 0 }),
    artifact('launch', 'Launch notes', now),
  ]);
  render(home());
  const recent = within(screen.getByRole('region', { name: 'Recent project artifacts' }));
  const launch = await recent.findByRole('button', { name: /Launch notes.*builder.*v2/ });
  expect(recent.getAllByRole('listitem')).toHaveLength(2);
  expect(recent.getAllByRole('button')[0]).toBe(launch);
  fireEvent.click(launch);
  expect(useAgentStore.getState().activeAgentId).toBe('builder');
  const key = panelScopeKey({ hostId: 'local', projectId: project.id, agentId: 'builder' });
  expect(useAgentPanelStore.getState().panels[key]).toMatchObject({
    open: true, surface: 'artifacts',
    innerTabs: { artifacts: { activeTab: 'launch', tabs: [{ artifactId: 'launch', version: 2 }] } },
  });
});
