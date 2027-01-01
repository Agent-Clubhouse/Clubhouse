import { useEffect, useRef, useState } from 'react';
import { sanitizeAnnexDeviceName } from '../../../shared/annex-device-name';
import type { ActionRun } from '../../../shared/actions';
import { parseHandoffPolicyChange, type HandoffPolicyChange, type HandoffPolicyIntent, type HandoffPolicyOutcome, type HandoffPolicyView } from '../../../shared/remote-handoff-policy';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore, parseNamespacedId } from '../../stores/remoteProjectStore';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { SettingsPage, SettingsSection, settingsInput } from './SettingsLayout';

interface Receipt { intent: HandoffPolicyIntent; outcome: HandoffPolicyOutcome }
interface Draft { total: string; perFile: string; paths: string }
type Baseline = Pick<HandoffPolicyView, 'bounds' | 'notSecretPaths'>;
interface Session {
  /** Names the project and computer in the limit notice, each stripped of control characters and cut to 200. */
  label: string;
  owner?: object;
  draft?: Draft;
  /** The host's policy as last read, which the draft is compared with. */
  baseline?: Baseline;
  receipt?: Receipt;
  history: Receipt[];
}

/**
 * Projects kept at once, in memory only, until the window reloads. A project
 * is here only while it has something to keep: an edited draft or any save
 * receipt. Nothing here is ever evicted to make room for another project.
 */
const MAX_KEPT_PROJECTS = 16;
/** Prior receipts kept per project. A settled one makes room; one whose outcome isn't known never does. */
const MAX_PRIOR_RECEIPTS = 16;
const sessions = new Map<string, Session>();

const MIB = 1024 ** 2;
const pathLines = (text: string) => text.split('\n').map(p => p.trim()).filter(Boolean);
const draftOf = ({ bounds, notSecretPaths }: Baseline): Draft => ({ total: String(bounds.totalBytes / MIB), perFile: String(bounds.perFileBytes / MIB), paths: notSecretPaths.join('\n') });
const boundsDiffer = (draft: Draft, { bounds }: Baseline) => Number(draft.total) * MIB !== bounds.totalBytes || Number(draft.perFile) * MIB !== bounds.perFileBytes;
const pathsDiffer = (draft: Draft, { notSecretPaths }: Baseline) => JSON.stringify(pathLines(draft.paths).sort()) !== JSON.stringify([...notSecretPaths].sort());
const isEdited = ({ draft, baseline }: Session) => !!draft && !!baseline && (boundsDiffer(draft, baseline) || pathsDiffer(draft, baseline));
const hasReceipts = (state: Session) => !!state.receipt || state.history.length > 0;
const isSettled = ({ outcome }: Receipt) => outcome.state === 'completed' || outcome.state === 'refused';

/**
 * Keep the session while it has something to keep, and let it go once it
 * doesn't. Returns the session to use: this one, another view's session already
 * kept for the project, or none when every place is taken.
 */
function settle(key: string, state: Session): Session | undefined {
  if (!isEdited(state) && !hasReceipts(state)) {
    if (sessions.get(key) === state) sessions.delete(key);
    return state;
  }
  if (!sessions.has(key) && sessions.size < MAX_KEPT_PROJECTS) sessions.set(key, state);
  return sessions.get(key);
}

/** The prior receipts with one more, or none when that would drop a save whose outcome isn't known. */
function withPrior(history: Receipt[], receipt: Receipt): Receipt[] | undefined {
  const next = [...history, receipt];
  if (next.length <= MAX_PRIOR_RECEIPTS) return next;
  const settled = next.findIndex(isSettled);
  return settled < 0 ? undefined : next.filter((_, index) => index !== settled);
}

function whatIsKept(state: Session): string {
  if (!hasReceipts(state)) return 'unsaved changes';
  return [...state.history, ...(state.receipt ? [state.receipt] : [])].every(isSettled) ? 'save record' : 'save with no known outcome';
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
  const title = `${project.displayName || project.name} on ${host.alias}`;
  const label = `${sanitizeAnnexDeviceName(project.displayName || project.name).trim() || 'Unnamed project'} on ${sanitizeAnnexDeviceName(host.alias).trim() || 'an unnamed computer'}`;
  return <SettingsPage title={title} description="Handoff settings apply to the registered project on this computer.">
    <SelectedHandoffPolicy key={`${host.fingerprint}:${host.connectionGeneration ?? 0}:${projectId}`} host={host.fingerprint} name={host.alias} label={label}
      projectId={parsed.agentId} cacheKey={`${host.fingerprint}:${parsed.agentId}`} />
  </SettingsPage>;
}

function SelectedHandoffPolicy({ host, name, label, projectId, cacheKey }: { host: string; name: string; label: string; projectId: string; cacheKey: string }) {
  const [, render] = useState(0);
  const [view, setView] = useState<HandoffPolicyView>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<ActionRun[]>();
  const [busy, setBusy] = useState(false);
  const lifetime = useRef({ active: true, request: Symbol() });
  const pending = useRef(false);
  const stored = useRef<Session | undefined>(undefined);
  // A project with nothing to keep lives only in this view; settle() keeps it from the first edit.
  if (!stored.current) stored.current = sessions.get(cacheKey) ?? { label, history: [] };
  const state = stored.current;
  function begin() {
    if (pending.current || state.owner !== lifetime.current) return;
    const scope = lifetime.current, id = Symbol(); scope.request = id; pending.current = true; setBusy(true); setError('');
    return () => scope.active && lifetime.current === scope && scope.request === id && state.owner === scope;
  }
  async function read(fresh = false) {
    if (fresh && state.receipt && !withPrior(state.history, state.receipt)) {
      setError(`This project already has ${MAX_PRIOR_RECEIPTS} prior saves with no known outcome, the most Clubhouse keeps. Check a prior save below before starting a new one.`);
      return;
    }
    const current = begin(); if (!current) return;
    try {
      const value = await window.clubhouse.annexClient.handoffPolicyRead(host, projectId);
      if (!current()) return;
      setView(value); setHistory(undefined);
      // An untouched draft follows the host. Left behind, it would look like an edit that undoes the host's change.
      if (!state.draft || !isEdited(state)) state.draft = draftOf(value);
      state.baseline = { bounds: value.bounds, notSecretPaths: value.notSecretPaths };
      if (fresh) {
        if (state.receipt) state.history = withPrior(state.history, state.receipt) ?? state.history;
        state.receipt = undefined;
        setMessage(`Current host policy read. ${isEdited(state) ? 'Your draft is preserved. ' : ''}A separate Save or Confirm click starts a new intent.`);
      }
      settle(cacheKey, state);
      render(n => n + 1);
    } catch { /* telemetry-exempt: the host read failure is shown as an error on the page. */ if (current()) setError(`Could not read handoff settings on ${name}. The host may be offline or need an update.`); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  }
  useEffect(() => {
    const scope = { active: true, request: Symbol() };
    lifetime.current = scope; pending.current = false;
    state.owner = scope; state.label = label;
    if (!state.receipt) void read();
    return () => { scope.active = false; };
  // This child is keyed by host generation and project. A retired lifetime is never reused.
  }, []);
  async function submit(change: HandoffPolicyChange) {
    if (!view || state.receipt) return;
    try { change = parseHandoffPolicyChange(change); }
    catch { /* telemetry-exempt: invalid input is validation, not a failure; the message is shown inline. */ setError('Use valid transfer limits up to 16,384 MiB, or at most 100 unique exact relative paths.'); return; }
    // Nothing is sent unless its receipt will be kept.
    if (settle(cacheKey, state) !== state) { render(n => n + 1); return; }
    const current = begin(); if (!current) return;
    const receipt: Receipt = { intent: view.intent, outcome: { state: 'unknown' } };
    state.receipt = receipt; render(n => n + 1);
    try {
      const outcome = await window.clubhouse.annexClient.handoffPolicySubmit(host, receipt.intent, change);
      if (!current() || state.receipt !== receipt) return;
      receipt.outcome = outcome; setView(undefined); render(n => n + 1);
    } catch {
      // telemetry-exempt: the unconfirmed save outcome is shown and retained for a status check.
      if (current() && state.receipt === receipt) { setView(undefined); setError('The save outcome is unknown. Your draft is retained. Check this operation; it will not be submitted again.'); }
    } finally { if (current() && state.receipt === receipt) { pending.current = false; setBusy(false); } }
  }
  async function status(receipt = state.receipt) {
    if (!receipt) return;
    const current = begin(); if (!current) return;
    const retained = () => state.receipt === receipt || state.history.includes(receipt);
    try {
      const result = await window.clubhouse.annexClient.handoffPolicyStatus(host, receipt.intent);
      if (current() && retained()) { receipt.outcome = result; render(n => n + 1); }
    } catch { /* telemetry-exempt: the unconfirmed status is shown; the draft stays available. */ if (current()) setError('The host could not confirm this operation. Your draft remains available.'); }
    finally { if (current() && retained()) { pending.current = false; setBusy(false); } }
  }
  async function showHistory() {
    if (!view) return;
    const current = begin(); if (!current) return;
    try {
      const rows = (await Promise.all(view.historyActionIds.map(id => window.clubhouse.annexClient.actionsHistory(host, id)))).flat();
      if (current()) setHistory(rows);
    } catch { /* telemetry-exempt: the host history read failure is shown as an error on the page. */ if (current()) setError('Exception history could not be read from the selected host.'); }
    finally { if (current()) { pending.current = false; setBusy(false); } }
  }
  const draft = state.draft;
  const full = !sessions.has(cacheKey) && sessions.size >= MAX_KEPT_PROJECTS;
  function changeDraft(next: Draft) {
    const previous = state.draft;
    state.draft = next;
    const kept = settle(cacheKey, state);
    if (kept !== state) state.draft = previous;
    if (kept && kept !== state) {
      stored.current = kept; kept.owner = lifetime.current;
      setMessage('This project already has unsaved changes or a save from another view. They are shown here now.');
    }
    render(n => n + 1);
  }
  const update = (field: keyof Draft, value: string) => { if (draft) changeDraft({ ...draft, [field]: value }); };
  const disabled = busy || !view || !!state.receipt;
  const boundsChanged = !!view && !!draft && boundsDiffer(draft, view);
  const pathsChanged = !!view && !!draft && pathsDiffer(draft, view);
  return <>
    <p className={textRole.body}>Changes apply to this project on {name}.</p>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {full && <div role="alert" className={`my-3 rounded-md border border-surface-1 p-3 ${textRole.control}`}>
      <p>You can read this project's settings, but not change them yet. Clubhouse is keeping unsaved changes or saves for {MAX_KEPT_PROJECTS} other projects, the most it keeps at once:</p>
      <ul aria-label="Projects with kept handoff changes" className="my-2 list-disc pl-5">{[...sessions].map(([key, kept]) => <li key={key}>{kept.label}: {whatIsKept(kept)}</li>)}</ul>
      <p>To free a place, open a project listed with unsaved changes and select Discard unsaved changes. Projects with a save keep their place until Clubhouse restarts. Restarting forgets everything listed here, so first check any save with no known outcome.</p>
    </div>}
    {view && <div aria-label="Current host handoff policy">
      <p>Current limits on {name}: {view.bounds.totalBytes / MIB} MiB total, {view.bounds.perFileBytes / MIB} MiB per file, {view.bounds.maxFiles} files.</p>
      <p>Current confirmed non-secret paths:</p><pre>{view.notSecretPaths.join('\n') || 'None'}</pre>
    </div>}
    {draft && <>
      <SettingsSection title="Handoff transfer limits">
        <label>Total limit (MiB)<input aria-label="Remote handoff total MiB" className={settingsInput} type="number" min="1" max="16384" value={draft.total} disabled={busy || full} onChange={e => update('total', e.target.value)} /></label>
        <label>Per-file limit (MiB)<input aria-label="Remote handoff per-file MiB" className={settingsInput} type="number" min="1" max="16384" value={draft.perFile} disabled={busy || full} onChange={e => update('perFile', e.target.value)} /></label>
        <Button disabled={disabled || !boundsChanged} onClick={() => void submit({ kind: 'bounds', bounds: { totalBytes: Number(draft.total) * MIB, perFileBytes: Number(draft.perFile) * MIB, maxFiles: view!.bounds.maxFiles } })}>Save transfer limits on {name}</Button>
      </SettingsSection>
      <SettingsSection title="Handoff secret checks">
        <p>Confirm only exact paths you know contain no secrets. Confirmation and use are recorded in Action history on {name}. Clear the list to revoke all exceptions.</p>
        <label>Confirmed non-secret paths<textarea aria-label="Remote confirmed non-secret paths" className={settingsInput} maxLength={32 * 1024} value={draft.paths} disabled={busy || full} onChange={e => update('paths', e.target.value)} /></label>
        <Button disabled={disabled || !pathsChanged} onClick={() => void submit({ kind: 'not-secret', paths: pathLines(draft.paths) })}>Confirm non-secret paths on {name}</Button>
        <Button disabled={busy || !view?.historyActionIds.length} onClick={() => void showHistory()}>View exception history on {name}</Button>
      </SettingsSection>
      {state.baseline && isEdited(state) && !hasReceipts(state) && <Button disabled={busy} onClick={() => { if (state.baseline) changeDraft(draftOf(state.baseline)); }}>Discard unsaved changes</Button>}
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
