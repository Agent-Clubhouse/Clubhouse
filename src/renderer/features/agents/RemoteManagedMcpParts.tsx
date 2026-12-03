import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { inputClass } from './agentSettingsUi';
import { ManagedMcpEditor, parseArgs, parseEnvVars } from '../managed/ManagedMcpEditor';
import { impactTitle } from '../managed/ImpactDialog';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';
import { CLUBHOUSE_MCP_PART_ID, CLUBHOUSE_PART_ALWAYS_ON } from '../../../shared/managed-agents-types';
import type { ManagedPartTarget, ManagedPartAction } from '../../../shared/remote-managed-parts';
import { isManagedMcpView, isLocalManagedMcpAdmission, isManagedMcpDraft, cleanedManagedMcpDraft,
  type ManagedMcpView, type ManagedMcpDraft, type LocalManagedMcpView, type LocalManagedMcpChange, type ManagedMcpAdmission, type ManagedMcpReceipt } from '../../../shared/remote-managed-mcps';
const empty: ManagedMcpDraft = { name: '', description: '', content: { serverKey: '', transport: 'stdio', command: '', args: [], envVars: [] } };
const fields = (view: ManagedMcpView) => view.part ? { name: view.part.name, description: view.part.description, content: view.part.content } : empty;
/** Pure draft state; only the owning human click starts review/submit. */
export function RemoteMcpDraft({ source, scopeId, active, busy, onDirty, onAction }: {
  source: ManagedMcpView; scopeId: string; active: boolean; busy: boolean; onDirty(value: boolean): void;
  onAction(action: ManagedPartAction, draft?: ManagedMcpDraft): void;
}) {
  const identity = JSON.stringify([scopeId, source.revision, active]), owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const original = fields(source), initial = { value: original, argsText: (original.content.args ?? []).join('\n'), envText: (original.content.envVars ?? []).join(', ') };
  const [draft, setDraft] = useState<{ token: symbol; data: typeof initial }>(), [impact, setImpact] = useState(false);
  const data = draft?.token === token ? draft.data : initial;
  const parsed = (entry: typeof data): ManagedMcpDraft => ({ ...entry.value, content: { ...entry.value.content, ...(entry.value.content.transport === 'stdio' && entry.argsText !== initial.argsText && { args: parseArgs(entry.argsText) }), ...(entry.envText !== initial.envText && { envVars: parseEnvVars(entry.envText) }) } });
  const value = parsed(data);
  const dirty = JSON.stringify(cleanedManagedMcpDraft(value)) !== JSON.stringify(cleanedManagedMcpDraft(original)), disabled = !active || busy;
  const readonly = disabled || !!source.part?.builtin;
  const valid = !!value.name.trim() && isManagedMcpDraft(value) && !!value.content.serverKey.trim() && !!(value.content.transport === 'stdio' ? value.content.command?.trim() : value.content.url?.trim());
  useLayoutEffect(() => { setDraft(undefined); setImpact(false); onDirty(false); return () => onDirty(false); }, [token]);
  const edit = (next: typeof data) => { if (!readonly && owner.current.token === token) { setDraft({ token, data: next }); onDirty(JSON.stringify(cleanedManagedMcpDraft(parsed(next))) !== JSON.stringify(cleanedManagedMcpDraft(original))); } };
  const save = () => { if (readonly || !valid || !dirty || owner.current.token !== token) return;
    if (source.part && source.consumers.length + source.templates.length > 1) setImpact(true); else onAction(source.part ? 'update' : 'create', value);
  };
  return <div className="space-y-3" data-testid="remote-mcp-draft">
    <label className="block">Name<input aria-label="MCP name" className={inputClass} value={value.name} disabled={readonly} onChange={e => edit({ ...data, value: { ...data.value, name: e.target.value } })} /></label>
    <label className="block">Description<input aria-label="MCP description" className={inputClass} value={value.description} disabled={readonly} onChange={e => edit({ ...data, value: { ...data.value, description: e.target.value } })} /></label>
    <ManagedMcpEditor value={{ kind: 'mcp', ...data.value.content }} argsText={data.argsText} envText={data.envText} disabled={readonly}
      onChange={next => { const { kind: _kind, ...content } = next; edit({ ...data, value: { ...data.value, content } }); }}
      onArgsText={argsText => edit({ ...data, argsText })} onEnvText={envText => edit({ ...data, envText })} />
    {source.part?.id === CLUBHOUSE_MCP_PART_ID && <p>{CLUBHOUSE_PART_ALWAYS_ON}</p>}
    <div className="flex gap-2">
      {!source.part?.builtin && <Button disabled={readonly || !dirty || !valid} onClick={save}>{source.part ? 'Save MCP server' : 'Create MCP server'}</Button>}
      <Button kind="quiet" disabled={disabled || !dirty} onClick={() => { if (owner.current.token === token) { setDraft(undefined); onDirty(false); } }}>Discard MCP draft</Button>
      {source.part && source.part.id !== CLUBHOUSE_MCP_PART_ID && <Button kind="quiet" disabled={disabled || dirty} onClick={() => { if (!disabled && !dirty && owner.current.token === token) onAction('fork'); }}>Make an agent copy</Button>}
      {source.part?.forkedFrom && <Button kind="quiet" disabled={disabled || dirty} onClick={() => { if (!disabled && !dirty && owner.current.token === token) onAction('back_to_shared'); }}>Back to shared MCP</Button>}
    </div>
    <Modal open={impact && !disabled} onClose={() => setImpact(false)} title={impactTitle(value.name, source.consumers.length, source.templates.length)} testId="remote-mcp-impact"
      footer={<><Button kind="quiet" onClick={() => setImpact(false)}>Cancel</Button><Button onClick={() => { if (!readonly && valid && owner.current.token === token) { setImpact(false); onAction('update', value); } }}>Save shared MCP server</Button></>}>
      <p>These agents and templates use this shared MCP server. Changes apply at the next start.</p>
      <ul>{source.consumers.map((c, index) => <li key={index}>{c.name} · {c.project} · {c.running ? 'Running' : 'Sleeping'}</li>)}</ul><ul>{source.templates.map((name, index) => <li key={index}>{name}</li>)}</ul>
    </Modal>
  </div>;
}
export interface ManagedMcpsPort {
  read(host: string, target: ManagedPartTarget): Promise<LocalManagedMcpView>;
  review(host: string, change: LocalManagedMcpChange): Promise<ManagedMcpAdmission>;
  submit(host: string, target: ManagedPartTarget, admission: { operation: string; admission: string }): Promise<ManagedMcpReceipt>;
  status(host: string, target: ManagedPartTarget, operation: string): Promise<ManagedMcpReceipt>;
}
const port: ManagedMcpsPort = {
  read: (host, target) => window.clubhouse.annexClient.managedMcpsRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.managedMcpsReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.managedMcpsSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.managedMcpsOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
interface Intent { operation: string; action: ManagedPartAction; expected: ManagedMcpDraft; receipt?: ManagedMcpReceipt }
/** Private selected-host state only. Each admission is submitted once; uncertainty exposes original-ID GET only. */
export function ManagedMcpField({ host, target, generation, connected, disabled, current, onDirty, onBusy, onSaved, api = port }: {
  host: string; target: ManagedPartTarget; generation: string; connected: boolean; disabled: boolean; current(): boolean;
  onDirty(value: boolean): void; onBusy(value: boolean): void; onSaved(action: ManagedPartAction, id: string): void; api?: ManagedMcpsPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, target.partId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (t: symbol) => mounted.current && owner.current.token === t && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalManagedMcpView; serial: number }>>(), [intent, setIntent] = useState<Owned<Intent>>();
  const [busyToken, setBusyToken] = useState<symbol>(), [blocked, setBlocked] = useState<symbol>(), [failed, setFailed] = useState<symbol>();
  const [dirty, setDirty] = useState(false), [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const recordedCopy = original?.receipt?.applied === true && !original.receipt.result?.complete && !!original.receipt.result?.partId && (original.action === 'create' || original.action === 'fork');
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const checkedRead = async (selection: ManagedPartTarget) => {
    const next = await api.read(host, selection), { readProof, ...view } = next;
    if (!isManagedMcpView(view, selection) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
    return next;
  };
  const load = async (t: symbol) => {
    try { const next = await checkedRead(target); if (live(t)) { setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailed(undefined); if (!pending) setBlocked(undefined); } }
    catch { /* telemetry-exempt: private source/parser details never leave the controller; show a bounded failure. */
      if (live(t)) { setFailed(t); setError({ token: t, value: 'The complete MCP server could not be read from the host. No local MCP server was substituted.' }); }
    }
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); onDirty(false); setError(undefined); setNotice(undefined); setBlocked(undefined); setFailed(undefined);
    if (connected) { setBusyToken(token); void load(token).finally(() => { if (live(token)) setBusyToken(undefined); }); }
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  const reconcile = async (t: symbol, value: Intent, receipt: ManagedMcpReceipt) => {
    if (!live(t)) return;
    setIntent({ token: t, value: { ...value, receipt } });
    setNotice({ token: t, value: describeReceipt(receipt, 'MCP server') + (receipt.applied === true && !receipt.result?.complete ? ' Some library, metadata or selection stages remain unconfirmed. This action will not be sent again.' : '') });
    if (receipt.state !== 'settled' || receipt.applied !== true || !receipt.result?.complete || !receipt.result.partId) return;
    const id = receipt.result.partId;
    if ((value.action === 'update' || value.action === 'back_to_shared') && id !== target.partId || value.action === 'fork' && id === target.partId) throw new Error('unsupported');
    const next = await checkedRead({ ...target, partId: id });
    if (!live(t)) return;
    const p = next.part;
    if (!p || JSON.stringify(cleanedManagedMcpDraft(p).content) !== JSON.stringify(cleanedManagedMcpDraft(value.expected).content) || p.description !== value.expected.description || (value.action === 'create' || value.action === 'update') && p.name !== value.expected.name
      || value.action === 'fork' && (p.forkedFrom !== target.partId || next.selected !== selected?.data.selected)
      || value.action === 'create' && !next.selected || value.action === 'back_to_shared' && next.selected) {
      setError({ token: t, value: 'The host applied the original action, but the current MCP server differs. Read the host state before choosing another change.' }); return;
    }
    if (id === target.partId) { setSource({ token: t, value: { data: next, serial: ++serial.current } }); setBlocked(undefined); }
    onSaved(value.action, id);
  };
  const apply = async (action: ManagedPartAction, draft?: ManagedMcpDraft) => {
    if (!selected || disabled || busy || pending || blocked === token || !live(token)) return;
    const t = token; setBusyToken(t); setBlocked(t); setIntent(undefined); setError(undefined); setNotice(undefined);
    try {
      const change: LocalManagedMcpChange = { target, revision: selected.data.revision, readProof: selected.data.readProof, action, ...(draft && { draft }) };
      const expected = draft ? cleanedManagedMcpDraft(draft) : action === 'fork' ? cleanedManagedMcpDraft(fields(selected.data)) : fields(selected.data);
      const { admission, receipt } = await runReviewedOperation({
        review: async () => { const value = await api.review(host, change);
          if (!isLocalManagedMcpAdmission(value, change)) throw new Error('unsupported');
          return value;
        },
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, action, expected } }); },
      });
      await reconcile(t, { operation: admission.operation, action, expected }, receipt);
    } catch (reason) { /* telemetry-exempt: preserve the original intent; never expose native paths or private host error text. */
      if (live(t)) {
        const validation = reason instanceof ReviewedOperationError && !reason.posted && (reason.code === 'managed_mcps_invalid' || reason.code === 'managed_mcps_invalid_payload' || reason.code === 'managed_mcps_name_taken');
        const transferBusy = reason instanceof ReviewedOperationError && !reason.posted && reason.code === 'managed_mcps_staging_busy';
        if (validation || transferBusy) setBlocked(undefined);
        setError({ token: t, value: reason instanceof ReviewedOperationError
          ? reason.posted ? 'The host did not confirm the MCP action. Check its original outcome; it will not be sent again.'
            : transferBusy ? 'This MCP transfer cannot be staged right now. It may exceed transfer capacity or the host may be busy. Your draft is unchanged.'
            : validation ? reason.code === 'managed_mcps_name_taken' ? 'The host already has this MCP server name. Choose another name. Your draft is still here.' : 'The host refused the MCP server. Check its fields. Your draft is still here.'
              : describeRefusal(reason.code, 'MCP server')
          : 'The MCP outcome or readback is unconfirmed. Read the host state before choosing again.' });
      }
    } finally { if (live(t)) setBusyToken(undefined); }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); setError(undefined);
    try { const receipt = await api.status(host, target, original.operation); await reconcile(t, original, receipt); }
    catch { /* telemetry-exempt: original outcome remains uncertain; GET never flushes/retries the action. */ if (live(t)) setError({ token: t, value: 'The original MCP outcome is unavailable. Nothing was sent again.' }); }
    finally { if (live(t)) setBusyToken(undefined); }
  };
  return <section aria-label="Host managed MCP" className="space-y-3 border-t border-surface-0 pt-3">
    <h3>{target.partId ? 'Managed MCP server on the host' : 'New managed MCP server on the host'}</h3>
    {!connected ? <p>Reconnect to the selected host to read this MCP server.</p> : !selected && <p>{failed === token ? 'MCP unavailable.' : 'Reading the complete MCP server…'}</p>}
    {selected && connected && <RemoteMcpDraft key={selected.serial} source={selected.data} scopeId={identity} active={live(token)} busy={busy || disabled || pending || blocked === token}
      onDirty={value => { setDirty(value); onDirty(value); }} onAction={(action, draft) => { void apply(action, draft); }} />}
    <Button kind="quiet" disabled={!connected || busy || pending || recordedCopy} onClick={() => { if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined); void load(t).finally(() => { if (live(t)) setBusyToken(undefined); }); }}>{dirty ? 'Discard draft and read host MCP server' : 'Read host MCP again'}</Button>
    {original && (pending || blocked === token) && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original MCP outcome</Button>}
    {error?.token === token && <p role="alert">{error.value}</p>}{notice?.token === token && <p role="status">{notice.value}</p>}
    {recordedCopy && <Button kind="quiet" disabled={busy || !connected} onClick={() => { if (original?.receipt?.result?.partId && live(token)) onSaved(original.action, original.receipt.result.partId); }}>Open recorded library MCP</Button>}
    {original?.receipt?.result?.partId && !original.receipt.result.complete && <p>Recorded library part: {original.receipt.result.partId}. Inspect the host’s current library and setup before choosing a new action.</p>}
  </section>;
}
