import { useEffect, useRef, useState } from 'react';
import type { RemoteHelperSettings, HelperSettingsChange, HelperSettingsIntent } from '../../../shared/remote-helper-settings';
import { MAX_HELPER_LIMIT } from '../../../shared/orchestration-policy';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsInput } from './SettingsLayout';

const pendingByHost = new Map<string, HelperSettingsIntent>();
function checked(value: RemoteHelperSettings): RemoteHelperSettings {
  if (!value || typeof value.defaultTemplate !== 'string' || typeof value.templateChoice !== 'boolean' || !Number.isInteger(value.globalHelperCap)
    || value.globalHelperCap < 1 || value.globalHelperCap > MAX_HELPER_LIMIT || !Array.isArray(value.templates) || value.templates.length > 1000
    || value.templates.some(t => !t || typeof t.id !== 'string' || !t.id || t.id.length > 200 || typeof t.name !== 'string' || t.name.length > 200)
    || new Set(value.templates.map(t => t.id)).size !== value.templates.length) throw new Error('The host returned invalid helper settings.');
  return value;
}
export function RemoteHelpersSettingsView({ host, label, onDirty }: { host: string; label: string; onDirty(dirty: boolean): void }) {
  const [settings, setSettings] = useState<RemoteHelperSettings>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(() => pendingByHost.get(host));
  const [review, setReview] = useState<{ operation: string; settings: RemoteHelperSettings }>();
  const live = useRef(true), active = useRef(false), initialized = useRef(false), pendingRef = useRef(pending);
  const load = async () => {
    try {
      const value = checked(await window.clubhouse.annexClient.helperSettings(host));
      if (!live.current) return;
      setSettings(value); setError('');
      if (!initialized.current) { initialized.current = true; setDraft(String(value.globalHelperCap)); }
    } catch (err) { if (live.current) setError(err instanceof Error ? err.message : 'Host helper settings are unavailable.'); }
  };
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [host]);
  useEffect(() => { onDirty(!!settings && draft !== String(settings.globalHelperCap)); return () => onDirty(false); }, [draft, settings, onDirty]);
  const mutate = async (change: HelperSettingsChange) => {
    if (active.current || pendingRef.current) return;
    if (pendingByHost.size >= 128 && !pendingByHost.has(host)) { setError('Check existing unconfirmed host outcomes first.'); return; }
    active.current = true; setBusy(true); setError('');
    let intent: HelperSettingsIntent | undefined;
    try {
      const admission = await window.clubhouse.annexClient.helperSettingsAdmission(host);
      if (!live.current || !admission || !/^[a-f0-9-]{36}$/.test(admission.operation) || typeof admission.admission !== 'string' || !admission.admission || admission.admission.length > 2048) throw new Error('Host admission unavailable or selected computer changed.');
      intent = { ...admission, change }; pendingByHost.set(host, intent); pendingRef.current = intent;
      const result = await window.clubhouse.annexClient.helperSettingsSubmit(host, intent);
      if (result.operation !== intent.operation || !['completed', 'rejected'].includes(result.state)) throw new Error('Host outcome is unconfirmed.');
      if (pendingByHost.get(host)?.operation !== intent.operation) return;
      pendingByHost.delete(host); pendingRef.current = undefined;
      if (live.current) { setPending(undefined); await load(); if (result.state === 'rejected') setError(`The host refused the change: ${result.error}. Your draft was kept.`); }
    } catch (err) {
      if (live.current) { if (intent) setPending(intent); setError(err instanceof Error ? err.message : 'Host outcome is unconfirmed.'); }
    } finally { active.current = false; if (live.current) setBusy(false); }
  };
  const check = async () => {
    if (!pending) return;
    try {
      const result = await window.clubhouse.annexClient.helperSettingsOutcome(host, pending.operation);
      if (!live.current || pendingRef.current?.operation !== pending.operation || pendingByHost.get(host)?.operation !== pending.operation) return;
      if (result.operation !== pending.operation || !['completed', 'rejected'].includes(result.state)) { setError('The original change is still pending.'); return; }
      pendingByHost.delete(host); pendingRef.current = undefined; setPending(undefined); await load();
      setError(result.state === 'completed' ? 'The host completed the original change.' : `The host refused the original change: ${result.error}.`);
    } catch { if (live.current && pendingRef.current?.operation === pending.operation && pendingByHost.get(host)?.operation === pending.operation) setError('The original outcome remains unknown. No change was resubmitted.'); }
  };
  const readReview = async () => {
    if (!pending) return;
    try {
      const value = checked(await window.clubhouse.annexClient.helperSettings(host));
      if (live.current && pendingRef.current?.operation === pending.operation && pendingByHost.get(host)?.operation === pending.operation) setReview({ operation: pending.operation, settings: value });
    } catch { if (live.current) setError('Current host state is unavailable. The original outcome remains unknown.'); }
  };
  const locked = !settings || busy || !!pending;
  const saveCap = () => {
    if (locked || !settings || draft === String(settings.globalHelperCap)) return;
    const value = Number(draft);
    if (!/^\d+$/.test(draft) || !Number.isInteger(value) || value < 1 || value > MAX_HELPER_LIMIT) { setError(`Enter a whole number from 1 to ${MAX_HELPER_LIMIT}.`); return; }
    void mutate({ key: 'globalHelperCap', value, expected: settings.globalHelperCap });
  };
  return <SettingsPage title={`Helpers · ${label}`} description={`Helper defaults and limits on ${label}. Existing templates are resolved by that computer.`} testId="remote-helpers-settings">
    <Button onClick={() => void load()} disabled={busy}>Refresh host settings</Button>
    {error && <p role="alert" className={settingsError}>{error}</p>}
    {pending && <div role="status"><p>The original host outcome is unconfirmed. Nothing has been resubmitted.</p><Button onClick={() => void check()}>Check original helper outcome</Button><Button onClick={() => void readReview()}>Review current helper settings</Button></div>}
    {review && <div role="dialog" aria-label="Review helper settings after unknown outcome">
      <p>Fresh settings on {label}. The original outcome remains unknown.</p>
      <p>Default template: {review.settings.templates.find(t => t.id === review.settings.defaultTemplate)?.name ?? review.settings.defaultTemplate}; template choice: {review.settings.templateChoice ? 'On' : 'Off'}; helper cap: {review.settings.globalHelperCap}.</p>
      <Button onClick={() => {
        if (pendingRef.current?.operation !== review.operation || pendingByHost.get(host)?.operation !== review.operation) { setReview(undefined); return; }
        pendingByHost.delete(host); pendingRef.current = undefined; setPending(undefined); setSettings(review.settings); setReview(undefined);
        setError('Current host state loaded. The old outcome stays unknown; a new click starts a separate change.');
      }}>Use this host review for a new helper change</Button><Button onClick={() => setReview(undefined)}>Keep original outcome unresolved</Button>
    </div>}
    <SettingsSection title="Template">
      <SettingsField label="Default helper template" htmlFor="remote-helper-default"><select id="remote-helper-default" className={settingsInput} disabled={locked} value={settings?.defaultTemplate ?? ''}
        onChange={event => settings && void mutate({ key: 'defaultTemplate', value: event.target.value, expected: settings.defaultTemplate })}>
        {settings?.templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select></SettingsField>
      <SettingsField label="Let orchestrators choose helper templates"><Toggle aria-label="Let orchestrators choose helper templates" checked={settings?.templateChoice ?? false} disabled={locked}
        onChange={value => settings && void mutate({ key: 'templateChoice', value, expected: settings.templateChoice })} /></SettingsField>
    </SettingsSection>
    <SettingsSection title="Limits"><SettingsField label="Running at once" htmlFor="remote-helper-cap" help={`Saved on ${label}: ${settings?.globalHelperCap ?? 'unavailable'}. From 1 to ${MAX_HELPER_LIMIT}.`}>
      <input id="remote-helper-cap" className={settingsInput} type="number" min={1} max={MAX_HELPER_LIMIT} value={draft} disabled={locked} onChange={event => setDraft(event.target.value)} onBlur={saveCap}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); saveCap(); } }} />
      <Button disabled={locked} onClick={saveCap}>Save helper cap</Button>
    </SettingsField></SettingsSection>
  </SettingsPage>;
}
