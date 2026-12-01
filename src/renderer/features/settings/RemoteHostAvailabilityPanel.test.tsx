import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteHostAvailabilityPanel } from './RemoteHostAvailabilityPanel';
import type { HostAvailability } from '../../../shared/host-availability';

const view = (): HostAvailability => ({ version: 1, revision: 'a'.repeat(64), platform: 'darwin',
  keepAwake: { supported: true, requested: false, active: false },
  startAtLogin: { supported: true, openAtLogin: false, effective: false, status: 'disabled' } });
const read = vi.fn(), change = vi.fn();
beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', fingerprint: 'host-a', alias: 'Studio', state: 'connected', connectionGeneration: 1 },
    { id: 'sat2', fingerprint: 'host-b', alias: 'Laptop', state: 'connected', connectionGeneration: 1 }] } as never);
  read.mockResolvedValue(view()); change.mockResolvedValue({ outcome: 'applied', availability: { ...view(), revision: 'b'.repeat(64), keepAwake: { supported: true, requested: true, active: true } } });
  Object.assign(window.clubhouse.annexClient, { hostAvailability: read, changeHostAvailability: change });
});
const select = (value = 'remote:host-a') => fireEvent.change(screen.getByRole('combobox', { name: 'Computer for host availability' }), { target: { value } });
it('reads nothing before explicit choice and keeps remote writes on their reviewed destination', async () => {
  render(<RemoteHostAvailabilityPanel />); expect(read).not.toHaveBeenCalled();
  select();
  const toggle = await screen.findByRole('switch', { name: 'Keep Studio awake' });
  fireEvent.click(toggle);
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith({ kind: 'remote', fingerprint: 'host-a' }, {
    version: 1, expectedRevision: 'a'.repeat(64), key: 'keepAwake', value: true,
  }));
  expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'remote', fingerprint: 'host-a' });
});
it('uses a separate explicit local choice and never substitutes it after remote failure', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  render(<RemoteHostAvailabilityPanel />); select(); await screen.findByRole('alert');
  expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'remote', fingerprint: 'host-a' });
  expect(change).not.toHaveBeenCalled();
  select('local'); await screen.findByRole('switch', { name: 'Keep This computer awake' });
  expect(read).toHaveBeenLastCalledWith({ kind: 'local' });
});
it('ignores a late previous-host read', async () => {
  let finish!: (value: HostAvailability) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RemoteHostAvailabilityPanel />); select();
  select('remote:host-b'); await screen.findByRole('switch', { name: 'Keep Laptop awake' });
  await act(async () => { finish({ ...view(), keepAwake: { supported: true, requested: true, active: true } }); });
  expect(screen.getByRole('switch', { name: 'Keep Laptop awake' })).not.toBeChecked();
});
it('retires same-host generation reads and starts with a fresh reviewed state', async () => {
  let finish!: (value: HostAvailability) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RemoteHostAvailabilityPanel />); select(); await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  act(() => useAnnexClientStore.setState(s => ({ satellites: s.satellites.map(peer => ({ ...peer, connectionGeneration: 2 })) })));
  await screen.findByRole('switch', { name: 'Keep Studio awake' });
  await act(async () => { finish({ ...view(), revision: 'c'.repeat(64), keepAwake: { supported: true, requested: true, active: true } }); });
  expect(screen.getByRole('switch', { name: 'Keep Studio awake' })).not.toBeChecked();
  expect(change).not.toHaveBeenCalled();
});
it('does not replay an unconfirmed write and requires an explicit fresh read', async () => {
  change.mockRejectedValueOnce(new Error('lost reply'));
  render(<RemoteHostAvailabilityPanel />); select(); fireEvent.click(await screen.findByRole('switch', { name: 'Keep Studio awake' }));
  await screen.findByText(/Nothing was resubmitted/);
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(change).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Reload Studio availability' }));
  await screen.findByRole('switch', { name: 'Keep Studio awake' }); expect(change).toHaveBeenCalledTimes(1);
});
it('shows OS approval separately and cannot report a registration as effective success', async () => {
  change.mockResolvedValueOnce({ outcome: 'unconfirmed', reason: 'os-approval-required', availability: { ...view(), startAtLogin: { supported: true, openAtLogin: true, effective: false, status: 'requires-approval' } } });
  render(<RemoteHostAvailabilityPanel />); select(); fireEvent.click(await screen.findByRole('switch', { name: 'Start Clubhouse at login on Studio' }));
  await screen.findByText(/OS approval is required/);
  expect(screen.getByText(/OS launch state: requires-approval/)).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Start Clubhouse at login on Studio' })).toBeDisabled();
});
