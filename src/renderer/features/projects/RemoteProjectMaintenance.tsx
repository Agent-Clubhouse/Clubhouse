import { useEffect, useState } from 'react';
import type { RemoteProjectDefaults, RemoteProjectResetPreview } from '../../../shared/remote-project-management';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { settingsInput } from '../settings/SettingsLayout';
import { useProjectRequest } from './useProjectRequest';

export function RemoteProjectMaintenance({ machine, projectId, computer, disabled, onResetDone }: {
  machine: string; projectId: string; computer: string; disabled: boolean; onResetDone: () => void;
}) {
  const [mode, setMode] = useState<'defaults' | 'reset' | null>(null);
  return <>
    <div className="flex gap-3"><Button disabled={disabled} onClick={() => setMode('defaults')}>Project defaults…</Button><Button disabled={disabled} kind="danger" onClick={() => setMode('reset')}>Reset project…</Button></div>
    {mode && <MaintenanceDialog machine={machine} projectId={projectId} computer={computer} mode={mode} onDismiss={reset => { setMode(null); if (reset) onResetDone(); }} />}
  </>;
}

function MaintenanceDialog({ machine, projectId, computer, mode, onDismiss }: {
  machine: string; projectId: string; computer: string; mode: 'defaults' | 'reset'; onDismiss: (reset: boolean) => void;
}) {
  const [defaults, setDefaults] = useState<RemoteProjectDefaults | null>(null);
  const [reset, setReset] = useState<RemoteProjectResetPreview | null>(null);
  const [provider, setProvider] = useState('');
  const [prefix, setPrefix] = useState('');
  const [autoOff, setAutoOff] = useState(false);
  const [mcps, setMcps] = useState<string[]>([]);
  const [removeWrapper, setRemoveWrapper] = useState(false);
  const [acknowledge, setAcknowledge] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const { result, busy, unconfirmed, pending, completed: done, startOver, read, send } = useProjectRequest(machine, computer, true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    startOver(); setConfirmation('');
    // Drop the previous read first so a failed reload cannot leave an old preview, digest or defaults to act on.
    setReset(null); setDefaults(null);
    return read(mode === 'reset' ? 'reset-preview' : 'defaults', projectId, `Could not read ${mode} on ${computer}.`, value => {
      setReset(value.reset ?? null); setDefaults(value.defaults ?? null);
      if (value.defaults) {
        setProvider(value.defaults.agentDefaults.sourceControlProvider ?? ''); setPrefix(value.defaults.agentDefaults.commandPrefix ?? '');
        setAutoOff(value.defaults.agentDefaults.helperAuto === 'off'); setMcps(value.defaults.defaultMcps); setRemoveWrapper(false); setAcknowledge(false);
      }
    });
  }, [machine, projectId, mode, computer, refresh]);
  const patch: Record<string, unknown> = {};
  if (defaults) {
    const agentDefaults: Record<string, unknown> = {};
    if (provider !== (defaults.agentDefaults.sourceControlProvider ?? '')) agentDefaults.sourceControlProvider = provider || null;
    if (prefix !== (defaults.agentDefaults.commandPrefix ?? '')) agentDefaults.commandPrefix = prefix.trim() || null;
    if (autoOff !== (defaults.agentDefaults.helperAuto === 'off')) agentDefaults.helperAuto = autoOff ? 'off' : null;
    if (Object.keys(agentDefaults).length) patch.agentDefaults = agentDefaults;
    if (JSON.stringify([...mcps].sort()) !== JSON.stringify([...defaults.defaultMcps].sort())) patch.defaultMcps = mcps;
    if (acknowledge) patch.acknowledgeCatalog = true;
    if (removeWrapper) { for (const key of Object.keys(patch)) delete patch[key]; patch.removeWrapper = true; }
  }
  const apply = () => send((id) => ({
    operation: mode === 'reset' ? 'reset' : 'save-defaults',
    input: { projectId, operationId: id, ...(mode === 'reset' ? { confirmName: confirmation, expectedDigest: reset?.digest } : { patch }) },
  }), `No confirmed result from ${computer}. Reload ${mode === 'reset' ? 'the preview' : 'the defaults'} to check before sending again.`);
  const locked = busy || pending || done || unconfirmed;
  const inputClass = `w-full ${settingsInput}`;
  return <Modal open busy={busy} dirty={!pending && !done && (mode === 'reset' ? !!confirmation : Object.keys(patch).length > 0)} onClose={() => onDismiss(done && mode === 'reset')} title={`${mode === 'reset' ? 'Reset project' : 'Project defaults'} on ${computer}`} width="w-[600px]" footer={dismiss => <><Button kind="ghost" disabled={busy} onClick={dismiss}>Done</Button>{!done && <Button kind={mode === 'reset' ? 'danger-solid' : 'primary'} disabled={busy || unconfirmed || result?.status === 'unavailable' || (mode === 'reset' ? !reset || confirmation !== reset.projectName : !defaults || Object.keys(patch).length === 0)} onClick={() => void apply()}>{pending ? 'Retry after approval' : mode === 'reset' ? 'Delete .clubhouse/ and close' : 'Save changed defaults'}</Button>}</>}>
    <div className="space-y-4 text-sm">
      {busy && <p role="status">Waiting for {computer}…</p>}
      {mode === 'reset' && reset && <><p>{reset.effects}</p><p>Project: {reset.projectName} on {computer}</p><ul className="max-h-48 overflow-auto font-mono text-xs">{reset.files.map(file => <li key={file}>{file}</li>)}</ul>{reset.truncated && <p>Showing {reset.files.length} of {reset.totalFiles} files. The review covers the full directory.</p>}<label className="block">Type {reset.projectName} to confirm<input aria-label="Project name confirmation" className={inputClass} value={confirmation} disabled={locked} onChange={event => setConfirmation(event.target.value)} /></label></>}
      {mode === 'defaults' && defaults && <>
        <p>Environment defaults apply to this project on {computer}. Agent templates are preserved.</p>
        <label className="block">Source control provider<select aria-label="Source control provider" className={inputClass} value={provider} onChange={event => setProvider(event.target.value)} disabled={locked}><option value="">Default</option><option value="github">GitHub</option><option value="azure-devops">Azure DevOps</option></select></label>
        <label className="block">Command prefix<input aria-label="Command prefix" className={inputClass} value={prefix} onChange={event => setPrefix(event.target.value)} disabled={locked} /></label>
        <label className="flex items-center gap-2"><Toggle checked={autoOff} disabled={locked} onChange={setAutoOff} aria-label="Stop automatic helper selection in this project" /><span>Stop automatic helper selection in this project</span></label>
        {defaults.wrapper ? <><p>Launch wrapper: {defaults.wrapper.binary}</p>{defaults.wrapper.refreshCommandId && <p>Refresh the plugin catalog from project settings on {computer}.</p>}<fieldset disabled={locked || removeWrapper}><legend>Default MCP servers</legend>{[...new Set([...defaults.catalog.map(item => item.id), ...defaults.defaultMcps])].map(id => <label key={id} className="flex gap-2"><input type="checkbox" checked={mcps.includes(id)} onChange={event => setMcps(current => event.target.checked ? [...current, id] : current.filter(value => value !== id))} />{defaults.catalog.find(item => item.id === id)?.name ?? `${id} (not in current catalog)`}</label>)}</fieldset><label className="flex gap-2"><input type="checkbox" checked={acknowledge} disabled={locked || removeWrapper} onChange={event => setAcknowledge(event.target.checked)} />Acknowledge the current MCP catalog</label><label className="flex gap-2"><input type="checkbox" checked={removeWrapper} disabled={locked} onChange={event => setRemoveWrapper(event.target.checked)} />Remove launch wrapper, catalog and default MCP selections</label></> : <p>No launch wrapper configured.</p>}
      </>}
      {result?.message && <p role="status">{result.message}</p>}
      {pending && <p>Waiting for the host's human review. Retry this same request only after approval.</p>}
      {done && <p role="status">Completed on {result.computer}.</p>}
      {!busy && !pending && !done && <Button kind="ghost" onClick={() => setRefresh(value => value + 1)}>Reload {mode === 'reset' ? 'preview' : 'defaults'}</Button>}
    </div>
  </Modal>;
}
