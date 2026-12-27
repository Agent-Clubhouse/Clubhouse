import { useAnnexClientStore } from '../stores/annexClientStore';
import { pluginSatellite } from './pluginTabTestUtils';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useUIStore } from '../stores/uiStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { AgentPanelShell } from './AgentPanelShell';
import { legacyPluginTabs, useLegacyPluginTabs } from './pluginTabSurfaces';
import { CHROME_CORE_APP_ITEMS } from './coreAppItems';
import { PANEL_SURFACES, loadAgentPanels, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useProjectStore } from '../stores/projectStore';
import type { PluginManifest } from '../../shared/plugin-types';
import { manifest as filesManifest } from '../plugins/builtin/files/manifest';
import { manifest as gitManifest } from '../plugins/builtin/git/manifest';
import { manifest as terminalManifest } from '../plugins/builtin/terminal/manifest';
import { manifest as browserManifest } from '../plugins/builtin/browser/manifest';
import { manifest as canvasManifest } from '../plugins/builtin/canvas/manifest';
import { manifest as groupprojectManifest } from '../plugins/builtin/group-project/manifest';
import { manifest as stickynoteManifest } from '../plugins/builtin/sticky-note/manifest';

vi.mock('../panels/PluginContentView', () => ({ PluginContentView: ({ pluginId }: { pluginId: string }) => <div>MainPanel {pluginId}</div>, PluginErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../plugins/plugin-loader', () => ({ getActiveContext: () => ({}) }));
vi.mock('../plugins/plugin-api-factory', () => ({ createPluginAPI: () => ({}) }));
vi.mock('./AgentPanelFilesSurface', () => ({ AgentPanelFilesSurface: () => <div>Native files</div> }));
vi.mock('./AgentPanelChangesSurface', () => ({ AgentPanelChangesSurface: () => null }));
vi.mock('./AgentPanelTerminalSurface', () => ({ AgentPanelTerminalSurface: () => null }));
vi.mock('./AgentPanelArtifactsSurface', () => ({ AgentPanelArtifactsSurface: () => null }));
vi.mock('./AgentPanelBrowserSurface', () => ({ AgentPanelBrowserSurface: () => null }));
vi.mock('./agentPanelChatBridge', () => ({ useAgentPanelEditBridge: () => undefined, usePanelTarget: () => null }));
const scope = { hostId: 'local', projectId: 'p', agentId: 'a' };
const manifest: PluginManifest = { id: 'legacy', name: 'Legacy', version: '1.0.0', engine: { api: 0.6 }, scope: 'project', main: 'main.js', contributes: { tab: { label: 'Legacy' } } };
beforeEach(() => {
  localStorage.clear();
  useUIStore.setState({ activeHostId: null });
  useRemoteProjectStore.setState({ pluginMatchState: {} });
  useAnnexClientStore.setState({ satellites: [pluginSatellite(manifest)], satellitePaused: {} });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useProjectStore.setState({ activeProjectId: 'p' });
  usePluginStore.setState({ externalPluginsEnabled: true, safeModeActive: false, plugins: {}, modules: {}, projectEnabled: {}, appEnabled: [] });
  usePluginStore.getState().registerPlugin(manifest, 'community', '/legacy', 'activated');
  usePluginStore.getState().enableApp('legacy');
  usePluginStore.getState().enableForProject('p', 'legacy');
  usePluginStore.getState().setPluginModule('legacy', { activate: () => undefined, MainPanel: () => null, SidebarPanel: () => <div>SidebarPanel legacy</div> });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
describe('legacy tab adapter', () => {
  it('places the unchanged legacy tab below the divider and renders both panels, scoped per agent', () => {
    const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
    const button = screen.getByTestId('agent-panel-rail-plugin-legacy');
    expect(screen.getByTestId('agent-panel-plugin-divider').compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('MainPanel legacy')).toBeVisible();
    expect(screen.getByText('SidebarPanel legacy')).toBeVisible();
    expect(loadAgentPanels()[panelScopeKey(scope)].surface).toBe('plugin:legacy');
    view.rerender(<AgentPanelShell scope={{ ...scope, agentId: 'b' }}>Chat</AgentPanelShell>);
    expect(screen.getByTestId('agent-panel')).not.toBeVisible();
    view.rerender(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
    expect(screen.getByText('MainPanel legacy')).toBeVisible();
  });
  it.each(['disabled', 'unloaded'])('falls back when %s', reason => {
    useAgentPanelStore.getState().toggle(scope, 'plugin:legacy');
    const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
    act(() => {
      if (reason === 'disabled') usePluginStore.getState().disableForProject('p', 'legacy');
      else usePluginStore.getState().removePluginModule('legacy');
    });
    view.rerender(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
    expect(screen.queryByTestId('agent-panel-rail-plugin-legacy')).not.toBeInTheDocument();
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].surface).toBe('files');
  });
  it('maps full and dual tabs once and excludes disabled tabs', () => {
    const store = usePluginStore.getState();
    const entry = { ...store.plugins.legacy, manifest: { ...manifest, scope: 'dual' as const, contributes: { tab: { label: 'Legacy', layout: 'full' as const } } } };
    expect(legacyPluginTabs({ legacy: entry }, ['legacy'], ['legacy'])).toEqual([{ id: 'legacy', label: 'Legacy', icon: undefined, mode: 'project', layout: 'full' }]);
    expect(legacyPluginTabs({ legacy: entry }, [], [])).toEqual([]);
  });
  it('assigns every shipped builtin tab to exactly one native destination', () => {
    const homes: Record<string, string> = { files: 'files', git: 'changes', terminal: 'terminal', browser: 'browser', canvas: 'left-nav' };
    const tabs = [filesManifest, gitManifest, terminalManifest, browserManifest, canvasManifest, groupprojectManifest, stickynoteManifest].map(manifest => ({ manifest })).filter(plugin => plugin.manifest.contributes?.tab);
    expect(tabs.map(plugin => plugin.manifest.id).sort()).toEqual(Object.keys(homes).sort());
    for (const plugin of tabs) {
      const entry = { manifest: plugin.manifest, source: 'builtin' as const, status: 'activated' as const, pluginPath: '' };
      expect(legacyPluginTabs({ [plugin.manifest.id]: entry }, [plugin.manifest.id], [plugin.manifest.id])).toEqual([]);
      const destinations = homes[plugin.manifest.id] === 'left-nav'
        ? CHROME_CORE_APP_ITEMS.filter(item => item.id === plugin.manifest.id)
        : PANEL_SURFACES.filter(surface => surface === homes[plugin.manifest.id]);
      expect(destinations).toHaveLength(1);
    }
  });
});

describe('remote remapped tab gating', () => {
  it.each(['sidebar-content', 'full'] as const)('requires positive remote match evidence for %s tabs across host switches', layout => {
    useAnnexClientStore.setState({ satellites: [pluginSatellite({ ...manifest, scope: 'app' })] });
    usePluginStore.getState().registerPlugin({ ...manifest, scope: 'app', contributes: { tab: { label: 'Legacy', layout } } }, 'community', '/legacy', 'activated');
    usePluginStore.getState().enableApp('legacy');
    const { result } = renderHook(() => useLegacyPluginTabs(null));
    expect(result.current.map(tab => tab.id)).toEqual(['legacy']);

    act(() => useUIStore.setState({ activeHostId: 'sat' }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: true }] } }));
    expect(result.current.map(tab => tab.id)).toEqual(['legacy']);
    expect(result.current[0].mode).toBe('app');

    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: false }] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'missing', annexEnabled: true }] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'version_mismatch', annexEnabled: true }] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: {} }));
    expect(result.current).toEqual([]);

    act(() => useUIStore.setState({ activeHostId: null }));
    expect(result.current.map(tab => tab.id)).toEqual(['legacy']);
    act(() => useUIStore.setState({ activeHostId: 'sat' }));
    expect(result.current).toEqual([]);
  });

  it('uses the remote project host even before active host selection catches up', () => {
    useAnnexClientStore.setState({ satellites: [pluginSatellite({ ...manifest, scope: 'app' })] });
    usePluginStore.getState().registerPlugin({ ...manifest, scope: 'app' }, 'community', '/legacy', 'activated');
    usePluginStore.getState().enableApp('legacy');
    const { result } = renderHook(() => useLegacyPluginTabs('remote||sat||project'));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { other: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: true }] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: true }] } }));
    expect(result.current.map(tab => tab.id)).toEqual(['legacy']);
  });
});

describe('legacy tab lifecycle and scope', () => {
  it('honors the app switch even while a project is enabled and the module still exists', () => {
    const { result } = renderHook(() => useLegacyPluginTabs('p'));
    expect(result.current).toHaveLength(1);
    act(() => usePluginStore.getState().disableApp('legacy'));
    expect(result.current).toEqual([]);
    act(() => usePluginStore.getState().enableApp('legacy'));
    expect(result.current).toHaveLength(1);
    act(() => usePluginStore.getState().setExternalPluginsEnabled(false));
    expect(result.current).toEqual([]);
    act(() => usePluginStore.getState().setExternalPluginsEnabled(true));
    act(() => usePluginStore.getState().setPluginStatus('legacy', 'pending-approval'));
    expect(result.current).toEqual([]);
  });

  it('orders by ID independent of discovery order and keeps a usable name for missing labels', () => {
    const store = usePluginStore.getState();
    for (const id of ['z-last', 'a-first']) {
      store.registerPlugin({ ...manifest, id, name: id, contributes: { tab: { label: ' ' } } }, 'community', `/${id}`, 'activated');
      store.enableApp(id);
      store.enableForProject('p', id);
      store.setPluginModule(id, { MainPanel: () => null });
    }
    const { result } = renderHook(() => useLegacyPluginTabs('p'));
    expect(result.current.map(tab => tab.label)).toEqual(['a-first', 'Legacy', 'z-last']);
  });

  it('will not substitute the active project for a different panel, even if enabled in both', () => {
    const store = usePluginStore.getState();
    store.enableForProject('other', 'legacy');
    useProjectStore.setState({ activeProjectId: 'other' });
    useAgentPanelStore.getState().toggle(scope, 'plugin:legacy');
    render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
    expect(screen.queryByTestId('agent-panel-rail-plugin-legacy')).toBeNull();
    expect(screen.queryByText('SidebarPanel legacy')).toBeNull();
    expect(screen.queryByText('MainPanel legacy')).toBeNull();
    expect(screen.getByTestId('agent-panel-surface-files')).toBeVisible();
    expect(loadAgentPanels()[panelScopeKey(scope)].surface).toBe('plugin:legacy');
    act(() => useProjectStore.setState({ activeProjectId: scope.projectId }));
    expect(screen.getByText('MainPanel legacy')).toBeVisible();
  });

  it('matches the pinned host and namespaced project before mounting a remote legacy panel', () => {
    const projectId = 'remote||sat||p';
    const remote = { ...scope, hostId: 'remote:pinned' };
    useProjectStore.setState({ activeProjectId: projectId });
    useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: true }] } });
    const view = render(<AgentPanelShell scope={remote}>Chat</AgentPanelShell>);
    expect(screen.queryByTestId('agent-panel-rail-plugin-legacy')).toBeNull();
    act(() => usePluginStore.getState().enableForProject(projectId, 'legacy'));
    fireEvent.click(screen.getByTestId('agent-panel-rail-plugin-legacy'));
    expect(screen.getByText('MainPanel legacy')).toBeVisible();
    expect(screen.getByText('SidebarPanel legacy')).toBeVisible();
    view.rerender(<AgentPanelShell scope={{ ...scope, projectId }}>Chat</AgentPanelShell>);
    expect(screen.queryByTestId('agent-panel-rail-plugin-legacy')).toBeNull();
    view.rerender(<AgentPanelShell scope={{ ...remote, hostId: 'remote:different' }}>Chat</AgentPanelShell>);
    expect(screen.queryByTestId('agent-panel-rail-plugin-legacy')).toBeNull();
    view.rerender(<AgentPanelShell scope={remote}>Chat</AgentPanelShell>);
    expect(screen.getByText('MainPanel legacy')).toBeVisible();
    act(() => useAnnexClientStore.setState({ satellitePaused: { sat: true } }));
    expect(screen.queryByText('MainPanel legacy')).toBeNull();
    expect(screen.getByTestId('agent-panel-surface-files')).toBeVisible();
    expect(loadAgentPanels()[panelScopeKey(remote)].surface).toBe('files');
  });

  it('rejects stale projected matches after disconnection, loss of receipt or a version change', () => {
    const projectId = 'remote||sat||p';
    usePluginStore.getState().enableForProject(projectId, 'legacy');
    useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: 'legacy', name: 'Legacy', status: 'matched', annexEnabled: true }] } });
    const { result } = renderHook(() => useLegacyPluginTabs(projectId));
    expect(result.current).toHaveLength(1);
    const sat = pluginSatellite(manifest);
    for (const change of [
      { snapshot: pluginSatellite({ ...manifest, scope: 'dual' }).snapshot },
      { snapshotReceipt: undefined }, { state: 'disconnected' as const }, { needsPairing: true },
      { snapshot: { ...sat.snapshot!, snapshotTruncated: { omitted: ['plugins'] } } },
      { snapshot: { ...sat.snapshot!, plugins: [...sat.snapshot!.plugins!, ...sat.snapshot!.plugins!] } },
      { snapshot: null }, { snapshotUnavailable: true }, { snapshot: { ...sat.snapshot!, sessionPaused: true } },
    ]) {
      act(() => useAnnexClientStore.setState({ satellites: [{ ...sat, ...change }] }));
      expect(result.current).toEqual([]);
    }
    act(() => useAnnexClientStore.setState({ satellites: [sat] }));
    expect(result.current).toHaveLength(1);
    const matches = useRemoteProjectStore.getState().pluginMatchState.sat;
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [...matches, ...matches] } }));
    expect(result.current).toEqual([]);
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: matches } }));
    expect(result.current).toHaveLength(1);
    act(() => { usePluginStore.getState().registerPlugin({ ...manifest, version: '2.0.0' }, 'community', '/legacy', 'activated'); });
    expect(result.current).toEqual([]);
  });
});

it('moves focus from disabled content to Files and then to its rail button when the opener is gone', () => {
  usePluginStore.getState().setPluginModule('legacy', { SidebarPanel: () => <input aria-label="Plugin draft" /> });
  render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  const opener = screen.getByTestId('agent-panel-rail-plugin-legacy');
  act(() => opener.focus());
  fireEvent.click(opener);
  act(() => screen.getByLabelText('Plugin draft').focus());
  act(() => usePluginStore.getState().disableApp('legacy'));
  expect(screen.getByRole('switch', { name: 'Follow' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
  expect(screen.getByRole('button', { name: 'Files' })).toHaveFocus();
});

it('shows Files until project enablement arrives, preserving the saved choice and size', () => {
  const key = panelScopeKey(scope);
  usePluginStore.setState({ projectEnabled: {} });
  useAgentPanelStore.getState().update(scope, { open: true, surface: 'plugin:legacy', width: 501, follow: false });
  render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  expect(screen.getByTestId('agent-panel-surface-files')).toBeVisible();
  expect(loadAgentPanels()[key]).toMatchObject({ surface: 'plugin:legacy', width: 501, follow: false });
  act(() => usePluginStore.getState().enableForProject('p', 'legacy'));
  expect(screen.getByText('MainPanel legacy')).toBeVisible();
  act(() => usePluginStore.getState().removePlugin('legacy'));
  expect(loadAgentPanels()[key]).toMatchObject({ surface: 'files', open: true, width: 501, follow: false });
});

it('retains a restored panel through project deactivation and does not revive it after an explicit disable', () => {
  const store = usePluginStore.getState();
  const target = { ...scope, projectId: 'next', agentId: 'b' };
  store.enableForProject(target.projectId, 'legacy');
  useAgentPanelStore.getState().toggle(target, 'plugin:legacy');
  const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  const switchAway = () => {
    store.setPluginStatus('legacy', 'deactivated');
    store.removePluginModule('legacy');
  };
  act(() => {
    useProjectStore.setState({ activeProjectId: target.projectId });
    switchAway();
  });
  view.rerender(<AgentPanelShell scope={target}>Chat</AgentPanelShell>);
  expect(screen.getByTestId('agent-panel-surface-files')).toBeVisible();
  expect(loadAgentPanels()[panelScopeKey(target)].surface).toBe('plugin:legacy');
  act(() => {
    store.setPluginModule('legacy', { MainPanel: () => null });
    store.setPluginStatus('legacy', 'activated');
  });
  expect(screen.getByText('MainPanel legacy')).toBeVisible();
  act(switchAway);
  act(() => store.disableForProject(target.projectId, 'legacy'));
  expect(loadAgentPanels()[panelScopeKey(target)].surface).toBe('files');
});
