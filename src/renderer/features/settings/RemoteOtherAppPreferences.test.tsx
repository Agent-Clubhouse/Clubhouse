import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteOtherAppPreferences } from './RemoteOtherAppPreferences';
import { otherPreferencesFixture, otherPreferencesUnavailable } from '../../../../test/other-app-preferences-fixture';
beforeEach(() => { window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => otherPreferencesFixture()); });
it('renders explicit Off, platform default and literal editor text without actions', async () => {
  render(<RemoteOtherAppPreferences host="host" name="Desk" />); await screen.findByRole('table', { name: 'Update preferences on Desk' });
  const row = screen.getByRole('row', { name: /Automatic updates/ }); expect(within(row).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Off', 'On', 'Off (stored)', 'Unavailable (host cache not observed)']);
  expect(screen.getByRole('row', { name: /Clipboard compatibility/ })).toHaveTextContent('On (platform default)');
  expect(screen.getByRole('row', { name: /Editor command/ })).toHaveTextContent('$(echo x); /not/probed/editor');
  expect(within(screen.getByRole('row', { name: /Editor command/ })).getAllByRole('cell')[0].textContent).toBe('  $(echo x); /not/probed/editor  ');
  expect(screen.queryByRole('switch')).toBeNull(); expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Reload other app preferences on Desk']);
});
it('keeps update unreadability independent from clipboard/editor and never renders it as Off', async () => {
  const value = otherPreferencesFixture(); value.update = otherPreferencesUnavailable().update;
  vi.mocked(window.clubhouse.annexClient.getOtherAppPreferences).mockResolvedValue(value);
  render(<RemoteOtherAppPreferences host="host" name="Desk" />); await screen.findByText('Update preferences unavailable (unreadable).');
  expect(screen.queryByRole('table', { name: 'Update preferences on Desk' })).toBeNull(); expect(screen.getByRole('table', { name: 'Clipboard preference on Desk' })).toBeInTheDocument(); expect(screen.getByRole('table', { name: 'External editor preferences on Desk' })).toBeInTheDocument();
});
it.each(['older', 'malformed'])('keeps %s replies unavailable without local defaults', async kind => {
  if (kind === 'older') vi.mocked(window.clubhouse.annexClient.getOtherAppPreferences).mockRejectedValue(new Error('404 PRIVATE'));
  else vi.mocked(window.clubhouse.annexClient.getOtherAppPreferences).mockResolvedValue({ private: 'PRIVATE' } as never);
  render(<RemoteOtherAppPreferences host="host" name="Desk" />); await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Reading'));
  expect(screen.queryByRole('table')).toBeNull(); expect(document.body.textContent).not.toContain('PRIVATE');
});
it('discards late old-host replies and reloads only from a human click', async () => {
  let release!: (v: ReturnType<typeof otherPreferencesFixture>) => void;
  vi.mocked(window.clubhouse.annexClient.getOtherAppPreferences).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(<RemoteOtherAppPreferences host="a" name="A" />); view.rerender(<RemoteOtherAppPreferences host="b" name="B" />);
  await screen.findByRole('table', { name: 'Update preferences on B' }); await act(async () => release(otherPreferencesFixture()));
  expect(screen.queryByRole('table', { name: 'Update preferences on A' })).toBeNull(); expect(window.clubhouse.annexClient.getOtherAppPreferences).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reload other app preferences on B' })); await waitFor(() => expect(window.clubhouse.annexClient.getOtherAppPreferences).toHaveBeenCalledTimes(3));
});
