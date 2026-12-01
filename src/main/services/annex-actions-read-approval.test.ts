import { beforeEach, expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ outcome: 'ask' as 'allow' | 'ask' | 'refuse' }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: () => fx.outcome === 'refuse' ? { outcome: 'refuse', reason: 'no_grant' } : { outcome: fx.outcome } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
import { ActionsReadApprovalStore, type ActionsReadApprovalInput } from './annex-actions-read-approval';
import { authorizeRemoteGrant } from './remote-grant-approval';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest } from './grant-requests';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';
const machine = Array(16).fill('ab').join(':');
const input = (): ActionsReadApprovalInput => ({ machine, callerId: 'reader', epoch: { sender: 'source', receiver: 'recipient' }, assertAuthorized: () => {} });
beforeEach(() => { _resetGrantRequestsForTesting(); fx.outcome = 'ask'; });
it('uses the native app action.read queue with exact operation and caller, returning no catalog or review data', async () => {
  const store = new ActionsReadApprovalStore(authorizeRemoteGrant), scope = input(), handle = (await store.begin(scope))!;
  expect(handle).toEqual({ operationId: expect.any(String), requestId: expect.any(String), expiresAt: expect.any(String) });
  const [review] = listGrantRequests();
  expect(review).toMatchObject({ agentId: '__app__', projectPath: '__app__', actions: ['action.read'], toolName: 'list_actions' });
  expect(review.agentName).toBe(`reader@${machine}`); expect(review.argumentsText).toContain(handle.operationId);
  expect(review.details).toContain('"kind":"app"');
  expect((await store.resume(scope, handle)).pending).toEqual(handle); expect(listGrantRequests()).toHaveLength(1);
  takeGrantRequest(handle.requestId, true); // inert in-memory answer, no human route or saved policy mutation
  expect((await store.resume(scope, handle)).allowed).toBe(true);
  expect((await store.resume(scope, handle)).allowed).toBe(false); expect(listGrantRequests()).toEqual([]);
});
it.each(['caller', 'machine', 'epoch', 'request'] as const)('rejects changed %s without probing or consuming the original approval', async change => {
  const store = new ActionsReadApprovalStore(authorizeRemoteGrant), scope = input(), handle = (await store.begin(scope))!;
  takeGrantRequest(handle.requestId, true);
  const other = input(), follow = { ...handle };
  if (change === 'caller') other.callerId = 'another';
  if (change === 'machine') other.machine = Array(16).fill('cd').join(':');
  if (change === 'epoch') other.epoch.receiver = 'replacement';
  if (change === 'request') follow.requestId = 'wrong';
  expect((await store.resume(other, follow)).allowed).toBe(false);
  expect((await store.resume(scope, handle)).allowed).toBe(true); expect(listGrantRequests()).toEqual([]);
});
it.each(['original', 'request'] as const)('requires the %s lifetime at explicit follow-up', async retired => {
  const store = new ActionsReadApprovalStore(authorizeRemoteGrant); let original = true, request = true;
  const scope = { ...input(), assertAuthorized: () => { if (!original) throw new Error('original retired'); } };
  const handle = (await store.begin(scope))!; takeGrantRequest(handle.requestId, true);
  if (retired === 'original') original = false; else request = false;
  await expect(store.resume({ ...input(), assertAuthorized: () => { if (!request) throw new Error('request retired'); } }, handle)).rejects.toThrow('retired');
  expect(listGrantRequests()).toEqual([]);
});
it('withholds a delayed decision if original operation retires and never starts a second queue', async () => {
  let current = true, finish!: (v: { status: 'needs_approval'; requestId: string; expiresAt: string }) => void;
  const port = vi.fn(() => new Promise<{ status: 'needs_approval'; requestId: string; expiresAt: string }>(resolve => { finish = resolve; }));
  const store = new ActionsReadApprovalStore(port), scope = { ...input(), assertAuthorized: () => { if (!current) throw new Error('retired'); } };
  const begin = store.begin(scope); current = false; finish({ status: 'needs_approval', requestId: 'synthetic', expiresAt: new Date(Date.now() + 1000).toISOString() });
  await expect(begin).rejects.toThrow('retired'); expect(port).toHaveBeenCalledOnce();
  expect((await store.resume(input(), { operationId: 'missing', requestId: 'synthetic' })).allowed).toBe(false); expect(port).toHaveBeenCalledOnce();
});
it('bounds metadata and refuses expired handles without renewal or cached rows', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const store = new ActionsReadApprovalStore(authorizeRemoteGrant, 1), scope = input(), handle = (await store.begin(scope))!;
    expect(await store.begin(scope)).toBeUndefined(); expect(listGrantRequests()).toHaveLength(1);
    vi.setSystemTime(Date.now() + GRANT_REQUEST_TTL_MS + 1);
    expect((await store.resume(scope, handle)).allowed).toBe(false); expect(listGrantRequests()).toEqual([]);
  } finally { vi.useRealTimers(); }
});
it('does not expose a pending read to concurrent continuations or replay a lost consumed reply', async () => {
  let calls = 0, finish!: (v: { status: 'allow' }) => void;
  const port = vi.fn(async () => ++calls === 1 ? { status: 'needs_approval' as const, requestId: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() } : new Promise<{ status: 'allow' }>(resolve => { finish = resolve; }));
  const store = new ActionsReadApprovalStore(port), scope = input(), handle = (await store.begin(scope))!;
  const first = store.resume(scope, handle); expect((await store.resume(scope, handle)).allowed).toBe(false);
  finish({ status: 'allow' }); expect((await first).allowed).toBe(true);
  expect((await store.resume(scope, handle)).allowed).toBe(false); expect(port).toHaveBeenCalledTimes(2);
});
it('does not enqueue when the initial request retires during async preparation, without retaining that request for human follow-up', async () => {
  let request = true, resume!: () => void;
  const preparation = new Promise<void>(resolve => { resume = resolve; });
  const port = vi.fn(async (input: Parameters<typeof authorizeRemoteGrant>[0]) => { await preparation; input.assertAuthorized(); return authorizeRemoteGrant(input); });
  const store = new ActionsReadApprovalStore(port), scope = { ...input(), assertRequestCurrent: () => { if (!request) throw new Error('request retired'); } };
  const pending = store.begin(scope); request = false; resume();
  await expect(pending).rejects.toThrow('request retired'); expect(listGrantRequests()).toEqual([]);
});
