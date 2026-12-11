import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SelectedAvailability } from './RemoteHostAvailabilityPanel';
import type { HostAvailability, HostAvailabilityTarget } from '../../../shared/host-availability';

const view = (): HostAvailability => ({ version: 1, revision: 'a'.repeat(64), platform: 'darwin',
  keepAwake: { supported: true, requested: false, active: false },
  startAtLogin: { supported: true, openAtLogin: false, effective: false, status: 'disabled' } });
const read = vi.fn(), change = vi.fn();
const studio: HostAvailabilityTarget = { kind: 'remote', fingerprint: 'host-a' };
const laptop: HostAvailabilityTarget = { kind: 'remote', fingerprint: 'host-b' };
const local: HostAvailabilityTarget = { kind: 'local' };
beforeEach(() => {
  read.mockResolvedValue(view()); change.mockResolvedValue({ outcome: 'applied', availability: { ...view(), revision: 'b'.repeat(64), keepAwake: { supported: true, requested: true, active: true } } });
  Object.assign(window.clubhouse.annexClient, { hostAvailability: read, changeHostAvailability: change });
});
it('reads and writes only the given remote target', async () => {
  render(<SelectedAvailability target={studio} name="Studio" />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Keep Studio awake' }));
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(studio, {
    version: 1, expectedRevision: 'a'.repeat(64), key: 'keepAwake', value: true,
  }));
  expect(read).toHaveBeenCalledExactlyOnceWith(studio);
});
it('reads this computer as the local target', async () => {
  render(<SelectedAvailability target={local} name="This computer" />);
  await screen.findByRole('switch', { name: 'Keep This computer awake' });
  expect(read).toHaveBeenCalledExactlyOnceWith({ kind: 'local' });
});
it('shows a failed remote read without substituting another computer or writing', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  render(<SelectedAvailability target={studio} name="Studio" />); await screen.findByRole('alert');
  expect(read).toHaveBeenCalledExactlyOnceWith(studio);
  expect(change).not.toHaveBeenCalled();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
});
it('ignores a late previous-host read', async () => {
  let finish!: (value: HostAvailability) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const page = render(<SelectedAvailability target={studio} name="Studio" />);
  page.rerender(<SelectedAvailability target={laptop} name="Laptop" />);
  await screen.findByRole('switch', { name: 'Keep Laptop awake' });
  await act(async () => { finish({ ...view(), keepAwake: { supported: true, requested: true, active: true } }); });
  expect(screen.getByRole('switch', { name: 'Keep Laptop awake' })).not.toBeChecked();
});
it('retires a read from an earlier connection generation and starts with a fresh state', async () => {
  let finish!: (value: HostAvailability) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  // The paired About page keys this section by fingerprint and connection generation.
  const page = render(<SelectedAvailability key="host-a:1" target={studio} name="Studio" />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  page.rerender(<SelectedAvailability key="host-a:2" target={studio} name="Studio" />);
  await screen.findByRole('switch', { name: 'Keep Studio awake' });
  await act(async () => { finish({ ...view(), revision: 'c'.repeat(64), keepAwake: { supported: true, requested: true, active: true } }); });
  expect(screen.getByRole('switch', { name: 'Keep Studio awake' })).not.toBeChecked();
  expect(change).not.toHaveBeenCalled();
});
it('does not replay an unconfirmed write and requires an explicit fresh read', async () => {
  change.mockRejectedValueOnce(new Error('lost reply'));
  render(<SelectedAvailability target={studio} name="Studio" />); fireEvent.click(await screen.findByRole('switch', { name: 'Keep Studio awake' }));
  await screen.findByText(/Nothing was resubmitted/);
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(change).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Reload Studio availability' }));
  await screen.findByRole('switch', { name: 'Keep Studio awake' }); expect(change).toHaveBeenCalledTimes(1);
});
it('shows OS approval separately and cannot report a registration as effective success', async () => {
  change.mockResolvedValueOnce({ outcome: 'unconfirmed', reason: 'os-approval-required', availability: { ...view(), startAtLogin: { supported: true, openAtLogin: true, effective: false, status: 'requires-approval' } } });
  render(<SelectedAvailability target={studio} name="Studio" />); fireEvent.click(await screen.findByRole('switch', { name: 'Start Clubhouse at login on Studio' }));
  await screen.findByText(/OS approval is required/);
  expect(screen.getByText(/OS launch state: requires-approval/)).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Start Clubhouse at login on Studio' })).toBeDisabled();
});
