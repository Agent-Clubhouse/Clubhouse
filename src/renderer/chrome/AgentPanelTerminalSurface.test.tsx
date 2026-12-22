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
it('reconstructs a dev server URL across PTY chunks and opens it in Browser', async () => {
  render(<AgentPanelTerminalSurface scope={scope} />);
  await screen.findByText('Shell');
  const id = vi.mocked(window.clubhouse.pty.spawnShell).mock.calls[0][0];
  const receive = vi.mocked(window.clubhouse.pty.onData).mock.calls[0][0];
  act(() => receive(id, 'Ready http://local'));
  expect(screen.queryByText('http://localhost:3000/dashboard')).toBeNull();
  act(() => receive(id, 'host:3000/dashboard\n'));
  act(() => receive(id, 'http://localhost:3000/dashboard\n'));
  expect(screen.getAllByText('http://localhost:3000/dashboard')).toHaveLength(1);
  fireEvent.click(screen.getByText('http://localhost:3000/dashboard'));
  const panel = useAgentPanelStore.getState().panels[panelScopeKey(scope)];
  expect(panel.surface).toBe('browser');
  expect(panel.innerTabs.browser?.tabs[0].title).toBe('http://localhost:3000/dashboard');
});
it('does not join URL fragments across lines or beyond the bounded tail', async () => {
  render(<AgentPanelTerminalSurface scope={scope} />);
  await screen.findByText('Shell');
  const id = vi.mocked(window.clubhouse.pty.spawnShell).mock.calls[0][0];
  const receive = vi.mocked(window.clubhouse.pty.onData).mock.calls[0][0];
  act(() => receive(id, 'Ready http://local\n'));
  act(() => receive(id, 'host:3000/dashboard\n'));
  expect(screen.queryByText('http://localhost:3000/dashboard')).toBeNull();
  act(() => receive(id, `http://local${'x'.repeat(256)}`));
  act(() => receive(id, 'host:3000/dashboard\n'));
  expect(screen.queryByText('http://localhost:3000/dashboard')).toBeNull();
});
it('shows a New terminal action after the last tab closes', async () => {
  useAgentPanelStore.getState().update(scope, { innerTabs: {} });
  render(<AgentPanelTerminalSurface scope={scope} />);
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'New terminal tab' }));
  await screen.findByText('Shell');
  expect(window.clubhouse.pty.spawnShell).toHaveBeenCalledTimes(1);
});
it('applies flex layout only to the focused terminal tab', async () => {
  useAgentPanelStore.getState().addTab(scope, 'terminal');
  render(<AgentPanelTerminalSurface scope={scope} />);
  await waitFor(() => expect(screen.getAllByText('Shell')).toHaveLength(2));
  const [first, second] = screen.getAllByText('Shell').map(shell => shell.parentElement!);
  expect(first).toHaveClass('hidden');
  expect(first).not.toHaveClass('flex');
  expect(second).toHaveClass('flex');
  expect(second).not.toHaveClass('hidden');
});
