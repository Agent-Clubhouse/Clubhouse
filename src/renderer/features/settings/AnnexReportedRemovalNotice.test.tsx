import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AnnexReportedRemovalNotice, reportedByLabel } from './AnnexReportedRemovalNotice';
import { useAnnexStore } from '../../stores/annexStore';

const REMOVAL = { reportedByName: 'Studio Mac', heardAt: '2026-12-04T10:00:00.000Z' };

describe('AnnexReportedRemovalNotice', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAnnexStore.setState({ reportedRemoval: null } as never);
  });

  it('shows nothing when no removal was reported', async () => {
    vi.spyOn(window.clubhouse.annex, 'getReportedRemoval').mockResolvedValue(null);
    render(<AnnexReportedRemovalNotice />);
    await waitFor(() => expect(window.clubhouse.annex.getReportedRemoval).toHaveBeenCalled());
    expect(screen.queryByTestId('annex-reported-removal')).toBeNull();
  });

  it('names the reporting computer and leaves only when the person chooses Leave', async () => {
    vi.spyOn(window.clubhouse.annex, 'getReportedRemoval').mockResolvedValue(REMOVAL);
    const resolve = vi.spyOn(window.clubhouse.annex, 'resolveReportedRemoval').mockResolvedValue(true);
    render(<AnnexReportedRemovalNotice />);
    expect(await screen.findByText(/Studio Mac reported that this computer was removed/)).toBeTruthy();
    expect(resolve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Leave network'));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('leave'));
    await waitFor(() => expect(screen.queryByTestId('annex-reported-removal')).toBeNull());
  });

  it('keeps this computer as it is on Keep', async () => {
    vi.spyOn(window.clubhouse.annex, 'getReportedRemoval').mockResolvedValue(REMOVAL);
    const resolve = vi.spyOn(window.clubhouse.annex, 'resolveReportedRemoval').mockResolvedValue(true);
    render(<AnnexReportedRemovalNotice />);
    fireEvent.click(await screen.findByText('Keep'));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('keep'));
  });

  it('stays up when the answer was not applied, so the person can answer again', async () => {
    vi.spyOn(window.clubhouse.annex, 'getReportedRemoval').mockResolvedValue(REMOVAL);
    vi.spyOn(window.clubhouse.annex, 'resolveReportedRemoval').mockResolvedValue(false);
    render(<AnnexReportedRemovalNotice />);
    fireEvent.click(await screen.findByText('Leave network'));
    await waitFor(() => expect(screen.getByText('Leave network').closest('button')?.disabled).toBe(false));
    expect(screen.getByTestId('annex-reported-removal')).toBeTruthy();
  });

  it('falls back to "Another computer" without a name', () => {
    expect(reportedByLabel(undefined)).toBe('Another computer');
    expect(reportedByLabel('  ')).toBe('Another computer');
    expect(reportedByLabel('Studio Mac')).toBe('Studio Mac');
  });
});
