import { useEffect, useMemo, useRef, useState } from 'react';
import type { HostAvailability, HostAvailabilityTarget, HostAvailabilityChange } from '../../../shared/host-availability';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { SettingsField, SettingsSection, settingsInput } from './SettingsLayout';

export function RemoteHostAvailabilityPanel() {
  const satellites = useAnnexClientStore(s => s.satellites);
  const [selection, select] = useState(''), [busy, setBusy] = useState(false);
  const fingerprint = selection.startsWith('remote:') ? selection.slice(7) : undefined;
  const peer = satellites.find(s => s.fingerprint === fingerprint);
  const target = useMemo<HostAvailabilityTarget | null>(() => selection === 'local' ? { kind: 'local' }
    : fingerprint ? { kind: 'remote', fingerprint } : null, [selection, fingerprint]);
  const lifetime = selection === 'local' ? 'local' : JSON.stringify([peer?.id, peer?.state, peer?.connectionGeneration, peer?.needsPairing]);
  return <SettingsSection title="Host availability">
    <SettingsField label="Computer">
      <select aria-label="Computer for host availability" className={settingsInput} value={selection} disabled={busy} onChange={event => select(event.target.value)}>
        <option value="">Choose a computer</option><option value="local">This computer</option>
        {satellites.map(s => <option key={s.fingerprint} value={'remote:' + s.fingerprint}>{s.alias} ({s.fingerprint.slice(-8)})</option>)}
      </select>
    </SettingsField>
    {target && (target.kind === 'local' || peer?.state === 'connected' && !peer.needsPairing) && <SelectedAvailability
      key={selection + ':' + lifetime} target={target} name={target.kind === 'local' ? 'This computer' : peer?.alias || 'Selected computer'} onBusy={setBusy} />}
    {target?.kind === 'remote' && (!peer || peer.state !== 'connected' || peer.needsPairing) && <p role="status">Reconnect and pair the selected computer to read its availability.</p>}
  </SettingsSection>;
}

export function SelectedAvailability({ target, name, onBusy = () => {} }: { target: HostAvailabilityTarget; name: string; onBusy?(busy: boolean): void }) {
  const [view, setView] = useState<HostAvailability | null>(null);
  const [busy, setBusy] = useState(false), [refresh, reload] = useState(0);
  const [message, setMessage] = useState(''), [unconfirmed, setUnconfirmed] = useState(false);
  const active = useRef(true), sequence = useRef(0);
  useEffect(() => { active.current = true; return () => { active.current = false; onBusy(false); }; }, [onBusy]);
  useEffect(() => {
    const id = ++sequence.current;
    setView(null); setMessage(''); setUnconfirmed(false);
    window.clubhouse.annexClient.hostAvailability(target).then(
      value => { if (active.current && sequence.current === id) setView(value); },
      () => { if (active.current && sequence.current === id) setMessage('Could not read ' + name + ' availability. It may be offline or need a newer Clubhouse.'); },
    );
  }, [target, name, refresh]);
  const change = async (key: HostAvailabilityChange['key'], value: boolean) => {
    if (!view || busy || unconfirmed) return;
    setBusy(true); onBusy(true); setMessage('');
    const id = ++sequence.current;
    try {
      const result = await window.clubhouse.annexClient.changeHostAvailability(target, { version: 1, expectedRevision: view.revision, key, value });
      if (!active.current || sequence.current !== id) return;
      setView(result.availability);
      setUnconfirmed(result.outcome === 'unconfirmed');
      if (result.outcome === 'unconfirmed') setMessage(result.reason === 'os-approval-required'
        ? 'OS approval is required on ' + name + '. Login registration is not confirmed effective.'
        : 'The change on ' + name + ' was not confirmed. Its observed OS state is shown; reload before another change.');
    } catch {
      if (active.current && sequence.current === id) {
        setView(null); setUnconfirmed(true);
        setMessage('The change on ' + name + ' was not confirmed. Nothing was resubmitted. Reload its state before another change.');
      }
    } finally { if (active.current) { setBusy(false); onBusy(false); } }
  };
  const locked = busy || unconfirmed;
  return <div data-testid="host-availability-settings">
    <p>Changes apply to {name}. Keeping awake lasts only for this Clubhouse process; it does not wake a sleeping computer or guarantee network access.</p>
    {message && <p role="alert">{message}</p>}
    {!view && !message && <p role="status">Reading {name} availability…</p>}
    {view && <>
      <SettingsField label={'Keep ' + name + ' awake while Clubhouse is open'} help="Requests app-suspension prevention without keeping the display on. Resets when Clubhouse exits.">
        <Toggle aria-label={'Keep ' + name + ' awake'} checked={view.keepAwake.requested} disabled={locked || !view.keepAwake.supported}
          onChange={value => { void change('keepAwake', value); }} />
      </SettingsField>
      <p>Awake request: {view.keepAwake.requested ? 'on' : 'off'}. Active app blocker: {view.keepAwake.active === null ? 'unknown' : view.keepAwake.active ? 'yes' : 'no'}.</p>
      <SettingsField label={'Start Clubhouse at login on ' + name}>
        <Toggle aria-label={'Start Clubhouse at login on ' + name} checked={view.startAtLogin.openAtLogin === true}
          disabled={locked || !view.startAtLogin.supported || view.startAtLogin.openAtLogin === null}
          onChange={value => { void change('startAtLogin', value); }} />
      </SettingsField>
      <p>Login registration: {view.startAtLogin.openAtLogin === null ? 'unknown' : view.startAtLogin.openAtLogin ? 'on' : 'off'}. OS launch state: {view.startAtLogin.status}.</p>
      {view.startAtLogin.status === 'unsupported' && <p>Login registration is unavailable through this OS API on {name}.</p>}
      {view.startAtLogin.status === 'requires-approval' && <p>The OS on {name} still requires its own approval.</p>}
    </>}
    <Button disabled={busy} onClick={() => reload(n => n + 1)}>Reload {name} availability</Button>
  </div>;
}
