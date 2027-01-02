import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackStatus } from '../../../shared/feedback-types';
import { feedbackStatus } from '../feedback/feedback-test-utils';
import { clearResultText, FeedbackHeldReports, releaseResultText } from './FeedbackHeldReports';

function makeStatus(outboxOver: Partial<FeedbackStatus['outbox']> = {}): FeedbackStatus {
  const base = feedbackStatus();
  return {
    ...base,
    outbox: {
      ...base.outbox,
      heldForEnrollment: 2,
      heldBytes: 2048,
      heldUnreadable: 0,
      heldUnreadableBytes: 0,
      releaseToken: 'rel-1',
      clearToken: 'clr-1',
      ...outboxOver,
    },
  };
}

beforeEach(() => {
  window.clubhouse.feedback.releaseHeld = vi.fn();
  window.clubhouse.feedback.clearHeld = vi.fn();
});

afterEach(() => {
  cleanup();
});

describe('releaseResultText', () => {
  it('explains error codes without claiming anything was queued', () => {
    expect(releaseResultText({ released: 0, remaining: 2, failed: 0, code: 'not-enrolled' }))
      .toBe('Connect to Feedback to send held reports. Nothing was queued.');
    expect(releaseResultText({ released: 0, remaining: 2, failed: 0, code: 'storage-unavailable' }))
      .toBe("Couldn't read saved feedback on this computer. Nothing was queued. Try Send again. If it keeps happening, restart Clubhouse.");
    expect(releaseResultText({ released: 0, remaining: 2, failed: 0, code: 'stale-release' }))
      .toBe('The held reports changed. Nothing was queued.');
  });

  it('formats singular/plural counts along with remaining and failed guidance', () => {
    expect(releaseResultText({ released: 1, remaining: 0, failed: 0 }))
      .toBe('1 report queued to send.');
    expect(releaseResultText({ released: 3, remaining: 0, failed: 0 }))
      .toBe('3 reports queued to send.');
    expect(releaseResultText({ released: 1, remaining: 2, failed: 0 }))
      .toBe('1 report queued to send. 2 still held.');
    expect(releaseResultText({ released: 0, remaining: 1, failed: 1 }))
      .toBe('0 reports queued to send. 1 still held. Try Send again.');
  });
});

describe('clearResultText', () => {
  it('explains stale-release and other error codes', () => {
    expect(clearResultText({ cleared: 0, remaining: 2, failed: 0, code: 'stale-release' }))
      .toBe('The held reports changed. Nothing was cleared.');
    expect(clearResultText({ cleared: 0, remaining: 2, failed: 0, code: 'storage-unavailable' }))
      .toBe("Couldn't read saved feedback on this computer. Nothing was cleared. Try Clear again. If it keeps happening, restart Clubhouse.");
    expect(clearResultText({ cleared: 0, remaining: 2, failed: 0, code: 'not-enrolled' }))
      .toBe("Couldn't read saved feedback on this computer. Nothing was cleared. Try Clear again. If it keeps happening, restart Clubhouse.");
  });

  it('formats singular/plural cleared counts with remaining and failed guidance', () => {
    expect(clearResultText({ cleared: 1, remaining: 0, failed: 0 }))
      .toBe('1 report cleared.');
    expect(clearResultText({ cleared: 2, remaining: 0, failed: 0 }))
      .toBe('2 reports cleared.');
    expect(clearResultText({ cleared: 1, remaining: 1, failed: 1 }))
      .toBe('1 report cleared. 1 still held. Try Clear again.');
  });
});

describe('FeedbackHeldReports component', () => {
  it('renders nothing when no reports are held and there is no active message or modal', () => {
    const { container } = render(
      <FeedbackHeldReports status={makeStatus({ heldForEnrollment: 0, heldBytes: 0, releaseToken: null, clearToken: null })} onStatus={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('formats byte sizes as omitted for 0, rounded-up KB below 1 MB, and 1-decimal MB at/above 1 MB', () => {
    const { rerender } = render(
      <FeedbackHeldReports status={makeStatus({ heldForEnrollment: 1, heldBytes: 0 })} onStatus={vi.fn()} />,
    );
    expect(screen.getByTestId('feedback-held')).toHaveTextContent('1 report held');
    expect(screen.getByTestId('feedback-held').textContent).not.toMatch(/KB|MB/);

    rerender(<FeedbackHeldReports status={makeStatus({ heldForEnrollment: 1, heldBytes: 500 })} onStatus={vi.fn()} />);
    expect(screen.getByTestId('feedback-held')).toHaveTextContent('1 report held (1 KB)');

    rerender(<FeedbackHeldReports status={makeStatus({ heldForEnrollment: 2, heldBytes: 1536 * 1024 })} onStatus={vi.fn()} />);
    expect(screen.getByTestId('feedback-held')).toHaveTextContent('2 reports held (1.5 MB)');
  });

  it('clamps out-of-range unreadable counts and bytes safely', () => {
    const { rerender } = render(
      <FeedbackHeldReports
        status={makeStatus({ heldForEnrollment: 2, heldBytes: 1024, heldUnreadable: 99, heldUnreadableBytes: 999_999 })}
        onStatus={vi.fn()}
      />,
    );
    expect(screen.getByTestId('feedback-held')).toHaveTextContent('2 reports held (1 KB) · saved state unreadable');

    rerender(
      <FeedbackHeldReports
        status={makeStatus({ heldForEnrollment: 2, heldBytes: 1024, heldUnreadable: -3, heldUnreadableBytes: -50 })}
        onStatus={vi.fn()}
      />,
    );
    expect(screen.getByTestId('feedback-held')).toHaveTextContent('2 reports held (1 KB)');
    expect(screen.getByTestId('feedback-held').textContent).not.toContain('unreadable');
  });

  it('disables both Send and Clear when clearToken is missing and explains why', () => {
    render(
      <FeedbackHeldReports status={makeStatus({ releaseToken: null, clearToken: null })} onStatus={vi.fn()} />,
    );
    const held = screen.getByTestId('feedback-held');
    expect(within(held).getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(within(held).getByRole('button', { name: 'Clear' })).toBeDisabled();
    expect(held).toHaveTextContent("Couldn't read saved feedback on this computer, so these can't be sent or cleared right now.");
  });

  it('describes mixed singular and plural earlier-connection and unreadable counts accurately', () => {
    const { rerender } = render(
      <FeedbackHeldReports
        status={makeStatus({
          heldForEnrollment: 2,
          heldBytes: 2048,
          heldUnreadable: 1,
          heldUnreadableBytes: 1024,
          releaseToken: null,
        })}
        onStatus={vi.fn()}
      />,
    );
    expect(screen.getByTestId('feedback-held')).toHaveTextContent(
      '1 report is from an earlier feedback connection, and 1 has saved state that can\'t be read right now. Send isn\'t available without a working connection.',
    );

    rerender(
      <FeedbackHeldReports
        status={makeStatus({
          heldForEnrollment: 4,
          heldBytes: 4096,
          heldUnreadable: 2,
          heldUnreadableBytes: 2048,
          releaseToken: 'rel-1',
        })}
        onStatus={vi.fn()}
      />,
    );
    expect(screen.getByTestId('feedback-held')).toHaveTextContent(
      '2 reports are from an earlier feedback connection, and 2 have saved state that can\'t be read right now. Try Send first to queue them, or clear them from this computer.',
    );
  });

  it('uses the snapshot token when Send is confirmed, blocks dismissal while busy, and keeps the status message after count drops to zero', async () => {
    const onStatus = vi.fn();
    let resolveRelease!: (value: FeedbackHeldReleaseResult) => void;
    const releaseHeld = vi.fn(() => new Promise<FeedbackHeldReleaseResult>((resolve) => { resolveRelease = resolve; }));

    const { rerender } = render(
      <FeedbackHeldReports status={makeStatus({ heldForEnrollment: 2, releaseToken: 'rel-initial' })} onStatus={onStatus} releaseHeld={releaseHeld} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('feedback-held-confirm')).toHaveTextContent('2 reports (2 KB) held on this computer will be queued to send');

    // Status prop changes while dialog is open: confirmation keeps its original snapshot.
    rerender(
      <FeedbackHeldReports status={makeStatus({ heldForEnrollment: 5, releaseToken: 'rel-newer' })} onStatus={onStatus} releaseHeld={releaseHeld} />,
    );
    expect(within(dialog).getByTestId('feedback-held-confirm')).toHaveTextContent('2 reports (2 KB)');

    act(() => { fireEvent.click(within(dialog).getByRole('button', { name: 'Send' })); });
    expect(releaseHeld).toHaveBeenCalledWith('rel-initial');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled();

    // Pressing Escape while busy does not close the modal.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    const emptyStatus = makeStatus({ heldForEnrollment: 0, heldBytes: 0, releaseToken: null, clearToken: null });
    await act(async () => {
      resolveRelease({ released: 2, remaining: 0, failed: 0, status: emptyStatus });
    });

    expect(onStatus).toHaveBeenCalledWith(emptyStatus);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('2 reports queued to send.');

    // Even when parent updates status to 0 held, the status message remains visible.
    rerender(<FeedbackHeldReports status={emptyStatus} onStatus={onStatus} releaseHeld={releaseHeld} />);
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('2 reports queued to send.');
  });

  it('re-prompts with updated counts and token on stale-release for Send, and stops if token did not advance', async () => {
    const onStatus = vi.fn();
    const updatedStatus = makeStatus({
      heldForEnrollment: 3,
      heldBytes: 3072,
      heldUnreadable: 3,
      heldUnreadableBytes: 3072,
      releaseToken: 'rel-2',
    });
    const releaseHeld = vi.fn<(_token: string) => Promise<FeedbackHeldReleaseResult>>()
      .mockResolvedValueOnce({ released: 0, remaining: 3, failed: 0, code: 'stale-release', status: updatedStatus })
      .mockResolvedValueOnce({ released: 0, remaining: 3, failed: 0, code: 'stale-release', status: updatedStatus });

    render(<FeedbackHeldReports status={makeStatus({ releaseToken: 'rel-1' })} onStatus={onStatus} releaseHeld={releaseHeld} />);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }));
    });

    expect(releaseHeld).toHaveBeenCalledWith('rel-1');
    const confirm = screen.getByTestId('feedback-held-confirm');
    expect(confirm).toHaveTextContent('The held reports changed. Check the count and confirm again.');
    expect(confirm).toHaveTextContent('3 reports (3 KB)');
    expect(confirm).toHaveTextContent("This retries reports whose saved state couldn't be read right now.");

    // Second stale-release returns the same token ('rel-2'): closes dialog and displays stale text.
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }));
    });
    expect(releaseHeld).toHaveBeenLastCalledWith('rel-2');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('The held reports changed. Nothing was queued.');
  });

  it('re-prompts with updated counts and token on stale-release for Clear and completes on second confirmation', async () => {
    const onStatus = vi.fn();
    const updatedStatus = makeStatus({
      heldForEnrollment: 3,
      heldBytes: 3072,
      heldUnreadable: 1,
      heldUnreadableBytes: 1024,
      releaseToken: 'rel-2',
      clearToken: 'clr-2',
    });
    const clearedStatus = makeStatus({ heldForEnrollment: 0, heldBytes: 0, releaseToken: null, clearToken: null });
    const clearHeld = vi.fn<(_token: string) => Promise<FeedbackHeldClearResult>>()
      .mockResolvedValueOnce({ cleared: 0, remaining: 3, failed: 0, code: 'stale-release', status: updatedStatus })
      .mockResolvedValueOnce({ cleared: 3, remaining: 0, failed: 0, status: clearedStatus });

    render(<FeedbackHeldReports status={makeStatus({ clearToken: 'clr-1' })} onStatus={onStatus} clearHeld={clearHeld} />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear' }));
    });

    expect(clearHeld).toHaveBeenCalledWith('clr-1');
    const confirm = screen.getByTestId('feedback-held-confirm');
    expect(confirm).toHaveTextContent('The held reports changed. Check the count and confirm again.');
    expect(confirm).toHaveTextContent('1 report (1 KB) had unreadable saved state and may still be sendable.');

    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear' }));
    });
    expect(clearHeld).toHaveBeenLastCalledWith('clr-2');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('3 reports cleared.');
  });

  it('shows inline error messages when Send or Clear rejects and clears prior message on a new click', async () => {
    const releaseHeld = vi.fn(async () => { throw new Error('IPC timed out'); });
    const clearHeld = vi.fn(async () => { throw 'raw failure'; });

    render(
      <FeedbackHeldReports
        status={makeStatus()}
        onStatus={vi.fn()}
        releaseHeld={releaseHeld}
        clearHeld={clearHeld}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent("Couldn't queue the held reports. IPC timed out");

    // Clicking Clear clears the previous message before confirmation.
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByTestId('feedback-held-message')).toBeNull();

    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear' }));
    });
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent("Couldn't clear the held reports. raw failure");
  });

  it('defaults to window.clubhouse.feedback.releaseHeld and clearHeld when handlers are omitted', async () => {
    const emptyStatus = makeStatus({ heldForEnrollment: 0, heldBytes: 0, releaseToken: null, clearToken: null });
    vi.mocked(window.clubhouse.feedback.releaseHeld).mockResolvedValue({
      released: 2,
      remaining: 0,
      failed: 0,
      status: emptyStatus,
    });
    vi.mocked(window.clubhouse.feedback.clearHeld).mockResolvedValue({
      cleared: 2,
      remaining: 0,
      failed: 0,
      status: emptyStatus,
    });

    const onStatus = vi.fn();
    render(<FeedbackHeldReports status={makeStatus()} onStatus={onStatus} />);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }));
    });
    expect(window.clubhouse.feedback.releaseHeld).toHaveBeenCalledWith('rel-1');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear' }));
    });
    expect(window.clubhouse.feedback.clearHeld).toHaveBeenCalledWith('clr-1');
  });

  it('closes the confirmation modal on Cancel without calling releaseHeld or clearHeld', () => {
    const releaseHeld = vi.fn();
    render(<FeedbackHeldReports status={makeStatus()} onStatus={vi.fn()} releaseHeld={releaseHeld} />);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(releaseHeld).not.toHaveBeenCalled();
  });
});
