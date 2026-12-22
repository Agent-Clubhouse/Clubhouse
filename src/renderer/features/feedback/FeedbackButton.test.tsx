import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFeedbackStore, useFeedbackStore } from '../../stores/feedbackStore';
import { useToastStore } from '../../stores/toastStore';
import { FeedbackButton } from './FeedbackButton';
import { FeedbackDialogHost, FeedbackReviewDialog } from './FeedbackDialogHost';
import { feedbackStatus, setFeedback } from './feedback-test-utils';

const PREVIEW = 'data:image/png;base64,iVBORw0KGgo=';

// These views load on first open; have them ready so tests see the page at once.
beforeAll(async () => { await FeedbackReviewDialog.preload(); });

beforeEach(() => {
  window.clubhouse.feedback.capture = vi.fn(async () => ({ draftId: '0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e', preview: PREVIEW, shots: [] }));
  window.clubhouse.feedback.send = vi.fn(async () => ({ id: 'rep-1', status: 'saved-local' as const }));
  window.clubhouse.feedback.cancel = vi.fn(async () => {});
  useToastStore.setState({ toasts: [] });
});
afterEach(() => resetFeedbackStore());

describe('FeedbackButton', () => {
  it('renders nothing unless the switch is on and capture is allowed', () => {
    setFeedback(false);
    const { rerender } = render(<FeedbackButton variant="sidebar" />);
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
    setFeedback(true, feedbackStatus({ canCapture: false }));
    rerender(<FeedbackButton variant="sidebar" />);
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
    setFeedback(true);
    rerender(<FeedbackButton variant="sidebar" />);
    expect(screen.getByRole('button', { name: 'Send feedback' })).toBeTruthy();
  });

  it('says held reports are held, not waiting to send', () => {
    setFeedback(true, feedbackStatus({ outbox: { ...feedbackStatus().outbox, pending: 2, heldForEnrollment: 2 } }));
    render(<FeedbackButton variant="sidebar" />);
    const label = screen.getByTestId('nav-feedback').getAttribute('aria-label') ?? '';
    expect(label).toContain('2 feedback reports held, see Settings, Feedback');
    expect(label).not.toContain('waiting to send');
    expect(screen.getByTestId('feedback-marker')).toBeTruthy();
  });

  it('distinguishes unreadable held reports from earlier-connection held reports', () => {
    setFeedback(true, feedbackStatus({ outbox: { ...feedbackStatus().outbox, pending: 2, heldForEnrollment: 2, heldUnreadable: 2 } }));
    const { rerender } = render(<FeedbackButton variant="sidebar" />);
    expect(screen.getByTestId('nav-feedback').getAttribute('aria-label')).toContain('2 feedback reports held with unreadable saved state, see Settings, Feedback');

    setFeedback(true, feedbackStatus({ outbox: { ...feedbackStatus().outbox, pending: 3, heldForEnrollment: 3, heldUnreadable: 1 } }));
    rerender(<FeedbackButton variant="sidebar" />);
    expect(screen.getByTestId('nav-feedback').getAttribute('aria-label')).toContain('3 feedback reports held (2 from an earlier connection, 1 unreadable), see Settings, Feedback');
  });

  it('keeps a marker and explanation while a notice or unsent feedback is pending', () => {
    setFeedback(true, feedbackStatus({ notice: 'migration-required', outbox: { ...feedbackStatus().outbox, pending: 2 } }));
    render(<FeedbackButton variant="rail" expanded />);
    expect(screen.getByTestId('feedback-marker').getAttribute('data-kind')).toBe('notice');
    const button = screen.getByTestId('nav-feedback');
    expect(button.getAttribute('title')).toMatch(/set up again.*2 feedback reports waiting to send/);
    expect(button.textContent).toContain('Feedback');
  });

  it('after a rejected connection, says where saved reports stand instead of waiting to send', () => {
    setFeedback(true, feedbackStatus({ state: 'enrollment-response-rejected', connected: false, notice: 'enrollment-response-rejected', expiresAt: null, outbox: { ...feedbackStatus().outbox, pending: 2 } }));
    render(<FeedbackButton variant="rail" expanded />);
    expect(screen.getByTestId('feedback-marker').getAttribute('data-kind')).toBe('notice');
    const title = screen.getByTestId('nav-feedback').getAttribute('title');
    expect(title).toMatch(/That invitation was used.*2 feedback reports saved on this computer, see Settings, Feedback/);
    expect(title).not.toMatch(/waiting to send/);
  });

  it.each(['expired', 'access-required', 'connection-uncertain'] as const)('with the %s notice, says where saved reports stand too', (notice) => {
    setFeedback(true, feedbackStatus({ state: notice, connected: false, notice, outbox: { ...feedbackStatus().outbox, pending: 1 } }));
    render(<FeedbackButton variant="rail" expanded />);
    const title = screen.getByTestId('nav-feedback').getAttribute('title');
    expect(title).toMatch(/1 feedback report saved on this computer, see Settings, Feedback/);
    expect(title).not.toMatch(/waiting to send/);
  });

  it('offline still says waiting to send', () => {
    setFeedback(true, feedbackStatus({ state: 'offline', connected: false, outbox: { ...feedbackStatus().outbox, pending: 2 } }));
    render(<FeedbackButton variant="rail" expanded />);
    expect(screen.getByTestId('nav-feedback').getAttribute('title')).toMatch(/2 feedback reports waiting to send/);
  });

  it('never shows a button for an install that never enrolled, whatever the notice', () => {
    setFeedback(true, feedbackStatus({ state: 'enrollment-response-rejected', connected: false, enrolled: false, canCapture: false, notice: 'enrollment-response-rejected', expiresAt: null }));
    render(<FeedbackButton variant="rail" />);
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
  });

  it('captures first, then opens the review dialog with the preview', async () => {
    setFeedback(true);
    render(<><FeedbackButton variant="sidebar" /><FeedbackDialogHost /></>);
    fireEvent.click(screen.getByTestId('nav-feedback'));
    expect(await screen.findByTestId('feedback-review')).toBeTruthy();
    expect(window.clubhouse.feedback.capture).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('feedback-preview').getAttribute('src')).toBe(PREVIEW);
  });

  it('keeps an open review when capture eligibility flips mid-review', async () => {
    setFeedback(true);
    render(<><FeedbackButton variant="sidebar" /><FeedbackDialogHost /></>);
    fireEvent.click(screen.getByTestId('nav-feedback'));
    await screen.findByTestId('feedback-review');
    act(() => { useFeedbackStore.setState({ status: feedbackStatus({ canCapture: false, notice: 'expired' }) }); });
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
    expect(screen.getByTestId('feedback-review')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('What happened?'), { target: { value: 'still here' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    expect(window.clubhouse.feedback.send).toHaveBeenCalledWith(expect.objectContaining({ notes: 'still here', includeScreenshot: true }));
  });

  it('tells the user when capture fails', async () => {
    setFeedback(true);
    window.clubhouse.feedback.capture = vi.fn(async () => { throw new Error('Feedback needs an enrollment'); });
    render(<><FeedbackButton variant="sidebar" /><FeedbackDialogHost /></>);
    await act(async () => { fireEvent.click(screen.getByTestId('nav-feedback')); });
    await waitFor(() => expect(useToastStore.getState().toasts.map((t) => t.message)).toContain("Couldn't capture feedback: Feedback needs an enrollment"));
    expect(screen.queryByTestId('feedback-review')).toBeNull();
  });

  it('keeps an open review when a new capture arrives, and cancels the new one', () => {
    setFeedback(true);
    render(<FeedbackDialogHost />);
    act(() => useFeedbackStore.getState().openDraft({ draftId: '0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e', preview: PREVIEW, shots: [] }));
    fireEvent.change(screen.getByLabelText('What happened?'), { target: { value: 'half-written note' } });
    act(() => useFeedbackStore.getState().openDraft({ draftId: '1c6d7b3f-2a4e-4d9f-8b8c-3e5f7a9b1d2f', preview: PREVIEW, shots: [] }));
    expect(window.clubhouse.feedback.cancel).toHaveBeenCalledWith('1c6d7b3f-2a4e-4d9f-8b8c-3e5f7a9b1d2f');
    expect(window.clubhouse.feedback.cancel).not.toHaveBeenCalledWith('0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e');
    expect(useFeedbackStore.getState().draft?.draftId).toBe('0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e');
    expect(screen.getByLabelText('What happened?')).toHaveValue('half-written note');
  });

  it('names the capture shortcut in the button title', () => {
    setFeedback(true);
    render(<FeedbackButton variant="sidebar" />);
    expect(screen.getByTestId('nav-feedback').getAttribute('title')).toMatch(/^Send feedback \((⌘⇧2|Ctrl\+Shift\+2) captures what's under the pointer\)/);
  });

  it('starts following main from the dialog host alone', () => {
    const init = vi.fn(async () => {});
    useFeedbackStore.setState({ init });
    render(<FeedbackDialogHost />);
    expect(init).toHaveBeenCalled();
  });
});
