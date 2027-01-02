import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { Profiler } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChromeTitleBar } from './ChromeTitleBar';
import { useAgentPanelStore } from './agentPanelStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAgentStore } from '../stores/agentStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useChromeStore, SIDEBAR_DEFAULT } from './chromeStore';
import { useGroupProjectsNavStore } from '../features/group-projects/groupProjectsNavStore';
import { useGroupProjectStore } from '../stores/groupProjectStore';
import type { PluginManifest, PluginSource } from '../../shared/plugin-types';

const originalPlatform = window.clubhouse.platform;

function setPlatform(platform: string) {
  (window.clubhouse as { platform: string }).platform = platform;
}

function registerTabPlugin(id: string, label: string) {
  usePluginStore.getState().registerPlugin(
    { id, version: '0.1.0', apiVersion: 0.8, name: label, scope: 'project', contributes: { tab: { label } } } as unknown as PluginManifest,
    'builtin' as PluginSource,
    `/plugins/${id}`,
  );
  usePluginStore.setState((s) => ({
    plugins: { ...s.plugins, [id]: { ...s.plugins[id], status: 'activated' } },
  }));
}

const originalInnerWidth = window.innerWidth;

beforeEach(() => {
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  localStorage.clear();
  window.innerWidth = 1400;
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: false });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'Clubhouse', path: '/tmp/ch' }] as never, activeProjectId: 'p1' });
  usePluginStore.setState({ plugins: {}, pluginTitles: {}, projectEnabled: {}, appEnabled: [] });
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false });
});

afterEach(() => {
  setPlatform(originalPlatform);
  window.innerWidth = originalInnerWidth;
});

describe('ChromeTitleBar', () => {
  it('toggles the eligible agent panel with no project tabs', () => {
    const scope = { hostId: 'local', projectId: 'p1', agentId: 'a1' };
    useAgentPanelStore.getState().setActiveScope(scope);
    render(<ChromeTitleBar />);
    expect(screen.queryAllByTestId(/^explorer-tab-/)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show panel' }));
    expect(screen.getByRole('button', { name: 'Hide panel' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('chrome-panel-toggle')).toHaveClass('no-drag');
    act(() => useAgentPanelStore.getState().setActiveScope(null));
    expect(screen.queryByTestId('chrome-panel-toggle')).toBeNull();
    expect(screen.queryAllByTestId(/^explorer-tab-/)).toHaveLength(0);
  });
  it('renders no project tabs, tablist or overflow menu even with enabled plugins', () => {
    for (const [id, label] of [['files', 'Files'], ['git', 'Changes'], ['terminal', 'Terminal']]) registerTabPlugin(id, label);
    usePluginStore.setState({ projectEnabled: { p1: ['files', 'git', 'terminal'] } });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('chrome-title-bar')).toHaveClass('drag-region');
    expect(screen.queryAllByTestId(/^explorer-tab-/)).toHaveLength(0);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByTestId('title-more')).toBeNull();
  });

  it('hides project tabs in Settings and shows a Settings breadcrumb', () => {
    useUIStore.setState({ explorerTab: 'settings' });
    render(<ChromeTitleBar />);
    expect(screen.queryByTestId('explorer-tab-agents')).toBeNull();
    expect(screen.getByTestId('title-bar').textContent).toBe('Settings');
  });

  it('names Group Projects in the breadcrumb with no plugin behind it, and the open group under it', () => {
    useUIStore.setState({ explorerTab: 'plugin:app:group-projects' });
    useGroupProjectsNavStore.setState({ route: null });
    render(<ChromeTitleBar />);
    expect(screen.queryByTestId('explorer-tab-agents')).toBeNull();
    expect(screen.getByTestId('title-bar').textContent).toBe('Group Projects');
    act(() => {
      useGroupProjectStore.setState({ projects: [{ id: 'gp1', name: 'Release checks' } as never] });
      useGroupProjectsNavStore.setState({ route: { groupId: 'gp1' } });
    });
    expect(screen.getByTestId('title-bar').textContent).toBe('Group Projects/Release checks');
    act(() => {
      useGroupProjectsNavStore.setState({ route: null });
      useGroupProjectStore.setState({ projects: [] });
    });
  });

  it("hides project tabs in the Dispatcher's view, which is in no project (#2538)", () => {
    useUIStore.setState({ dispatcherOpen: true });
    render(<ChromeTitleBar />);
    expect(screen.queryByTestId('explorer-tab-agents')).toBeNull();
    expect(screen.getByTestId('title-bar').textContent).toBe('Dispatcher');
  });

  it('names the agent in the breadcrumb while its settings are open', () => {
    useAgentStore.setState({
      agents: { a1: { id: 'a1', projectId: 'p1', name: 'gallant-swift', kind: 'durable', status: 'sleeping', color: 'blue' } as never },
      activeAgentId: 'a1',
      agentSettingsOpenFor: 'a1',
    });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar').textContent).toBe('Clubhouse/gallant-swift/Settings');
    act(() => useAgentStore.setState({ agentSettingsOpenFor: null }));
    expect(screen.getByTestId('title-bar').textContent).toBe('Clubhouse/gallant-swift');
    useAgentStore.setState({ agents: {}, activeAgentId: null });
  });

  it('shows the project name in the breadcrumb', () => {
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar').textContent).toContain('Clubhouse');
  });

  it('handles stale project and app routes with inherited object keys while the body recovers', () => {
    useUIStore.setState({ explorerTab: 'plugin:constructor' });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar')).toHaveTextContent('Clubhouse');
    act(() => useUIStore.setState({ explorerTab: 'plugin:app:__proto__' }));
    expect(screen.getByTestId('title-bar')).toHaveTextContent('__proto__');
  });

  it('names the tab in the title text, and only the title text carries title-bar', () => {
    registerTabPlugin('terminal', 'Terminal');
    usePluginStore.setState({ projectEnabled: { p1: ['terminal'] } });
    useUIStore.setState({ explorerTab: 'plugin:terminal' });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar').textContent).toBe('Clubhouse/Terminal');
    useUIStore.setState({ explorerTab: 'agents' });
  });

  it('prefers a plugin window title set with window.setTitle()', () => {
    registerTabPlugin('files', 'Files');
    usePluginStore.setState({ projectEnabled: { p1: ['files'] }, pluginTitles: { files: 'README.md' } });
    useUIStore.setState({ explorerTab: 'plugin:files' });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar').textContent).toContain('README.md');
  });

  it('toggles the sidebar', () => {
    render(<ChromeTitleBar />);
    fireEvent.click(screen.getByTestId('chrome-sidebar-toggle'));
    expect(useChromeStore.getState().sidebarCollapsed).toBe(true);
  });

  it('leaves room for the traffic lights on macOS', () => {
    setPlatform('darwin');
    render(<ChromeTitleBar />);
    const root = screen.getByTestId('chrome-title-bar');
    expect(root.className).toContain('pl-[78px]');
    expect(root.className).not.toContain('win-overlay-padding');
  });

  it('reserves the overlay controls on Windows', () => {
    setPlatform('win32');
    render(<ChromeTitleBar />);
    const root = screen.getByTestId('chrome-title-bar');
    expect(root.className).toContain('win-overlay-padding');
    expect(root.className).not.toContain('pl-[78px]');
  });

  it('reserves the overlay controls on Linux, which the new layout gives an overlay', () => {
    setPlatform('linux');
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('chrome-title-bar').className).toContain('win-overlay-padding');
  });

  it('drops the project from the breadcrumb below 1100px', () => {
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('title-bar').textContent).toBe('Clubhouse/Agents');
    act(() => {
      window.innerWidth = 1000;
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByTestId('title-bar').textContent).toBe('Agents');
  });

  it('skips re-renders on window resizes that do not cross the short-breadcrumb threshold and on unrelated remote project updates', () => {
    let renders = 0;
    render(
      <Profiler id="title-bar" onRender={() => { renders += 1; }}>
        <ChromeTitleBar />
      </Profiler>,
    );
    renders = 0;

    for (const width of [1350, 1300, 1250, 1150, 1100]) {
      act(() => {
        window.innerWidth = width;
        window.dispatchEvent(new Event('resize'));
      });
    }
    expect(renders).toBe(0);

    // Crossing below 1100px switches to the short breadcrumb; further resizes below 1100px do not re-render.
    act(() => {
      window.innerWidth = 1099;
      window.dispatchEvent(new Event('resize'));
    });
    expect(renders).toBeGreaterThan(0);
    expect(screen.getByTestId('title-bar').textContent).toBe('Agents');

    renders = 0;
    for (const width of [1050, 950, 800]) {
      act(() => {
        window.innerWidth = width;
        window.dispatchEvent(new Event('resize'));
      });
    }
    expect(renders).toBe(0);

    // Remote satellite project updates do not re-render when a local project is active.
    act(() => {
      useRemoteProjectStore.setState({
        satelliteProjects: { sat1: [{ id: 'remote-1', name: 'Remote', path: '/remote' } as never] },
      });
    });
    expect(renders).toBe(0);
    useRemoteProjectStore.setState({ satelliteProjects: {} });
  });

});

it('names a full app tab by its manifest tab title before the rail or plugin name', () => {
  usePluginStore.getState().registerPlugin({
    id: 'summary', name: 'Summary Plugin', scope: 'dual', engine: { api: 0.8 }, version: '1.0.0',
    contributes: { tab: { layout: 'full', label: 'Summary', title: 'Full summary' }, railItem: { label: 'Summary menu' } },
  }, 'community', '/summary', 'activated');
  useUIStore.setState({ explorerTab: 'plugin:app:summary' });
  render(<ChromeTitleBar />);
  expect(screen.getByTestId('title-bar')).toHaveTextContent('Full summary');
  act(() => usePluginStore.getState().setPluginTitle('summary', 'Working title'));
  expect(screen.getByTestId('title-bar')).toHaveTextContent('Working title');
});
