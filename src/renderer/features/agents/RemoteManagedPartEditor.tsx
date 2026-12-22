import { useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { impactTitle } from '../managed/ImpactDialog';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';
import type { HostOperationAdmission, HostOperationReceipt } from '../../../shared/remote-host-operation';
import type { ManagedPartAction, ManagedPartResult, ManagedPartTarget } from '../../../shared/remote-managed-parts';
import { useOwnedDraft } from './RemoteFileEditor';

export interface RemotePartDraft { name: string; description: string; content: unknown }
/** One part of another computer's library, or `part: null` for a new one. */
export interface RemotePartView<D> {
  revision: string; part: (D & { id: string; builtin: boolean; forkedFrom?: string }) | null; selected: boolean;
  consumers: { name: string; project: string; running: boolean }[]; templates: string[];
}
export interface RemotePartChange<D> { target: ManagedPartTarget; revision: string; readProof: string; action: ManagedPartAction; draft?: D }
export type RemotePartReceipt = HostOperationReceipt<ManagedPartTarget, ManagedPartResult>;
export interface RemotePartPort<D, V, A> {
  read(host: string, target: ManagedPartTarget): Promise<V>;
  review(host: string, change: RemotePartChange<D>): Promise<A>;
  submit(host: string, target: ManagedPartTarget, admission: { operation: string; admission: string }): Promise<RemotePartReceipt>;
  status(host: string, target: ManagedPartTarget, operation: string): Promise<RemotePartReceipt>;
}
export interface RemotePartDraftProps<D, V> {
  source: V; scopeId: string; active: boolean; busy: boolean; onDirty(value: boolean): void;
  onAction(action: ManagedPartAction, draft?: D): void;
}

/** The buttons under a part's draft. Saving a part that others use asks first. */
export function RemotePartActions<D extends RemotePartDraft>({ source, noun, short, impactId, draft, valid, copyable = true, value, onAction }: {
  source: RemotePartView<D>; noun: string; short: string; impactId: string; copyable?: boolean; value: D; valid: boolean;
  draft: { dirty: boolean; disabled: boolean; readonly: boolean; token: symbol; owned(): boolean; discard(): void };
  onAction(action: ManagedPartAction, draft?: D): void;
}) {
  const { dirty, disabled, readonly, owned } = draft;
  const [impact, setImpact] = useState(false);
  useLayoutEffect(() => { setImpact(false); }, [draft.token]);
  const save = () => {
    if (readonly || !valid || !dirty || !owned()) return;
    if (source.part && source.consumers.length + source.templates.length > 1) setImpact(true);
    else onAction(source.part ? 'update' : 'create', value);
  };
  const act = (action: ManagedPartAction) => { if (!disabled && !dirty && owned()) onAction(action); };
  return <>
    <div className="flex gap-2">
      {!source.part?.builtin && <Button disabled={readonly || !dirty || !valid} onClick={save}>{source.part ? 'Save' : 'Create'} {noun}</Button>}
      <Button kind="quiet" disabled={disabled || !dirty} onClick={draft.discard}>Discard {short} draft</Button>
      {source.part && copyable && <Button kind="quiet" disabled={disabled || dirty} onClick={() => act('fork')}>Make an agent copy</Button>}
      {source.part?.forkedFrom && <Button kind="quiet" disabled={disabled || dirty} onClick={() => act('back_to_shared')}>Back to shared {short}</Button>}
    </div>
    <Modal open={impact && !disabled} onClose={() => setImpact(false)} title={impactTitle(value.name, source.consumers.length, source.templates.length)} testId={impactId}
      footer={<><Button kind="quiet" onClick={() => setImpact(false)}>Cancel</Button><Button onClick={() => { if (!readonly && valid && owned()) { setImpact(false); onAction('update', value); } }}>Save shared {noun}</Button></>}>
      <p>These agents and templates use this shared {noun}. Changes apply at the next start.</p>
      <ul>{source.consumers.map((c, index) => <li key={index}>{c.name} · {c.project} · {c.running ? 'Running' : 'Sleeping'}</li>)}</ul>
      <ul>{source.templates.map((name, index) => <li key={index}>{name}</li>)}</ul>
    </Modal>
  </>;
}

/** A part's draft, owned by one read of it. `key` gives the text that decides whether it changed. */
export function usePartDraft<E, V extends RemotePartView<unknown>>({ source, scopeId, active, busy, onDirty }: Pick<RemotePartDraftProps<never, V>, 'source' | 'scopeId' | 'active' | 'busy' | 'onDirty'>, initial: E, key: (entry: E) => string) {
  const { draft, token, owned, change, discard } = useOwnedDraft<E>([scopeId, source.revision, active], onDirty);
  const entry = draft ?? initial, disabled = !active || busy, readonly = disabled || !!source.part?.builtin, original = key(initial);
  return { entry, dirty: key(entry) !== original, disabled, readonly, token, owned, discard, edit(next: E) { if (!readonly && owned()) change(next, key(next) !== original); } };
}

/** How blocks, skills and MCP servers differ. */
export interface RemotePartKind<D extends RemotePartDraft, V extends RemotePartView<D> & { readProof: string }, A extends HostOperationAdmission<unknown>> {
  port: RemotePartPort<D, V, A>;
  /** "The complete <noun> could not be read" */
  noun: string;
  /** The word in buttons and outcomes. */
  short: string;
  label: string;
  title: string;
  newTitle: string;
  unavailable: string;
  /** Start of the host's refusal codes. */
  prefix: string;
  refused: string;
  /** Skills and MCP servers travel in pieces, which the host may be too busy to take. */
  transferBusy?: string;
  isView(view: unknown, target: ManagedPartTarget): boolean;
  /** The draft of a part that was read, or of a new one. */
  draftOf(view: V): D;
  /** What the host stores for a draft. */
  clean(draft: D): D;
  /** The host also cleans a copy. */
  cleansCopies?: boolean;
  isAdmission(admission: A, change: RemotePartChange<D>, expected: D): boolean;
  sameContent(onHost: D, expected: D): boolean;
  Draft: ComponentType<RemotePartDraftProps<D, V>>;
}
export interface RemotePartFieldProps<P> {
  host: string; target: ManagedPartTarget; generation: string; connected: boolean; disabled: boolean; current(): boolean;
  onDirty(value: boolean): void; onBusy(value: boolean): void; onSaved(action: ManagedPartAction, id: string): void; api?: P;
}
type Owned<T> = { token: symbol; value: T };
interface Intent<D> { operation: string; action: ManagedPartAction; expected: D; receipt?: RemotePartReceipt }

/** Private selected-host state only. Each admission is submitted once; uncertainty exposes original-ID GET only. */
export function RemotePartField<D extends RemotePartDraft, V extends RemotePartView<D> & { readProof: string }, A extends HostOperationAdmission<unknown>>({
  kind, host, target, generation, connected, disabled, current, onDirty, onBusy, onSaved, api = kind.port,
}: RemotePartFieldProps<RemotePartPort<D, V, A>> & { kind: RemotePartKind<D, V, A> }) {
  const { noun, short, prefix, Draft } = kind;
  const identity = JSON.stringify([host, target.projectId, target.agentId, target.partId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (t: symbol) => mounted.current && owner.current.token === t && connected && current();
  const [source, setSource] = useState<Owned<{ data: V; serial: number }>>(), [intent, setIntent] = useState<Owned<Intent<D>>>();
  const [busyToken, setBusyToken] = useState<symbol>(), [blocked, setBlocked] = useState<symbol>(), [failed, setFailed] = useState<symbol>();
  const [dirty, setDirty] = useState(false), [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const receipt = original?.receipt, recorded = receipt?.result?.partId && !receipt.result.complete ? receipt.result.partId : undefined;
  const recordedCopy = !!recorded && receipt?.applied === true && (original?.action === 'create' || original?.action === 'fork');
  const busy = busyToken === token, pending = !!original && (!receipt || receipt.state === 'pending' || receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const checkedRead = async (selection: ManagedPartTarget) => {
    const next = await api.read(host, selection), { readProof, ...view } = next;
    if (!kind.isView(view, selection) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
    return next;
  };
  const show = (t: symbol, data: V) => setSource({ token: t, value: { data, serial: ++serial.current } });
  const load = async (t: symbol) => {
    try { const next = await checkedRead(target); if (live(t)) { show(t, next); setFailed(undefined); if (!pending) setBlocked(undefined); } }
    catch { /* telemetry-exempt: private source/parser details never leave the controller; show a bounded failure. */
      if (live(t)) { setFailed(t); setError({ token: t, value: `The complete ${noun} could not be read from the host. No local ${noun} was substituted.` }); }
    }
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); onDirty(false); setError(undefined); setNotice(undefined); setBlocked(undefined); setFailed(undefined);
    if (connected) { setBusyToken(token); void load(token).finally(() => { if (live(token)) setBusyToken(undefined); }); }
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  /** Whether the host now shows the result of the action. */
  const shows = ({ part, selected: used }: V, { action, expected }: Intent<D>) => !!part && kind.sameContent(part, expected) && part.description === expected.description
    && (action !== 'create' && action !== 'update' || part.name === expected.name)
    && (action !== 'fork' || part.forkedFrom === target.partId && used === selected?.data.selected)
    && (action !== 'create' || used) && (action !== 'back_to_shared' || !used);
  const reconcile = async (t: symbol, value: Intent<D>, result: RemotePartReceipt) => {
    if (!live(t)) return;
    setIntent({ token: t, value: { ...value, receipt: result } });
    setNotice({ token: t, value: describeReceipt(result, noun) + (result.applied === true && !result.result?.complete ? ' Some library, metadata or selection stages remain unconfirmed. This action will not be sent again.' : '') });
    if (result.state !== 'settled' || result.applied !== true || !result.result?.complete || !result.result.partId) return;
    const id = result.result.partId;
    if ((value.action === 'update' || value.action === 'back_to_shared') && id !== target.partId || value.action === 'fork' && id === target.partId) throw new Error('unsupported');
    const next = await checkedRead({ ...target, partId: id });
    if (!live(t)) return;
    if (!shows(next, value)) { setError({ token: t, value: `The host applied the original action, but the current ${noun} differs. Read the host state before choosing another change.` }); return; }
    if (id === target.partId) { show(t, next); setBlocked(undefined); }
    onSaved(value.action, id);
  };
  const apply = async (action: ManagedPartAction, draft?: D) => {
    if (!selected || disabled || busy || pending || blocked === token || !live(token)) return;
    const t = token; setBusyToken(t); setBlocked(t); setIntent(undefined); setError(undefined); setNotice(undefined);
    try {
      const change: RemotePartChange<D> = { target, revision: selected.data.revision, readProof: selected.data.readProof, action, ...(draft && { draft }) };
      const from = draft ?? kind.draftOf(selected.data), expected = draft || action === 'fork' && kind.cleansCopies ? kind.clean(from) : from;
      const done = await runReviewedOperation({
        review: async () => { const value = await api.review(host, change); if (!kind.isAdmission(value, change, expected)) throw new Error('unsupported'); return value; },
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, action, expected } }); },
      });
      await reconcile(t, { operation: done.admission.operation, action, expected }, done.receipt);
    } catch (reason) { /* telemetry-exempt: preserve the original intent; never expose native paths or private host error text. */
      if (live(t)) {
        const said = refusal(reason);
        if (said.editable) setBlocked(undefined);
        setError({ token: t, value: said.text });
      }
    } finally { if (live(t)) setBusyToken(undefined); }
  };
  /** `editable`: the draft can be corrected and saved again without another read. */
  const refusal = (reason: unknown): { text: string; editable?: boolean } => {
    if (!(reason instanceof ReviewedOperationError)) return { text: `The ${short} outcome or readback is unconfirmed. Read the host state before choosing again.` };
    if (reason.posted) return { text: `The host did not confirm the ${short} action. Check its original outcome; it will not be sent again.` };
    if (kind.transferBusy && reason.code === `${prefix}_staging_busy`) return { text: kind.transferBusy, editable: true };
    if (reason.code === `${prefix}_name_taken`) return { text: `The host already has this ${noun} name. Choose another name. Your draft is still here.`, editable: true };
    if (reason.code === `${prefix}_invalid` || kind.transferBusy && reason.code === `${prefix}_invalid_payload`) return { text: kind.refused, editable: true };
    return { text: describeRefusal(reason.code, noun) };
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); setError(undefined);
    try { await reconcile(t, original, await api.status(host, target, original.operation)); }
    catch { /* telemetry-exempt: original outcome remains uncertain; GET never flushes/retries the action. */ if (live(t)) setError({ token: t, value: `The original ${short} outcome is unavailable. Nothing was sent again.` }); }
    finally { if (live(t)) setBusyToken(undefined); }
  };
  return <section aria-label={kind.label} className="space-y-3 border-t border-surface-0 pt-3">
    <h3>{target.partId ? kind.title : kind.newTitle}</h3>
    {!connected ? <p>Reconnect to the selected host to read this {noun}.</p> : !selected && <p>{failed === token ? kind.unavailable : `Reading the complete ${noun}…`}</p>}
    {selected && connected && <Draft key={selected.serial} source={selected.data} scopeId={identity} active={live(token)} busy={busy || disabled || pending || blocked === token}
      onDirty={value => { setDirty(value); onDirty(value); }} onAction={(action, draft) => { void apply(action, draft); }} />}
    <Button kind="quiet" disabled={!connected || busy || pending || recordedCopy} onClick={() => { if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined); void load(t).finally(() => { if (live(t)) setBusyToken(undefined); }); }}>
      {dirty ? `Discard draft and read host ${noun}` : `Read host ${short} again`}</Button>
    {original && (pending || blocked === token) && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original {short} outcome</Button>}
    {error?.token === token && <p role="alert">{error.value}</p>}{notice?.token === token && <p role="status">{notice.value}</p>}
    {recordedCopy && <Button kind="quiet" disabled={busy || !connected} onClick={() => { if (original && recorded && live(token)) onSaved(original.action, recorded); }}>Open recorded library {short}</Button>}
    {recorded && <p>Recorded library part: {recorded}. Inspect the host’s current library and setup before choosing a new action.</p>}
  </section>;
}

/** The two lines above a block or skill: what it is, and whether this agent uses it. */
export function RemotePartIntro({ source, noun }: { source: RemotePartView<unknown>; noun: string }): ReactNode {
  return <>
    <p className="text-xs text-ctp-subtext0">{source.part?.builtin ? `Built-in ${noun}. Make an agent copy to edit it.` : `A shared library ${noun}. Every agent using it gets edits at its next start.`}</p>
    {source.part && <p className="text-xs text-ctp-subtext0">{source.selected ? `This agent uses this ${noun}.` : `This ${noun} is in the library; this agent does not currently use it.`}</p>}
  </>;
}
