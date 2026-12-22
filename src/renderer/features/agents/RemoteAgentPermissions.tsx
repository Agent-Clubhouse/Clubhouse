import { textareaClass } from './agentSettingsUi';
import { isAgentPermissionsText, isAgentPermissionsView, type AgentPermissionsAdmission, type AgentPermissionsReceipt, type AgentPermissionsTarget, type LocalAgentPermissionsView } from '../../../shared/remote-agent-permissions';
import { isPermissionRules, permissionRulesFromLines } from '../../../shared/permission-rules';
import { DraftButtons, RemoteFileField, useOwnedDraft, useRemoteAgentScope, type RemoteAgentEditorProps, type RemoteDraftProps, type RemoteDraftSource, type RemoteFileFieldProps, type RemoteFileKind, type RemoteFilePort } from './RemoteFileEditor';

export interface RemotePermissionsSource extends RemoteDraftSource { missing: boolean }
/** Lines use the same trim/filter conversion as the local permissions editor. */
export function RemoteAgentPermissionsDraft({ source, scopeId, active, busy = false, onDirty, onSave }: RemoteDraftProps<RemotePermissionsSource>) {
  const { draft, owned, change, discard } = useOwnedDraft<{ allow: string; deny: string }>([JSON.stringify([scopeId, active, source])], onDirty);
  const rules: unknown = JSON.parse(source.content);
  const valid = isPermissionRules(rules);
  const base = valid ? { allow: (rules.allow ?? []).join('\n'), deny: (rules.deny ?? []).join('\n') } : { allow: '', deny: '' };
  const value = draft ?? base;
  const dirty = value.allow !== base.allow || value.deny !== base.deny;
  const content = JSON.stringify(permissionRulesFromLines(value.allow, value.deny));
  const fits = isAgentPermissionsText(content), editable = active && source.editable && !busy && valid, canSave = editable && dirty && fits;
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
          if (!editable || !owned()) return;
          const next = { ...value, [key]: event.target.value }; change(next, next.allow !== base.allow || next.deny !== base.deny);
        }} />
    </div>)}
    {!fits && <p role="alert">The complete rules exceed the transport limit. Edit them on that computer. Your draft has not been shortened.</p>}
    <DraftButtons noun="permission rules" canSave={canSave} canDiscard={active && !busy && dirty} onSave={() => { if (canSave && owned()) onSave(content, source.revision); }} onDiscard={discard} />
  </section>;
}

export type AgentPermissionsPort = RemoteFilePort<AgentPermissionsTarget, LocalAgentPermissionsView, AgentPermissionsAdmission, AgentPermissionsReceipt>;
const permissions: RemoteFileKind<AgentPermissionsTarget, LocalAgentPermissionsView, AgentPermissionsAdmission, AgentPermissionsReceipt> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.agentPermissionsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.agentPermissionsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.agentPermissionsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.agentPermissionsOutcome(host, target, operation),
  },
  noun: 'permission rules', title: 'Permission rules on the host', differ: 'differ',
  reading: 'Reading the complete permission rules from the host…',
  unavailable: 'Permission rules are unavailable on this host. No empty rules were substituted.',
  isView: isAgentPermissionsView, Draft: RemoteAgentPermissionsDraft, reportsUnknown: true, lockAfterFailedRead: true,
  same: (onHost, saved) => JSON.stringify(JSON.parse(onHost)) === JSON.stringify(JSON.parse(saved)),
  readFailure: (code, again) => code === 'agent_permissions_too_large' ? 'The complete rules exceed the transport limit. Edit them on that computer.'
    : again ? 'Permission rules could not be read again. Your draft is still here.' : 'Permission rules are unavailable on the selected host. No empty rules were substituted.',
};
export const AgentPermissionsField = (props: RemoteFileFieldProps<AgentPermissionsTarget, AgentPermissionsPort>) => <RemoteFileField {...props} kind={permissions} />;

export function RemoteAgentPermissions({ agent, ...page }: RemoteAgentEditorProps) {
  const scope = useRemoteAgentScope(agent);
  return scope ? <AgentPermissionsField {...scope} {...page} /> : null;
}
