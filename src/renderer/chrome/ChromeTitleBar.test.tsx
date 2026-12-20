import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChromeTitleBar } from './ChromeTitleBar';
import { useAgentPanelStore } from './agentPanelStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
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
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false, tabMru: {} });
});

afterEach(() => {
  setPlatform(originalPlatform);
  window.innerWidth = originalInnerWidth;
});

describe('ChromeTitleBar', () => {
  it('keeps project tabs beside the eligible agent panel toggle', () => {
    const scope = { hostId: 'local', projectId: 'p1', agentId: 'a1' };
    useAgentPanelStore.getState().setActiveScope(scope);
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('explorer-tab-agents')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show panel' }));
    expect(screen.getByRole('button', { name: 'Hide panel' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('chrome-panel-toggle')).toHaveClass('no-drag');
    act(() => useAgentPanelStore.getState().setActiveScope(null));
    expect(screen.queryByTestId('chrome-panel-toggle')).toBeNull();
    expect(screen.getByTestId('explorer-tab-agents')).toBeInTheDocument();
  });
  it('reads tab layout only for changed inputs or sizes, not unrelated renders', () => {
    const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }); }
      observe(target: Element) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
    } as unknown as typeof ResizeObserver;
    const reads = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    try {
      const view = render(<ChromeTitleBar />);
      reads.mockClear();
      for (let i = 0; i < 20; i++) view.rerender(<ChromeTitleBar />);
      expect(reads).not.toHaveBeenCalled();

      act(() => window.dispatchEvent(new Event('resize')));
      expect(reads).toHaveBeenCalled();
      reads.mockClear();
      act(() => {
        for (const observer of observers) {
          if ([...observer.targets].some((target) => target.hasAttribute('data-tab-id'))) {
            observer.callback([], {} as ResizeObserver);
          }
        }
      });
      expect(reads).toHaveBeenCalled();
      reads.mockClear();
      act(() => {
        registerTabPlugin('files', 'Files');
        usePluginStore.setState({ projectEnabled: { p1: ['files'] } });
      });
      expect(reads).toHaveBeenCalled();
      expect(screen.getByTestId('explorer-tab-plugin:files')).toBeTruthy();
      act(() => useUIStore.setState({ explorerTab: 'settings' }));
      act(() => useUIStore.setState({ explorerTab: 'agents' }));
      expect(screen.getByTestId('explorer-tab-agents')).toBeTruthy();
      expect(observers.some((observer) => [...observer.targets].some(
        (target) => target.isConnected && target.hasAttribute('data-tab-id'),
      ))).toBe(true);
      view.unmount();
      expect(observers.every((observer) => observer.targets.size === 0)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps the legacy test ids for the root and tabs', () => {
    registerTabPlugin('files', 'Files');
    usePluginStore.setState({ projectEnabled: { p1: ['files'] } });
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('chrome-title-bar')).toBeTruthy();
    expect(screen.getByTestId('explorer-tab-agents').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('explorer-tab-plugin:files').textContent).toContain('Files');
  });

  it('has no Git tab in the new layout; review lives in Changes (#2032)', async () => {
    registerTabPlugin('files', 'Files');
    registerTabPlugin('git', 'Git');
    usePluginStore.setState({ projectEnabled: { p1: ['files', 'git'] } });
    const { useChromeFlagStore } = await import('./chromeFlag');
    useChromeFlagStore.setState({ enabled: true });
    try {
      render(<ChromeTitleBar />);
      expect(screen.getByTestId('explorer-tab-plugin:files')).toBeTruthy();
      expect(screen.queryByTestId('explorer-tab-plugin:git')).toBeNull();
    } finally {
      useChromeFlagStore.setState({ enabled: false });
    }
  });

  it('selects a tab for the active project', () => {
    registerTabPlugin('files', 'Files');
    usePluginStore.setState({ projectEnabled: { p1: ['files'] } });
    render(<ChromeTitleBar />);
    fireEvent.click(screen.getByTestId('explorer-tab-plugin:files'));
    expect(useUIStore.getState().explorerTab).toBe('plugin:files');
    expect(useUIStore.getState().projectExplorerTab.p1).toBe('plugin:files');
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

  describe('More menu', () => {
    beforeEach(() => {
      for (const [id, label] of [['files', 'Files'], ['git', 'Git'], ['terminal', 'Terminal']]) registerTabPlugin(id, label);
      usePluginStore.setState({ projectEnabled: { p1: ['files', 'git', 'terminal'] } });
      // Four 80px tabs in a 250px row with a 60px More button.
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(250);
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.dataset.tabId ? 80 : this.dataset.testid === 'title-more' ? 60 : 0;
      });
    });
    afterEach(() => vi.restoreAllMocks());

    it('keeps the active tab in the row and lists the rest by recent use', () => {
      useUIStore.setState({ explorerTab: 'plugin:terminal' });
      useChromeStore.setState({ tabMru: { p1: ['plugin:git', 'plugin:files'] } });
      render(<ChromeTitleBar />);
      expect(screen.getByTestId('explorer-tab-agents')).toBeTruthy();
      expect(screen.getByTestId('explorer-tab-plugin:terminal').getAttribute('data-active')).toBe('true');
      expect(screen.queryByTestId('explorer-tab-plugin:files')).toBeNull();

      expect(screen.getByTestId('title-more').getAttribute('data-overflow-ids')).toBe('plugin:git plugin:files');
      fireEvent.click(screen.getByTestId('title-more'));
      const items = screen.getAllByRole('menuitem').map((el) => el.getAttribute('data-testid'));
      // terminal became the most recent on render, then git, then files.
      expect(items).toEqual(['explorer-tab-plugin:git', 'explorer-tab-plugin:files']);

      fireEvent.click(screen.getByTestId('explorer-tab-plugin:files'));
      expect(useUIStore.getState().explorerTab).toBe('plugin:files');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(screen.getByTestId('explorer-tab-plugin:files').getAttribute('data-active')).toBe('true');
    });

    it('records tab opens per project for the menu order', () => {
      useUIStore.setState({ explorerTab: 'plugin:git' });
      render(<ChromeTitleBar />);
      expect(useChromeStore.getState().tabMru.p1[0]).toBe('plugin:git');
    });
  });
});
