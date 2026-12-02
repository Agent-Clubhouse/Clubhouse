import { useLayoutEffect, useRef, useState } from 'react';
import { InstructionEditor } from '../managed/InstructionEditor';
import { Button } from '../../components/Button';
import { isAgentProviderSkillsText } from '../../../shared/remote-agent-provider-skills';
import { isAgentProviderSkillsView, isAgentProviderSkillsInventory, type AgentProviderSkillsInventory, type AgentProviderSkillsAgent, type AgentProviderSkillsTarget, type LocalAgentProviderSkillsView, type LocalAgentProviderSkillsChange,
  type AgentProviderSkillsAdmission, type AgentProviderSkillsReceipt } from '../../../shared/remote-agent-provider-skills';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';

/** Editor-only data. Remote request/receipt wiring uses the landed shared operation contract. */
export interface RemoteProviderSkillsSource {
  revision: string;
  content: string;
  provider: string;
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
  editable: boolean;
}

/** No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteAgentProviderSkillsDraft({ source, scopeId, active, busy = false, onDirty, onSave }: {
  source: RemoteProviderSkillsSource;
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
  const dirty = content !== source.content, valid = isAgentProviderSkillsText(content);
  const editable = active && source.editable && !busy;
  useLayoutEffect(() => {
    setDraft(undefined); onDirty(false);
    return () => onDirty(false);
  }, [token]);

  if (!active) return <p className="text-xs text-ctp-subtext0">Read skills again after reconnecting to the selected host.</p>;
  if (!isAgentProviderSkillsText(source.content)) return <p role="alert">The host did not return complete supported skills. Read again.</p>;
  return <section aria-label="Remote skills" className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
    <p className="text-xs text-ctp-subtext0">{source.scope === 'shared-project-root'
      ? 'This is the shared project root. Agents using this root share this skills file.'
      : 'This is the selected agent folder. Agents using this folder share this skills file.'}</p>
    <InstructionEditor id="remote-agent-provider-skills" label="Skill file" value={content} disabled={!editable}
      onChange={next => {
        if (!editable || owner.current.token !== token) return;
        setDraft({ token, content: next }); onDirty(next !== source.content);
      }} />
    {!source.editable && <p className="text-xs text-ctp-subtext0">The host currently locks skills editing.</p>}
    {!valid && <p role="alert">Skill text must be valid UTF-8 and at most 32 KiB. The draft has not been shortened.</p>}
    <div className="flex gap-2">
      <Button disabled={!editable || !dirty || !valid} onClick={() => {
        if (editable && dirty && valid && owner.current.token === token) onSave(content, source.revision);
      }}>Save skills</Button>
      <Button kind="quiet" disabled={!active || busy || !dirty} onClick={() => {
        if (owner.current.token !== token) return;
        setDraft(undefined); onDirty(false);
      }}>Discard skills</Button>
    </div>
    {dirty && <p className="text-xs text-ctp-subtext0">Unsaved skills. Saving here changes only this file.</p>}
  </section>;
}

export interface AgentProviderSkillsPort {
  read(host: string, target: AgentProviderSkillsTarget): Promise<LocalAgentProviderSkillsView>;
  review(host: string, change: LocalAgentProviderSkillsChange): Promise<AgentProviderSkillsAdmission>;
  submit(host: string, target: AgentProviderSkillsTarget, admission: { operation: string; admission: string }): Promise<AgentProviderSkillsReceipt>;
  status(host: string, target: AgentProviderSkillsTarget, operation: string): Promise<AgentProviderSkillsReceipt>;
}
const port: AgentProviderSkillsPort = {
  read: (host, target) => window.clubhouse.annexClient.agentProviderSkillsRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.agentProviderSkillsReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.agentProviderSkillsSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.agentProviderSkillsOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
interface ProviderSkillsIntent { operation: string; expected: string; receipt?: AgentProviderSkillsReceipt }
const ignore = (_value: boolean) => {};
const stillHere = () => true;

/** All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function AgentProviderSkillsField({ host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api = port }: {
  host: string; target: AgentProviderSkillsTarget; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: AgentProviderSkillsPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, target.name, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalAgentProviderSkillsView; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<ProviderSkillsIntent>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const load = async (t: symbol, confirm?: string, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!isAgentProviderSkillsView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && next.content !== confirm) {
        setError({ token: t, value: 'The host applied the original change, but the current skills differ. Your draft is still here; read the current file before choosing again.' }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (live(t)) {
        setFailedToken(t);
        if (selected) setError({ token: t, value: 'Skill file could not be read again. Your draft is still here.' });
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
      setNotice({ token: t, value: describeReceipt(receipt, 'skills') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, content);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (!live(t)) return;
      setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? 'The host did not confirm the skills change. Check its original outcome; it will not be sent again.'
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'skills') });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); onBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!live(t)) return;
      setIntent({ token: t, value: { ...original, receipt } }); setNotice({ token: t, value: describeReceipt(receipt, 'skills') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, original.expected);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: 'The original skills outcome is unavailable. Nothing was sent again.' });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  return <section aria-label="Host skills" className="space-y-3 mt-5">
    <h3 className="text-sm font-medium">Instructions on the host</h3>
    {!connected ? <p className="text-xs text-ctp-subtext0">Reconnect and read skills from the selected host.</p>
      : !selected ? <p className="text-xs text-ctp-subtext0">{failedToken === token ? 'Complete skills are unavailable for this host or agent. Only existing files owned by ordinary agents can be edited here.' : 'Reading complete skills from the host…'}</p> : null}
    {selected && connected && <RemoteAgentProviderSkillsDraft key={selected.serial} source={selected.data}
      scopeId={identity} active={live(token)} busy={busy || disabled || pending || blockedToken === token} onDirty={value => { setDirty(value); onDirty(value); }} onSave={(content, revision) => { void apply(content, revision); }} />}
    {selected && blockedToken === token && !pending && !busy && <p className="text-xs text-ctp-subtext0">Read current skills before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy} onClick={() => {
        if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined);
        void load(t, undefined, !pending).finally(() => { if (live(t)) setBusyToken(undefined); });
      }}>{dirty ? 'Discard draft and read current skills' : 'Read current skills'}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original skills outcome</Button>}
    </div>
    {error?.token === token && <p role="alert" className="text-xs text-ctp-error">{error.value}</p>}
    {notice?.token === token && <p role="status" className="text-xs text-ctp-subtext0">{notice.value}</p>}
  </section>;
}


/** Disk inventory from the selected host. This never treats files as a provider loading report. */
export function ProviderSkillsInventoryField({ host, target, generation, connected, current, disabled, onDirty, onBusy }: {
  host: string; target: AgentProviderSkillsAgent; generation: string; connected: boolean; current(): boolean;
  disabled: boolean; onDirty(value: boolean): void; onBusy(value: boolean): void;
}) {
  const [refresh, setRefresh] = useState(0);
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected, refresh]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const live = () => mounted.current && owner.current.token === token && connected && current();
  const [inventory, setInventory] = useState<Owned<AgentProviderSkillsInventory>>(), [failed, setFailed] = useState<symbol>();
  const [selected, select] = useState<Owned<string>>(), [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    mounted.current = true; setInventory(undefined); setFailed(undefined); select(undefined); setDirty(false); setBusy(false); onDirty(false); onBusy(false);
    if (connected) void Promise.resolve().then(() => window.clubhouse.annexClient.agentProviderSkillsInventory(host, target)).then(value => {
      if (!live()) return;
      if (isAgentProviderSkillsInventory(value, target)) setInventory({ token, value }); else setFailed(token);
    }, () => { if (live()) setFailed(token); });
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  const source = inventory?.token === token ? inventory.value : undefined;
  const name = selected?.token === token ? selected.value : undefined;
  return <section aria-label="Provider skills on disk" className="mt-5 space-y-3">
    <h3 className="text-sm font-medium">Provider skills on disk</h3>
    <p className="text-xs text-ctp-subtext0">Files in this agent’s provider folder on the selected host. These names do not prove loading, use or execution. CLI-reported skills remain in Details.</p>
    {!connected ? <p>Reconnect to read the host’s skills folder.</p> : failed === token ? <p>The host cannot share this skills folder. No local inventory was substituted.</p> : !source ? <p>Reading the host’s skills folder…</p> : <>
      <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
      {source.scope === 'shared-project-root' && <p>Agents using this project root share these skill files.</p>}
      {!source.total && <p>The host shared an empty skills folder.</p>}
      <ul aria-label="Host skill files">{source.rows.map(row => <li key={row.name}>
        <Button kind="quiet" disabled={disabled || dirty || busy || row.managed} onClick={() => { if (live()) select({ token, value: row.name }); }}>{row.name}</Button>
        {row.managed && <span>Managed delivery; this editor does not change it.</span>}
      </li>)}</ul>
      {source.omitted > 0 && <p>{source.omitted} more entries are not shown.</p>}
    </>}
    {name && connected && <AgentProviderSkillsField key={identity + name} host={host} target={{ ...target, name }} generation={generation} connected={connected}
      current={live} disabled={disabled} onDirty={value => { setDirty(value); onDirty(value); }} onBusy={value => { setBusy(value); onBusy(value); }} />}
    <Button kind="quiet" disabled={!connected || disabled || dirty || busy} onClick={() => { if (live()) setRefresh(value => value + 1); }}>Read host skills again</Button>
  </section>;
}
export function RemoteAgentProviderSkills({ agent, disabled, onDirty, onBusy }: { agent: Agent; disabled: boolean; onDirty(value: boolean): void; onBusy(value: boolean): void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <ProviderSkillsInventoryField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={JSON.stringify([human, agent.orchestrator, agent.worktreePath])}
    connected={selected?.state === 'connected' && !selected.needsPairing} current={() => remoteHumanLifetime(host) === human} disabled={disabled} onDirty={onDirty} onBusy={onBusy} />;
}
