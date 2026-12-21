import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useUIStore } from '../stores/uiStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { AgentPanelShell } from './AgentPanelShell';
import { legacyPluginTabs, useLegacyPluginTabs } from './pluginTabSurfaces';
import { loadAgentPanels, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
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
import { manifest as goobersManifest } from '../plugins/builtin/goobers/manifest';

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
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useProjectStore.setState({ activeProjectId: 'p' });
  usePluginStore.setState({ plugins: {}, modules: {}, projectEnabled: {}, appEnabled: [] });
  usePluginStore.getState().registerPlugin(manifest, 'community', '/legacy', 'activated');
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
    const tabs = [filesManifest, gitManifest, terminalManifest, browserManifest, canvasManifest, groupprojectManifest, stickynoteManifest, goobersManifest].map(manifest => ({ manifest })).filter(plugin => plugin.manifest.contributes?.tab);
    expect(tabs.map(plugin => plugin.manifest.id).sort()).toEqual(Object.keys(homes).sort());
    for (const plugin of tabs) {
      const entry = { manifest: plugin.manifest, source: 'builtin' as const, status: 'activated' as const, pluginPath: '' };
      expect(legacyPluginTabs({ [plugin.manifest.id]: entry }, [plugin.manifest.id], [plugin.manifest.id])).toEqual([]);
      expect(homes[plugin.manifest.id]).toBeTruthy();
    }
  });
});

describe('remote remapped tab gating', () => {
  it.each(['sidebar-content', 'full'] as const)('requires positive remote match evidence for %s tabs across host switches', layout => {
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
