import { beforeEach, expect, it, vi } from 'vitest';
import { createTerminalAPI } from './plugin-api-terminal';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { createMockContext } from './testing';

const projectId = 'remote||host||project';
const agent = { id: 'remote||host||agent', projectId, kind: 'durable' as const, name: 'Host agent', status: 'sleeping' as const, color: 'blue' };
const context = () => createMockContext({ pluginId: 'terminal', projectId, projectPath: '__remote__' });

beforeEach(() => {
  useRemoteProjectStore.setState({ remoteAgents: { [agent.id]: agent } });
  window.clubhouse.annexClient.ptySpawnShell = vi.fn().mockResolvedValue(undefined);
  window.clubhouse.pty.spawnShell = vi.fn().mockResolvedValue(undefined);
});

it('forwards only the original matched host/project agent identity, never renderer cwd authority', async () => {
  await createTerminalAPI(context()).spawn('selected', '/controller/untrusted/path', agent.id);
  expect(window.clubhouse.annexClient.ptySpawnShell).toHaveBeenCalledExactlyOnceWith('host', 'plugin:terminal:selected', 'project', 'agent');
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
});

it.each([
  { id: agent.id, projectId: 'remote||host||different-project' },
  { id: 'remote||different-host||agent', projectId },
])('refuses a different original host/project before transport: $id $projectId', async (other) => {
  useRemoteProjectStore.setState({ remoteAgents: { [other.id]: { ...agent, ...other } } });
  await expect(createTerminalAPI(context()).spawn('selected', '__remote__', other.id)).rejects.toThrow('no longer available');
  expect(window.clubhouse.annexClient.ptySpawnShell).not.toHaveBeenCalled();
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
});

it('refuses a retired agent instead of silently opening the project root', async () => {
  const api = createTerminalAPI(context());
  useRemoteProjectStore.setState({ remoteAgents: {} });
  await expect(api.spawn('selected', '__remote__', agent.id)).rejects.toThrow('no longer available');
  expect(window.clubhouse.annexClient.ptySpawnShell).not.toHaveBeenCalled();
});

it('preserves the legacy project-root argument list and propagates a host refusal', async () => {
  const api = createTerminalAPI(context());
  await api.spawn('root', '/ignored/controller/path');
  expect(window.clubhouse.annexClient.ptySpawnShell).toHaveBeenCalledExactlyOnceWith('host', 'plugin:terminal:root', 'project');
  vi.mocked(window.clubhouse.annexClient.ptySpawnShell).mockRejectedValueOnce(new Error('Host refused'));
  await expect(api.spawn('root')).rejects.toThrow('Host refused');
  expect(window.clubhouse.pty.spawnShell).not.toHaveBeenCalled();
});

it('preserves local cwd and default-project behavior', async () => {
  const api = createTerminalAPI(createMockContext({ pluginId: 'terminal', projectId: 'local', projectPath: '/local/project' }));
  await api.spawn('explicit', '/local/worktree');
  await api.spawn('default');
  expect(window.clubhouse.pty.spawnShell).toHaveBeenNthCalledWith(1, 'plugin:terminal:explicit', '/local/worktree');
  expect(window.clubhouse.pty.spawnShell).toHaveBeenNthCalledWith(2, 'plugin:terminal:default', '/local/project');
  expect(window.clubhouse.annexClient.ptySpawnShell).not.toHaveBeenCalled();
});
