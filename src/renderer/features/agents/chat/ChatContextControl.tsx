import { Button } from '../../../components/Button';
import { formatTokens } from './view-model';
import { CompactControlTrigger, ControlPopover, ControlDetails, controlFieldClass } from './CompactControl';
import { GaugeIcon } from './icons';
import { contextRequestState } from '../../../../shared/chat/context-request';
import { providerDescriptor } from '../../../../shared/providers/descriptors';
import { useEffect, useRef, useState } from 'react';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { formatContextChoice } from '../../../../shared/context-window';
import type { ChatSessionView } from '../../../stores/chatStore';
import { useProjectStore } from '../../../stores/projectStore';
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { remoteCommand, remoteRead } from '../../../services/remote-commands';
import { useRemoteHumanLifetime } from '../../actions/remoteHumanLifetime';
import { useContextWindowOptions } from '../../../hooks/useContextWindowOptions';
import { ContextWindowSelect, contextWindowHelp } from '../ContextWindowField';

type Props = { agent: Agent; state: ChatSessionView; disabled?: boolean };
type RemoteSaved = { agentId: string; projectId: string; sleeping: boolean; settings: Record<string, { value: string | number | null; editable: 'always' | 'sleeping' | 'never'; choices?: { id: string; label: string }[] }> };
type Saved = { choice: string | null; config?: DurableAgentConfig; remote?: RemoteSaved };
export function ChatContextControl(props: Props) {
  const path = useProjectStore(s => !isRemoteProjectId(props.agent.projectId) ? s.projects.find(p => p.id === props.agent.projectId)?.path : undefined);
  const lifetime = useRemoteHumanLifetime(parseNamespacedId(props.agent.id)?.satelliteId ?? '');
  return <ContextControl key={JSON.stringify([props.agent.id, props.agent.projectId, path, props.state.sessionId, lifetime])} {...props} path={path} />;
}
function ContextControl({ agent, state, disabled, path }: Props & { path?: string }) {
  const address = parseNamespacedId(agent.id);
  const trigger = useRef<HTMLButtonElement>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const alive = useRef(true);
  const pending = useRef(false);
  const generation = useRef(0);
  const options = useContextWindowOptions(open && !!saved?.config, path, saved?.config?.orchestrator, saved?.config?.model);
  const read = async (): Promise<Saved> => {
    if (path) {
      const config = await window.clubhouse.agent.getDurableConfig(path, agent.id);
      if (!config || config.id !== agent.id) throw new Error('Unavailable');
      return { config, choice: config.contextWindow ?? null };
    }
    if (address) {
      const result = await remoteRead<RemoteSaved>(address.satelliteId, 'agent-settings', address.agentId);
      const project = parseNamespacedId(agent.projectId);
      const value = result.settings?.contextWindow?.value;
      if (result.agentId !== address.agentId || project?.satelliteId !== address.satelliteId || result.projectId !== project.agentId || value !== null && typeof value !== 'string') throw new Error('Unavailable');
      return { remote: result, choice: typeof value === 'string' ? value : null };
    }
    throw new Error('Unavailable');
  };
  useEffect(() => {
    alive.current = true;
    const refresh = async () => {
      if (pending.current) return;
      const seq = ++generation.current;
      try { const result = await read(); if (alive.current && seq === generation.current && !pending.current) setSaved(result); }
      catch {
        // telemetry-exempt: read only; a failed read shows the saved choice as unknown.
        if (alive.current && seq === generation.current && !pending.current) setSaved(null);
      }
    };
    void refresh();
    const off = window.clubhouse.managed?.onChanged?.(() => { void refresh(); });
    return () => { alive.current = false; off?.(); };
  }, []);
  const change = async (choice: string | null) => {
    if (!saved || pending.current || disabled) return;
    generation.current++;
    pending.current = true; setBusy(true); setNote('Saving');
    try {
      if (path && saved.config) await window.clubhouse.agent.updateDurableConfig(path, agent.id, { contextWindow: choice });
      else if (address && saved.remote) await remoteCommand(address.satelliteId, { type: 'agent.update', agentId: address.agentId, contextWindow: choice });
      else throw new Error('Unavailable');
      if (!alive.current) return;
      const result = await read();
      if (result.choice !== choice || saved.config && result.config?.createdAt !== saved.config.createdAt) throw new Error('Readback differs');
      if (alive.current) { setSaved(result); setNote('Saved for the next start or restart. The current session is unchanged.'); }
    } catch {
      // telemetry-exempt: fixed copy; a readback failure can follow a committed save, so it says not confirmed, never not saved, and asks for a re-read before retrying.
      if (alive.current) setNote('Save failed or was not confirmed. Read the saved choice again before retrying.');
    }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  };
  if (agent.kind !== 'durable') return null;
  const field = saved?.remote?.settings.contextWindow;
  const canEdit = field && field.editable !== 'never' && (field.editable === 'always' || saved?.remote?.sleeping);
  const request = state.contextRequest;
  const reportedLimit = state.contextLimits?.effectiveTokens ?? state.usage.context?.size;
  const activation = saved?.config && providerDescriptor(saved.config.orchestrator)?.supportsContextTierRequest
    ? contextRequestState(saved.choice, saved.config.model ?? null, state.model, request, options, state.contextLimits?.effectiveTokens ?? state.usage.context?.size)
    : 'not confirmed';
  return <div className="relative text-xs">
    <CompactControlTrigger ref={trigger} icon={<GaugeIcon />} onClick={() => setOpen(!open)} aria-label="Context" aria-haspopup="dialog" aria-expanded={open}>{reportedLimit ? formatTokens(reportedLimit) : 'Context'}</CompactControlTrigger>
    {open && <ControlPopover label="Context settings" summary="Save Context for the next start or restart. The current session is unchanged." trigger={trigger} onClose={() => setOpen(false)} busy={busy}>
      <ControlDetails label="Saved, requested and reported Context">
      <table><tbody>
        <tr><th className="text-left pr-3">Saved</th><td>{saved ? saved.choice ? formatContextChoice(saved.choice) : 'CLI default' : 'Unknown'}</td></tr>
        <tr><th className="text-left pr-3">Requested at {request?.operation === 'resume' ? 'resume' : 'start'}</th><td>{request ? request.tier ? formatContextChoice(request.tier) : 'CLI default' : 'Unknown'}</td></tr>
        <tr><th className="text-left pr-3">Requested model</th><td>{request?.model ?? 'Unknown'}</td></tr>
        <tr><th className="text-left pr-3">Reported limit</th><td>{state.contextLimits?.effectiveTokens ?? state.usage.context?.size ?? 'Unknown'}</td></tr>
        <tr><th className="text-left pr-3">Tier activation</th><td>{activation === 'active' ? 'Active' : activation === 'waiting' ? 'Waiting for next start or restart' : 'Unknown (not confirmed)'}</td></tr>
      </tbody></table>
      </ControlDetails>
      <p className="px-2">Persist for this agent</p>
      {saved?.config && <><ContextWindowSelect options={options} value={saved.choice ?? undefined} disabled={disabled || busy} className={controlFieldClass} onChange={choice => { void change(choice); }} /><p>{contextWindowHelp(options)}</p></>}
      {field && <select className={controlFieldClass} aria-label="Context" value={saved?.choice ?? ''} disabled={!canEdit || busy || disabled || !field.choices} onChange={e => { void change(e.target.value || null); }}><option value="">Host default</option>{field.choices?.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select>}
      <div className="border-t border-surface-0 pt-1.5"><Button kind="quiet" disabled={busy} onClick={() => {
        const seq = ++generation.current;
        void read().then(result => { if (alive.current && seq === generation.current) { setSaved(result); setNote(''); } }, () => { if (alive.current && seq === generation.current) { setSaved(null); setNote('Saved choice unavailable.'); } });
      }}>Read saved choice</Button></div>
      <p role="status">{note}</p>
    </ControlPopover>}
  </div>;
}
