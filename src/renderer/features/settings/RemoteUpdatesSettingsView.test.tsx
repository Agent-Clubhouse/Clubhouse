import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_UPDATE_OWNER_ID, APP_UPDATE_OWNER_PATH, type AppUpdateRequest, type AppUpdateStatus } from '../../../shared/app-update';
import { grantRequestAllowEffect } from '../../../shared/grant-requests';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import type { RemoteAppSetting, RemoteAppSettings } from '../../../shared/remote-app-settings';
import { remoteCommand, remoteCommandOrPending } from '../../services/remote-commands';
import { type SatelliteConnection, useAnnexClientStore } from '../../stores/annexClientStore';
import {
  REMOTE_UPDATE_CHECK_PENDING_MS,
  RemoteUpdatesSettingsView,
  remoteUpdateResult,
} from './RemoteUpdatesSettingsView';

vi.mock('../../services/remote-commands', () => ({
  remoteCommand: vi.fn(),
  remoteCommandOrPending: vi.fn(),
}));

const rev = (ch = 'a') => ch.repeat(64);

const appSettings = (catalog: RemoteAppSetting[] = []): RemoteAppSettings => ({
  version: 1,
  revision: rev('a'),
  richChatContent: { stored: true, effective: true, source: 'saved' },
  startup: { safeMode: false },
  catalog,
});

function makeSatellite(overrides: Partial<SatelliteConnection> = {}): SatelliteConnection {
  return {
    id: 'mini',
    alias: 'Mac Mini',
    fingerprint: 'fp-mini',
    state: 'connected',
    connectionGeneration: 1,
    snapshot: { dispatcher: { enabled: false } } as never,
    host: '127.0.0.1',
    mainPort: 1,
    pairingPort: 2,
    icon: '',
    color: 'blue',
    lastError: null,
    ...overrides,
  };
}

function makeUpdateStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    state: 'ready',
    currentVersion: '1.2.0',
    availableVersion: '1.3.0',
    downloadProgress: 100,
    reason: null,
    request: null,
    ...overrides,
  };
}

function makeGrant(version = '1.3.0', overrides: Partial<MobileGrantRequest> = {}): MobileGrantRequest {
  const update = { version, workingAgents: [{ agentId: 'a1', name: 'Builder' }] };
  return {
    requestId: 'req-update-1',
    kind: 'call',
    projectId: APP_UPDATE_OWNER_PATH,
    agent: { agentId: APP_UPDATE_OWNER_ID, name: 'Clubhouse' },
    update,
    actions: ['app.update'],
    actionLabels: ['Update Clubhouse'],
    where: 'the app',
    toolName: 'request_app_update',
    target: null,
    summary: 'Requests an update.',
    detail: null,
    arguments: JSON.stringify({ version }),
    reason: null,
    allowEffect: grantRequestAllowEffect({ kind: 'call', update }),
    answers: ['allow_once', 'decline'],
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...overrides,
  };
}

let receiptCounter = 0;
let satelliteEventListener: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | undefined;

function publishSnapshot(
  appUpdate: AppUpdateStatus | null,
  grantRequests: MobileGrantRequest[] = [],
  extra: Partial<SatelliteConnection> = {},
) {
  useAnnexClientStore.setState((state) => ({
    satellites: state.satellites.map((sat) => (sat.id === 'mini'
      ? {
        ...sat,
        snapshotReceipt: `receipt-${++receiptCounter}`,
        snapshot: {
          ...(sat.snapshot ?? {}),
          ...(appUpdate !== null ? { appUpdate } : {}),
          grantRequests,
        } as never,
        ...extra,
      }
      : sat)),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  receiptCounter = 0;
  satelliteEventListener = undefined;
  useAnnexClientStore.setState({ satellites: [makeSatellite()] });
  vi.mocked(remoteCommand).mockReset();
  vi.mocked(remoteCommandOrPending).mockReset();
  window.clubhouse.annexClient.getAppSettings = vi.fn(async () => appSettings([
    { key: 'update.autoUpdate', revision: rev('b'), stored: true, effective: true, source: 'saved', writable: true },
    { key: 'update.previewChannel', revision: rev('c'), stored: false, effective: false, source: 'default', writable: true },
  ]));
  window.clubhouse.annexClient.patchAppSettings = vi.fn(async () => appSettings());
  window.clubhouse.annexClient.onSatelliteEvent = vi.fn((cb) => {
    satelliteEventListener = cb;
    return () => {};
  });
  window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => {});
});

afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
});

describe('remoteUpdateResult', () => {
  it.each([
    [makeUpdateStatus({ state: 'unsupported', reason: 'Manual install only.' }), 'Manual install only.'],
    [makeUpdateStatus({ state: 'unsupported', reason: null }), "Mac Mini can't update itself."],
    [makeUpdateStatus({ state: 'ready', availableVersion: '2.0.0' }), 'v2.0.0 is ready to install on Mac Mini.'],
    [makeUpdateStatus({ state: 'ready', availableVersion: null }), 'An update is ready to install on Mac Mini.'],
    [makeUpdateStatus({ state: 'downloading', availableVersion: '2.0.0', downloadProgress: 42.9 }), 'Downloading v2.0.0 on Mac Mini, 42%.'],
    [makeUpdateStatus({ state: 'available', availableVersion: '2.0.0', reason: 'Download on host.' }), 'v2.0.0 is available for Mac Mini. Download on host.'],
    [makeUpdateStatus({ state: 'available', availableVersion: '2.0.0', reason: null }), 'v2.0.0 is available for Mac Mini.'],
    [makeUpdateStatus({ state: 'none', currentVersion: '1.2.0', availableVersion: null, reason: null }), 'Mac Mini is up to date (v1.2.0).'],
    [makeUpdateStatus({ state: 'none', currentVersion: '1.2.0', availableVersion: null, reason: 'Feed unreachable.' }), "Couldn't finish the check: Feed unreachable."],
  ])('formats %o cleanly', (status, expected) => {
    expect(remoteUpdateResult(status, 'Mac Mini')).toBe(expected);
  });
});

describe('RemoteUpdatesSettingsView', () => {
  const props = { satelliteId: 'mini', fingerprint: 'fp-mini', hostName: 'Mac Mini' };

  it('disables controls and renders reconnect status when offline or needing pairing', () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ state: 'disconnected' })] });
    render(<RemoteUpdatesSettingsView {...props} />);

    expect(screen.getByText('Reconnect to Mac Mini to read or change these settings.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeDisabled();
    expect(screen.getAllByText('Not available remotely yet. View or change this directly on Mac Mini.')).toHaveLength(2);
    expect(window.clubhouse.annexClient.getAppSettings).not.toHaveBeenCalled();
  });

  it('renders catalog update toggles, patches them with revisions, and reloads on Refresh', async () => {
    const updatedCatalog = [
      { key: 'update.autoUpdate' as const, revision: rev('d'), stored: false, effective: false, source: 'saved' as const, writable: true },
      { key: 'update.previewChannel' as const, revision: rev('e'), stored: true, effective: true, source: 'saved' as const, writable: true },
    ];
    vi.mocked(window.clubhouse.annexClient.patchAppSettings)
      .mockResolvedValueOnce(appSettings([updatedCatalog[0], { key: 'update.previewChannel', revision: rev('c'), stored: false, effective: false, source: 'default', writable: true }]))
      .mockResolvedValueOnce(appSettings(updatedCatalog));

    render(<RemoteUpdatesSettingsView {...props} />);

    const autoToggle = await screen.findByRole('switch', { name: 'Automatic updates' });
    const previewToggle = screen.getByRole('switch', { name: 'Preview versions' });
    expect(autoToggle).toHaveAttribute('aria-checked', 'true');
    expect(previewToggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(autoToggle);
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('fp-mini', {
      version: 1,
      expectedRevision: rev('b'),
      key: 'update.autoUpdate',
      value: false,
    }));

    fireEvent.click(previewToggle);
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenLastCalledWith('fp-mini', {
      version: 1,
      expectedRevision: rev('c'),
      key: 'update.previewChannel',
      value: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(window.clubhouse.annexClient.getAppSettings).toHaveBeenCalledTimes(2));
  });

  it('runs a synchronous check for updates, shows checking and result, and surfaces check errors', async () => {
    let finishCheck!: (val: { pending: false; value: AppUpdateStatus }) => void;
    vi.mocked(remoteCommandOrPending)
      .mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve; }))
      .mockRejectedValueOnce(new Error('Check already in progress.'));

    render(<RemoteUpdatesSettingsView {...props} />);
    await screen.findByRole('switch', { name: 'Automatic updates' });

    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');

    await act(async () => {
      finishCheck({ pending: false, value: makeUpdateStatus({ state: 'ready', availableVersion: '1.3.0' }) });
      await Promise.resolve();
    });

    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('v1.3.0 is ready to install on Mac Mini.');
    expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('Check already in progress.');
    expect(screen.queryByTestId('remote-update-result')).not.toBeInTheDocument();
  });

  it('keeps Checking on a pending check until matching app_update:changed arrives and ignores unrelated satellite events', async () => {
    vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: true });

    render(<RemoteUpdatesSettingsView {...props} />);
    await screen.findByRole('switch', { name: 'Automatic updates' });

    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    await waitFor(() => expect(remoteCommandOrPending).toHaveBeenCalledWith('mini', { type: 'app.update.check' }));
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');

    // Events for another satellite or invalid payloads must not settle the check.
    act(() => {
      satelliteEventListener?.({ satelliteId: 'studio', type: 'app_update:changed', payload: makeUpdateStatus({ state: 'none', availableVersion: null }) });
      satelliteEventListener?.({ satelliteId: 'mini', type: 'app_update:changed', payload: { broken: true } });
    });
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');

    // Valid event for mini settles the pending check.
    act(() => {
      satelliteEventListener?.({
        satelliteId: 'mini',
        type: 'app_update:changed',
        payload: makeUpdateStatus({ state: 'downloading', availableVersion: '1.4.0', downloadProgress: 55.8 }),
      });
    });

    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Downloading v1.4.0 on Mac Mini, 55%.');
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
  });

  it('exits pending Checking state after REMOTE_UPDATE_CHECK_PENDING_MS with a fallback notice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: true });
      render(<RemoteUpdatesSettingsView {...props} />);
      await screen.findByRole('switch', { name: 'Automatic updates' });

      fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
      await waitFor(() => expect(remoteCommandOrPending).toHaveBeenCalled());
      await act(async () => { await Promise.resolve(); });

      act(() => { vi.advanceTimersByTime(REMOTE_UPDATE_CHECK_PENDING_MS - 1_000); });
      expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');

      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.queryByTestId('remote-update-result')).not.toBeInTheDocument();
      expect(screen.getByText('Mac Mini is still checking. Its update status above changes when the check ends.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flags older hosts only when a non-truncated live snapshot omits appUpdate', async () => {
    // Truncated snapshot omitting appUpdate is NOT treated as unsupported.
    useAnnexClientStore.setState({
      satellites: [makeSatellite({
        snapshotReceipt: 'r-trunc',
        snapshot: { dispatcher: { enabled: false }, snapshotTruncated: { omitted: ['appUpdate'] } } as never,
      })],
    });
    const { rerender } = render(<RemoteUpdatesSettingsView {...props} />);
    await screen.findByRole('switch', { name: 'Automatic updates' });
    expect(screen.queryByTestId('remote-update-error')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();

    // Non-truncated snapshot lacking appUpdate marks host as older/unsupported.
    act(() => {
      useAnnexClientStore.setState({
        satellites: [makeSatellite({
          snapshotReceipt: 'r-old',
          snapshot: { dispatcher: { enabled: false } } as never,
        })],
      });
    });
    rerender(<RemoteUpdatesSettingsView {...props} />);
    expect(screen.getByTestId('remote-update-error')).toHaveTextContent('Update Mac Mini from that computer. It’s on an older version of Clubhouse.');
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Request update' })).toBeDisabled();
  });

  it('renders inline approval when grant matches, sends answerRemoteApproval, and supports cancelling active requests', async () => {
    const grant = makeGrant('1.3.0');
    const pendingReq: AppUpdateRequest = {
      requestId: grant.requestId,
      state: 'pending_approval',
      version: '1.3.0',
      expiresAt: grant.expiresAt,
      error: null,
    };
    publishSnapshot(makeUpdateStatus({ request: pendingReq }), [grant]);

    render(<RemoteUpdatesSettingsView {...props} />);

    const card = await screen.findByTestId('dispatcher-remote-approval');
    expect(card).toHaveTextContent('Update Clubhouse to 1.3.0 on Mac Mini.');
    expect(screen.queryByRole('button', { name: 'Request update' })).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'Restart when idle' }));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith(
      'fp-mini',
      grant.requestId,
      'allow_once',
      undefined,
      'when_idle',
    ));
    expect(screen.getByText('Waiting for Mac Mini to report the update status.')).toBeInTheDocument();

    // Host transitions to waiting_for_idle, exposing Cancel update request.
    act(() => {
      publishSnapshot(makeUpdateStatus({ request: { ...pendingReq, state: 'waiting_for_idle' } }), []);
    });
    expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();

    vi.mocked(remoteCommand).mockResolvedValueOnce({ ...pendingReq, state: 'cancelled' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel update request' }));
    expect(await screen.findByText('Host confirmed the update request was cancelled.')).toBeInTheDocument();
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenCalledWith('mini', { type: 'app.update.cancel', requestId: grant.requestId });
  });

  it.each([
    [Object.assign(new Error('busy'), { code: 'command_capacity', status: 'rejected' }), 'Mac Mini is busy. Try requesting the update again in a moment.'],
    [Object.assign(new Error('restarted'), { code: 'epoch_mismatch', status: 'rejected' }), 'Mac Mini restarted. Check for updates again.'],
    [Object.assign(new Error('revoked'), { code: 'authorization_revoked', status: 'rejected' }), 'Access to Mac Mini changed. Reconnect or pair again before requesting the update.'],
    [Object.assign(new Error('prep'), { code: 'command_failed', status: 'failed' }), 'Mac Mini couldn’t prepare the update approval. Check its update status.'],
    [Object.assign(new Error('invalid_command'), { code: 'invalid_command', status: 'rejected' }), 'Mac Mini couldn’t read the update request. Please try again.'],
    [Object.assign(new Error('Not ready'), { code: 'update_not_ready', status: 'rejected' }), 'Mac Mini refused the update request. Not ready'],
    [Object.assign(new Error('Disk full'), { status: 'failed' }), 'The update request failed on Mac Mini. Disk full'],
    [Object.assign(new Error('unknown'), { status: 'unconfirmed' }), 'Mac Mini didn’t confirm an update approval. Check its update status before trying again.'],
    [new Error('Transport lost'), 'Couldn’t send the update request to Mac Mini. Transport lost'],
  ])('maps Request update error %o to inline alert', async (err, expectedMessage) => {
    publishSnapshot(makeUpdateStatus());
    vi.mocked(remoteCommand).mockRejectedValueOnce(err);

    render(<RemoteUpdatesSettingsView {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));

    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent(expectedMessage);
  });

  it('disables Request update on unsupported_command and resets on new connectionGeneration', async () => {
    publishSnapshot(makeUpdateStatus());
    vi.mocked(remoteCommand).mockRejectedValueOnce(
      Object.assign(new Error('Unsupported'), { status: 'rejected', code: 'unsupported_command' }),
    );

    render(<RemoteUpdatesSettingsView {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));

    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('Update Mac Mini from that computer. It’s on an older version of Clubhouse.');
    expect(screen.getByRole('button', { name: 'Request update' })).toBeDisabled();

    // New connection generation remounts ConnectedUpdates cleanly.
    act(() => {
      publishSnapshot(makeUpdateStatus(), [], { connectionGeneration: 2 });
    });

    await screen.findByRole('switch', { name: 'Automatic updates' });
    expect(screen.queryByTestId('remote-update-error')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
  });

  it('surfaces cancel errors inline without clearing the active request', async () => {
    const waitingReq: AppUpdateRequest = {
      requestId: 'req-wait',
      state: 'waiting_for_idle',
      version: '1.3.0',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      error: null,
    };
    publishSnapshot(makeUpdateStatus({ request: waitingReq }), []);
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Cancel rejected by host.'));

    render(<RemoteUpdatesSettingsView {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel update request' }));

    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('Cancel rejected by host.');
    expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();
  });
});
