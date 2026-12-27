import { useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, refusalCode, ReviewedOperationError, runReviewedOperation, type ReviewedAdmission, type ReviewedReceipt } from '../remote/reviewed-operation';

/** The agent, and for a skill its name, whose file is edited. */
export interface RemoteFileTarget { projectId: string; agentId: string; name?: string }
export interface RemoteFileChange<T> { target: T; revision: string; content: string; readProof: string }
/** Reads something of an agent on another computer, a file unless `C` says otherwise, and changes it in two steps: review, then submit. */
export interface RemoteFilePort<T, V, A extends ReviewedAdmission, R extends ReviewedReceipt, C = RemoteFileChange<T>> {
  read(host: string, target: T): Promise<V>;
  review(host: string, change: C): Promise<A>;
  submit(host: string, target: T, admission: ReviewedAdmission): Promise<R>;
  status(host: string, target: T, operation: string): Promise<R>;
}
type AnnexClient = Window['clubhouse']['annexClient'];
type ReviewedPart = 'agentIcon' | 'agentInstructions' | 'agentPermissions' | 'agentProviderMcp' | 'agentProviderSkills'
  | 'managedMcps' | 'managedParts' | 'managedSetup' | 'managedSkills';
/** The four calls that read and change one part on another computer. Each is looked up when it is made. */
export function annexPort<N extends ReviewedPart>(part: N) {
  const call = (step: string) => (...args: unknown[]) =>
    (window.clubhouse.annexClient as unknown as Record<string, (...args: unknown[]) => unknown>)[`${part}${step}`](...args);
  return { read: call('Read'), review: call('Review'), submit: call('Submit'), status: call('Outcome') } as unknown as {
    read: AnnexClient[`${N}Read`]; review: AnnexClient[`${N}Review`]; submit: AnnexClient[`${N}Submit`]; status: AnnexClient[`${N}Outcome`];
  };
}

/** What a draft editor shows. Transport and outcomes stay with the field around it. */
export interface RemoteDraftSource { revision: string; content: string; provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root'; editable: boolean }
export interface RemoteDraftProps<S> {
  source: S;
  /** Original selected host/project/agent, window, connection and effective human lifetime. */
  scopeId: string;
  /** True only while this read belongs to the original live scope. */
  active: boolean;
  busy?: boolean;
  onDirty(dirty: boolean): void;
  onSave(content: string, revision: string): void;
}

/** A draft that belongs to one read. When any part of `frame` changes, the old draft is never shown again, not even for one render. */
export function useOwnedDraft<D>(frame: unknown[], onDirty: (dirty: boolean) => void) {
  const owner = useRef({ frame, token: Symbol() });
  if (frame.some((part, index) => part !== owner.current.frame[index])) owner.current = { frame, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; value: D }>();
  useLayoutEffect(() => { setDraft(undefined); onDirty(false); return () => onDirty(false); }, [token]);
  return {
    token, draft: draft?.token === token ? draft.value : undefined,
    owned: () => owner.current.token === token,
    change(value: D, dirty: boolean) { setDraft({ token, value }); onDirty(dirty); },
    discard() { if (owner.current.token === token) { setDraft(undefined); onDirty(false); } },
  };
}

export function DraftButtons({ noun, canSave, canDiscard, onSave, onDiscard }: { noun: string; canSave: boolean; canDiscard: boolean; onSave(): void; onDiscard(): void }) {
  return <div className="flex gap-2">
    <Button disabled={!canSave} onClick={onSave}>Save {noun}</Button>
    <Button kind="quiet" disabled={!canDiscard} onClick={onDiscard}>Discard {noun}</Button>
  </div>;
}

/** The words and rules of one kind of reviewed edit. */
export interface ReviewedEditKind<T, R extends ReviewedReceipt> {
  noun: string;
  title: string;
  reading: ReactNode;
  unavailable: ReactNode;
  /** "The current <noun> …" */
  differ: 'differ' | 'differs';
  /** "read the current <thing> …" A file, unless this says otherwise. */
  thing?: string;
  isView(view: unknown, target: T): boolean;
  /** What to say when a read fails. `again` is true when an earlier read is still shown. */
  readFailure(code: string | undefined, again: boolean): string | undefined;
  /** No change may be saved after a second read that failed. */
  lockAfterFailedRead?: boolean;
  /** Tells the page it is busy during the first read, and while an outcome is unknown. */
  reportsUnknown?: boolean;
  /** True for an unconfirmed outcome that is final all the same. */
  isFinal?(receipt: R): boolean;
  describe?(receipt: R): string;
}
/** How one kind of file differs from the others. */
export interface RemoteFileKind<T extends RemoteFileTarget, V extends RemoteDraftSource & { readProof: string }, A extends ReviewedAdmission, R extends ReviewedReceipt> extends ReviewedEditKind<T, R> {
  port: RemoteFilePort<T, V, A, R>;
  Draft: ComponentType<RemoteDraftProps<V>>;
  /** Whether the file on the host is what was saved. The same text, unless this says otherwise. */
  same?(onHost: string, saved: string): boolean;
}

type Owned<T> = { token: symbol; value: T };
const ignore = (_value: boolean) => {};
const stillHere = () => true;

export interface RemoteFileFieldProps<T, P> {
  host: string; target: T; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: P;
}
/** Reads `V` from another computer and saves a change `C` to it. All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function useReviewedEdit<T extends RemoteFileTarget, V extends { revision: string; readProof: string }, C, A extends ReviewedAdmission, R extends ReviewedReceipt>({
  kind, host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api, review, expected, same,
}: RemoteFileFieldProps<T, unknown> & {
  kind: ReviewedEditKind<T, R>;
  api: Omit<RemoteFilePort<T, V, A, R>, 'review'>;
  review(read: { target: T; revision: string; readProof: string }, change: C): Promise<A>;
  /** What the host should hold once it applied the change. */
  expected(admission: A, change: C): C;
  same(onHost: V, saved: C): boolean;
}) {
  const { noun, thing = 'file', describe = (receipt: R) => describeReceipt(receipt, noun) } = kind;
  const identity = JSON.stringify([host, target.projectId, target.agentId, target.name, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: V; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<{ operation: string; expected: C; receipt?: R }>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const receipt = original?.receipt;
  const busy = busyToken === token, blocked = blockedToken === token;
  const pending = !!original && (!receipt || receipt.state === 'pending' || receipt.applied === null && !kind.isFinal?.(receipt));
  useLayoutEffect(() => { if (kind.reportsUnknown) onBusy(busy || pending); }, [busy, pending]);
  const load = async (t: symbol, confirm?: C, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!kind.isView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && !same(next, confirm)) {
        setError({ token: t, value: `The host applied the original change, but the current ${noun} ${kind.differ}. Your draft is still here; read the current ${thing} before choosing again.` }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch (reason) {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (!live(t)) return;
      setFailedToken(t);
      if (selected && kind.lockAfterFailedRead) setBlockedToken(t);
      const value = kind.readFailure(refusalCode(reason), !!selected);
      if (value) setError({ token: t, value });
    }
  };
  const refresh = (unlock = true) => {
    const t = token; setBusyToken(t);
    void load(t, undefined, unlock).finally(() => { if (live(t)) setBusyToken(undefined); });
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); onDirty(false); setError(undefined); setNotice(undefined); setBlockedToken(undefined); setFailedToken(undefined);
    if (connected) refresh();
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  /** Keeps the receipt, says what it means, and reads again when the host applied the change. */
  const settle = async (t: symbol, operation: string, change: C, result: R) => {
    setIntent({ token: t, value: { operation, expected: change, receipt: result } }); setNotice({ token: t, value: describe(result) });
    if (result.state === 'settled' && result.applied === true) await load(t, change);
  };
  const apply = async (change: C, revision: string) => {
    if (!selected || revision !== selected.data.revision || disabled || busy || pending || blocked || !live(token)) return;
    const t = token;
    setBusyToken(t); onBusy(true); setBlockedToken(t); setError(undefined); setNotice(undefined);
    try {
      const done = await runReviewedOperation({
        review: () => review({ target, revision, readProof: selected.data.readProof }, change),
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, expected: expected(value, change) } }); },
      });
      if (live(t)) await settle(t, done.admission.operation, expected(done.admission, change), done.receipt);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (live(t)) setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? `The host did not confirm the ${noun} change. Check its original outcome; it will not be sent again.`
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, noun) });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); onBusy(true); setError(undefined);
    try {
      const result = await api.status(host, target, original.operation);
      if (live(t)) await settle(t, original.operation, original.expected, result);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: `The original ${noun} outcome is unavailable. Nothing was sent again.` });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  return {
    kind, connected, selected, identity, token, live, busy, pending, blocked, dirty, refresh, apply, checkOriginal,
    failed: failedToken === token,
    error: error?.token === token ? error : undefined, notice: notice?.token === token ? notice : undefined,
    draftDirty(value: boolean) { setDirty(value); onDirty(value); },
    readAgain() { if (live(token)) { setError(undefined); refresh(!pending); } },
  };
}

/** What every reviewed edit shows around its draft. */
export function ReviewedEditSection({ edit, readDisabled = false, extra, children }: {
  edit: Omit<ReturnType<typeof useReviewedEdit>, 'kind' | 'apply'> & { kind: Pick<ReviewedEditKind<never, never>, 'noun' | 'title' | 'unavailable' | 'reading'> };
  readDisabled?: boolean; extra?: ReactNode; children: ReactNode;
}) {
  const { kind, connected, selected, busy, pending, error, notice } = edit, { noun } = kind;
  return <section aria-label={`Host ${noun}`} className="space-y-3 mt-5">
    <h3 className={textRole.sectionTitle}>{kind.title}</h3>
    {!connected ? <p className={textRole.caption}>Reconnect and read {noun} from the selected host.</p>
      : !selected ? <p className={textRole.caption}>{edit.failed ? kind.unavailable : kind.reading}</p> : null}
    {children}
    {selected && edit.blocked && !pending && !busy && <p className={textRole.caption}>Read current {noun} before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy || readDisabled} onClick={edit.readAgain}>{edit.dirty ? 'Discard draft and read' : 'Read'} current {noun}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void edit.checkOriginal(); }}>Check original {noun} outcome</Button>}
    </div>
    {extra}
    {error && <p role="alert" className={textRole.error}>{error.value}</p>}
    {notice && <p role="status" className={textRole.caption}>{notice.value}</p>}
  </section>;
}

export function RemoteFileField<T extends RemoteFileTarget, V extends RemoteDraftSource & { readProof: string }, A extends ReviewedAdmission, R extends ReviewedReceipt>({
  kind, api = kind.port, ...field
}: RemoteFileFieldProps<T, RemoteFilePort<T, V, A, R>> & { kind: RemoteFileKind<T, V, A, R> }) {
  const edit = useReviewedEdit<T, V, string, A, R>({ ...field, kind, api, review: (read, content) => api.review(field.host, { ...read, content }), expected: (_admission, content) => content,
    same: (onHost, saved) => kind.same ? kind.same(onHost.content, saved) : onHost.content === saved });
  const { selected } = edit, { Draft } = kind;
  return <ReviewedEditSection edit={edit}>
    {selected && <Draft key={selected.serial} source={selected.data} scopeId={edit.identity} active={edit.live(edit.token)} busy={edit.busy || field.disabled || edit.pending || edit.blocked}
      onDirty={edit.draftDirty} onSave={(content, revision) => { void edit.apply(content, revision); }} />}
  </ReviewedEditSection>;
}

interface RemoteAgentEditorProps { agent: Agent; disabled: boolean; onDirty(dirty: boolean): void; onBusy(busy: boolean): void }
/** The agent a settings page is about on the computer it runs on, and the person connected to it. Undefined unless its project is there too. */
export function useRemoteAgentHost(agent: Agent) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host) return undefined;
  return { host, target: { projectId: project.agentId, agentId: address.agentId }, human, connected: selected?.state === 'connected' && !selected.needsPairing };
}
/** Whose file a settings page edits, and whether the same person is still connected to it. Undefined for anything but a durable agent of that host. */
function useRemoteAgentScope(agent: Agent) {
  const found = useRemoteAgentHost(agent);
  if (!found || agent.kind !== 'durable') return undefined;
  const { host, target, human, connected } = found;
  return { host, target, generation: JSON.stringify([human, agent.orchestrator, agent.worktreePath]), connected, current: () => remoteHumanLifetime(host) === human };
}
/** The part of a settings page that edits the agent with `Field`, on the computer it runs on. */
export function remoteAgentEditor(Field: ComponentType<NonNullable<ReturnType<typeof useRemoteAgentScope>> & Omit<RemoteAgentEditorProps, 'agent'>>) {
  return function RemoteAgentEditor({ agent, ...page }: RemoteAgentEditorProps) {
    const scope = useRemoteAgentScope(agent);
    return scope ? <Field {...scope} {...page} /> : null;
  };
}
