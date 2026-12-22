import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSection, settingsInput, settingsLabel } from './SettingsLayout';
import { describeReceipt, refusalCode, ReviewedOperationError, runReviewedOperation } from '../remote/reviewed-operation';
import { grantKey, normalizeTemplateGrants, type TemplateGrant } from '../../../shared/agent-grant-changes';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { ACCESS_LEVELS } from '../../../shared/agent-access';
import { SANDBOX_MODES, APPROVAL_POLICIES } from '../../../shared/execution-policy';
import { isTemplateView, isTemplateAdmission, type TemplateDraft, type TemplateTarget, type LocalTemplateView, type LocalTemplateChange, type TemplateAdmission, type TemplateReceipt } from '../../../shared/remote-managed-templates';
import { isRecord } from '../../../shared/records';
export interface TemplatesPort {
  read(host: string, target: TemplateTarget): Promise<LocalTemplateView>;
  review(host: string, change: LocalTemplateChange): Promise<TemplateAdmission>;
  submit(host: string, target: TemplateTarget, admission: { operation: string; admission: string }): Promise<TemplateReceipt>;
  status(host: string, target: TemplateTarget, operation: string): Promise<TemplateReceipt>;
}
const port: TemplatesPort = {
  read: (host, target) => window.clubhouse.annexClient.managedTemplatesRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.managedTemplatesReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.managedTemplatesSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.managedTemplatesOutcome(host, target, operation),
};
const blank = (): TemplateDraft => ({ name: '', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: {} });
const consumerKey = (v: { projectId: string; agentId: string }) => JSON.stringify([v.projectId, v.agentId]);
const ignore = (_busy: boolean) => {};
const APPLIED_NOT_REFRESHED = 'The host applied this action, but the refresh failed. Check the original outcome to refresh again. Nothing will be sent again.';
const PUSH_NOT_SENT = 'This push was not sent because its preview is no longer valid. Preview the push again before you apply it.';
const REVIEW_NOT_SENT = 'This action was not sent because its review is no longer valid. Choose it again to start a new review.';
/** No local managed hooks, provider catalog, dispatch, activation or tool approvals. */
export function ManagedTemplatesField({ host, name, current = () => true, onBusy = ignore, api = port }: { host: string; name: string; current?(): boolean; onBusy?(value: boolean): void; api?: TemplatesPort }) {
  const [target, select] = useState<TemplateTarget>({}), identity = JSON.stringify(target), owner = useRef({ identity, token: Symbol() }), mounted = useRef(true), working = useRef(false);
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, live = (value: symbol) => mounted.current && owner.current.token === value && current();
  const [source, setSource] = useState<LocalTemplateView>(), [draft, setDraft] = useState<TemplateDraft>(blank), [settingsText, setSettingsText] = useState('{}'), [chosen, choose] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [blocked, block] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<{ admission: TemplateAdmission; change: LocalTemplateChange }>();
  const [original, setOriginal] = useState<{ operation: string; action: LocalTemplateChange['action']; receipt?: TemplateReceipt }>();
  let settings: TemplateDraft['settings'] | undefined;
  try { const parsed: unknown = JSON.parse(settingsText); if (isRecord(parsed)) settings = parsed; } catch { /* telemetry-exempt: the private draft stays editable; no parse text leaves the field. */ }
  const value = { ...draft, settings: settings ?? draft.settings }, baseline = source?.template ?? blank();
  const dirty = !!source && (JSON.stringify(value) !== JSON.stringify({ name: baseline.name, description: baseline.description, setup: baseline.setup, settings: baseline.settings }) || !settings);
  const pending = !!original && (!original.receipt || original.receipt.state === 'pending' || original.receipt.applied === null);
  const locked = busy || blocked || pending, valid = !!settings && !!draft.name.trim() && draft.name.length <= 200;
  const knownCopy = original?.receipt?.applied === true && !original.receipt.result?.complete && !!original.receipt.result?.templateId && (original.action === 'create' || original.action === 'copy');
  useLayoutEffect(() => { onBusy(busy || dirty || pending); }, [busy, dirty, pending, onBusy]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; onBusy(false); }; }, [onBusy]);
  const checkedRead = async (selection: TemplateTarget) => {
    const result = await api.read(host, selection), { readProof, ...view } = result;
    if (!isTemplateView(view, selection) || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('unavailable'); return result;
  };
  const show = (view: LocalTemplateView) => {
    const next = view.template ?? blank(); setSource(view); setDraft({ name: next.name, description: next.description, setup: structuredClone(next.setup), settings: structuredClone(next.settings) }); setSettingsText(JSON.stringify(next.settings, null, 2));
    choose((view.consumers ?? []).map(consumerKey)); setPreview(undefined); block(false);
  };
  const read = async (t: symbol) => {
    try { const view = await checkedRead(target); if (live(t)) { show(view); setOriginal(undefined); setError(''); } }
    catch { /* telemetry-exempt: never expose host paths or parser text, nor substitute a local template. */ if (live(t)) setError('The complete template could not be read from this host.'); }
  };
  useLayoutEffect(() => {
    setSource(undefined); setOriginal(undefined); setPreview(undefined); setError(''); setNotice(''); block(false); setBusy(true); working.current = true;
    void read(token).finally(() => { if (live(token)) { working.current = false; setBusy(false); } });
  }, [identity]);
  const changeDraft = (next: TemplateDraft) => { if (!locked && live(token)) { setDraft(next); setPreview(undefined); } };
  const changeSettings = (text: string) => { if (!locked && live(token)) { setSettingsText(text); setPreview(undefined); } };
  const changeSetting = (key: string, text: string) => {
    if (!settings) return; const next = { ...settings } as Record<string, unknown>; if (text === '') delete next[key]; else next[key] = text; changeSettings(JSON.stringify(next, null, 2));
  };
  const request = (action: LocalTemplateChange['action'], proposal = value): LocalTemplateChange => {
    const incoming = proposal.settings.grants;
    const sent = new Set((normalizeTemplateGrants(incoming, true) ?? []).map(grantKey));
    const stored = normalizeTemplateGrants(source!.template?.settings.grants) ?? [];
    const removed: TemplateGrant[] = (incoming === undefined || Array.isArray(incoming) ? stored : [])
      .filter(g => g.action === 'connection.read' && g.mode !== null && !sent.has(grantKey(g))).map<TemplateGrant>(g => ({ ...g, mode: null }));
    const settings = removed.length ? { ...proposal.settings, grants: [...(proposal.settings.grants ?? []), ...removed] } : proposal.settings;
    return { target, revision: source!.revision, readProof: source!.readProof, action, draft: structuredClone({ ...proposal, settings }),
      ...(action === 'push' && { consumers: (source!.consumers ?? []).filter(c => chosen.includes(consumerKey(c))).map(c => ({ projectId: c.projectId, agentId: c.agentId })) }) };
  };
  const reconcile = async (t: symbol, intent: NonNullable<typeof original>, receipt: TemplateReceipt) => {
    if (!live(t)) return;
    setOriginal({ ...intent, receipt }); setNotice(describeReceipt(receipt, 'template') + (receipt.applied === true && !receipt.result?.complete ? ' Some native stages remain unconfirmed. This action will not be sent again.' : ''));
    if (receipt.state !== 'settled' || receipt.applied !== true || !receipt.result?.complete || !receipt.result.templateId) return;
    const id = receipt.result.templateId, view = await checkedRead({ templateId: id }); if (!live(t)) return;
    if (view.templateRevision !== receipt.result.templateRevision) { setError('The action completed, but the current template differs from its recorded result. Read the host before choosing again.'); return; }
    setOriginal(undefined); block(false);
    if (id !== target.templateId) select({ templateId: id }); else show(view);
  };
  const send = async (action: LocalTemplateChange['action'], prepared?: { admission: TemplateAdmission; change: LocalTemplateChange }) => {
    if (!source || locked || working.current || !valid || !live(token)) return;
    const t = token; working.current = true; setBusy(true); block(true); setOriginal(undefined); setError(''); setNotice('');
    let proposal = value;
    if (action === 'copy' && proposal.name === source.template?.name) { const names = new Set(source.templates.map(v => v.name.toLowerCase())); let wanted = `${proposal.name} copy`, index = 2; while (names.has(wanted.toLowerCase())) wanted = `${proposal.name} copy ${index++}`; proposal = { ...proposal, name: wanted }; }
    const change = prepared?.change ?? request(action, proposal);
    // The client raises this code from submit only when it refuses the admission before the POST. The same code from a later status poll proves nothing about sending.
    let notSent = false;
    try {
      const { admission, receipt } = await runReviewedOperation({ current: () => live(t),
        review: async () => { const admission = prepared?.admission ?? await api.review(host, change); if (!isTemplateAdmission(admission, change)) throw new Error('invalid'); return admission; },
        admitted: admission => { if (live(t)) setOriginal({ operation: admission.operation, action }); },
        submit: admission => api.submit(host, target, admission).catch((reason: unknown) => { notSent = refusalCode(reason) === 'managed_templates_transport_retired'; throw reason; }),
        status: operation => api.status(host, target, operation),
      });
      await reconcile(t, { operation: admission.operation, action }, receipt);
    } catch (reason) { /* telemetry-exempt: the message names only the stage (not sent, may have reached the host with no known outcome, or applied but not refreshed). Any original ID that may have been sent is kept; private error text never enters the view. */
      if (live(t)) {
        // The reviewed operation wraps its own failures, so anything else is the read after an applied receipt.
        const failed = reason instanceof ReviewedOperationError ? reason : undefined;
        const editable = !!failed && !failed.posted && ['managed_templates_invalid', 'managed_templates_name_taken', 'managed_templates_not_applied'].includes(failed.code ?? '');
        // Nothing was sent, so there is no outcome to check. Drop the ID and keep the draft for a new review.
        if (notSent) setOriginal(undefined);
        if (editable || notSent) block(false);
        setError(!failed ? APPLIED_NOT_REFRESHED
          : notSent ? (action === 'push' ? PUSH_NOT_SENT : REVIEW_NOT_SENT)
          : editable ? 'The host refused this draft. Check its name, parts and settings; your draft is still here.'
          : failed.posted ? 'This action may have reached the host. Its outcome is unknown. Check the original outcome; it will not be sent again.'
          : 'The host review did not finish, so this action was not sent. Read the host template again before you try again.');
      }
    } finally { if (live(t)) { working.current = false; setBusy(false); setPreview(undefined); } }
  };
  const reviewPush = async () => {
    if (!source || locked || working.current || !valid || !live(token)) return; const t = token, change = request('push'); working.current = true; setBusy(true); setError(''); setPreview(undefined);
    try { const admission = await api.review(host, change); if (!isTemplateAdmission(admission, change)) throw new Error('invalid'); if (live(t)) setPreview({ admission, change }); }
    catch { /* telemetry-exempt: the preview step failed before any native write. The earlier preview is already gone and no approval is inferred. */ if (live(t)) setError('The host refused this push preview. Read the current template and consumer settings before trying a new preview.'); }
    finally { if (live(t)) { working.current = false; setBusy(false); } }
  };
  const status = async () => {
    if (!original || busy || working.current || !live(token)) return; const t = token; working.current = true; setBusy(true);
    let receipt: TemplateReceipt | undefined;
    try { receipt = await api.status(host, target, original.operation); if (live(t)) setError(''); await reconcile(t, original, receipt); }
    catch { /* telemetry-exempt: with a receipt, the read after an applied result failed; without one, the check itself did. A known applied result is still reported as applied, the ID is kept and recovery is GET-only. */ if (live(t)) setError(receipt ? APPLIED_NOT_REFRESHED : original.receipt?.applied === true ? 'The host applied this action, but the outcome check failed. Nothing was sent again.' : 'The outcome check failed. Nothing was sent again.'); }
    finally { if (live(t)) { working.current = false; setBusy(false); } }
  };
  return <SettingsSection title={`Templates on ${name}`}>
    <p>Changes apply on {name}. Saving a template does not restart agents. A push applies only to the consumers you select.</p>
    <SettingsField label="Host template" htmlFor={`remote-template-select-${host}`}>
      <select id={`remote-template-select-${host}`} aria-label={`Template on ${name}`} className={settingsInput} value={target.templateId ?? ''} disabled={busy || dirty || pending} onChange={e => select(e.target.value ? { templateId: e.target.value } : {})}>
        <option value="">New template</option>{source?.templates.map(t => <option key={t.id} value={t.id}>{t.name}{t.builtin ? ' (built-in)' : ''}</option>)}
      </select>
    </SettingsField>
    {!source && <p role="status">Reading complete template…</p>}
    {source && <fieldset disabled={locked}>
      {source.template?.builtin && <p>Built-in template. Changes can be saved as a new copy.</p>}
      <label>Template name<input aria-label="Host template name" className={settingsInput} value={draft.name} onChange={e => changeDraft({ ...draft, name: e.target.value })} /></label>
      <label>Description<textarea aria-label="Host template description" className={settingsInput} value={draft.description} onChange={e => changeDraft({ ...draft, description: e.target.value })} /></label>
      {(['blocks', 'skills', 'mcps'] as const).map((kind, index) => <fieldset key={kind}><legend>{['Instruction blocks', 'Skills', 'MCP servers'][index]}</legend>
        {draft.setup[kind].map((id, i) => <div key={id}><span>{source.parts.find(p => p.id === id)?.name ?? id}</span>
          {kind === 'blocks' && <><Button kind="quiet" disabled={i === 0 || locked} onClick={() => { const ids = [...draft.setup.blocks]; [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; changeDraft({ ...draft, setup: { ...draft.setup, blocks: ids } }); }}>Move block {i + 1} up</Button><Button kind="quiet" disabled={i === draft.setup.blocks.length - 1 || locked} onClick={() => { const ids = [...draft.setup.blocks]; [ids[i], ids[i + 1]] = [ids[i + 1], ids[i]]; changeDraft({ ...draft, setup: { ...draft.setup, blocks: ids } }); }}>Move block {i + 1} down</Button></>}
          <Button kind="quiet" disabled={id === CLUBHOUSE_MCP_PART_ID || locked} onClick={() => changeDraft({ ...draft, setup: { ...draft.setup, [kind]: draft.setup[kind].filter(x => x !== id) } })}>Remove {source.parts.find(p => p.id === id)?.name ?? id}</Button>
        </div>)}
        {source.parts.filter(p => p.kind === ['block', 'skill', 'mcp'][index] && !draft.setup[kind].includes(p.id)).map(p => <Button key={p.id} kind="quiet" onClick={() => changeDraft({ ...draft, setup: { ...draft.setup, [kind]: [...draft.setup[kind], p.id] } })}>Add {p.name}</Button>)}
      </fieldset>)}
      {(['orchestrator', 'model', 'effort', 'helperTemplateId'] as const).map(key => <label key={key}>{({ orchestrator: 'CLI ID', model: 'Model ID', effort: 'Effort', helperTemplateId: 'Helper template ID' })[key]}<input aria-label={`Template ${key}`} className={settingsInput} disabled={!settings || locked} value={String(settings?.[key] ?? '')} onChange={e => changeSetting(key, e.target.value)} /></label>)}
      {(['access', 'sandbox', 'approvalPolicy'] as const).map(key => <label key={key} className={settingsLabel}>{({ access: 'Access', sandbox: 'Sandbox', approvalPolicy: 'Approval policy' })[key]}<select aria-label={`Template ${key}`} className={settingsInput} disabled={!settings || locked} value={String(settings?.[key] ?? '')} onChange={e => changeSetting(key, e.target.value)}><option value="">Unset in template</option>{(key === 'access' ? ACCESS_LEVELS : key === 'sandbox' ? SANDBOX_MODES : APPROVAL_POLICIES).map(v => <option key={v}>{v}</option>)}</select></label>)}
      <details><summary>Advanced template settings</summary><label>Settings<textarea aria-label="Advanced host template settings" className={settingsInput} value={settingsText} onChange={e => changeSettings(e.target.value)} /></label><p>Includes auto-sleep, helper orchestration and template permissions. Unset fields can reset an older template setting when pushed; inherited host policies may be broader.</p></details>
      {!settings && <p role="alert">Enter a settings object. Your text has not been discarded.</p>}
      {!source.template && <Button disabled={locked || !valid} onClick={() => { void send('create'); }}>Create host template</Button>}
      {source.template && <><Button disabled={locked || !valid} onClick={() => { void send('copy'); }}>Copy host template</Button>{!source.template.builtin && <Button disabled={locked || !valid || !dirty} onClick={() => { void send('save'); }}>Save host template</Button>}</>}
      {source.template && !source.template.builtin && <>
        <p>Apply template changes to:</p>{source.consumers === null ? <p>Consumers are unavailable. Saving this template is still available; a push requires a complete host read.</p> : source.consumers.map(c => <label key={consumerKey(c)}><input type="checkbox" checked={chosen.includes(consumerKey(c))} onChange={e => { choose(e.target.checked ? [...chosen, consumerKey(c)] : chosen.filter(k => k !== consumerKey(c))); setPreview(undefined); }} />{c.name} · {c.project}</label>)}
        <Button disabled={locked || !valid || !dirty || source.consumers === null} onClick={() => { void reviewPush(); }}>Preview template push</Button>
      </>}
    </fieldset>}
    {preview && <section aria-label="Reviewed template push"><p>Reviewed changes:</p><ul>{preview.admission.summary.changes.map((c, i) => <li key={i}>{c}</li>)}</ul><ul>{preview.admission.summary.requiredAccess.map(c => <li key={consumerKey(c)}>{source?.consumers?.find(v => consumerKey(v) === consumerKey(c))?.name} · required authority: {c.access}</li>)}</ul><Button disabled={locked} onClick={() => { void send('push', preview); }}>Apply reviewed template push</Button></section>}
    <Button kind="quiet" disabled={busy || pending || knownCopy} onClick={() => { if (working.current || !live(token)) return; const t = token; working.current = true; setBusy(true); void read(t).finally(() => { if (live(t)) { working.current = false; setBusy(false); } }); }}>{dirty ? 'Discard draft and read host template' : 'Read host template again'}</Button>
    {original && <Button kind="quiet" disabled={busy} onClick={() => { void status(); }}>Check original template outcome</Button>}
    {pending && <p>If you reconnect or leave this screen, you can no longer check this outcome here.</p>}
    {knownCopy && <Button disabled={busy} onClick={() => { const id = original?.receipt?.result?.templateId; if (id && live(token)) select({ templateId: id }); }}>Inspect recorded template</Button>}
    {!!original?.receipt?.result?.consumers.length && <ul aria-label="Recorded template consumer outcomes">{original.receipt.result.consumers.map(c => <li key={consumerKey(c)}>{source?.consumers?.find(v => consumerKey(v) === consumerKey(c))?.name ?? c.agentId} · {source?.consumers?.find(v => consumerKey(v) === consumerKey(c))?.project ?? c.projectId}: setup {c.setup}, settings {c.settings}, persistence {c.persistence}</li>)}</ul>}
    {error && <p role={source ? 'alert' : 'status'}>{error}</p>}{notice && <p role="status">{notice}</p>}
  </SettingsSection>;
}
