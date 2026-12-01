import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteAppSettings } from '../../../shared/remote-app-settings';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { Toggle } from '../../components/Toggle';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSection } from './SettingsLayout';

/** Choosing a computer is explicit. Every read/write stays on that destination. */
export function RemoteAppSettingsPanel() {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const target = satellites.find((peer) => peer.fingerprint === selected);
  return <SettingsSection title="Paired computer settings">
    <SettingsField label="Computer">
      <select aria-label="Computer for app settings" value={selected} disabled={busy} onChange={(event) => select(event.target.value)}>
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
  const [busy, setBusy] = useState(false);
  const [refresh, reload] = useState(0);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; onBusy(false); }; }, [onBusy]);
  useEffect(() => {
    let current = true;
    setSettings(null); setError('');
    window.clubhouse.annexClient.getAppSettings(fingerprint).then(
      (value) => { if (current) setSettings(value); },
      () => { if (current) setError(`Could not read settings on ${name}. It may be offline or need a newer Clubhouse.`); },
    );
    return () => { current = false; };
  }, [fingerprint, name, refresh]);
  const change = useCallback(async (enabled: boolean) => {
    if (!settings || busy || settings.richChatContent.source === 'unreadable') return;
    setBusy(true); onBusy(true); setError('');
    try {
      const value = await window.clubhouse.annexClient.patchAppSettings(fingerprint, { version: 1, expectedRevision: settings.revision, richChatContent: enabled });
      if (active.current) setSettings(value);
    } catch {
      // A missing reply proves neither success nor failure; reload before another write.
      if (active.current) { setSettings(null); setError(`The save on ${name} was not confirmed. Reload its settings before retrying.`); }
    } finally { if (active.current) { setBusy(false); onBusy(false); } }
  }, [settings, busy, fingerprint, name, onBusy]);
  return <>
    <p className="text-xs text-ctp-subtext0">Changes apply to {name}.</p>
    {error && <p role="alert" className="text-xs text-ctp-error">{error}</p>}
    {!settings && !error && <p role="status">Reading {name} settings…</p>}
    {settings && <>
      <SettingsField label={`Rich chat content on ${name}`} help="Controls rich content in this computer’s phone chat and content routes.">
        <Toggle aria-label={`Rich chat content on ${name}`} checked={settings.richChatContent.effective} onChange={(value) => { void change(value); }} disabled={busy || settings.richChatContent.source === 'unreadable'} />
      </SettingsField>
      <p className="text-xs text-ctp-subtext0">Saved: {settings.richChatContent.source === 'unreadable' ? 'unreadable' : settings.richChatContent.stored === null ? 'default' : settings.richChatContent.stored ? 'on' : 'off'}. Effective: {settings.richChatContent.effective ? 'on' : 'off'}.</p>
      {settings.richChatContent.source === 'unreadable' && <p role="alert">Recover the unreadable settings on {name} before changing them.</p>}
      <p className="text-xs text-ctp-subtext0">Safe mode is {settings.startup.safeMode ? 'active' : 'off'} on {name}.</p>
    </>}
    <Button disabled={busy} onClick={() => reload((value) => value + 1)}>Reload {name} settings</Button>
  </>;
}
