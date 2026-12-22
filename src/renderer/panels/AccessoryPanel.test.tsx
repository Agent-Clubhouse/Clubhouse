import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUIStore } from '../stores/uiStore';
import { useUpdateStore } from '../stores/updateStore';
import { useProjectStore } from '../stores/projectStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { AccessoryPanel, useSettingsCategories } from './AccessoryPanel';

vi.mock('../plugins/plugin-loader', () => ({
  getActiveContext: () => null,
}));
vi.mock('../plugins/plugin-api-factory', () => ({
  createPluginAPI: () => ({}),
}));

function resetStores(opts: { previewChannel?: boolean } = {}) {
  useUIStore.setState({
    explorerTab: 'settings',
  });
  useUpdateStore.setState({
    settings: {
      autoUpdate: true,
      previewChannel: opts.previewChannel ?? false,
      lastCheck: null,
      dismissedVersion: null,
      lastSeenVersion: null,
    },
  });
}

describe('useSettingsCategories', () => {
  beforeEach(() => {
    resetStores();
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(false);
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  });

  const open = () => renderHook(() => useSettingsCategories());
  const labels = (pages: Array<{ label: string }>) => pages.map((page) => page.label);

  it('adds Experimental when isPreviewEligible returns true', async () => {
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
    const { result } = open();
    await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
  });

  it('leaves Experimental out when isPreviewEligible returns false', async () => {
    const { result } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalled());
    expect(labels(result.current.app)).not.toContain('Experimental');
  });

  it('lists the Annex page with Preview off, since Annex is stable (#2811)', async () => {
    const { result } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalled());
    expect(labels(result.current.app)).toEqual(expect.arrayContaining(['Annex Network', 'Move to managed', 'External editor']));
    expect(labels(result.current.app)).not.toContain('Switch agents');
    expect(labels(result.current.app)).not.toContain('Annex control');
  });

  it('re-evaluates preview eligibility when previewChannel changes', async () => {
    const { result, rerender } = open();
    await waitFor(() => expect(window.clubhouse.app.isPreviewEligible).toHaveBeenCalledTimes(1));
    expect(labels(result.current.app)).not.toContain('Experimental');

    // Simulate preview channel being enabled
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
    resetStores({ previewChannel: true });
    rerender();
    await waitFor(() => expect(labels(result.current.app)).toContain('Experimental'));
  });

  it('groups the managed pages after Agents & CLIs, in app settings only (#2750)', () => {
    const { result } = open();
    const app = labels(result.current.app);
    const at = app.indexOf('Instruction blocks');
    expect(at).toBe(app.indexOf('Agents & CLIs') + 1);
    expect(app.slice(at + 1, at + 3)).toEqual(['Skills', 'MCP servers']);
    expect(result.current.project.some((page) => page.group === 'managed')).toBe(false);
  });

  it('lists the Group Projects directory in app settings, not project settings', () => {
    const { result } = open();
    expect(labels(result.current.app)).toContain('Group Projects');
    expect(labels(result.current.project)).not.toContain('Group Projects');
  });

  it('has no Clubhouse MCP page: the Clubhouse MCP always runs, so there is nothing to set', () => {
    const { result } = open();
    expect(labels(result.current.app)).not.toContain('Clubhouse MCP');
  });

  it('adds Goobers only when the goobers experimental flag is on', async () => {
    const off = open();
    await waitFor(() => expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled());
    expect(labels(off.result.current.app)).not.toContain('Goobers');
    off.unmount();

    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ goobers: true });
    const on = open();
    await waitFor(() => expect(labels(on.result.current.app)).toContain('Goobers'));
  });

  it('always lists Dispatcher, whatever its state: the page says why it is off', () => {
    window.clubhouse.dispatcher.get = vi.fn().mockRejectedValue(new Error('IPC down'));
    const { result } = open();
    expect(result.current.app).toContainEqual({ label: 'Dispatcher', page: 'dispatcher' });
  });
});

describe('AccessoryPanel annex plugin sidebar gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing for non-annex-enabled plugin sidebar on remote project', () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    useUIStore.setState({ explorerTab: 'plugin:my-plugin' });
    useProjectStore.setState({ activeProjectId: remoteProjectId });
    usePluginStore.setState({
      plugins: {
        'my-plugin': {
          manifest: { id: 'my-plugin', name: 'My Plugin', contributes: { tab: { label: 'My Plugin', layout: 'sidebar-content' } } },
          status: 'activated',
        } as any,
      },
      modules: {
        'my-plugin': { SidebarPanel: () => <div data-testid="sidebar-panel">Sidebar Content</div> } as any,
      },
    });
    useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [
          { id: 'my-plugin', name: 'My Plugin', status: 'matched', annexEnabled: false, scope: 'project' },
        ],
      },
    });

    const { container } = render(<AccessoryPanel />);
    expect(screen.queryByTestId('sidebar-panel')).not.toBeInTheDocument();
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when plugin not found in match state on remote project', () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    useUIStore.setState({ explorerTab: 'plugin:unknown-plugin' });
    useProjectStore.setState({ activeProjectId: remoteProjectId });
    usePluginStore.setState({
      plugins: {
        'unknown-plugin': {
          manifest: { id: 'unknown-plugin', name: 'Unknown', contributes: { tab: { label: 'Unknown', layout: 'sidebar-content' } } },
          status: 'activated',
        } as any,
      },
      modules: {
        'unknown-plugin': { SidebarPanel: () => <div data-testid="sidebar-panel">Sidebar Content</div> } as any,
      },
    });
    useRemoteProjectStore.setState({
      pluginMatchState: { [satelliteId]: [] },
    });

    const { container } = render(<AccessoryPanel />);
    expect(screen.queryByTestId('sidebar-panel')).not.toBeInTheDocument();
    expect(container.innerHTML).toBe('');
  });

  it('renders sidebar for annex-enabled plugin on remote project', () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    useUIStore.setState({ explorerTab: 'plugin:my-plugin' });
    useProjectStore.setState({ activeProjectId: remoteProjectId });
    usePluginStore.setState({
      plugins: {
        'my-plugin': {
          manifest: { id: 'my-plugin', name: 'My Plugin', contributes: { tab: { label: 'My Plugin', layout: 'sidebar-content' } } },
          status: 'activated',
        } as any,
      },
      modules: {
        'my-plugin': { SidebarPanel: () => <div data-testid="sidebar-panel">Sidebar Content</div> } as any,
      },
    });
    useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [
          { id: 'my-plugin', name: 'My Plugin', status: 'matched', annexEnabled: true, scope: 'project' },
        ],
      },
    });

    render(<AccessoryPanel />);
    // getActiveContext returns null so PluginSidebarPanel returns null, but the wrapper div renders.
    // The key assertion is that the annex gate did NOT block: we should see the sidebar wrapper div.
    expect(screen.queryByTestId('sidebar-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('accessory-plugin-panel')).toBeInTheDocument();
  });

  it('renders sidebar for local (non-remote) project regardless of annex state', () => {
    useUIStore.setState({ explorerTab: 'plugin:my-plugin' });
    useProjectStore.setState({ activeProjectId: 'local-proj-1' });
    usePluginStore.setState({
      plugins: {
        'my-plugin': {
          manifest: { id: 'my-plugin', name: 'My Plugin', contributes: { tab: { label: 'My Plugin', layout: 'sidebar-content' } } },
          status: 'activated',
        } as any,
      },
      modules: {
        'my-plugin': { SidebarPanel: () => <div data-testid="sidebar-panel">Sidebar Content</div> } as any,
      },
    });

    render(<AccessoryPanel />);
    // Not a remote project — annex gate should not apply. Wrapper div should render.
    expect(screen.getByTestId('accessory-plugin-panel')).toBeInTheDocument();
  });
});
