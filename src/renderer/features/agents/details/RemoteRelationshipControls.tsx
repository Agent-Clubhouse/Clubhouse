import { useEffect, useRef, useState } from 'react';
import { CONNECTION_SWITCHES, NEW_CONNECTION_DISABLED_TOOLS } from '../../../../shared/connection-grants';
import { CONNECTION_SOURCE_LABELS } from '../../../../shared/connection-sources';
import type { RelationshipAction, RelationshipAdmission, RelationshipOutcome, RelationshipSelection, RelationshipView } from '../../../../shared/remote-relationships';

export interface RelationshipControlPort {
  read(host: string, selection: RelationshipSelection): Promise<RelationshipView>;
  admit(host: string, selection: RelationshipSelection, readToken: string, action: RelationshipAction): Promise<RelationshipAdmission>;
  submit(host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome>;
  status(host: string, admission: RelationshipAdmission): Promise<RelationshipOutcome>;
}
interface Session {
  context?: string;
  view?: RelationshipView;
  target: string; twoWay: boolean; allow: string[]; allowBack: string[];
  tools: Record<string, string[]>;
  admission?: RelationshipAdmission; outcome?: RelationshipOutcome;
  previous: Array<{ admission: RelationshipAdmission; outcome: RelationshipOutcome }>;
  freshForNew: boolean; busy: boolean; error?: string;
  confirm?: string;
}
const starts = () => CONNECTION_SWITCHES.filter(t => !NEW_CONNECTION_DISABLED_TOOLS.includes(t.tool)).map(t => t.tool);
const empty = (): Session => ({ target: '', twoWay: true, allow: starts(), allowBack: starts(), tools: {}, previous: [], freshForNew: false, busy: false });
// Drafts and status-only receipts survive host selection changes within this app session.
// This bounded UI cache confers no host authority and never schedules a mutation.
const sessions = new Map<string, Session>();
const directionKey = (from: string, to: string) => JSON.stringify([from, to]);
export function clearRelationshipControlSessionsForTesting() { sessions.clear(); }

export function RemoteRelationshipControls({ host, hostName, selection, generation, connected, port, onChanged }: {
  host: string; hostName: string; selection: RelationshipSelection; generation: string; connected: boolean;
  port: RelationshipControlPort; onChanged?(): void;
}) {
  const key = JSON.stringify([host, selection.projectId, selection.agentId]);
  const [state, setState] = useState<{ key: string; value: Session }>(() => ({ key, value: sessions.get(key) ?? empty() }));
  const stored = state.key === key ? state.value : sessions.get(key) ?? empty();
  const contextKey = JSON.stringify([key, generation, connected]);
  const session = stored.context === contextKey ? stored : { ...stored, view: undefined, freshForNew: false, busy: false };
  const context = useRef(contextKey); context.current = contextKey;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const update = (fn: (old: Session) => Session) => {
    const next = fn(sessions.get(key) ?? (state.key === key ? state.value : empty()));
    if (!sessions.has(key) && sessions.size >= 16) {
      const removable = [...sessions].find(([, value]) => !value.admission && !value.busy);
      if (removable) sessions.delete(removable[0]);
      else return; // Never discard an uncertain receipt to make room for a draft.
    }
    sessions.set(key, next);
    if (mounted.current) setState({ key, value: next });
  };
  const live = () => mounted.current && connected && context.current === contextKey;
  const settled = () => {
    if (sessions.get(key)?.context === contextKey) update(s => ({ ...s, busy: false }));
  };
  const refresh = async (forNew = false) => {
    if (!connected || (sessions.get(key) ?? session).busy) return;
    update(s => ({ ...s, busy: true, error: undefined }));
    try {
      const view = await port.read(host, selection);
      if (live()) update(s => ({ ...s, view, freshForNew: forNew, error: undefined }));
    } catch (error) {
      // telemetry-exempt: the retained draft and visible error reach the human; no local fallback.
      const unsupported = error instanceof Error && error.message.includes('relationships_not_supported');
      if (live()) update(s => ({ ...s, view: undefined, error: unsupported ? `Update ${hostName} to manage its connections.` : `Could not read connections on ${hostName}. Refresh to try again.` }));
    } finally { settled(); }
  };
  useEffect(() => {
    update(s => ({ ...s, context: contextKey, view: undefined, freshForNew: false, busy: false }));
    if (connected) void refresh();
    // The selection/generation is the fence. A read never automatically submits a mutation.
  }, [contextKey]);

  const submit = async (action: RelationshipAction) => {
    const latest = sessions.get(key) ?? session;
    if (!live() || latest.busy || !latest.view || latest.admission && !latest.freshForNew) return;
    if (latest.previous.length >= 16 && latest.previous.every(p => p.outcome.state === 'pending' || p.outcome.state === 'unknown')) {
      update(s => ({ ...s, error: 'Resolve an earlier uncertain change before retaining another intent.' })); return;
    }
    update(s => ({ ...s, busy: true, confirm: undefined, error: undefined }));
    let posted = false;
    try {
      const admission = await port.admit(host, selection, latest.view.readToken, action);
      if (!live()) return; // Host switch after read/admission sends no POST.
      update(s => ({ ...s, admission, outcome: { state: 'unknown' }, freshForNew: false,
        previous: s.admission ? [...s.previous.filter(p => p.outcome.state === 'pending' || p.outcome.state === 'unknown').slice(-15), { admission: s.admission, outcome: s.outcome ?? { state: 'unknown' } }] : s.previous }));
      posted = true;
      const outcome = await port.submit(host, admission);
      if (live()) {
        update(s => ({ ...s, outcome, view: undefined }));
        if (outcome.state === 'completed') {
          onChanged?.();
          try {
            const refreshed = await port.read(host, selection);
            if (live()) update(s => ({ ...s, view: refreshed }));
          } catch {
            // telemetry-exempt: the confirmed mutation remains confirmed; only its readback failed.
            if (live()) update(s => ({ ...s, error: 'The change was confirmed, but current sources could not be read. Refresh connections.' }));
          }
        }
      }
    } catch {
      // telemetry-exempt: after submission, retain the original receipt for status only.
      if (live()) update(s => ({ ...s, error: posted ? 'The host did not confirm this change. Check its status; it will not be submitted again.'
        : 'The host did not admit this change. Refresh and review its current connections.', ...(posted && { outcome: { state: 'unknown' } as RelationshipOutcome }) }));
    } finally { settled(); }
  };
  const status = async (admission = session.admission) => {
    if (!admission || session.busy || !connected) return;
    const applyOutcome = (outcome: RelationshipOutcome) => update(s => s.admission?.id === admission.id ? { ...s, outcome }
      : { ...s, previous: s.previous.map(p => p.admission.id === admission.id ? { ...p, outcome } : p) });
    update(s => ({ ...s, busy: true, error: undefined }));
    try {
      const outcome = await port.status(host, admission);
      if (live()) applyOutcome(outcome);
    } catch {
      // telemetry-exempt: no failed lookup can authorize a repeat mutation.
      if (live()) {
        applyOutcome({ state: 'unknown' });
        update(s => ({ ...s, error: 'The original outcome is still unknown. Review current host state before a separate change.' }));
      }
    } finally { settled(); }
  };
  const enabled = connected && !session.busy && !!session.view && (!session.admission || session.freshForNew);
  const toggle = (list: string[], tool: string) => list.includes(tool) ? list.filter(t => t !== tool) : [...list, tool];
  return <section className="px-3.5 pb-3 text-xs" aria-label={`Manage connections on ${hostName}`}>
    <p className="mb-2">Manage {session.view?.agentName || 'this agent'} on {hostName}.</p>
    {!connected && <p role="status">Host offline. Draft and original outcome are retained. Reconnect to read or check status.</p>}
    {session.error && <p role="alert">{session.error}</p>}
    {session.outcome && <p role="status">{session.outcome.state === 'completed' ? 'Host confirmed the change.'
      : session.outcome.state === 'refused' ? `Host refused before dispatch: ${session.outcome.code}.`
        : session.outcome.state === 'pending' ? 'The original change is pending on the host.' : 'The original change has an unknown outcome. Status checks do not submit it again.'}</p>}
    {session.admission && <button type="button" disabled={!connected || session.busy} onClick={() => void status()}>Check original change status</button>}
    {session.previous.map((previous, index) => <div key={previous.admission.id}>
      <p>Earlier change {index + 1}: {previous.outcome.state}.</p>
      <button type="button" disabled={!connected || session.busy} onClick={() => void status(previous.admission)}>Check earlier change {index + 1} status</button>
    </div>)}
    <button type="button" disabled={!connected || session.busy} onClick={() => void refresh(!!session.admission)}>
      {session.admission ? 'Review current host state for a separate change' : 'Refresh connections'}
    </button>
    {session.freshForNew && <p>Current host state is shown. Only a separate change button creates a new intent; the original change is never replayed.</p>}
    {session.view?.directions.map(row => {
      const id = directionKey(row.fromId, row.toId), tools = session.tools[id] ?? row.allow;
      return <div key={id} className="mt-3 rounded border border-surface-0 p-2">
        <p>{row.fromName} → {row.toName}</p>
        <p>Held by: {row.sources.map(s => CONNECTION_SOURCE_LABELS[s]).join(', ') || 'Unknown source'}.</p>
        <p>Host currently allows: {row.allow.map(t => CONNECTION_SWITCHES.find(s => s.tool === t)?.label ?? t).join(', ') || 'No tools'}.</p>
        {row.note && <p>{row.note}</p>}
        {row.editableTools && CONNECTION_SWITCHES.filter(t => t.tool !== 'wake_agent' || row.editableWake).map(tool => <label key={tool.tool} className="mr-3 inline-flex gap-1">
          <input type="checkbox" disabled={!enabled} aria-label={`${tool.label}: ${row.fromName} to ${row.toName}`} checked={tools.includes(tool.tool)}
            onChange={() => update(s => ({ ...s, tools: { ...s.tools, [id]: toggle(tools, tool.tool) } }))} />{tool.label}
        </label>)}
        {row.editableTools && <button type="button" disabled={!enabled} onClick={() => void submit({ kind: 'set-tools', fromId: row.fromId, toId: row.toId, allow: tools })}>Save tools: {row.fromName} to {row.toName}</button>}
        {row.removable.map(source => <span key={source}>
          {session.confirm === `${id}:${source}` ? <>
            <p>Remove only {CONNECTION_SOURCE_LABELS[source]}. Other sources can keep this connection.</p>
            <button type="button" disabled={!enabled} onClick={() => void submit({ kind: 'remove-source', fromId: row.fromId, toId: row.toId, source })}>Confirm remove {CONNECTION_SOURCE_LABELS[source]}</button>
            <button type="button" onClick={() => update(s => ({ ...s, confirm: undefined }))}>Cancel removal</button>
          </> : <button type="button" disabled={!enabled} onClick={() => update(s => ({ ...s, confirm: `${id}:${source}` }))}>Remove {CONNECTION_SOURCE_LABELS[source]}</button>}
        </span>)}
      </div>;
    })}
    {session.view && <div className="mt-3">
      <label>Connect to an agent on {hostName}
        <select aria-label="Connection target" disabled={!enabled} value={session.target} onChange={e => update(s => ({ ...s, target: e.target.value }))}>
          <option value="">Choose an agent</option>{session.view.candidates.map(a => <option key={a.id} value={a.id}>{a.name}{a.projectName ? ` · ${a.projectName}` : ''}</option>)}
        </select>
      </label>
      <label><input type="checkbox" disabled={!enabled} checked={session.twoWay} onChange={e => update(s => ({ ...s, twoWay: e.target.checked }))} />Two-way</label>
      <div>{CONNECTION_SWITCHES.map(tool => <label key={tool.tool} className="mr-3 inline-flex gap-1">
        <input type="checkbox" disabled={!enabled} aria-label={`${tool.label}: new outgoing connection`} checked={session.allow.includes(tool.tool)}
          onChange={() => update(s => ({ ...s, allow: toggle(s.allow, tool.tool) }))} />{tool.label}
      </label>)}</div>
      {session.twoWay && <div>{CONNECTION_SWITCHES.map(tool => <label key={tool.tool} className="mr-3 inline-flex gap-1">
        <input type="checkbox" disabled={!enabled} aria-label={`${tool.label}: new incoming connection`} checked={session.allowBack.includes(tool.tool)}
          onChange={() => update(s => ({ ...s, allowBack: toggle(s.allowBack, tool.tool) }))} />{tool.label}
      </label>)}</div>}
      <button type="button" disabled={!enabled || !session.view.candidates.some(a => a.id === session.target)} onClick={() => void submit({ kind: 'connect', targetId: session.target, twoWay: session.twoWay,
        allow: session.allow, allowBack: session.twoWay ? session.allowBack : [] })}>Connect agents</button>
    </div>}
  </section>;
}
