import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validatePaneOpen } from '../../shared/agent-panel-mcp';
import { openPanelBrowser } from './agentPanelBrowserBridge';
import { AgentPanelShell } from './AgentPanelShell';
import { resetPaneAppliedSequencesForTesting } from './useAgentPanelMcpSync';
import { DEFAULT_PANEL, PANEL_STORAGE_KEY, panelScopeKey, useAgentPanelStore } from './agentPanelStore';

vi.mock('./agentPanelChatBridge', () => ({
  useAgentPanelEditBridge: () => {},
  usePanelTarget: () => ({ root: '/agent/worktree' }),
  resolvePanelTarget: () => null,
}));
vi.mock('./pluginTabSurfaces', () => ({ useLegacyPluginTabs: () => [] }));
vi.mock('../features/terminal/ShellTerminal', () => ({ ShellTerminal: () => <div>Shell</div> }));
vi.mock('./AgentPanelFilesSurface', () => ({ AgentPanelFilesSurface: () => null }));
vi.mock('./AgentPanelChangesSurface', () => ({ AgentPanelChangesSurface: () => null }));
vi.mock('./AgentPanelArtifactsSurface', () => ({ AgentPanelArtifactsSurface: () => null }));

const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
const other = { ...scope, agentId: 'other' };
const saved = { ...DEFAULT_PANEL, innerTabs: {
  terminal: { tabs: [{ id: 'shell', title: 'Terminal 1' }], activeTab: 'shell' },
  browser: { tabs: [{ id: 'page', title: 'https://example.com' }], activeTab: 'page' },
} };
beforeEach(() => {
  localStorage.clear();
  useAgentPanelStore.setState({ panels: { [panelScopeKey(scope)]: saved }, activeScope: null, liveBrowserTabs: {} });
  resetPaneAppliedSequencesForTesting();
  window.clubhouse.agentPanel.sync = vi.fn<typeof window.clubhouse.agentPanel.sync>().mockResolvedValue([]);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(window.clubhouse.pty, 'spawnShell').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'kill').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'onData').mockReturnValue(vi.fn());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const rail = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('neither spawns a shell nor loads a page for saved tabs until their surface is shown', async () => {
  const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
  expect(view.container.querySelector('webview')).toBeNull();
  rail('Files');
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
  expect(view.container.querySelector('webview')).toBeNull();

  rail('Terminal');
  await screen.findByText('Shell');
  expect(view.container.querySelector('webview')).toBeNull();
  rail('Browser');
  const page = view.container.querySelector('webview');
  expect(page).not.toBeNull();

  const session = screen.getByText('Shell');
  rail('Files');
  rail('Files');
  expect(screen.getByTestId('agent-panel')).not.toBeVisible();
  expect(screen.getByText('Shell')).toBe(session);
  expect(view.container.querySelector('webview')).toBe(page);
  expect(window.clubhouse.pty.spawnShell).toHaveBeenCalledTimes(1);
  expect(window.clubhouse.pty.kill).not.toHaveBeenCalled();
});

it('does not respawn on returning to an agent whose panel is closed', async () => {
  const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  rail('Terminal');
  await screen.findByText('Shell');
  rail('Terminal');
  view.rerender(<AgentPanelShell scope={other}>Chat</AgentPanelShell>);
  await waitFor(() => expect(window.clubhouse.pty.kill).toHaveBeenCalledTimes(1));
  view.rerender(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText('Shell')).toBeNull();
  expect(window.clubhouse.pty.spawnShell).toHaveBeenCalledTimes(1);
});

it.each(['openPanelBrowser', 'pane_open'] as const)('loads only the requested guest for a Follow-off background %s', async source => {
  const register = vi.spyOn(window.clubhouse.panelBrowser, 'registerTab').mockResolvedValue(undefined as never);
  const url = 'https://example.com/background';
  useAgentPanelStore.getState().update(scope, { follow: false });
  if (source === 'pane_open') {
    vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue([{ seq: 1, request: validatePaneOpen({ surface: 'browser', url }) }]);
  }
  const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  if (source === 'openPanelBrowser') {
    expect(view.container.querySelector('webview')).toBeNull();
    act(() => openPanelBrowser(scope, url));
  }
  const guest = await waitFor(() => {
    const found = view.container.querySelector(`webview[src="${url}"]`);
    expect(found).not.toBeNull();
    return found!;
  });
  Object.assign(guest, { getWebContentsId: () => 42 });
  fireEvent(guest, new Event('dom-ready'));
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent', webContentsId: 42 }));
  expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].surface).toBe('files');
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
  expect(localStorage.getItem(PANEL_STORAGE_KEY)).not.toContain('liveBrowserTabs');
  const sources = () => Array.from(view.container.querySelectorAll('webview'), page => page.getAttribute('src'));
  expect(sources()).toEqual([url]);

  rail('Browser');
  expect(sources()).toEqual(['https://example.com', url]);
  expect(view.container.querySelector(`webview[src="${url}"]`)).toBe(guest);

  rail('Close panel');
  view.rerender(<AgentPanelShell scope={other}>Chat</AgentPanelShell>);
  view.rerender(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  await act(async () => { await Promise.resolve(); });
  expect(sources()).toEqual([]);
});

it('drops an unvisited background request when leaving its agent', () => {
  useAgentPanelStore.getState().update(scope, { follow: false });
  const view = render(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  act(() => openPanelBrowser(scope, 'https://example.com/background'));
  expect(view.container.querySelectorAll('webview')).toHaveLength(1);
  view.rerender(<AgentPanelShell scope={{ ...scope }}>Chat</AgentPanelShell>);
  expect(view.container.querySelectorAll('webview')).toHaveLength(1);
  view.rerender(<AgentPanelShell scope={other}>Chat</AgentPanelShell>);
  view.rerender(<AgentPanelShell scope={scope}>Chat</AgentPanelShell>);
  expect(view.container.querySelector('webview')).toBeNull();
});
