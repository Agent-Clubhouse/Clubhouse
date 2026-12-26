import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PluginListSettings } from './PluginListSettings';
import { usePluginStore } from '../../plugins/plugin-store';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { DEPRECATED_PLUGIN_API_VERSIONS } from '../../../shared/marketplace-types';
import { useUIStore } from '../../stores/uiStore';
import { useBadgeStore } from '../../stores/badgeStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePluginUpdateStore } from '../../stores/pluginUpdateStore';
import { activatePlugin, deactivatePlugin, startPlugin, stopPlugin } from '../../plugins/plugin-loader';

// Mock plugin-loader to avoid side effects
const mockAnswerByTurningOn = vi.fn(async (..._args: unknown[]) => {});
const mockApprove = vi.fn(async (..._args: unknown[]) => {});
const mockRefreshCommunityPlugins = vi.fn(async () => ({ discovered: [] as string[], refreshed: [] as string[], activated: [] as string[], incompatible: [] as string[] }));
vi.mock('../../plugins/plugin-loader', () => ({
  activatePlugin: vi.fn(async () => {}),
  answerByTurningOn: (...args: unknown[]) => mockAnswerByTurningOn(...args),
  approvePluginPermissions: (...args: unknown[]) => mockApprove(...args),
  rejectPluginPermissions: vi.fn(),
  deactivatePlugin: vi.fn(async () => {}),
  startPlugin: vi.fn(async () => {}),
  stopPlugin: vi.fn(async () => {}),
  refreshCommunityPlugins: (...args: unknown[]) => mockRefreshCommunityPlugins(...args),
}));

vi.mock('../../plugins/PluginDialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../plugins/PluginDialog')>()),
  showConfirmDialog: vi.fn(),
}));

// Mock the marketplace dialog to avoid nested async fetching
vi.mock('./PluginMarketplaceDialog', () => ({
  PluginMarketplaceDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="mock-marketplace-dialog">
      <button onClick={onClose}>Close Marketplace</button>
    </div>
  ),
}));

beforeEach(() => {
  usePluginStore.setState({
    plugins: {
      'test-builtin': {
        manifest: {
          id: 'test-builtin',
          name: 'Test Builtin',
          version: '1.0.0',
          engine: { api: 0.9 },
          scope: 'project',
        },
        status: 'activated',
        source: 'builtin',
        pluginPath: '/builtin/test',
      },
    },
    projectEnabled: {},
    appEnabled: ['test-builtin'],
    modules: {},
    safeModeActive: false,
    pluginSettings: {},
    externalPluginsEnabled: false,
    permissionViolations: [],
  });

  useUIStore.setState({
    settingsContext: 'app',
  } as any);

  useProjectStore.setState({
    activeProjectId: null,
    projects: [],
  } as any);

  usePluginUpdateStore.setState({
    updates: [],
    incompatibleUpdates: [],
    checking: false,
    lastCheck: null,
    updating: {},
    error: null,
    updateErrors: {},
    dismissed: false,
  });
});

describe('PluginListSettings', () => {
  it('remembers a built-in turned off, and turned on again (#6414)', async () => {
    const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    const files = { ...usePluginStore.getState().plugins['test-builtin'], manifest: { id: 'files', name: 'Files', version: '1.0.0', engine: { api: 0.9 }, scope: 'project' as const } };
    usePluginStore.setState({ plugins: { files }, appEnabled: ['files', 'my-plugin'] });
    const saved = (key: string) => storageWrite.mock.calls.map(([req]) => req).filter((req) => req.key === key).at(-1)?.value;
    render(<PluginListSettings />);

    fireEvent.click(screen.getByRole('switch', { name: 'Files' }));
    await waitFor(() => expect(saved('app-disabled-builtins')).toEqual(['files']));
    expect(saved('app-enabled')).toEqual(['my-plugin']);

    fireEvent.click(screen.getByRole('switch', { name: 'Files' }));
    await waitFor(() => expect(saved('app-disabled-builtins')).toEqual([]));
    expect(saved('app-enabled')).toEqual(['my-plugin', 'files']);
  });

  it.each(['app', 'proj-1'])('marks a plugin off before stopping it (%s)', async (settingsContext) => {
    vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    useUIStore.setState({ settingsContext });
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'One', path: '/p1' }] } as any);
    usePluginStore.setState({ projectEnabled: { 'proj-1': ['test-builtin'] } });
    const isOn = () => {
      const { appEnabled, projectEnabled } = usePluginStore.getState();
      return (settingsContext === 'app' ? appEnabled : projectEnabled['proj-1']).includes('test-builtin');
    };
    let onWhenStopped: boolean | undefined;
    // The app's switch stops it everywhere, a project's switch only there.
    const [stop, other] = settingsContext === 'app' ? [stopPlugin, deactivatePlugin] : [deactivatePlugin, stopPlugin];
    vi.mocked(stop).mockImplementation(async () => { onWhenStopped = isOn(); });
    render(<PluginListSettings />);
    expect(isOn()).toBe(true);

    fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));

    await waitFor(() => expect(onWhenStopped).toBe(false));
    expect(stop).toHaveBeenCalledWith(...(settingsContext === 'app' ? ['test-builtin'] : ['test-builtin', 'proj-1']));
    expect(other).not.toHaveBeenCalled();
  });

  it("clears a plugin's badges in the project it is turned off in, and only there", async () => {
    vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    useUIStore.setState({ settingsContext: 'proj-1' });
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'One', path: '/p1' }] } as any);
    usePluginStore.setState({ projectEnabled: { 'proj-1': ['test-builtin'] } });
    useBadgeStore.setState({ badges: {} });
    const { setBadge } = useBadgeStore.getState();
    for (const projectId of ['proj-1', 'proj-2']) setBadge('plugin:test-builtin:new', 'count', 1, { kind: 'explorer-tab', projectId, tabId: 'files' });
    setBadge('plugin:test-builtin:new', 'count', 1, { kind: 'app-plugin', pluginId: 'test-builtin' });
    render(<PluginListSettings />);

    fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));

    await waitFor(() => expect(Object.values(useBadgeStore.getState().badges).map(({ target }) => target)).toEqual([
      { kind: 'explorer-tab', projectId: 'proj-2', tabId: 'files' }, { kind: 'app-plugin', pluginId: 'test-builtin' },
    ]));
  });

  it('saves that a plugin is off while it still stops', async () => {
    const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    let release!: () => void;
    vi.mocked(stopPlugin).mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    render(<PluginListSettings />);

    fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));

    await waitFor(() => expect(storageWrite).toHaveBeenCalledWith(expect.objectContaining({ key: 'app-enabled', value: [] })));
    expect(stopPlugin).toHaveBeenCalledWith('test-builtin');
    release();
  });

  describe('in a project, while a plugin starts slowly', () => {
    const saves = () => vi.mocked(window.clubhouse.plugin.storageWrite).mock.calls
      .map(([req]) => req).filter((req) => req.key === 'project-enabled-proj-1').map((req) => req.value);
    let finish: Array<() => void>;

    beforeEach(() => {
      finish = [];
      vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
      vi.mocked(activatePlugin).mockImplementation(() => new Promise<void>((resolve) => { finish.push(resolve); }));
      const builtin = usePluginStore.getState().plugins['test-builtin'];
      const other = { ...builtin, manifest: { ...builtin.manifest, id: 'other', name: 'Other' } };
      useUIStore.setState({ settingsContext: 'proj-1' });
      useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'One', path: '/p1' }] } as any);
      usePluginStore.setState({ plugins: { 'test-builtin': builtin, other }, appEnabled: ['test-builtin', 'other'] });
      render(<PluginListSettings />);
    });

    it('saves that it is off when it was turned off meanwhile', async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));
      await waitFor(() => expect(finish).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Test Builtin' })).toBeChecked());
      fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));
      await waitFor(() => expect(saves()).toEqual([[]]));

      await act(async () => { finish[0](); });

      await waitFor(() => expect(saves()).toEqual([[], []]));
    });

    it('saves both of two plugins turned on together', async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));
      fireEvent.click(screen.getByRole('switch', { name: 'Other' }));
      await waitFor(() => expect(finish).toHaveLength(2));

      await act(async () => { for (const each of finish) each(); });

      await waitFor(() => expect(saves()).toHaveLength(2));
      expect([...saves()[1] as string[]].sort()).toEqual(['other', 'test-builtin']);
    });
  });

  it('reloads local plugins for the open project on a paired computer', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
    useProjectStore.setState({ activeProjectId: 'remote||host||proj-1' } as any);
    usePluginStore.setState({ externalPluginsEnabled: true });
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await waitFor(() => expect(mockRefreshCommunityPlugins).toHaveBeenCalledWith({
      activeProjectId: 'remote||host||proj-1', activeProjectPath: '__remote__', reloadActive: true,
    }));
  });

  it.each([
    ['this computer', 'proj-1', '/p1'],
    ['a paired computer', 'remote||host||proj-1', '__remote__'],
  ])('starts a plugin turned on for the app in the open project on %s too', async (_where, activeProjectId, activeProjectPath) => {
    vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    useProjectStore.setState({ activeProjectId, projects: [{ id: 'proj-1', name: 'One', path: '/p1' }] } as any);
    usePluginStore.setState({ appEnabled: [] });
    render(<PluginListSettings />);

    fireEvent.click(screen.getByRole('switch', { name: 'Test Builtin' }));

    await waitFor(() => expect(startPlugin).toHaveBeenCalledExactlyOnceWith('test-builtin', { activeProjectId, activeProjectPath }));
    expect(usePluginStore.getState().appEnabled).toContain('test-builtin');
  });

  it('turns a plugin off and stops it everywhere before deleting it', async () => {
    const steps: string[] = [];
    const isOn = () => usePluginStore.getState().appEnabled.includes('mine');
    vi.mocked(showConfirmDialog).mockReturnValue({ promise: Promise.resolve(true) } as ReturnType<typeof showConfirmDialog>);
    vi.mocked(stopPlugin).mockImplementation(async (id) => { steps.push(`stop ${id}, ${isOn() ? 'on' : 'off'}`); });
    window.clubhouse.plugin.uninstall = vi.fn(async () => { steps.push('delete'); });
    vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    const mine = { manifest: { id: 'mine', name: 'Mine', version: '1.0.0', engine: { api: 0.9 }, scope: 'project' as const }, status: 'activated' as const, source: 'community' as const, pluginPath: '/plugins/mine' };
    usePluginStore.setState({ plugins: { mine }, appEnabled: ['mine'], projectEnabled: { 'proj-1': ['mine'] }, externalPluginsEnabled: true });
    render(<PluginListSettings />);

    fireEvent.click(screen.getByRole('button', { name: 'Uninstall Mine' }));

    await waitFor(() => expect(usePluginStore.getState().plugins.mine).toBeUndefined());
    expect(steps).toEqual(['stop mine, off', 'delete']);
  });

  it('renders the marketplace button in app context', () => {
    render(<PluginListSettings />);
    expect(screen.getByTestId('marketplace-button')).toBeInTheDocument();
    expect(screen.getByText('Browse marketplace')).toBeInTheDocument();
  });

  it('does not render marketplace button in project context', () => {
    useUIStore.setState({ settingsContext: 'project-123' } as any);
    render(<PluginListSettings />);
    expect(screen.queryByTestId('marketplace-button')).not.toBeInTheDocument();
  });

  it('opens marketplace dialog when button is clicked', () => {
    render(<PluginListSettings />);

    expect(screen.queryByTestId('mock-marketplace-dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('marketplace-button'));
    expect(screen.getByTestId('mock-marketplace-dialog')).toBeInTheDocument();
  });

  it('closes marketplace dialog when close callback fires', () => {
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('marketplace-button'));
    expect(screen.getByTestId('mock-marketplace-dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Close Marketplace'));
    expect(screen.queryByTestId('mock-marketplace-dialog')).not.toBeInTheDocument();
  });

  it('renders the Workshop link', () => {
    render(<PluginListSettings />);
    expect(screen.getByTestId('workshop-link')).toBeInTheDocument();
  });

  it('shows "Official" in the meta line for marketplace source plugins', () => {
    usePluginStore.setState({
      plugins: {
        'market-plug': {
          manifest: {
            id: 'market-plug',
            name: 'Market Plugin',
            version: '1.0.0',
            engine: { api: 0.9 },
            scope: 'app',
          },
          status: 'activated',
          source: 'marketplace',
          pluginPath: '/plugins/market-plug',
        },
      },
      appEnabled: ['market-plug'],
      externalPluginsEnabled: true,
    } as any);

    render(<PluginListSettings />);
    expect(screen.getByTestId('plugin-meta-market-plug')).toHaveTextContent('Official · 1.0.0');
  });

  it('shows "Community" in the meta line for community source plugins', () => {
    usePluginStore.setState({
      plugins: {
        'comm-plug': {
          manifest: {
            id: 'comm-plug',
            name: 'Community Plugin',
            version: '1.0.0',
            engine: { api: 0.9 },
            scope: 'app',
          },
          status: 'activated',
          source: 'community',
          pluginPath: '/plugins/comm-plug',
        },
      },
      appEnabled: ['comm-plug'],
      externalPluginsEnabled: true,
    } as any);

    render(<PluginListSettings />);
    expect(screen.getByTestId('plugin-meta-comm-plug')).toHaveTextContent('Community · 1.0.0');
    expect(screen.getByTestId('plugin-meta-comm-plug')).not.toHaveTextContent('Official');
  });

  it('renders the local plugins "Reload" button in app context', () => {
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);
    expect(screen.getByTestId('scan-plugins-button')).toBeInTheDocument();
    expect(screen.getByTestId('scan-plugins-button')).toHaveTextContent('Reload');
    expect(screen.getByText('Local plugins')).toBeInTheDocument();
  });

  it('calls refreshCommunityPlugins when scan button is clicked', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: ['new-plug-1'], refreshed: [], activated: [], incompatible: [] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText(/1 new plugin\(s\) found/);
  });

  it('shows up-to-date message when refresh finds only existing plugins', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: ['existing-plug'], activated: [], incompatible: [] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText('1 plugin(s) up to date.');
  });

  it('does not count plugins waiting for approval as up to date', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: ['waiting-plug', 'current-plug'], activated: [], incompatible: [] });
    usePluginStore.setState({
      plugins: {
        'waiting-plug': {
          manifest: { id: 'waiting-plug', name: 'Waiting Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
          status: 'pending-approval', source: 'community', pluginPath: '/plugins/waiting-plug',
        },
        'current-plug': {
          manifest: { id: 'current-plug', name: 'Current Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
          status: 'activated', source: 'community', pluginPath: '/plugins/current-plug',
        },
      },
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText('1 plugin waiting for approval.');
    expect(screen.queryByText(/up to date/)).not.toBeInTheDocument();
  });

  it('shows no plugins message when nothing found', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText('No plugins found.');
  });

  it('shows activated count when plugins are reactivated', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: ['plug-a'], activated: ['plug-a'], incompatible: [] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText(/1 plugin\(s\) activated/);
  });

  it('shows incompatible count when plugins fail validation', async () => {
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: ['bad-plug'] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);
    render(<PluginListSettings />);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText(/1 plugin\(s\) incompatible/);
  });

  it('asks for a reload from the button only, and says how many plugins could not reload (#1679)', async () => {
    mockRefreshCommunityPlugins.mockClear();
    mockRefreshCommunityPlugins.mockResolvedValue({
      discovered: [], refreshed: [], activated: [], incompatible: [], failed: ['a', 'b'],
    } as never);
    usePluginStore.setState({ externalPluginsEnabled: true } as any);
    render(<PluginListSettings />);
    // The refresh on mount does not restart anything.
    expect(mockRefreshCommunityPlugins.mock.calls).toEqual([[expect.not.objectContaining({ reloadActive: true })]]);

    fireEvent.click(screen.getByTestId('scan-plugins-button'));

    await screen.findByText('2 plugins couldn’t reload.');
    expect(mockRefreshCommunityPlugins).toHaveBeenLastCalledWith(expect.objectContaining({ reloadActive: true }));
  });

  it('auto-refreshes community plugins on mount when external plugins are enabled', async () => {
    mockRefreshCommunityPlugins.mockClear();
    mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
    usePluginStore.setState({
      externalPluginsEnabled: true,
    } as any);

    render(<PluginListSettings />);

    // refreshCommunityPlugins should be called on mount without user interaction
    await vi.waitFor(() => {
      expect(mockRefreshCommunityPlugins).toHaveBeenCalled();
    });
  });

  it('does not auto-refresh on mount when external plugins are disabled', async () => {
    mockRefreshCommunityPlugins.mockClear();
    usePluginStore.setState({
      externalPluginsEnabled: false,
    } as any);

    render(<PluginListSettings />);
    // render() has already run the mount effect; this also drains a call
    // deferred by a microtask.
    await act(async () => {});

    expect(screen.getByRole('switch', { name: 'Allow external plugins' })).toHaveAttribute('aria-checked', 'false');
    expect(mockRefreshCommunityPlugins).not.toHaveBeenCalled();
  });

  // ── Mission 69: external master toggle should auto-discover ──────────
  describe('Mission 69 — external master toggle persistence', () => {
    it('auto-refreshes community plugins when toggling external from off→on', async () => {
      mockRefreshCommunityPlugins.mockClear();
      mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
      usePluginStore.setState({ externalPluginsEnabled: false } as any);
      render(<PluginListSettings />);

      // Reset call count after mount-time effects
      mockRefreshCommunityPlugins.mockClear();

      fireEvent.click(screen.getByRole('switch', { name: 'Allow external plugins' }));

      await vi.waitFor(() => {
        expect(mockRefreshCommunityPlugins).toHaveBeenCalled();
      });
    });

    it('does NOT auto-refresh when toggling external from on→off', async () => {
      mockRefreshCommunityPlugins.mockClear();
      mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
      usePluginStore.setState({ externalPluginsEnabled: true } as any);
      render(<PluginListSettings />);

      // Wait for the on-mount auto-refresh, then clear
      await vi.waitFor(() => {
        expect(mockRefreshCommunityPlugins).toHaveBeenCalled();
      });
      mockRefreshCommunityPlugins.mockClear();

      // Hold the flag write: the handler decides whether to refresh after it.
      let finishWrite!: () => void;
      const heldWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
      const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockReturnValue(heldWrite);

      try {
        const toggle = screen.getByRole('switch', { name: 'Allow external plugins' });
        fireEvent.click(toggle);

        expect(toggle).toHaveAttribute('aria-checked', 'false');
        expect(storageWrite).toHaveBeenCalledExactlyOnceWith({
          pluginId: '_system',
          scope: 'global',
          key: 'external-plugins-enabled',
          value: false,
        });

        // The handler is already awaiting the write, so the rest of it has run
        // by the time act() returns.
        await act(async () => { finishWrite(); });

        expect(mockRefreshCommunityPlugins).not.toHaveBeenCalled();
      } finally {
        // Release the handler if an assertion above failed first.
        finishWrite();
        storageWrite.mockRestore();
      }
    });

    it('passes active project context to refreshCommunityPlugins on auto-discover', async () => {
      mockRefreshCommunityPlugins.mockClear();
      mockRefreshCommunityPlugins.mockResolvedValue({ discovered: [], refreshed: [], activated: [], incompatible: [] });
      useProjectStore.setState({
        activeProjectId: 'proj-99',
        projects: [{ id: 'proj-99', name: 'Test Proj', path: '/path/to/proj-99' } as any],
      } as any);
      usePluginStore.setState({ externalPluginsEnabled: false } as any);
      render(<PluginListSettings />);
      mockRefreshCommunityPlugins.mockClear();

      fireEvent.click(screen.getByRole('switch', { name: 'Allow external plugins' }));

      await vi.waitFor(() => {
        expect(mockRefreshCommunityPlugins).toHaveBeenCalledWith({
          activeProjectId: 'proj-99',
          activeProjectPath: '/path/to/proj-99',
        });
      });
    });

    it('persists external master flag value via storageWrite on toggle', async () => {
      const mockStorageWrite = vi.fn().mockResolvedValue(undefined);
      (window as any).clubhouse = {
        ...(window as any).clubhouse,
        plugin: {
          ...(window as any).clubhouse?.plugin,
          storageWrite: mockStorageWrite,
        },
      };
      usePluginStore.setState({ externalPluginsEnabled: false } as any);
      render(<PluginListSettings />);

      fireEvent.click(screen.getByRole('switch', { name: 'Allow external plugins' }));

      await vi.waitFor(() => {
        expect(mockStorageWrite).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginId: '_system',
            scope: 'global',
            key: 'external-plugins-enabled',
            value: true,
          }),
        );
      });
    });
  });

  describe('check for updates UI', () => {
    it('renders "Check for updates" button in app context with external plugins enabled', () => {
      usePluginStore.setState({
        externalPluginsEnabled: true,
      } as any);
      render(<PluginListSettings />);
      expect(screen.getByTestId('check-updates-button')).toBeInTheDocument();
      expect(screen.getByText('Check for updates')).toBeInTheDocument();
    });

    it('shows "Checking..." when check is in progress', () => {
      usePluginStore.setState({
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({ checking: true });
      render(<PluginListSettings />);
      expect(screen.getByText('Checking…')).toBeInTheDocument();
    });

    it('shows last check time when available', () => {
      usePluginStore.setState({
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({ lastCheck: '2026-03-01T12:00:00Z' });
      render(<PluginListSettings />);
      expect(screen.getByTestId('last-check-time')).toBeInTheDocument();
    });

    it('shows "Update All" button when multiple updates available', () => {
      usePluginStore.setState({
        plugins: {
          'plug-a': {
            manifest: { id: 'plug-a', name: 'Plugin A', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
            status: 'activated', source: 'community', pluginPath: '/plugins/plug-a',
          },
          'plug-b': {
            manifest: { id: 'plug-b', name: 'Plugin B', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
            status: 'activated', source: 'community', pluginPath: '/plugins/plug-b',
          },
        },
        appEnabled: ['plug-a', 'plug-b'],
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({
        updates: [
          { pluginId: 'plug-a', pluginName: 'Plugin A', currentVersion: '1.0.0', latestVersion: '2.0.0', assetUrl: '', sha256: '', size: 0, api: 0.9 },
          { pluginId: 'plug-b', pluginName: 'Plugin B', currentVersion: '1.0.0', latestVersion: '2.0.0', assetUrl: '', sha256: '', size: 0, api: 0.9 },
        ],
      });
      render(<PluginListSettings />);
      expect(screen.getByTestId('update-all-button')).toBeInTheDocument();
    });

    it('shows a per-plugin update line and button when update available', () => {
      usePluginStore.setState({
        plugins: {
          'updatable': {
            manifest: { id: 'updatable', name: 'Updatable Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
            status: 'activated', source: 'marketplace', pluginPath: '/plugins/updatable',
          },
        },
        appEnabled: ['updatable'],
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({
        updates: [
          { pluginId: 'updatable', pluginName: 'Updatable Plugin', currentVersion: '1.0.0', latestVersion: '2.0.0', assetUrl: '', sha256: '', size: 0, api: 0.9 },
        ],
      });
      render(<PluginListSettings />);
      expect(screen.getByTestId('update-badge-updatable')).toBeInTheDocument();
      expect(screen.getByTestId('update-btn-updatable')).toBeInTheDocument();
      expect(screen.getByText('Version 2.0.0 is available.')).toBeInTheDocument();
    });

    it('says when an update asks for permissions that need approval', () => {
      usePluginStore.setState({
        plugins: {
          'updatable': {
            manifest: { id: 'updatable', name: 'Updatable Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app', permissions: ['storage'] },
            status: 'activated', source: 'marketplace', pluginPath: '/plugins/updatable',
          },
        },
        appEnabled: ['updatable'],
        externalPluginsEnabled: true,
      } as any);
      const update = { pluginId: 'updatable', pluginName: 'Updatable Plugin', currentVersion: '1.0.0', latestVersion: '2.0.0', assetUrl: '', sha256: '', size: 0, api: 0.9 };
      usePluginUpdateStore.setState({ updates: [{ ...update, permissions: ['storage', 'commands', 'process'] }] });
      render(<PluginListSettings />);
      expect(screen.getByTestId('update-badge-updatable')).toHaveTextContent('Version 2.0.0 is available. It asks for more permissions: process.');
    });

    it.each(['app', 'proj-1'])('settles permissions before a plugin is turned on in %s settings', async (settingsContext) => {
      mockAnswerByTurningOn.mockClear();
      useUIStore.setState({ settingsContext } as any);
      usePluginStore.setState({
        plugins: {
          'local-plug': {
            manifest: { id: 'local-plug', name: 'Local Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'dual', permissions: ['storage'] },
            status: 'registered', source: 'community', pluginPath: '/plugins/local-plug',
          },
        },
        appEnabled: settingsContext === 'app' ? [] : ['local-plug'],
        projectEnabled: {},
        externalPluginsEnabled: true,
      } as any);
      render(<PluginListSettings />);
      await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Local Plugin' })); });
      expect(mockAnswerByTurningOn).toHaveBeenCalledExactlyOnceWith('local-plug');
    });

    it('shows update phase line when plugin is being updated', () => {
      usePluginStore.setState({
        plugins: {
          'updating-plug': {
            manifest: { id: 'updating-plug', name: 'Updating Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
            status: 'activated', source: 'community', pluginPath: '/plugins/updating-plug',
          },
        },
        appEnabled: ['updating-plug'],
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({
        updates: [
          { pluginId: 'updating-plug', pluginName: 'Updating Plugin', currentVersion: '1.0.0', latestVersion: '2.0.0', assetUrl: '', sha256: '', size: 0, api: 0.9 },
        ],
        updating: { 'updating-plug': 'downloading' },
      });
      render(<PluginListSettings />);
      expect(screen.getByTestId('update-phase-updating-plug')).toBeInTheDocument();
      expect(screen.getByText('Downloading…')).toBeInTheDocument();
      // Update button should be hidden during update
      expect(screen.queryByTestId('update-btn-updating-plug')).not.toBeInTheDocument();
    });

    it('shows update error inline on the plugin row', () => {
      usePluginStore.setState({
        plugins: {
          'error-plug': {
            manifest: { id: 'error-plug', name: 'Error Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'app' },
            status: 'activated', source: 'community', pluginPath: '/plugins/error-plug',
          },
        },
        appEnabled: ['error-plug'],
        externalPluginsEnabled: true,
      } as any);
      usePluginUpdateStore.setState({
        updateErrors: { 'error-plug': 'Module syntax error' },
      });
      render(<PluginListSettings />);
      expect(screen.getByText(/Update failed\. Module syntax error/)).toBeInTheDocument();
    });
  });

  describe('permission approval UI', () => {
    it.each([
      ['app', true, false, 'Approve and turn on'],
      ['app', false, false, 'Approve'],
      ['project', true, true, 'Approve and turn on'],
      ['project', true, false, 'Approve'],
      ['project', false, true, 'Approve'],
    ])('labels approval of a plugin with scope %s (on in the app: %s, in the open project: %s) "%s"', (scope, onInApp, onInProject, label) => {
      mockApprove.mockClear();
      useProjectStore.setState({ activeProjectId: 'proj-1', projects: [{ id: 'proj-1', name: 'One', path: '/p1' } as any] } as any);
      usePluginStore.setState({
        plugins: {
          'pending-plug': {
            manifest: { id: 'pending-plug', name: 'Pending Plugin', version: '2.0.0', engine: { api: 0.9 }, scope, permissions: ['storage', 'process'] },
            status: 'pending-approval', source: 'community', pluginPath: '/plugins/pending-plug', pendingPermissions: ['process'],
          },
        },
        appEnabled: onInApp ? ['pending-plug'] : [],
        projectEnabled: { 'proj-1': onInProject ? ['pending-plug'] : [] },
        externalPluginsEnabled: true,
      } as any);
      render(<PluginListSettings />);
      const button = screen.getByTestId('approve-btn-pending-plug');
      expect(button.textContent).toBe(label);
      fireEvent.click(button);
      expect(mockApprove).toHaveBeenCalledExactlyOnceWith('pending-plug', { listed: ['process'], activeProjectId: 'proj-1', activeProjectPath: '/p1' });
    });

    it('shows a pending-approval line with approve/reject buttons', () => {
      usePluginStore.setState({
        plugins: {
          'pending-plug': {
            manifest: { id: 'pending-plug', name: 'Pending Plugin', version: '2.0.0', engine: { api: 0.9 }, scope: 'app', permissions: ['storage', 'process'] },
            status: 'pending-approval' as const,
            source: 'community',
            pluginPath: '/plugins/pending-plug',
            pendingPermissions: ['process'] as any,
          },
        },
        appEnabled: ['pending-plug'],
        externalPluginsEnabled: true,
      } as any);
      render(<PluginListSettings />);
      expect(screen.getByTestId('pending-approval-pending-plug')).toBeInTheDocument();
      expect(screen.getByTestId('pending-approval-pending-plug')).toHaveTextContent('It needs your approval for: process');
      expect(screen.getByTestId('approve-btn-pending-plug')).toBeInTheDocument();
      expect(screen.getByTestId('reject-btn-pending-plug')).toBeInTheDocument();
      expect(screen.getByText('process')).toBeInTheDocument();
    });
  });

  describe('chrome-style rows', () => {
    it('shows plain meta text instead of chips', () => {
      render(<PluginListSettings />);
      expect(screen.getByTestId('plugin-meta-test-builtin')).toHaveTextContent('Built-in · 1.0.0');
      expect(screen.queryByText('API 0.5')).not.toBeInTheDocument();
      expect(screen.queryByTitle('View permissions')).not.toBeInTheDocument();
    });

    it('shows a deprecation line for plugins on a deprecated API', () => {
      DEPRECATED_PLUGIN_API_VERSIONS[0.9] = 'v2.0';
      try {
        render(<PluginListSettings />);
        expect(screen.getByTestId('deprecated-api-test-builtin')).toHaveTextContent(
          'Uses plugin API 0.9, which stops loading in v2.0.',
        );
      } finally {
        delete DEPRECATED_PLUGIN_API_VERSIONS[0.9];
      }
    });

    it('shows no action line for a plugin on a current API', () => {
      usePluginStore.setState({
        plugins: {
          fresh: {
            manifest: { id: 'fresh', name: 'Fresh', version: '1.0.0', engine: { api: 0.8 }, scope: 'app' },
            status: 'activated', source: 'builtin', pluginPath: '/builtin/fresh',
          },
        },
        appEnabled: ['fresh'],
      } as any);
      render(<PluginListSettings />);
      expect(screen.queryByTestId('deprecated-api-fresh')).not.toBeInTheDocument();
    });

    it('renders Built-in and From the marketplace sections with counts', () => {
      render(<PluginListSettings />);
      expect(screen.getByRole('heading', { level: 3, name: 'Built-in' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 3, name: 'From the marketplace' })).toBeInTheDocument();
      expect(screen.getByText('Allow external plugins')).toBeInTheDocument();
    });

    it('opens plugin detail from the gear button', () => {
      const openPluginSettings = vi.fn();
      useUIStore.setState({ openPluginSettings } as any);
      render(<PluginListSettings />);
      fireEvent.click(screen.getByTestId('plugin-settings-btn-test-builtin'));
      expect(openPluginSettings).toHaveBeenCalledWith('test-builtin');
    });

    it('keeps plugin and marketplace icons in square targets without label padding', async () => {
      const builtin = usePluginStore.getState().plugins['test-builtin'];
      const notes = { ...builtin, source: 'marketplace' as const, manifest: { ...builtin.manifest, id: 'notes', name: 'Notes' } };
      usePluginStore.setState({ plugins: { 'test-builtin': builtin, notes } });
      vi.spyOn(window.clubhouse.marketplace, 'listCustomMarketplaces').mockResolvedValueOnce([
        { id: 'team', name: 'Team tools', url: 'https://example.org/registry.json', enabled: true },
      ]);
      render(<PluginListSettings />);
      fireEvent.click(screen.getByTestId('custom-marketplace-toggle'));
      await screen.findByTestId('custom-marketplace-team');

      for (const [name, title] of [
        ['Test Builtin settings', 'Plugin settings'],
        ['Notes settings', 'Plugin settings'],
        ['Uninstall Notes', 'Uninstall plugin'],
        ['Remove Team tools', 'Remove marketplace'],
      ]) {
        const button = screen.getByRole('button', { name });
        expect(button).toHaveAttribute('title', title);
        expect(button).toHaveClass('w-7', 'h-7', 'px-0');
        expect(button).not.toHaveClass('px-2.5');
        expect(button.querySelector('svg')?.parentElement).toHaveClass('[&>svg]:w-4', '[&>svg]:h-4');
      }
    });

    it('toggles the plugin stores section from the header button', async () => {
      (window as any).clubhouse.marketplace.listCustomMarketplaces = vi.fn(async () => []);
      render(<PluginListSettings />);
      expect(screen.queryByTestId('custom-marketplace-section')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('custom-marketplace-toggle'));
      await screen.findByTestId('custom-marketplace-section');
    });
  });

  describe('MCP-dependent plugin visibility', () => {
    const setupMcpPlugin = () => {
      usePluginStore.setState({
        plugins: {
          canvas: {
            manifest: { id: 'canvas', name: 'Canvas', version: '1.0.0', engine: { api: 0.8 }, scope: 'app' },
            status: 'activated',
            source: 'builtin',
            pluginPath: '/builtin/canvas',
          },
          'group-project': {
            manifest: { id: 'group-project', name: 'Group Project', version: '0.1.0', engine: { api: 0.8 }, scope: 'dual', requiresMcp: true },
            status: 'activated',
            source: 'builtin',
            pluginPath: '/builtin/group-project',
          },
          'test-builtin': {
            manifest: { id: 'test-builtin', name: 'Test Builtin', version: '1.0.0', engine: { api: 0.9 }, scope: 'project' },
            status: 'activated',
            source: 'builtin',
            pluginPath: '/builtin/test',
          },
        },
        appEnabled: ['canvas', 'group-project', 'test-builtin'],
        externalPluginsEnabled: false,
      } as any);
    };

    it('shows MCP-dependent plugins: the Clubhouse MCP always runs', () => {
      setupMcpPlugin();
      render(<PluginListSettings />);
      expect(screen.getByText('Group Project')).toBeInTheDocument();
      expect(screen.getByText('Test Builtin')).toBeInTheDocument();
    });
  });
});
