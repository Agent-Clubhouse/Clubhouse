import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentPanelTerminalSurface, devServerLinks } from './AgentPanelTerminalSurface';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
vi.mock('./agentPanelChatBridge', () => ({ usePanelTarget: () => ({ root: '/agent/worktree' }) }));
vi.mock('../features/terminal/ShellTerminal', () => ({ ShellTerminal: () => <div>Shell</div> }));
beforeEach(() => {
  useAgentPanelStore.setState({ panels: { [panelScopeKey(scope)]: { ...DEFAULT_PANEL, innerTabs: { terminal: { tabs: [{ id: 'one', title: 'Terminal 1' }], activeTab: 'one' } } } } });
  vi.spyOn(window.clubhouse.pty, 'spawnShell').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'kill').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'onData').mockReturnValue(vi.fn());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('starts in the worktree and disposes the PTY when the tab closes', async () => {
  const view = render(<AgentPanelTerminalSurface scope={scope} />);
  await screen.findByText('Shell');
  expect(window.clubhouse.pty.spawnShell).toHaveBeenCalledWith(expect.any(String), '/agent/worktree');
  act(() => useAgentPanelStore.getState().update(scope, { innerTabs: {} }));
  await waitFor(() => expect(window.clubhouse.pty.kill).toHaveBeenCalled());
  view.unmount();
});
it('opens printed dev server links in the Browser surface', async () => {
  render(<AgentPanelTerminalSurface scope={scope} />);
  await screen.findByText('Shell');
  const id = vi.mocked(window.clubhouse.pty.spawnShell).mock.calls[0][0];
  act(() => vi.mocked(window.clubhouse.pty.onData).mock.calls[0][0](id, 'Ready http://localhost:3000/app'));
  fireEvent.click(screen.getByText('http://localhost:3000/app'));
  expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].surface).toBe('browser');
});
it('detects loopback addresses and ignores remote HTTP addresses', () => {
  expect(devServerLinks('http://localhost:3000 https://127.0.0.1:4000/a http://example.com:80')).toEqual(['http://localhost:3000', 'https://127.0.0.1:4000/a']);
});
it('tears down the prior agent session when selection changes', async () => {
  const view = render(<AgentPanelTerminalSurface key="first" scope={scope} />);
  await screen.findByText('Shell');
  view.rerender(<AgentPanelTerminalSurface key="second" scope={{ ...scope, agentId: 'second' }} />);
  expect(window.clubhouse.pty.kill).toHaveBeenCalled();
  expect(screen.queryByText('Shell')).toBeNull();
});
