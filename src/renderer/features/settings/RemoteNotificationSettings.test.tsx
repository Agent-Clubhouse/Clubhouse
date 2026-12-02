import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteNotificationSettings } from './RemoteNotificationSettings';
import { projectNotificationSnapshot } from '../../../shared/remote-notification-settings';
beforeEach(() => { window.clubhouse.annexClient.getNotificationSettings = vi.fn(async () => projectNotificationSnapshot({ enabled: false })); });
it('renders saved/default text without switches, local reads, writes or OS operations', async () => {
  render(<RemoteNotificationSettings host="host-a" name="Desk" />);
  // The named list is the readout; values preserve explicit Off and inherited defaults separately.
  expect(await screen.findByLabelText('Saved notification preferences on Desk')).toHaveTextContent('Off — saved');
  expect(screen.getByLabelText('Saved notification preferences on Desk')).toHaveTextContent('On — default (not saved)');
  expect(screen.queryByRole('switch')).toBeNull(); expect(screen.queryByRole('textbox')).toBeNull();
  expect(window.clubhouse.annexClient.getNotificationSettings).toHaveBeenCalledWith('host-a');
  expect(screen.getByText(/do not verify its running settings cache/)).toBeInTheDocument();
});
it.each(['unavailable', 'older-host', 'malformed'])('keeps %s visibly unknown rather than Off/default', async kind => {
  if (kind === 'older-host') vi.mocked(window.clubhouse.annexClient.getNotificationSettings).mockRejectedValue(new Error('404 PRIVATE'));
  else vi.mocked(window.clubhouse.annexClient.getNotificationSettings).mockResolvedValue(kind === 'unavailable' ? { version: 1, state: 'unavailable', reason: 'invalid' } : { private: 'PRIVATE' } as never);
  render(<RemoteNotificationSettings host="host" name="Desk" />);
  await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Reading'));
  expect(screen.queryByLabelText('Saved notification preferences on Desk')).toBeNull(); expect(document.body.textContent).not.toContain('PRIVATE');
});
it('discards late replies after host selection changes and reloads only by a human click', async () => {
  let release!: (v: ReturnType<typeof projectNotificationSnapshot>) => void;
  vi.mocked(window.clubhouse.annexClient.getNotificationSettings).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const page = render(<RemoteNotificationSettings host="a" name="A" />);
  page.rerender(<RemoteNotificationSettings host="b" name="B" />);
  await screen.findByLabelText('Saved notification preferences on B');
  await act(async () => release(projectNotificationSnapshot(null, true)));
  expect(screen.queryByLabelText('Saved notification preferences on A')).toBeNull();
  expect(window.clubhouse.annexClient.getNotificationSettings).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reload notification preferences on B' }));
  await waitFor(() => expect(window.clubhouse.annexClient.getNotificationSettings).toHaveBeenCalledTimes(3));
});
