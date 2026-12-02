import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { inputClass } from './agentSettingsUi';
import { InstructionEditor } from '../managed/InstructionEditor';
import { impactTitle } from '../managed/ImpactDialog';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';
import { isManagedPartView, isManagedPartAdmission, isManagedBlockText, cleanedManagedBlock,
  type ManagedPartTarget, type ManagedPartView, type ManagedBlockDraft, type ManagedPartAction, type LocalManagedPartView, type LocalManagedPartChange,
  type ManagedPartAdmission, type ManagedPartReceipt } from '../../../shared/remote-managed-parts';
const empty: ManagedBlockDraft = { name: '', description: '', content: '' };
const fields = (view: ManagedPartView) => view.part ? { name: view.part.name, description: view.part.description, content: view.part.content } : empty;
/** Pure literal editor: no local managed API hooks, provider probes, restarts or automatic writes. */
export function RemoteBlockDraft({ source, scopeId, active, busy, onDirty, onAction }: {
  source: ManagedPartView; scopeId: string; active: boolean; busy: boolean; onDirty(value: boolean): void;
  onAction(action: ManagedPartAction, draft?: ManagedBlockDraft): void;
}) {
  const identity = JSON.stringify([scopeId, source.revision, active]), owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; value: ManagedBlockDraft }>(), [impact, setImpact] = useState(false);
  const original = fields(source), value = draft?.token === token ? draft.value : original;
  const dirty = JSON.stringify(value) !== JSON.stringify(original), disabled = !active || busy;
  const readonly = disabled || !!source.part?.builtin, valid = !!value.name.trim() && value.name.length <= 200 && value.description.length <= 2000 && isManagedBlockText(value.content);
  useLayoutEffect(() => { setDraft(undefined); setImpact(false); onDirty(false); return () => onDirty(false); }, [token]);
  const edit = (next: ManagedBlockDraft) => { if (!readonly && owner.current.token === token) { setDraft({ token, value: next }); onDirty(JSON.stringify(next) !== JSON.stringify(original)); } };
  const save = () => { if (readonly || !valid || !dirty || owner.current.token !== token) return;
    if (source.part && source.consumers.length + source.templates.length > 1) setImpact(true);
    else onAction(source.part ? 'update' : 'create', value);
  };
  if (!active) return <p>Read this block again after reconnecting to the selected host.</p>;
  return <div className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.part?.builtin ? 'Built-in block. Make an agent copy to edit it.' : 'A shared library block. Every agent using it gets edits at its next start.'}</p>
    {source.part && <p className="text-xs text-ctp-subtext0">{source.selected ? 'This agent uses this block.' : 'This block is in the library; this agent does not currently use it.'}</p>}
    <label className="block">Block name<input aria-label="Block name" className={inputClass} value={value.name} disabled={readonly} onChange={e => edit({ ...value, name: e.target.value })} /></label>
    <label className="block">Block description<input aria-label="Block description" className={inputClass} value={value.description} disabled={readonly} onChange={e => edit({ ...value, description: e.target.value })} /></label>
    <InstructionEditor id="remote-managed-block-content" label="Block instructions" value={value.content} disabled={readonly} onChange={content => edit({ ...value, content })} />
    {!isManagedBlockText(value.content) && <p role="alert">Instruction blocks have the same 1 MiB limit as on the host. Your draft has not been shortened.</p>}
    <div className="flex gap-2">
      {!source.part?.builtin && <Button disabled={readonly || !dirty || !valid} onClick={save}>{source.part ? 'Save block' : 'Create block'}</Button>}
      <Button kind="quiet" disabled={disabled || !dirty} onClick={() => { if (owner.current.token === token) { setDraft(undefined); onDirty(false); } }}>Discard block draft</Button>
      {source.part && <Button kind="quiet" disabled={disabled || dirty} onClick={() => { if (!disabled && !dirty && owner.current.token === token) onAction('fork'); }}>Make an agent copy</Button>}
      {source.part?.forkedFrom && <Button kind="quiet" disabled={disabled || dirty} onClick={() => { if (!disabled && !dirty && owner.current.token === token) onAction('back_to_shared'); }}>Back to shared block</Button>}
    </div>
    <Modal open={impact && !disabled} onClose={() => setImpact(false)} title={impactTitle(value.name, source.consumers.length, source.templates.length)} testId="remote-block-impact"
      footer={<><Button kind="quiet" onClick={() => setImpact(false)}>Cancel</Button><Button onClick={() => { if (!readonly && valid && owner.current.token === token) { setImpact(false); onAction('update', value); } }}>Save shared block</Button></>}>
      <p>These agents and templates use this shared block. Changes apply at the next start.</p>
      <ul>{source.consumers.map((c, index) => <li key={index}>{c.name} · {c.project} · {c.running ? 'Running' : 'Sleeping'}</li>)}</ul>
      <ul>{source.templates.map((name, index) => <li key={index}>{name}</li>)}</ul>
    </Modal>
  </div>;
}
export interface ManagedPartsPort {
  read(host: string, target: ManagedPartTarget): Promise<LocalManagedPartView>;
  review(host: string, change: LocalManagedPartChange): Promise<ManagedPartAdmission>;
  submit(host: string, target: ManagedPartTarget, admission: { operation: string; admission: string }): Promise<ManagedPartReceipt>;
  status(host: string, target: ManagedPartTarget, operation: string): Promise<ManagedPartReceipt>;
}
const port: ManagedPartsPort = {
  read: (host, target) => window.clubhouse.annexClient.managedPartsRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.managedPartsReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.managedPartsSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.managedPartsOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
interface Intent { operation: string; action: ManagedPartAction; expected: ManagedBlockDraft; receipt?: ManagedPartReceipt }
/** Private selected-host state only. Each admission is submitted once; uncertainty exposes original-ID GET only. */
export function ManagedPartField({ host, target, generation, connected, disabled, current, onDirty, onBusy, onSaved, api = port }: {
  host: string; target: ManagedPartTarget; generation: string; connected: boolean; disabled: boolean; current(): boolean;
  onDirty(value: boolean): void; onBusy(value: boolean): void; onSaved(action: ManagedPartAction, id: string): void; api?: ManagedPartsPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, target.partId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (t: symbol) => mounted.current && owner.current.token === t && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalManagedPartView; serial: number }>>(), [intent, setIntent] = useState<Owned<Intent>>();
  const [busyToken, setBusyToken] = useState<symbol>(), [blocked, setBlocked] = useState<symbol>(), [failed, setFailed] = useState<symbol>();
  const [dirty, setDirty] = useState(false), [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const recordedCopy = original?.receipt?.applied === true && !original.receipt.result?.complete && !!original.receipt.result?.partId && (original.action === 'create' || original.action === 'fork');
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const checkedRead = async (selection: ManagedPartTarget) => {
    const next = await api.read(host, selection), { readProof, ...view } = next;
    if (!isManagedPartView(view, selection) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
    return next;
  };
  const load = async (t: symbol) => {
    try { const next = await checkedRead(target); if (live(t)) { setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailed(undefined); if (!pending) setBlocked(undefined); } }
    catch { /* telemetry-exempt: private source/parser details never leave the controller; show a bounded failure. */
      if (live(t)) { setFailed(t); setError({ token: t, value: 'The complete block could not be read from the host. No local block was substituted.' }); }
    }
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); onDirty(false); setError(undefined); setNotice(undefined); setBlocked(undefined); setFailed(undefined);
    if (connected) { setBusyToken(token); void load(token).finally(() => { if (live(token)) setBusyToken(undefined); }); }
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  const reconcile = async (t: symbol, value: Intent, receipt: ManagedPartReceipt) => {
    if (!live(t)) return;
    setIntent({ token: t, value: { ...value, receipt } });
    setNotice({ token: t, value: describeReceipt(receipt, 'block') + (receipt.applied === true && !receipt.result?.complete ? ' Some library, metadata or selection stages remain unconfirmed. This action will not be sent again.' : '') });
    if (receipt.state !== 'settled' || receipt.applied !== true || !receipt.result?.complete || !receipt.result.partId) return;
    const id = receipt.result.partId;
    if ((value.action === 'update' || value.action === 'back_to_shared') && id !== target.partId || value.action === 'fork' && id === target.partId) throw new Error('unsupported');
    const next = await checkedRead({ ...target, partId: id });
    if (!live(t)) return;
    const p = next.part;
    if (!p || p.content !== value.expected.content || p.description !== value.expected.description || (value.action === 'create' || value.action === 'update') && p.name !== value.expected.name
      || value.action === 'fork' && (p.forkedFrom !== target.partId || next.selected !== selected?.data.selected)
      || value.action === 'create' && !next.selected || value.action === 'back_to_shared' && next.selected) {
      setError({ token: t, value: 'The host applied the original action, but the current block differs. Read the host state before choosing another change.' }); return;
    }
    if (id === target.partId) { setSource({ token: t, value: { data: next, serial: ++serial.current } }); setBlocked(undefined); }
    onSaved(value.action, id);
  };
  const apply = async (action: ManagedPartAction, draft?: ManagedBlockDraft) => {
    if (!selected || disabled || busy || pending || blocked === token || !live(token)) return;
    const t = token; setBusyToken(t); setBlocked(t); setIntent(undefined); setError(undefined); setNotice(undefined);
    try {
      const change: LocalManagedPartChange = { target, revision: selected.data.revision, readProof: selected.data.readProof, action, ...(draft && { draft }) };
      const expected = draft ? cleanedManagedBlock(draft) : fields(selected.data);
      const { admission, receipt } = await runReviewedOperation({
        review: async () => { const value = await api.review(host, change);
          if (!isManagedPartAdmission(value, change) || JSON.stringify(value.summary.draft) !== JSON.stringify(expected)) throw new Error('unsupported');
          return value;
        },
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, action, expected } }); },
      });
      await reconcile(t, { operation: admission.operation, action, expected }, receipt);
    } catch (reason) { /* telemetry-exempt: preserve the original intent; never expose native paths or private host error text. */
      if (live(t)) {
        const validation = reason instanceof ReviewedOperationError && !reason.posted && (reason.code === 'managed_parts_invalid' || reason.code === 'managed_parts_name_taken');
        if (validation) setBlocked(undefined);
        setError({ token: t, value: reason instanceof ReviewedOperationError
          ? reason.posted ? 'The host did not confirm the block action. Check its original outcome; it will not be sent again.'
            : validation ? reason.code === 'managed_parts_name_taken' ? 'The host already has this block name. Choose another name. Your draft is still here.' : 'The host refused the block. Check its name and instructions. Your draft is still here.'
              : describeRefusal(reason.code, 'block')
          : 'The block outcome or readback is unconfirmed. Read the host state before choosing again.' });
      }
    } finally { if (live(t)) setBusyToken(undefined); }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); setError(undefined);
    try { const receipt = await api.status(host, target, original.operation); await reconcile(t, original, receipt); }
    catch { /* telemetry-exempt: original outcome remains uncertain; GET never flushes/retries the action. */ if (live(t)) setError({ token: t, value: 'The original block outcome is unavailable. Nothing was sent again.' }); }
    finally { if (live(t)) setBusyToken(undefined); }
  };
  return <section aria-label="Host instruction block" className="space-y-3 border-t border-surface-0 pt-3">
    <h3>{target.partId ? 'Instruction block on the host' : 'New instruction block on the host'}</h3>
    {!connected ? <p>Reconnect to the selected host to read this block.</p> : !selected && <p>{failed === token ? 'Block unavailable.' : 'Reading the complete block…'}</p>}
    {selected && connected && <RemoteBlockDraft key={selected.serial} source={selected.data} scopeId={identity} active={live(token)} busy={busy || disabled || pending || blocked === token}
      onDirty={value => { setDirty(value); onDirty(value); }} onAction={(action, draft) => { void apply(action, draft); }} />}
    <Button kind="quiet" disabled={!connected || busy || pending || recordedCopy} onClick={() => { if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined); void load(t).finally(() => { if (live(t)) setBusyToken(undefined); }); }}>{dirty ? 'Discard draft and read host block' : 'Read host block again'}</Button>
    {original && (pending || blocked === token) && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original block outcome</Button>}
    {error?.token === token && <p role="alert">{error.value}</p>}{notice?.token === token && <p role="status">{notice.value}</p>}
    {recordedCopy && <Button kind="quiet" disabled={busy || !connected} onClick={() => { if (original?.receipt?.result?.partId && live(token)) onSaved(original.action, original.receipt.result.partId); }}>Open recorded library block</Button>}
    {original?.receipt?.result?.partId && !original.receipt.result.complete && <p>Recorded library part: {original.receipt.result.partId}. Inspect the host’s current library and setup before choosing a new action.</p>}
  </section>;
}
