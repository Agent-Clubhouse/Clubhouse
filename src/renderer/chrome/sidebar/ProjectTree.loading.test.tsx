/**
 * The window opens before every project's agents are read (#4460): a project
 * still loading says so, offers nothing to act on, and its rows arrive with
 * their real status.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { useAgentStore } from '../../stores/agentStore';
import { ProjectTree, type ProjectTreeProps } from './ProjectTree';
import type { DurableAgentConfig, Project } from '../../../shared/types';

// The store remembers which projects it has listed, so each test has its own.
let projects = 0;
let project: Project;
const config = { id: 'lead', name: 'lead', color: 'blue', createdAt: '2026-01-01T00:00:00.000Z' } as DurableAgentConfig;

function Sidebar() {
  const agents = useAgentStore((s) => s.agents);
  const props: ProjectTreeProps = {
    projects: [project],
    projectIcons: {},
    agentsByProject: { [project.id]: Object.values(agents) },
    detailed: {},
    completedByProject: {},
    activeProjectId: project.id,
    activeAgentId: null,
    projectScopeId: null,
    selectedCompletedId: null,
    onReorder: vi.fn(),
    onSelectProject: vi.fn(),
    onNewAgent: vi.fn(),
    onSelectAgent: vi.fn(),
    onSelectCompleted: vi.fn(),
    onDismissCompleted: vi.fn(),
    onClearCompleted: vi.fn(),
    onOpenSettings: vi.fn(),
    onReorderAgents: vi.fn(),
  };
  return <ProjectTree {...props} />;
}

let answer: (configs: DurableAgentConfig[]) => void;
let fail: (error: Error) => void;
const listDurable = vi.fn();
const getRunningStatuses = vi.fn();

const rows = () => document.querySelectorAll('[data-agent-id]');
const load = () => useAgentStore.getState().loadDurableAgents(project.id, project.path);

beforeEach(() => {
  vi.clearAllMocks();
  projects += 1;
  project = { id: `slow-${projects}`, name: 'Slow', path: '/src/slow' } as Project;
  useAgentStore.setState({ agents: {}, loadingAgentLists: {} });
  listDurable.mockImplementation(() => new Promise<DurableAgentConfig[]>((resolve, reject) => { answer = resolve; fail = reject; }));
  // Sleeping rows fold away; a running one is on screen.
  getRunningStatuses.mockResolvedValue(['lead']);
  Object.assign(window.clubhouse.agent, { listDurable, getRunningStatuses, getBackupInfo: vi.fn().mockResolvedValue(null) });
});

describe('a project whose agents are still loading (#4460)', () => {
  it('says so, with no row to act on and never "No agents yet"', async () => {
    render(<Sidebar />);
    let loaded!: Promise<void>;
    act(() => { loaded = load(); });

    expect(screen.queryByText('No agents yet')).toBeNull();
    expect(screen.getByText('Loading agents…').querySelector('button')).toBeNull();
    expect(rows()).toHaveLength(0);

    await act(async () => { answer([config]); await loaded; });
    expect(screen.queryByText('Loading agents…')).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('shows a live agent as running the first time its row appears', async () => {
    const seen: Array<{ status?: string; loading: boolean }> = [];
    const stop = useAgentStore.subscribe((s) => seen.push({ status: s.agents.lead?.status, loading: !!s.loadingAgentLists[project.id] }));
    const loaded = load();
    answer([config]);
    await loaded;
    stop();

    // Either still loading with no row, or the row in its final state.
    expect(seen.length).toBeGreaterThan(1);
    for (const state of seen) expect(state).toEqual(state.loading ? { status: undefined, loading: true } : { status: 'running', loading: false });
  });

  it('says there are none once the project has answered with none', async () => {
    render(<Sidebar />);
    let loaded!: Promise<void>;
    act(() => { loaded = load(); });
    await act(async () => { answer([]); await loaded; });
    expect(screen.getByText('No agents yet')).not.toBeNull();
  });

  it('stops loading when the read fails', async () => {
    render(<Sidebar />);
    let loaded!: Promise<void>;
    act(() => { loaded = load(); });
    await act(async () => { fail(new Error('gone')); await loaded.catch(() => {}); });
    expect(screen.queryByText('Loading agents…')).toBeNull();
  });

  it('keeps the rows, without "loading", while it reads them again', async () => {
    render(<Sidebar />);
    let loaded!: Promise<void>;
    act(() => { loaded = load(); });
    await act(async () => { answer([config]); await loaded; });

    act(() => { void load(); });
    expect(screen.queryByText('Loading agents…')).toBeNull();
    expect(rows()).toHaveLength(1);
  });
});
