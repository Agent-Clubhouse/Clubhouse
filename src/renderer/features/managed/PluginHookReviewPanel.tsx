import { useEffect, useRef, useState } from 'react';
import type { ManagedHookRequest, ManagedHookReview, ManagedHookStatus } from '../../../shared/managed-hook-types';
import { HOOK_REMOTE_LIMITS, isHookReview, type RemoteHookRequest } from '../../../shared/remote-managed-hooks';
import { Button } from '../../components/Button';
import { errorText, managed, unwrap } from './managedApi';

/** One complete inert review for local and paired desktop human windows. Phone uses the same host protocol. */
export function PluginHookReviewPanel({ projectPath, agentId, pluginId, remote, disabled = false }: {
  projectPath?: string; agentId: string; pluginId?: string;
  remote?: { host: string; projectId: string }; disabled?: boolean;
}) {
  const [statuses, setStatuses] = useState<ManagedHookStatus[]>([]);
  const [review, setReview] = useState<ManagedHookReview | null>(null);
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const identity = JSON.stringify([projectPath, agentId, pluginId, remote, disabled]);
  const owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const check = () => { if (!active.current || owner.current.token !== token || disabled) throw new Error('Hook review target changed.'); };
  const remoteCall = async (request: RemoteHookRequest) => {
    if (!remote) throw new Error('Remote hook target is unavailable.');
    check();
    const reply = await window.clubhouse.annexClient.managedHooks(remote.host, { projectId: remote.projectId, agentId }, request);
    check(); if (reply.error) throw new Error('The host hook plan changed or is unsupported. Read status again.');
    return reply;
  };
  useEffect(() => {
    let cancelled = false;
    setStatuses([]); setReview(null); setError(null); setBusy(false); inspectionProof.current = null;
    if (disabled || !remote && !projectPath) return;
    const read = remote ? remoteCall({ version: 1, action: 'status' }).then(reply => reply.statuses ?? [])
      : unwrap(managed().listPluginHooks(projectPath!, agentId));
    void read.then(rows => { if (!cancelled) setStatuses(rows.filter(row => !pluginId || row.pluginId === pluginId)); })
      .catch(err => { /* telemetry-exempt: safe governance refusal is displayed */ if (!cancelled) setError(errorText(err)); });
    return () => { cancelled = true; };
  }, [identity, refresh]);

  const act = async (status: ManagedHookStatus, action: ManagedHookRequest['action']) => {
    setBusy(true); setError(null);
    try {
      check();
      let current = status;
      if (action === 'review') {
        const proposal: ManagedHookRequest = { action: 'propose', pluginId: status.pluginId, constituentKey: status.constituentKey };
        const result = remote ? await remoteCall({ version: 1, ...proposal }) : await unwrap(managed().pluginHookAction(projectPath!, agentId, proposal));
        if (!result.status) throw new Error('The host did not issue a hook review.');
        current = result.status;
      }
      const request: ManagedHookRequest = { action, pluginId: current.pluginId, constituentKey: current.constituentKey,
        reviewId: current.reviewId ?? undefined, expectedDigest: current.executionPlanDigest.sha256 };
      if (!remote) {
        const result = await unwrap(managed().pluginHookAction(projectPath!, agentId, request)); check();
        if (result.review) { setReview(result.review); current = result.review.status; }
        else if (result.status) { current = result.status; setReview(null); }
      } else if (action === 'review') {
        const result = await remoteCall({ version: 1, ...request }), inspection = result.inspection;
        if (!inspection || inspection.size > HOOK_REMOTE_LIMITS.reviewBytes) throw new Error('The complete host review is unavailable.');
        const bytes = new Uint8Array(inspection.size);
        let offset = 0, proof: string | undefined;
        while (offset < bytes.length) {
          check();
          const next = await remoteCall({ version: 1, ...request, action: 'chunk', inspectionId: inspection.id, offset });
          if (!next.chunk || next.chunk.offset !== offset || next.chunk.nextOffset <= offset) throw new Error('Host hook inspection is incomplete.');
          const decoded = atob(next.chunk.data);
          if (next.chunk.nextOffset - offset !== decoded.length || next.chunk.nextOffset > bytes.length) throw new Error('Host hook inspection changed.');
          for (let i = 0; i < decoded.length; i++) bytes[offset + i] = decoded.charCodeAt(i);
          offset = next.chunk.nextOffset; proof = next.chunk.contentProof;
        }
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hex = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
        if (hex !== inspection.sha256 || !proof) throw new Error('Host hook inspection failed verification.');
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!isHookReview(parsed) || parsed.status.executionPlanDigest.sha256 !== request.expectedDigest || parsed.status.reviewId !== request.reviewId) throw new Error('Host hook inspection does not match the selected plan.');
        check(); setReview(parsed); current = parsed.status;
        inspectionProof.current = { token, reviewId: current.reviewId!, id: inspection.id, proof };
      } else {
        const inspected = inspectionProof.current;
        if (action === 'approve' && (!inspected || inspected.token !== token || inspected.reviewId !== current.reviewId)) throw new Error('Read the complete host hook review again.');
        const result = await remoteCall({ version: 1, ...request, ...(action === 'approve' && inspected && { inspectionId: inspected.id, contentProof: inspected.proof }) });
        if (result.status) current = result.status;
        inspectionProof.current = null; setReview(null);
      }
      check(); setStatuses(rows => rows.map(row => row.pluginId === current.pluginId && row.constituentKey === current.constituentKey ? current : row));
    } catch (err) { /* telemetry-exempt: host details are rendered only through complete authorized review */ if (owner.current.token === token) { setError(errorText(err)); setReview(null); } }
    finally { if (owner.current.token === token) setBusy(false); }
  };
  const inspectionProof = useRef<{ token: symbol; reviewId: string; id: string; proof: string } | null>(null);
  return <section className="space-y-2 text-xs" aria-label="Managed hook review">
    <p>Hooks require Needs you approval of the complete target-host plan. Provider and confinement evidence are additional gates.</p>
    <Button disabled={busy || disabled} onClick={() => setRefresh(value => value + 1)}>Read hook status</Button>
    {error && <p role="alert" className="text-ctp-error">{error}</p>}
    {statuses.map(status => <div key={`${status.pluginId}:${status.constituentKey}`} className="space-y-1 border border-surface-1 p-2">
      <p>{status.constituentKey}: {status.state} · {status.capability} · {status.registration} · last invocation: {status.lastInvocation}</p>
      <p className="font-mono break-all">{status.executionPlanDigest.sha256}</p>
      <Button disabled={busy || disabled || status.state === 'approved'} onClick={() => void act(status, 'review')}>Review complete hook plan</Button>
      <Button disabled={busy || disabled || !review || review.status.reviewId !== status.reviewId || status.capability !== 'eligible'} onClick={() => void act(status, 'approve')}>Approve exact hook plan</Button>
      <Button disabled={busy || disabled || !status.reviewId || !['proposed', 'reviewed'].includes(status.state)} onClick={() => void act(status, 'deny')}>Deny hook</Button>
      <Button disabled={busy || disabled || !status.reviewId} onClick={() => void act(status, 'revoke')}>Revoke hook approval</Button>
      <Button disabled={busy || disabled || status.state !== 'reviewed'} onClick={() => void act(status, 'cancel')}>Cancel hook review</Button>
    </div>)}
    {review && <div role="region" aria-label="Complete inert hook plan">
      <p>Target: {review.finalPlan.target.provider} / {review.finalPlan.target.runtime} / {review.finalPlan.target.platform}</p>
      <p className="font-mono break-all">Previous plan: {review.finalPlan.digestContext.previous?.sha256 ?? 'No prior review'} · Proposed plan: {review.finalPlan.digestContext.proposed.sha256}</p>
      <p>Complete final plan, provenance, ordered selections/exclusions, projection, protected composition, native isolation, command, scripts and restrictions:</p>
      <pre className="whitespace-pre-wrap break-all select-text">{JSON.stringify(review, null, 2)}</pre></div>}
  </section>;
}
