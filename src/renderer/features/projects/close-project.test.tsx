import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { closeProjectFromUi, requestCloseProject, useRemoteCloseStore } from './close-project';
import { RemoteProjectCloseHost } from './RemoteProjectCloseHost';
import { getCommandActions } from '../command-palette/command-actions';
import { useCommandSource } from '../command-palette/use-command-source';
import { ChromeSidebar } from '../../chrome/ChromeSidebar';
import { ProjectRail } from '../../panels/ProjectRail';
import { ProjectSettings } from '../settings/ProjectSettings';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentStore } from '../../stores/agentStore';
import { useChromeStore } from '../../chrome/chromeStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { useToastStore } from '../../stores/toastStore';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';
import { namespacedProjectId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import type { Agent } from '../../../shared/types';

vi.mock('../../plugins/PluginDialog', () => ({ showConfirmDialog: vi.fn() }));
const projects = [
  { id: 'p1', name: 'Alpha', path: '/synthetic/alpha' },
  { id: 'p2', name: 'Beta', path: '/synthetic/beta' },
];
const agents: Record<string, Agent> = {
  a: { id: 'a', projectId: 'p1', name: 'a', kind: 'durable', status: 'running', color: 'blue' },
  b: { id: 'b', projectId: 'p2', name: 'b', kind: 'quick', status: 'running', color: 'blue' },
};
const realRemoveProject = useProjectStore.getState().removeProject;

beforeEach(() => {
  useProjectStore.setState({ projects, activeProjectId: 'p1', projectIcons: {}, gitStatus: { p1: true, p2: true }, removeProject: realRemoveProject });
  useUIStore.setState({ explorerTab: 'agents', previousExplorerTab: null, activeHostId: null, settingsContext: 'app' });
  useAgentStore.setState({ agents, activeAgentId: null, agentSettingsOpenFor: null });
  useChromeStore.setState({ projectSort: 'manual', pinnedProjectIds: [], inactiveProjectIds: [], projectScopeId: null, collapsedProjectIds: [], idleDays: 0 });
  usePluginStore.setState({ plugins: {}, appEnabled: [] });
  useToastStore.setState({ toasts: [] });
  vi.spyOn(window.clubhouse.project, 'remove').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.project, 'resetProject');
  vi.spyOn(window.clubhouse.agent, 'killAgent');
  vi.spyOn(window.clubhouse.pty, 'kill');
  vi.mocked(showConfirmDialog).mockReturnValue({ promise: Promise.resolve(true), cleanup: vi.fn() });
});

function openClose(surface: 'sidebar' | 'classic' | 'settings') {
  if (surface === 'sidebar') {
    render(<ChromeSidebar />);
    fireEvent.click(screen.getByTestId('project-menu-button-p2'));
    fireEvent.click(screen.getByTestId('project-menu-close-project'));
  } else if (surface === 'classic') {
    render(<ProjectRail />);
    fireEvent.contextMenu(screen.getByTestId('project-p2').parentElement!);
    fireEvent.click(screen.getByTestId('ctx-close-project'));
  } else {
    useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'agents', settingsContext: 'p2', settingsSubPage: 'project' });
    render(<ProjectSettings projectId="p2" />);
    fireEvent.click(screen.getByText('Close…'));
  }
}

describe('shared non-destructive Close project', () => {
  it.each(['sidebar', 'classic', 'settings'] as const)('%s confirms and unregisters the clicked project while preserving running agents/files', async (surface) => {
    openClose(surface);
    await waitFor(() => expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p2'));
    await waitFor(() => expect(useProjectStore.getState().projects.map((item) => item.id)).toEqual(['p1']));
    expect(showConfirmDialog).toHaveBeenCalledWith('Close this project? Project-specific settings may need to be reconfigured.');
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useAgentStore.getState().agents).toEqual(agents);
    expect(window.clubhouse.project.resetProject).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
    expect(window.clubhouse.pty.kill).not.toHaveBeenCalled();
    await act(async () => {});
  });
  it.each(['sidebar', 'classic', 'settings'] as const)('%s cancellation leaves registration, settings and running agents untouched', async (surface) => {
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: Promise.resolve(false), cleanup: vi.fn() });
    openClose(surface);
    await act(async () => {});
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    expect(useProjectStore.getState().projects).toEqual(projects);
    expect(useAgentStore.getState().agents).toEqual(agents);
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useUIStore.getState().explorerTab).toBe(surface === 'settings' ? 'settings' : 'agents');
  });
  it('keeps the captured project when selection changes during confirmation', async () => {
    let resolve!: (value: boolean) => void;
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: new Promise((done) => { resolve = done; }), cleanup: vi.fn() });
    useProjectStore.setState({ activeProjectId: 'p2' });
    const close = requestCloseProject('p2');
    useProjectStore.setState({ activeProjectId: 'p1' });
    resolve(true);
    expect(await close).toBe(true);
    expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p2');
    expect(useProjectStore.getState().projects.map((item) => item.id)).toEqual(['p1']);
  });
  it('shows a fixed failure and keeps registration on rejected removal', async () => {
    vi.spyOn(window.clubhouse.project, 'remove').mockRejectedValue(new Error('private path'));
    expect(await requestCloseProject('p2')).toBe(false);
    expect(useProjectStore.getState().projects).toEqual(projects);
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe('Could not close the project. Try again.');
  });

  it.each(['agents', 'other-project-settings'] as const)('does not navigate after pending removal when the user chooses %s', async (destination) => {
    let resolve!: () => void;
    vi.spyOn(window.clubhouse.project, 'remove').mockImplementation(() => new Promise((done) => { resolve = done; }));
    openClose('settings');
    await waitFor(() => expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p2'));
    expect(useUIStore.getState().explorerTab).toBe('agents');
    act(() => {
      if (destination === 'other-project-settings') useUIStore.getState().openProjectSettings('p1');
      else useUIStore.getState().setExplorerTab('agents');
    });
    await act(async () => { resolve(); });
    expect(useUIStore.getState().explorerTab).toBe(destination === 'agents' ? 'agents' : 'settings');
    if (destination === 'other-project-settings') {
      expect(useUIStore.getState()).toMatchObject({ settingsContext: 'p1', settingsSubPage: 'project' });
    }
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['p1']);
  });

  it('does not close another settings scope opened during confirmation', async () => {
    let resolve!: (value: boolean) => void;
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: new Promise((done) => { resolve = done; }), cleanup: vi.fn() });
    openClose('settings');
    act(() => useUIStore.getState().openProjectSettings('p1'));
    await act(async () => { resolve(true); });
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: 'p1', settingsSubPage: 'project' });
    expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p2');
  });
});

const studio = { id: 'sat', alias: 'Studio', fingerprint: 'AA:BB', state: 'connected' } as SatelliteConnection;

/** Each prepares the entry point, then returns the keypress or the palette selection. */
const keyboardEntries = {
  shortcut: () => () => getCommandActions().find((action) => action.id === 'close-project')!.execute(),
  palette: () => {
    const { result } = renderHook(() => useCommandSource());
    return () => result.current.find((item) => item.id === 'action:close-project')!.execute();
  },
};

async function closeFrom(entry: keyof typeof keyboardEntries) {
  const execute = keyboardEntries[entry]();
  await act(async () => { execute(); });
}

describe.each(['shortcut', 'palette'] as const)('Close project from the %s', (entry) => {
  beforeEach(() => {
    useRemoteCloseStore.setState({ target: null });
    useAnnexClientStore.setState({ satellites: [] });
    vi.mocked(showConfirmDialog).mockClear();
  });

  it('asks first and removes only after confirmation', async () => {
    let resolve!: (value: boolean) => void;
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: new Promise((done) => { resolve = done; }), cleanup: vi.fn() });
    await closeFrom(entry);
    expect(showConfirmDialog).toHaveBeenCalledWith('Close this project? Project-specific settings may need to be reconfigured.');
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    await act(async () => { resolve(true); });
    expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p1');
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['p2']);
    expect(useAgentStore.getState().agents).toEqual(agents);
  });

  it('leaves the project in place when cancelled', async () => {
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: Promise.resolve(false), cleanup: vi.fn() });
    await closeFrom(entry);
    expect(showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    expect(useProjectStore.getState().projects).toEqual(projects);
  });

  it('shows the close error when removal is rejected', async () => {
    vi.spyOn(window.clubhouse.project, 'remove').mockRejectedValue(new Error('private path'));
    await closeFrom(entry);
    await waitFor(() => expect(useToastStore.getState().toasts.at(-1)?.message).toBe('Could not close the project. Try again.'));
    expect(useProjectStore.getState().projects).toEqual(projects);
  });

  it("opens the other computer's close dialog for a remote project", async () => {
    const remoteId = namespacedProjectId('sat', 'far');
    useProjectStore.setState({ activeProjectId: remoteId });
    useAnnexClientStore.setState({ satellites: [studio] });
    window.clubhouse.annexClient.projectManagement = vi.fn().mockResolvedValue({ status: 'completed', computer: 'Studio' });
    render(<RemoteProjectCloseHost />);
    await closeFrom(entry);
    expect(screen.getByRole('dialog', { name: 'Close project on Studio' })).toBeInTheDocument();
    expect(window.clubhouse.annexClient.projectManagement).toHaveBeenCalledWith('sat', 'preview', { projectId: 'far' });
    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Done'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Close project from the sidebar menu on another computer', () => {
  it("opens the same close dialog", async () => {
    useRemoteCloseStore.setState({ target: null });
    const remoteId = namespacedProjectId('sat', 'far');
    useAnnexClientStore.setState({ satellites: [studio] });
    useRemoteProjectStore.setState({ satelliteProjects: { sat: [{ id: remoteId, name: 'Far', path: '/synthetic/far', remote: true, satelliteId: 'sat', satelliteName: 'Studio' }] as never } });
    window.clubhouse.annexClient.projectManagement = vi.fn().mockResolvedValue({ status: 'completed', computer: 'Studio' });
    render(<><ChromeSidebar /><RemoteProjectCloseHost /></>);
    fireEvent.click(screen.getByTestId(`project-menu-button-${remoteId}`));
    await act(async () => { fireEvent.click(screen.getByTestId('project-menu-close-project')); });
    expect(screen.getAllByRole('dialog', { name: 'Close project on Studio' })).toHaveLength(1);
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    useRemoteProjectStore.setState({ satelliteProjects: {} });
    useAnnexClientStore.setState({ satellites: [] });
  });
});

describe("Close project while one of its settings pages is open", () => {
  const openSettings = (context: string, subPage: 'project' | 'plugins') => useUIStore.setState({
    explorerTab: 'settings', previousExplorerTab: 'plugin:terminal', settingsContext: context, settingsSubPage: subPage,
  });
  const entries = {
    'sidebar menu': { target: 'p2', close: async () => { await act(async () => { closeProjectFromUi('p2'); }); } },
    'classic rail menu': { target: 'p2', close: async () => { openClose('classic'); await act(async () => {}); } },
    shortcut: { target: 'p1', close: () => closeFrom('shortcut') },
    palette: { target: 'p1', close: () => closeFrom('palette') },
  };

  describe.each(Object.keys(entries) as Array<keyof typeof entries>)('from the %s', (entry) => {
    const { target, close } = entries[entry];

    it.each(['project', 'plugins'] as const)('returns to the previous view from the %s page', async (subPage) => {
      openSettings(target, subPage);
      await close();
      expect(window.clubhouse.project.remove).toHaveBeenCalledWith(target);
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'plugin:terminal', previousExplorerTab: null, settingsContext: 'app' });
    });

    it('stays put when cancelled', async () => {
      vi.mocked(showConfirmDialog).mockReturnValue({ promise: Promise.resolve(false), cleanup: vi.fn() });
      openSettings(target, 'project');
      await close();
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: target });
    });

    it("stays on another project's settings", async () => {
      const other = target === 'p1' ? 'p2' : 'p1';
      openSettings(other, 'project');
      await close();
      expect(window.clubhouse.project.remove).toHaveBeenCalledWith(target);
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: other });
    });
  });
});
