import { useEffect, useRef, useState } from 'react';
import type { HostAvailability, HostAvailabilityTarget, HostAvailabilityChange } from '../../../shared/host-availability';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { SettingsField } from './SettingsLayout';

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
        ? 'OS approval is required on ' + who + '. Start at login is not confirmed yet.'
        : 'The change on ' + who + ' was not confirmed. The current state is shown; refresh before changing it again.');
    } catch {
      // telemetry-exempt: the unconfirmed host change is shown and nothing is resubmitted.
      if (active.current && sequence.current === id) {
        setView(null); setUnconfirmed(true);
        setMessage('The change on ' + who + ' was not confirmed. Nothing was resubmitted. Refresh before changing it again.');
      }
    } finally { if (active.current) { setBusy(false); onBusy(false); } }
  };
  const who = target.kind === 'local' ? 'this computer' : name;
  const locked = busy || unconfirmed;
  const issues = view ? [
    view.keepAwake.requested && view.keepAwake.active === false && `Keeping ${who} awake is on, but not working right now.`,
    view.startAtLogin.status === 'requires-approval' && `Approve Clubhouse in system settings on ${who} to start it at login.`,
    view.startAtLogin.status === 'unsupported' && `Start at login isn't available on ${who}.`,
  ].filter((issue): issue is string => !!issue) : [];
  return <div data-testid="host-availability-settings" className="space-y-1">
    {message && <p role="alert">{message}</p>}
    {!view && !message && <p role="status">Checking {who}…</p>}
    {view && (issues.length
      ? issues.map(issue => <p key={issue} role="status" className="text-ctp-warning">{issue}</p>)
      : <p role="status">{view.keepAwake.requested ? 'Staying awake while Clubhouse is open.' : 'Sleeps as usual.'}</p>)}
    {view && <>
      <SettingsField label={'Keep ' + who + ' awake while Clubhouse is open'} help="The display can still turn off. Resets when Clubhouse quits, and can’t wake a sleeping computer or guarantee network access.">
        <Toggle aria-label={'Keep ' + who + ' awake'} checked={view.keepAwake.requested} disabled={locked || !view.keepAwake.supported}
          onChange={value => { void change('keepAwake', value); }} />
      </SettingsField>
      <SettingsField label={'Start Clubhouse at login on ' + who}>
        <Toggle aria-label={'Start Clubhouse at login on ' + who} checked={view.startAtLogin.openAtLogin === true}
          disabled={locked || !view.startAtLogin.supported || view.startAtLogin.openAtLogin === null}
          onChange={value => { void change('startAtLogin', value); }} />
      </SettingsField>
      <details>
        <summary>Diagnostics</summary>
        <p>Awake request: {view.keepAwake.requested ? 'on' : 'off'}. Active app blocker: {view.keepAwake.active === null ? 'unknown' : view.keepAwake.active ? 'yes' : 'no'}.</p>
        <p>Login registration: {view.startAtLogin.openAtLogin === null ? 'unknown' : view.startAtLogin.openAtLogin ? 'on' : 'off'}. OS launch state: {view.startAtLogin.status}.</p>
      </details>
    </>}
    <Button disabled={busy} onClick={() => reload(n => n + 1)}>Refresh status</Button>
  </div>;
}
