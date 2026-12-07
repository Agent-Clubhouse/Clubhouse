import React from 'react';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { TerminalCanvasWidget } from './TerminalCanvasWidget';
import { createMockAPI } from '../../testing';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useToastStore } from '../../../stores/toastStore';

const shellMountSpy = vi.fn();
const shellUnmountSpy = vi.fn();
vi.mock('../../../features/terminal/ShellTerminal', () => ({
  ShellTerminal: () => {
    React.useEffect(() => {
      shellMountSpy();
      return () => {
        shellUnmountSpy();
      };
    }, []);
    return <div data-testid="shell" />;
  },
}));

const projectId = 'remote||sat||project';

function setup(spawn = vi.fn().mockResolvedValue(undefined), metadata: Record<string, unknown> = { projectId, cwd: '/remote' }, onUpdateMetadata = vi.fn()) {
  const api = createMockAPI();
  api.context = { ...api.context, mode: 'project', projectId };
  api.projects.list = () => [{ id: projectId, name: 'Remote', path: '/remote' }];
  api.annex.ptySpawnShell = spawn;
  api.annex.ptyGetBuffer = vi.fn().mockResolvedValue('');
  render(<TerminalCanvasWidget widgetId="test" api={api} metadata={metadata} onUpdateMetadata={onUpdateMetadata} size={{ width: 500, height: 400 }} />);
  return spawn;
}

describe('remote terminal canvas spawn', () => {
  beforeEach(() => useToastStore.setState({ toasts: [] }));

  it('starts the shell on the selected computer', async () => {
    const spawn = setup();
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running'));
    expect(spawn).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:test', 'project', undefined);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('offers host-resolved agent directories without requiring a worktree path in the snapshot', async () => {
    // mapDurableAgent sends ids and branch, but no host worktree path.
    useRemoteProjectStore.getState().applySatelliteSnapshot('sat', 'Host', {
      projects: [{ id: 'project', name: 'Remote', path: '/host/project' }],
      agents: { project: [{ id: 'agent', projectId: 'project', name: 'Host agent', kind: 'durable', color: 'blue', status: 'sleeping', branch: 'agent-branch' }] },
      quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 1,
    });
    expect(useRemoteProjectStore.getState().remoteAgents['remote||sat||agent'].worktreePath).toBeUndefined();
    const update = vi.fn();
    setup(undefined, { projectId }, update);
    fireEvent.click(await screen.findByText('Host agent'));
    expect(update).toHaveBeenCalledWith({ cwd: '__remote__', shellAgentId: 'agent' });
    expect(screen.getByText('Project root')).toBeInTheDocument();
  });

  it.each([false, true])('resolves the selected agent directory on the host and shows refusal=%s', async (refused) => {
    const spawn = vi.fn();
    if (refused) spawn.mockRejectedValue(new Error('Host refused agent directory'));
    else spawn.mockResolvedValue(undefined);
    setup(spawn, { projectId, cwd: '__remote__', shellAgentId: 'agent' });
    await waitFor(() => expect(spawn).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:test', 'project', 'agent'));
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent(refused ? 'Exited' : 'Running'));
    if (refused) expect(useToastStore.getState().toasts[0]?.message).toContain('Host refused agent directory');
    else expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('shows a close refusal and keeps the selected terminal until a confirmed close', async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error('Host refused close')).mockResolvedValue(undefined);
    window.clubhouse.annexClient.ptyCloseShell = close;
    const update = vi.fn();
    setup(undefined, { projectId, cwd: '/remote' }, update);
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running'));
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }));
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('Host refused close'));
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remote' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ cwd: null, projectId, shellAgentId: null }));
  });

  it('retains a remote shell on temporary unmount', async () => {
    const close = vi.spyOn(window.clubhouse.annexClient, 'ptyCloseShell').mockResolvedValue(undefined);
    const kill = vi.spyOn(window.clubhouse.pty, 'kill');
    const api = createMockAPI();
    api.context = { ...api.context, mode: 'project', projectId };
    api.projects.list = () => [{ id: projectId, name: 'Remote', path: '/remote' }];
    api.annex.ptyGetBuffer = vi.fn().mockResolvedValue('existing shell output');
    const view = render(<TerminalCanvasWidget widgetId="retained" api={api} metadata={{ projectId, cwd: '/remote' }} onUpdateMetadata={vi.fn()} size={{ width: 500, height: 400 }} />);
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running'));
    view.unmount();
    expect(close).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('shows a failed shell request and does not report running', async () => {
    setup(vi.fn().mockRejectedValue(new Error('Computer disconnected')));
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Exited'));
    expect(useToastStore.getState().toasts[0]?.message).toContain('Could not open terminal: Computer disconnected');
    expect(screen.getByTestId('canvas-terminal-status')).not.toHaveTextContent('Running');
  });
});

afterEach(() => vi.restoreAllMocks());

it.each([false, true])('retains shells on unmount and cancels pending lookup (resolved first: %s)', async (resolvedFirst) => {
  let resolve!: (buffer: string) => void;
  const kill = vi.fn();
  const spawnShell = vi.fn();
  vi.spyOn(window.clubhouse.pty, 'kill').mockImplementation(kill);
  vi.spyOn(window.clubhouse.pty, 'spawnShell').mockImplementation(spawnShell);
  vi.spyOn(window.clubhouse.pty, 'getBuffer').mockImplementation(() => new Promise<string>((done) => { resolve = done; }));
  vi.spyOn(window.clubhouse.pty, 'onExit').mockReturnValue(vi.fn());
  const props = {
    widgetId: 'terminal', metadata: { cwd: '/project', projectId: 'project' },
    api: { context: { mode: 'app' }, projects: { list: () => [] } },
    onUpdateMetadata: vi.fn(), size: { width: 480, height: 360 },
  } as unknown as CanvasWidgetComponentProps;
  const view = render(<TerminalCanvasWidget {...props} />);
  if (resolvedFirst) await act(async () => { resolve('existing shell output'); });
  view.unmount();
  if (!resolvedFirst) await act(async () => { resolve(''); });
  expect(kill).not.toHaveBeenCalled();
  expect(spawnShell).not.toHaveBeenCalled();
});

it('remounts ShellTerminal on local canvas terminal restart even when spawn resolves in one batch', async () => {
  shellMountSpy.mockClear();
  shellUnmountSpy.mockClear();
  const kill = vi.spyOn(window.clubhouse.pty, 'kill').mockResolvedValue(undefined);
  const spawnShell = vi.spyOn(window.clubhouse.pty, 'spawnShell').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.pty, 'getBuffer').mockResolvedValue('');
  vi.spyOn(window.clubhouse.pty, 'onExit').mockReturnValue(vi.fn());
  const props = {
    widgetId: 'local-restart',
    metadata: { cwd: '/project', projectId: 'project' },
    api: { context: { mode: 'app' }, projects: { list: () => [{ id: 'project', name: 'Project', path: '/project' }] } },
    onUpdateMetadata: vi.fn(),
    size: { width: 480, height: 360 },
  } as unknown as CanvasWidgetComponentProps;

  render(<TerminalCanvasWidget {...props} />);
  // 'Running' is committed to the DOM in the same commit that mounts ShellTerminal, but React runs
  // that mount's passive effect afterwards, so wait for the real effect count, not just the status.
  await waitFor(() => {
    expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running');
    expect(shellMountSpy).toHaveBeenCalledTimes(1);
  });
  expect(shellUnmountSpy).toHaveBeenCalledTimes(0);

  fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }));
  await waitFor(() => expect(spawnShell).toHaveBeenCalledTimes(2));
  // The old 'Running' DOM can still be present right after spawn is called, and the replacement's
  // effect runs after its commit, so wait for the keyed remount's actual unmount/mount counts.
  await waitFor(() => {
    expect(shellUnmountSpy).toHaveBeenCalledTimes(1);
    expect(shellMountSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running');
  });
  expect(kill).toHaveBeenCalledTimes(1);
  expect(shellUnmountSpy).toHaveBeenCalledTimes(1);
  expect(shellMountSpy).toHaveBeenCalledTimes(2);
});
