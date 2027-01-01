import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupProject } from '../../../shared/group-project-types';
import { useUIStore } from '../../stores/uiStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { GroupProjectsSettingsView } from '../settings/GroupProjectsSettingsView';
import { GroupProjectsPane } from './GroupProjectsPane';
import { openGroupWorkspaceFrom } from './groupWorkspaceSource';
import { openGroupProjectsForProject, openGroupProjectsHub, openGroupWorkspace } from './groupProjectsNav';
import { useGroupProjectsNavStore } from './groupProjectsNavStore';

const alpha: GroupProject = {
  id: 'gp-alpha', name: 'Alpha', description: 'First group', instructions: '', createdAt: '2026-11-15T00:00:00Z',
  scope: { level: 'app', reach: 'local' }, metadata: {},
};
const beta: GroupProject = { ...alpha, id: 'gp-beta', name: 'Beta', scope: { level: 'project', projectId: 'p1', reach: 'local' } };

beforeEach(() => {
  useGroupProjectStore.setState({ projects: [], loaded: false, loadError: null });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useUIStore.setState({ explorerTab: 'agents', activeHostId: null });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'Clubhouse', path: '/ch' }] as never });
  vi.spyOn(window.clubhouse.groupProject, 'list').mockResolvedValue([alpha, beta]);
});

describe('GroupProjectsPane, main pane', () => {
  it('shows the hub, and a row opens that group at the group-workspace route', async () => {
    render(<GroupProjectsPane surface="main" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Alpha' }));
    expect(useGroupProjectsNavStore.getState().route).toEqual({ groupId: 'gp-alpha' });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
    expect(await screen.findByTestId('group-project-workspace')).toBeInTheDocument();
    // Board first: no section named.
    expect(await screen.findByTestId('group-project-section-board')).toBeInTheDocument();
  });

  it('goes back to the hub with the view and search it left', async () => {
    useGroupProjectsNavStore.setState({ view: { kind: 'project', projectId: 'p1' }, query: 'beta' });
    render(<GroupProjectsPane surface="main" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Beta' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Back to Group Projects' }));
    expect(await screen.findByRole('button', { name: 'Beta' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search group projects' })).toHaveValue('beta');
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Clubhouse and app-wide');
  });

  it('opens a route set elsewhere, loading the directory first', async () => {
    act(() => openGroupWorkspace({ groupId: 'gp-beta', section: 'members' }));
    render(<GroupProjectsPane surface="main" />);
    expect(await screen.findByTestId('group-project-section-members')).toBeInTheDocument();
    expect(useGroupProjectsNavStore.getState().route).toEqual({ groupId: 'gp-beta', section: 'members' });
  });

  it('says a group is gone when its id is no longer known, and goes back from there', async () => {
    useGroupProjectsNavStore.setState({ route: { groupId: 'gp-gone' } });
    render(<GroupProjectsPane surface="main" />);
    expect(await screen.findByText(/This group project is not on this computer/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Group Projects' }));
    expect(await screen.findByRole('button', { name: 'Alpha' })).toBeInTheDocument();
  });
});

describe('a group opened from another view', () => {
  it('names where it came from, selects Group Projects, and Back restores that view', async () => {
    const restore = vi.fn();
    act(() => openGroupWorkspaceFrom({ groupId: 'gp-alpha' }, { label: 'Canvas', restore }));
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
    render(<GroupProjectsPane surface="main" />);
    // The workspace loads the directory first; its Back button is replaced when it has.
    await screen.findByTestId('group-project-section-board');
    fireEvent.click(screen.getByRole('button', { name: 'Back to Canvas' }));
    expect(restore).toHaveBeenCalledOnce();
    expect(useGroupProjectsNavStore.getState().route).toBeNull();
  });
});

describe('opening Group Projects', () => {
  it('opens the hub for all groups, closes an open group, and keeps the search', () => {
    useGroupProjectsNavStore.setState({ route: { groupId: 'gp-alpha' }, view: { kind: 'project', projectId: 'p1' }, query: 'q' });
    openGroupProjectsHub();
    expect(useGroupProjectsNavStore.getState()).toMatchObject({ route: null, view: { kind: 'all' }, query: 'q' });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
  });

  it('opens one project\'s view', () => {
    openGroupProjectsForProject('p1');
    expect(useGroupProjectsNavStore.getState()).toMatchObject({ route: null, view: { kind: 'project', projectId: 'p1' } });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
  });

  it('opens a group without a section on its default, and keeps a named section', () => {
    openGroupWorkspace({ groupId: 'gp-alpha' });
    expect(useGroupProjectsNavStore.getState().route).toEqual({ groupId: 'gp-alpha' });
    openGroupWorkspace({ groupId: 'gp-alpha', section: 'actions' });
    expect(useGroupProjectsNavStore.getState().route).toEqual({ groupId: 'gp-alpha', section: 'actions' });
  });
});

describe('Settings > Group Projects renders the same UI', () => {
  it('renders the same hub component as the main pane, not a manager of its own', async () => {
    const { unmount } = render(<GroupProjectsPane surface="main" />);
    const main = await screen.findByTestId('group-projects-hub');
    const mainRows = within(main).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    unmount();
    render(<GroupProjectsSettingsView />);
    const settings = await screen.findByTestId('group-projects-hub');
    const settingsRows = within(settings).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    expect(settingsRows).toEqual(mainRows);
    expect(within(settings).getByRole('searchbox', { name: 'Search group projects' })).toBeInTheDocument();
    expect(within(settings).getByRole('heading', { level: 2 })).toHaveTextContent('Group Projects');
  });

  it('opens a group from a row in its workspace in place, Board first, without touching the main route', async () => {
    render(<GroupProjectsSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Beta' }));
    expect(await screen.findByTestId('group-project-section-board')).toBeInTheDocument();
    expect(useGroupProjectsNavStore.getState().route).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Group Projects' }));
    expect(await screen.findByTestId('group-projects-hub')).toBeInTheDocument();
  });

  it('opens the open group in the main view, at the route, leaving Settings', async () => {
    useUIStore.setState({ explorerTab: 'settings' });
    render(<GroupProjectsSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Beta' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open in main view' }));
    expect(useGroupProjectsNavStore.getState().route).toEqual({ groupId: 'gp-beta' });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
  });

  it('keeps its own view and search, apart from the main pane', async () => {
    useGroupProjectsNavStore.setState({ view: { kind: 'project', projectId: 'p1' }, query: 'beta' });
    render(<GroupProjectsSettingsView />);
    expect(await screen.findByRole('button', { name: 'Alpha' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search group projects' })).toHaveValue('');
  });

  it.each(['main', 'settings'] as const)('collapses legacy groups into one row and navigates Review without modifying groups on %s', async (surface) => {
    const legacyOne: GroupProject = { ...alpha, id: 'gp-leg-1', name: 'Legacy One', scope: undefined };
    const legacyTwo: GroupProject = { ...alpha, id: 'gp-leg-2', name: 'Legacy Two', scope: undefined };
    vi.mocked(window.clubhouse.groupProject.list).mockResolvedValue([alpha, legacyOne, legacyTwo]);
    const del = vi.spyOn(window.clubhouse.groupProject, 'delete');
    const upd = vi.spyOn(window.clubhouse.groupProject, 'update');
    const setScope = vi.spyOn(window.clubhouse.groupProject, 'setScope');

    render(surface === 'main' ? <GroupProjectsPane surface="main" /> : <GroupProjectsSettingsView />);
    const alphaRow = await screen.findByRole('button', { name: 'Alpha' });
    expect(alphaRow).not.toHaveTextContent('Scope:');
    expect(alphaRow).not.toHaveTextContent('Computer:');
    const before = JSON.stringify(useGroupProjectStore.getState().projects);

    const legacyRow = screen.getByTestId('group-projects-legacy-row');
    expect(legacyRow).toHaveTextContent('2 group projects need a scope');
    fireEvent.click(within(legacyRow).getByRole('button', { name: 'Review' }));

    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Needs scope review');
    fireEvent.click(screen.getByRole('button', { name: 'Legacy One' }));
    expect(await screen.findByTestId('group-project-workspace')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Group Projects' }));
    expect(await screen.findByRole('heading', { level: 2 })).toHaveTextContent('Needs scope review');
    fireEvent.click(screen.getByRole('button', { name: 'All group projects' }));
    expect(await screen.findByTestId('group-projects-legacy-row')).toHaveTextContent('2 group projects need a scope');

    expect(del).not.toHaveBeenCalled();
    expect(upd).not.toHaveBeenCalled();
    expect(setScope).not.toHaveBeenCalled();
    expect(JSON.stringify(useGroupProjectStore.getState().projects)).toBe(before);
  });
});
