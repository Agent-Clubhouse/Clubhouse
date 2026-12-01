import { beforeEach, describe, expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ outcome: 'ask' as 'allow' | 'ask' | 'refuse' }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: () => fx.outcome === 'refuse' ? { outcome: 'refuse', reason: 'no_grant' } : { outcome: fx.outcome } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
import { createProjectReadApproval, ProjectReadApprovalStore, type ProjectReadApprovalInput } from './annex-project-read-approval';
import { authorizeRemoteGrant } from './remote-grant-approval';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest } from './grant-requests';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';

const machine = Array(16).fill('ab').join(':');
const input = (): ProjectReadApprovalInput => ({ machine, callerId: 'foreign', operationId: 'original-operation',
  epoch: { sender: 'source-publication', receiver: 'recipient-publication' },
  project: { id: 'PRIVATE-ID', path: '/PRIVATE/PATH', name: 'PRIVATE-NAME' }, assertAuthorized: () => {} });
beforeEach(() => { _resetGrantRequestsForTesting(); fx.outcome = 'ask'; });

async function waiting(read: ReturnType<typeof createProjectReadApproval>) {
  const result = await read.check();
  if (result.status !== 'needs_approval') throw new Error('Expected synthetic pending approval');
  return result;
}

describe('inert recipient project-read Ask adapter', () => {
  it('keeps private target in host human review, returning only an opaque pending ID/expiry and using no parallel queue', async () => {
    const read = createProjectReadApproval(input(), authorizeRemoteGrant);
    const pending = await waiting(read);
    expect(JSON.stringify(pending)).not.toMatch(/PRIVATE-ID|PRIVATE-NAME|PRIVATE\/PATH/);
    const [review] = listGrantRequests();
    expect(review).toMatchObject({ agentId: '__app__', projectPath: '__app__', actions: ['project.read'], toolName: 'list_projects' });
    expect(review.details).toContain('/PRIVATE/PATH');
    expect(review.argumentsText).toContain('original-operation');
    expect(await read.check(pending.requestId)).toEqual(pending);
    expect(listGrantRequests()).toHaveLength(1);
  });
  it('never consumes an answer without explicit original ID, then allows exactly one exact follow-up', async () => {
    const read = createProjectReadApproval(input(), authorizeRemoteGrant), pending = await waiting(read);
    // In-memory fixture answer only, with no IPC/UI, policy persistence or live caller.
    expect(takeGrantRequest(pending.requestId, true)).not.toBeNull();
    expect(await read.check()).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await read.check('another-request')).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await read.check(pending.requestId)).toEqual({ status: 'allow' });
    expect(await read.check(pending.requestId)).toMatchObject({ status: 'refused', code: 'approval_expired' });
    expect(listGrantRequests()).toEqual([]);
  });
  it.each(['caller', 'machine', 'operation', 'epoch', 'target'] as const)('cannot transfer an approval to another %s', async changed => {
    const original = createProjectReadApproval(input(), authorizeRemoteGrant), pending = await waiting(original);
    takeGrantRequest(pending.requestId, true);
    const other = input();
    if (changed === 'caller') other.callerId = 'another-caller';
    if (changed === 'machine') other.machine = Array(16).fill('cd').join(':');
    if (changed === 'operation') other.operationId = 'new-operation';
    if (changed === 'epoch') other.epoch.sender = 'new-publication';
    if (changed === 'target') other.project.path = '/OTHER/PATH';
    const candidate = createProjectReadApproval(other, authorizeRemoteGrant);
    expect(await candidate.check(pending.requestId)).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await original.check(pending.requestId)).toEqual({ status: 'allow' });
  });
  it('rejects retired original authority before consuming the human answer', async () => {
    let current = true;
    const read = createProjectReadApproval({ ...input(), assertAuthorized: () => { if (!current) throw new Error('retired'); } }, authorizeRemoteGrant);
    const pending = await waiting(read); takeGrantRequest(pending.requestId, true); current = false;
    await expect(read.check(pending.requestId)).rejects.toThrow('retired');
  });
  it('withholds a late allowed decision after original operation retirement', async () => {
    let current = true, finish!: (value: { status: 'allow' }) => void;
    const port = vi.fn(() => new Promise<{ status: 'allow' }>(resolve => { finish = resolve; }));
    const read = createProjectReadApproval({ ...input(), assertAuthorized: () => { if (!current) throw new Error('retired'); } }, port);
    const outcome = read.check(); current = false; finish({ status: 'allow' });
    await expect(outcome).rejects.toThrow('retired'); expect(port).toHaveBeenCalledOnce();
  });
  it('does not renew an expired pending request or return private rows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const read = createProjectReadApproval(input(), authorizeRemoteGrant), pending = await waiting(read);
      vi.setSystemTime(Date.now() + GRANT_REQUEST_TTL_MS + 1);
      expect(await read.check(pending.requestId)).toMatchObject({ status: 'refused', code: 'approval_expired' });
      expect(listGrantRequests()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});


describe('bounded recipient pending-read state', () => {
  it('requires both original operation and each new request, consumes once, and never creates a replacement request', async () => {
    const store = new ProjectReadApprovalStore(authorizeRemoteGrant);
    let operation = true, request = true;
    const scope = input(); const current = () => { if (!operation) throw new Error('original retired'); };
    const handle = (await store.begin({ ...scope, assertAuthorized: current }))!;
    expect(listGrantRequests()).toHaveLength(1); takeGrantRequest(handle.requestId, true);
    request = false;
    const requestCurrent = () => { if (!request) throw new Error('request retired'); };
    await expect(store.resume(scope, handle, scope.project, requestCurrent)).rejects.toThrow('request retired');
    request = true;
    expect((await store.resume(scope, handle, scope.project, requestCurrent)).allowed).toBe(true);
    expect((await store.resume(scope, handle, scope.project, requestCurrent)).allowed).toBe(false);
    expect(store.target(scope, handle)).toBeUndefined(); expect(listGrantRequests()).toEqual([]);
    const second = (await store.begin({ ...scope, assertAuthorized: current }))!;
    takeGrantRequest(second.requestId, true); operation = false;
    expect(store.target(scope, second)).toBeUndefined();
    expect((await store.resume(scope, second, scope.project, () => {})).allowed).toBe(false);
    expect(listGrantRequests()).toEqual([]);
  });
  it('bounds concurrent admission and frees expired handles without renewing their human approval', async () => {
    let finish!: (answer: { status: 'needs_approval'; requestId: string; expiresAt: string }) => void;
    const port = vi.fn(() => new Promise<{ status: 'needs_approval'; requestId: string; expiresAt: string }>(resolve => { finish = resolve; }));
    const store = new ProjectReadApprovalStore(port, 1), scope = input();
    const first = store.begin(scope);
    expect(await store.begin(scope)).toBeUndefined(); expect(port).toHaveBeenCalledOnce();
    const expiresAt = new Date(Date.now() + 50).toISOString(); finish({ status: 'needs_approval', requestId: 'pending', expiresAt });
    const handle = (await first)!;
    expect(store.target({ ...scope, callerId: 'other' }, handle)).toBeUndefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.parse(expiresAt) + 1);
      expect(store.target(scope, handle)).toBeUndefined();
      expect((await store.resume(scope, handle, scope.project, () => {})).allowed).toBe(false);
      expect(port).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
