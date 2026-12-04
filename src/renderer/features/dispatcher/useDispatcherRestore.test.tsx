import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useDispatcherRestore } from './useDispatcherRestore';
import { useDispatcherStore } from './dispatcherStore';
import { useChromeStore, loadChromeState } from '../../chrome/chromeStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useLeadStore } from './leadStore';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
const on = { ...DISPATCHER_OFF, enabled: true, chatAgentId: 'd', chatPath: '/d' };
beforeEach(() => {
  useChromeStore.setState({ localDispatcherOpen: false, newAgent: null });
  useChromeStore.getState().setLocalDispatcherOpen(true);
  useUIStore.setState({ dispatcherOpen: false, explorerTab: 'agents', activeHostId: null });
  useProjectStore.setState({ activeProjectId: null });
  useAgentStore.setState({ agents: {}, activeAgentId: null });
  useDispatcherStore.setState({ state: null, loadError: null });
  useLeadStore.setState({ state: null });
  useRemoteDispatcherSelection.getState().select(null);
  vi.spyOn(window.clubhouse.dispatcher, 'getLead').mockResolvedValue({ following: false } as never);
});
function hydrate() {
  useDispatcherStore.getState().setState(on);
  useAgentStore.setState({ agents: { d: { id: 'd', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'sleeping', color: 'blue' } } });
}
it('waits for authoritative agent hydration and restores without waking or spawning', async () => {
  const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake');
  const spawn = vi.spyOn(useAgentStore.getState(), 'spawnDurableAgent');
  const view = renderHook(() => useDispatcherRestore());
  expect(view.result.current).toBe(true);
  expect(useUIStore.getState().dispatcherOpen).toBe(false);
  act(hydrate);
  await waitFor(() => expect(view.result.current).toBe(false));
  expect(useUIStore.getState().dispatcherOpen).toBe(true);
  expect(loadChromeState().localDispatcherOpen).toBe(true);
  expect(wake).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled();
});
it.each(['off', 'unavailable', 'missing-agent-id', 'navigation', 'following'] as const)('falls back without stealing focus after %s', async (mode) => {
  if (mode === 'following') vi.mocked(window.clubhouse.dispatcher.getLead).mockResolvedValue({ following: true } as never);
  const view = renderHook(() => useDispatcherRestore());
  act(() => {
    if (mode === 'off') useDispatcherStore.getState().setState(DISPATCHER_OFF);
    if (mode === 'missing-agent-id') useDispatcherStore.getState().setState({ ...on, chatAgentId: null });
    if (mode === 'unavailable') useDispatcherStore.getState().setLoadError('missing');
    if (mode === 'navigation') useProjectStore.setState({ activeProjectId: 'chosen-project' });
    if (mode === 'following') hydrate();
  });
  await waitFor(() => expect(view.result.current).toBe(false));
  if (mode === 'navigation') act(hydrate);
  expect(useUIStore.getState().dispatcherOpen).toBe(false);
});
