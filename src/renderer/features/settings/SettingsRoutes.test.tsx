import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsPage } from './SettingsRoutes';

vi.mock('./ExperimentalSettingsView', () => ({
  ExperimentalSettingsView: () => <button>Paired themes</button>,
}));

afterEach(() => { vi.restoreAllMocks(); });

it('removes and restores the open host Experimental pane on committed paired Preview changes', async () => {
  const read = vi.spyOn(window.clubhouse.app, 'isPreviewEligible').mockResolvedValue(true);
  let refresh!: () => void;
  vi.spyOn(window.clubhouse.app, 'onThemeChanged').mockImplementation((callback) => {
    refresh = callback;
    return () => {};
  });
  render(<SettingsPage settingsContext="app" settingsSubPage="experimental" hostId={null} hostName="Local" hideNestedHostSelect />);
  await screen.findByRole('button', { name: 'Paired themes' });

  let stale!: (eligible: boolean) => void;
  read.mockImplementationOnce(() => new Promise<boolean>((resolve) => { stale = resolve; }));
  act(refresh);
  read.mockResolvedValue(false);
  await act(async () => { refresh(); });
  expect(screen.queryByRole('button', { name: 'Paired themes' })).toBeNull();
  await act(async () => { stale(true); });
  expect(screen.queryByRole('button', { name: 'Paired themes' })).toBeNull();

  read.mockResolvedValue(true);
  await act(async () => { refresh(); });
  expect(screen.getByRole('button', { name: 'Paired themes' })).toBeInTheDocument();
});
