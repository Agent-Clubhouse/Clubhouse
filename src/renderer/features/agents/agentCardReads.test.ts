import { StrictMode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestrationCards } from './helpers/OrchestrationCards';
import { useGlobalHelperCap } from './helpers/orchestration-hooks';
import { useLastSession } from './states/useLastSession';

const one: Agent = { id: 'one', name: 'one', kind: 'durable', status: 'sleeping', projectId: 'p', color: 'blue', orchestrator: 'codex-cli' };
const two: Agent = { ...one, id: 'two', orchestrator: 'claude-code' };
const rows = [
  { id: 'one', lastSessionId: 's1', parentAgentId: 'parent' },
  { id: 'two', lastSessionId: 's2' },
  { id: 'one', lastSessionId: 'duplicate' },
];

function useCard(agent: Agent, path: string) {
  const last = useLastSession(agent, path, true);
  const { ownConfig, isHelper, reloadConfigs } = useOrchestrationCards(agent, path);
  return { last, ownConfig, isHelper, reloadConfigs };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAgentStore.setState({ agents: {} });
});

it('shares project, checkout and cap reads, keeping each first match and provider-specific summary', async () => {
  const list = vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue(rows);
  const info = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue({ hasGit: true, ahead: 3 });
  const summary = vi.spyOn(window.clubhouse.agent, 'getSessionSummary').mockResolvedValue(null);
  const cap = vi.spyOn(window.clubhouse.app, 'getOrchestrationSettings');
  const { result } = renderHook(() => [useCard(one, '/p'), useCard(two, '/p')]);
  await waitFor(() => expect(result.current.map((c) => c.last?.loading)).toEqual([false, false]));
  expect(list).toHaveBeenCalledExactlyOnceWith('/p');
  expect(info).toHaveBeenCalledExactlyOnceWith('/p');
  expect(cap).toHaveBeenCalledTimes(1);
  expect(summary.mock.calls).toEqual([['/p', 'one', 's1', 'codex-cli'], ['/p', 'two', 's2', 'claude-code']]);
  expect(result.current[0]).toMatchObject({ last: { sessionId: 's1', ahead: 3 }, isHelper: true });
  expect(result.current[1]).toMatchObject({ last: { sessionId: 's2', ahead: 3 }, isHelper: false });
  expect(result.current[0].ownConfig).toEqual({ parentAgentId: 'parent' });
});

it('separates exact project paths and Git worktrees, even with the same agent id', async () => {
  const list = vi.spyOn(window.clubhouse.agent, 'listDurable').mockImplementation(async (path) =>
    path === '/p' ? rows : [{ id: 'one', lastSessionId: 'other' }]);
  const info = vi.spyOn(window.clubhouse.git, 'info').mockImplementation(async (dir) => ({ hasGit: true, remote: dir }));
  const { result } = renderHook(() => [
    useLastSession(one, '/p', true),
    useLastSession({ ...two, worktreePath: '/wt' }, '/p', true),
    useLastSession(one, '/P', true),
  ]);
  await waitFor(() => expect(result.current.map((c) => c?.remote)).toEqual(['/p', '/wt', '/P']));
  expect(list.mock.calls).toEqual([['/p'], ['/P']]);
  expect(info).toHaveBeenCalledTimes(3);
  expect(result.current.map((c) => c?.sessionId)).toEqual(['s1', 's2', 'other']);
});

it('starts fresh reads for notifications, rail changes and manual reloads during an older read', async () => {
  let finish!: (value: typeof rows) => void;
  const slow = new Promise<typeof rows>((resolve) => { finish = resolve; });
  const list = vi.spyOn(window.clubhouse.agent, 'listDurable').mockReturnValueOnce(slow).mockResolvedValue(rows);
  const changes = new Set<(path: string) => void>();
  vi.spyOn(window.clubhouse.agent, 'onConfigsChanged').mockImplementation((listener) => {
    changes.add(listener);
    return () => { changes.delete(listener); };
  });
  const { result, unmount } = renderHook(() => [useOrchestrationCards(one, '/p'), useOrchestrationCards(two, '/p')]);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  await act(async () => changes.forEach((changed) => changed('/elsewhere')));
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => changes.forEach((changed) => changed('/p/')));
  expect(list).toHaveBeenCalledTimes(2);
  expect(result.current[0].isHelper).toBe(true);
  await act(async () => finish([]));
  expect(result.current[0].isHelper).toBe(true);
  await act(async () => useAgentStore.setState({ agents: { one } }));
  expect(list).toHaveBeenCalledTimes(3);
  list.mockResolvedValue([]);
  await act(async () => result.current.forEach((card) => card.reloadConfigs()));
  expect(list).toHaveBeenCalledTimes(4);
  expect(result.current[0].isHelper).toBe(false);
  unmount();
  expect(changes.size).toBe(0);
});

it('ignores cancelled readers without holding up a later mount on the same project', async () => {
  let finish!: (value: typeof rows) => void;
  const slow = new Promise<typeof rows>((resolve) => { finish = resolve; });
  const list = vi.spyOn(window.clubhouse.agent, 'listDurable').mockReturnValueOnce(slow).mockResolvedValue(rows);
  const summary = vi.spyOn(window.clubhouse.agent, 'getSessionSummary').mockResolvedValue(null);
  const before = renderHook(() => useLastSession(one, '/p', true), { wrapper: StrictMode });
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  before.unmount();
  const after = renderHook(() => useLastSession(two, '/p', true));
  await waitFor(() => expect(after.result.current?.sessionId).toBe('s2'));
  await act(async () => finish(rows));
  expect(summary).toHaveBeenCalledExactlyOnceWith('/p', 'two', 's2', 'claude-code');
});

it('drops the former parent while a mounted card switches projects', async () => {
  let finish!: (value: typeof rows) => void;
  const slow = new Promise<typeof rows>((resolve) => { finish = resolve; });
  vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValueOnce(rows).mockReturnValue(slow);
  const { result, rerender } = renderHook((path) => useOrchestrationCards(one, path), { initialProps: '/p' });
  await waitFor(() => expect(result.current.isHelper).toBe(true));
  rerender('/other');
  expect(result.current.ownConfig).toBeNull();
  await act(async () => finish([{ ...rows[0], parentAgentId: 'new parent' }]));
  expect(result.current.ownConfig).toEqual({ parentAgentId: 'new parent' });
});

it('keeps session ids available while Git is slow and reads the checkout again on a later mount', async () => {
  vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue(rows);
  let finish!: (value: { hasGit: boolean }) => void;
  const info = vi.spyOn(window.clubhouse.git, 'info')
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValue({ hasGit: true, ahead: 4 });
  const { result } = renderHook(() => [useLastSession(one, '/p', true), useLastSession(two, '/p', true)]);
  await waitFor(() => expect(result.current.map((c) => c?.sessionId)).toEqual(['s1', 's2']));
  expect(result.current.every((c) => c?.loading)).toBe(true);
  const later = renderHook(() => useLastSession(one, '/p', true));
  await waitFor(() => expect(later.result.current?.ahead).toBe(4));
  expect(info).toHaveBeenCalledTimes(2);
  await act(async () => finish({ hasGit: false }));
  expect(result.current.map((c) => c?.loading)).toEqual([false, false]);
  expect(later.result.current?.ahead).toBe(4);
});

it('recovers from synchronous failures and rejected reads without reusing the failure', async () => {
  const list = vi.spyOn(window.clubhouse.agent, 'listDurable').mockImplementationOnce(() => { throw Error('offline'); }).mockResolvedValue(rows);
  vi.spyOn(window.clubhouse.git, 'info').mockRejectedValueOnce(Error('no repo')).mockResolvedValue({ hasGit: true });
  const first = renderHook(() => useCard(one, '/p'));
  await waitFor(() => expect(first.result.current.last).toMatchObject({ sessionId: null, hasGit: false, loading: false }));
  expect(first.result.current.ownConfig).toBeFalsy();
  const later = renderHook(() => useCard(one, '/p'));
  await waitFor(() => expect(later.result.current.last).toMatchObject({ sessionId: 's1', hasGit: true }));
  expect(later.result.current.isHelper).toBe(true);
  expect(list).toHaveBeenCalledTimes(2);
});

it('keeps a settings broadcast that arrives before the shared cap read finishes', async () => {
  let finish!: (value: { globalHelperCap: number }) => void;
  const slow = new Promise<{ globalHelperCap: number }>((resolve) => { finish = resolve; });
  const get = vi.spyOn(window.clubhouse.app, 'getOrchestrationSettings').mockReturnValue(slow);
  const changes = new Set<typeof finish>();
  vi.spyOn(window.clubhouse.app, 'onOrchestrationSettingsChanged').mockImplementation((listener) => {
    changes.add(listener);
    return () => { changes.delete(listener); };
  });
  const { result, unmount } = renderHook(() => [useGlobalHelperCap(), useGlobalHelperCap()]);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  await act(async () => changes.forEach((changed) => changed({ globalHelperCap: 8 })));
  await act(async () => finish({ globalHelperCap: 3 }));
  expect(result.current.map((r) => r.cap)).toEqual([8, 8]);
  unmount();
  expect(changes.size).toBe(0);
});
