import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsPage } from './SettingsRoutes';

vi.mock('./ExperimentalSettingsView', () => ({
  ExperimentalSettingsView: () => <button>Paired themes</button>,
}));

afterEach(() => { vi.restoreAllMocks(); });

it('shows an accessible status while Preview loads or is off, and restores the controls when eligible', async () => {
  const user = userEvent.setup();
  let initial!: (eligible: boolean) => void;
  const read = vi.spyOn(window.clubhouse.app, 'isPreviewEligible')
    .mockImplementationOnce(() => new Promise<boolean>((resolve) => { initial = resolve; }));
  let refresh!: () => void;
  vi.spyOn(window.clubhouse.app, 'onThemeChanged').mockImplementation((callback) => {
    refresh = callback;
    return () => {};
  });
  render(<>
    <button>Settings navigation</button>
    <SettingsPage settingsContext="app" settingsSubPage="experimental" hostId={null} hostName="Local" hideNestedHostSelect />
  </>);
  expect(screen.getByRole('heading', { name: 'Experimental' })).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Checking Preview availability');
  expect(screen.queryByRole('button', { name: 'Paired themes' })).not.toBeInTheDocument();
  await act(async () => { initial(true); });
  const control = screen.getByRole('button', { name: 'Paired themes' });
  await user.tab();
  await user.tab();
  expect(control).toHaveFocus();

  let sameMode!: (eligible: boolean) => void;
  read.mockImplementationOnce(() => new Promise<boolean>((resolve) => { sameMode = resolve; }));
  act(refresh);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(control).toHaveFocus();
  await act(async () => { sameMode(true); });
  expect(screen.getByRole('button', { name: 'Paired themes' })).toBe(control);
  expect(control).toHaveFocus();

  let stale!: (eligible: boolean) => void;
  read.mockImplementationOnce(() => new Promise<boolean>((resolve) => { stale = resolve; }));
  act(refresh);
  read.mockResolvedValue(false);
  await act(async () => { refresh(); });
  expect(screen.getByRole('status')).toHaveTextContent('Experimental settings require Preview');
  expect(screen.queryByRole('button', { name: 'Paired themes' })).not.toBeInTheDocument();
  await act(async () => { stale(true); });
  expect(screen.getByRole('status')).toHaveTextContent('Experimental settings require Preview');
  await user.tab();
  expect(screen.getByRole('button', { name: 'Settings navigation' })).toHaveFocus();

  read.mockResolvedValue(true);
  await act(async () => { refresh(); });
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Paired themes' })).toHaveFocus();
});
