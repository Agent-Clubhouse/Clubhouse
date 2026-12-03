import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Agent } from '../../../shared/types';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useToastStore } from '../../stores/toastStore';
import { useAgentRowActions } from './useAgentRowActions';

const managedState = vi.hoisted(() => ({ enabled: false }));
vi.mock('../managed/managedApi', () => ({ useManagedStatus: () => ({ value: managedState.enabled ? { managed: true, running: true } : null }) }));
vi.mock('../managed/restart', () => ({ requestManagedRestart: vi.fn(), openRestartStatus: vi.fn() }));
import { openRestartStatus, requestManagedRestart } from '../managed/restart';
const remote: Agent = { id: 'remote||sat||q', projectId: 'remote||sat||p', name: 'Remote quick', kind: 'quick', status: 'sleeping', color: 'red' };

describe('remote row removal', () => {
  beforeEach(() => {
    managedState.enabled = false;
    useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } });
    useToastStore.setState({ toasts: [] });
  });

  it('removes the remote row only after the host confirms dismissal', async () => {
    let complete: (value: unknown) => void = () => {};
    window.clubhouse.annexClient.chatCommand = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    const { result } = renderHook(() => useAgentRowActions(remote));
    let pending: unknown;
    act(() => { pending = result.current.find(a => a.id === 'remove')!.handler(); });
    expect(useRemoteProjectStore.getState().remoteAgents[remote.id]).toBeDefined();
    await act(async () => { complete({ status: 'completed' }); await pending; });
    expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('sat', { type: 'quick.dismiss', projectId: 'p', agentId: 'q' });
    expect(useRemoteProjectStore.getState().remoteAgents[remote.id]).toBeUndefined();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it.each(['rejected', 'failed', 'disconnected'])('keeps the row and shows a %s failure', async status => {
    window.clubhouse.annexClient.chatCommand = status === 'disconnected'
      ? vi.fn().mockRejectedValue(new Error('Disconnected'))
      : vi.fn().mockResolvedValue({ status, error: { message: 'Host refused' } });
    const { result } = renderHook(() => useAgentRowActions(remote));
    await act(async () => { await result.current.find(a => a.id === 'remove')!.handler(); });
    expect(useRemoteProjectStore.getState().remoteAgents[remote.id]).toBeDefined();
    expect(useToastStore.getState().toasts[0]?.message).toContain(status === 'disconnected' ? 'Disconnected' : 'Host refused');
  });
});


it('offers the native managed Restart actions for a running remote managed agent', () => {
  managedState.enabled = true;
  try {
    const agent = { ...remote, kind: 'durable' as const, status: 'running' as const };
    const { result } = renderHook(() => useAgentRowActions(agent));
    act(() => result.current.find((a) => a.id === 'restart')!.handler());
    expect(requestManagedRestart).toHaveBeenCalledWith({ projectPath: '__remote__', agentId: agent.id, agentName: agent.name }, { fresh: false });
    act(() => result.current.find((a) => a.id === 'restart-fresh')!.handler());
    expect(requestManagedRestart).toHaveBeenLastCalledWith({ projectPath: '__remote__', agentId: agent.id, agentName: agent.name }, { fresh: true });
  } finally { managedState.enabled = false; }
});


it('keeps restart inspection available for a stopped remote durable agent after reopen', () => {
  const agent = { ...remote, kind: 'durable' as const, status: 'sleeping' as const };
  const { result } = renderHook(() => useAgentRowActions(agent));
  act(() => result.current.find(action => action.id === 'restart-status')!.handler());
  expect(openRestartStatus).toHaveBeenCalledWith({ projectPath: '__remote__', agentId: agent.id, agentName: agent.name });
});
