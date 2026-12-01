import { useLayoutEffect, useRef, useState } from 'react';
import { InstructionEditor } from '../managed/InstructionEditor';
import { Button } from '../../components/Button';
import { isAgentInstructionsText } from '../../../shared/remote-agent-instructions';
import { isAgentInstructionsView, type AgentInstructionsTarget, type LocalAgentInstructionsView, type LocalAgentInstructionsChange,
  type AgentInstructionsAdmission, type AgentInstructionsReceipt } from '../../../shared/remote-agent-instructions';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';

/** Editor-only data. Remote request/receipt wiring uses the landed shared operation contract. */
export interface RemoteInstructionsSource {
  revision: string;
  content: string;
  provider: string;
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
  editable: boolean;
}

/** No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteAgentInstructionsDraft({ source, scopeId, active, busy = false, onDirty, onSave }: {
  source: RemoteInstructionsSource;
  /** Original selected host/project/agent, window, connection and effective human lifetime. */
  scopeId: string;
  /** True only while this read belongs to the original live scope. */
  active: boolean;
  busy?: boolean;
  onDirty(dirty: boolean): void;
  onSave(content: string, revision: string): void;
}) {
  const frame = [scopeId, active, source.revision, source.content, source.provider, source.relative, source.scope];
  const owner = useRef({ frame, token: Symbol() });
  if (frame.some((part, index) => part !== owner.current.frame[index])) owner.current = { frame, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; content: string }>();
  // A new read/lifetime never renders the previous owner's draft, even before layout cleanup.
  const content = draft?.token === token ? draft.content : source.content;
  const dirty = content !== source.content, valid = isAgentInstructionsText(content);
  const editable = active && source.editable && !busy;
  useLayoutEffect(() => {
    setDraft(undefined); onDirty(false);
    return () => onDirty(false);
  }, [token]);

  if (!active) return <p className="text-xs text-ctp-subtext0">Read instructions again after reconnecting to the selected host.</p>;
  if (!isAgentInstructionsText(source.content)) return <p role="alert">The host did not return complete supported instructions. Read again.</p>;
  return <section aria-label="Remote instructions" className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
    <p className="text-xs text-ctp-subtext0">{source.scope === 'shared-project-root'
      ? 'This is the shared project root. Agents using this root share this instructions file.'
      : 'This is the selected agent folder. Agents using this folder share this instructions file.'}</p>
    <InstructionEditor id="remote-agent-instructions" label="Instructions" value={content} disabled={!editable}
      onChange={next => {
        if (!editable || owner.current.token !== token) return;
        setDraft({ token, content: next }); onDirty(next !== source.content);
      }} />
    {!source.editable && <p className="text-xs text-ctp-subtext0">The host currently locks instructions editing.</p>}
    {!valid && <p role="alert">Instructions must be valid UTF-8 and at most 32 KiB. The draft has not been shortened.</p>}
    <div className="flex gap-2">
      <Button disabled={!editable || !dirty || !valid} onClick={() => {
        if (editable && dirty && valid && owner.current.token === token) onSave(content, source.revision);
      }}>Save instructions</Button>
      <Button kind="quiet" disabled={!active || busy || !dirty} onClick={() => {
        if (owner.current.token !== token) return;
        setDraft(undefined); onDirty(false);
      }}>Discard instructions</Button>
    </div>
    {dirty && <p className="text-xs text-ctp-subtext0">Unsaved instructions. Saving here changes only this file.</p>}
  </section>;
}

export interface AgentInstructionsPort {
  read(host: string, target: AgentInstructionsTarget): Promise<LocalAgentInstructionsView>;
  review(host: string, change: LocalAgentInstructionsChange): Promise<AgentInstructionsAdmission>;
  submit(host: string, target: AgentInstructionsTarget, admission: { operation: string; admission: string }): Promise<AgentInstructionsReceipt>;
  status(host: string, target: AgentInstructionsTarget, operation: string): Promise<AgentInstructionsReceipt>;
}
const port: AgentInstructionsPort = {
  read: (host, target) => window.clubhouse.annexClient.agentInstructionsRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.agentInstructionsReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.agentInstructionsSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.agentInstructionsOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
interface InstructionIntent { operation: string; expected: string; receipt?: AgentInstructionsReceipt }
const ignore = (_value: boolean) => {};
const stillHere = () => true;

/** All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function AgentInstructionsField({ host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api = port }: {
  host: string; target: AgentInstructionsTarget; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: AgentInstructionsPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalAgentInstructionsView; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<InstructionIntent>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  const load = async (t: symbol, confirm?: string, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!isAgentInstructionsView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && next.content !== confirm) {
        setError({ token: t, value: 'The host applied the original change, but the current instructions differ. Your draft is still here; read the current file before choosing again.' }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (live(t)) {
        setFailedToken(t);
        if (selected) setError({ token: t, value: 'Instructions could not be read again. Your draft is still here.' });
      }
    }
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); onDirty(false); setError(undefined); setNotice(undefined); setBlockedToken(undefined); setFailedToken(undefined);
    if (connected) { setBusyToken(token); void load(token).finally(() => { if (live(token)) setBusyToken(undefined); }); }
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  const apply = async (content: string, revision: string) => {
    if (!selected || revision !== selected.data.revision || disabled || busy || pending || blockedToken === token || !live(token)) return;
    const t = token;
    setBusyToken(t); onBusy(true); setBlockedToken(t); setError(undefined); setNotice(undefined);
    try {
      const { admission, receipt } = await runReviewedOperation({
        review: () => api.review(host, { target, revision, content, readProof: selected.data.readProof }),
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, expected: content } }); },
      });
      if (!live(t)) return;
      setIntent({ token: t, value: { operation: admission.operation, expected: content, receipt } });
      setNotice({ token: t, value: describeReceipt(receipt, 'instructions') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, content);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (!live(t)) return;
      setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? 'The host did not confirm the instructions change. Check its original outcome; it will not be sent again.'
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'instructions') });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); onBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!live(t)) return;
      setIntent({ token: t, value: { ...original, receipt } }); setNotice({ token: t, value: describeReceipt(receipt, 'instructions') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, original.expected);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: 'The original instructions outcome is unavailable. Nothing was sent again.' });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  return <section aria-label="Host instructions" className="space-y-3 mt-5">
    <h3 className="text-sm font-medium">Instructions on the host</h3>
    {!connected ? <p className="text-xs text-ctp-subtext0">Reconnect and read instructions from the selected host.</p>
      : !selected ? <p className="text-xs text-ctp-subtext0">{failedToken === token ? 'Complete instructions are unavailable for this host or agent. Only existing files owned by ordinary agents can be edited here.' : 'Reading complete instructions from the host…'}</p> : null}
    {selected && connected && <RemoteAgentInstructionsDraft key={selected.serial} source={selected.data}
      scopeId={identity} active={live(token)} busy={busy || disabled || pending || blockedToken === token} onDirty={value => { setDirty(value); onDirty(value); }} onSave={(content, revision) => { void apply(content, revision); }} />}
    {selected && blockedToken === token && !pending && !busy && <p className="text-xs text-ctp-subtext0">Read current instructions before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy} onClick={() => {
        if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined);
        void load(t, undefined, !pending).finally(() => { if (live(t)) setBusyToken(undefined); });
      }}>{dirty ? 'Discard draft and read current instructions' : 'Read current instructions'}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original instructions outcome</Button>}
    </div>
    {error?.token === token && <p role="alert" className="text-xs text-ctp-error">{error.value}</p>}
    {notice?.token === token && <p role="status" className="text-xs text-ctp-subtext0">{notice.value}</p>}
  </section>;
}

export function RemoteAgentInstructions({ agent, disabled, onDirty, onBusy }: { agent: Agent; disabled: boolean; onDirty(dirty: boolean): void; onBusy(busy: boolean): void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <AgentInstructionsField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={JSON.stringify([human, agent.orchestrator, agent.worktreePath])}
    connected={selected?.state === 'connected' && !selected.needsPairing} disabled={disabled} current={() => remoteHumanLifetime(host) === human} onDirty={onDirty} onBusy={onBusy} />;
}
