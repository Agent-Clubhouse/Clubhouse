import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantAction } from '../../shared/agent-grants';
const fx = vi.hoisted(() => ({ wake: 'allow' as 'allow' | 'ask' | 'refuse', message: 'allow' as 'allow' | 'ask' | 'refuse', revision: 'original', generation: 1,
  createdAt: 'original-agent', worktree: '/project/worktree', locate: vi.fn(), launchLookup: vi.fn(), registered: undefined as undefined | { projectPath: string } }));
vi.mock('./clubhouse-mcp/grant-check', () => ({
  callerGrants: () => [fx.wake, fx.message],
  decideGrant: (_caller: string, action: GrantAction) => { const outcome = action === 'agent.wake' ? fx.wake : fx.message; return outcome === 'refuse' ? { outcome, reason: 'no_grant' } : { outcome }; },
}));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => fx.revision }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => fx.registered } }));
vi.mock('./project-store', () => ({ peekProjects: async () => [{ path: '/project' }], projectRegistryMutationState: () => ({ pending: false, generation: fx.generation }) }));
vi.mock('./agent-config', () => ({ getDurableConfig: fx.launchLookup, peekDurableConfigs: fx.locate, peekCachedDurableConfig: () => ({ id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree }) }));
vi.mock('./read-only-agent-target-witness', () => ({ createReadOnlyMetadataBudget: () => ({}), readReadOnlyPrimaryMetadata: () => ({
  missing: false, rootNamespace: 'original-project', raw: [{ id: 'recipient', name: 'Recipient', createdAt: fx.createdAt, worktreePath: fx.worktree }],
}) }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({ findDurableAgentConfig: fx.launchLookup }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
import { nativeWakeGrantReceiver } from './annex-agent-wake-grants';
import { _resetGrantRequestsForTesting, listGrantRequests, peekCallApprovalForRequest, dropCallApprovalsFor } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import type { DurableAgentCall } from './annex-delivery-store';

const machine = Array(16).fill('ab').join(':');
const body = (message = false): DurableAgentCall => ({ v: 1, callId: 'original-intent', from: { agentId: 'caller', name: 'Caller' }, to: 'recipient', tool: 'wake_agent',
  args: message ? { message: 'first prompt' } : {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender-epoch', receiver: 'receiver-epoch' } });
beforeEach(() => {
  _resetGrantRequestsForTesting(); fx.wake = 'allow'; fx.message = 'allow'; fx.revision = 'original'; fx.generation = 1;
  fx.createdAt = 'original-agent'; fx.worktree = '/project/worktree'; fx.registered = undefined;
  fx.locate.mockReset().mockImplementation(async () => [{ id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree }]);
  fx.launchLookup.mockReset().mockImplementation(async () => ({ id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree }));
});

describe('ordinary recipient wake grants', () => {
  it.each([false, true])('allows unchanged local-equivalent grants without asking (first prompt=%s)', async message => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(message), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    expect(listGrantRequests()).toEqual([]);
    expect(fx.locate).toHaveBeenCalledWith('/project');
    expect(fx.launchLookup).not.toHaveBeenCalled();
  });

  it.each(['wake', 'message'] as const)('refuses %s Off before asking for another action', async action => {
    fx.wake = 'ask'; fx.message = 'ask'; fx[action] = 'refuse';
    const admission = nativeWakeGrantReceiver.capture(machine, body(true), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
    expect(fx.locate).not.toHaveBeenCalled(); expect(fx.launchLookup).not.toHaveBeenCalled();
  });

  it('uses one human click for Wake and the exact first message, with both actions and target named', async () => {
    fx.wake = 'ask'; fx.message = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(true), () => {});
    const pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    expect(pending.requestIds).toHaveLength(1);
    const [request] = listGrantRequests();
    expect(request.actions).toEqual(['agent.wake', 'agent.message']);
    expect(request.details).toContain('Grant: agent.wake, agent.message');
    expect(request.details).toContain('recipient'); expect(request.details).toContain('first prompt');
    expect(request.callerContext?.address).toBe(`caller@${machine}`);
    expect(await admission.prepare()).toEqual(pending);
    expect(await admission.prepare(['forged'])).toEqual({ kind: 'refused', code: 'approval_changed' });
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare()).toEqual(pending); // Omitted identities cannot consume the answer.
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    expect(listGrantRequests()).toEqual([]);
    admission.dispose(); expect(() => admission.current()).toThrow('wake_authorization_retired');
  });

  it('does not approve a declined Ask', async () => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {}), pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], false));
    expect(await admission.prepare(pending.requestIds)).toMatchObject({ kind: 'refused', code: 'approval_expired' });
  });

  it('keeps legacy Allow working and refuses legacy Ask without an unusable review or launch preparation', async () => {
    const legacy = body(); delete legacy.wake;
    expect(await nativeWakeGrantReceiver.capture(machine, legacy, () => {}).prepare()).toEqual({ kind: 'approved' });
    fx.wake = 'ask'; fx.locate.mockClear();
    expect(await nativeWakeGrantReceiver.capture(machine, legacy, () => {}).prepare()).toEqual({ kind: 'refused', code: 'wake_grants_upgrade_required' });
    expect(listGrantRequests()).toEqual([]); expect(fx.locate).not.toHaveBeenCalled(); expect(fx.launchLookup).not.toHaveBeenCalled();
  });

  it('retires its own unconsumed human answer while preserving an independent operation', async () => {
    fx.wake = 'ask';
    const first = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    const second = nativeWakeGrantReceiver.capture(machine, { ...body(), callId: 'independent-operation' }, () => {});
    const one = await first.prepare(), two = await second.prepare();
    if (one.kind !== 'pending' || two.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(one.requestIds[0], true));
    expect(peekCallApprovalForRequest(one.requestIds[0])).not.toBeNull();
    first.dispose();
    expect(peekCallApprovalForRequest(one.requestIds[0])).toBeNull();
    expect(listGrantRequests().map(row => row.requestId)).toEqual(two.requestIds);
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(two.requestIds[0], true));
    expect(await second.prepare(two.requestIds)).toEqual({ kind: 'approved' });
  });

  it.each(['revision', 'generation', 'createdAt', 'worktree'] as const)('retires an approval across a change to %s and withdraws its remaining Ask', async field => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {}), pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    if (field === 'generation') fx.generation++;
    else fx[field] = 'replacement';
    await expect(admission.prepare(pending.requestIds)).rejects.toThrow('wake_authorization_retired');
    admission.dispose(); expect(listGrantRequests()).toEqual([]);
  });

  it('retains original authority through a deferred saved-target lookup', async () => {
    let release!: () => void, active = true;
    fx.locate.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([{ id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree }]); }));
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => { if (!active) throw new Error('original authority retired'); });
    const pending = admission.prepare();
    await vi.waitFor(() => expect(fx.locate).toHaveBeenCalledOnce());
    active = false; release();
    await expect(pending).rejects.toThrow('original authority retired');
    expect(listGrantRequests()).toEqual([]);
  });

  it('refuses a consumed human approval after its approval version is revoked', async () => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {}), pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    dropCallApprovalsFor(`caller@${machine}`);
    expect(() => admission.current()).toThrow('wake_authorization_retired');
  });

  it('does not impose an approval-version gate on an unchanged Allow grant', async () => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    dropCallApprovalsFor(`caller@${machine}`);
    expect(() => admission.current()).not.toThrow();
  });

  it('prepares a launch only after approval, in the exact project and target that were reviewed', async () => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {}), pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    await expect(admission.locate!('recipient')).rejects.toThrow('wake_target_not_approved');
    expect(fx.launchLookup).not.toHaveBeenCalled();
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    await expect(admission.locate!('replacement')).rejects.toThrow('wake_target_not_approved');
    expect(fx.launchLookup).not.toHaveBeenCalled();
    expect(await admission.locate!('recipient')).toMatchObject({ projectPath: '/project', agentConfig: { id: 'recipient' } });
    expect(fx.launchLookup).toHaveBeenCalledExactlyOnceWith('/project', 'recipient', { forLaunch: true });
  });

  it.each(['project', 'createdAt', 'worktree'] as const)('fences the native launch location against a changed %s after approval', async field => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const actual = { projectPath: '/project', agentConfig: { id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree } };
    if (field === 'project') actual.projectPath = '/replacement';
    if (field === 'createdAt') actual.agentConfig.createdAt = 'replacement-agent';
    if (field === 'worktree') actual.agentConfig.worktreePath = '/replacement/worktree';
    expect(() => admission.current(actual as never)).toThrow('wake_authorization_retired');
  });
});
