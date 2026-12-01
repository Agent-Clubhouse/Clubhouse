import { useEffect, useRef, useState } from 'react';
import type { ActionRun } from '../../../shared/actions';
import { parseHandoffPolicyChange, type HandoffPolicyChange, type HandoffPolicyIntent, type HandoffPolicyOutcome, type HandoffPolicyView } from '../../../shared/remote-handoff-policy';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore, parseNamespacedId } from '../../stores/remoteProjectStore';
import { Button } from '../../components/Button';
import { SettingsPage, SettingsSection, settingsInput } from './SettingsLayout';

interface Receipt { intent: HandoffPolicyIntent; outcome: HandoffPolicyOutcome }
interface Session { owner?: object; draft?: { total: string; perFile: string; paths: string }; receipt?: Receipt; history: Receipt[] }
const sessions = new Map<string, Session>();
function session(key: string): Session {
  let result = sessions.get(key);
  if (!result) {
    if (sessions.size >= 16) throw new Error('handoff_policy_draft_capacity');
    result = { history: [] }; sessions.set(key, result);
  }
  return result;
}
export function resetHandoffPolicyDraftsForTesting() { sessions.clear(); }

/** Namespaced project selection always uses its matching satellite catalog. */
export function RemoteHandoffProjectSettings({ projectId }: { projectId: string }) {
  const parsed = parseNamespacedId(projectId);
  const projects = useRemoteProjectStore(s => s.satelliteProjects);
  const satellites = useAnnexClientStore(s => s.satellites);
  const host = satellites.find(s => s.fingerprint === parsed?.satelliteId);
  const project = parsed && projects[parsed.satelliteId]?.find(p => p.id === projectId && p.satelliteId === parsed.satelliteId);
  if (!parsed || !host || !project) return <p role="alert">The selected host project is unavailable. Reconnect and select it again.</p>;
  return <SettingsPage title={`${project.displayName || project.name} on ${host.alias}`} description="Handoff settings apply to the registered project on this computer.">
    <SelectedHandoffPolicy key={`${host.fingerprint}:${host.connectionGeneration ?? 0}:${projectId}`} host={host.fingerprint} name={host.alias}
      projectId={parsed.agentId} cacheKey={`${host.fingerprint}:${parsed.agentId}`} />
  </SettingsPage>;
}

function SelectedHandoffPolicy({ host, name, projectId, cacheKey }: { host: string; name: string; projectId: string; cacheKey: string }) {
  const [, render] = useState(0);
  const [view, setView] = useState<HandoffPolicyView>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<ActionRun[]>();
  const [busy, setBusy] = useState(false);
  const lifetime = useRef({ active: true, request: Symbol() });
  const pending = useRef(false);
  const stored = useRef<Session | undefined>(undefined);
  if (!stored.current) { try { stored.current = session(cacheKey); } catch { /* telemetry-exempt: draft cap rendered below. */ } }
  const state = stored.current;
  function begin() {
    if (!state || pending.current || state.owner !== lifetime.current) return;
    const scope = lifetime.current, id = Symbol(); scope.request = id; pending.current = true; setBusy(true); setError('');
    return () => scope.active && lifetime.current === scope && scope.request === id && state.owner === scope;
  }
  async function read(fresh = false) {
    const current = begin(); if (!current || !state) return;
    try {
      const value = await window.clubhouse.annexClient.handoffPolicyRead(host, projectId);
      if (!current()) return;
      setView(value); setHistory(undefined);
      if (!state.draft) state.draft = { total: String(value.bounds.totalBytes / 1024 ** 2), perFile: String(value.bounds.perFileBytes / 1024 ** 2), paths: value.notSecretPaths.join('\n') };
      if (fresh) {
        if (state.receipt) state.history = [...state.history, state.receipt].slice(-16);
        state.receipt = undefined;
        setMessage('Current host policy read. Your draft is preserved. A separate Save or Confirm click starts a new intent.');
      }
      render(n => n + 1);
    } catch { if (current()) setError(`Could not read handoff settings on ${name}. The host may be offline or need an update.`); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  }
  useEffect(() => {
    const scope = { active: true, request: Symbol() };
    lifetime.current = scope; pending.current = false;
    if (state) state.owner = scope;
    if (!state?.receipt) void read();
    return () => { scope.active = false; };
  // This child is keyed by host generation and project. A retired lifetime is never reused.
  }, []);
  async function submit(change: HandoffPolicyChange) {
    if (!state || !view || state.receipt) return;
    try { change = parseHandoffPolicyChange(change); }
    catch { setError('Use valid transfer limits up to 16,384 MiB, or at most 100 unique exact relative paths.'); return; }
    const current = begin(); if (!current) return;
    const receipt: Receipt = { intent: view.intent, outcome: { state: 'unknown' } };
    state.receipt = receipt; render(n => n + 1);
    try {
      const outcome = await window.clubhouse.annexClient.handoffPolicySubmit(host, receipt.intent, change);
      if (!current() || state.receipt !== receipt) return;
      receipt.outcome = outcome; setView(undefined); render(n => n + 1);
    } catch {
      if (current() && state.receipt === receipt) { setView(undefined); setError('The save outcome is unknown. Your draft is retained. Check this operation; it will not be submitted again.'); }
    } finally { if (current() && state.receipt === receipt) { pending.current = false; setBusy(false); } }
  }
  async function status(receipt = state?.receipt) {
    if (!receipt || !state) return;
    const current = begin(); if (!current) return;
    const retained = () => state.receipt === receipt || state.history.includes(receipt);
    try {
      const result = await window.clubhouse.annexClient.handoffPolicyStatus(host, receipt.intent);
      if (current() && retained()) { receipt.outcome = result; render(n => n + 1); }
    } catch { if (current()) setError('The host could not confirm this operation. Your draft remains available.'); }
    finally { if (current() && retained()) { pending.current = false; setBusy(false); } }
  }
  async function showHistory() {
    if (!view) return;
    const current = begin(); if (!current) return;
    try {
      const rows = (await Promise.all(view.historyActionIds.map(id => window.clubhouse.annexClient.actionsHistory(host, id)))).flat();
      if (current()) setHistory(rows);
    } catch { if (current()) setError('Exception history could not be read from the selected host.'); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  }
  if (!state) return <p role="alert">The retained handoff draft limit is reached. Keep this app session open to recover existing drafts.</p>;
  const draft = state.draft;
  const update = (field: 'total' | 'perFile' | 'paths', value: string) => { if (draft) { draft[field] = value; render(n => n + 1); } };
  const disabled = busy || !view || !!state.receipt;
  const boundsChanged = !!view && !!draft && (Number(draft.total) * 1024 ** 2 !== view.bounds.totalBytes || Number(draft.perFile) * 1024 ** 2 !== view.bounds.perFileBytes);
  const pathsChanged = !!view && !!draft && JSON.stringify(draft.paths.split('\n').map(p => p.trim()).filter(Boolean).sort()) !== JSON.stringify([...view.notSecretPaths].sort());
  return <>
    <p className="text-sm">Changes apply to this project on {name}.</p>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {view && <div aria-label="Current host handoff policy">
      <p>Current limits on {name}: {view.bounds.totalBytes / 1024 ** 2} MiB total, {view.bounds.perFileBytes / 1024 ** 2} MiB per file, {view.bounds.maxFiles} files.</p>
      <p>Current confirmed non-secret paths:</p><pre>{view.notSecretPaths.join('\n') || 'None'}</pre>
    </div>}
    {draft && <>
      <SettingsSection title="Handoff transfer limits">
        <label>Total limit (MiB)<input aria-label="Remote handoff total MiB" className={settingsInput} type="number" min="1" max="16384" value={draft.total} disabled={busy} onChange={e => update('total', e.target.value)} /></label>
        <label>Per-file limit (MiB)<input aria-label="Remote handoff per-file MiB" className={settingsInput} type="number" min="1" max="16384" value={draft.perFile} disabled={busy} onChange={e => update('perFile', e.target.value)} /></label>
        <Button disabled={disabled || !boundsChanged} onClick={() => void submit({ kind: 'bounds', bounds: { totalBytes: Number(draft.total) * 1024 ** 2, perFileBytes: Number(draft.perFile) * 1024 ** 2, maxFiles: view!.bounds.maxFiles } })}>Save transfer limits on {name}</Button>
      </SettingsSection>
      <SettingsSection title="Handoff secret checks">
        <p>Confirm only exact paths you know contain no secrets. Confirmation and use are recorded in Action history on {name}. Clear the list to revoke all exceptions.</p>
        <label>Confirmed non-secret paths<textarea aria-label="Remote confirmed non-secret paths" className={settingsInput} maxLength={32 * 1024} value={draft.paths} disabled={busy} onChange={e => update('paths', e.target.value)} /></label>
        <Button disabled={disabled || !pathsChanged} onClick={() => void submit({ kind: 'not-secret', paths: draft.paths.split('\n').map(p => p.trim()).filter(Boolean) })}>Confirm non-secret paths on {name}</Button>
        <Button disabled={busy || !view?.historyActionIds.length} onClick={() => void showHistory()}>View exception history on {name}</Button>
      </SettingsSection>
    </>}
    {state.receipt && <div>
      <p role="status">Save outcome: {state.receipt.outcome.state}{state.receipt.outcome.state === 'refused' ? ` (${state.receipt.outcome.code})` : ''}. Fetching status never saves again.</p>
      <Button disabled={busy} onClick={() => void status()}>Check original save status</Button>
    </div>}
    <Button disabled={busy || state.receipt?.outcome.state === 'pending'} onClick={() => void read(true)}>{state.receipt ? 'Read current host policy for a new save' : 'Reload host policy'}</Button>
    {state.history.length > 0 && <ul aria-label="Prior handoff policy saves">{state.history.map(receipt => <li key={receipt.intent.id}>
      Save {receipt.intent.id}: {receipt.outcome.state}. <Button disabled={busy} onClick={() => void status(receipt)}>Check prior save {receipt.intent.id}</Button>
    </li>)}</ul>}
    {history && <ul>{history.map(run => <li key={run.id}>{run.reason}<pre>{run.steps.map(step => step.detail).join('\n')}</pre></li>)}</ul>}
  </>;
}
