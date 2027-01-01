import { useEffect, useRef, useState } from 'react';
import type { GroupProject, GroupProjectScope } from '../../../shared/group-project-types';
import type { GroupScopeApplyAdmission, GroupScopeApplyReceipt, LocalGroupScopeApplyView } from '../../../shared/remote-group-scope-apply';
import { sameGroupProjectScope } from '../../../shared/group-project-scope';
import { GroupProjectScopeFields } from './GroupProjectScopeFields';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { settingsError, settingsHelp } from './SettingsLayout';

/** The local editor's consent, using names and project options supplied by the original host. */
export function RemoteGroupProjectScopeApply({ project, host }: { project: GroupProject; host: string }) {
  const saved = project.scope ?? { level: 'app', reach: 'local' } as GroupProjectScope;
  const [draft, setDraft] = useState<GroupProjectScope>(saved);
  const [unread, setUnread] = useState(false);
  const [view, setView] = useState<LocalGroupScopeApplyView | null>(null);
  const [review, setReview] = useState<GroupScopeApplyAdmission | null>(null);
  const [lookup, setLookup] = useState<GroupScopeApplyAdmission | null>(null);
  const [receipt, setReceipt] = useState<GroupScopeApplyReceipt | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const epoch = useRef(0), pending = useRef(false), submitted = useRef(false);
  const scopeKey = JSON.stringify(saved);
  const previousScope = useRef(scopeKey);
  useEffect(() => {
    const generation = ++epoch.current;
    pending.current = false; submitted.current = false;
    setDraft(saved); setView(null); setReview(null); setLookup(null); setReceipt(null); setError(null); setUnread(false); setBusy(true);
    window.clubhouse.groupProject.remoteScopeApplyRead(host, { groupProjectId: project.id }, saved).then(value => {
      if (epoch.current === generation) setView(value);
    }, () => { if (epoch.current === generation) { setUnread(true); setError('Could not read scope options from the other computer.'); } })
      .finally(() => { if (epoch.current === generation) setBusy(false); });
    return () => { epoch.current++; };
  }, [host, project.id]);
  useEffect(() => {
    if (previousScope.current === scopeKey) return;
    previousScope.current = scopeKey;
    // Its own reach change must preserve the submitted operation's lookup.
    if (submitted.current) return;
    epoch.current++; setReview(null); setDraft(saved);
  }, [scopeKey]);
  const change = (next: GroupProjectScope) => { epoch.current++; setDraft(next); setReview(null); setError(null); };
  async function run(step: (generation: number) => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    const generation = epoch.current;
    try { await step(generation); }
    finally { if (generation === epoch.current) { pending.current = false; setBusy(false); } }
  }
  const reviewChange = () => run(async generation => {
    try {
      const target = { groupProjectId: project.id };
      const read = await window.clubhouse.groupProject.remoteScopeApplyRead(host, target, draft);
      if (generation !== epoch.current) return;
      const admission = await window.clubhouse.groupProject.remoteScopeApplyReview(host, { target, scope: draft, revision: read.revision, readProof: read.readProof });
      if (generation === epoch.current) { setView(read); setReview(admission); }
    } catch { /* telemetry-exempt: said inline, beside the action. */ if (generation === epoch.current) { setReview(null); setError('Could not review this change. Review again before applying.'); } }
  });
  const apply = () => run(async generation => {
    if (!review || submitted.current) return;
    submitted.current = true; setLookup(review); setReview(null);
    try {
      const answer = await window.clubhouse.groupProject.remoteScopeApplySubmit(host, { groupProjectId: project.id }, review);
      if (generation === epoch.current) setReceipt(answer);
    } catch { /* telemetry-exempt: said inline, beside the action. */ if (generation === epoch.current) setError('Outcome unknown. Check the original operation’s status. This change will not be submitted again.'); }
  });
  const outcome = () => run(async generation => {
    if (!lookup) return;
    try {
      const answer = await window.clubhouse.groupProject.remoteScopeApplyOutcome(host, { groupProjectId: project.id }, lookup.operation);
      if (generation === epoch.current) setReceipt(answer);
    } catch { /* telemetry-exempt: said inline, beside the action. */ if (generation === epoch.current) setError('The original operation’s outcome is still unknown. No change was resubmitted.'); }
  });
  return <div role="region" aria-label="Apply scope on the other computer" className="mt-2 flex flex-col items-start gap-2">
    <GroupProjectScopeFields idPrefix={`remote-scope-apply-${project.id}`} value={draft} onChange={change} options={view?.options ?? null} optionsUnread={unread}
      disabled={busy || !!lookup || !view} projectIds={view?.projects.map(p => p.id) ?? []} projectLabels={new Map(view?.projects.map(p => [p.id, p.name]) ?? [])} />
    {!review && !lookup && <Button onClick={reviewChange} disabled={busy || !view || sameGroupProjectScope(saved, draft)}>Review change</Button>}
    {review && <div role="region" aria-label="Scope change review" className="flex flex-col items-start gap-2">
      {review.summary.leaving.length === 0 ? <p className={settingsHelp}>No members leave.</p> : <>
        <p className={settingsHelp}>{review.summary.leaving.length === 1 ? 'This member leaves' : `These ${review.summary.leaving.length} members leave`} when the scope changes:</p>
        <ul aria-label="Members who would leave" className={`list-disc pl-5 ${textRole.control}`}>{review.summary.leaving.map(m => <li key={m.address}>{m.name}</li>)}</ul>
      </>}
      {review.summary.returning.length > 0 && <>
        <p className={settingsHelp}>{review.summary.returning.length === 1 ? 'This agent, moved out by an earlier scope, can join again:' : `These ${review.summary.returning.length} agents, moved out by an earlier scope, can join again:`}</p>
        <ul aria-label="Agents who can join again" className={`list-disc pl-5 ${textRole.control}`}>{review.summary.returning.map(m => <li key={m.address}>{m.name}</li>)}</ul>
      </>}
      <div className="flex gap-2">
        <Button kind="primary" onClick={apply} disabled={busy}>{review.summary.leaving.length === 0 ? 'Apply scope' : `Apply and remove ${review.summary.leaving.length}`}</Button>
        <Button kind="ghost" onClick={() => { epoch.current++; setReview(null); }} disabled={busy}>Cancel</Button>
      </div>
    </div>}
    {lookup && (!receipt || receipt.state === 'pending' || receipt.applied === null) && <Button onClick={outcome} disabled={busy}>Check outcome</Button>}
    {receipt && <div role="status" className={settingsHelp}>
      <p>{receipt.state === 'pending' ? 'Scope change pending.' : receipt.applied === true ? 'Scope changed.' : receipt.applied === false ? 'Scope not changed. Review a new change after checking the host.' : 'Scope change partially applied or outcome unknown.'}</p>
      {receipt.result && <ul aria-label="Member outcomes">{receipt.result.members.map(m => {
        const original = [...(lookup?.summary.leaving ?? []), ...(lookup?.summary.returning ?? [])].find(row => row.address === m.address);
        return <li key={m.address}>{original?.name ?? m.address}: {m.membership === 'saved' ? m.kind === 'returning' ? 'eligible to join again' : 'membership departure saved' : 'membership outcome unknown'}; {m.binding === 'observed_unbound' ? 'binding removed' : m.binding === 'no_applicable_binding' ? 'no applicable binding' : m.binding === 'not_applicable' ? 'no automatic join' : 'binding outcome unknown'}.</li>;
      })}</ul>}
    </div>}
    {error && <p role="alert" className={settingsError}>{error}</p>}
  </div>;
}
