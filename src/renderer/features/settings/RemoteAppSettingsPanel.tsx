import { RemoteManagedTemplates } from './RemoteManagedTemplates';
import { RemoteNotificationSettings } from './RemoteNotificationSettings';
import { RemoteManagedLibrary } from './RemoteManagedLibrary';
import { RemoteAgentAppDefaults } from './RemoteAgentAppDefaults';
import { RemoteOtherAppPreferences } from './RemoteOtherAppPreferences';
import { AGENT_COLORS } from '../../../shared/name-generator';
import { useEffect, useRef, useState } from 'react';
import { REMOTE_APP_SETTING_DEFINITIONS, remoteAppSettingEffect, type RemoteAppSetting, type RemoteAppSettings, type RemoteAppSettingsPatch, type RemoteSettingValue } from '../../../shared/remote-app-settings';
import { TelemetryConfirmDialog } from './TelemetryConfirmDialog';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { Toggle } from '../../components/Toggle';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSection, settingsInput } from './SettingsLayout';

/** Choosing a computer is explicit. Every read/write stays on that destination. */
export function RemoteAppSettingsPanel() {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const target = satellites.find((peer) => peer.fingerprint === selected);
  return <SettingsSection title="Paired computer settings">
    <SettingsField label="Computer">
      <select aria-label="Computer for app settings" className={settingsInput} value={selected} disabled={busy} onChange={(event) => select(event.target.value)}>
        <option value="">Choose a paired computer</option>
        {satellites.map((peer) => <option key={peer.fingerprint} value={peer.fingerprint}>{peer.alias} ({peer.fingerprint.slice(-8)})</option>)}
      </select>
    </SettingsField>
    {target && <SelectedAppSettings key={`${target.fingerprint}:${target.connectionGeneration ?? 0}`} fingerprint={target.fingerprint} name={target.alias} onBusy={setBusy} />}
  </SettingsSection>;
}

function SelectedAppSettings({ fingerprint, name, onBusy }: { fingerprint: string; name: string; onBusy: (busy: boolean) => void }) {
  const [settings, setSettings] = useState<RemoteAppSettings | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [templatesBusy, setTemplatesBusy] = useState(false);
  useEffect(() => { onBusy(busy || templatesBusy); }, [busy, templatesBusy, onBusy]);
  const [refresh, reload] = useState(0);
  const [reset, confirmReset] = useState(false);
  const [confirmation, setConfirmation] = useState<{ patch: RemoteAppSettingsPatch; result: NonNullable<RemoteAppSettings['result']> } | null>(null);
  const active = useRef(true);
  const pending = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; onBusy(false); }; }, [onBusy]);
  useEffect(() => {
    let current = true;
    setSettings(null); setError(''); setConfirmation(null); confirmReset(false);
    window.clubhouse.annexClient.getAppSettings(fingerprint).then(
      (value) => { if (current) setSettings(value); },
      () => { if (current) setError(`Could not read settings on ${name}. It may be offline or need a newer Clubhouse.`); },
    );
    return () => { current = false; };
  }, [fingerprint, name, refresh]);
  const change = async (patch: RemoteAppSettingsPatch) => {
    if (!settings || pending.current) return;
    pending.current = true;
    setBusy(true); setError(''); setConfirmation(null); confirmReset(false);
    try {
      const value = await window.clubhouse.annexClient.patchAppSettings(fingerprint, patch);
      if (!active.current) return;
      setSettings(value);
      if (value.result?.status === 'needs_confirmation') setConfirmation({ patch, result: value.result });
      else if (value.result?.status === 'refused') setError(value.result.message ?? `The host refused this change on ${name}.`);
    } catch (failure) {
      const committed = (failure instanceof Error ? failure.message : String(failure)).includes('app_settings_committed_connection_changed');
      // Read back once, never repeat a write whose reply was lost.
      if (!active.current) return;
      setSettings(null);
      setError(committed ? `The change was saved on ${name}, then its connection changed. Reading its current settings; the change will not be retried.` : `The change on ${name} was not confirmed. Reading its current settings; the change will not be retried.`);
      try {
        const current = await window.clubhouse.annexClient.getAppSettings(fingerprint);
        if (active.current) {
          setSettings(current);
          setError(committed ? `The change was saved on ${name}, then its connection changed. Current settings were read back. No change was retried.` : `The change on ${name} was not confirmed. Current settings were read back. No change was retried.`);
        }
      } catch {
        // telemetry-exempt: the read-back failure stays visible; another write requires a successful GET.
        if (active.current) setError(committed ? `The change was saved on ${name}, then its connection changed. Current settings could not be read; reload to inspect them.` : `The change on ${name} was not confirmed and its current settings could not be read. Reload before trying again.`);
      }
    } finally { pending.current = false; if (active.current) { setBusy(false); } }
  };
  const write = (row: RemoteAppSetting, value: RemoteSettingValue) => change({ version: 1, expectedRevision: row.revision, key: row.key, value });
  return <>
    <p className="text-xs text-ctp-subtext0">Changes apply to {name}. Feature and layout changes may need a restart on that computer.</p>
    {error && <p role="alert" className="text-xs text-ctp-error">{error}</p>}
    {!settings && !error && <p role="status">Reading {name} settings…</p>}
    {settings && <>
      {settings.catalog ? [...new Set(REMOTE_APP_SETTING_DEFINITIONS.map((d) => d.group))].map((group) => <SettingsSection key={group} title={`${group} on ${name}`}>
        {REMOTE_APP_SETTING_DEFINITIONS.filter((definition) => definition.group === group).map((definition) => {
          const row = settings.catalog!.find((candidate) => candidate.key === definition.key);
          if (!row) return null;
          const disabled = busy || !row.writable || confirmation !== null;
          const help = row.reason ?? (definition.key === 'annex.on' ? row.effective === true
            ? 'Pair a new device with any device in the network and it joins all of them.'
            : 'When it is off, this computer neither answers nor connects to other devices.'
            : definition.key === 'annex.reset' ? 'Stop Annex and delete this computer’s identity, certificate and every pairing. Every device must pair again.'
            : definition.key === 'app.restart' ? 'Stops working agents, saves their sessions, and restarts this computer’s Clubhouse using its normal shutdown.'
              : definition.group === 'Annex' ? 'Changing network switches or scope may disconnect this device. Read back the settings when reachable; no change is automatically retried.'
                : definition.group === 'Chat' ? 'Agents on this CLI open in Chat. Choose Terminal to see the CLI’s own screen. Chat needs a supported CLI version; until then agents open in Terminal.' : undefined);
          return <SettingsField key={row.key} label={`${definition.label} on ${name}`} help={help}>
            {definition.kind === 'boolean' ? <Toggle aria-label={`${definition.label} on ${name}`} checked={row.effective === true} disabled={disabled} onChange={(value) => { void write(row, value); }} />
              : definition.key === 'annex.color' ? <select aria-label={`Color on ${name}`} className={settingsInput} value={String(row.effective)} disabled={disabled} onChange={(event) => { void write(row, event.target.value); }}>{AGENT_COLORS.map((color) => <option key={color.id} value={color.id}>{color.label}</option>)}</select>
              : definition.kind === 'choice' ? <select aria-label={`${definition.label} on ${name}`} className={settingsInput} value={String(row.effective)} disabled={disabled} onChange={(event) => { void write(row, event.target.value); }}>{definition.choices.map((choice) => <option key={choice} value={choice}>{choice === 'chat' ? 'Chat' : 'Terminal'}</option>)}</select>
              : definition.kind === 'text' ? <TextSetting row={row} label={`${definition.label} on ${name}`} disabled={disabled} save={(value) => { void write(row, value); }} />
                : row.key === 'annex.reset' ? reset ? <>
                  <Button disabled={disabled} onClick={() => confirmReset(false)}>Cancel</Button>
                  <Button kind="danger" disabled={disabled} onClick={() => { void write(row, true); }}>Confirm reset on {name}</Button>
                </> : <Button kind="danger" disabled={disabled} onClick={() => confirmReset(true)}>Reset Annex on {name}</Button>
                  : <Button disabled={disabled} onClick={() => { void write(row, true); }}>Restart {name}</Button>}
            {row.writable && remoteAppSettingEffect(row.key) && <span className="text-xs text-ctp-subtext0">{remoteAppSettingEffect(row.key)}</span>}
            {row.source === 'unreadable' && <span role="alert">Recover the unreadable settings on {name} before changing them.</span>}
          </SettingsField>;
        })}
      </SettingsSection>) : <>
        <SettingsField label={`Rich chat content on ${name}`} help="Controls rich content in this computer’s phone chat and content routes.">
          <Toggle aria-label={`Rich chat content on ${name}`} checked={settings.richChatContent.effective} onChange={(enabled) => { void change({ version: 1, expectedRevision: settings.revision, richChatContent: enabled }); }} disabled={busy || settings.richChatContent.source === 'unreadable'} />
        </SettingsField>
        {settings.richChatContent.source === 'unreadable' && <p role="alert">Recover the unreadable settings on {name} before changing them.</p>}
      </>}
      {settings.annexRuntime && <p className="text-xs text-ctp-subtext0">Annex scope on {name}: {settings.annexRuntime.effectiveScope}. {settings.annexRuntime.processRestricted && 'The host process restricts its listening scope.'}{settings.annexRuntime.serverListening === false && ' The secure server is not listening.'}</p>}
      <p className="text-xs text-ctp-subtext0">Safe mode is {settings.startup.safeMode ? 'active' : 'off'} on {name}.</p>
    </>}
    <RemoteNotificationSettings host={fingerprint} name={name} />
    <RemoteManagedLibrary host={fingerprint} name={name} />
    <RemoteManagedTemplates host={fingerprint} name={name} onBusy={setTemplatesBusy} />
    <RemoteAgentAppDefaults host={fingerprint} name={name} />
    <RemoteOtherAppPreferences host={fingerprint} name={name} />
    <TelemetryConfirmDialog confirm={confirmation ? { ...confirmation.result, needs: confirmation.result.needs ?? [] } : null} computerName={name} busy={busy}
      onCancel={() => setConfirmation(null)} onConfirm={(acknowledgements) => {
        if (!confirmation || !('key' in confirmation.patch)) return;
        void change({ ...confirmation.patch, acknowledgements });
      }} />
    <Button disabled={busy} onClick={() => reload((value) => value + 1)}>Reload {name} settings</Button>
  </>;
}

function TextSetting({ row, label, disabled, save }: { row: RemoteAppSetting; label: string; disabled: boolean; save: (value: string) => void }) {
  const [draft, setDraft] = useState(String(row.effective));
  useEffect(() => setDraft(String(row.effective)), [row.effective, row.revision]);
  return <div className="flex gap-2">
    <input aria-label={label} className={settingsInput} value={draft} disabled={disabled} maxLength={row.key === 'annex.reachableAs' ? 1024 : row.key === 'annex.color' ? 128 : 200} onChange={(e) => setDraft(e.target.value)} />
    <Button disabled={disabled || draft === row.effective} onClick={() => save(draft)}>Save</Button>
  </div>;
}
