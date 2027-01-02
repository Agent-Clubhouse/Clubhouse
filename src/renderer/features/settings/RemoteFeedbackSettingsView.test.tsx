import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import { FEEDBACK_NOTICE_TEXT } from '../../stores/feedbackStore';
import { connectFailedMessage, formatDate } from './FeedbackSettingsView';
import { RemoteFeedbackSettingsView } from './RemoteFeedbackSettingsView';
import type { RemotePageProps } from './remotePageParts';

const PAGE: RemotePageProps = {
  satelliteId: 'mini',
  fingerprint: 'fp-mini',
  hostName: 'Mac Mini',
  connected: true,
  generation: 1,
};

function makeStatus(overrides: Partial<FeedbackStatus> = {}): FeedbackStatus {
  return {
    started: true,
    state: 'disconnected',
    connected: false,
    enrolled: false,
    canCapture: false,
    notice: null,
    expiresAt: null,
    storage: { available: true },
    outbox: {
      state: 'idle',
      pending: 0,
      blocked: 0,
      heldForEnrollment: 0,
      heldBytes: 0,
      heldUnreadable: 0,
      heldUnreadableBytes: 0,
      releaseToken: null,
      clearToken: null,
      bytes: 0,
      maxItems: 10,
      maxBytes: 32 * 1024 * 1024,
    },
    received: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe('RemoteFeedbackSettingsView', () => {
  it('shows reconnect status and disables Refresh when disconnected without querying the host', () => {
    const getStatus = vi.fn();
    window.clubhouse.annexClient.appGetFeedbackStatus = getStatus;

    render(<RemoteFeedbackSettingsView {...PAGE} connected={false} />);

    expect(screen.getByTestId('remote-feedback-settings')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Feedback' })).toBeInTheDocument();
    expect(screen.getByText(/Screenshot capture stays on the computer where the window is shown/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to view its feedback status.');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('shows loading state, surfaces read failure, and recovers on Refresh', async () => {
    let rejectFirst!: (err: Error) => void;
    const getStatus = vi.fn()
      .mockReturnValueOnce(new Promise<FeedbackStatus>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(makeStatus({ connected: true, enrolled: true, state: 'connected' }));
    window.clubhouse.annexClient.appGetFeedbackStatus = getStatus;

    render(<RemoteFeedbackSettingsView {...PAGE} />);

    expect(screen.getByRole('status')).toHaveTextContent('Reading feedback status from Mac Mini…');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();

    await act(async () => { rejectFirst(new Error('offline')); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read feedback status from Mac Mini.');

    const refresh = screen.getByRole('button', { name: 'Refresh' });
    expect(refresh).toBeEnabled();
    fireEvent.click(refresh);

    expect(await screen.findByTestId('remote-feedback-connected')).toHaveTextContent('Connected on Mac Mini');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(getStatus).toHaveBeenCalledWith('fp-mini');
  });

  it('renders connected state with and without expiry date', async () => {
    const expiresIso = '2027-06-15T12:00:00.000Z';
    const expectedDate = formatDate(expiresIso);
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn()
      .mockResolvedValueOnce(makeStatus({ connected: true, enrolled: true, state: 'connected', expiresAt: expiresIso }))
      .mockResolvedValueOnce(makeStatus({ connected: true, enrolled: true, state: 'connected', expiresAt: null }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    const connectedRow = await screen.findByTestId('remote-feedback-connected');
    expect(connectedRow).toHaveTextContent('Connected on Mac Mini');
    expect(connectedRow).toHaveTextContent(`Access expires ${expectedDate}.`);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('remote-feedback-connected')).not.toHaveTextContent('Access expires'));
  });

  it('renders storage-unavailable warning and disables Connect when keyring is unavailable', async () => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus({
      state: 'storage-unavailable',
      storage: { available: false, reason: 'plaintext-backend' },
    }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);

    expect(await screen.findByTestId('remote-feedback-storage-unavailable')).toHaveTextContent(
      'Feedback on Mac Mini needs its system keyring to keep credentials safe, and secure storage is not available right now.',
    );
    expect(screen.getByLabelText('Invitation')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
  });

  it('renders previous access expiry and saved-access disconnect when disconnected but previously enrolled', async () => {
    const expiresIso = '2027-04-10T12:00:00.000Z';
    const expectedDate = formatDate(expiresIso);
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus({
      enrolled: true,
      expiresAt: expiresIso,
    }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);

    expect(await screen.findByTestId('remote-feedback-disconnected')).toHaveTextContent(
      `Previous access on Mac Mini expires ${expectedDate}.`,
    );
    expect(screen.getByTestId('remote-feedback-enrolled')).toHaveTextContent('Feedback access is saved on Mac Mini.');
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  });

  it('connects with a trimmed invitation, clears the input at once, and ignores blank submissions', async () => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus());
    let resolveConnect!: (v: { connected: boolean; status: FeedbackStatus }) => void;
    const connect = vi.fn(() => new Promise<{ connected: boolean; status: FeedbackStatus }>((r) => { resolveConnect = r; }));
    window.clubhouse.annexClient.appConnectFeedback = connect;

    render(<RemoteFeedbackSettingsView {...PAGE} />);

    const input = await screen.findByLabelText('Invitation') as HTMLInputElement;
    // Blank / whitespace submission does nothing.
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(connect).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  secret-invite-123  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    // Cleared immediately before the request resolves, and controls are locked while saving.
    expect(input.value).toBe('');
    expect(connect).toHaveBeenCalledExactlyOnceWith('fp-mini', 'secret-invite-123');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();

    await act(async () => {
      resolveConnect({ connected: true, status: makeStatus({ connected: true, enrolled: true, state: 'connected' }) });
    });

    expect(screen.getByTestId('remote-feedback-connected')).toHaveTextContent('Connected on Mac Mini');
    expect(screen.getByTestId('remote-feedback-message')).toHaveTextContent('Connected on Mac Mini.');
  });

  it.each([
    [null, connectFailedMessage(null)],
    ['connection-uncertain' as const, connectFailedMessage('connection-uncertain')],
    ['access-required' as const, connectFailedMessage('access-required')],
  ])('shows failed connect message for notice %s', async (notice, expected) => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus());
    window.clubhouse.annexClient.appConnectFeedback = vi.fn(async () => ({
      connected: false,
      status: makeStatus({ notice }),
    }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Invitation'), { target: { value: 'inv-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByTestId('remote-feedback-message')).toHaveTextContent(expected);
  });

  it('suppresses duplicate remote-feedback-message when enrollment-response-rejected matches noticeText', async () => {
    const rejectedStatus = makeStatus({
      state: 'enrollment-response-rejected',
      notice: 'enrollment-response-rejected',
      enrolled: true,
    });
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus());
    window.clubhouse.annexClient.appConnectFeedback = vi.fn(async () => ({
      connected: false,
      status: rejectedStatus,
    }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Invitation'), { target: { value: 'inv-rejected' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByTestId('remote-feedback-notice')).toHaveTextContent(
      FEEDBACK_NOTICE_TEXT['enrollment-response-rejected'],
    );
    expect(screen.queryByTestId('remote-feedback-message')).toBeNull();
    expect(screen.getByTestId('remote-feedback-enrolled')).toHaveTextContent(
      'Feedback is not connected on Mac Mini. Disconnect clears this message, and saved reports stay on Mac Mini.',
    );
  });

  it('reports generic connect failure without echoing the invitation when appConnectFeedback rejects', async () => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus());
    window.clubhouse.annexClient.appConnectFeedback = vi.fn(async () => {
      throw new Error('server rejected secret-invite-xyz');
    });

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Invitation'), { target: { value: 'secret-invite-xyz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    const msg = await screen.findByTestId('remote-feedback-message');
    expect(msg).toHaveTextContent("Couldn't connect on Mac Mini.");
    expect(msg.textContent).not.toContain('secret-invite-xyz');
  });

  it.each([
    [{ forgotten: true, revoked: true }, 'Disconnected on Mac Mini.'],
    [
      { forgotten: true, revoked: false },
      "Disconnected on Mac Mini. The server couldn't be told; the access will lapse on its own.",
    ],
    [
      { forgotten: false, revoked: false },
      "Couldn't disconnect on Mac Mini. The saved access couldn't be removed from secure storage.",
    ],
  ])('handles disconnect result %j', async (result, expectedMessage) => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => makeStatus({
      connected: true,
      enrolled: true,
      state: 'connected',
    }));
    window.clubhouse.annexClient.appDisconnectFeedback = vi.fn(async () => ({
      ...result,
      status: makeStatus({ connected: false, enrolled: !result.forgotten }),
    }));

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));

    expect(await screen.findByTestId('remote-feedback-message')).toHaveTextContent(expectedMessage);
    expect(window.clubhouse.annexClient.appDisconnectFeedback).toHaveBeenCalledExactlyOnceWith('fp-mini');
  });

  it('delegates held report release and clear actions to annexClient without calling local feedback bridge', async () => {
    const heldStatus = makeStatus({
      connected: true,
      enrolled: true,
      state: 'connected',
      outbox: {
        ...makeStatus().outbox,
        pending: 2,
        heldForEnrollment: 2,
        heldBytes: 2048,
        releaseToken: 'rel-tok',
        clearToken: 'clr-tok',
      },
    });
    const afterRelease = makeStatus({ connected: true, enrolled: true, state: 'connected' });
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => heldStatus);
    const releaseHeld = vi.fn(async () => ({ released: 2, remaining: 0, failed: 0, status: afterRelease }));
    const clearHeld = vi.fn(async () => ({ cleared: 2, remaining: 0, failed: 0, status: afterRelease }));
    const localRelease = vi.fn();
    const localClear = vi.fn();
    window.clubhouse.annexClient.appReleaseHeldFeedback = releaseHeld;
    window.clubhouse.annexClient.appClearHeldFeedback = clearHeld;
    window.clubhouse.feedback.releaseHeld = localRelease;
    window.clubhouse.feedback.clearHeld = localClear;

    const { unmount } = render(<RemoteFeedbackSettingsView {...PAGE} />);
    const heldSection = await screen.findByTestId('feedback-held');
    expect(heldSection).toHaveTextContent('2 reports held (2 KB)');
    // Held reports are excluded from waiting count, so outbox summary stays hidden.
    expect(screen.queryByTestId('remote-feedback-outbox')).toBeNull();

    fireEvent.click(within(heldSection).getByRole('button', { name: 'Send' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send' }));
    });
    expect(releaseHeld).toHaveBeenCalledExactlyOnceWith('fp-mini', 'rel-tok');
    expect(localRelease).not.toHaveBeenCalled();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('2 reports queued to send.');
    unmount();

    // Verify Clear delegation as well.
    render(<RemoteFeedbackSettingsView {...PAGE} />);
    const heldAgain = await screen.findByTestId('feedback-held');
    fireEvent.click(within(heldAgain).getByRole('button', { name: 'Clear' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear' }));
    });
    expect(clearHeld).toHaveBeenCalledExactlyOnceWith('fp-mini', 'clr-tok');
    expect(localClear).not.toHaveBeenCalled();
    expect(screen.getByTestId('feedback-held-message')).toHaveTextContent('2 reports cleared.');
  });

  it.each([
    [
      'single waiting report',
      makeStatus({
        connected: true,
        enrolled: true,
        outbox: { ...makeStatus().outbox, pending: 1 },
      }),
      '1 report is saved and waiting to send on Mac Mini.',
    ],
    [
      'multiple waiting plus blocked reports',
      makeStatus({
        connected: true,
        enrolled: true,
        outbox: { ...makeStatus().outbox, pending: 4, heldForEnrollment: 1, blocked: 2 },
      }),
      '3 reports are saved and waiting to send on Mac Mini. 2 could not be delivered and stay on Mac Mini.',
    ],
    [
      'waiting reports that cannot be sent yet due to notice',
      makeStatus({
        enrolled: true,
        notice: 'expired',
        outbox: { ...makeStatus().outbox, pending: 2 },
      }),
      '2 reports are saved on Mac Mini and cannot be sent yet.',
    ],
    [
      'blocked reports only',
      makeStatus({
        connected: true,
        enrolled: true,
        outbox: { ...makeStatus().outbox, pending: 0, blocked: 1 },
      }),
      '1 could not be delivered and stay on Mac Mini.',
    ],
  ])('renders outbox summary for %s', async (_label, status, expectedText) => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => status);

    render(<RemoteFeedbackSettingsView {...PAGE} />);
    const outbox = await screen.findByTestId('remote-feedback-outbox');
    expect(outbox.textContent?.trim()).toBe(expectedText);
  });

  it('resets local message state and ignores stale responses when host fingerprint or generation changes', async () => {
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async (fp: string) => (
      fp === 'fp-mini'
        ? makeStatus({ connected: true, enrolled: true, state: 'connected' })
        : makeStatus({ connected: false, enrolled: false, state: 'disconnected' })
    ));
    window.clubhouse.annexClient.appDisconnectFeedback = vi.fn(async () => ({
      forgotten: true,
      revoked: true,
      status: makeStatus(),
    }));

    const view = render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByTestId('remote-feedback-message')).toHaveTextContent('Disconnected on Mac Mini.');

    // Switching to another paired computer remounts with a fresh state and clears the previous message.
    view.rerender(<RemoteFeedbackSettingsView {...PAGE} fingerprint="fp-studio" hostName="Mac Studio" />);
    await screen.findByLabelText('Invitation');
    expect(screen.queryByTestId('remote-feedback-message')).toBeNull();
  });
});
