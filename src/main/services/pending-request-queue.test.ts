import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_EVALUATE_APPROVAL_TTL_MS, GRANT_REQUEST_TTL_MS, MAX_PENDING_GRANT_REQUESTS_PER_AGENT, MAX_PENDING_REMOTE_CREATES,
} from '../../shared/grant-requests';
import type { HelperDisposeRequest } from '../../shared/types';
import {
  _resetGrantRequestsForTesting, callApprovalVersion, callKey, consumeCallApproval, consumeCallApprovalScope,
  dropCallApprovalsFor, dropGrantRequestsFor, finishGrantAnswer, listGrantRequests, onGrantRequestsChanged,
  queueAnswerFor, recordGrantRequest, restoreGrantRequest, takeGrantRequest, takenGrantRequestScope, takeQueuedAnswers,
} from './grant-requests';
import {
  _resetStartRequestsForTesting, dropStartRequestsFor, listStartRequests, MAX_PENDING_STARTS_PER_ORCHESTRATOR,
  onStartRequestsChanged, recordStartRequest, START_REQUEST_TTL_MS, takeStartRequest,
} from './helper-start-requests';
import {
  _resetDisposeRequestsForTesting, findDisposeRequest, hasPendingDisposeRequest, listDisposeRequests,
  onDisposeRequestsChanged, recordDisposeRequest, takeDisposeRequest, updateDisposeRequestChecks,
} from './helper-dispose-requests';
import { recordGrantRequest as recordRequestEvent } from './grant-telemetry';
import { PendingRequestQueue } from './pending-request-queue';

vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));

const grant = { kind: 'call' as const, agentId: 'agent', agentName: 'Agent', projectPath: '/p', actions: ['settings.app.write' as const], where: 'app', toolName: 'tool' };
const dispose = (helperId = 'helper'): HelperDisposeRequest => ({
  projectPath: '/p', orchestratorId: 'orch', helperId, helperName: 'Helper',
  checks: { dirty: 1, unpushed: 0, unmerged: 0 }, forceRequested: false,
});

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.clearAllMocks();
});

afterEach(() => {
  _resetGrantRequestsForTesting();
  _resetStartRequestsForTesting();
  _resetDisposeRequestsForTesting();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('real pending request policies', () => {
  it.each(['grant', 'start', 'dispose'] as const)('%s preserves its cap, lifetime, duplicate rule and exact events', (kind) => {
    const changes = vi.fn();
    if (kind === 'grant') {
      expect(MAX_PENDING_GRANT_REQUESTS_PER_AGENT).toBe(3);
      expect(GRANT_REQUEST_TTL_MS).toBe(24 * 60 * 60 * 1000);
      onGrantRequestsChanged(changes);
      const first = recordGrantRequest('first', grant);
      if (!first.ok) throw new Error('not recorded');
      expect(first.request).toMatchObject({ createdAt: new Date(0).toISOString(), expiresAt: new Date(GRANT_REQUEST_TTL_MS).toISOString() });
      expect(recordGrantRequest('first', grant, 1)).toEqual({ ...first, reused: true });
      expect(changes.mock.calls).toEqual([[{ kind: 'added', request: first.request }]]);
      for (let i = 1; i < MAX_PENDING_GRANT_REQUESTS_PER_AGENT; i++) recordGrantRequest(`k${i}`, grant);
      expect(recordGrantRequest('over', grant)).toEqual({ ok: false, reason: 'too_many', waiting: MAX_PENDING_GRANT_REQUESTS_PER_AGENT });
      expect(recordGrantRequest('other', { ...grant, agentId: 'other' }).ok).toBe(true);
      const ids = listGrantRequests().map((r) => r.requestId);
      changes.mockClear();
      vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS);
      expect(changes).not.toHaveBeenCalled();
      expect(listGrantRequests()).toEqual([]);
      expect(changes.mock.calls).toEqual([[{ kind: 'closed', requestIds: ids, reason: 'expired' }]]);
      expect(recordRequestEvent).toHaveBeenCalledWith({ agentId: 'agent', kind: 'call', outcome: 'expired', actions: grant.actions });
      expect(vi.getTimerCount()).toBe(0);
    } else if (kind === 'start') {
      expect(MAX_PENDING_STARTS_PER_ORCHESTRATOR).toBe(3);
      expect(START_REQUEST_TTL_MS).toBe(24 * 60 * 60 * 1000);
      onStartRequestsChanged(changes);
      const args = { name: 'first', task: 'work' };
      const first = recordStartRequest('/p', 'orch', 'Orch', args);
      if (!first.ok) throw new Error('not recorded');
      expect(first.request).toMatchObject({ createdAt: new Date(0).toISOString(), expiresAt: new Date(START_REQUEST_TTL_MS).toISOString() });
      expect(recordStartRequest('/p/', 'orch', 'Renamed', args, 1)).toEqual({ ...first, reused: true });
      expect(changes.mock.calls).toEqual([[{ kind: 'added', request: first.request }]]);
      for (let i = 1; i < MAX_PENDING_STARTS_PER_ORCHESTRATOR; i++) recordStartRequest('/p', 'orch', 'Orch', { ...args, model: `m${i}` });
      expect(recordStartRequest('/p', 'orch', 'Orch', { ...args, task: 'changed' })).toEqual({ ok: false, reason: 'too_many', waiting: MAX_PENDING_STARTS_PER_ORCHESTRATOR });
      expect(recordStartRequest('/other', 'orch', 'Orch', args).ok).toBe(true);
      expect(recordStartRequest('/p', 'other', 'Other', args).ok).toBe(true);
      const ids = listStartRequests().map((r) => r.requestId);
      changes.mockClear();
      vi.advanceTimersByTime(START_REQUEST_TTL_MS + 1);
      expect(changes.mock.calls).toEqual([[{ kind: 'closed', requestIds: ids }]]);
      expect(listStartRequests()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } else {
      onDisposeRequestsChanged(changes);
      recordDisposeRequest('/p', 'helper', 'orch', dispose());
      const first = listDisposeRequests()[0];
      recordDisposeRequest('/p', 'helper', 'orch', dispose(), 1);
      const second = listDisposeRequests()[0];
      expect(second.requestId).not.toBe(first.requestId);
      expect(changes.mock.calls).toEqual([
        [{ kind: 'added', pending: first }],
        [{ kind: 'closed', requestId: first.requestId, projectPath: '/p', helperId: 'helper', replaced: true }],
        [{ kind: 'added', pending: second }],
      ]);
      for (let i = 0; i < 10; i++) recordDisposeRequest('/p', `h${i}`, 'orch', dispose(`h${i}`));
      expect(listDisposeRequests()).toHaveLength(11);
      vi.advanceTimersByTime(2 * GRANT_REQUEST_TTL_MS);
      expect(listDisposeRequests()).toHaveLength(11);
      expect(vi.getTimerCount()).toBe(0);
      changes.mockClear();
      recordDisposeRequest('/p', 'helper', 'orch');
      expect(changes.mock.calls).toEqual([[{ kind: 'closed', requestId: second.requestId, projectPath: '/p', helperId: 'helper', replaced: true }]]);
      expect(hasPendingDisposeRequest('/p', 'helper')).toBe(true);
      expect(takeDisposeRequest('/p', 'helper', 'orch')).toBe(true);
      expect(changes).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps remote quotas separate and counts private pending owners across UI agents', () => {
    const scope = { context: 'target', pendingOwner: 'owner', asks: [] };
    const remote = { ...grant, remoteCreateReview: { machine: 'm', machineName: 'Machine', name: 'Group', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } };
    expect(MAX_PENDING_REMOTE_CREATES).toBe(6);
    for (let i = 0; i < MAX_PENDING_REMOTE_CREATES; i++) expect(recordGrantRequest(`remote${i}`, remote, 0, scope).ok).toBe(true);
    expect(recordGrantRequest('remote-over', remote, 0, scope)).toEqual({ ok: false, reason: 'too_many', waiting: MAX_PENDING_REMOTE_CREATES });
    for (let i = 0; i < MAX_PENDING_GRANT_REQUESTS_PER_AGENT; i++) expect(recordGrantRequest(`own${i}`, { ...grant, agentId: `ui${i}` }, 0, scope).ok).toBe(true);
    expect(recordGrantRequest('own-over', grant, 0, scope)).toEqual({ ok: false, reason: 'too_many', waiting: MAX_PENDING_GRANT_REQUESTS_PER_AGENT });
  });

  it('keeps browser evaluations short-lived and out of reusable call approvals', () => {
    const review = { agentId: 'agent', widgetId: 'widget', webContentsId: 1, url: 'https://example.test', uniqueContextId: 'context', expression: '1' };
    const result = recordGrantRequest('browser', { ...grant, browserEvaluateReview: review });
    if (!result.ok) throw new Error('not recorded');
    expect(Date.parse(result.request.expiresAt)).toBe(BROWSER_EVALUATE_APPROVAL_TTL_MS);
    takeGrantRequest(result.request.requestId, true);
    expect(consumeCallApproval('browser')).toBe(false);
    recordGrantRequest('browser-expiry', { ...grant, browserEvaluateReview: review });
    vi.advanceTimersByTime(BROWSER_EVALUATE_APPROVAL_TTL_MS + 1);
    expect(listGrantRequests()).toEqual([]);
  });

  it('consumes grant approvals once and refuses changed arguments, scope, revoked and expired approvals', () => {
    const key = callKey('agent', 'tool', { value: 1 });
    const scope = { context: 'original', pendingOwner: 'owner', asks: [{ action: 'settings.app.write' as const, where: 'app' }], snapshot: { revision: 1 } };
    const first = recordGrantRequest(key, grant, 0, scope);
    if (!first.ok) throw new Error('not recorded');
    takeGrantRequest(first.request.requestId, true);
    expect(takeGrantRequest(first.request.requestId, true)).toBeNull();
    expect(consumeCallApproval(callKey('agent', 'tool', { value: 2 }))).toBe(false);
    expect(consumeCallApprovalScope(key)).toEqual({ requestId: first.request.requestId, scope });
    expect(consumeCallApprovalScope(key)).toBeNull();
    expect(consumeCallApproval(key)).toBe(false);
    const changes = vi.fn();
    onGrantRequestsChanged(changes);
    const old = recordGrantRequest(key, grant, 0, scope);
    const current = recordGrantRequest(key, grant, 0, { ...scope, context: 'changed' });
    if (!old.ok || !current.ok) throw new Error('not recorded');
    expect(changes.mock.calls).toEqual([
      [{ kind: 'added', request: old.request }],
      [{ kind: 'closed', requestIds: [old.request.requestId], reason: 'withdrawn' }],
      [{ kind: 'added', request: current.request }],
    ]);
    expect(takeGrantRequest(old.request.requestId, true)).toBeNull();
    takeGrantRequest(current.request.requestId, true);
    const version = callApprovalVersion('agent');
    dropCallApprovalsFor('agent');
    expect(callApprovalVersion('agent')).toBe(version + 1);
    expect(consumeCallApproval(key)).toBe(false);
    const expiring = recordGrantRequest(key, grant);
    if (!expiring.ok) throw new Error('not recorded');
    takeGrantRequest(expiring.request.requestId, true);
    expect(consumeCallApproval(key, GRANT_REQUEST_TTL_MS)).toBe(false);
  });

  it('restores only unfinished grant answers with their original private scope', () => {
    const scope = { context: 'original', pendingOwner: 'owner', asks: [], snapshot: { version: 1 } };
    const result = recordGrantRequest('key', grant, 0, scope);
    if (!result.ok) throw new Error('not recorded');
    expect(restoreGrantRequest(result.request, 'key')).toBe(false);
    takeGrantRequest(result.request.requestId, false);
    scope.snapshot.version = 2;
    const observed = takenGrantRequestScope(result.request.requestId);
    expect(observed?.snapshot).toEqual({ version: 1 });
    expect(restoreGrantRequest(result.request, 'key')).toBe(true);
    takeGrantRequest(result.request.requestId, true);
    expect(consumeCallApprovalScope('key')?.scope.snapshot).toEqual({ version: 1 });
    finishGrantAnswer(result.request.requestId);
    expect(restoreGrantRequest(result.request, 'key')).toBe(false);
    const dropped = recordGrantRequest('drop', grant);
    if (!dropped.ok) throw new Error('not recorded');
    takeGrantRequest(dropped.request.requestId, false);
    dropGrantRequestsFor('agent');
    expect(restoreGrantRequest(dropped.request, 'drop')).toBe(false);
  });

  it('uses starts once in their own project and refuses expiry', () => {
    const first = recordStartRequest('/p', 'orch', 'Orch', { name: 'one', task: 'work' });
    if (!first.ok) throw new Error('not recorded');
    expect(takeStartRequest('/other', first.request.requestId)).toBeNull();
    expect(takeStartRequest('/p', first.request.requestId)).toEqual(first.request);
    expect(takeStartRequest('/p', first.request.requestId)).toBeNull();
    const expiring = recordStartRequest('/p', 'orch', 'Orch', { name: 'two', task: 'work' });
    if (!expiring.ok) throw new Error('not recorded');
    expect(takeStartRequest('/p', expiring.request.requestId, START_REQUEST_TTL_MS)).toBeNull();
  });

  it('rotates dispose facts and refuses the old id and wrong orchestrator', () => {
    recordDisposeRequest('/p', 'helper', 'orch', dispose());
    const old = listDisposeRequests()[0];
    const changes = vi.fn();
    onDisposeRequestsChanged(changes);
    const checks = { dirty: 2, unpushed: 3, unmerged: 1 };
    const next = updateDisposeRequestChecks(old.requestId, checks);
    expect(next).not.toBe(old.requestId);
    expect(findDisposeRequest(old.requestId)).toBeNull();
    expect(updateDisposeRequestChecks(old.requestId, checks)).toBeNull();
    expect(findDisposeRequest(next!)).toEqual({ ...old, requestId: next, request: { ...old.request, checks } });
    expect(changes.mock.calls).toEqual([
      [{ kind: 'closed', requestId: old.requestId, projectPath: '/p', helperId: 'helper', replaced: true }],
      [{ kind: 'added', pending: findDisposeRequest(next!) }],
    ]);
    expect(takeDisposeRequest('/p', 'helper', 'other')).toBe(false);
    expect(findDisposeRequest(next!)).not.toBeNull();
    expect(takeDisposeRequest('/p', 'helper', 'orch')).toBe(true);
    expect(takeDisposeRequest('/p', 'helper', 'orch')).toBe(false);
  });

  it('keeps dispose slot ordering on tied timestamps and preserves the slot when replacement construction fails', () => {
    recordDisposeRequest('/p', 'first', 'orch', dispose('first'));
    recordDisposeRequest('/p', 'second', 'orch', dispose('second'));
    recordDisposeRequest('/p', 'first', 'orch', dispose('first'));
    expect(listDisposeRequests().map((r) => r.request.helperId)).toEqual(['first', 'second']);
    const first = listDisposeRequests()[0];
    expect(() => recordDisposeRequest('/p', 'first', 'orch', dispose('first'), NaN)).toThrow(RangeError);
    expect(findDisposeRequest(first.requestId)).toEqual(first);
  });

  it('preserves injected-time scheduling and clears store timers, side maps and retained listeners', () => {
    vi.setSystemTime(1000);
    recordGrantRequest('past', grant, 0);
    recordStartRequest('/p', 'orch', 'Orch', { name: 'past', task: 'work' }, 0);
    vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS - 1000 + 1);
    expect(listGrantRequests()).toEqual([]);
    // Start's timer is relative to the host clock at record time, not the injected time.
    expect(vi.getTimerCount()).toBe(1);
    expect(dropStartRequestsFor('orch')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    const changes = vi.fn();
    onGrantRequestsChanged(changes);
    queueAnswerFor('agent', { text: 'answer', until: Date.now() + 1000 });
    dropCallApprovalsFor('agent');
    _resetGrantRequestsForTesting({ keepListeners: true });
    expect(takeQueuedAnswers('agent')).toEqual([]);
    expect(callApprovalVersion('agent')).toBe(0);
    recordGrantRequest('after-reset', grant);
    expect(changes).toHaveBeenCalledTimes(1);
    _resetGrantRequestsForTesting();
    expect(vi.getTimerCount()).toBe(0);
    recordGrantRequest('no-listeners', grant);
    expect(changes).toHaveBeenCalledTimes(1);
  });
});

interface Entry { id: string; owner: string; until: number; scope: string }
const entry = (id: string, owner = 'owner', until = 100): Entry => ({ id, owner, until, scope: 'original' });

describe('pending queue primitive', () => {
  it('isolates listener exceptions, unsubscribes and resets listeners', () => {
    const queue = new PendingRequestQueue<Entry, string>({ key: (e) => e.id });
    const listener = vi.fn();
    queue.subscribe(() => { throw new Error('listener failed'); });
    const off = queue.subscribe(listener);
    queue.emit('first');
    expect(listener).toHaveBeenCalledWith('first');
    queue.reset({ keepListeners: true });
    queue.emit('second');
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    queue.emit('third');
    expect(listener).toHaveBeenCalledTimes(2);
    queue.reset();
    expect(() => queue.emit('fourth')).not.toThrow();
  });

  it.each(['soonest', 'relative', 'none'] as const)('schedules, unreferences and cleans %s timers on add/take/drop/expire/reset', (mode) => {
    const expired = vi.fn();
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const queue = new PendingRequestQueue<Entry, string>({
      key: (e) => e.id,
      owner: (e) => e.owner,
      ...(mode !== 'none' && { expiry: { at: (e: Entry) => e.until, timer: mode === 'soonest' ? 'soonest' as const : { delay: () => 101 }, expired } }),
    });
    queue.put(entry('later', 'owner', 200));
    queue.put(entry('first'));
    expect(vi.getTimerCount()).toBe(mode === 'none' ? 0 : mode === 'soonest' ? 1 : 2);
    if (mode !== 'none') {
      const result = timeout.mock.results[timeout.mock.results.length - 1];
      const handle = result.value as ReturnType<typeof setTimeout>;
      expect(handle.hasRef()).toBe(false);
    }
    expect(queue.ownerKeys('owner')).toEqual(new Set(['later', 'first']));
    queue.take('first');
    expect(queue.ownerOf('first')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(mode === 'none' ? 0 : 1);
    queue.remove('later');
    expect(queue.ownerKeys('owner')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    queue.put(entry('expiry'));
    vi.advanceTimersByTime(101);
    expect(queue.has('expiry')).toBe(mode === 'none');
    if (mode !== 'none') expect(expired).toHaveBeenCalledWith([entry('expiry')], 101);
    queue.put(entry('reset', 'owner', 500));
    queue.reset();
    expect([...queue.values()]).toEqual([]);
    expect(queue.ownerKeys('owner')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies owner caps after duplicate reuse or replacement without constructing refused entries', () => {
    const queue = new PendingRequestQueue<Entry, string>({ key: (e) => e.id });
    const record = (id: string, owner = 'owner', reuse = true) => queue.record({
      mine: (e) => e.owner === owner, duplicate: (e) => e.id === id, reuse: () => reuse,
      limit: 1, create: () => entry(id, owner),
    });
    expect(record('one')).toMatchObject({ ok: true, reused: false });
    expect(record('one')).toMatchObject({ ok: true, reused: true });
    expect(record('two')).toEqual({ ok: false, reason: 'too_many', waiting: 1 });
    expect(record('other', 'other')).toMatchObject({ ok: true });
    expect(record('one', 'owner', false)).toMatchObject({ ok: true, reused: false, previous: entry('one') });
    const create = vi.fn(() => entry('refused'));
    queue.record({ mine: () => true, duplicate: () => false, reuse: () => true, limit: 1, create });
    expect(create).not.toHaveBeenCalled();
  });

  it('reschedules the soonest expiry after a take, then keeps the later request timer live', () => {
    const expired = vi.fn();
    const queue = new PendingRequestQueue<Entry, string>({
      key: (e) => e.id,
      expiry: { at: (e) => e.until, timer: 'soonest', expired },
    });
    queue.put(entry('later', 'owner', 300));
    queue.put(entry('taken', 'owner', 50));
    queue.put(entry('first', 'owner', 100));
    queue.take('taken');
    vi.advanceTimersByTime(101);
    expect(expired).toHaveBeenCalledWith([entry('first', 'owner', 100)], 101);
    expect(queue.has('later')).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(200);
    expect(expired).toHaveBeenCalledWith([entry('later', 'owner', 300)], 301);
    expect(vi.getTimerCount()).toBe(0);
    queue.reset();
  });

  it('isolates unfinished answers by queue, restores original entries once and invalidates finish/drop/reset', () => {
    const options = { key: (e: Entry) => e.id, inFlight: true };
    const queue = new PendingRequestQueue<Entry, string>(options);
    const other = new PendingRequestQueue<Entry, string>(options);
    const restore = (target: PendingRequestQueue<Entry, string>, id: string) => target.restore(id, () => true, (original) => original);
    queue.put(entry('one'));
    expect(restore(queue, 'one')).toBe(false);
    queue.take('one');
    expect(restore(other, 'one')).toBe(false);
    expect(restore(queue, 'one')).toBe(true);
    expect(queue.get('one')?.scope).toBe('original');
    expect(restore(queue, 'one')).toBe(false);
    queue.take('one');
    queue.finish('one');
    expect(restore(queue, 'one')).toBe(false);
    queue.put(entry('two'));
    queue.take('two');
    queue.forgetTaken((e) => e.owner === 'owner');
    expect(restore(queue, 'two')).toBe(false);
    queue.put(entry('three'));
    queue.take('three');
    expect(queue.restore('three', () => false, (original) => original)).toBe(false);
    expect(restore(queue, 'three')).toBe(false);
    queue.put(entry('four'));
    queue.take('four');
    queue.reset();
    expect(restore(queue, 'four')).toBe(false);
    queue.put(entry('collision'));
    queue.take('collision');
    queue.put({ ...entry('collision'), scope: 'newer' });
    expect(restore(queue, 'collision')).toBe(false);
    expect(queue.get('collision')?.scope).toBe('newer');
    queue.reset();
    other.reset();
  });
});
