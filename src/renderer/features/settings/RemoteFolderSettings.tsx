import { useEffect, useRef, useState } from 'react';
import type { FolderSettingAdmission, FolderSettingChange, FolderSettingReceipt, FolderSettingRow, FolderSettingTarget, FolderSettingsView } from '../../../shared/remote-folder-setting';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { Button } from '../../components/Button';
import { ReviewedOperationError, describeReceipt, describeRefusal, runReviewedOperation, type ReviewedAdmission } from '../remote/reviewed-operation';
import { SettingsField, SettingsSection, settingsInput } from './SettingsLayout';

/**
 * Folder settings behind a native folder picker on the host, edited by typing a path on that host.
 * The path is never read from this computer; the host decides whether it is acceptable.
 */
export interface FolderSettingsPort {
  read(host: string): Promise<FolderSettingsView>;
  review(host: string, change: FolderSettingChange): Promise<FolderSettingAdmission>;
  submit(host: string, target: FolderSettingTarget, admission: ReviewedAdmission): Promise<FolderSettingReceipt>;
  status(host: string, target: FolderSettingTarget, operation: string): Promise<FolderSettingReceipt>;
}
const port: FolderSettingsPort = {
  read: h => window.clubhouse.annexClient.folderSettingsRead(h),
  review: (h, c) => window.clubhouse.annexClient.folderSettingReview(h, c),
  submit: (h, t, a) => window.clubhouse.annexClient.folderSettingSubmit(h, t, a),
  status: (h, t, o) => window.clubhouse.annexClient.folderSettingOutcome(h, t, o),
};

interface Intent { operation: string; receipt?: FolderSettingReceipt }
/** The last operation per setting, kept across remounts so a lost reply can still be checked. Never resubmitted. */
const intents = new Map<string, Intent>();
export function clearFolderSettingIntentsForTesting() { intents.clear(); }
const rowKey = (host: string, target: FolderSettingTarget) => JSON.stringify([host, target]);

function FolderSettingEditor({ host, row, label, generation, connected, api, onSaved }: {
  host: string; row: FolderSettingRow; label: string; generation: string; connected: boolean; api: FolderSettingsPort; onSaved: () => Promise<void>;
}) {
  const key = rowKey(host, row.target), lifetime = JSON.stringify([key, generation, connected]);
  const [draft, setDraft] = useState(row.value);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [, render] = useState(0);
  const owner = useRef({ lifetime, token: Symbol() });
  if (owner.current.lifetime !== lifetime) owner.current = { lifetime, token: Symbol() };
  const token = owner.current.token, live = (t: symbol) => owner.current.token === t;
  const intent = intents.get(key);
  // The draft follows the host's value when that changes (after a save or a re-read), not on mount: the first render
  // already starts from it, and a mount-time reset can run after the first keystroke and wipe it.
  const shown = useRef({ value: row.value, revision: row.revision });
  useEffect(() => {
    if (shown.current.value === row.value && shown.current.revision === row.revision) return;
    shown.current = { value: row.value, revision: row.revision };
    setDraft(row.value);
  }, [row.value, row.revision]);

  const save = async () => {
    if (busy || !connected || draft === row.value) return;
    const t = token;
    setBusy(true); setError(undefined); setMessage(undefined);
    const change: FolderSettingChange = { target: row.target, revision: row.revision, expected: row.value, value: draft.trim() };
    try {
      const { admission, receipt } = await runReviewedOperation({
        review: () => api.review(host, change), submit: a => api.submit(host, row.target, a), status: op => api.status(host, row.target, op),
        current: () => live(t), admitted: a => { intents.set(key, { operation: a.operation }); },
      });
      intents.set(key, { operation: admission.operation, receipt }); render(n => n + 1);
      if (live(t)) setMessage(describeReceipt(receipt, 'folder'));
      if (receipt.state === 'settled' && receipt.applied !== null) await onSaved();
    } catch (reason) {
      if (!live(t)) return;
      if (reason instanceof ReviewedOperationError && reason.posted) setError('The host did not confirm this change. Check its original outcome; it will not be sent again.');
      else setError(describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'folder'));
    } finally { if (live(t)) setBusy(false); }
  };
  const checkOriginal = async () => {
    if (!intent || busy) return;
    const t = token;
    setBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, row.target, intent.operation);
      intents.set(key, { operation: intent.operation, receipt });
      if (live(t)) setMessage(describeReceipt(receipt, 'folder'));
      if (receipt.state === 'settled' && receipt.applied !== null) await onSaved();
    } catch {
      // telemetry-exempt: an unavailable outcome is not evidence of non-application.
      if (live(t)) setError('The original outcome is unavailable. Nothing was sent again.');
    } finally { if (live(t)) setBusy(false); }
  };
  const unresolved = intent && (!intent.receipt || intent.receipt.state === 'pending' || intent.receipt.applied === null);
  const id = `remote-folder-${key.length}-${row.revision.slice(0, 8)}`;
  return <SettingsField label={row.label} htmlFor={id}
    help={<span>{row.scope === 'App' ? row.description : `${row.scope}${row.description ? `. ${row.description}` : ''}`}
      {row.check && <span className={row.check.ok ? 'text-ctp-success' : 'text-ctp-error'}> {row.check.ok ? 'The host found a Goobers instance root here.' : row.check.message ?? 'The host did not find a Goobers instance root here.'}</span>}
      {message && <span role="status"> {message}</span>}
      {error && <span role="alert" className="text-ctp-error"> {error}</span>}</span>}>
    <input id={id} type="text" value={draft} placeholder={`Path on ${label}`} disabled={busy || !connected} maxLength={4096}
      onChange={e => setDraft(e.target.value)} className={`${settingsInput} w-[240px] font-mono`} aria-label={`${row.label}${row.scope === 'App' ? '' : ` for ${row.scope}`} on ${label}`} />
    <Button disabled={busy || !connected || draft === row.value} onClick={() => void save()}>Save on {label}</Button>
    {unresolved && <Button kind="quiet" disabled={busy || !connected} onClick={() => void checkOriginal()}>Check original outcome</Button>}
  </SettingsField>;
}

export function FolderSettingsPanel({ host, label, generation, connected, api = port }: {
  host: string; label: string; generation: string; connected: boolean; api?: FolderSettingsPort;
}) {
  const [view, setView] = useState<FolderSettingsView>();
  const [error, setError] = useState<string>();
  const token = useRef(Symbol());
  const lifetime = JSON.stringify([host, generation, connected]);
  const read = async (t = token.current) => {
    try { const next = await api.read(host); if (token.current === t) { setView(next); setError(undefined); } }
    catch {
      // telemetry-exempt: no host path or private error is shown.
      if (token.current === t) { setView(undefined); setError(`Folder settings could not be read on ${label}. It may be offline or need an update.`); }
    }
  };
  useEffect(() => {
    token.current = Symbol(); setView(undefined); setError(undefined);
    if (connected) void read(token.current);
  }, [lifetime]);
  return <div className="text-xs">
    <p className="mb-2">Type a folder path on {label}. {label} checks that the folder exists and is readable by Clubhouse there; nothing is read from this computer.</p>
    {!connected && <p>Host offline. Retained outcomes do not authorize a change.</p>}
    {error && <p role="alert" className="text-ctp-error">{error}</p>}
    {view && view.settings.length === 0 && <p>No folder settings on {label}.</p>}
    {view?.settings.map(row => <FolderSettingEditor key={`${rowKey(host, row.target)}`} host={host} row={row} label={label} generation={generation} connected={connected} api={api} onSaved={() => read()} />)}
    {view?.truncated && <p>Only the first {view.settings.length} settings are shown.</p>}
    <Button kind="quiet" disabled={!connected} onClick={() => void read()}>Read folder settings again</Button>
  </div>;
}

export function RemoteFolderSettings() {
  const satellites = useAnnexClientStore(s => s.satellites);
  const [host, setHost] = useState('');
  const generation = useRemoteHumanLifetime(host);
  const selected = satellites.find(s => s.fingerprint === host);
  return <SettingsSection title="Paired computer folders">
    <SettingsField label="Computer">
      <select aria-label="Computer for folder settings" className={settingsInput} value={host} onChange={e => setHost(e.target.value)}>
        <option value="">Choose a paired computer</option>
        {satellites.map(s => <option key={s.fingerprint} value={s.fingerprint}>{s.alias || s.fingerprint}</option>)}
      </select>
    </SettingsField>
    {host && <FolderSettingsPanel key={host} host={host} label={selected?.alias || 'the selected computer'} generation={generation} connected={selected?.state === 'connected' && !selected.needsPairing} />}
  </SettingsSection>;
}
