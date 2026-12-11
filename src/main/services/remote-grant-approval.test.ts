import { beforeEach, describe, expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ outcome: 'ask' as 'allow' | 'ask' | 'refuse', messageOutcome: undefined as undefined | 'allow' | 'ask' | 'refuse' }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: (_caller: string, action: string) => { const outcome = action === 'agent.message' ? fx.messageOutcome ?? fx.outcome : fx.outcome; return outcome === 'refuse' ? { outcome, reason: 'no_grant' } : { outcome }; } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
import { createGrantAttentionNotifier } from './grant-attention';
import { authorizeRemoteGrant, remoteGrantCallerContext, type RemoteGrantInput } from './remote-grant-approval';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest, finishGrantAnswer, peekCallApprovalForRequest, callKey, grantRequestKey } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';

const machine = Array(16).fill('ab').join(':');
const input: RemoteGrantInput = { callerAddress: `agent@${machine}`, machine, recipient: { agentId: '__app__', projectPath: '__app__' }, action: 'group_project.admin', target: { kind: 'group_project', id: 'gp' }, toolName: 'group_project.update', args: { name: 'New name' }, details: 'Rename this group project.', assertAuthorized: () => {} };
beforeEach(() => { _resetGrantRequestsForTesting(); fx.outcome = 'ask'; fx.messageOutcome = undefined; });

describe('exact multi-action remote Ask', () => {
  const wake: RemoteGrantInput = { ...input, recipient: { agentId: 'recipient', projectPath: '/project' }, action: 'agent.wake',
    additionalActions: ['agent.message'], operationId: 'exact-wake-call', target: { kind: 'agent', agentId: 'recipient', relations: ['connected'], wakeOn: true },
    toolName: 'wake_agent', args: { message: 'exact first message' }, details: 'Wake recipient and deliver this first message.' };
  it('names both actions, the target and exact message in one card and consumes one human click once', async () => {
    const pending = await authorizeRemoteGrant(wake);
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    const [request] = listGrantRequests();
    expect(request.actions).toEqual(['agent.wake', 'agent.message']);
    expect(request.details).toContain('Grant: agent.wake, agent.message');
    expect(request.details).toContain('recipient'); expect(request.details).toContain('exact first message');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    expect(peekCallApprovalForRequest(pending.requestId)?.scope.asks.map(ask => ask.action)).toEqual(['agent.wake', 'agent.message']);
    expect(await authorizeRemoteGrant({ ...wake, requestId: pending.requestId })).toEqual({ status: 'allow' });
    expect(await authorizeRemoteGrant({ ...wake, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
  });
  it.each(['wake', 'message'] as const)('lets %s Off win before any card, and requires no card for all-Allow', async action => {
    if (action === 'wake') fx.outcome = 'refuse'; else fx.messageOutcome = 'refuse';
    expect(await authorizeRemoteGrant(wake)).toMatchObject({ status: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
    fx.outcome = 'allow'; fx.messageOutcome = 'allow';
    expect(await authorizeRemoteGrant(wake)).toEqual({ status: 'allow' }); expect(listGrantRequests()).toEqual([]);
  });
  it.each(['wake', 'message'] as const)('names the whole exact call in one card when only %s is Ask', async action => {
    fx.outcome = action === 'wake' ? 'ask' : 'allow'; fx.messageOutcome = action === 'message' ? 'ask' : 'allow';
    const pending = await authorizeRemoteGrant(wake);
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    expect(listGrantRequests()).toHaveLength(1);
    expect(listGrantRequests()[0].actions).toEqual(['agent.wake', 'agent.message']);
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    expect(await authorizeRemoteGrant({ ...wake, requestId: pending.requestId })).toEqual({ status: 'allow' });
  });
  it.each(['action', 'additional-action', 'remove-action', 'target', 'message', 'call'] as const)('does not reuse the human answer after changing %s', async change => {
    const pending = await authorizeRemoteGrant(wake);
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    const changed: RemoteGrantInput = { ...wake, requestId: pending.requestId };
    if (change === 'action') changed.action = 'agent.sleep';
    if (change === 'additional-action') (changed as unknown as { additionalActions: string[] }).additionalActions = ['agent.read'];
    if (change === 'remove-action') { delete changed.additionalActions; delete changed.operationId; }
    if (change === 'target') { changed.target = { kind: 'agent', agentId: 'replacement', relations: ['connected'], wakeOn: true }; changed.recipient = { ...wake.recipient, agentId: 'replacement' }; }
    if (change === 'message') changed.args = { message: 'different first message' };
    if (change === 'call') changed.operationId = 'different-call';
    expect(await authorizeRemoteGrant(changed)).toMatchObject({ status: 'refused', code: change === 'action' || change === 'additional-action' ? 'review_unavailable' : 'approval_changed' });
    expect(await authorizeRemoteGrant({ ...wake, requestId: pending.requestId })).toEqual({ status: 'allow' });
  });
  it('preserves the established single-action key and cannot use it to approve a batch', async () => {
    const single = { ...wake }; delete single.additionalActions; delete single.operationId;
    const pending = await authorizeRemoteGrant(single);
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    expect(grantRequestKey(pending.requestId)).toBe(callKey(single.callerAddress, single.toolName, {
      machine, recipient: single.recipient, action: single.action, target: single.target, args: single.args,
    }));
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    expect(await authorizeRemoteGrant({ ...wake, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await authorizeRemoteGrant({ ...single, requestId: pending.requestId })).toEqual({ status: 'allow' });
  });
  it('does not widen the target or accept the two actions as another tool', async () => {
    for (const changed of [{ target: { kind: 'app' as const } }, { recipient: { agentId: 'other-recipient', projectPath: '/project' } },
      { toolName: 'another_tool' }, { operationId: undefined }]) {
      expect(await authorizeRemoteGrant({ ...wake, ...changed })).toMatchObject({ status: 'refused', code: 'review_unavailable' });
    }
    expect(listGrantRequests()).toEqual([]);
  });
  it.each([{ additionalActions: ['agent.wake'] }, { additionalActions: ['agent.message', 'agent.read'] }, { additionalActions: ['not.a.grant'] }, { additionalActions: [] }, { additionalActions: null }])('refuses malformed or extra additional actions $additionalActions without a card', async ({ additionalActions }) => {
    expect(await authorizeRemoteGrant({ ...wake, additionalActions } as unknown as RemoteGrantInput)).toMatchObject({ status: 'refused', code: 'review_unavailable' });
    expect(listGrantRequests()).toEqual([]);
  });
});

describe('recipient-side ordinary Ask first', () => {
  it('marks the card as another computer\'s, so its alert names neither the recipient nor the address', async () => {
    await authorizeRemoteGrant({ ...input, machine: machine.toUpperCase(), recipient: { agentId: 'recipient', projectPath: '/project' } });
    const [request] = listGrantRequests();
    expect(request.remoteCaller).toEqual({ machine });
    const send = vi.fn();
    await createGrantAttentionNotifier(send, async () => 'Recipient', () => 'Studio')({ kind: 'added', request });
    expect(send).toHaveBeenCalledWith('recipient', expect.objectContaining({ title: 'Another computer (Studio) needs you' }));
  });
  it.each(['address', 'toolName', 'argsDigest'] as const)('refuses mismatched host %s metadata with no queue effect', async (field) => {
    const callerContext = { ...remoteGrantCallerContext(input.callerAddress, input.toolName, input.args), [field]: 'mismatched' };
    for (const outcome of ['ask', 'allow'] as const) {
      fx.outcome = outcome;
      expect(await authorizeRemoteGrant({ ...input, callerContext })).toMatchObject({ status: 'refused', code: 'grant_denied' });
      expect(listGrantRequests()).toEqual([]);
    }
  });

  it('records validated host metadata in the existing request and one-shot scope, with an opaque foreign reply', async () => {
    const callerContext = remoteGrantCallerContext(input.callerAddress, input.toolName, input.args);
    const pending = await authorizeRemoteGrant({ ...input, callerContext });
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    expect(Object.keys(pending).sort()).toEqual(['expiresAt', 'requestId', 'status']);
    const [request] = listGrantRequests();
    expect(request.callerContext).toEqual(callerContext);
    expect(request.details).not.toContain('argsDigest');
    takeGrantRequest(pending.requestId, true); finishGrantAnswer(pending.requestId);
    const scope = peekCallApprovalForRequest(pending.requestId)!.scope;
    expect(scope.pendingOwner).toBe(input.callerAddress);
    expect(scope.snapshot).toMatchObject({ callerContext });
    expect(scope.context).toContain(callerContext.argsDigest);
    expect(await authorizeRemoteGrant({ ...input, callerContext, requestId: pending.requestId })).toEqual({ status: 'allow' });
    expect(await authorizeRemoteGrant({ ...input, callerContext, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
  });

  it('keeps optional metadata absent for existing callers and preserves the exact review text', async () => {
    await authorizeRemoteGrant(input);
    const [request] = listGrantRequests();
    expect(Object.hasOwn(request, 'callerContext')).toBe(false);
    expect(request.details).toBe(`${input.callerAddress} asks to run group_project.update.\nRecipient: __app__ in __app__.\nGrant: group_project.admin on {"groupProjectId":"gp","groupRole":"member","kind":"group_project"}.\nRename this group project.\n\n{\n  "name": "New name"\n}`);
  });

  it('does not accept removal of reviewed metadata or claimed extra fields on a retry', async () => {
    const callerContext = remoteGrantCallerContext(input.callerAddress, input.toolName, input.args);
    const pending = await authorizeRemoteGrant({ ...input, callerContext });
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    takeGrantRequest(pending.requestId, true); finishGrantAnswer(pending.requestId);
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await authorizeRemoteGrant({ ...input, callerContext: { ...callerContext, role: 'admin' }, requestId: pending.requestId } as RemoteGrantInput)).toMatchObject({ status: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
  });

  it('returns pending immediately and permits only one exact retry after a human answer', async () => {
    const pending = await authorizeRemoteGrant(input);
    expect(pending.status).toBe('needs_approval');
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    expect(await authorizeRemoteGrant(input)).toEqual(pending);
    expect(listGrantRequests()).toHaveLength(1);
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId, args: { name: 'Changed' } })).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toEqual({ status: 'allow' });
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
  });
  it('keeps host Allow and refusal authoritative and rejects forged caller identity', async () => {
    fx.outcome = 'allow';
    expect(await authorizeRemoteGrant(input)).toEqual({ status: 'allow' });
    fx.outcome = 'refuse';
    expect(await authorizeRemoteGrant(input)).toMatchObject({ status: 'refused', code: 'grant_denied' });
    fx.outcome = 'allow';
    expect(await authorizeRemoteGrant({ ...input, machine: 'someone-else' })).toMatchObject({ status: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
  });
  it.each([false, true])('refuses a declined or expired request (expired=%s)', async (expired) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pending = await authorizeRemoteGrant(input);
      if (pending.status !== 'needs_approval') throw new Error('not pending');
      if (expired) vi.setSystemTime(Date.now() + GRANT_REQUEST_TTL_MS + 1);
      else await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, false));
      expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
    } finally { vi.useRealTimers(); }
  });
  it('rechecks host authorization and refuses an oversized review before recording', async () => {
    expect(await authorizeRemoteGrant({ ...input, details: 'x'.repeat(21_000) })).toMatchObject({ status: 'refused', code: 'review_unavailable' });
    const assertAuthorized = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('revoked'); });
    await expect(authorizeRemoteGrant({ ...input, assertAuthorized })).rejects.toThrow('revoked');
    expect(listGrantRequests()).toEqual([]);
  });
});

it('caps pending asks per remote caller while keeping the shared app placement', async () => {
  for (let n = 0; n < 3; n++) expect(await authorizeRemoteGrant({ ...input, args: { n } })).toMatchObject({ status: 'needs_approval' });
  expect(await authorizeRemoteGrant({ ...input, args: { n: 4 } })).toMatchObject({ status: 'refused', code: 'approval_unavailable' });
  const otherMachine = Array(16).fill('cd').join(':');
  expect(await authorizeRemoteGrant({ ...input, callerAddress: `other@${otherMachine}`, machine: otherMachine, args: { n: 4 } })).toMatchObject({ status: 'needs_approval' });
  expect(listGrantRequests()).toHaveLength(4);
  expect(listGrantRequests().every(request => request.agentId === '__app__')).toBe(true);
});

it.each([
  { kind: 'any' }, { kind: 'self' }, { kind: 'project', project: 'any' },
  { kind: 'agent' }, { kind: 'browser' }, { kind: 'group_project', role: 'member' }, { kind: 'group_project' }, { kind: 'action' }, { kind: 'project' },
] as const)('refuses an unresolved target %j before recording an ask', async target => {
  expect(await authorizeRemoteGrant({ ...input, target })).toMatchObject({ status: 'refused', code: 'review_unavailable' });
  expect(listGrantRequests()).toEqual([]);
});
