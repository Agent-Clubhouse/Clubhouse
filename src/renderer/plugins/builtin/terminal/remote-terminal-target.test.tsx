import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MainPanel, SidebarPanel } from './main';
import { makeSessionId, terminalState } from './state';
import { createMockAPI } from '../../testing';
import { useAgentStore } from '../../../stores/agentStore';
import { useChromeStore } from '../../../chrome/chromeStore';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';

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
});

function apiWithBuffer(buffer = '') {
  const api = createMockAPI({ context: { mode: 'project', projectId, projectPath: '__remote__' } });
  api.agents.list = vi.fn(() => [agent]);
  api.terminal.spawn = vi.fn().mockResolvedValue(undefined);
  api.terminal.getBuffer = vi.fn().mockResolvedValue(buffer);
  api.terminal.ShellTerminal = () => <div data-testid="remote-shell" />;
  return api;
}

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
