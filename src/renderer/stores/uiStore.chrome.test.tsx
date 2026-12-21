import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { useUIStore } from './uiStore';
import { useAgentStore } from './agentStore';
import { useProjectStore } from './projectStore';
import { useAnnexClientStore } from './annexClientStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useChromeFlagStore } from '../chrome/chromeFlag';
import { ChromeTitleBar } from '../chrome/ChromeTitleBar';
import { DEFAULT_PANEL, PANEL_STORAGE_KEY, panelScopeKey, useAgentPanelStore } from '../chrome/agentPanelStore';
import { useSidebarMode } from '../chrome/listTabs';

const scope = { hostId: 'local', projectId: 'p', agentId: 'a' };
const key = panelScopeKey(scope);
beforeEach(() => {
  localStorage.clear();
  useChromeFlagStore.setState({ enabled: true });
  useUIStore.setState({ explorerTab: 'agents', previousExplorerTab: null, canvasNavigation: false, canvasNavigationProjectId: null, projectExplorerTab: {}, dispatcherOpen: false });
  useProjectStore.setState({ activeProjectId: 'p', projects: [{ id: 'p', name: 'Project', path: '/project' }] });
  useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', name: 'Agent', kind: 'durable' } as never }, activeAgentId: 'a', projectActiveAgent: { p: 'a' }, agentSettingsOpenFor: null });
  usePluginStore.setState({ plugins: {}, pluginTitles: {} });
  useAgentPanelStore.setState({ activeScope: scope, panels: { [key]: { ...DEFAULT_PANEL, open: true, innerTabs: { files: { tabs: [{ id: 'keep.ts', title: 'keep.ts' }], activeTab: 'keep.ts' } } } } });
});
afterEach(() => useChromeFlagStore.setState({ enabled: false }));

function RecoveredChrome() {
  const tab = useUIStore(state => state.explorerTab);
  const mode = useSidebarMode();
  const open = useAgentPanelStore(state => state.panels[key].open);
  useLayoutEffect(() => useUIStore.getState().normalizeChromeTabs(), [tab]);
  return <><ChromeTitleBar /><div data-testid="agent-chat">{tab}</div><div data-testid="sidebar-mode">{mode}</div><div data-testid="panel-state">{open ? 'open' : 'closed'}</div></>;
}

describe('Chrome retired title-tab recovery', () => {
  it.each(['files', 'git', 'terminal', 'browser', 'canvas'])('restores saved %s to chat with a closed panel and retains disk data', id => {
    const saved = `plugin:${id}`;
    useUIStore.setState({ projectExplorerTab: { p: saved } });
    const persisted = JSON.stringify({ version: 1, panels: useAgentPanelStore.getState().panels });
    localStorage.setItem(PANEL_STORAGE_KEY, persisted);
    useUIStore.getState().restoreProjectView('p');
    render(<RecoveredChrome />);
    expect(screen.getByTestId('agent-chat')).toHaveTextContent('agents');
    expect(screen.getByTestId('sidebar-mode')).toHaveTextContent('tree');
    expect(screen.getByTestId('panel-state')).toHaveTextContent('closed');
    expect(screen.queryAllByTestId(/^explorer-tab-/)).toHaveLength(0);
    expect(useUIStore.getState().projectExplorerTab.p).toBe(saved);
    expect(localStorage.getItem(PANEL_STORAGE_KEY)).toBe(persisted);
    expect(useAgentPanelStore.getState().panels[key].innerTabs.files?.activeTab).toBe('keep.ts');
  });
  it('recovers directly restored state and Settings/Help return routes', () => {
    useUIStore.setState({ explorerTab: 'plugin:files', previousExplorerTab: 'plugin:terminal' });
    render(<RecoveredChrome />);
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'agents', previousExplorerTab: 'agents' });
    for (const tab of ['settings', 'help'] as const) {
      act(() => {
        useUIStore.setState({ explorerTab: tab, previousExplorerTab: 'plugin:files' });
        if (tab === 'settings') useUIStore.getState().toggleSettings();
        else useUIStore.getState().toggleHelp();
      });
      expect(useUIStore.getState().explorerTab).toBe('agents');
    }
  });
  it('recovers navigated sidebar-content plugins while preserving full-layout and app routes', () => {
    usePluginStore.setState({ plugins: {
      rail: { manifest: { contributes: { tab: { layout: 'sidebar-content' } } } },
      full: { manifest: { contributes: { tab: { layout: 'full' } } } },
    } as never });
    useUIStore.getState().setExplorerTab('plugin:rail', 'p');
    expect(useUIStore.getState().explorerTab).toBe('agents');
    for (const tab of ['plugin:full', 'plugin:app:canvas', 'plugin:app:group-projects', 'settings', 'help', 'agents']) {
      useUIStore.getState().setExplorerTab(tab);
      expect(useUIStore.getState().explorerTab).toBe(tab);
    }
  });
  it('closes only the restored remote agent panel under its pinned host identity', () => {
    const projectId = 'remote||routing||project';
    const agentId = 'remote||routing||agent';
    const remoteKey = panelScopeKey({ hostId: 'remote:pinned', projectId: 'project', agentId: 'agent' });
    const otherKey = panelScopeKey({ hostId: 'remote:other', projectId: 'project', agentId: 'agent' });
    useAnnexClientStore.setState({ satellites: [{ id: 'routing', fingerprint: 'PINNED' }] as never });
    useProjectStore.setState({ activeProjectId: projectId });
    useAgentStore.setState({ activeAgentId: agentId, projectActiveAgent: { [projectId]: agentId } });
    useAgentPanelStore.setState({ panels: { [remoteKey]: { ...DEFAULT_PANEL, open: true }, [otherKey]: { ...DEFAULT_PANEL, open: true } } });
    useUIStore.setState({ projectExplorerTab: { [projectId]: 'plugin:terminal' } });
    useUIStore.getState().restoreProjectView(projectId);
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useAgentPanelStore.getState().panels[remoteKey].open).toBe(false);
    expect(useAgentPanelStore.getState().panels[otherKey].open).toBe(true);
  });
  it('waits for community registration and preserves full-layout left-nav routes', () => {
    useUIStore.setState({ explorerTab: 'plugin:late' });
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState().explorerTab).toBe('plugin:late');
    usePluginStore.setState({ plugins: { late: { manifest: { contributes: { tab: { layout: 'full' } } } } } as never });
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState().explorerTab).toBe('plugin:late');
    usePluginStore.setState({ plugins: { late: { manifest: { contributes: { tab: { layout: 'sidebar-content' } } } } } as never });
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useAgentPanelStore.getState().panels[key].open).toBe(false);
  });
  it('allows deliberate project Canvas navigation while refusing the same route from saved tabs', () => {
    useUIStore.getState().setExplorerTab('plugin:canvas', 'p', { canvasNavigation: true });
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState().explorerTab).toBe('plugin:canvas');
    useUIStore.getState().toggleSettings();
    useUIStore.getState().toggleSettings();
    expect(useUIStore.getState().explorerTab).toBe('plugin:canvas');
    useUIStore.getState().restoreProjectView('p');
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });
  it('scopes deliberate cross-project Canvas navigation and retires it on a later project switch', () => {
    useUIStore.getState().setExplorerTab('plugin:canvas', 'p', { canvasNavigation: true });
    useProjectStore.getState().setActiveProject('second');
    useUIStore.getState().setExplorerTab('plugin:canvas', 'second', { canvasNavigation: true });
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'plugin:canvas', canvasNavigation: true, canvasNavigationProjectId: 'second' });
    useProjectStore.getState().setActiveProject('third');
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'agents', canvasNavigation: false, canvasNavigationProjectId: null });
  });
  it('clears Canvas intent on explicit non-Canvas navigation and saved-view restoration', () => {
    for (const next of ['agents', 'help', 'settings', 'plugin:app:group-projects']) {
      useUIStore.getState().setExplorerTab('plugin:canvas', 'p', { canvasNavigation: true });
      useUIStore.getState().setExplorerTab(next, 'p');
      expect(useUIStore.getState()).toMatchObject({ explorerTab: next, canvasNavigation: false, canvasNavigationProjectId: null });
    }
    useUIStore.getState().setExplorerTab('plugin:canvas', 'p', { canvasNavigation: true });
    useUIStore.getState().restoreProjectView('p');
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'agents', canvasNavigation: false, canvasNavigationProjectId: null });
  });
  it('leaves Classic saved tabs, return routes and panel state intact', () => {
    useChromeFlagStore.setState({ enabled: false });
    useUIStore.setState({ projectExplorerTab: { p: 'plugin:files' }, previousExplorerTab: 'plugin:terminal' });
    useUIStore.getState().restoreProjectView('p');
    useUIStore.getState().normalizeChromeTabs();
    expect(useUIStore.getState().explorerTab).toBe('plugin:files');
    expect(useAgentPanelStore.getState().panels[key].open).toBe(true);
    useUIStore.setState({ explorerTab: 'settings' });
    useUIStore.getState().toggleSettings();
    expect(useUIStore.getState().explorerTab).toBe('plugin:terminal');
  });
});
