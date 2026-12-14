import { RemoteProjectMaintenance } from './RemoteProjectMaintenance';
import { AGENT_COLORS } from '../../../shared/name-generator';
import React, { useEffect, useState } from 'react';
import { REMOTE_PROJECT_ICON_MAX_BYTES, type ProjectManagementOperation, type ProjectManagementResult, type RemoteProjectSettings } from '../../../shared/remote-project-management';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { Tooltip } from '../../components/Tooltip';
import { settingsInput, settingsLabel } from '../settings/SettingsLayout';

type Computer = { id: string; alias: string };
export function RemoteProjectDialog({ mode, computers, initialMachine, projectId, onDismiss }: {
  mode: 'add' | 'close' | 'settings'; computers: Computer[]; initialMachine?: string; projectId?: string; onDismiss: () => void;
}) {
  const [machine, setMachine] = useState(initialMachine ?? computers[0]?.id ?? '');
  const [result, setResult] = useState<ProjectManagementResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(mode === 'add');
  const [refresh, setRefresh] = useState(0);
  const [settings, setSettings] = useState<RemoteProjectSettings | null>(null);
  const [orchestrators, setOrchestrators] = useState<Array<{ id: string; name: string }>>([]);
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [color, setColor] = useState('indigo');
  const [orchestrator, setOrchestrator] = useState('');
  const [icon, setIcon] = useState<string | null | undefined>();
  const [force, setForce] = useState(false);
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [submitted, setSubmitted] = useState<{ operation: ProjectManagementOperation; input: Record<string, unknown> } | null>(null);
  const computer = computers.find(c => c.id === machine)?.alias ?? machine;
  useEffect(() => {
    let current = true;
    setResult(null); setSubmitted(null); setLoaded(mode === 'add'); setSettings(null); setOperationId(crypto.randomUUID());
    if (mode === 'add') return;
    setBusy(true);
    window.clubhouse.annexClient.projectManagement(machine, mode === 'close' ? 'preview' : 'settings', { projectId }).then(value => {
      if (!current) return;
      setResult(value); setLoaded(value.status === 'completed');
      // A host answer to this read settles the earlier unconfirmed request; a failed read keeps the hold.
      if (value.status === 'completed' || value.status === 'refused') setUnconfirmed(false);
      setSettings(value.project ?? null); setOrchestrators(value.orchestrators ?? []);
      if (value.project) { setName(value.project.displayName || value.project.name); setColor(value.project.color || 'indigo'); setOrchestrator(value.project.orchestrator || ''); }
    }).catch(() => { if (current) setResult({ status: 'indeterminate', computer, message: `Could not read projects on ${computer}. Reconnect and try again.` }); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [machine, mode, projectId, computer, refresh]);
  const pending = result?.status === 'needs_approval' || result?.status === 'queued';
  const completed = result?.status === 'completed' && !!submitted;
  const unavailable = result?.status === 'unavailable';
  const locked = busy || pending || completed || unconfirmed;
  const build = (id: string) => ({
      operation: (mode === 'settings' ? 'update' : mode) as ProjectManagementOperation,
      input: { operationId: id, ...(projectId && { projectId }), ...(mode === 'add' ? { path, ...(name.trim() && { displayName: name.trim() }) } : mode === 'close' ? { force } : { ...(name !== (settings?.displayName || settings?.name || '') && { displayName: name }), ...(color !== (settings?.color || 'indigo') && { color }), ...(orchestrator !== (settings?.orchestrator || '') && { orchestrator: orchestrator || null }), ...(icon !== undefined && icon !== settings?.icon && !(icon === null && !settings?.icon) && { icon }) }) },
  });
  const send = async (retry = false) => {
    if (unconfirmed) return;
    let command = retry && submitted ? submitted : build(operationId);
    // One id names one request: never send different input under an id that was already sent.
    if (!(retry && submitted) && submitted?.input.operationId === operationId && JSON.stringify(submitted.input) !== JSON.stringify(command.input)) {
      const fresh = crypto.randomUUID(); setOperationId(fresh); command = build(fresh);
    }
    setSubmitted(command); setBusy(true);
    try {
      const value = await window.clubhouse.annexClient.projectManagement(machine, command.operation, command.input); setResult(value);
      if (value.status === 'indeterminate') setUnconfirmed(true);
      else if (value.status !== 'needs_approval' && value.status !== 'queued' && value.status !== 'completed') setOperationId(crypto.randomUUID());
    }
    catch {
      // telemetry-exempt: add, update and close share this catch, which cannot tell whether the host applied the request; the dialog shows "No confirmed result".
      setUnconfirmed(true);
      setResult({ status: 'indeterminate', computer, message: mode === 'add' ? `No confirmed result from ${computer}. Check its project list, then start a new request.` : `No confirmed result from ${computer}. Check its projects before sending again.` });
    }
    finally { setBusy(false); }
  };
  // Unsent edits: anything the next request would carry beyond its ids. Ask before Esc, backdrop, X or Done drops them.
  const edited = mode === 'add' ? !!path.trim() || !!name.trim() : mode === 'close' ? force : Object.keys(build(operationId).input).some(k => k !== 'operationId' && k !== 'projectId');
  const dirty = edited && !locked && !(submitted && result?.status !== 'refused');
  const field = `w-full ${settingsInput}`;
  const title = `${mode === 'add' ? 'Add project' : mode === 'close' ? 'Close project' : 'Project settings'} on ${computer}`;
  return <Modal
    open
    onClose={onDismiss}
    busy={busy}
    dirty={dirty}
    title={title}
    width="w-full max-w-xl"
    footer={dismiss => <>
      {!loaded && !busy && !unavailable && !unconfirmed && <Button kind="ghost" onClick={() => setRefresh(v => v + 1)}>Try again</Button>}
      {unconfirmed && !busy && (mode === 'add'
        ? <Button kind="ghost" onClick={() => { setUnconfirmed(false); setSubmitted(null); setResult(null); setOperationId(crypto.randomUUID()); }}>Start a new request</Button>
        : <Button kind="ghost" onClick={() => setRefresh(v => v + 1)}>Check {computer}</Button>)}
      <Button kind="ghost" disabled={busy} onClick={dismiss}>Done</Button>
      {!completed && !unavailable && <Button kind={mode === 'close' ? 'danger-solid' : 'primary'} disabled={busy || unconfirmed || !machine || (mode === 'add' && !path.trim()) || !loaded} onClick={() => void send(pending)}>{pending ? 'Retry after approval' : mode === 'settings' ? 'Save settings' : mode === 'add' ? 'Add project' : 'Close project'}</Button>}
    </>}
  >
    <div className="space-y-4 text-sm text-ctp-text">
      {mode === 'add' && <>
        <label className="block"><span className={settingsLabel}>Computer</span><select aria-label="Computer" className={field} disabled={locked} value={machine} onChange={e => setMachine(e.target.value)}>{computers.map(c => <option key={c.id} value={c.id}>{c.alias}</option>)}</select></label>
        <label className="block"><span className={settingsLabel}>Absolute folder path on {computer}</span><input aria-label="Absolute folder path" className={field} value={path} onChange={e => setPath(e.target.value)} disabled={locked} /></label>
      </>}
      {mode !== 'close' && <label className="block"><span className={settingsLabel}>Name</span><input aria-label="Name" className={field} maxLength={200} value={name} onChange={e => setName(e.target.value)} disabled={locked} /></label>}
      {mode === 'settings' && settings && <>
        <p className="text-sm break-all">{settings.path}</p>
        <div>
          <p className={settingsLabel}>Color</p>
          <div className="flex items-center gap-2.5" role="group" aria-label="Project color">{AGENT_COLORS.map(c => {
            const selected = color === c.id;
            return <Tooltip key={c.id} content={c.label}><button type="button" aria-label={c.label} aria-pressed={selected} disabled={locked} onClick={() => setColor(c.id)} className={`w-[18px] h-[18px] rounded-full cursor-pointer focus-ring ${selected ? 'outline outline-2 outline-ctp-text outline-offset-2' : ''}`} style={{ backgroundColor: c.hex }} /></Tooltip>;
          })}</div>
        </div>
        <label className="block"><span className={settingsLabel}>CLI</span><select aria-label="CLI" className={field} value={orchestrator} onChange={e => setOrchestrator(e.target.value)} disabled={locked}><option value="">Default</option>{orchestrators.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
        <label className="block"><span className={settingsLabel}>Icon</span><input type="file" aria-label="Icon" accept="image/png,image/jpeg,image/webp" disabled={locked} onChange={e => { const file = e.target.files?.[0]; if (!file) return; if (file.size > REMOTE_PROJECT_ICON_MAX_BYTES) { setResult({ status: 'refused', computer, message: 'Choose an image up to 700 KiB.' }); return; } const reader = new FileReader(); reader.onload = () => setIcon(String(reader.result)); reader.readAsDataURL(file); }} /></label>
        <Button kind="quiet" onClick={() => setIcon(null)} disabled={locked}>Remove icon</Button>
      </>}
      {mode === 'settings' && settings && <RemoteProjectMaintenance machine={machine} projectId={settings.id} computer={computer} disabled={locked} onResetDone={onDismiss} />}
      {mode === 'close' && <><p>Closes the registration on {computer}. Files and agents stay untouched; re-adding the folder restores settings and icon.</p>{result?.preview !== undefined && <pre className="text-xs whitespace-pre-wrap max-h-56 overflow-auto bg-surface-0 p-2">{JSON.stringify(result.preview, null, 2)}</pre>}<label className="flex gap-2"><input type="checkbox" checked={force} onChange={e => setForce(e.target.checked)} disabled={locked} />Request approval to close despite work at risk</label></>}
      {busy && <p role="status">Waiting for {computer}…</p>}
      {result?.message && <p role="status">{result.message}</p>}
      {result?.status === 'needs_approval' && <p>Waiting for a human answer in Needs you. After approval, retry the same request.</p>}
      {completed && <p role="status">Completed on {result.computer}.</p>}
    </div>
  </Modal>;
}
