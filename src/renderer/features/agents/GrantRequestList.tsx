/**
 * An agent's Clubhouse permission requests (#2970), each with Allow and
 * Decline: in the review dialog Needs you opens, and at the top of the
 * agent's permissions page. Main applies the answer, tells the agent, and
 * closes the request, which removes it here.
 */

import { reviewApprovalView } from '../../../shared/approval-routing';
import { BrowserEvaluateReview } from './BrowserEvaluateReview';
import { useMemo, useRef, useState } from 'react';
import { describeGrantRequest, GRANT_MODE_LABELS, grantRequestAllowEffect, type GrantChangeReview, type GrantRequest } from '../../../shared/grant-requests';
import { Button } from '../../components/Button';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { grantRequestsFor, useGrantRequestStore } from '../../stores/grantRequestStore';
import { ImportAgentReview, ImportReview } from '../projects/ImportReview';
import { DeleteAgentsReview } from './DeleteAgentsReview';
import { isRepeatClick, swallowHeldKey } from '../../utils/repeat-click';
import { useAgentStore } from '../../stores/agentStore';
import { useToastStore } from '../../stores/toastStore';

/** Answers main passes on to the agent that asked (grant-request-answers `tell`). */
function answerGoesToAgent(request: GrantRequest): boolean {
  return !request.update && !request.browserEvaluateReview && !request.fileOfferReview && !request.remoteCreateReview
    && !request.remoteProjectManagement && !request.toolName?.startsWith('handoff.by_hand.');
}

/** An agent that isn't running gets the answer when it next starts (#4442): say so, since the row goes. */
function noteAnswerForLater(request: GrantRequest): void {
  if (!answerGoesToAgent(request)) return;
  const agent = useAgentStore.getState().agents[request.agentId];
  if (agent?.status !== 'sleeping' && agent?.status !== 'error') return;
  useToastStore.getState().addToast(`${agent.name || request.agentName} isn't running. It gets your answer when it next starts.`, 'info');
}

type Answering = ReturnType<typeof useGrantAnswering>;

/** Sends answers for the review surfaces: one at a time, to the request acted on (#3606). */
export function useGrantAnswering(onAnswered?: () => void) {
  const remove = useGrantRequestStore((s) => s.remove);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  // Set before the first await, so a second activation in the same tick finds it.
  const inFlight = useRef(false);
  const answer = async (request: GrantRequest, allow: boolean, updateMode?: import('../../../shared/app-update').AppUpdateMode) => {
    // Answers exactly the row the user acted on: not one that has left the store, and not twice.
    if (inFlight.current || !useGrantRequestStore.getState().requests[request.requestId]) return;
    inFlight.current = true;
    setBusy(request.requestId);
    setError(null);
    try {
      const needsDigest = Boolean(request.browserEvaluateReview || request.grantChangeReview);
      const canonical = needsDigest ? reviewApprovalView(request)?.canonical : undefined;
      if (needsDigest && !canonical) throw new Error('Request cannot be reviewed completely');
      const bytes = canonical ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)) : null;
      const digest = bytes ? Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('') : undefined;
      const result = digest
        ? await window.clubhouse.agent.answerGrantRequest(request.requestId, allow, undefined, digest)
        : updateMode
        ? await window.clubhouse.agent.answerGrantRequest(request.requestId, allow, updateMode)
        : await window.clubhouse.agent.answerGrantRequest(request.requestId, allow);
      if (result.ok === true) {
        remove([request.requestId]);
        noteAnswerForLater(request);
        onAnswered?.();
      }
      else setError({ id: request.requestId, message: result.error });
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      setError({ id: request.requestId, message: "Couldn't send your answer. Try again." });
    } finally {
      // Also when onAnswered throws: the lock must not outlive the call.
      inFlight.current = false;
      setBusy(null);
    }
  };
  /** A file offer's Save (#5167): File offers' own folder picker on this computer, which also takes this request. */
  const saveFileOffer = async (request: GrantRequest) => {
    const offerId = request.fileOfferReview?.offerId;
    if (!offerId || inFlight.current || !useGrantRequestStore.getState().requests[request.requestId]) return;
    inFlight.current = true;
    setBusy(request.requestId);
    setError(null);
    try {
      const result = await window.clubhouse.project.saveHandoffArtifact({ action: 'save', id: offerId });
      if (result.ok === true) {
        remove([request.requestId]);
        onAnswered?.();
      } else if (result.error.code !== 'cancelled') {
        setError({ id: request.requestId, message: result.error.code === 'busy' ? 'This file offer is being answered elsewhere.' : "Couldn't save the file. It is still in File offers." });
      }
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      setError({ id: request.requestId, message: "Couldn't save the file. It is still in File offers." });
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };
  return { answer, saveFileOffer, busy, error };
}

/** Structured before → after review for a self-permission change request (#5889). */
export function GrantChangeReviewCard({ review }: { review: GrantChangeReview }) {
  return (
    <div className="rounded border border-surface-0 bg-ctp-mantle/60 p-2 text-xs text-ctp-subtext1 flex flex-col gap-1" data-testid="grant-change-review">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-ctp-text">{review.actionLabel}</span>
        <span className="text-ctp-overlay1">({review.action})</span>
        <span>on</span>
        <span className="font-medium text-ctp-text">{review.targetLabel}</span>
      </div>
      <div className="flex items-center gap-1.5" data-testid="grant-change-transition">
        <span>{GRANT_MODE_LABELS[review.beforeMode]}</span>
        <span aria-hidden="true">→</span>
        <span className="font-medium text-ctp-text">{GRANT_MODE_LABELS[review.afterMode]}</span>
      </div>
      {review.widerAskLabel && (
        <p className="text-ctp-overlay1" data-testid="grant-change-wider-ask">
          Still asks first through {review.widerAskLabel}.
        </p>
      )}
      {review.triggeredByRemote && (
        <p className="text-ctp-warning" data-testid="grant-change-remote-warning">
          Requested during a remote or federated turn — requires your approval.
        </p>
      )}
    </div>
  );
}

/** What a request asks and why, with anything the user should read before answering. */
export function GrantRequestBody({ r }: { r: GrantRequest }) {
  return (
    <div className="flex flex-col gap-1.5 text-[13px]">
      <p className="text-ctp-text">{describeGrantRequest(r)}</p>
      {r.grantChangeReview && <GrantChangeReviewCard review={r.grantChangeReview} />}
      {r.reason && <p className="text-ctp-subtext1">Its reason: {r.reason}</p>}
      {r.importReview && <ImportReview plan={r.importReview} />}
      {r.agentReview && <ImportAgentReview review={r.agentReview} />}
      {r.browserEvaluateReview && <BrowserEvaluateReview review={r.browserEvaluateReview} expiresAt={r.expiresAt} />}
      {r.deleteReview && <DeleteAgentsReview review={r.deleteReview} />}
      {r.details && (
        <pre className="max-h-40 overflow-auto rounded bg-ctp-mantle p-2 text-xs text-ctp-subtext1 whitespace-pre-wrap break-words">{r.details}</pre>
      )}
      <p className="text-xs text-ctp-overlay1">{grantRequestAllowEffect(r)}</p>
    </div>
  );
}

/** A request's answers. An update has explicit restart choices, never a generic Allow. */
export function GrantRequestActions({ r, answering }: { r: GrantRequest; answering: Answering }) {
  const { answer, saveFileOffer, busy } = answering;
  return (
    <div className="flex items-center gap-2">
      {r.fileOfferReview ? <Button kind="primary" onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void saveFileOffer(r); }} disabled={busy !== null} data-testid="grant-request-save-file">Choose folder and save</Button>
      : r.update ? <>
        <Button kind="primary" onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer(r, true, 'now'); }} disabled={busy !== null}>Restart now</Button>
        <Button onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer(r, true, 'when_idle'); }} disabled={busy !== null}>Restart when idle</Button>
      </> : <Button kind="primary" onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer(r, true); }} disabled={busy !== null} data-testid="grant-request-allow">Allow</Button>}
      <Button onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer(r, false); }} disabled={busy !== null} data-testid="grant-request-decline">{r.update ? 'Cancel' : 'Decline'}</Button>
    </div>
  );
}

/** Why an answer didn't go through, on the request it was for. */
export function GrantRequestError({ r, answering }: { r: GrantRequest; answering: Answering }) {
  const { error } = answering;
  return error?.id === r.requestId ? <p role="alert" className="text-xs text-ctp-error">{error.message}</p> : null;
}

export function GrantRequestList({ agentId, agentName, onAnswered }: {
  agentId: string;
  agentName: string;
  /** After an answer went through, so a page showing the agent's permissions can reload them. */
  onAnswered?: () => void;
}) {
  const all = useGrantRequestStore((s) => s.requests);
  const requests = useMemo(() => grantRequestsFor(all, agentId), [all, agentId]);
  const answering = useGrantAnswering(onAnswered);

  if (requests.length === 0) return null;
  return (
    <ul className="flex flex-col gap-3" data-testid="grant-request-list" aria-label={`${agentName}'s permission requests`}>
      {requests.map((r) => (
        <li key={r.requestId} className="flex flex-col gap-1.5" data-testid={`grant-request-${r.requestId}`}>
          <GrantRequestBody r={r} />
          <GrantRequestActions r={r} answering={answering} />
          <GrantRequestError r={r} answering={answering} />
        </li>
      ))}
    </ul>
  );
}
