import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../../../shared/types';
import type { AgentHelperTemplateTarget, AgentHelperTemplateView, AgentHelperTemplateChange, AgentHelperTemplateAdmission, AgentHelperTemplateReceipt } from '../../../shared/remote-agent-helper-template';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { Field, selectClass } from './agentSettingsUi';
export interface AgentHelperTemplatePort {
  read(host: string, target: AgentHelperTemplateTarget): Promise<AgentHelperTemplateView>;
  admit(host: string, change: AgentHelperTemplateChange): Promise<AgentHelperTemplateAdmission>;
  submit(host: string, target: AgentHelperTemplateTarget, admission: AgentHelperTemplateAdmission): Promise<AgentHelperTemplateReceipt>;
  status(host: string, target: AgentHelperTemplateTarget, operation: string): Promise<AgentHelperTemplateReceipt>;
}
const port: AgentHelperTemplatePort = {
  read: (h, t) => window.clubhouse.annexClient.agentHelperTemplateRead(h, t),
  admit: (h, c) => window.clubhouse.annexClient.agentHelperTemplateAdmit(h, c),
  submit: (h, t, a) => window.clubhouse.annexClient.agentHelperTemplateSubmit(h, t, a),
  status: (h, t, o) => window.clubhouse.annexClient.agentHelperTemplateOutcome(h, t, o),
};
interface Outcome { admission: AgentHelperTemplateAdmission; receipt?: AgentHelperTemplateReceipt }
interface Session { context?: symbol; request?: symbol; busy?: boolean; view?: AgentHelperTemplateView; draft?: string | null;
  fresh?: boolean; intent?: Outcome; history: Outcome[]; error?: string }
const sessions = new Map<string, Session>();
const empty = (): Session => ({ history: [] });
const uncertain = (o: Outcome) => !o.receipt || o.receipt.state === 'pending' || o.receipt.applied === null || o.receipt.applied && o.receipt.persistence !== 'observed';
const full = (s: Session) => s.history.length >= 8 && s.history.every(uncertain);
export function clearAgentHelperTemplateSessionsForTesting() { sessions.clear(); }
export function AgentHelperTemplateField({ host, target, generation, connected, disabled = false, api = port }: {
  host: string; target: AgentHelperTemplateTarget; generation: string; connected: boolean; disabled?: boolean; api?: AgentHelperTemplatePort;
}) {
  const [, render] = useState(0), key = JSON.stringify([host, target.projectId, target.agentId]);
  const lifetime = JSON.stringify([key, generation, connected]);
  const owner = useRef({ key: lifetime, token: Symbol(), active: true });
  if (owner.current.key !== lifetime) { owner.current.active = false; owner.current = { key: lifetime, token: Symbol(), active: true }; }
  const session = sessions.get(key) ?? empty();
  const live = (context = owner.current) => context.active && owner.current === context && connected;
  const update = (fn: (s: Session) => Session) => {
    if (!sessions.has(key) && sessions.size >= 16) return false;
    sessions.set(key, fn(sessions.get(key) ?? empty())); render(n => n + 1); return true;
  };
  const begin = () => {
    const context = owner.current, latest = sessions.get(key);
    if (!live(context) || latest?.context !== context.token || latest.busy) return;
    const request = { context, token: Symbol(), operation: latest.intent?.admission.operation };
    if (!update(s => ({ ...s, request: request.token, busy: true, error: undefined }))) return;
    return request;
  };
  type Request = NonNullable<ReturnType<typeof begin>>;
  const current = (r: Request) => live(r.context) && sessions.get(key)?.context === r.context.token && sessions.get(key)?.request === r.token
    && sessions.get(key)?.intent?.admission.operation === r.operation;
  const write = (r: Request, fn: (s: Session) => Session) => current(r) && update(fn);
  const settle = (r: Request) => write(r, s => ({ ...s, request: undefined, busy: false }));
  const read = async (forNew = false) => {
    const r = begin(); if (!r) return;
    try {
      const view = await api.read(host, target);
      write(r, s => ({ ...s, view, fresh: forNew || s.draft === undefined && !s.intent }));
    } catch {
      // telemetry-exempt: no remote private error or native path is rendered.
      write(r, s => ({ ...s, view: undefined, fresh: false, error: 'Helper template controls are unavailable for this host or agent. Read again after reconnecting or updating the host.' }));
    } finally { settle(r); }
  };
  useEffect(() => {
    const context = owner.current.active ? owner.current : { key: lifetime, token: Symbol(), active: true };
    owner.current = context;
    update(s => ({ ...s, context: context.token, request: undefined, busy: false, view: undefined, fresh: false }));
    if (connected) void read();
    return () => { context.active = false; };
  }, [lifetime]);
  const readBack = async (r: Request) => {
    const view = await api.read(host, target);
    write(r, s => ({ ...s, view, fresh: true, draft: undefined }));
  };
  const apply = async (value: string | null) => {
    const latest = sessions.get(key);
    if (disabled || !latest?.view || !latest.fresh || full(latest) || value === latest.view.value) return;
    const r = begin(); if (!r) return;
    write(r, s => ({ ...s, draft: value, fresh: false }));
    let posted = false;
    try {
      const admission = await api.admit(host, { target, revision: latest.view.revision, expected: latest.view.value, value });
      if (!write(r, s => ({ ...s, intent: { admission }, history: s.intent ? [...s.history.filter(uncertain), s.intent] : s.history }))) return;
      r.operation = admission.operation; posted = true;
      let receipt = await api.submit(host, target, admission);
      for (let attempt = 0; attempt < 4 && receipt.state === 'pending'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 150));
        if (!current(r)) return;
        receipt = await api.status(host, target, admission.operation);
      }
      if (!write(r, s => ({ ...s, intent: { admission, receipt } }))) return;
      if (receipt.state === 'settled' && (receipt.applied === false || receipt.applied === true && receipt.persistence === 'observed')) {
        try { await readBack(r); } catch {
          // telemetry-exempt: keep the accepted result separate from failed readback.
          write(r, s => ({ ...s, view: undefined, error: 'The outcome is retained, but current host settings could not be read.' }));
        }
      }
    } catch {
      // telemetry-exempt: a submitted ID is retained for GET only and never replayed.
      write(r, s => ({ ...s, view: undefined, error: posted ? 'The host did not confirm this change. Check its original outcome; it will not be submitted again.'
        : 'The host did not admit this choice. Read current host settings before making a new choice.' }));
    } finally { settle(r); }
  };
  const status = async (outcome: Outcome) => {
    const r = begin(); if (!r) return;
    try {
      const receipt = await api.status(host, target, outcome.admission.operation);
      write(r, s => s.intent?.admission.operation === outcome.admission.operation ? { ...s, intent: { ...s.intent, receipt } }
        : { ...s, history: s.history.map(o => o.admission.operation === outcome.admission.operation ? { ...o, receipt } : o) });
      // A historical lookup cannot replace a newer draft or grant fresh mutation authority.
      if (current(r) && sessions.get(key)?.intent?.admission.operation === outcome.admission.operation && receipt.state === 'settled'
        && (receipt.applied === false || receipt.applied === true && receipt.persistence === 'observed')) {
        try { await readBack(r); } catch { write(r, s => ({ ...s, view: undefined, fresh: false, error: 'The original outcome is retained; current host state is unavailable.' })); }
      }
    } catch {
      // telemetry-exempt: unavailable outcome is not evidence of nonapplication.
      write(r, s => ({ ...s, error: 'The original outcome is unavailable. No change was retried. Read host settings before a separate choice.' }));
    } finally { settle(r); }
  };
  const active = session.context === owner.current.token, locked = disabled || !connected || !active || !!session.busy;
  const text = (o: Outcome) => o.receipt?.state === 'pending' ? 'The original choice is pending.' : o.receipt?.applied === false ? 'The host did not apply this choice.'
    : o.receipt?.applied !== true ? 'Application of the original choice is unknown.'
      : o.receipt.persistence === 'observed' ? 'Applied on the host. The primary file was observed with this value.'
        : o.receipt.persistence === 'conflict' ? 'Applied in host state; a competing value was observed in the primary file.' : 'Applied in host state; persistence is unknown. The choice may still be active.';
  const draft = session.draft === undefined ? session.view?.value : session.draft;
  return <div className="text-xs" aria-label="Agent helper template">
    <Field label="Helper template" help="What this agent’s future helpers start from. App default follows the selected host’s Helpers settings.">
      {active && session.view ? <select aria-label="Agent helper template choice" className={selectClass} value={draft ?? ''} disabled={locked || !session.fresh || full(session)}
        onChange={e => void apply(e.target.value || null)}>
        <option value="">App default ({session.view.appDefault.name})</option>
        {draft && !session.view.templates.some(t => t.id === draft) && <option value={draft}>Unavailable retained choice</option>}
        {session.view.templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select> : <span>{connected ? 'Reading or unavailable on this host.' : 'Host offline. Retained choices do not authorize a change.'}</span>}
    </Field>
    {active && session.view && session.view.value !== session.view.primaryValue && <p>The host’s active choice differs from its primary file. Persistence is not confirmed by this read.</p>}
    {session.error && <p role="alert">{session.error}</p>}
    {session.draft !== undefined && !session.fresh && <p>Your choice is retained. Read current host settings before a separate change.</p>}
    {session.intent && <p role="status">{text(session.intent)} <button type="button" disabled={locked} onClick={() => void status(session.intent!)}>Check original helper-template outcome</button></p>}
    {session.history.map((o, i) => <p key={o.admission.operation}>Earlier choice {i + 1}: {text(o)} <button type="button" disabled={locked} onClick={() => void status(o)}>Check earlier choice {i + 1}</button></p>)}
    <button type="button" disabled={locked} onClick={() => void read(true)}>Read host settings for a separate choice</button>
    {active && session.view && session.fresh && session.draft !== undefined && session.draft !== session.view.value && <button type="button" disabled={locked || full(session)} onClick={() => void apply(session.draft!)}>Apply retained choice as a new change</button>}
  </div>;
}
export function RemoteAgentHelperTemplate({ agent, disabled }: { agent: Agent; disabled: boolean }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId);
  const host = address?.satelliteId ?? '', generation = useRemoteHumanLifetime(host);
  const selected = useAnnexClientStore(s => s.satellites.find(p => p.fingerprint === host));
  if (!address || !project || project.satelliteId !== host) return null;
  return <AgentHelperTemplateField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={generation}
    connected={selected?.state === 'connected' && !selected.needsPairing} disabled={disabled} />;
}
