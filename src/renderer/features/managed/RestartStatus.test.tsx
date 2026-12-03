import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedRestartStatus } from '../../../shared/managed-agents-types';
import { RestartStatusDialog } from './RestartStatus';
import { wakeDurableAgent } from '../agents/wake-durable-agent';
import { useProjectStore } from '../../stores/projectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';
vi.mock('../agents/wake-durable-agent', () => ({ wakeDurableAgent: vi.fn() }));
const target = { projectPath: '/fixture', agentId: 'a', agentName: 'Test agent' };
const fixture = (patch: Partial<ManagedRestartStatus> = {}): ManagedRestartStatus => ({ version: 1, observation: 'current', managed: true, running: true, saved: true, materialized: 'different', runningMatchesDesired: false, provider: { skills: 'not_confirmed', mcpTools: 'not_confirmed', instructions: 'not_confirmed' }, waiting: { access: true, context: null, model: true, other: true }, receiptAvailable: true, receipt: { fresh: false, outcome: 'failed', requestedAt: '2026-12-02T20:00:00.000Z' }, ...patch });
function show(selected = target) { const onRetry = vi.fn(), onClose = vi.fn(); return { ...render(<RestartStatusDialog target={selected} onRetry={onRetry} onClose={onClose} />), onRetry, onClose }; }
beforeEach(() => {
  vi.clearAllMocks();
  window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture() });
  useProjectStore.setState({ projects: [{ id: 'p', name: 'Fixture', path: '/fixture' }] });
  useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', kind: 'durable', status: 'sleeping', name: 'Test agent', color: 'blue' } } });
});
describe('inspectable managed restart status', () => {
  it('separates failed receipt, current runtime, saved/materialized setup and unknown provider/context evidence', async () => {
    show(); await screen.findByText('failed');
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Differs from desired setup')).toBeInTheDocument();
    expect(screen.getAllByText('Not confirmed').length).toBeGreaterThan(2);
    expect(screen.getByText('2026-12-02T20:00:00.000Z')).toBeInTheDocument();
    expect(screen.getAllByText('Waiting for a start')).toHaveLength(3);
    expect(wakeDurableAgent).not.toHaveBeenCalled();
  });
  it('does not blindly retry a failed restart; requires a new check and a separate existing action', async () => {
    const ui = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry restart after a fresh check' }));
    await waitFor(() => expect(ui.onRetry).toHaveBeenCalledOnce());
    expect(window.clubhouse.managed.restartStatus).toHaveBeenCalledTimes(2);
    expect(ui.onClose).toHaveBeenCalledOnce();
  });
  it('refuses retry if the fresh read has a new unresolved requested receipt', async () => {
    const ui = show(); const retry = await screen.findByRole('button', { name: 'Retry restart after a fresh check' });
    vi.mocked(window.clubhouse.managed.restartStatus).mockResolvedValueOnce({ ok: true, value: fixture({ receipt: { fresh: false, outcome: 'requested', requestedAt: '2026-12-02T21:00:00Z' } }) });
    fireEvent.click(retry); await screen.findByText(/outcome is unresolved/);
    expect(ui.onRetry).not.toHaveBeenCalled(); expect(wakeDurableAgent).not.toHaveBeenCalled();
  });
  it('keeps the explicitly displayed new-session choice on retry', async () => {
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ receipt: { outcome: 'failed', fresh: true, requestedAt: '2026-12-02T20:00:00Z' } }) });
    const ui = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry with a new session after a fresh check' }));
    await waitFor(() => expect(ui.onRetry).toHaveBeenCalledWith(true));
  });
  it('refuses recovery if the fresh receipt changes the displayed session choice', async () => {
    const ui = show(); const retry = await screen.findByRole('button', { name: 'Retry restart after a fresh check' });
    vi.mocked(window.clubhouse.managed.restartStatus).mockResolvedValueOnce({ ok: true, value: fixture({ receipt: { outcome: 'failed', fresh: true, requestedAt: '2026-12-02T20:00:00Z' } }) });
    fireEvent.click(retry);
    await screen.findByRole('alert'); expect(ui.onRetry).not.toHaveBeenCalled();
  });
  it('offers no repeated restart merely because loading is unconfirmed for a matching running launch', async () => {
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ runningMatchesDesired: true, materialized: 'matches' }) });
    show(); await screen.findByText(/missing confirmation alone/);
    expect(screen.queryByRole('button', { name: 'Retry restart after a fresh check' })).not.toBeInTheDocument();
  });

  it('starts a confirmed stopped target through the existing wake helper with an explicitly new session', async () => {
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ running: false }) });
    show(); fireEvent.click(await screen.findByRole('button', { name: 'Start a new session after a fresh check' }));
    await waitFor(() => expect(wakeDurableAgent).toHaveBeenCalledWith('p', '/fixture', 'a', 'new'));
    expect(window.clubhouse.managed.restartStatus).toHaveBeenCalledTimes(3);
  });
  it('uses the selected host wake path for a stopped remote agent, never the local helper', async () => {
    const wake = vi.fn().mockResolvedValue(undefined);
    useAnnexClientStore.setState({ sendAgentWake: wake, satellites: [{ id: 'host', fingerprint: 'host', state: 'connected' }] as never });
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ running: false }) });
    show({ projectPath: '__remote__', agentId: 'remote||host||a', agentName: 'Remote agent' });
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new session after a fresh check' }));
    await waitFor(() => expect(wake).toHaveBeenCalledWith('host', 'a'));
    expect(wakeDurableAgent).not.toHaveBeenCalled();
    expect(window.clubhouse.managed.restartStatus).toHaveBeenCalledWith('__remote__', 'remote||host||a');
  });
  it('does not recover through a replaced host connection after a delayed check', async () => {
    const wake = vi.fn();
    useAnnexClientStore.setState({ sendAgentWake: wake, satellites: [{ id: 'host', fingerprint: 'host', state: 'connected', connectionGeneration: 1 }] as never });
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ running: false }) });
    show({ projectPath: '__remote__', agentId: 'remote||host||a', agentName: 'Remote agent' });
    const start = await screen.findByRole('button', { name: 'Start a new session after a fresh check' });
    let finish!: (value: unknown) => void;
    vi.mocked(window.clubhouse.managed.restartStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(start);
    act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', fingerprint: 'host', state: 'connected', connectionGeneration: 2 }] as never }));
    await act(async () => finish({ ok: true, value: fixture({ running: false }) }));
    expect(wake).not.toHaveBeenCalled(); expect(wakeDurableAgent).not.toHaveBeenCalled();
  });

  it('offers no lifecycle action after a receipt read failure, replacement-runtime race or unresolved reopen', async () => {
    for (const patch of [{ receiptAvailable: false, receipt: null }, { observation: 'changed' as const, running: null }, { receipt: { fresh: false, outcome: 'requested' as const, requestedAt: '2026-12-02T21:00:00Z' } }]) {
      window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture(patch) });
      const ui = show(); await screen.findByText('Saved setup recorded');
      expect(screen.queryByRole('button', { name: 'Retry restart after a fresh check' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Start a new session after a fresh check' })).not.toBeInTheDocument();
      ui.unmount();
    }
  });
  it('shows content-free failure and never renders a provider/native error sentinel', async () => {
    window.clubhouse.managed.restartStatus = vi.fn().mockRejectedValue(new Error('/private/REVIEW_SECRET')); show();
    await screen.findByRole('alert');
    expect(document.body.textContent).not.toContain('REVIEW_SECRET');
    expect(screen.queryByRole('button', { name: 'Retry restart after a fresh check' })).not.toBeInTheDocument();
  });
  it('retires a slow response on unmount without any recovery action', async () => {
    let finish!: (value: unknown) => void;
    window.clubhouse.managed.restartStatus = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const ui = show(); ui.unmount();
    await act(async () => finish({ ok: true, value: fixture() }));
    expect(ui.onRetry).not.toHaveBeenCalled(); expect(wakeDurableAgent).not.toHaveBeenCalled();
  });
  it('never calls provider loading confirmed just because the restart completed', async () => {
    window.clubhouse.managed.restartStatus = vi.fn().mockResolvedValue({ ok: true, value: fixture({ receipt: { fresh: false, outcome: 'completed', requestedAt: '2026-12-02T20:00:00Z' }, materialized: 'matches', runningMatchesDesired: true }) });
    show(); await screen.findByText('completed');
    expect(screen.queryByText('Confirmed by provider')).not.toBeInTheDocument();
    expect(screen.getAllByText('Not confirmed').length).toBeGreaterThan(2);
  });
});
