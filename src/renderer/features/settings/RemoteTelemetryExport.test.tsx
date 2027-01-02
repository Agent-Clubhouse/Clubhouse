import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OTLP_HEADERS,
  type RemoteTelemetryEnableResult,
  type RemoteTelemetryStatus,
} from '../../../shared/remote-telemetry-parity';
import type { RemoteAppSetting, RemoteAppSettings } from '../../../shared/remote-app-settings';
import type { RemoteRead } from '../../hooks/useRemoteRead';
import { RemoteTelemetryExport } from './RemoteTelemetryExport';
import type { Controller, RemotePageProps } from './remotePageParts';

const rev = (ch = 'a') => ch.repeat(64);

const BASE_PAGE: RemotePageProps = {
  satelliteId: 'mini',
  fingerprint: 'fp-mini',
  hostName: 'Mac Mini',
  connected: true,
  generation: 1,
};

function makeStatus(overrides: Partial<RemoteTelemetryStatus> = {}): RemoteTelemetryStatus {
  return {
    exportPaused: false,
    enabled: true,
    running: true,
    destinations: [],
    sampleRate: 1,
    azure: { configured: false },
    otlp: { configured: false, temporality: 'cumulative' },
    consentAccepted: true,
    secureStorage: 'available',
    weakStorageAccepted: false,
    offlineItems: 0,
    ...overrides,
  };
}

function makeController(overrides: Partial<Controller> = {}): Controller {
  const catalog: RemoteAppSetting[] = [
    { key: 'telemetry.azure.enabled', revision: rev('a'), stored: false, effective: false, source: 'default', writable: true },
    { key: 'telemetry.otlp.enabled', revision: rev('b'), stored: false, effective: false, source: 'default', writable: true },
    { key: 'telemetry.framebriar.enabled', revision: rev('c'), stored: false, effective: false, source: 'default', writable: true },
  ];
  const settings: RemoteAppSettings = {
    version: 1,
    revision: rev('a'),
    richChatContent: { stored: true, effective: true, source: 'saved' },
    startup: { safeMode: false },
    catalog,
  };
  return {
    settings,
    error: '',
    busy: false,
    confirmation: null,
    reload: vi.fn(),
    write: vi.fn(),
    change: vi.fn(async () => {}),
    confirmTelemetry: vi.fn(),
    cancelConfirmation: vi.fn(),
    ...overrides,
  };
}

function makeTelemetryRead(
  initial: RemoteTelemetryStatus | null,
  overrides: Partial<RemoteRead<RemoteTelemetryStatus | null>> = {},
) {
  let current = initial;
  const set = vi.fn((next: RemoteTelemetryStatus | null) => { current = next; });
  const save = vi.fn(async (
    change: (value: RemoteTelemetryStatus | null) => Promise<((cur: RemoteTelemetryStatus | null) => RemoteTelemetryStatus | null) | void>,
  ) => {
    const updater = await change(current);
    if (updater) current = updater(current);
  });
  const read: RemoteRead<RemoteTelemetryStatus | null> = {
    value: current,
    error: null,
    loading: false,
    saving: false,
    set,
    reload: vi.fn(async () => {}),
    save,
    ...overrides,
  };
  return { read, getCurrent: () => current };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.clubhouse.annexClient.appSaveTelemetryAzure = vi.fn();
  window.clubhouse.annexClient.appClearTelemetryAzure = vi.fn();
  window.clubhouse.annexClient.appSaveTelemetryOtlp = vi.fn();
  window.clubhouse.annexClient.appClearTelemetryOtlp = vi.fn();
});

afterEach(() => {
  cleanup();
});

describe('RemoteTelemetryExport', () => {
  it('hides credential controls when disconnected or when telemetry status is null, while rendering catalog toggles', () => {
    const controller = makeController();
    const { read } = makeTelemetryRead(makeStatus());

    const { rerender } = render(
      <RemoteTelemetryExport page={{ ...BASE_PAGE, connected: false }} controller={controller} telemetry={read} />,
    );

    expect(screen.getByRole('switch', { name: 'Application Insights export' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'OTLP export' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Developer telemetry export' })).toBeDisabled();
    expect(screen.queryByTestId('remote-telemetry-azure-controls')).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-telemetry-otlp-controls')).not.toBeInTheDocument();

    const { read: nullRead } = makeTelemetryRead(null);
    rerender(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={nullRead} />);
    expect(screen.getByRole('switch', { name: 'Application Insights export' })).toBeEnabled();
    expect(screen.queryByTestId('remote-telemetry-azure-controls')).not.toBeInTheDocument();
  });

  it('shows secure storage warning when host secureStorage is unavailable', () => {
    const { read } = makeTelemetryRead(makeStatus({ secureStorage: 'unavailable' }));
    render(<RemoteTelemetryExport page={BASE_PAGE} controller={makeController()} telemetry={read} />);

    expect(screen.getByTestId('remote-telemetry-storage-unavailable')).toHaveTextContent(
      "Secure storage is not available on Mac Mini, so a connection string or header values can't be saved.",
    );
  });

  it('saves Azure connection string with confirmation retry, clears input, and reloads controller', async () => {
    const cs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://ingest.example.test/';
    const configured = makeStatus({ azure: { configured: true } });
    vi.mocked(window.clubhouse.annexClient.appSaveTelemetryAzure)
      .mockResolvedValueOnce({
        ok: false,
        reason: 'needs_confirmation',
        needs: ['destination', 'weak_storage'],
        status: makeStatus(),
      })
      .mockResolvedValueOnce({ ok: true, status: configured });

    const controller = makeController();
    const { read, getCurrent } = makeTelemetryRead(makeStatus());
    render(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={read} />);

    const azureControls = within(screen.getByTestId('remote-telemetry-azure-controls'));
    const input = azureControls.getByLabelText('Azure connection string') as HTMLInputElement;
    const saveBtn = azureControls.getByRole('button', { name: 'Save' });

    expect(input.type).toBe('password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(saveBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: '   ' } });
    expect(saveBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: cs } });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);

    const dialog = await screen.findByTestId('telemetry-confirm');
    expect(dialog).toHaveTextContent('ingest.example.test');
    expect(dialog).toHaveTextContent('no keyring');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryAzure).toHaveBeenLastCalledWith(
      'fp-mini',
      cs,
      { host: 'ingest.example.test', weakStorage: true },
    ));
    expect(input.value).toBe('');
    expect(controller.reload).toHaveBeenCalledTimes(1);
    expect(getCurrent()?.azure.configured).toBe(true);
  });

  it('shows presence-only saved state for Azure and supports Replace, Cancel, and Clear', async () => {
    const clearedStatus = makeStatus({ azure: { configured: false } });
    vi.mocked(window.clubhouse.annexClient.appClearTelemetryAzure).mockResolvedValueOnce({
      ok: true,
      status: clearedStatus,
    });

    const controller = makeController();
    const { read, getCurrent } = makeTelemetryRead(makeStatus({ azure: { configured: true } }));
    render(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={read} />);

    const azureControls = within(screen.getByTestId('remote-telemetry-azure-controls'));
    expect(azureControls.getByTestId('remote-telemetry-azure-saved')).toHaveTextContent('Connection string saved');

    // Replace opens input with Cancel, which resets typed input.
    fireEvent.click(azureControls.getByRole('button', { name: 'Replace' }));
    const input = azureControls.getByLabelText('Azure connection string') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'InstrumentationKey=draft' } });
    fireEvent.click(azureControls.getByRole('button', { name: 'Cancel' }));
    expect(azureControls.getByTestId('remote-telemetry-azure-saved')).toBeInTheDocument();

    // Re-opening Replace shows a blank input.
    fireEvent.click(azureControls.getByRole('button', { name: 'Replace' }));
    expect((azureControls.getByLabelText('Azure connection string') as HTMLInputElement).value).toBe('');
    fireEvent.click(azureControls.getByRole('button', { name: 'Cancel' }));

    // Clear invokes host clear endpoint and reloads controller.
    fireEvent.click(azureControls.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appClearTelemetryAzure).toHaveBeenCalledExactlyOnceWith('fp-mini'));
    expect(controller.reload).toHaveBeenCalledTimes(1);
    expect(getCurrent()?.azure.configured).toBe(false);
  });

  it('manages OTLP endpoint and header rows up to MAX_OTLP_HEADERS, saves with confirmation, and clears', async () => {
    const endpoint = 'https://collector.example.test:4318/v1/traces';
    const configured = makeStatus({ otlp: { configured: true, temporality: 'cumulative' } });
    vi.mocked(window.clubhouse.annexClient.appSaveTelemetryOtlp)
      .mockResolvedValueOnce({
        ok: false,
        reason: 'needs_confirmation',
        needs: ['destination'],
        status: makeStatus(),
      })
      .mockResolvedValueOnce({ ok: true, status: configured });
    vi.mocked(window.clubhouse.annexClient.appClearTelemetryOtlp).mockResolvedValueOnce({
      ok: true,
      status: makeStatus({ otlp: { configured: false, temporality: 'cumulative' } }),
    });

    const controller = makeController();
    const { read } = makeTelemetryRead(makeStatus());
    const { rerender } = render(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={read} />);

    const otlpControls = within(screen.getByTestId('remote-telemetry-otlp-controls'));
    const endpointInput = otlpControls.getByLabelText('OTLP endpoint') as HTMLInputElement;
    expect(endpointInput.type).toBe('password');
    expect(otlpControls.getByRole('button', { name: 'Save OTLP' })).toBeDisabled();

    // Add two headers, edit both, remove the first.
    fireEvent.click(otlpControls.getByRole('button', { name: 'Add header' }));
    fireEvent.click(otlpControls.getByRole('button', { name: 'Add header' }));
    fireEvent.change(otlpControls.getByLabelText('OTLP header 1 name'), { target: { value: 'x-drop' } });
    fireEvent.change(otlpControls.getByLabelText('OTLP header 2 name'), { target: { value: 'x-token' } });
    const header2Value = otlpControls.getByLabelText('OTLP header 2 value') as HTMLInputElement;
    expect(header2Value.type).toBe('password');
    fireEvent.change(header2Value, { target: { value: 'secret-val' } });
    fireEvent.click(otlpControls.getByRole('button', { name: 'Remove OTLP header 1' }));

    expect(otlpControls.getByLabelText('OTLP header 1 name')).toHaveValue('x-token');
    expect(otlpControls.getByLabelText('OTLP header 1 value')).toHaveValue('secret-val');

    // Save triggers destination confirmation with extracted host, then retries.
    fireEvent.change(endpointInput, { target: { value: endpoint } });
    fireEvent.click(otlpControls.getByRole('button', { name: 'Save OTLP' }));

    const dialog = await screen.findByTestId('telemetry-confirm');
    expect(dialog).toHaveTextContent('collector.example.test:4318');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryOtlp).toHaveBeenLastCalledWith(
      'fp-mini',
      { endpoint, headers: [{ name: 'x-token', value: 'secret-val' }] },
      { host: 'collector.example.test:4318' },
    ));
    expect(endpointInput.value).toBe('');
    expect(otlpControls.queryByLabelText('OTLP header 1 name')).not.toBeInTheDocument();
    expect(controller.reload).toHaveBeenCalledTimes(1);

    // Enforces MAX_OTLP_HEADERS limit by hiding Add header at cap.
    for (let i = 0; i < MAX_OTLP_HEADERS; i++) {
      fireEvent.click(otlpControls.getByRole('button', { name: 'Add header' }));
    }
    expect(otlpControls.queryByRole('button', { name: 'Add header' })).not.toBeInTheDocument();

    // Configured OTLP clears cleanly.
    const { read: configuredRead } = makeTelemetryRead(configured);
    rerender(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={configuredRead} />);
    expect(screen.getByTestId('remote-telemetry-otlp-saved')).toHaveTextContent('OTLP destination saved');
    fireEvent.click(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appClearTelemetryOtlp).toHaveBeenCalledExactlyOnceWith('fp-mini'));
  });

  it('scopes refusal and rejection errors to the failing panel and preserves typed values for retry', async () => {
    vi.mocked(window.clubhouse.annexClient.appSaveTelemetryOtlp)
      .mockResolvedValueOnce({ ok: false, reason: 'invalid', message: 'HTTPS is required.', status: makeStatus() })
      .mockRejectedValueOnce(new Error('IPC failure'));

    const { read } = makeTelemetryRead(makeStatus());
    render(<RemoteTelemetryExport page={BASE_PAGE} controller={makeController()} telemetry={read} />);

    const otlpControls = within(screen.getByTestId('remote-telemetry-otlp-controls'));
    const endpointInput = otlpControls.getByLabelText('OTLP endpoint');
    fireEvent.change(endpointInput, { target: { value: 'http://collector.test' } });
    fireEvent.click(otlpControls.getByRole('button', { name: 'Save OTLP' }));

    expect(await screen.findByTestId('remote-telemetry-otlp-error')).toHaveTextContent('HTTPS is required.');
    expect(screen.queryByTestId('remote-telemetry-azure-error')).not.toBeInTheDocument();
    expect(endpointInput).toHaveValue('http://collector.test');

    // Retry fails with thrown rejection -> falls back to generic host message without echoing typed value.
    fireEvent.click(otlpControls.getByRole('button', { name: 'Save OTLP' }));
    expect(await screen.findByTestId('remote-telemetry-otlp-error')).toHaveTextContent('Could not update telemetry settings on Mac Mini.');
    expect(screen.getByTestId('remote-telemetry-otlp-error')).not.toHaveTextContent('collector.test');
  });

  it('locks inputs while saving and skips controller.reload() if unmounted mid-save', async () => {
    let finishSave!: (result: RemoteTelemetryEnableResult) => void;
    vi.mocked(window.clubhouse.annexClient.appSaveTelemetryAzure).mockReturnValueOnce(
      new Promise((resolve) => { finishSave = resolve; }),
    );

    const controller = makeController();
    const { read: savingRead } = makeTelemetryRead(makeStatus(), { saving: true });
    const { unmount } = render(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={savingRead} />);

    expect(screen.getByLabelText('Azure connection string')).toBeDisabled();
    expect(screen.getByLabelText('OTLP endpoint')).toBeDisabled();
    expect(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Add header' })).toBeDisabled();
    unmount();

    // Now trigger an in-flight save, unmount before it resolves, and confirm reload is skipped.
    const { read: liveRead } = makeTelemetryRead(makeStatus());
    const view = render(<RemoteTelemetryExport page={BASE_PAGE} controller={controller} telemetry={liveRead} />);
    fireEvent.change(screen.getByLabelText('Azure connection string'), { target: { value: 'InstrumentationKey=abc' } });
    fireEvent.click(within(screen.getByTestId('remote-telemetry-azure-controls')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryAzure).toHaveBeenCalled());

    view.unmount();
    await act(async () => {
      finishSave({ ok: true, status: makeStatus({ azure: { configured: true } }) });
      await Promise.resolve();
    });

    expect(controller.reload).not.toHaveBeenCalled();
  });
});
