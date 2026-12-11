import { useEffect, useRef, useState } from 'react';
import { AGENT_COLORS } from '../../../shared/name-generator';
import {
  REMOTE_APP_SETTING_DEFINITIONS,
  remoteAppSettingEffect,
  type RemoteAppSetting,
  type RemoteAppSettingKey,
  type RemoteAppSettings,
  type RemoteAppSettingsPatch,
  type RemoteSettingValue,
} from '../../../shared/remote-app-settings';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { SettingsField, settingsError, settingsHelp, settingsInput } from './SettingsLayout';
import { TelemetryConfirmDialog } from './TelemetryConfirmDialog';

export interface RemoteAppSettingsController {
  settings: RemoteAppSettings | null;
  error: string;
  busy: boolean;
  confirmation: { patch: RemoteAppSettingsPatch; result: NonNullable<RemoteAppSettings['result']> } | null;
  reload: () => void;
  write: (row: RemoteAppSetting, value: RemoteSettingValue) => void;
  change: (patch: RemoteAppSettingsPatch) => Promise<void>;
  confirmTelemetry: (acknowledgements: NonNullable<Extract<RemoteAppSettingsPatch, { key: RemoteAppSettingKey }>['acknowledgements']>) => void;
  cancelConfirmation: () => void;
}

/**
 * Shared state hook for reading and patching /api/v1/app/settings on a paired computer.
 * Preserves the exact non-retry readback invariant of the former paired-computer settings panel.
 */
export function useRemoteAppSettings(fingerprint: string, hostName: string, connected: boolean, generation = 0): RemoteAppSettingsController {
  const [settings, setSettings] = useState<RemoteAppSettings | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmation, setConfirmation] = useState<{ patch: RemoteAppSettingsPatch; result: NonNullable<RemoteAppSettings['result']> } | null>(null);
  const active = useRef(true);
  const pending = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    setSettings(null);
    setError('');
    setConfirmation(null);
    if (!connected) return () => { current = false; };
    window.clubhouse.annexClient.getAppSettings(fingerprint).then(
      (value) => { if (current) setSettings(value); },
      () => { if (current) setError(`Could not read settings on ${hostName}. It may be offline or need a newer Clubhouse.`); },
    );
    return () => { current = false; };
  }, [fingerprint, hostName, connected, generation, refresh]);

  const change = async (patch: RemoteAppSettingsPatch) => {
    if (!settings || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setConfirmation(null);
    try {
      const value = await window.clubhouse.annexClient.patchAppSettings(fingerprint, patch);
      if (!active.current) return;
      setSettings(value);
      if (value.result?.status === 'needs_confirmation') {
        setConfirmation({ patch, result: value.result });
      } else if (value.result?.status === 'refused') {
        setError(value.result.message ?? `The host refused this change on ${hostName}.`);
      }
    } catch (failure) {
      const committed = (failure instanceof Error ? failure.message : String(failure)).includes('app_settings_committed_connection_changed');
      if (!active.current) return;
      setSettings(null);
      setError(committed
        ? `The change was saved on ${hostName}, then its connection changed. Reading its current settings; the change will not be retried.`
        : `The change on ${hostName} was not confirmed. Reading its current settings; the change will not be retried.`);
      try {
        const current = await window.clubhouse.annexClient.getAppSettings(fingerprint);
        if (active.current) {
          setSettings(current);
          setError(committed
            ? `The change was saved on ${hostName}, then its connection changed. Current settings were read back. No change was retried.`
            : `The change on ${hostName} was not confirmed. Current settings were read back. No change was retried.`);
        }
      } catch {
        // telemetry-exempt: read-back failure stays visible; another write requires a fresh GET.
        if (active.current) {
          setError(committed
            ? `The change was saved on ${hostName}, then its connection changed. Current settings could not be read; reload to inspect them.`
            : `The change on ${hostName} was not confirmed and its current settings could not be read. Reload before trying again.`);
        }
      }
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  };

  const write = (row: RemoteAppSetting, value: RemoteSettingValue) => {
    void change({ version: 1, expectedRevision: row.revision, key: row.key, value });
  };

  const confirmTelemetry = (acknowledgements: NonNullable<Extract<RemoteAppSettingsPatch, { key: RemoteAppSettingKey }>['acknowledgements']>) => {
    if (!confirmation || !('key' in confirmation.patch)) return;
    void change({ ...confirmation.patch, acknowledgements });
  };

  return {
    settings,
    error,
    busy,
    confirmation,
    reload: () => setRefresh((v) => v + 1),
    write,
    change,
    confirmTelemetry,
    cancelConfirmation: () => setConfirmation(null),
  };
}

function RemoteTextField({ row, label, disabled, save }: { row: RemoteAppSetting; label: string; disabled: boolean; save: (value: string) => void }) {
  const [draft, setDraft] = useState(String(row.effective));
  useEffect(() => setDraft(String(row.effective)), [row.effective, row.revision]);
  return (
    <div className="flex items-center gap-2">
      <input
        aria-label={label}
        className={`${settingsInput} w-[200px]`}
        value={draft}
        disabled={disabled}
        maxLength={row.key === 'annex.reachableAs' ? 1024 : row.key === 'annex.color' ? 128 : 200}
        onChange={(e) => setDraft(e.target.value)}
      />
      <Button disabled={disabled || draft === row.effective} onClick={() => save(draft)}>Save</Button>
    </div>
  );
}

function defaultHelpForKey(key: RemoteAppSettingKey, row: RemoteAppSetting, group: string): string | undefined {
  if (row.reason) return row.reason;
  if (key === 'annex.on') {
    return row.effective === true
      ? 'Pair a new device with any device in the network and it joins all of them.'
      : 'When it is off, this computer neither answers nor connects to other devices.';
  }
  if (key === 'annex.reset') {
    return 'Stop Annex and delete this computer’s identity, certificate and every pairing. Every device must pair again.';
  }
  if (key === 'app.restart') {
    return 'Stops working agents, saves their sessions, and restarts this computer’s Clubhouse using its normal shutdown.';
  }
  if (group === 'Annex') {
    return 'Changing network switches or scope may disconnect this device. Read back the settings when reachable; no change is automatically retried.';
  }
  if (group === 'Chat') {
    return 'Agents on this CLI open in Chat. Choose Terminal to see the CLI’s own screen. Chat needs a supported CLI version; until then agents open in Terminal.';
  }
  return undefined;
}

/** Render a single key from the host's /api/v1/app/settings catalog in standard SettingsField style. */
export function RemoteCatalogField({
  settingKey,
  labelOverride,
  helpOverride,
  hostName,
  controller,
  connected,
}: {
  settingKey: RemoteAppSettingKey;
  labelOverride?: string;
  helpOverride?: string;
  hostName: string;
  controller: RemoteAppSettingsController;
  connected: boolean;
}) {
  const [confirmReset, setConfirmReset] = useState(false);
  const definition = REMOTE_APP_SETTING_DEFINITIONS.find((d) => d.key === settingKey);
  if (!definition) return null;
  const row = controller.settings?.catalog?.find((c) => c.key === settingKey);
  if (!row) return null;

  const label = labelOverride ?? definition.label;
  const disabled = !connected || controller.busy || !row.writable || controller.confirmation !== null;
  const effect = row.writable ? remoteAppSettingEffect(row.key) : undefined;
  const baseHelp = helpOverride ?? defaultHelpForKey(row.key, row, definition.group);

  const helpNode = (
    <span>
      {baseHelp && <span>{baseHelp}</span>}
      {effect && <span className={baseHelp ? ' block mt-0.5' : ''}>{effect}</span>}
      {row.source === 'unreadable' && (
        <span role="alert" className={`block mt-0.5 ${settingsError}`}>
          Recover the unreadable settings on {hostName} before changing them.
        </span>
      )}
    </span>
  );

  return (
    <SettingsField label={label} help={baseHelp || effect || row.source === 'unreadable' ? helpNode : undefined}>
      {definition.kind === 'boolean' ? (
        <Toggle
          aria-label={label}
          checked={row.effective === true}
          disabled={disabled}
          onChange={(value) => controller.write(row, value)}
        />
      ) : definition.key === 'annex.color' ? (
        <select
          aria-label={label}
          className={settingsInput}
          value={String(row.effective)}
          disabled={disabled}
          onChange={(e) => controller.write(row, e.target.value)}
        >
          {AGENT_COLORS.map((color) => (
            <option key={color.id} value={color.id}>{color.label}</option>
          ))}
        </select>
      ) : definition.kind === 'choice' ? (
        <select
          aria-label={label}
          className={settingsInput}
          value={String(row.effective)}
          disabled={disabled}
          onChange={(e) => controller.write(row, e.target.value)}
        >
          {definition.choices.map((choice) => (
            <option key={choice} value={choice}>{choice === 'chat' ? 'Chat' : 'Terminal'}</option>
          ))}
        </select>
      ) : definition.kind === 'text' ? (
        <RemoteTextField row={row} label={label} disabled={disabled} save={(value) => controller.write(row, value)} />
      ) : row.key === 'annex.reset' ? (
        confirmReset ? (
          <div className="flex items-center gap-2">
            <Button kind="ghost" disabled={disabled} onClick={() => setConfirmReset(false)}>Cancel</Button>
            <Button kind="danger" disabled={disabled} onClick={() => { setConfirmReset(false); controller.write(row, true); }}>
              Confirm reset
            </Button>
          </div>
        ) : (
          <Button kind="danger" disabled={disabled} onClick={() => setConfirmReset(true)}>Reset Annex</Button>
        )
      ) : (
        <Button disabled={disabled} onClick={() => controller.write(row, true)}>Restart Clubhouse</Button>
      )}
    </SettingsField>
  );
}

/** Shared status lines and telemetry confirmation dialog for pages backed by useRemoteAppSettings. */
export function RemoteAppSettingsStatus({
  hostName,
  connected,
  controller,
}: {
  hostName: string;
  connected: boolean;
  controller: RemoteAppSettingsController;
}) {
  return (
    <>
      {!connected && (
        <p role="status" className={`${settingsHelp} mt-3`}>
          Reconnect to {hostName} to read or change these settings.
        </p>
      )}
      {controller.error && (
        <p role="alert" className={`${settingsError} mt-3`}>
          {controller.error}
        </p>
      )}
      {connected && !controller.settings && !controller.error && (
        <p role="status" className={`${settingsHelp} mt-3`}>
          Reading settings from {hostName}…
        </p>
      )}
      <TelemetryConfirmDialog
        confirm={controller.confirmation ? { ...controller.confirmation.result, needs: controller.confirmation.result.needs ?? [] } : null}
        computerName={hostName}
        busy={controller.busy}
        onCancel={controller.cancelConfirmation}
        onConfirm={controller.confirmTelemetry}
      />
    </>
  );
}
