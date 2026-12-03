import { ManagedMcpField } from './RemoteManagedMcpParts';
import { ManagedPartField } from './RemoteManagedParts';
import { ManagedSkillField } from './RemoteManagedSkillParts';
import type { ManagedPartAction } from '../../../shared/remote-managed-parts';
import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { isManagedSetupView, type ManagedSetupSelection, type ManagedSetupView, type ManagedSetupTarget, type LocalManagedSetupView, type LocalManagedSetupChange, type ManagedSetupAdmission, type ManagedSetupReceipt } from '../../../shared/remote-managed-setup';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';

/** Local draft only. Choices and names come exclusively from the selected host library. */
export function ManagedSetupDraft({ source, scopeId, active, busy, onDirty, onSave, onEditBlock, onEditSkill, onEditMcp }: {
  source: ManagedSetupView; scopeId: string; active: boolean; busy: boolean; onDirty(value: boolean): void; onSave(setup: ManagedSetupSelection, revision: string): void; onEditBlock?(id?: string): void; onEditSkill?(id?: string): void; onEditMcp?(id?: string): void;
}) {
  const identity = JSON.stringify([scopeId, active, source.revision]);
  const owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; value: ManagedSetupSelection }>();
  const value = draft?.token === token ? draft.value : source.setup;
  const dirty = JSON.stringify(value) !== JSON.stringify(source.setup), disabled = !active || busy;
  useLayoutEffect(() => { setDraft(undefined); onDirty(false); return () => onDirty(false); }, [token]);
  const update = (next: ManagedSetupSelection) => {
    if (disabled || owner.current.token !== token) return;
    setDraft({ token, value: next }); onDirty(JSON.stringify(next) !== JSON.stringify(source.setup));
  };
  if (!active) return <p>Read managed setup again after reconnecting to the selected host.</p>;
  return <div className="space-y-3">
    <p className="text-xs text-ctp-subtext0">Choose parts from the host’s library. Changes apply at the agent’s next start.</p>
    {(['blocks', 'skills', 'mcps'] as const).map((key, index) => {
      const kind = (['block', 'skill', 'mcp'] as const)[index], ids = value[key];
      const candidates = source.parts.filter(p => p.kind === kind);
      return <fieldset key={key} disabled={disabled}><legend>{({ blocks: 'Instruction blocks', skills: 'Managed skills', mcps: 'Managed MCP servers' })[key]}</legend>
        <ol>{ids.map((id, position) => <li key={`${id}:${position}`} className="flex items-center gap-2">
          {key === 'blocks' && onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock(id)}>Edit block</Button>}
          {key === 'skills' && onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill(id)}>Edit skill</Button>}
          {key === 'mcps' && onEditMcp && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditMcp(id)}>Edit MCP server</Button>}
          <span>{candidates.find(p => p.id === id)?.name ?? `Unavailable part (${id})`}</span>
          {key === 'blocks' && <><Button kind="quiet" disabled={disabled || position === 0} aria-label={`Move block ${position + 1} up`} onClick={() => { const next = [...ids]; [next[position - 1], next[position]] = [next[position], next[position - 1]]; update({ ...value, [key]: next }); }}>Up</Button>
            <Button kind="quiet" disabled={disabled || position === ids.length - 1} aria-label={`Move block ${position + 1} down`} onClick={() => { const next = [...ids]; [next[position + 1], next[position]] = [next[position], next[position + 1]]; update({ ...value, [key]: next }); }}>Down</Button></>}
          <Button kind="quiet" disabled={disabled || id === CLUBHOUSE_MCP_PART_ID} aria-label={`Remove ${candidates.find(p => p.id === id)?.name ?? id}`} onClick={() => update({ ...value, [key]: ids.filter(v => v !== id) })}>Remove</Button>
        </li>)}</ol>
        {candidates.filter(p => !ids.includes(p.id)).map(p => <span key={p.id} className="inline-flex gap-2">
          <Button kind="quiet" disabled={disabled} onClick={() => update({ ...value, [key]: [...ids, p.id] })}>Add {p.name}</Button>
          {key === 'blocks' && onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock(p.id)}>Inspect {p.name}</Button>}
          {key === 'skills' && onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill(p.id)}>Inspect {p.name}</Button>}
        </span>)}
      </fieldset>;
    })}
    {onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock()}>Write a new block</Button>}
    {onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill()}>Write a new skill</Button>}
    {onEditMcp && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditMcp()}>Write a new MCP server</Button>}
    <Button disabled={disabled || !dirty} onClick={() => { if (active && !busy && owner.current.token === token) onSave(value, source.revision); }}>Save managed setup</Button>
    <Button kind="quiet" disabled={disabled || !dirty} onClick={() => { setDraft(undefined); onDirty(false); }}>Discard managed setup</Button>
  </div>;
}

export interface ManagedSetupPort {
  read(host: string, target: ManagedSetupTarget): Promise<LocalManagedSetupView>;
  review(host: string, change: LocalManagedSetupChange): Promise<ManagedSetupAdmission>;
  submit(host: string, target: ManagedSetupTarget, admission: { operation: string; admission: string }): Promise<ManagedSetupReceipt>;
  status(host: string, target: ManagedSetupTarget, operation: string): Promise<ManagedSetupReceipt>;
}
const port: ManagedSetupPort = {
  read: (host, target) => window.clubhouse.annexClient.managedSetupRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.managedSetupReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.managedSetupSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.managedSetupOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
interface ManagedSetupIntent { operation: string; expected: ManagedSetupSelection; receipt?: ManagedSetupReceipt }
const ignore = (_value: boolean) => {};
const stillHere = () => true;

/** All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function ManagedSetupField({ host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api = port }: {
  host: string; target: ManagedSetupTarget; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: ManagedSetupPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalManagedSetupView; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [partDirty, setPartDirty] = useState(false), [partBusy, setPartBusy] = useState(false), [editingPart, setEditingPart] = useState<Owned<{ partId?: string; kind?: 'skill' | 'mcp' }>>();
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<ManagedSetupIntent>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending || partBusy); }, [busy, pending, partBusy]);
  useLayoutEffect(() => { onDirty(dirty || partDirty); }, [dirty, partDirty]);
  const load = async (t: symbol, confirm?: ManagedSetupSelection, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!isManagedSetupView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && JSON.stringify(next.setup) !== JSON.stringify(confirm)) {
        setError({ token: t, value: 'The host applied the original change, but the current setup differs. Your draft is still here; read the current setup before choosing again.' }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (live(t)) {
        setFailedToken(t);
        if (selected) setError({ token: t, value: 'Managed setup could not be read again. Your draft is still here.' });
      }
    }
  };
  useLayoutEffect(() => {
    mounted.current = true; setSource(undefined); setIntent(undefined); setDirty(false); setPartDirty(false); setPartBusy(false); setEditingPart(undefined); onDirty(false); setError(undefined); setNotice(undefined); setBlockedToken(undefined); setFailedToken(undefined);
    if (connected) { setBusyToken(token); void load(token).finally(() => { if (live(token)) setBusyToken(undefined); }); }
    return () => { mounted.current = false; onDirty(false); onBusy(false); };
  }, [identity]);
  const apply = async (setup: ManagedSetupSelection, revision: string) => {
    if (!selected || revision !== selected.data.revision || disabled || busy || pending || partDirty || partBusy || blockedToken === token || !live(token)) return;
    const t = token;
    setBusyToken(t); setBlockedToken(t); setError(undefined); setNotice(undefined);
    try {
      const { admission, receipt } = await runReviewedOperation({
        review: () => api.review(host, { target, revision, setup, readProof: selected.data.readProof }),
        submit: value => api.submit(host, target, value), status: operation => api.status(host, target, operation), current: () => live(t),
        admitted: value => { if (live(t)) setIntent({ token: t, value: { operation: value.operation, expected: value.summary.setup } }); },
      });
      if (!live(t)) return;
      setIntent({ token: t, value: { operation: admission.operation, expected: admission.summary.setup, receipt } });
      setNotice({ token: t, value: describeReceipt(receipt, 'setup') + (receipt.result?.persistence === 'unknown' ? ' Persistence could not be confirmed; check the host before starting the agent.' : receipt.result?.persistence === 'conflict' ? ' The persisted setup has changed again on the host.' : '') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, admission.summary.setup);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (!live(t)) return;
      setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? 'The host did not confirm the setup change. Check its original outcome; it will not be sent again.'
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'setup') });
    } finally { if (live(t)) { setBusyToken(undefined); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!live(t)) return;
      setIntent({ token: t, value: { ...original, receipt } }); setNotice({ token: t, value: describeReceipt(receipt, 'setup') + (receipt.result?.persistence === 'unknown' ? ' Persistence could not be confirmed; check the host before starting the agent.' : receipt.result?.persistence === 'conflict' ? ' The persisted setup has changed again on the host.' : '') });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, original.expected);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: 'The original setup outcome is unavailable. Nothing was sent again.' });
    } finally { if (live(t)) { setBusyToken(undefined); } }
  };
  const PartEditor = editingPart?.value.kind === 'mcp' ? ManagedMcpField : editingPart?.value.kind === 'skill' ? ManagedSkillField : ManagedPartField;
  return <section aria-label="Host setup" className="space-y-3 mt-5">
    <h3 className="text-sm font-medium">Managed setup on the host</h3>
    {!connected ? <p className="text-xs text-ctp-subtext0">Reconnect and read setup from the selected host.</p>
      : !selected ? <p className="text-xs text-ctp-subtext0">{failedToken === token ? 'Managed setup is unavailable for this host or agent. This Builder is available for existing managed agents on hosts that offer it.' : 'Reading complete setup from the host…'}</p> : null}
    {selected && connected && <ManagedSetupDraft key={selected.serial} source={selected.data}
      scopeId={identity} active={live(token)} busy={busy || disabled || pending || partBusy || partDirty || blockedToken === token} onDirty={setDirty} onSave={(setup, revision) => { void apply(setup, revision); }} onEditBlock={id => { if (!dirty && !partBusy && !partDirty && live(token)) setEditingPart({ token, value: id ? { partId: id } : {} }); }}
      onEditSkill={id => { if (!dirty && !partBusy && !partDirty && live(token)) setEditingPart({ token, value: { kind: 'skill', ...(id && { partId: id }) } }); }} onEditMcp={id => { if (!dirty && !partBusy && !partDirty && live(token)) setEditingPart({ token, value: { kind: 'mcp', ...(id && { partId: id }) } }); }} />}
    {selected && blockedToken === token && !pending && !busy && <p className="text-xs text-ctp-subtext0">Read current setup before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy || partBusy || partDirty} onClick={() => {
        if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined);
        void load(t, undefined, !pending).finally(() => { if (live(t)) setBusyToken(undefined); });
      }}>{dirty ? 'Discard draft and read current setup' : 'Read current setup'}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original setup outcome</Button>}
    </div>
    {editingPart?.token === token && selected && connected && <>
      <PartEditor host={host} target={{ ...target, ...(editingPart.value.partId && { partId: editingPart.value.partId }) }} generation={generation} connected={connected} current={() => live(token)}
        disabled={disabled || busy || pending || dirty} onDirty={setPartDirty} onBusy={setPartBusy} onSaved={(action: ManagedPartAction, id: string) => {
          if (!live(token)) return;
          if (action === 'create' || action === 'fork') setEditingPart({ token, value: { ...(editingPart.value.kind && { kind: editingPart.value.kind }), partId: id } });
          else if (action === 'back_to_shared') setEditingPart(undefined);
          const t = token; setBusyToken(t);
          void load(t).finally(() => { if (live(t)) setBusyToken(undefined); });
        }} />
      <Button kind="quiet" disabled={partBusy || partDirty} onClick={() => { setEditingPart(undefined); }}>{editingPart.value.kind === 'skill' ? 'Close skill editor' : 'Close block editor'}</Button>
    </>}
    {error?.token === token && <p role="alert" className="text-xs text-ctp-error">{error.value}</p>}
    {notice?.token === token && <p role="status" className="text-xs text-ctp-subtext0">{notice.value}</p>}
  </section>;
}

export function RemoteManagedSetup({ agent, disabled, onDirty, onBusy }: { agent: Agent; disabled: boolean; onDirty(value: boolean): void; onBusy(value: boolean): void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <ManagedSetupField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={JSON.stringify([human, agent.orchestrator, agent.worktreePath])}
    connected={selected?.state === 'connected' && !selected.needsPairing} current={() => remoteHumanLifetime(host) === human} disabled={disabled} onDirty={onDirty} onBusy={onBusy} />;
}
