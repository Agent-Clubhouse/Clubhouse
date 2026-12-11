import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SelectedStartup } from './RemoteStartupStatusPanel';
import type { StartupStatus } from '../../../shared/startup-status';
const view = (): StartupStatus => ({ version: 1, generation: '12345678-1234-1234-1234-123456789012', phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null });
const read = vi.fn();
beforeEach(() => {
  read.mockResolvedValue(view()); Object.assign(window.clubhouse.annexClient, { startupStatus: read });
});
it('reads only the given paired target and offers no decision or restart action', async () => {
  render(<SelectedStartup fingerprint="host-a" name="Studio" />);
  await screen.findByText(/Studio was waiting for a local safe-mode decision/);
  expect(read).toHaveBeenCalledExactlyOnceWith('host-a'); expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button')).toHaveAccessibleName('Check Studio startup again');
});
it('ignores late responses from another host', async () => {
  let finish!: (value: StartupStatus) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const page = render(<SelectedStartup fingerprint="host-a" name="Studio" />);
  page.rerender(<SelectedStartup fingerprint="host-b" name="Laptop" />); await screen.findByText(/Laptop was waiting/);
  await act(async () => { finish({ ...view(), phase: 'ready', decisionRequired: false, safeMode: false }); });
  expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument();
});
it('retires an earlier connection-generation result on the same host', async () => {
  let finish!: (value: StartupStatus) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  // The paired About page keys this section by fingerprint and connection generation.
  const page = render(<SelectedStartup key="host-a:1" fingerprint="host-a" name="Studio" />);
  page.rerender(<SelectedStartup key="host-a:2" fingerprint="host-a" name="Studio" />);
  await screen.findByText(/Studio was waiting/);
  await act(async () => { finish({ ...view(), phase: 'ready', decisionRequired: false, safeMode: false }); });
  expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument(); expect(read).toHaveBeenCalledTimes(2);
});
it('reports unavailable status without interpreting it as a successful startup or making another request', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  render(<SelectedStartup fingerprint="host-a" name="Studio" />); await screen.findByRole('alert');
  expect(read).toHaveBeenCalledOnce(); expect(screen.queryByText(/completed startup/)).not.toBeInTheDocument();
});
