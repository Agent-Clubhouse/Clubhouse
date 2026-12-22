import { useMemo } from 'react';
import { textareaClass } from './agentSettingsUi';
import { isAgentProviderMcpText, isAgentProviderMcpView, type AgentProviderMcpAdmission, type AgentProviderMcpReceipt, type AgentProviderMcpTarget, type LocalAgentProviderMcpView } from '../../../shared/remote-agent-provider-mcp';
import { validateCodexMcpReplacement } from '../../../shared/codex-mcp-edit';
import { diffTexts } from './chat/view-model';
import { parseMcpJson } from '../../../shared/mcp-config';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { describeReceipt } from '../remote/reviewed-operation';
import { DraftButtons, RemoteFileField, useOwnedDraft, useRemoteAgentScope, type RemoteAgentEditorProps, type RemoteDraftProps, type RemoteDraftSource, type RemoteFileFieldProps, type RemoteFileKind, type RemoteFilePort } from './RemoteFileEditor';

export interface RemoteProviderMcpSource extends RemoteDraftSource { missing: boolean; warning?: string }

/** No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteAgentProviderMcpDraft({ source, scopeId, active, busy = false, onDirty, onSave }: RemoteDraftProps<RemoteProviderMcpSource>) {
  const { draft, owned, change, discard } = useOwnedDraft<string>([scopeId, active, source.revision, source.content, source.provider, source.relative, source.scope], onDirty);
  const content = draft ?? source.content;
  const codex = providerDescriptor(source.provider)?.providerLocalMcpFile?.format === 'toml';
  let jsonValid = true; try { if (codex) validateCodexMcpReplacement(source.content, content); else parseMcpJson(content); } catch { jsonValid = false; /* telemetry-exempt: parser may contain private server values. */ }
  const dirty = content !== source.content, fits = isAgentProviderMcpText(content), valid = fits && jsonValid;
  const diff = useMemo(() => codex && dirty && valid ? diffTexts(source.content, content) : [], [codex, dirty, valid, source.content, content]);
  const editable = active && source.editable && !busy, canSave = editable && dirty && valid;
  if (!active) return <p className="text-xs text-ctp-subtext0">Read MCP definition again after reconnecting to the selected host.</p>;
  if (!isAgentProviderMcpText(source.content)) return <p role="alert">The host did not return a complete supported MCP definition. Read again.</p>;
  return <section aria-label="Remote MCP definition" className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
    <p className="text-xs text-ctp-subtext0">{source.scope === 'shared-project-root'
      ? 'This is the shared project root. Agents using this root share this MCP definition.'
      : 'This is the selected agent folder. Agents using this folder share this MCP definition.'}</p>
    {source.missing && <p className="text-xs text-ctp-subtext0">No provider-local file exists. This is the local empty default; saving creates the file and any missing parent folder. A local file takes precedence over inherited project defaults, even when its server map is empty.</p>}
    {source.warning && <p role="status" className="text-xs text-ctp-subtext0">{source.warning}</p>}
    <p className="text-xs text-ctp-subtext0">This edits the selected provider’s file for its next start. It does not show whether servers are loaded or connected, probe them, or start them.</p>
    <label htmlFor="remote-agent-provider-mcp" className="text-xs text-ctp-subtext1">{codex ? 'MCP TOML' : 'MCP JSON'}</label>
    <textarea id="remote-agent-provider-mcp" className={`${textareaClass} min-h-80 w-full font-mono`} spellCheck={false} value={content} disabled={!editable}
      onChange={event => {
        // Textareas normalize line endings. Retain a native CRLF document's convention.
        const next = codex && source.content.includes('\r\n') && !source.content.replace(/\r\n/g, '').includes('\n')
          ? event.target.value.replace(/\r?\n/g, '\r\n') : event.target.value;
        if (editable && owned()) change(next, next !== source.content);
      }} />
    {codex && <p className="text-xs text-ctp-subtext0">Edit existing MCP values only. Keep unrelated settings, comments and formatting unchanged, as in the local Codex editor.</p>}
    {codex && dirty && valid && <section aria-label="Review MCP changes"><p className="text-xs text-ctp-subtext0">Review these changes before saving on the host.</p><pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs font-mono">{diff.map(line => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '} ${line.text}`).join('\n')}</pre></section>}
    {!source.editable && <p className="text-xs text-ctp-subtext0">The host currently locks MCP definition editing.</p>}
    {!valid && <p role="alert">{!fits ? 'This definition is too large to edit remotely; edit it on that computer. The draft has not been shortened.' : codex ? 'Enter valid Codex MCP TOML. Only existing MCP values may change; keep all other text unchanged.' : 'Enter a valid MCP JSON definition before saving. The original text is available for repair.'}</p>}
    <DraftButtons noun="MCP definition" canSave={canSave} canDiscard={active && !busy && dirty} onSave={() => { if (canSave && owned()) onSave(content, source.revision); }} onDiscard={discard} />
    {dirty && <p className="text-xs text-ctp-subtext0">Unsaved MCP definition. Saving here changes only this file.</p>}
  </section>;
}

/** The host made a parent folder and then did not write the file: nothing is left to wait for. */
const onlyFolderCreated = ({ result }: AgentProviderMcpReceipt) => result?.saved === false && result.directoriesCreated === true && result.fileWritten === false;
function mcpReceipt(receipt: AgentProviderMcpReceipt): string {
  const cleanup = receipt.result?.cleanupFailed ? ' A temporary file could not be safely cleaned up on the host.' : '';
  return (onlyFolderCreated(receipt) ? 'The host created a parent folder but did not write the MCP file. Read current state before making a new choice.' : describeReceipt(receipt, 'MCP definition')) + cleanup;
}
export type AgentProviderMcpPort = RemoteFilePort<AgentProviderMcpTarget, LocalAgentProviderMcpView, AgentProviderMcpAdmission, AgentProviderMcpReceipt>;
const definition: RemoteFileKind<AgentProviderMcpTarget, LocalAgentProviderMcpView, AgentProviderMcpAdmission, AgentProviderMcpReceipt> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.agentProviderMcpRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.agentProviderMcpReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.agentProviderMcpSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.agentProviderMcpOutcome(host, target, operation),
  },
  noun: 'MCP definition', title: 'MCP definition on the host', differ: 'differs',
  reading: 'Reading the complete MCP definition from the host…',
  unavailable: 'The complete MCP definition is unavailable for this host or agent. Only provider-local JSON and existing Codex MCP TOML definitions for ordinary agents are supported here. Linked files must be edited on that computer.',
  isView: isAgentProviderMcpView, Draft: RemoteAgentProviderMcpDraft, reportsUnknown: true, lockAfterFailedRead: true,
  isFinal: onlyFolderCreated, describe: mcpReceipt,
  readFailure: (code, again) => code === 'agent_provider_mcp_too_large' ? 'This definition is too large to edit remotely; edit it on that computer.'
    : code === 'agent_provider_mcp_linked_file' ? 'This MCP definition is a symbolic or hard link. This remote editor refuses linked files; edit it on that computer.'
      : again ? 'MCP definition could not be read again. Your draft is still here.' : undefined,
};
export const AgentProviderMcpField = (props: RemoteFileFieldProps<AgentProviderMcpTarget, AgentProviderMcpPort>) => <RemoteFileField {...props} kind={definition} />;

export function RemoteAgentProviderMcp({ agent, ...page }: RemoteAgentEditorProps) {
  const scope = useRemoteAgentScope(agent);
  return scope ? <AgentProviderMcpField {...scope} {...page} /> : null;
}
