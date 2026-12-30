import { createHash } from 'crypto';
import { deleteReviewError } from '../../shared/delete-agents';
import { reviewApprovalView } from '../../shared/approval-routing';
/**
 * The user's answer to a Clubhouse permission request (#2970). Only the
 * user's own surfaces call this: Needs you, and `grant.answer` (#3205) from
 * a device that controls this computer, which comes through here too.
 *
 * - A call request: Allow lets that one call through when the agent makes it
 *   again; the agent's permissions don't change.
 * - A permission request: Allow adds the permission to the agent's saved
 *   permissions, through the same path as its permissions page.
 *
 * Either way the agent is told. An agent that isn't running gets the answer
 * when it next starts (#4442): once its start has finished, or when it connects
 * to Clubhouse with a session that can take it. It isn't woken for it. An agent
 * that is waiting for an answer in its terminal gets it with its next turn.
 */

import { answerBrowserEvaluateApproval } from './browser-evaluate-approval';
import { answerFileOfferRequest } from './file-offer-requests';
import { GRANT_ACTION_LABELS } from '../../shared/agent-grants';
import { GRANT_MODE_LABELS, type GrantRequest, type GrantRequestAnswer } from '../../shared/grant-requests';
import { setAgentGrant } from './agent-grants-service';
import type { GrantChangeApprovalSnapshot } from './clubhouse-mcp/tools/grant-request-tools';
import { deliverHelperUpdate } from './clubhouse-mcp/tools/helper-delivery';
import { finishGrantAnswer, grantRequestKey, peekGrantRequest, type QueuedAnswer, queueAnswerFor, restoreGrantRequest, takenGrantRequestScope, takeGrantRequest, takeQueuedAnswers } from './grant-requests';
import { onAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { onAgentInputReady } from './agent-input-ready';
import { getAgentRuntime } from './agent-runtime';
import { isAgentWaitingError, MAY_REPEAT, mayHaveLanded, onMayTakeInput, TypedNotSubmittedError } from './agent-runtime/terminal-input-guard';
import { appLog } from './log-service';
import { recordGrantRequest } from './grant-telemetry';
import { currentSettingsOrigin } from './settings-audit';
import { recordDispatcherControl } from '../telemetry/dispatcher-telemetry';
import { errorText } from '../../shared/error-text';

function send(agentId: string, text: string) {
  return deliverHelperUpdate(agentId, `[Clubhouse] ${text}`, { fromClubhouse: true, text });
}

/** A clock time every reader sees the same. */
function utcClock(time: number): string {
  const d = new Date(time);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

let deliversOnStart: (() => void) | null = null;

/**
 * A handshake can come before a chat session exists (Antigravity's start waits
 * for it), so the end of a chat start is the other moment to try. Whichever
 * comes first with a session that takes it delivers; the other finds nothing
 * kept. A terminal's start ends before its CLI is up (the command waits for the
 * shell), so a terminal agent gets it on the handshake, or once a prompt it was
 * waiting on is over.
 */
function deliverOnStart(): void {
  if (deliversOnStart) return;
  const offConnect = onAgentMcpConnected((agentId) => { deliverKeptAnswers(agentId); });
  const offReady = onAgentInputReady((agentId) => {
    if (getAgentRuntime(agentId)?.kind === 'chat') deliverKeptAnswers(agentId);
  });
  const offInput = onMayTakeInput(deliverKeptAnswers);
  deliversOnStart = () => { offConnect(); offReady(); offInput(); };
}

const markRepeat = (text: string) => (text.endsWith(MAY_REPEAT) ? text : `${text} ${MAY_REPEAT}`);

/** A send that threw is kept to try again, unless it may have been submitted. One left in the input box says it may repeat. */
function keepUnlessMaybeSent(agentId: string, answer: QueuedAnswer, err: unknown): void {
  if (err instanceof TypedNotSubmittedError) queueAnswerFor(agentId, { ...answer, text: markRepeat(answer.text) });
  else if (!mayHaveLanded(err)) queueAnswerFor(agentId, answer);
}

/** Keep an answer until the agent can take it: its context may have moved on by then, so it says when. */
function keepForLater(request: GrantRequest, text: string, answeredAt: number, meanwhile = 'While you weren\'t running'): void {
  const late = `${meanwhile}, the user answered the request you made at ${utcClock(Date.parse(request.createdAt))} (answered at ${utcClock(answeredAt)}). ${text}`;
  queueAnswerFor(request.agentId, { text: late, until: Date.parse(request.expiresAt) });
  deliverOnStart();
  appLog('core:mcp', 'info', 'Permission answer kept until the agent can take it', { meta: { agentId: request.agentId } });
}

/** Give an agent the answers it missed, now that it is connected. One that still can't go is kept. */
function deliverKeptAnswers(agentId: string): void {
  for (const answer of takeQueuedAnswers(agentId)) {
    send(agentId, answer.text).then((delivery) => {
      if (delivery !== 'delivered') queueAnswerFor(agentId, answer);
    }).catch((err: unknown) => {
      // telemetry-exempt: logged, and kept for the next start unless it may have landed
      keepUnlessMaybeSent(agentId, answer, err);
      appLog('core:mcp', 'warn', 'Kept permission answer not delivered', { meta: { agentId, error: errorText(err) } });
    });
  }
}

/** Tell the agent now, or keep it for its next start when it isn't running. */
function tell(request: GrantRequest, text: string): void {
  const { agentId } = request;
  const answeredAt = Date.now();
  send(agentId, text).then((delivery) => {
    if (delivery !== 'delivered') keepForLater(request, text, answeredAt);
  }).catch((err: unknown) => {
    // It was not submitted, so the answer can still go.
    const typed = err instanceof TypedNotSubmittedError;
    if (typed || isAgentWaitingError(err)) {
      return keepForLater(request, typed ? markRepeat(text) : text, answeredAt, 'While you were waiting for an answer in your terminal');
    }
    // telemetry-exempt: logged; the answer stands whether or not the agent hears it
    appLog('core:mcp', 'warn', 'Permission answer not delivered', { meta: { agentId, error: errorText(err) } });
  });
}

/** For tests: forget the connection listener. */
export function _resetKeptAnswerDeliveryForTesting(): void {
  deliversOnStart?.();
  deliversOnStart = null;
}

function isGrantChangeApprovalSnapshot(value: unknown): value is GrantChangeApprovalSnapshot {
  return !!value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'grant_change';
}

function isStaleGrantChangeError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'grant_change_stale';
}

function what(request: GrantRequest): string {
  if (request.kind === 'call') return `your ${request.toolName ?? 'tool'} call`;
  if (request.grantChangeReview) {
    const r = request.grantChangeReview;
    return `${r.actionLabel} (${r.action}) on ${r.targetLabel} (${GRANT_MODE_LABELS[r.beforeMode]} → ${GRANT_MODE_LABELS[r.afterMode]})`;
  }
  const action = request.actions[0];
  return `${GRANT_ACTION_LABELS[action] ?? action} (${action}) on ${request.where}`;
}

export async function answerGrantRequest(requestId: string, allow: boolean, updateMode?: import('../../shared/app-update').AppUpdateMode, assertAuthorized?: () => void, reviewedDigest?: string): Promise<GrantRequestAnswer> {
  const pending = peekGrantRequest(requestId);
  if (pending && deleteReviewError(pending.deleteReview, pending.toolName)) return { ok: false, error: 'This deletion review is invalid.' };
  if (pending?.browserEvaluateReview) {
    if (updateMode !== undefined) return { ok: false, error: 'This request is not an update approval.' };
    return answerBrowserEvaluateApproval(requestId, allow, reviewedDigest, assertAuthorized);
  }
  if (pending?.fileOfferReview) {
    if (updateMode !== undefined || allow && reviewedDigest !== undefined) return { ok: false, error: 'This request is a file offer: accept or decline it.' };
    return answerFileOfferRequest(requestId, allow, assertAuthorized);
  }
  if (pending?.kind === 'grant' || pending?.deleteReview || pending?.remoteCreateReview || pending?.remoteProjectManagement || pending?.toolName?.startsWith('handoff.by_hand.')) {
    const { surface, actorId } = currentSettingsOrigin();
    if (surface !== 'ui' && !(assertAuthorized && actorId && (surface === 'annex_desktop' || surface === 'mobile'))) {
      return { ok: false, error: 'Only a human approval UI can answer this request.' };
    }
  }
  // Decline approves nothing, so it needs no digest and a stale one doesn't block it.
  if (pending?.grantChangeReview && allow) {
    const view = reviewApprovalView(pending);
    const expected = view?.canonical ? createHash('sha256').update(view.canonical).digest('hex') : null;
    if (!expected || !reviewedDigest || expected !== reviewedDigest) {
      return { ok: false, error: 'The request changed or was not fully reviewed.' };
    }
  }
  if (peekGrantRequest(requestId)?.update) {
    const { answerAppUpdateRequest } = await import('./app-update-request');
    assertAuthorized?.();
    return answerAppUpdateRequest(requestId, allow, updateMode);
  }
  if (updateMode !== undefined) return { ok: false, error: 'This request is not an update approval.' };
  assertAuthorized?.();
  // Used up before anything is saved, so a second answer, or the expiry, can't land meanwhile.
  const key = grantRequestKey(requestId);
  const request = takeGrantRequest(requestId, allow);
  if (!request || key === null) return { ok: false, error: 'This request has expired or was already answered.' };
  const scope = takenGrantRequestScope(requestId);
  if (allow && request.kind === 'grant' && request.target) {
    try {
      const snapshot = isGrantChangeApprovalSnapshot(scope?.snapshot) ? scope.snapshot : undefined;
      if (snapshot) {
        await setAgentGrant(
          request.projectPath,
          request.agentId,
          { action: snapshot.action, target: snapshot.target, mode: snapshot.afterMode },
          {
            expectedBeforeMode: snapshot.expectedBeforeMode,
            expectedGrantRevision: snapshot.expectedGrantRevision,
            ...(request.reason && { reason: request.reason }),
          },
        );
      } else if (request.grantChangeReview) {
        await setAgentGrant(
          request.projectPath,
          request.agentId,
          { action: request.grantChangeReview.action, target: request.grantChangeReview.target, mode: request.grantChangeReview.afterMode },
          {
            expectedBeforeMode: request.grantChangeReview.beforeMode,
            ...(request.reason && { reason: request.reason }),
          },
        );
      } else {
        await setAgentGrant(request.projectPath, request.agentId, { action: request.actions[0], target: request.target, mode: 'allow' });
      }
    } catch (err) {
      // telemetry-exempt: user-facing answer error returned directly to the approval caller
      // Stale TOCTOU mismatch: never restore the invalidated request.
      if (isStaleGrantChangeError(err)) {
        finishGrantAnswer(requestId);
        return { ok: false, error: errorText(err) };
      }
      // Put back, so the user can decline it or change the permissions page instead.
      restoreGrantRequest(request, key);
      return { ok: false, error: errorText(err) };
    }
  }
  finishGrantAnswer(requestId);
  recordGrantRequest({ agentId: request.agentId, kind: request.kind, outcome: allow ? 'allowed' : 'declined', actions: request.actions });
  if (request.kind === 'call' && request.actions.includes('connection.bootstrap')) {
    recordDispatcherControl({
      tool: request.toolName ?? 'create_managed_agent', actorId: request.agentId, targets: [],
      requested: { requestId: request.requestId },
      outcome: allow ? 'ok' : 'refused', code: allow ? 'bootstrap_approved' : 'bootstrap_declined',
    });
  }
  appLog('core:mcp', 'info', allow ? 'Permission request allowed' : 'Permission request declined', {
    meta: { agentId: request.agentId, requestId, kind: request.kind, surface: currentSettingsOrigin().surface },
  });
  // These app-owned operations consume the answer on retry; no agent made the call.
  if (request.remoteCreateReview || request.remoteProjectManagement || request.toolName?.startsWith('handoff.by_hand.')) return { ok: true };
  if (!allow) tell(request, `The user declined ${what(request)}. Don't ask again for the same thing; carry on without it or ask them in your reply.`);
  else if (request.kind === 'call') tell(request, `The user allowed ${what(request)}. Make the same call again, with the same arguments, to run it once.`);
  else if (request.grantChangeReview) tell(request, `The user allowed changing ${what(request)}. The change is active now.`);
  else tell(request, `The user allowed ${what(request)}. You have it now.`);
  return { ok: true };
}
