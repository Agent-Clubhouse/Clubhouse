import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_EVALUATE_APPROVAL_TTL_MS, GRANT_REQUEST_DETAILS_MAX, type BrowserEvaluateReview } from '../../shared/grant-requests';
import { reviewApprovalView } from '../../shared/approval-routing';
import { createHash } from 'node:crypto';

vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { browserEvaluateDigest, requestBrowserEvaluateApproval } from './browser-evaluate-approval';
import { answerGrantRequest } from './grant-request-answers';
import { _resetGrantRequestsForTesting, consumeCallApproval, grantRequestKey, listGrantRequests, onGrantRequestsChanged, peekGrantRequest, dropGrantRequestsFor } from './grant-requests';
import { withSettingsSurface } from './settings-audit';
import { buildMobileGrantRequests, runGrantCommand } from './mobile-grant-requests';

const review: BrowserEvaluateReview = { agentId: 'a', widgetId: 'browser', webContentsId: 42, url: 'https://example.com/', uniqueContextId: 'context-1', expression: 'fetch("/private");' + ' '.repeat(600) + 'document.cookie' };
const places = { projects: [{ id: 'p', path: '/p' }], dispatcher: null };
function start(expression = review.expression) {
  const current = vi.fn(() => true);
  const cleanup = vi.fn();
  let invalidate!: () => void;
  const result = requestBrowserEvaluateApproval({ ...review, expression }, { projectPath: '/p', agentName: 'Ada' }, current, (fn) => { invalidate = fn; return cleanup; });
  const request = listGrantRequests().at(-1);
  return { current, cleanup, result, request: request!, invalidate: () => invalidate() };
}
function answer(id: string, allow: boolean, digest: string | undefined, surface: 'ui' | 'mobile' | 'annex_desktop' | 'mcp' | 'dispatcher' | 'system' = 'ui') {
  return withSettingsSurface(surface, surface === 'ui' ? undefined : 'peer', () => answerGrantRequest(id, allow, undefined, surface === 'mobile' || surface === 'annex_desktop' ? () => {} : undefined, digest));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  _resetGrantRequestsForTesting();
});
afterEach(() => {
  for (const request of listGrantRequests()) dropGrantRequestsFor(request.agentId);
  vi.useRealTimers();
});

describe('Browser evaluation held approval (#3991)', () => {
  it.each(['ui', 'mobile', 'annex_desktop'] as const)('uses the same complete review and digest on %s, executes only the waiting call', async (surface) => {
    const pending = start();
    const row = buildMobileGrantRequests(places)[0];
    expect(row.browserEvaluateReview).toEqual(review);
    expect(row.answers).toEqual(['allow_once', 'decline']);
    expect(row.allowEffect).toContain('waiting expression once');
    const digest = createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex');
    expect(browserEvaluateDigest(pending.request)).toBe(digest);
    const key = grantRequestKey(pending.request.requestId)!;
    expect(await answer(pending.request.requestId, true, digest, surface)).toEqual({ ok: true });
    expect(await pending.result).toMatchObject({ allowed: true });
    expect(pending.cleanup).toHaveBeenCalledOnce();
    expect(listGrantRequests()).toEqual([]);
    expect(consumeCallApproval(key)).toBe(false);
  });

  it.each(['mobile', 'annex_desktop'] as const)('answers from the authenticated %s command path, without a second host gate', async (surface) => {
    const pending = start();
    const command = { version: 1 as const, epoch: 'e', commandId: 'c', type: 'grant.answer' as const, requestId: pending.request.requestId, answer: 'allow_once' as const, reviewedDigest: browserEvaluateDigest(pending.request)! };
    const run = () => withSettingsSurface(surface, 'peer', () => runGrantCommand(command, places, { viewer: 'peer', assertAuthorized: () => {} }));
    expect(await run()).toMatchObject({ requestId: pending.request.requestId, answer: 'allow_once' });
    expect(await pending.result).toMatchObject({ allowed: true });
    await expect(run()).rejects.toMatchObject({ code: 'grant_request_not_found' });
  });

  it('takes only the first of competing host/desktop/phone answers', async () => {
    const pending = start();
    const id = pending.request.requestId;
    const digest = browserEvaluateDigest(pending.request)!;
    const results = await Promise.all([answer(id, false, digest, 'mobile'), answer(id, true, digest, 'annex_desktop'), answer(id, true, digest)]);
    expect(results.map((r) => r.ok)).toEqual([true, false, false]);
    expect(await pending.result).toMatchObject({ allowed: false, error: 'User denied JavaScript execution' });
  });

  it('expires on the host after one minute even if every remote device disconnects', async () => {
    const closed: unknown[] = [];
    onGrantRequestsChanged((change) => { if (change.kind === 'closed') closed.push(change); });
    const pending = start();
    expect(Date.parse(pending.request.expiresAt) - Date.parse(pending.request.createdAt)).toBe(BROWSER_EVALUATE_APPROVAL_TTL_MS);
    await vi.advanceTimersByTimeAsync(BROWSER_EVALUATE_APPROVAL_TTL_MS + 1);
    expect(await pending.result).toMatchObject({ allowed: false, error: expect.stringContaining('expired') });
    expect(closed).toContainEqual({ kind: 'closed', reason: 'expired', requestIds: [pending.request.requestId] });
    expect(listGrantRequests()).toEqual([]);
    expect(await answer(pending.request.requestId, true, browserEvaluateDigest(pending.request)!)).toMatchObject({ ok: false });
    expect(pending.cleanup).toHaveBeenCalledOnce();
  });

  it.each(['mcp', 'dispatcher', 'system'] as const)('refuses a %s answer, even with the correct digest', async (surface) => {
    const pending = start();
    expect(await answer(pending.request.requestId, true, browserEvaluateDigest(pending.request)!, surface)).toMatchObject({ ok: false, error: expect.stringContaining('human') });
    expect(listGrantRequests()).toHaveLength(1);
    pending.invalidate();
    expect(await pending.result).toMatchObject({ allowed: false });
  });

  it('refuses missing/wrong digests and a changed expression tail or target', async () => {
    const pending = start();
    const id = pending.request.requestId;
    const digest = browserEvaluateDigest(pending.request)!;
    for (const value of [undefined, '0'.repeat(64)]) expect(await answer(id, true, value)).toMatchObject({ ok: false });
    for (const key of ['expression', 'url', 'uniqueContextId', 'widgetId'] as const) {
      const stored = peekGrantRequest(id)!.browserEvaluateReview!;
      const original = stored[key];
      stored[key] += 'changed';
      expect(await answer(id, true, digest)).toMatchObject({ ok: false });
      stored[key] = original;
    }
    expect(await answer(id, false, digest)).toEqual({ ok: true });
    await pending.result;
  });

  it.each(['ui', 'mobile', 'annex_desktop'] as const)('declines on %s without a digest, with a stale one, or after the review changed', async (surface) => {
    for (const digest of [undefined, '0'.repeat(64)]) {
      const pending = start();
      const id = pending.request.requestId;
      peekGrantRequest(id)!.browserEvaluateReview!.expression += 'changed';
      expect(await answer(id, true, digest, surface)).toEqual({ ok: false, error: 'The browser request changed or was not fully reviewed.' });
      expect(await answer(id, false, digest, surface)).toEqual({ ok: true });
      expect(await pending.result).toMatchObject({ allowed: false, error: 'User denied JavaScript execution' });
      expect(listGrantRequests()).toEqual([]);
    }
  });

  it('a Decline still needs a human surface, and ends a stale page without running it', async () => {
    const pending = start();
    const id = pending.request.requestId;
    expect(await answer(id, false, undefined, 'mcp')).toMatchObject({ ok: false, error: expect.stringContaining('human') });
    expect(listGrantRequests()).toHaveLength(1);
    pending.current.mockReturnValue(false);
    expect(await answer(id, false, undefined)).toMatchObject({ ok: false });
    expect(await pending.result).toMatchObject({ allowed: false });
    expect(listGrantRequests()).toEqual([]);
  });

  it('withdraws on page failure or caller invalidation, synchronizing every view', async () => {
    const pending = start();
    pending.invalidate();
    expect(await pending.result).toMatchObject({ allowed: false, error: expect.stringContaining('withdrawn') });
    expect(buildMobileGrantRequests(places)).toEqual([]);
    expect(pending.cleanup).toHaveBeenCalledOnce();
  });

  it('rechecks current page/caller at answer time and invalidates a granted result before execution', async () => {
    const stale = start();
    stale.current.mockReturnValue(false);
    expect(await answer(stale.request.requestId, true, browserEvaluateDigest(stale.request)!)).toMatchObject({ ok: false });
    expect(await stale.result).toMatchObject({ allowed: false });
    const approved = start();
    expect(await answer(approved.request.requestId, true, browserEvaluateDigest(approved.request)!)).toEqual({ ok: true });
    const permit = await approved.result;
    expect(permit.current()).toBe(true);
    approved.current.mockReturnValue(false);
    expect(permit.current()).toBe(false);
  });

  it('rejects an oversized review equally on all surfaces instead of truncating code', async () => {
    const pending = start('x'.repeat(GRANT_REQUEST_DETAILS_MAX + 1));
    expect(await pending.result).toMatchObject({ allowed: false, error: expect.stringContaining('too large') });
    expect(listGrantRequests()).toEqual([]);
  });

  it('keeps identical concurrent invocations separate; one click releases only one', async () => {
    const one = start();
    const two = start();
    expect(one.request.requestId).not.toBe(two.request.requestId);
    expect(await answer(one.request.requestId, true, browserEvaluateDigest(one.request)!)).toEqual({ ok: true });
    expect(await one.result).toMatchObject({ allowed: true });
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([two.request.requestId]);
    two.invalidate();
    await two.result;
  });
});
