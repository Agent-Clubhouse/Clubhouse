import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  TelemetryDestinationStatus,
  TelemetryEnableResult,
  TelemetryStatus,
} from '../../../shared/telemetry/settings-types';
import { DeveloperTelemetrySection, shareAskFrom, shareTelemetry } from './DeveloperTelemetrySection';

function makeFramebriar(overrides: Partial<TelemetryDestinationStatus> = {}): TelemetryDestinationStatus {
  return {
    id: 'framebriar',
    kind: 'framebriar',
    label: 'Clubhouse developer',
    enabled: false,
    level: 'standard',
    preset: 'user_activity',
    configured: true,
    host: 'telemetry.framebriar.example',
    active: false,
    health: { state: 'off' },
    offlineQueue: false,
    ...overrides,
  };
}

function makeStatus(
  overrides: Partial<TelemetryStatus> = {},
  framebriarOverrides: Partial<TelemetryDestinationStatus> | null = {},
): TelemetryStatus {
  return {
    exportPaused: false,
    enabled: false,
    running: false,
    destinations: framebriarOverrides === null ? [] : [makeFramebriar(framebriarOverrides)],
    sampleRate: 1,
    azure: { configured: false },
    otlp: { configured: false, endpoint: '', headers: [], temporality: 'cumulative' },
    consentAccepted: false,
    secureStorage: 'available',
    weakStorageAccepted: false,
    offlineItems: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('shareAskFrom and shareTelemetry', () => {
  it('returns null when result does not require confirmation or lacks a host', () => {
    const status = makeStatus();
    expect(shareAskFrom({ ok: true, status })).toBeNull();
    expect(shareAskFrom({ ok: false, reason: 'failed', message: 'Failed', status })).toBeNull();
    expect(shareAskFrom({ ok: false, reason: 'needs_confirmation', needs: ['consent'], status })).toBeNull();
  });

  it('extracts host, hosts fallback, and needsConsent flag from needs_confirmation results', () => {
    const status = makeStatus();
    expect(shareAskFrom({
      ok: false,
      reason: 'needs_confirmation',
      needs: ['destination'],
      host: 'dev.example',
      status,
    })).toEqual({
      host: 'dev.example',
      hosts: ['dev.example'],
      needsConsent: false,
    });

    expect(shareAskFrom({
      ok: false,
      reason: 'needs_confirmation',
      needs: ['consent', 'destination'],
      host: 'dev.example',
      hosts: ['dev.example', 'mirror.example'],
      status,
    })).toEqual({
      host: 'dev.example',
      hosts: ['dev.example', 'mirror.example'],
      needsConsent: true,
    });
  });

  it('shareTelemetry sends host and includes consent only when needsConsent is true', async () => {
    const setEnabled = vi.spyOn(window.clubhouse.telemetrySettings, 'setEnabled')
      .mockResolvedValue({ ok: true, status: makeStatus() });

    await shareTelemetry({ host: 'dev.example', hosts: ['dev.example'], needsConsent: false });
    expect(setEnabled).toHaveBeenLastCalledWith('framebriar', true, { host: 'dev.example' });

    await shareTelemetry({ host: 'dev.example', hosts: ['dev.example'], needsConsent: true });
    expect(setEnabled).toHaveBeenLastCalledWith('framebriar', true, { host: 'dev.example', consent: true });
  });
});

describe('DeveloperTelemetrySection', () => {
  it('renders nothing when framebriar destination is absent or getStatus rejects', async () => {
    const getStatus = vi.spyOn(window.clubhouse.telemetrySettings, 'getStatus')
      .mockResolvedValueOnce(makeStatus({}, null));
    const { container, rerender } = render(<DeveloperTelemetrySection refreshKey={1} />);
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();

    getStatus.mockRejectedValueOnce(new Error('bridge unavailable'));
    rerender(<DeveloperTelemetrySection refreshKey={2} />);
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    expect(container.firstChild).toBeNull();
  });

  it('disables toggle and shows Feedback prerequisite when unconfigured and off, but lets an enabled toggle turn off', async () => {
    const getStatus = vi.spyOn(window.clubhouse.telemetrySettings, 'getStatus')
      .mockResolvedValueOnce(makeStatus({}, { configured: false, enabled: false, active: false }));

    const { rerender } = render(<DeveloperTelemetrySection refreshKey="off" />);
    await screen.findByTestId('developer-telemetry');

    const toggle = screen.getByRole('switch', { name: 'Send telemetry to the Clubhouse developer' });
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId('developer-telemetry-needs-feedback')).toHaveTextContent('Connect Feedback above first.');
    expect(screen.getByRole('button', { name: 'Send test event' })).toBeDisabled();

    // If unconfigured yet still enabled, the toggle remains enabled so the user can turn it off.
    getStatus.mockResolvedValueOnce(makeStatus({}, { configured: false, enabled: true, active: false }));
    rerender(<DeveloperTelemetrySection refreshKey="still-on" />);
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(screen.getByTestId('developer-telemetry-needs-feedback')).toBeInTheDocument();
  });

  it('handles confirmation prompt for Share and Not now, and supports turning off without prompting', async () => {
    const api = window.clubhouse.telemetrySettings;
    vi.spyOn(api, 'getStatus').mockResolvedValue(makeStatus({}, { configured: true, enabled: false, active: false }));
    const confirmResponse: TelemetryEnableResult = {
      ok: false,
      reason: 'needs_confirmation',
      needs: ['consent', 'destination'],
      host: 'telemetry.framebriar.example',
      hosts: ['telemetry.framebriar.example'],
      status: makeStatus(),
    };
    const enabledStatus = makeStatus(
      { enabled: true, running: true, consentAccepted: true },
      { configured: true, enabled: true, active: true, health: { state: 'pending' } },
    );
    const disabledStatus = makeStatus({}, { configured: true, enabled: false, active: false });
    const setEnabled = vi.spyOn(api, 'setEnabled')
      .mockResolvedValueOnce(confirmResponse)
      .mockResolvedValueOnce(confirmResponse)
      .mockResolvedValueOnce({ ok: true, status: enabledStatus })
      .mockResolvedValueOnce({ ok: true, status: disabledStatus });

    render(<DeveloperTelemetrySection />);
    const toggle = await screen.findByRole('switch', { name: 'Send telemetry to the Clubhouse developer' });

    // First click opens prompt; "Not now" closes it without re-calling setEnabled.
    fireEvent.click(toggle);
    await screen.findByTestId('feedback-telemetry-prompt');
    expect(screen.getByTestId('feedback-telemetry-never-sent')).toBeInTheDocument();
    expect(screen.getByTestId('feedback-telemetry-hosts')).toHaveTextContent('telemetry.framebriar.example');

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByTestId('feedback-telemetry-prompt')).toBeNull();
    expect(setEnabled).toHaveBeenCalledTimes(1);

    // Second click opens prompt; "Share" confirms with host + consent and enables sending.
    fireEvent.click(toggle);
    await screen.findByTestId('feedback-telemetry-prompt');
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    await waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(3));
    expect(setEnabled).toHaveBeenLastCalledWith('framebriar', true, {
      host: 'telemetry.framebriar.example',
      consent: true,
    });
    expect(screen.queryByTestId('feedback-telemetry-prompt')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send test event' })).toBeEnabled());

    // Toggling off calls setEnabled(false) directly without opening a prompt.
    fireEvent.click(toggle);
    await waitFor(() => expect(setEnabled).toHaveBeenLastCalledWith('framebriar', false, {}));
    expect(screen.queryByTestId('feedback-telemetry-prompt')).toBeNull();
  });

  it('surfaces errors from toggle, updates level and preset filters, and shows sendTest feedback', async () => {
    const api = window.clubhouse.telemetrySettings;
    vi.spyOn(api, 'getStatus').mockResolvedValue(
      makeStatus({ enabled: true, running: true }, { configured: true, enabled: true, active: true }),
    );
    const setFilter = vi.spyOn(api, 'setFilter')
      .mockResolvedValueOnce({
        ok: true,
        status: makeStatus({ enabled: true, running: true }, { configured: true, enabled: true, active: true, level: 'errors', preset: 'user_activity' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'save_error',
        message: 'Could not write filter.',
        status: makeStatus({ enabled: true, running: true }, { configured: true, enabled: true, active: true, level: 'errors', preset: 'user_activity' }),
      });
    const sendTest = vi.spyOn(api, 'sendTest').mockResolvedValue({ ok: true, message: 'Test event delivered.' });

    render(<DeveloperTelemetrySection />);
    await screen.findByTestId('developer-telemetry');

    fireEvent.change(screen.getByLabelText('Clubhouse developer level'), { target: { value: 'errors' } });
    await waitFor(() => expect(setFilter).toHaveBeenCalledWith('framebriar', 'errors', 'user_activity'));

    fireEvent.change(screen.getByLabelText('Clubhouse developer filter'), { target: { value: 'all' } });
    await waitFor(() => expect(setFilter).toHaveBeenLastCalledWith('framebriar', 'errors', 'all'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not write filter.');

    fireEvent.click(screen.getByRole('button', { name: 'Send test event' }));
    expect(sendTest).toHaveBeenCalledWith('framebriar');
    expect(await screen.findByText('Test event delivered.')).toBeInTheDocument();
  });

  it('renders TelemetryPausedNotice when export is paused and supports Resume (success and failure)', async () => {
    const api = window.clubhouse.telemetrySettings;
    vi.spyOn(api, 'getStatus').mockResolvedValue(
      makeStatus({ exportPaused: true, pausedFileCopy: '/tmp/exp.bak' }, { configured: true, enabled: true, active: false }),
    );
    const resume = vi.spyOn(api, 'resume')
      .mockResolvedValueOnce({
        ok: false,
        reason: 'write_failed',
        message: 'Still paused due to disk error.',
        status: makeStatus({ exportPaused: true, pausedFileCopy: '/tmp/exp.bak' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: makeStatus({ exportPaused: false }, { configured: true, enabled: true, active: true }),
      });

    render(<DeveloperTelemetrySection />);
    const notice = await screen.findByTestId('telemetry-paused');
    expect(notice).toHaveTextContent('/tmp/exp.bak');

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Still paused due to disk error.');
    expect(screen.getByTestId('telemetry-paused')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('telemetry-paused')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
