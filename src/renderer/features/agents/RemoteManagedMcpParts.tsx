import { inputClass } from './agentSettingsUi';
import { ManagedMcpEditor, parseArgs, parseEnvVars } from '../managed/ManagedMcpEditor';
import { CLUBHOUSE_MCP_PART_ID, CLUBHOUSE_PART_ALWAYS_ON } from '../../../shared/managed-agents-types';
import { cleanedManagedMcpDraft, isLocalManagedMcpAdmission, isManagedMcpDraft, isManagedMcpView, type LocalManagedMcpView, type ManagedMcpAdmission, type ManagedMcpDraft, type ManagedMcpView } from '../../../shared/remote-managed-mcps';
import { RemotePartActions, RemotePartField, usePartDraft, type RemotePartDraftProps, type RemotePartFieldProps, type RemotePartKind, type RemotePartPort } from './RemoteManagedPartEditor';

const empty: ManagedMcpDraft = { name: '', description: '', content: { serverKey: '', transport: 'stdio', command: '', args: [], envVars: [] } };
const draftOf = (view: ManagedMcpView) => view.part ? { name: view.part.name, description: view.part.description, content: view.part.content } : empty;
/** Pure draft state; only the owning human click starts review/submit. */
export function RemoteMcpDraft(props: RemotePartDraftProps<ManagedMcpDraft, ManagedMcpView>) {
  const { source } = props, original = draftOf(source);
  const initial = { value: original, argsText: (original.content.args ?? []).join('\n'), envText: (original.content.envVars ?? []).join(', ') };
  // Arguments and variables stay as typed until they are saved.
  const parsed = (entry: typeof initial): ManagedMcpDraft => ({ ...entry.value, content: { ...entry.value.content, ...(entry.value.content.transport === 'stdio' && entry.argsText !== initial.argsText && { args: parseArgs(entry.argsText) }), ...(entry.envText !== initial.envText && { envVars: parseEnvVars(entry.envText) }) } });
  const draft = usePartDraft(props, initial, entry => JSON.stringify(cleanedManagedMcpDraft(parsed(entry)))), { entry: data, readonly, edit } = draft, value = parsed(data);
  const valid = !!value.name.trim() && isManagedMcpDraft(value) && !!value.content.serverKey.trim() && !!(value.content.transport === 'stdio' ? value.content.command?.trim() : value.content.url?.trim());
  return <div className="space-y-3" data-testid="remote-mcp-draft">
    <label className="block">Name<input aria-label="MCP name" className={inputClass} value={value.name} disabled={readonly} onChange={e => edit({ ...data, value: { ...data.value, name: e.target.value } })} /></label>
    <label className="block">Description<input aria-label="MCP description" className={inputClass} value={value.description} disabled={readonly} onChange={e => edit({ ...data, value: { ...data.value, description: e.target.value } })} /></label>
    <ManagedMcpEditor value={{ kind: 'mcp', ...data.value.content }} argsText={data.argsText} envText={data.envText} disabled={readonly}
      onChange={next => { const { kind: _kind, ...content } = next; edit({ ...data, value: { ...data.value, content } }); }}
      onArgsText={argsText => edit({ ...data, argsText })} onEnvText={envText => edit({ ...data, envText })} />
    {source.part?.id === CLUBHOUSE_MCP_PART_ID && <p>{CLUBHOUSE_PART_ALWAYS_ON}</p>}
    <RemotePartActions source={source} noun="MCP server" short="MCP" impactId="remote-mcp-impact" copyable={source.part?.id !== CLUBHOUSE_MCP_PART_ID} draft={draft} value={value} valid={valid} onAction={props.onAction} />
  </div>;
}

type ManagedMcpsPort = RemotePartPort<ManagedMcpDraft, LocalManagedMcpView, ManagedMcpAdmission>;
const mcp: RemotePartKind<ManagedMcpDraft, LocalManagedMcpView, ManagedMcpAdmission> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.managedMcpsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.managedMcpsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.managedMcpsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.managedMcpsOutcome(host, target, operation),
  },
  noun: 'MCP server', short: 'MCP', label: 'Host managed MCP', title: 'Managed MCP server on the host', newTitle: 'New managed MCP server on the host', unavailable: 'MCP unavailable.',
  prefix: 'managed_mcps', refused: 'The host refused the MCP server. Check its fields. Your draft is still here.',
  transferBusy: 'This MCP transfer cannot be staged right now. It may exceed transfer capacity or the host may be busy. Your draft is unchanged.',
  isView: isManagedMcpView, draftOf, clean: cleanedManagedMcpDraft, cleansCopies: true, Draft: RemoteMcpDraft,
  isAdmission: (value, change) => isLocalManagedMcpAdmission(value, change),
  sameContent: (onHost, expected) => JSON.stringify(cleanedManagedMcpDraft(onHost).content) === JSON.stringify(cleanedManagedMcpDraft(expected).content),
};
export const ManagedMcpField = (props: RemotePartFieldProps<ManagedMcpsPort>) => <RemotePartField {...props} kind={mcp} />;
