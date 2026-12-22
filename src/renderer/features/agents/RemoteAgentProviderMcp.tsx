import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { textareaClass } from './agentSettingsUi';
import { Button } from '../../components/Button';
import { isAgentProviderMcpText } from '../../../shared/remote-agent-provider-mcp';
import { isAgentProviderMcpView, type AgentProviderMcpTarget, type LocalAgentProviderMcpView, type LocalAgentProviderMcpChange,
  type AgentProviderMcpAdmission, type AgentProviderMcpReceipt } from '../../../shared/remote-agent-provider-mcp';
import { validateCodexMcpReplacement } from '../../../shared/codex-mcp-edit';
import { diffTexts } from './chat/view-model';
import { parseMcpJson } from '../../../shared/mcp-config';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import type { Agent } from '../../../shared/types';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { describeReceipt, describeRefusal, refusalCode, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';

/** Editor-only data. Remote request/receipt wiring uses the landed shared operation contract. */
export interface RemoteProviderMcpSource {
  revision: string;
  content: string;
  provider: string;
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
  editable: boolean;
  missing: boolean;
  warning?: string;
}

/** No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteAgentProviderMcpDraft({ source, scopeId, active, busy = false, onDirty, onSave }: {
  source: RemoteProviderMcpSource;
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
  const codex = providerDescriptor(source.provider)?.providerLocalMcpFile?.format === 'toml';
  let jsonValid = true; try { if (codex) validateCodexMcpReplacement(source.content, content); else parseMcpJson(content); } catch { jsonValid = false; /* telemetry-exempt: parser may contain private server values. */ }
  const dirty = content !== source.content, fits = isAgentProviderMcpText(content), valid = fits && jsonValid;
  const diff = useMemo(() => codex && dirty && valid ? diffTexts(source.content, content) : [], [codex, dirty, valid, source.content, content]);
  const editable = active && source.editable && !busy;
  useLayoutEffect(() => {
    setDraft(undefined); onDirty(false);
    return () => onDirty(false);
  }, [token]);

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
        if (!editable || owner.current.token !== token) return;
        setDraft({ token, content: next }); onDirty(next !== source.content);
      }} />
    {codex && <p className="text-xs text-ctp-subtext0">Edit existing MCP values only. Keep unrelated settings, comments and formatting unchanged, as in the local Codex editor.</p>}
    {codex && dirty && valid && <section aria-label="Review MCP changes"><p className="text-xs text-ctp-subtext0">Review these changes before saving on the host.</p><pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs font-mono">{diff.map(line => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '} ${line.text}`).join('\n')}</pre></section>}
    {!source.editable && <p className="text-xs text-ctp-subtext0">The host currently locks MCP definition editing.</p>}
    {!valid && <p role="alert">{!fits ? 'This definition is too large to edit remotely; edit it on that computer. The draft has not been shortened.' : codex ? 'Enter valid Codex MCP TOML. Only existing MCP values may change; keep all other text unchanged.' : 'Enter a valid MCP JSON definition before saving. The original text is available for repair.'}</p>}
    <div className="flex gap-2">
      <Button disabled={!editable || !dirty || !valid} onClick={() => {
        if (editable && dirty && valid && owner.current.token === token) onSave(content, source.revision);
      }}>Save MCP definition</Button>
      <Button kind="quiet" disabled={!active || busy || !dirty} onClick={() => {
        if (owner.current.token !== token) return;
        setDraft(undefined); onDirty(false);
      }}>Discard MCP definition</Button>
    </div>
    {dirty && <p className="text-xs text-ctp-subtext0">Unsaved MCP definition. Saving here changes only this file.</p>}
  </section>;
}

export interface AgentProviderMcpPort {
  read(host: string, target: AgentProviderMcpTarget): Promise<LocalAgentProviderMcpView>;
  review(host: string, change: LocalAgentProviderMcpChange): Promise<AgentProviderMcpAdmission>;
  submit(host: string, target: AgentProviderMcpTarget, admission: { operation: string; admission: string }): Promise<AgentProviderMcpReceipt>;
  status(host: string, target: AgentProviderMcpTarget, operation: string): Promise<AgentProviderMcpReceipt>;
}
const port: AgentProviderMcpPort = {
  read: (host, target) => window.clubhouse.annexClient.agentProviderMcpRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.agentProviderMcpReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.agentProviderMcpSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.agentProviderMcpOutcome(host, target, operation),
};
type Owned<T> = { token: symbol; value: T };
function mcpReceipt(receipt: AgentProviderMcpReceipt): string {
  const result = receipt.result;
  const cleanup = result?.cleanupFailed ? ' A temporary file could not be safely cleaned up on the host.' : '';
  if (result?.saved === false && result.directoriesCreated === true && result.fileWritten === false) return 'The host created a parent folder but did not write the MCP file. Read current state before making a new choice.' + cleanup;
  return describeReceipt(receipt, 'MCP definition') + cleanup;
}
interface ProviderMcpIntent { operation: string; expected: string; receipt?: AgentProviderMcpReceipt }
const ignore = (_value: boolean) => {};
const stillHere = () => true;

/** All text and outcome state stays inside this selected view; no cross-host/draft or private row cache. */
export function AgentProviderMcpField({ host, target, generation, connected, disabled = false, current = stillHere, onDirty = ignore, onBusy = ignore, api = port }: {
  host: string; target: AgentProviderMcpTarget; generation: string; connected: boolean; disabled?: boolean;
  current?(): boolean; onDirty?(dirty: boolean): void; onBusy?(busy: boolean): void; api?: AgentProviderMcpPort;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), serial = useRef(0);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (original: symbol) => mounted.current && owner.current.token === original && connected && current();
  const [source, setSource] = useState<Owned<{ data: LocalAgentProviderMcpView; serial: number }>>();
  const [busyToken, setBusyToken] = useState<symbol>();
  const [blockedToken, setBlockedToken] = useState<symbol>();
  const [failedToken, setFailedToken] = useState<symbol>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<Owned<string>>(), [notice, setNotice] = useState<Owned<string>>();
  const [intent, setIntent] = useState<Owned<ProviderMcpIntent>>();
  const selected = source?.token === token ? source.value : undefined, original = intent?.token === token ? intent.value : undefined;
  const knownFileUnwritten = original?.receipt?.result?.saved === false && original.receipt.result.fileWritten === false && original.receipt.result.directoriesCreated === true;
  const busy = busyToken === token, pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null && !knownFileUnwritten);
  useLayoutEffect(() => { onBusy(busy || pending); }, [busy, pending]);
  const load = async (t: symbol, confirm?: string, unlock = true) => {
    try {
      const next = await api.read(host, target), { readProof, ...view } = next;
      if (!live(t)) return;
      if (!isAgentProviderMcpView(view, target) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unsupported');
      if (confirm !== undefined && next.content !== confirm) {
        setError({ token: t, value: 'The host applied the original change, but the current MCP definition differs. Your draft is still here; read the current file before choosing again.' }); return;
      }
      setSource({ token: t, value: { data: next, serial: ++serial.current } }); setFailedToken(undefined);
      if (unlock) setBlockedToken(undefined);
    } catch (reason) {
      // telemetry-exempt: unsupported/retired source; no native path, private response or parser error is shown.
      if (live(t)) {
        setFailedToken(t);
        const code = refusalCode(reason);
        if (selected) setBlockedToken(t);
        if (selected || code === 'agent_provider_mcp_too_large' || code === 'agent_provider_mcp_linked_file') setError({ token: t, value: code === 'agent_provider_mcp_too_large' ? 'This definition is too large to edit remotely; edit it on that computer.'
          : code === 'agent_provider_mcp_linked_file' ? 'This MCP definition is a symbolic or hard link. This remote editor refuses linked files; edit it on that computer.'
          : selected ? 'MCP definition could not be read again. Your draft is still here.' : 'The selected host cannot share this provider-local definition. No local file was substituted.' });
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
      setNotice({ token: t, value: mcpReceipt(receipt) });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, content);
    } catch (reason) {
      // telemetry-exempt: converted to a bounded refusal/outcome message; never log private native or response details.
      if (!live(t)) return;
      setError({ token: t, value: reason instanceof ReviewedOperationError && reason.posted
        ? 'The host did not confirm the MCP definition change. Check its original outcome; it will not be sent again.'
        : describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'MCP definition') });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  const checkOriginal = async () => {
    if (!original || busy || !live(token)) return;
    const t = token; setBusyToken(t); onBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!live(t)) return;
      setIntent({ token: t, value: { ...original, receipt } }); setNotice({ token: t, value: mcpReceipt(receipt) });
      if (receipt.state === 'settled' && receipt.applied === true) await load(t, original.expected);
    } catch {
      // telemetry-exempt: unavailable is not evidence of non-application; preserve the original id, with no replay.
      if (live(t)) setError({ token: t, value: 'The original MCP definition outcome is unavailable. Nothing was sent again.' });
    } finally { if (live(t)) { setBusyToken(undefined); onBusy(false); } }
  };
  return <section aria-label="Host MCP definition" className="space-y-3 mt-5">
    <h3 className="text-sm font-medium">MCP definition on the host</h3>
    {!connected ? <p className="text-xs text-ctp-subtext0">Reconnect and read MCP definition from the selected host.</p>
      : !selected ? <p className="text-xs text-ctp-subtext0">{failedToken === token ? 'The complete MCP definition is unavailable for this host or agent. Only provider-local JSON and existing Codex MCP TOML definitions for ordinary agents are supported here. Linked files must be edited on that computer.' : 'Reading the complete MCP definition from the host…'}</p> : null}
    {selected && connected && <RemoteAgentProviderMcpDraft key={selected.serial} source={selected.data}
      scopeId={identity} active={live(token)} busy={busy || disabled || pending || blockedToken === token} onDirty={value => { setDirty(value); onDirty(value); }} onSave={(content, revision) => { void apply(content, revision); }} />}
    {selected && blockedToken === token && !pending && !busy && <p className="text-xs text-ctp-subtext0">Read current MCP definition before choosing another change.</p>}
    <div className="flex gap-2">
      <Button kind="quiet" disabled={!connected || busy} onClick={() => {
        if (!live(token)) return; const t = token; setBusyToken(t); setError(undefined);
        void load(t, undefined, !pending).finally(() => { if (live(t)) setBusyToken(undefined); });
      }}>{dirty ? 'Discard draft and read current MCP definition' : 'Read current MCP definition'}</Button>
      {pending && <Button kind="quiet" disabled={!connected || busy} onClick={() => { void checkOriginal(); }}>Check original MCP definition outcome</Button>}
    </div>
    {error?.token === token && <p role="alert" className="text-xs text-ctp-error">{error.value}</p>}
    {notice?.token === token && <p role="status" className="text-xs text-ctp-subtext0">{notice.value}</p>}
  </section>;
}


export function RemoteAgentProviderMcp({ agent, disabled, onDirty, onBusy }: { agent: Agent; disabled: boolean; onDirty(value: boolean): void; onBusy(value: boolean): void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(value => value.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <AgentProviderMcpField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={JSON.stringify([human, agent.orchestrator, agent.worktreePath])}
    connected={selected?.state === 'connected' && !selected.needsPairing} current={() => remoteHumanLifetime(host) === human} disabled={disabled} onDirty={onDirty} onBusy={onBusy} />;
}
