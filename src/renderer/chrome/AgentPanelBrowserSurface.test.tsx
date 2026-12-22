import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentPanelBrowserSurface } from './AgentPanelBrowserSurface';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import type { PanelBrowserState } from '../../shared/panel-browser';
import { usePluginStore } from '../plugins/plugin-store';
import { useChatStore } from '../stores/chatStore';
import { openPanelBrowser } from './agentPanelBrowserBridge';
vi.mock('./agentPanelChatBridge', () => ({ resolvePanelTarget: (scope: { agentId: string }) => ({ agentId: scope.agentId }) }));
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
afterEach(() => { cleanup(); vi.clearAllMocks(); });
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

it('pins page notes to the scoped agent and loaded URL', async () => {
  const send = vi.spyOn(useChatStore.getState(), 'send').mockResolvedValue({} as never);
  render(<AgentPanelBrowserSurface scope={scope} />);
  fireEvent.click(screen.getByText('Comment'));
  fireEvent.change(screen.getByLabelText('Page note'), { target: { value: 'Adjust the heading' } });
  fireEvent.click(screen.getByText('Send comment'));
  expect(send).toHaveBeenCalledWith('agent', expect.stringContaining('https://example.com\n\nAdjust the heading'));
  send.mockRestore();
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
