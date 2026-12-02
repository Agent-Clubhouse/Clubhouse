import { useLayoutEffect, useRef, useState } from 'react';
import { textareaClass } from './agentSettingsUi';
import { Button } from '../../components/Button';
import { isAgentPermissionsText } from '../../../shared/remote-agent-permissions';
import { isAgentPermissionsView, type AgentPermissionsTarget, type LocalAgentPermissionsView, type LocalAgentPermissionsChange,
  type AgentPermissionsAdmission, type AgentPermissionsReceipt } from '../../../shared/remote-agent-permissions';
import { isPermissionRules, permissionRulesFromLines } from '../../../shared/permission-rules';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, refusalCode, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';

/** Editor-only data. Remote request/receipt wiring uses the landed shared operation contract. */
export interface RemotePermissionsSource {
  revision: string;
  content: string;
  provider: string;
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
  editable: boolean;
  missing: boolean;
}

/** Lines use the same trim/filter conversion as the local permissions editor. */
export function RemoteAgentPermissionsDraft({ source, scopeId, active, busy = false, onDirty, onSave }: {
  source: RemotePermissionsSource; scopeId: string; active: boolean; busy?: boolean;
  onDirty(dirty: boolean): void; onSave(content: string, revision: string): void;
}) {
  const frame = JSON.stringify([scopeId, active, source]);
  const owner = useRef({ frame, token: Symbol() });
  if (frame !== owner.current.frame) owner.current = { frame, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; allow: string; deny: string }>();
  const rules: unknown = JSON.parse(source.content);
  const valid = isPermissionRules(rules);
  const base = valid ? { allow: (rules.allow ?? []).join('\n'), deny: (rules.deny ?? []).join('\n') } : { allow: '', deny: '' };
  const value = draft?.token === token ? draft : base;
  const dirty = value.allow !== base.allow || value.deny !== base.deny;
  const content = JSON.stringify(permissionRulesFromLines(value.allow, value.deny));
  const fits = isAgentPermissionsText(content), editable = active && source.editable && !busy && valid;
  useLayoutEffect(() => { setDraft(undefined); onDirty(false); return () => onDirty(false); }, [token]);
  if (!active) return <p>Read permission rules again after reconnecting to the selected host.</p>;
  if (!valid) return <p role="alert">Permission rules are unavailable. No empty rules were substituted.</p>;
  return <section aria-label="Remote permission rules" className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
    <p className="text-xs text-ctp-subtext0">{source.scope === 'shared-project-root' ? 'Agents using this project root share these rules.' : 'Agents using this folder share these rules.'}</p>
    {source.missing && <p>No local rules file exists. These rules are empty; saving creates the settings file.</p>}
    {!source.editable && <p>Allow and deny rules are not supported by this CLI. Use its native access controls.</p>}
    {(['allow', 'deny'] as const).map(key => <div key={key}>
      <label htmlFor={`remote-agent-permissions-${key}`}>{key === 'allow' ? 'Allowed tools, one per line' : 'Denied tools, one per line'}</label>
      <textarea id={`remote-agent-permissions-${key}`} className={`${textareaClass} min-h-24 w-full font-mono`} spellCheck={false}
        value={value[key]} disabled={!editable} onChange={event => {
          if (!editable || owner.current.token !== token) return;
          const next = { ...value, [key]: event.target.value }; setDraft({ ...next, token });
          onDirty(next.allow !== base.allow || next.deny !== base.deny);
        }} />
    </div>)}
    {!fits && <p role="alert">The complete rules exceed the transport limit. Edit them on that computer. Your draft has not been shortened.</p>}
    <div className="flex gap-2">
      <Button disabled={!editable || !dirty || !fits} onClick={() => {
        if (editable && dirty && fits && owner.current.token === token) onSave(content, source.revision);
      }}>Save permission rules</Button>
      <Button kind="quiet" disabled={!active || busy || !dirty} onClick={() => {
        if (owner.current.token !== token) return; setDraft(undefined); onDirty(false);
      }}>Discard permission rules</Button>
    </div>
  </section>;
}

export interface AgentPermissionsPort {
  read(host: string, target: AgentPermissionsTarget): Promise<LocalAgentPermissionsView>;
  review(host: string, change: LocalAgentPermissionsChange): Promise<AgentPermissionsAdmission>;
  submit(host: string, target: AgentPermissionsTarget, admission: { operation: string; admission: string }): Promise<AgentPermissionsReceipt>;
  status(host: string, target: AgentPermissionsTarget, operation: string): Promise<AgentPermissionsReceipt>;
}
const port: AgentPermissionsPort = {
  read: (host, target) => window.clubhouse.annexClient.agentPermissionsRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.agentPermissionsReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.agentPermissionsSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.agentPermissionsOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
function permissionsReceipt(receipt: AgentPermissionsReceipt): string { return describeReceipt(receipt, 'permission rules'); }
interface PermissionsIntent { operation: string; expected: string; receipt?: AgentPermissionsReceipt }
const ignore = (_value: boolean) => {};
const stillHere = () => true;

/** All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function AgentPermissionsField({ host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api = port }: {
  host: string; target: AgentPermissionsTarget; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: AgentPermissionsPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalAgentPermissionsView; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<PermissionsIntent>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const load = async (t: symbol, confirm?: string, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!isAgentPermissionsView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && JSON.stringify(JSON.parse(next.content)) !== JSON.stringify(JSON.parse(confirm))) {
        setError({ token: t, value: 'The host applied the original change, but the current permission rules differ. Your draft is still here; read the current file before choosing again.' }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch (reason) {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (live(t)) {
        setFailedToken(t);
        const code = refusalCode(reason);
        if (selected) setBlockedToken(t);
        setError({ token: t, value: code === 'agent_permissions_too_large'
          ? 'The complete rules exceed the transport limit. Edit them on that computer.'
          : selected ? 'Permission rules could not be read again. Your draft is still here.'
            : 'Permission rules are unavailable on the selected host. No empty rules were substituted.' });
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
      setNotice({ token: t, value: permissionsReceipt(receipt) });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, content);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (!live(t)) return;
      setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? 'The host did not confirm the permission rules change. Check its original outcome; it will not be sent again.'
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'permission rules') });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); onBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!live(t)) return;
      setIntent({ token: t, value: { ...original, receipt } }); setNotice({ token: t, value: permissionsReceipt(receipt) });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, original.expected);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: 'The original permission rules outcome is unavailable. Nothing was sent again.' });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  return <section aria-label="Host permission rules" className="space-y-3 mt-5">
    <h3 className="text-sm font-medium">Permission rules on the host</h3>
    {!connected ? <p className="text-xs text-ctp-subtext0">Reconnect and read permission rules from the selected host.</p>
      : !selected ? <p className="text-xs text-ctp-subtext0">{failedToken === token ? 'Permission rules are unavailable on this host. No empty rules were substituted.' : 'Reading the complete permission rules from the host…'}</p> : null}
    {selected && connected && <RemoteAgentPermissionsDraft key={selected.serial} source={selected.data}
      scopeId={identity} active={live(token)} busy={busy || disabled || pending || blockedToken === token} onDirty={value => { setDirty(value); onDirty(value); }} onSave={(content, revision) => { void apply(content, revision); }} />}
    {selected && blockedToken === token && !pending && !busy && <p className="text-xs text-ctp-subtext0">Read current permission rules before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy} onClick={() => {
        if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined);
        void load(t, undefined, !pending).finally(() => { if (live(t)) setBusyToken(undefined); });
      }}>{dirty ? 'Discard draft and read current permission rules' : 'Read current permission rules'}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original permission rules outcome</Button>}
    </div>
    {error?.token === token && <p role="alert" className="text-xs text-ctp-error">{error.value}</p>}
    {notice?.token === token && <p role="status" className="text-xs text-ctp-subtext0">{notice.value}</p>}
  </section>;
}


export function RemoteAgentPermissions({ agent, disabled, onDirty, onBusy }: { agent: Agent; disabled: boolean; onDirty(value: boolean): void; onBusy(value: boolean): void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <AgentPermissionsField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={JSON.stringify([human, agent.orchestrator, agent.worktreePath])}
    connected={selected?.state === 'connected' && !selected.needsPairing} current={() => remoteHumanLifetime(host) === human} disabled={disabled} onDirty={onDirty} onBusy={onBusy} />;
}
