import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteStartupStatusPanel } from './RemoteStartupStatusPanel';
import type { StartupStatus } from '../../../shared/startup-status';
const view = (): StartupStatus => ({ version: 1, generation: '12345678-1234-1234-1234-123456789012', phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null });
const read = vi.fn();
beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [{ fingerprint: 'host-a', alias: 'Studio', state: 'disconnected', connectionGeneration: 1 }, { fingerprint: 'host-b', alias: 'Laptop', state: 'connected', connectionGeneration: 1 }] } as never);
  read.mockResolvedValue(view()); Object.assign(window.clubhouse.annexClient, { startupStatus: read });
});
const select = (value = 'host-a') => fireEvent.change(screen.getByRole('combobox', { name: 'Computer for startup status' }), { target: { value } });
it('reads only the explicit paired target, including a disconnected one, and offers no decision or restart action', async () => {
  render(<RemoteStartupStatusPanel />); expect(read).not.toHaveBeenCalled(); select();
  await screen.findByText(/Studio was waiting for a local safe-mode decision/);
  expect(read).toHaveBeenCalledExactlyOnceWith('host-a'); expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button')).toHaveAccessibleName('Check Studio startup again');
});
it('ignores late responses from another selected host', async () => {
  let finish!: (value: StartupStatus) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RemoteStartupStatusPanel />); select(); select('host-b'); await screen.findByText(/Laptop was waiting/);
  await act(async () => { finish({ ...view(), phase: 'ready', decisionRequired: false, safeMode: false }); });
  expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument();
});
it('retires an earlier connection-generation result on the same host', async () => {
  let finish!: (value: StartupStatus) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RemoteStartupStatusPanel />); select();
  act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(peer => ({ ...peer, connectionGeneration: 2 })) })));
  await screen.findByText(/Studio was waiting/);
  await act(async () => { finish({ ...view(), phase: 'ready', decisionRequired: false, safeMode: false }); });
  expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument(); expect(read).toHaveBeenCalledTimes(2);
});
it('reports unavailable status without interpreting it as a successful startup or making another request', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  render(<RemoteStartupStatusPanel />); select(); await screen.findByRole('alert');
  expect(read).toHaveBeenCalledOnce(); expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument();
});
