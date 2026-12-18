import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MainPanel, SidebarPanel } from './main';
import { makeSessionId, terminalState } from './state';
import { createPluginAPI } from '../../plugin-api-factory';
import { manifest } from './manifest';
import { usePluginStore } from '../../plugin-store';
import { _resetEnforcedViolations } from '../../plugin-api-shared';
import { createMockAPI } from '../../testing';
import * as logger from '../../renderer-logger';
import { useAgentStore } from '../../../stores/agentStore';
import { useChromeStore } from '../../../chrome/chromeStore';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';

const projectId = 'remote||host||project';
const agent = {
  id: 'remote||host||agent', projectId, name: 'Host agent', kind: 'durable' as const,
  status: 'sleeping' as const, color: 'blue', branch: 'host-agent-branch',
  // Deliberately no worktreePath: the host, not the renderer, resolves its cwd.
};

beforeEach(() => {
  terminalState.reset();
  useChromeFlagStore.setState({ enabled: true });
  useChromeStore.setState({ projectScopeId: null });
  useAgentStore.setState({ activeAgentId: agent.id });
  useRemoteProjectStore.setState({ remoteAgents: { [agent.id]: agent } });
  useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'connected', connectionGeneration: 1 }] as never });
});

function apiWithBuffer(buffer = '') {
  const api = createMockAPI({ context: { mode: 'project', projectId, projectPath: '__remote__' } });
  api.agents.list = vi.fn(() => [agent]);
  api.terminal.spawn = vi.fn().mockResolvedValue(undefined);
  api.terminal.kill = vi.fn().mockResolvedValue(undefined);
  api.terminal.getBuffer = vi.fn().mockResolvedValue(buffer);
  api.terminal.ShellTerminal = () => <div data-testid="remote-shell" />;
  return api;
}

it('shows a bounded Annex open failure with the shipped Terminal manifest and API factory', async () => {
  const api = createPluginAPI({
    pluginId: manifest.id, scope: 'project', projectId, projectPath: '__remote__',
    pluginPath: '', settings: {}, subscriptions: [],
  }, 'project', manifest);
  const spawn = vi.spyOn(window.clubhouse.annexClient, 'ptySpawnShell')
    .mockRejectedValueOnce(new Error('Host refused attach ' + 'x'.repeat(1000) + 'hidden-tail'));
  const previousViolations = usePluginStore.getState().permissionViolations;
  const log = vi.spyOn(logger, 'rendererLog');
  try {
    render(<MainPanel api={api} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not open terminal: Host refused attach');
    // The log names the action and a stable class, never the error text.
    expect(log).toHaveBeenCalledWith('ui:terminal:failure', 'warn', 'Terminal open failed', { meta: { action: 'open', remote: true, failure: 'Error' } });
    expect(JSON.stringify(log.mock.calls)).not.toContain('Host refused');
    expect(alert).not.toHaveTextContent('hidden-tail');
    expect(spawn).toHaveBeenCalledWith('host', 'plugin:terminal:' + makeSessionId(projectId, 'agent', agent.id), 'project', 'agent');
    expect(usePluginStore.getState().permissionViolations).toEqual(previousViolations);
    act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'disconnected', connectionGeneration: 2 }] as never }));
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    spawn.mockRestore();
  }
});

it('offers the original remote agent as a shell target without a disclosed host path', () => {
  render(<SidebarPanel api={apiWithBuffer()} />);
  expect(screen.getByRole('button', { name: 'Host agent' })).toBeEnabled();
  expect(screen.queryByText('No worktree')).not.toBeInTheDocument();
});

it('follows the selected remote agent rather than silently opening the project root', async () => {
  const api = apiWithBuffer();
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalled());
  expect(vi.mocked(api.terminal.spawn).mock.calls[0][0]).toBe(makeSessionId(projectId, 'agent', agent.id));
  expect(vi.mocked(api.terminal.spawn).mock.calls[0][2]).toBe(agent.id);
});

it('reattaches on remote remount even when detached-shell output is cached', async () => {
  // The existing main-process spawn operation reattaches first. Cached text
  // alone does not reacquire the shell on the new event connection.
  useChromeStore.setState({ projectScopeId: projectId });
  const api = apiWithBuffer('cached detached shell output');
  const first = render(<MainPanel api={api} />);
  await act(async () => {});
  first.unmount();
  vi.mocked(api.terminal.spawn).mockClear();
  render(<MainPanel api={api} />);
  await act(async () => {});
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
  expect(api.terminal.kill).not.toHaveBeenCalled();
});

it.each([
  { id: 'remote||other-host||agent', projectId: 'remote||other-host||project' },
  { id: 'remote||host||other-agent', projectId: 'remote||host||other-project' },
])('does not target a selected agent from another host/project: $id', async (other) => {
  const unrelated = { ...agent, ...other };
  useAgentStore.setState({ activeAgentId: unrelated.id });
  useRemoteProjectStore.setState({ remoteAgents: { [unrelated.id]: unrelated } });
  const api = apiWithBuffer();
  api.agents.list = vi.fn(() => []);
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalled());
  expect(vi.mocked(api.terminal.spawn).mock.calls[0][0]).toBe(makeSessionId(projectId, 'project'));
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
});

it('honors explicit remote project-root selection while an agent is active', async () => {
  useChromeStore.setState({ projectScopeId: projectId });
  const api = apiWithBuffer();
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalled());
  expect(vi.mocked(api.terminal.spawn).mock.calls[0][0]).toBe(makeSessionId(projectId, 'project'));
});

it('keeps local directory spawning and cached local remount behavior', async () => {
  const api = apiWithBuffer();
  api.context = { ...api.context, projectId: 'local-project', projectPath: '/local/project' };
  const first = render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledWith(makeSessionId('local-project', 'project'), '/local/project'));
  first.unmount();
  vi.mocked(api.terminal.getBuffer).mockResolvedValue('local live screen');
  vi.mocked(api.terminal.spawn).mockClear();
  render(<MainPanel api={api} />);
  await act(async () => {});
  expect(api.terminal.spawn).not.toHaveBeenCalled();
  expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running');
  expect(api.terminal.kill).not.toHaveBeenCalled();
});

it('does not dispatch a second start when a live mounted remote view rerenders', async () => {
  useChromeStore.setState({ projectScopeId: projectId });
  const api = apiWithBuffer();
  const view = render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(1));
  view.rerender(<MainPanel api={api} />);
  await act(async () => {});
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
  expect(api.terminal.kill).not.toHaveBeenCalled();
});

it('reattaches after connection retirement and ignores the old pending acknowledgement', async () => {
  const api = apiWithBuffer('stale cached output');
  const replies: Array<() => void> = [];
  vi.mocked(api.terminal.spawn).mockImplementation(() => new Promise<void>(resolve => replies.push(resolve)));
  render(<MainPanel api={api} />);
  await waitFor(() => expect(replies).toHaveLength(1));
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'disconnected', connectionGeneration: 2 }] as never }));
  await act(async () => replies[0]());
  expect(screen.getByTestId('terminal-status')).toHaveTextContent('Starting');
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'connected', connectionGeneration: 2 }] as never }));
  await waitFor(() => expect(replies).toHaveLength(2));
  await act(async () => replies[1]());
  expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running');
  expect(api.terminal.getBuffer).not.toHaveBeenCalled();
  expect(api.terminal.kill).not.toHaveBeenCalled();
});

it('requires a new acknowledgement on a same-state connection generation replacement, not an alias edit', async () => {
  const api = apiWithBuffer();
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(1));
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'connected', connectionGeneration: 1, alias: 'Renamed' }] as never }));
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'connected', connectionGeneration: 2 }] as never }));
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(2));
});

it('does not replace the current shell status or feedback with a retired connection refusal', async () => {
  const api = apiWithBuffer();
  api.ui.showError = vi.fn();
  let refuse!: (error: Error) => void;
  vi.mocked(api.terminal.spawn).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(1));
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'connected', connectionGeneration: 2 }] as never }));
  await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
  await act(async () => refuse(new Error('Old connection retired')));
  expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running');
  expect(api.ui.showError).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('uses the same host-resolved agent selection from the classic terminal sidebar', async () => {
  useChromeFlagStore.setState({ enabled: false });
  const api = apiWithBuffer();
  render(<><SidebarPanel api={api} /><MainPanel api={api} /></>);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Host agent' }));
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenLastCalledWith(makeSessionId(projectId, 'agent', agent.id), '__remote__', agent.id));
  expect(api.terminal.kill).not.toHaveBeenCalled();
});

it('keeps the live shell and reports a refused close instead of starting a replacement', async () => {
  // The one-shot violation guard is module-global; clear it so a violation in this test cannot be masked.
  _resetEnforcedViolations();
  const previousStore = usePluginStore.getState();
  previousStore.registerPlugin(manifest, 'builtin', '', 'activated');
  previousStore.enableApp(manifest.id);
  const bridge = window.clubhouse.annexClient;
  const spawn = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockRejectedValue(new Error('Host refused close'));
  window.clubhouse.annexClient = { ...bridge, ptySpawnShell: spawn, ptyCloseShell: close };
  try {
    const api = createPluginAPI({
      pluginId: manifest.id, scope: 'project', projectId, projectPath: '__remote__',
      pluginPath: '', settings: {}, subscriptions: [],
    }, 'project', manifest);
    render(<MainPanel api={api} />);
    await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
    const log = vi.spyOn(logger, 'rendererLog');
    fireEvent.click(screen.getByTestId('terminal-restart-btn'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not restart terminal: Host refused close');
    expect(log).toHaveBeenCalledWith('ui:terminal:failure', 'warn', 'Terminal restart failed', { meta: { action: 'restart', remote: true, failure: 'Error' } });
    expect(JSON.stringify(log.mock.calls)).not.toContain('Host refused');
    // A permission violation records and logs synchronously, in the same call that schedules its
    // deferred disablement; neither may have happened, so no disablement timer exists to fire.
    await act(async () => {});
    expect(log).not.toHaveBeenCalledWith('core:plugins', 'error', expect.stringContaining('Permission violation'));
    const state = usePluginStore.getState();
    expect(state.permissionViolations).toEqual(previousStore.permissionViolations);
    expect(state.appEnabled).toContain(manifest.id);
    expect(state.plugins[manifest.id].status).toBe('activated');
    expect(close).toHaveBeenCalledWith('host', 'plugin:terminal:' + makeSessionId(projectId, 'agent', agent.id));
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running');
  } finally {
    window.clubhouse.annexClient = bridge;
    usePluginStore.setState(previousStore, true);
  }
});

it('does not restart from a late close reply belonging to a retired connection', async () => {
  const api = apiWithBuffer();
  let closed!: () => void;
  vi.mocked(api.terminal.kill).mockImplementation(() => new Promise<void>(resolve => { closed = resolve; }));
  render(<MainPanel api={api} />);
  await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByTestId('terminal-restart-btn'));
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'disconnected', connectionGeneration: 2 }] as never }));
  await act(async () => closed());
  expect(api.terminal.spawn).toHaveBeenCalledTimes(1);
});
