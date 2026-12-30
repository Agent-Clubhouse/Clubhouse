import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentPanelBrowserSurface } from './AgentPanelBrowserSurface';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import type { PanelBrowserState } from '../../shared/panel-browser';
import { usePluginStore } from '../plugins/plugin-store';
import { openPanelBrowser } from './agentPanelBrowserBridge';
const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
const api = { registerTab: vi.fn().mockResolvedValue({}), unregisterTab: vi.fn().mockResolvedValue(undefined), unregisterAgent: vi.fn().mockResolvedValue(undefined), listState: vi.fn().mockResolvedValue([]), onStateChanged: vi.fn((_callback: (states: PanelBrowserState[]) => void) => vi.fn()), setTakeOver: vi.fn().mockResolvedValue(undefined) };
beforeEach(() => {
  api.registerTab.mockResolvedValue({});
  api.unregisterTab.mockResolvedValue(undefined);
  api.unregisterAgent.mockResolvedValue(undefined);
  api.listState.mockResolvedValue([]);
  api.setTakeOver.mockResolvedValue(undefined);
  api.onStateChanged.mockImplementation((_callback: (states: PanelBrowserState[]) => void) => vi.fn());
  Object.assign(window.clubhouse, { panelBrowser: api });
  usePluginStore.setState({ pluginSettings: {} });
  useAgentPanelStore.setState({ panels: {} });
  openPanelBrowser(scope, 'https://example.com');
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); });
it('validates address navigation and blocks file URLs by default', () => {
  render(<AgentPanelBrowserSurface scope={scope} />);
  fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'file:///private/test' } });
  fireEvent.click(screen.getByText('Go'));
  expect(screen.getByRole('alert')).toHaveTextContent('File URLs are disabled');
});
it('registers guests on dom-ready and unregisters on teardown', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  Object.assign(guest, { getWebContentsId: () => 42 });
  fireEvent(guest, new Event('dom-ready'));
  expect(api.registerTab).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent', webContentsId: 42 }));
  view.unmount();
  expect(api.unregisterTab).toHaveBeenCalled();
  expect(api.unregisterAgent).toHaveBeenCalledWith('agent');
});
it('takes over and hands back an agent driven tab', () => {
  render(<AgentPanelBrowserSurface scope={scope} />);
  const tabId = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.activeTab!;
  const receive = api.onStateChanged.mock.calls[0][0];
  const state = { agentId: 'agent', tabId, driving: true, takenOver: false, lastActionAt: 1, targetId: 'target', label: 'Browser' };
  act(() => receive([state]));
  fireEvent.click(screen.getByText('Take over'));
  expect(api.setTakeOver).toHaveBeenCalledWith('agent', tabId, true);
  act(() => receive([{ ...state, takenOver: true }]));
  fireEvent.click(screen.getByText('Hand back'));
  expect(api.setTakeOver).toHaveBeenCalledWith('agent', tabId, false);
});
it('marks background opens without stealing focus when Follow is off', () => {
  const previous = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.activeTab;
  useAgentPanelStore.getState().update(scope, { ...DEFAULT_PANEL, follow: false, innerTabs: useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs });
  openPanelBrowser(scope, 'https://other.example');
  const tabs = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!;
  expect(tabs.activeTab).toBe(previous);
  expect(tabs.tabs[1].changed).toBe(true);
});
it('never exposes local guests or IPC to a remote agent', () => {
  const view = render(<AgentPanelBrowserSurface scope={{ ...scope, hostId: 'remote:fingerprint' }} />);
  expect(view.container.querySelector('webview')).toBeNull();
  expect(api.onStateChanged).not.toHaveBeenCalled();
});

it('omits Comments UI on the Browser tab and uses crisp icon navigation controls', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  expect(screen.queryByRole('button', { name: /comment/i })).toBeNull();
  expect(screen.queryByLabelText('Page note')).toBeNull();
  expect(screen.queryByText('Send comment')).toBeNull();

  const back = screen.getByRole('button', { name: 'Back' });
  const forward = screen.getByRole('button', { name: 'Forward' });
  const reload = screen.getByRole('button', { name: 'Reload' });
  for (const button of [back, forward, reload]) {
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.textContent).toBe('');
  }
  expect(back).toBeDisabled();
  expect(forward).toBeDisabled();
  expect(reload).toBeEnabled();

  const guest = view.container.querySelector('webview')!;
  const goBack = vi.fn();
  const goForward = vi.fn();
  const reloadGuest = vi.fn();
  Object.assign(guest, {
    canGoBack: () => true,
    canGoForward: () => false,
    goBack,
    goForward,
    reload: reloadGuest,
  });
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://example.com/next' }));
  expect(back).toBeEnabled();
  expect(forward).toBeDisabled();
  fireEvent.click(back);
  fireEvent.click(reload);
  expect(goBack).toHaveBeenCalledTimes(1);
  expect(goForward).not.toHaveBeenCalled();
  expect(reloadGuest).toHaveBeenCalledTimes(1);
});

it('separates tab.title from tab.url and updates the tab title on page-title-updated without clobbering it on same-URL navigation', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  Object.assign(guest, { getTitle: () => 'Fallback Title', getURL: () => 'https://example.com/search?q=clubhouse' });
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://example.com/search?q=clubhouse' }));
  let tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(tab).toMatchObject({ url: 'https://example.com/search?q=clubhouse', title: 'https://example.com/search?q=clubhouse' });

  fireEvent(guest, Object.assign(new Event('page-title-updated'), { title: 'clubhouse\n\t - Google Search\u0007' }));
  tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(tab).toMatchObject({ url: 'https://example.com/search?q=clubhouse', title: 'clubhouse - Google Search' });

  // Same-URL navigate and in-page hash change must not overwrite the real title.
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://example.com/search?q=clubhouse' }));
  fireEvent(guest, Object.assign(new Event('did-navigate-in-page'), { url: 'https://example.com/search?q=clubhouse#top' }));
  tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(tab).toMatchObject({ url: 'https://example.com/search?q=clubhouse#top', title: 'clubhouse - Google Search' });

  // Navigating to a brand-new document resets the fallback title until page-title-updated fires.
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://other.example/docs' }));
  tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(tab).toMatchObject({ url: 'https://other.example/docs', title: 'https://other.example/docs' });
});

it('falls back to view.getTitle() on page-title-updated and keeps registerTab label derived from host (N1, N2)', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  const longTitle = `${'A'.repeat(199)}🚀\u202E\u200B${'B'.repeat(40)}`;
  Object.assign(guest, { getWebContentsId: () => 99, getTitle: () => longTitle, getURL: () => 'https://example.com/path?secret=1' });
  fireEvent(guest, new Event('page-title-updated'));
  const tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(Array.from(tab.title)).toHaveLength(200);
  expect(tab.title.endsWith('🚀')).toBe(true);
  expect(tab.title).not.toContain('\u202E');
  expect(tab.title).not.toContain('\u200B');
  expect(tab.url).toBe('https://example.com');
  fireEvent(guest, new Event('dom-ready'));
  expect(api.registerTab).toHaveBeenCalledWith(expect.objectContaining({
    agentId: 'agent',
    webContentsId: 99,
    label: 'example.com',
  }));
});

it('backfills tab.url on legacy title-only tabs when page-title-updated arrives (N3)', () => {
  useAgentPanelStore.setState({
    panels: {
      [panelScopeKey(scope)]: {
        ...DEFAULT_PANEL,
        open: true,
        surface: 'browser',
        innerTabs: {
          browser: {
            activeTab: 'legacy',
            tabs: [{ id: 'legacy', title: 'https://example.com/legacy' }],
          },
        },
      },
    },
  });
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  Object.assign(guest, { getTitle: () => 'Legacy Page', getURL: () => 'https://example.com/legacy' });
  fireEvent(guest, new Event('page-title-updated'));
  const tab = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0];
  expect(tab).toMatchObject({ id: 'legacy', title: 'Legacy Page', url: 'https://example.com/legacy' });
});

it('calls view.loadURL when re-entering the initial url and ignores subframe did-navigate-in-page events (N4)', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  const loadURL = vi.fn().mockResolvedValue(undefined);
  Object.assign(guest, { loadURL });
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://other.example/docs' }));
  expect(screen.getByLabelText('Address')).toHaveValue('https://other.example/docs');

  // Subframe in-page navigation must neither overwrite tab.url nor block the tab.
  fireEvent(guest, Object.assign(new Event('did-navigate-in-page'), { url: 'https://ads.example/#frame', isMainFrame: false }));
  fireEvent(guest, Object.assign(new Event('did-navigate-in-page'), { url: 'file:///etc/passwd', isMainFrame: false }));
  expect(screen.getByLabelText('Address')).toHaveValue('https://other.example/docs');
  expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs[0].url).toBe('https://other.example/docs');
  expect(screen.queryByRole('alert')).toBeNull();

  // Re-entering the original src url invokes loadURL so the webview navigates back.
  fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://example.com' } });
  fireEvent.click(screen.getByText('Go'));
  expect(loadURL).toHaveBeenCalledWith('https://example.com');
});

it('sets a normalized desktop Chromium useragent attribute on webview without Clubhouse or Electron tokens', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Clubhouse/0.44.0-beta.6 Chrome/130.0.6723.191 Electron/33.2.1 Safari/537.36',
  );
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  expect(guest.getAttribute('useragent')).toBe(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
  );
});

it('loads persisted tabs that store url separately from title and keeps legacy title-only tabs working', () => {
  useAgentPanelStore.setState({
    panels: {
      [panelScopeKey(scope)]: {
        ...DEFAULT_PANEL,
        open: true,
        surface: 'browser',
        innerTabs: {
          browser: {
            activeTab: 'modern',
            tabs: [
              { id: 'modern', title: 'Example Domain', url: 'https://example.com/modern' },
              { id: 'legacy', title: 'https://example.com/legacy' },
            ],
          },
        },
      },
    },
  });
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const sources = Array.from(view.container.querySelectorAll('webview'), node => node.getAttribute('src'));
  expect(sources).toEqual(['https://example.com/modern', 'https://example.com/legacy']);
});

it('matches existing tabs by url when openPanelBrowser is called after page-title-updated', () => {
  useAgentPanelStore.setState({
    panels: {
      [panelScopeKey(scope)]: {
        ...DEFAULT_PANEL,
        open: true,
        surface: 'browser',
        innerTabs: {
          browser: {
            activeTab: 'existing',
            tabs: [{ id: 'existing', title: 'Example Domain', url: 'https://example.com' }],
          },
        },
      },
    },
  });
  openPanelBrowser(scope, 'https://example.com');
  const tabs = useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser!.tabs;
  expect(tabs).toHaveLength(1);
  expect(tabs[0]).toMatchObject({ id: 'existing', title: 'Example Domain', url: 'https://example.com' });
});

it('does not leave thick colored left-border accent stripes in browser chrome', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  expect(view.container.innerHTML).not.toMatch(/border-l-(?:[248]|ctp-)/);
});

it.each([
  ['will-navigate', 'http://localhost:3000'],
  ['will-navigate', 'file:///etc/passwd'],
  ['did-navigate-in-page', 'http://localhost:3000'],
  ['did-navigate-in-page', 'file:///etc/passwd'],
  ['did-redirect-navigation', 'http://localhost:3000'],
  ['did-redirect-navigation', 'file:///etc/passwd'],
  ['did-navigate', 'http://localhost:3000'],
  ['did-navigate', 'file:///etc/passwd'],
])('blocks the guest after %s to %s', (type, destination) => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  fireEvent(guest, Object.assign(new Event(type), { url: destination }));
  expect(screen.getByRole('alert')).toHaveTextContent('disabled');
  expect(view.container.querySelector('webview')).toBeNull();
  expect(api.unregisterTab).toHaveBeenCalled();
  expect(screen.getByLabelText('Address')).toHaveValue('https://example.com');
});
it('accepts allowed guest links and redirects and removes listeners on teardown', () => {
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  const remove = vi.spyOn(guest, 'removeEventListener');
  const event = Object.assign(new Event('will-navigate'), { url: 'https://example.com/next' });
  fireEvent(guest, event);
  expect(view.container.querySelector('webview')).toBe(guest);
  fireEvent(guest, Object.assign(new Event('did-redirect-navigation'), { url: 'https://example.com/final' }));
  fireEvent(guest, Object.assign(new Event('did-navigate'), { url: 'https://example.com/final' }));
  fireEvent(guest, Object.assign(new Event('did-navigate-in-page'), { url: 'https://example.com/final#section' }));
  expect(screen.getByLabelText('Address')).toHaveValue('https://example.com/final#section');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(view.container.querySelector('webview')).toBe(guest);
  view.unmount();
  expect(remove).toHaveBeenCalledWith('will-navigate', expect.any(Function));
  expect(remove).toHaveBeenCalledWith('did-redirect-navigation', expect.any(Function));
  expect(remove).toHaveBeenCalledWith('did-navigate', expect.any(Function));
});

it('checks guest navigation against the latest protocol settings', () => {
  usePluginStore.setState({ pluginSettings: { 'project:browser': { allowLocalhost: true } } });
  const view = render(<AgentPanelBrowserSurface scope={scope} />);
  const guest = view.container.querySelector('webview')!;
  const allowed = Object.assign(new Event('will-navigate'), { url: 'http://localhost:3000' });
  fireEvent(guest, allowed);
  expect(view.container.querySelector('webview')).toBe(guest);
  expect(api.unregisterTab).not.toHaveBeenCalled();
  act(() => usePluginStore.setState({ pluginSettings: { 'project:browser': { allowLocalhost: false } } }));
  const refused = Object.assign(new Event('will-navigate'), { url: 'http://localhost:3000' });
  fireEvent(guest, refused);
  expect(view.container.querySelector('webview')).toBeNull();
  expect(api.unregisterTab).toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('Localhost URLs are disabled');
});

it('shows a New browser tab action after the last tab closes', () => {
  useAgentPanelStore.getState().update(scope, { innerTabs: {} });
  render(<AgentPanelBrowserSurface scope={scope} />);
  fireEvent.click(screen.getByRole('button', { name: 'New browser tab' }));
  expect(screen.getByLabelText('Address')).toHaveValue('');
  expect(screen.getByText('Enter an allowed URL to browse.')).toBeInTheDocument();
});

it('applies flex layout only to the focused browser tab', () => {
  useAgentPanelStore.getState().addTab(scope, 'browser');
  render(<AgentPanelBrowserSurface scope={scope} />);
  const [first, second] = screen.getAllByLabelText('Address').map(address => address.parentElement!.parentElement!);
  expect(first).toHaveClass('hidden');
  expect(first).not.toHaveClass('flex');
  expect(second).toHaveClass('flex');
  expect(second).not.toHaveClass('hidden');
});
