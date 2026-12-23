import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScribeOverview, ScribeSummary } from '../../../shared/scribe';
import { ScribeSettingsSection } from './ScribeSettingsSection';

const api = () => window.clubhouse.scribe;
const NIGHT: ScribeSummary = { id: 's1', title: 'Night watch', endsAt: Date.parse('2030-01-02T03:04:00'), hasNotes: true };
const DAY: ScribeSummary = { id: 's2', title: 'Day watch', endsAt: Date.parse('2030-01-03T03:04:00'), hasNotes: false };
const on = (...scribes: ScribeSummary[]): ScribeOverview => ({ enabled: true, scribes });

/** What main's `scribe:changed` broadcast calls. */
let changed: () => void;
const unfollow = vi.fn();

beforeEach(() => {
  vi.spyOn(api(), 'getOverview').mockResolvedValue(on(NIGHT, DAY));
  vi.spyOn(api(), 'onChanged').mockImplementation((heard) => { changed = heard as () => void; return unfollow; });
});
afterEach(() => { vi.restoreAllMocks(); unfollow.mockClear(); });

describe('Settings > Dispatcher > Scribe', () => {
  it('lists the running Scribes with their end, notes and Stop, and has no way to start one', async () => {
    render(<ScribeSettingsSection />);
    const list = await screen.findByRole('list', { name: 'Running Scribes' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(screen.getByTestId('scribe-s1')).getByText(/^Ends /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open notes of Night watch' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Open notes of Day watch' })).toBeDisabled();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('says how to get one when none runs', async () => {
    vi.mocked(api().getOverview).mockResolvedValue(on());
    render(<ScribeSettingsSection />);
    expect(await screen.findByTestId('scribe-empty-list')).toHaveTextContent('Ask the Dispatcher');
  });

  it('opens the notes by id', async () => {
    const openNotes = vi.spyOn(api(), 'openNotes').mockResolvedValue(undefined);
    render(<ScribeSettingsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open notes of Night watch' }));
    await waitFor(() => expect(openNotes).toHaveBeenCalledWith('s1'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops one and shows what is left', async () => {
    const stop = vi.spyOn(api(), 'stop').mockImplementation(async () => { vi.mocked(api().getOverview).mockResolvedValue(on(DAY)); });
    render(<ScribeSettingsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Night watch' }));
    await waitFor(() => expect(screen.queryByText('Night watch')).toBeNull());
    expect(stop).toHaveBeenCalledWith('s1');
    expect(screen.getByText('Day watch')).toBeInTheDocument();
  });

  it('turns Scribe off and shows what main saved', async () => {
    const setEnabled = vi.spyOn(api(), 'setEnabled').mockImplementation(async () => {
      vi.mocked(api().getOverview).mockResolvedValue({ enabled: false, scribes: [] });
    });
    render(<ScribeSettingsSection />);
    const toggle = await screen.findByRole('switch', { name: 'Enable Scribe' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(setEnabled).toHaveBeenCalledWith(false);
  });

  it('keeps the saved state and says why when a change fails', async () => {
    vi.spyOn(api(), 'setEnabled').mockRejectedValue(new Error('disk full'));
    render(<ScribeSettingsSection />);
    const toggle = await screen.findByRole('switch', { name: 'Enable Scribe' });
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change that. disk full');
    expect(toggle).toBeChecked();
    await waitFor(() => expect(toggle).toBeEnabled());
  });

  it('says why notes could not be opened', async () => {
    vi.spyOn(api(), 'openNotes').mockRejectedValue(new Error('no application'));
    render(<ScribeSettingsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open notes of Night watch' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the notes.');
  });

  it('follows changes made elsewhere, and stops following when closed', async () => {
    const { unmount } = render(<ScribeSettingsSection />);
    await screen.findByText('Night watch');
    vi.mocked(api().getOverview).mockResolvedValue(on(DAY));
    await act(async () => { changed(); });
    expect(screen.queryByText('Night watch')).toBeNull();
    unmount();
    expect(unfollow).toHaveBeenCalledTimes(1);
  });

  it('shows the newest answer when an older one comes late', async () => {
    let answerFirst: (value: ScribeOverview) => void = () => {};
    vi.mocked(api().getOverview).mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
    render(<ScribeSettingsSection />);
    await act(async () => { changed(); });
    expect(screen.getByText('Day watch')).toBeInTheDocument();
    await act(async () => { answerFirst(on()); });
    expect(screen.getByText('Day watch')).toBeInTheDocument();
  });

  it('offers to try again when it could not load', async () => {
    vi.mocked(api().getOverview).mockRejectedValueOnce(new Error('not ready'));
    render(<ScribeSettingsSection />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Scribe settings.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Night watch')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
