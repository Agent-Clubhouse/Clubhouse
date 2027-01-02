import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteAppSetting, RemoteAppSettings, RemoteAppSettingsPatch } from '../../../shared/remote-app-settings';
import {
  RemoteAppSettingsStatus,
  RemoteCatalogField,
  type RemoteAppSettingsController,
  useRemoteAppSettings,
} from './useRemoteAppSettings';

const rev = (ch = 'a') => ch.repeat(64);

const makeRow = (
  key: RemoteAppSetting['key'],
  overrides: Partial<RemoteAppSetting> = {},
): RemoteAppSetting => ({
  key,
  revision: rev('a'),
  stored: null,
  effective: false,
  source: 'default',
  writable: true,
  ...overrides,
});

const makeSettings = (
  catalog: RemoteAppSetting[] = [],
  overrides: Partial<RemoteAppSettings> = {},
): RemoteAppSettings => ({
  version: 1,
  revision: rev('a'),
  richChatContent: { stored: true, effective: true, source: 'saved' },
  startup: { safeMode: false },
  catalog,
  ...overrides,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let getAppSettings: ReturnType<typeof vi.fn<(fingerprint: string) => Promise<RemoteAppSettings>>>;
let patchAppSettings: ReturnType<typeof vi.fn<(fingerprint: string, patch: RemoteAppSettingsPatch) => Promise<RemoteAppSettings>>>;

beforeEach(() => {
  vi.clearAllMocks();
  getAppSettings = vi.fn(async () => makeSettings());
  patchAppSettings = vi.fn(async () => makeSettings());
  window.clubhouse.annexClient.getAppSettings = getAppSettings as unknown as typeof window.clubhouse.annexClient.getAppSettings;
  window.clubhouse.annexClient.patchAppSettings = patchAppSettings as unknown as typeof window.clubhouse.annexClient.patchAppSettings;
});

afterEach(() => {
  cleanup();
});

describe('useRemoteAppSettings', () => {
  it('stays idle when disconnected and loads settings once connected', async () => {
    const initial = makeSettings([makeRow('update.autoUpdate', { effective: true })]);
    getAppSettings.mockResolvedValueOnce(initial);

    const { result, rerender } = renderHook(
      ({ connected }) => useRemoteAppSettings('fp-mini', 'Mac Mini', connected, 1),
      { initialProps: { connected: false } },
    );

    expect(getAppSettings).not.toHaveBeenCalled();
    expect(result.current.settings).toBeNull();
    expect(result.current.error).toBe('');
    expect(result.current.busy).toBe(false);

    rerender({ connected: true });
    await waitFor(() => expect(result.current.settings).toEqual(initial));
    expect(getAppSettings).toHaveBeenCalledExactlyOnceWith('fp-mini');
  });

  it('reports a read error and recovers on reload()', async () => {
    const recovered = makeSettings([makeRow('annex.on', { effective: true })]);
    getAppSettings
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(recovered);

    const { result } = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));

    await waitFor(() => {
      expect(result.current.error).toBe('Could not read settings on Mac Mini. It may be offline or need a newer Clubhouse.');
    });
    expect(result.current.settings).toBeNull();

    act(() => { result.current.reload(); });
    await waitFor(() => expect(result.current.settings).toEqual(recovered));
    expect(result.current.error).toBe('');
    expect(getAppSettings).toHaveBeenCalledTimes(2);
  });

  it('drops stale getAppSettings responses when switching machineId/fingerprint or generation mid-flight', async () => {
    const firstRead = deferred<RemoteAppSettings>();
    const secondRead = deferred<RemoteAppSettings>();
    const miniSettings = makeSettings([makeRow('annex.alias', { effective: 'Mini' })]);
    const studioSettings = makeSettings([makeRow('annex.alias', { effective: 'Studio' })]);

    getAppSettings
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise);

    const { result, rerender } = renderHook(
      ({ fp, name, gen }) => useRemoteAppSettings(fp, name, true, gen),
      { initialProps: { fp: 'fp-mini', name: 'Mac Mini', gen: 1 } },
    );

    expect(getAppSettings).toHaveBeenCalledWith('fp-mini');

    // Switch to another machine before fp-mini responds.
    rerender({ fp: 'fp-studio', name: 'Mac Studio', gen: 1 });
    expect(result.current.settings).toBeNull();
    expect(getAppSettings).toHaveBeenLastCalledWith('fp-studio');

    // Late response from fp-mini must be ignored.
    await act(async () => {
      firstRead.resolve(miniSettings);
      await Promise.resolve();
    });
    expect(result.current.settings).toBeNull();

    // New machine response populates state.
    await act(async () => {
      secondRead.resolve(studioSettings);
      await Promise.resolve();
    });
    expect(result.current.settings).toEqual(studioSettings);

    // Bumping connection generation clears state and drops stale response.
    const gen2Read = deferred<RemoteAppSettings>();
    const gen3Read = deferred<RemoteAppSettings>();
    const gen3Settings = makeSettings([makeRow('annex.alias', { effective: 'Studio v3' })]);
    getAppSettings
      .mockReturnValueOnce(gen2Read.promise)
      .mockReturnValueOnce(gen3Read.promise);

    rerender({ fp: 'fp-studio', name: 'Mac Studio', gen: 2 });
    expect(result.current.settings).toBeNull();
    rerender({ fp: 'fp-studio', name: 'Mac Studio', gen: 3 });

    await act(async () => {
      gen2Read.resolve(studioSettings);
      await Promise.resolve();
    });
    expect(result.current.settings).toBeNull();

    await act(async () => {
      gen3Read.resolve(gen3Settings);
      await Promise.resolve();
    });
    expect(result.current.settings).toEqual(gen3Settings);
  });

  it('clears settings, error, and confirmation on disconnect', async () => {
    const row = makeRow('telemetry.azure.enabled', { effective: false });
    const initial = makeSettings([row]);
    getAppSettings.mockResolvedValueOnce(initial);
    patchAppSettings.mockResolvedValueOnce(makeSettings([row], {
      result: { status: 'needs_confirmation', needs: ['consent'], hosts: ['collector.example'] },
    }));

    const { result, rerender } = renderHook(
      ({ connected }) => useRemoteAppSettings('fp-mini', 'Mac Mini', connected, 1),
      { initialProps: { connected: true } },
    );

    await waitFor(() => expect(result.current.settings).toEqual(initial));
    await act(async () => { result.current.write(row, true); });
    await waitFor(() => expect(result.current.confirmation).not.toBeNull());

    rerender({ connected: false });
    expect(result.current.settings).toBeNull();
    expect(result.current.error).toBe('');
    expect(result.current.confirmation).toBeNull();
  });

  it('writes a patch with expectedRevision, blocks concurrent patches while busy, and ignores writes when settings are null', async () => {
    const row = makeRow('update.autoUpdate', { revision: rev('b'), effective: false });
    const initial = makeSettings([row]);
    const updated = makeSettings([{ ...row, revision: rev('c'), stored: true, effective: true, source: 'saved' }]);
    const pendingPatch = deferred<RemoteAppSettings>();
    getAppSettings.mockResolvedValueOnce(initial);
    patchAppSettings.mockReturnValueOnce(pendingPatch.promise);

    const { result } = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));

    // Before initial settings load, write/change is a no-op.
    act(() => { result.current.write(row, true); });
    expect(patchAppSettings).not.toHaveBeenCalled();

    await waitFor(() => expect(result.current.settings).toEqual(initial));

    act(() => {
      result.current.write(row, true);
      // Concurrent second write must be ignored while the first is in flight.
      result.current.write(row, false);
    });

    expect(result.current.busy).toBe(true);
    expect(patchAppSettings).toHaveBeenCalledExactlyOnceWith('fp-mini', {
      version: 1,
      expectedRevision: rev('b'),
      key: 'update.autoUpdate',
      value: true,
    });

    await act(async () => {
      pendingPatch.resolve(updated);
      await Promise.resolve();
    });

    expect(result.current.busy).toBe(false);
    expect(result.current.settings).toEqual(updated);
  });

  it('handles refused responses with host message and fallback wording', async () => {
    const row = makeRow('annex.on', { effective: true });
    getAppSettings.mockResolvedValueOnce(makeSettings([row]));
    patchAppSettings
      .mockResolvedValueOnce(makeSettings([row], { result: { status: 'refused', message: 'Locked by policy.' } }))
      .mockResolvedValueOnce(makeSettings([row], { result: { status: 'refused' } }));

    const { result } = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));
    await waitFor(() => expect(result.current.settings).not.toBeNull());

    await act(async () => { result.current.write(row, false); });
    await waitFor(() => expect(result.current.error).toBe('Locked by policy.'));

    await act(async () => { result.current.write(row, false); });
    await waitFor(() => expect(result.current.error).toBe('The host refused this change on Mac Mini.'));
  });

  it('handles needs_confirmation, cancelConfirmation, and confirmTelemetry retry with acknowledgements', async () => {
    const row = makeRow('telemetry.azure.enabled', { revision: rev('d'), effective: false });
    const initial = makeSettings([row]);
    const confirmedSettings = makeSettings([{ ...row, effective: true, stored: true, source: 'saved' }], {
      result: { status: 'completed' },
    });

    getAppSettings.mockResolvedValueOnce(initial);
    patchAppSettings
      .mockResolvedValueOnce(makeSettings([row], {
        result: { status: 'needs_confirmation', needs: ['consent'], host: 'collector.example', hosts: ['collector.example'] },
      }))
      .mockResolvedValueOnce(makeSettings([row], {
        result: { status: 'needs_confirmation', needs: ['consent'], host: 'collector.example', hosts: ['collector.example'] },
      }))
      .mockResolvedValueOnce(confirmedSettings);

    const { result } = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));
    await waitFor(() => expect(result.current.settings).toEqual(initial));

    await act(async () => { result.current.write(row, true); });
    await waitFor(() => expect(result.current.confirmation?.result.status).toBe('needs_confirmation'));

    act(() => { result.current.cancelConfirmation(); });
    expect(result.current.confirmation).toBeNull();

    await act(async () => { result.current.write(row, true); });
    await waitFor(() => expect(result.current.confirmation).not.toBeNull());

    await act(async () => {
      result.current.confirmTelemetry({ consent: true, host: 'collector.example' });
    });

    await waitFor(() => expect(result.current.settings).toEqual(confirmedSettings));
    expect(result.current.confirmation).toBeNull();
    expect(patchAppSettings).toHaveBeenLastCalledWith('fp-mini', {
      version: 1,
      expectedRevision: rev('d'),
      key: 'telemetry.azure.enabled',
      value: true,
      acknowledgements: { consent: true, host: 'collector.example' },
    });
  });

  it.each([
    {
      name: 'unconfirmed failure with successful readback',
      patchError: new Error('network timeout'),
      readbackOk: true,
      expectedError: 'The change on Mac Mini was not confirmed. Current settings were read back. No change was retried.',
    },
    {
      name: 'unconfirmed failure with failed readback',
      patchError: new Error('network timeout'),
      readbackOk: false,
      expectedError: 'The change on Mac Mini was not confirmed and its current settings could not be read. Reload before trying again.',
    },
    {
      name: 'committed-then-connection-changed with successful readback',
      patchError: new Error('app_settings_committed_connection_changed'),
      readbackOk: true,
      expectedError: 'The change was saved on Mac Mini, then its connection changed. Current settings were read back. No change was retried.',
    },
    {
      name: 'committed-then-connection-changed with failed readback',
      patchError: new Error('app_settings_committed_connection_changed'),
      readbackOk: false,
      expectedError: 'The change was saved on Mac Mini, then its connection changed. Current settings could not be read; reload to inspect them.',
    },
  ])('preserves non-retry readback invariant on $name', async ({ patchError, readbackOk, expectedError }) => {
    const row = makeRow('annex.loopbackOnly', { effective: false });
    const initial = makeSettings([row]);
    const readback = makeSettings([{ ...row, effective: true }]);

    getAppSettings.mockResolvedValueOnce(initial);
    if (readbackOk) getAppSettings.mockResolvedValueOnce(readback);
    else getAppSettings.mockRejectedValueOnce(new Error('host unreachable'));
    patchAppSettings.mockRejectedValueOnce(patchError);

    const { result } = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));
    await waitFor(() => expect(result.current.settings).toEqual(initial));

    await act(async () => { result.current.write(row, true); });

    await waitFor(() => expect(result.current.error).toBe(expectedError));
    expect(result.current.busy).toBe(false);
    // Patch must NEVER be automatically retried.
    expect(patchAppSettings).toHaveBeenCalledTimes(1);
    expect(getAppSettings).toHaveBeenCalledTimes(2);
    expect(result.current.settings).toEqual(readbackOk ? readback : null);
  });

  it('safely ignores in-flight getAppSettings and patchAppSettings resolutions after unmount', async () => {
    const pendingRead = deferred<RemoteAppSettings>();
    getAppSettings.mockReturnValueOnce(pendingRead.promise);

    const readHook = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));
    readHook.unmount();

    await act(async () => {
      pendingRead.resolve(makeSettings());
      await Promise.resolve();
    });

    // Now test unmount while patch is in flight and rejects (skipping readback).
    const row = makeRow('update.autoUpdate', { effective: false });
    const pendingPatch = deferred<RemoteAppSettings>();
    getAppSettings.mockResolvedValueOnce(makeSettings([row]));
    patchAppSettings.mockReturnValueOnce(pendingPatch.promise);

    const patchHook = renderHook(() => useRemoteAppSettings('fp-mini', 'Mac Mini', true, 1));
    await waitFor(() => expect(patchHook.result.current.settings).not.toBeNull());
    act(() => { patchHook.result.current.write(row, true); });
    patchHook.unmount();

    await act(async () => {
      pendingPatch.reject(new Error('lost'));
      await Promise.resolve();
    });
    // No read-back getAppSettings should be triggered after unmount.
    expect(getAppSettings).toHaveBeenCalledTimes(2);
  });
});

describe('RemoteCatalogField', () => {
  function controllerWith(
    catalog: RemoteAppSetting[],
    overrides: Partial<RemoteAppSettingsController> = {},
  ): RemoteAppSettingsController {
    return {
      settings: makeSettings(catalog),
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

  it('renders nothing when settingKey is absent from catalog', () => {
    const controller = controllerWith([]);
    const { container } = render(
      <RemoteCatalogField settingKey="update.autoUpdate" hostName="Mac Mini" controller={controller} connected />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders boolean toggles, choice selects, color selects, text fields, and action controls', () => {
    const boolRow = makeRow('experimental.chat', { effective: false });
    const choiceRow = makeRow('chatRuntime.claude-code', { effective: 'chat' });
    const colorRow = makeRow('annex.color', { effective: 'blue' });
    const textRow = makeRow('annex.alias', { effective: 'Mac Mini', revision: rev('1') });
    const restartRow = makeRow('app.restart', { effective: false });
    const controller = controllerWith([boolRow, choiceRow, colorRow, textRow, restartRow]);

    const { rerender } = render(
      <>
        <RemoteCatalogField settingKey="experimental.chat" hostName="Mac Mini" controller={controller} connected />
        <RemoteCatalogField settingKey="chatRuntime.claude-code" hostName="Mac Mini" controller={controller} connected />
        <RemoteCatalogField settingKey="annex.color" hostName="Mac Mini" controller={controller} connected />
        <RemoteCatalogField settingKey="annex.alias" hostName="Mac Mini" controller={controller} connected />
        <RemoteCatalogField settingKey="app.restart" hostName="Mac Mini" controller={controller} connected />
      </>,
    );

    // Boolean toggle with effect note.
    expect(screen.getByText(/The Chat choice is saved on the selected computer/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Chat' }));
    expect(controller.write).toHaveBeenCalledWith(boolRow, true);

    // Choice select (Chat / Terminal).
    expect(screen.getByText('Chat or Terminal for this CLI’s agents.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Claude Code view'), { target: { value: 'terminal' } });
    expect(controller.write).toHaveBeenCalledWith(choiceRow, 'terminal');

    // Color select.
    fireEvent.change(screen.getByLabelText('Color'), { target: { value: 'emerald' } });
    expect(controller.write).toHaveBeenCalledWith(colorRow, 'emerald');

    // Text field: Save disabled until changed.
    const aliasInput = screen.getByLabelText('Device name');
    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn).toBeDisabled();
    fireEvent.change(aliasInput, { target: { value: 'Office Mini' } });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);
    expect(controller.write).toHaveBeenCalledWith(textRow, 'Office Mini');

    // Action button: Restart Clubhouse.
    expect(screen.getByText(/Stops working agents, saves their sessions/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restart Clubhouse' }));
    expect(controller.write).toHaveBeenCalledWith(restartRow, true);

    // Updating row revision/effective resets text field draft.
    const updatedTextRow = makeRow('annex.alias', { effective: 'Server Mini', revision: rev('2') });
    rerender(
      <RemoteCatalogField
        settingKey="annex.alias"
        hostName="Mac Mini"
        controller={controllerWith([updatedTextRow])}
        connected
      />,
    );
    expect(screen.getByLabelText('Device name')).toHaveValue('Server Mini');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('disables controls when read-only, disconnected, busy, or awaiting confirmation, and alerts on unreadable source', () => {
    const unreadableRow = makeRow('annex.on', {
      effective: false,
      source: 'unreadable',
      writable: false,
      reason: 'Config file is unreadable.',
    });
    const writableRow = makeRow('experimental.newChrome', { effective: false, writable: true });

    const { rerender } = render(
      <>
        <RemoteCatalogField
          settingKey="annex.on"
          hostName="Mac Mini"
          controller={controllerWith([unreadableRow])}
          connected
        />
        <RemoteCatalogField
          settingKey="experimental.newChrome"
          hostName="Mac Mini"
          controller={controllerWith([writableRow], { busy: true })}
          connected
        />
      </>,
    );

    expect(screen.getByRole('switch', { name: 'Annex Network on this computer' })).toBeDisabled();
    expect(screen.getByText('Config file is unreadable.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Recover the unreadable settings on Mac Mini before changing them.');
    expect(screen.getByRole('switch', { name: 'New layout' })).toBeDisabled();

    // Pending telemetry confirmation also locks controls.
    rerender(
      <RemoteCatalogField
        settingKey="experimental.newChrome"
        hostName="Mac Mini"
        controller={controllerWith([writableRow], {
          confirmation: {
            patch: { version: 1, expectedRevision: rev('a'), key: 'telemetry.azure.enabled', value: true },
            result: { status: 'needs_confirmation', needs: ['consent'] },
          },
        })}
        connected
      />,
    );
    expect(screen.getByRole('switch', { name: 'New layout' })).toBeDisabled();

    // Disconnected locks controls too.
    rerender(
      <RemoteCatalogField
        settingKey="experimental.newChrome"
        hostName="Mac Mini"
        controller={controllerWith([writableRow])}
        connected={false}
      />,
    );
    expect(screen.getByRole('switch', { name: 'New layout' })).toBeDisabled();
  });

  it('supports cancelling two-step annex.reset confirmation without writing', () => {
    const resetRow = makeRow('annex.reset');
    const controller = controllerWith([resetRow]);
    render(<RemoteCatalogField settingKey="annex.reset" hostName="Mac Mini" controller={controller} connected />);

    fireEvent.click(screen.getByRole('button', { name: 'Reset Annex' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Reset Annex' })).toBeInTheDocument();
    expect(controller.write).not.toHaveBeenCalled();
  });
});

describe('RemoteAppSettingsStatus', () => {
  const baseController = (overrides: Partial<RemoteAppSettingsController> = {}): RemoteAppSettingsController => ({
    settings: null,
    error: '',
    busy: false,
    confirmation: null,
    reload: vi.fn(),
    write: vi.fn(),
    change: vi.fn(async () => {}),
    confirmTelemetry: vi.fn(),
    cancelConfirmation: vi.fn(),
    ...overrides,
  });

  it('renders offline, loading, error, and telemetry confirmation states', () => {
    const { rerender } = render(
      <RemoteAppSettingsStatus hostName="Mac Mini" connected={false} controller={baseController()} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to read or change these settings.');

    rerender(<RemoteAppSettingsStatus hostName="Mac Mini" connected controller={baseController()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading settings from Mac Mini…');

    rerender(<RemoteAppSettingsStatus hostName="Mac Mini" connected controller={baseController({ error: 'Host offline' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Host offline');
    expect(screen.queryByText('Reading settings from Mac Mini…')).not.toBeInTheDocument();

    const confirmTelemetry = vi.fn();
    const cancelConfirmation = vi.fn();
    rerender(
      <RemoteAppSettingsStatus
        hostName="Mac Mini"
        connected
        controller={baseController({
          settings: makeSettings(),
          confirmTelemetry,
          cancelConfirmation,
          confirmation: {
            patch: { version: 1, expectedRevision: rev('a'), key: 'telemetry.azure.enabled', value: true },
            result: { status: 'needs_confirmation', needs: ['consent'], host: 'collector.example', hosts: ['collector.example'] },
          },
        })}
      />,
    );

    expect(screen.getByTestId('telemetry-confirm')).toHaveTextContent('collector.example');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(confirmTelemetry).toHaveBeenCalledWith({ consent: true, host: 'collector.example' });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelConfirmation).toHaveBeenCalledTimes(1);
  });
});
