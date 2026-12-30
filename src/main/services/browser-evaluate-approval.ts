/** Browser evaluate is a held call, never a reusable permission or a model retry. */
import { createHash, randomUUID } from 'node:crypto';
import { reviewApprovalView } from '../../shared/approval-routing';
import { BROWSER_EVALUATE_WARNING, type BrowserEvaluateReview, type GrantRequest, type GrantRequestAnswer } from '../../shared/grant-requests';
import { finishGrantAnswer, onGrantRequestsChanged, peekGrantRequest, recordGrantRequest, takeGrantRequest, withdrawGrantRequest } from './grant-requests';
import { recordGrantRequest as recordApprovalEvent } from './grant-telemetry';
import { appLog } from './log-service';
import { currentSettingsOrigin } from './settings-audit';

interface Waiting {
  digest: string;
  current: () => boolean;
  humanAllowed?: boolean;
}
const waiting = new Map<string, Waiting>();

export function browserEvaluateDigest(request: Pick<GrantRequest, 'requestId' | 'browserEvaluateReview'>): string | null {
  const canonical = reviewApprovalView(request)?.canonical;
  return canonical ? createHash('sha256').update(canonical).digest('hex') : null;
}

export async function requestBrowserEvaluateApproval(
  review: BrowserEvaluateReview,
  caller: { projectPath: string; agentName: string },
  current: () => boolean,
  /** Subscribe to target, debugger and caller invalidation, returning cleanup. */
  watch: (invalidate: () => void) => () => void,
): Promise<{ allowed: boolean; current: () => boolean; error?: string }> {
  let requestId: string | undefined;
  let expiresAt = 0;
  let done!: (result: { allowed: boolean; error?: string }) => void;
  const result = new Promise<{ allowed: boolean; error?: string }>((resolve) => { done = resolve; });
  let invalidated = false;
  const stillCurrent = () => !invalidated && Date.now() < expiresAt && current();
  const stop = onGrantRequestsChanged((change) => {
    if (change.kind !== 'closed' || !requestId || !change.requestIds.includes(requestId)) return;
    const humanAllowed = waiting.get(requestId)?.humanAllowed === true;
    waiting.delete(requestId);
    done(change.reason === 'answered'
      ? { allowed: change.allowed === true && humanAllowed, ...(change.allowed && humanAllowed ? {} : { error: 'User denied JavaScript execution' }) }
      : { allowed: false, error: change.reason === 'expired' ? 'JavaScript approval expired without an answer' : 'JavaScript approval withdrawn: the page or caller changed' });
  });
  let unwatch = () => {};
  try {
    // Each invocation owns one request. A competing identical call needs its own click.
    const recorded = recordGrantRequest(`browser-evaluate\0${randomUUID()}`, {
      kind: 'call', agentId: review.agentId, agentName: caller.agentName, projectPath: caller.projectPath,
      actions: ['browser.act'], where: `browser widget ${review.widgetId}`, toolName: 'browser.evaluate',
      browserEvaluateReview: structuredClone(review), detail: BROWSER_EVALUATE_WARNING,
    });
    if (!recorded.ok) return { allowed: false, current: () => false, error: 'Too many approval requests waiting for this agent' };
    requestId = recorded.request.requestId;
    expiresAt = Date.parse(recorded.request.expiresAt);
    const digest = browserEvaluateDigest(recorded.request);
    if (!digest) return { allowed: false, current: () => false, error: 'Browser expression is too large to review completely' };
    waiting.set(requestId, { digest, current: stillCurrent });
    unwatch = watch(() => {
      invalidated = true;
      if (requestId) withdrawGrantRequest(requestId);
    });
    if (!stillCurrent()) withdrawGrantRequest(requestId);
    return { ...await result, current: stillCurrent };
  } finally {
    stop();
    unwatch();
    if (requestId) {
      waiting.delete(requestId);
      withdrawGrantRequest(requestId);
    }
  }
}

/** Only called by the host's human UI or an authenticated remote human UI. */
export function answerBrowserEvaluateApproval(requestId: string, allow: boolean, reviewedDigest?: string, assertAuthorized?: () => void): GrantRequestAnswer {
  const origin = currentSettingsOrigin();
  if (origin.surface !== 'ui' && !(assertAuthorized && origin.actorId && (origin.surface === 'mobile' || origin.surface === 'annex_desktop'))) {
    return { ok: false, error: 'Only a human approval UI can answer this request.' };
  }
  assertAuthorized?.();
  const request = peekGrantRequest(requestId);
  const entry = waiting.get(requestId);
  if (!request?.browserEvaluateReview || !entry) return { ok: false, error: 'This request has expired or was already answered.', reason: 'request_not_found' };
  // Decline runs nothing, so it needs no digest and a stale one doesn't block it.
  if (allow && (!reviewedDigest || reviewedDigest !== entry.digest || browserEvaluateDigest(request) !== entry.digest)) {
    return { ok: false, error: 'The browser request changed or was not fully reviewed.' };
  }
  if (!entry.current()) {
    withdrawGrantRequest(requestId);
    return { ok: false, error: 'The browser page or caller changed. Ask for a new request.' };
  }
  // No await between the current-request check and taking it. First click wins.
  entry.humanAllowed = allow;
  if (!takeGrantRequest(requestId, allow)) return { ok: false, error: 'This request has expired or was already answered.', reason: 'request_not_found' };
  finishGrantAnswer(requestId);
  recordApprovalEvent({ agentId: request.agentId, kind: 'call', outcome: allow ? 'allowed' : 'declined', actions: request.actions });
  appLog('core:mcp', 'info', 'Browser evaluation approval answered', { meta: { requestId, agentId: request.agentId, allow, surface: origin.surface } });
  return { ok: true };
}
