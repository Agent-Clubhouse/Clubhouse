import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { isAgentProviderSkillsInventory, isAgentProviderSkillsText, isAgentProviderSkillsView, type AgentProviderSkillsAdmission, type AgentProviderSkillsAgent, type AgentProviderSkillsInventory,
  type AgentProviderSkillsReceipt, type AgentProviderSkillsTarget, type LocalAgentProviderSkillsView } from '../../../shared/remote-agent-provider-skills';
import { RemoteFileField, useRemoteAgentScope, type RemoteAgentEditorProps, type RemoteDraftProps, type RemoteDraftSource, type RemoteFileFieldProps, type RemoteFileKind, type RemoteFilePort } from './RemoteFileEditor';
import { RemoteTextDraft } from './RemoteTextDraft';

export type RemoteProviderSkillsSource = RemoteDraftSource;
export function RemoteAgentProviderSkillsDraft(props: RemoteDraftProps<RemoteProviderSkillsSource>) {
  return <RemoteTextDraft {...props} id="remote-agent-provider-skills" label="Skill file" noun="skills" text="Skill text" isText={isAgentProviderSkillsText} />;
}

export type AgentProviderSkillsPort = RemoteFilePort<AgentProviderSkillsTarget, LocalAgentProviderSkillsView, AgentProviderSkillsAdmission, AgentProviderSkillsReceipt>;
const skills: RemoteFileKind<AgentProviderSkillsTarget, LocalAgentProviderSkillsView, AgentProviderSkillsAdmission, AgentProviderSkillsReceipt> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.agentProviderSkillsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.agentProviderSkillsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.agentProviderSkillsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.agentProviderSkillsOutcome(host, target, operation),
  },
  noun: 'skills', title: 'Skill file on the host', differ: 'differ',
  reading: 'Reading complete skills from the host…',
  unavailable: 'Complete skills are unavailable for this host or agent. Only existing files owned by ordinary agents can be edited here.',
  isView: isAgentProviderSkillsView, Draft: RemoteAgentProviderSkillsDraft, reportsUnknown: true,
  readFailure: (_code, again) => again ? 'Skill file could not be read again. Your draft is still here.' : undefined,
};
export const AgentProviderSkillsField = (props: RemoteFileFieldProps<AgentProviderSkillsTarget, AgentProviderSkillsPort>) => <RemoteFileField {...props} kind={skills} />;

type Owned<T> = { token: symbol; value: T };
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
export function RemoteAgentProviderSkills({ agent, ...page }: RemoteAgentEditorProps) {
  const scope = useRemoteAgentScope(agent);
  return scope ? <ProviderSkillsInventoryField {...scope} {...page} /> : null;
}
