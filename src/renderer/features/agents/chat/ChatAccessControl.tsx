import { Button } from '../../../components/Button';
import { CompactControlTrigger, ControlPopover, ControlDetails, ControlSelection, controlOptionClass, controlFieldClass } from './CompactControl';
import { ShieldIcon } from './icons';
import { useEffect, useRef, useState } from 'react';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { ACCESS_DESCRIPTIONS, accessLabel, accessLevelsFor, isAccessLevel, isLegacyFreeAgent, startableAccess, type AccessLevel } from '../../../../shared/agent-access';
import { PERMISSION_LEVELS } from '../../../../shared/chat';
import type { ChatSessionView } from '../../../stores/chatStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useAgentStore } from '../../../stores/agentStore';
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { remoteCommand, remoteRead } from '../../../services/remote-commands';
import { useRemoteHumanLifetime } from '../../actions/remoteHumanLifetime';
import type { ChatActions } from './useChatSession';

type Props = { agent: Agent; state: ChatSessionView; actions: ChatActions; disabled?: boolean };
type RemoteSaved = { agentId: string; projectId: string; sleeping: boolean; settings: { access: { value: unknown; editable: 'always' | 'sleeping' | 'never'; choices: { id: AccessLevel }[]; startsAt: AccessLevel } } };
type Saved = { access: AccessLevel; config?: DurableAgentConfig; remote?: RemoteSaved };

/** Each operation belongs to one agent, host connection and session. No effect applies Access. */
export function ChatAccessControl(props: Props) {
  const local = props.agent.kind === 'durable' && !isRemoteProjectId(props.agent.projectId);
  const path = useProjectStore(s => local ? s.projects.find(p => p.id === props.agent.projectId)?.path : undefined);
  const host = parseNamespacedId(props.agent.id)?.satelliteId ?? '';
  const lifetime = useRemoteHumanLifetime(host);
  return <AccessControl key={JSON.stringify([props.agent.id, props.agent.projectId, props.agent.kind, path, props.state.sessionId, lifetime])} {...props} path={path} />;
}

function AccessControl({ agent, state, actions, disabled, path }: Props & { path?: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const address = parseNamespacedId(agent.id);
  const persistable = agent.kind === 'durable' && (!!path || !!address);
  const [scope, setScope] = useState<'persist' | 'session'>(persistable ? 'persist' : 'session');
  const [saved, setSaved] = useState<Saved | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveNote, setSaveNote] = useState('');
  const [liveNote, setLiveNote] = useState('');
  const [requested, setRequested] = useState<AccessLevel | null>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  const reads = useRef(0);
  const latest = useRef({ state, actions });
  latest.current = { state, actions };

  const read = async (): Promise<Saved> => {
    if (path) {
      const config = await window.clubhouse.agent.getDurableConfig(path, agent.id);
      if (!config || config.id !== agent.id || !isAccessLevel(config.access)) throw new Error('Saved Access unavailable');
      return { access: config.access, config };
    }
    if (address) {
      const result = await remoteRead<RemoteSaved>(address.satelliteId, 'agent-settings', address.agentId);
      const project = parseNamespacedId(agent.projectId);
      if (result.agentId !== address.agentId || project?.satelliteId !== address.satelliteId || result.projectId !== project.agentId || !isAccessLevel(result.settings?.access?.value)
        || !isAccessLevel(result.settings.access.startsAt) || !Array.isArray(result.settings.access.choices) || !result.settings.access.choices.every(choice => isAccessLevel(choice?.id))) throw new Error('Saved Access unavailable');
      return { access: result.settings.access.value, remote: result };
    }
    throw new Error('No saved agent');
  };
  const refresh = async () => {
    if (pending.current) return;
    const seq = ++reads.current;
    try {
      const result = await read();
      if (alive.current && seq === reads.current) setSaved(result);
    } catch {
      // telemetry-exempt: the control explicitly reports an unknown saved value.
      if (alive.current && seq === reads.current) setSaved(null);
    } finally {
      if (alive.current && seq === reads.current) setLoaded(true);
    }
  };
  useEffect(() => {
    alive.current = true;
    void refresh();
    const off = window.clubhouse.managed?.onChanged?.(() => { void refresh(); });
    return () => { alive.current = false; reads.current++; off?.(); };
    // The owner key retires the entire control on target/session/host changes.
  }, []);

  const change = async (level: AccessLevel, persist = scope === 'persist') => {
    if (disabled || pending.current || !state.sessionId || persist && !saved) return;
    pending.current = true;
    reads.current++;
    setBusy(true); setRequested(level); setSaveNote(persist ? 'Saving default…' : 'Default unchanged.'); setLiveNote('Applying to this session…');
    const sessionId = state.sessionId;
    const original = saved?.config;
    await Promise.all([
      (async () => {
        if (!persist || !saved) return;
        try {
          if (path && original) await window.clubhouse.agent.updateDurableConfig(path, agent.id, { access: level });
          else if (address && saved.remote) await remoteCommand(address.satelliteId, { type: 'agent.update', agentId: address.agentId, access: level });
          else throw new Error('No saved target');
          const result = await read();
          if ((original && result.config?.createdAt !== original.createdAt) || result.access !== level) throw new Error('Readback differs');
          if (!alive.current) return;
          setSaved(result); setSaveNote('Default saved.');
          useAgentStore.setState(s => {
            const existing = s.agents[agent.id];
            return existing ? { agents: { ...s.agents, [agent.id]: { ...existing, access: level, freeAgentMode: isLegacyFreeAgent(level) || undefined } } } : s;
          });
        } catch {
          // telemetry-exempt: preserve the last confirmed default; do not expose native errors.
          if (alive.current) setSaveNote('Default save failed or was not confirmed. Read the saved default or choose the level again to retry.');
        }
      })(),
      (async () => {
        let note: string;
        if (latest.current.state.level === level) note = 'Session reports this Access.';
        else if (!state.capabilities?.liveLevels.includes(level)) note = 'This session cannot apply that level live. Restart to use the saved default.';
        else {
          try {
            const ok = await actions.setLevel(level, sessionId);
            note = ok ? 'Session change accepted; waiting for its reported Access.' : 'Session change refused or failed. You can retry applying to this session.';
          } catch {
            // telemetry-exempt: a visible partial result remains retryable.
            note = 'Session change not confirmed. You can retry applying to this session.';
          }
        }
        if (alive.current) setLiveNote(note);
      })(),
    ]);
    pending.current = false;
    if (alive.current) setBusy(false);
  };
  const provider = saved?.config?.orchestrator ?? agent.orchestrator ?? state.provider ?? undefined;
  const savedProvider = saved?.config?.orchestrator ?? agent.orchestrator;
  const next = saved?.remote?.settings.access.startsAt ?? (saved && savedProvider ? startableAccess(saved.access, savedProvider, 'chat') : null);
  const choices = scope === 'persist' ? saved?.remote?.settings.access.choices?.map(choice => choice.id).filter(isAccessLevel) ?? accessLevelsFor(provider, 'chat') : state.capabilities?.liveLevels ?? [];
  const levels = PERMISSION_LEVELS.filter(l => l === state.level || choices.includes(l));
  const label = (value: AccessLevel | null) => value ? accessLabel(value) : 'Unknown';
  return <div className="relative max-w-full text-xs text-ctp-subtext1" data-testid="chat-access-control">
    <CompactControlTrigger ref={trigger} icon={<ShieldIcon />} data-testid="chat-level-pill" aria-label="Access" aria-haspopup="dialog" aria-expanded={open}
      disabled={disabled || !persistable && !choices.length} onClick={() => setOpen(v => !v)} title={`${scope === 'persist' ? 'Persist for this agent' : 'Just this session'}. Current session: ${label(state.level)}. Saved default: ${label(saved?.access ?? null)}.`}
      >{label(state.level)}</CompactControlTrigger>
    <span className="sr-only">{scope === 'persist' ? 'Persist for this agent' : 'Just this session'}. Current session: {label(state.level)}. Saved default: {label(saved?.access ?? null)}.</span>
    {open && <ControlPopover label="Access scope" summary={scope === 'persist' ? 'Save for wake and restart, and apply to this session where supported.' : `Just this session. The next start returns to ${label(saved?.access ?? null)}.`} trigger={trigger} onClose={() => setOpen(false)} busy={busy}>
      {/* Detailed feedback belongs in the overlay, not the fixed-height composer toolbar. */}
    {requested && <div role="status"><p>{saveNote}</p><p>{state.level === requested ? 'Session reports the requested Access.' : liveNote}</p></div>}
      <label className="px-2 flex flex-col gap-1">Apply Access <select aria-label="Access scope" disabled={busy} value={scope} onChange={e => setScope(e.target.value as typeof scope)} className={controlFieldClass}>
        {persistable && <option value="persist">Persist for this agent</option>}
        <option value="session">Just this session</option>
      </select></label>

      {next && next !== saved?.access && <p>{saved?.remote ? `The host reports next-start Access ${label(next)}. Saved default ${label(saved.access)}.` : `In Chat with this CLI, the saved ${label(saved?.access ?? null)} level starts at ${label(next)}.`}</p>}
      {!loaded && <p>Reading saved default…</p>}
      {loaded && !saved && agent.kind === 'durable' && <p>Saved default unavailable. Persistence is not confirmed.</p>}
      <ControlDetails label="Saved and current Access"><p>Current session {label(state.level)}</p><p>Saved default {label(saved?.access ?? null)}</p>{requested && <p>Requested {label(requested)}</p>}</ControlDetails>
      <div role="menu" aria-label="Access levels">{levels.map(level => <button key={level} type="button" role="menuitemradio" aria-checked={scope === 'persist' ? saved?.access === level : state.level === level}
        disabled={busy || !choices.includes(level) || scope === 'persist' && !saved}
        className={controlOptionClass(scope === 'persist' ? saved?.access === level : state.level === level)} aria-label={accessLabel(level)} aria-description={ACCESS_DESCRIPTIONS[level]} onClick={() => { void change(level); }}>
          <ControlSelection selected={scope === 'persist' ? saved?.access === level : state.level === level} /><span className="flex flex-col min-w-0"><span>{accessLabel(level)}</span>
          <span className="block text-xs text-ctp-overlay1">{ACCESS_DESCRIPTIONS[level]}</span>
          {state.levelNames?.[level] && <span className="block font-mono text-xs text-ctp-overlay0" data-testid={`chat-level-native-${level}`}>{state.levelNames[level]}</span>}
          </span>
        </button>)}</div>
      <div className="border-t border-surface-0 pt-1.5 flex flex-wrap gap-1">
      {requested && state.level !== requested && state.capabilities?.liveLevels.includes(requested) && <Button kind="quiet" disabled={busy} onClick={() => { void change(requested, false); }}>Apply to this session</Button>}
      <Button kind="quiet" disabled={busy} onClick={() => { void refresh(); }}>Read saved default</Button>
      </div>
    </ControlPopover>}
  </div>;
}
