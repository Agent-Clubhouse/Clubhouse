import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantAction, GrantCallTarget } from '../../shared/agent-grants';
const fx = vi.hoisted(() => ({
  wake: 'allow' as 'allow' | 'ask' | 'refuse',
  message: 'allow' as 'allow' | 'ask' | 'refuse',
  policyTag: 'default',
  revision: 'original',
  mutationState: { pending: false, generation: 1 },
  projects: [{ path: '/project' }] as Array<{ path: string }>,
  createdAt: 'original-agent',
  worktree: '/project/worktree',
  creation: undefined as unknown,
  disposedAt: undefined as string | undefined,
  cachedOverride: undefined as undefined | null | Record<string, unknown>,
  primaryOverride: undefined as undefined | (() => { rootNamespace: string; raw: unknown }),
  locate: vi.fn(),
  launchLookup: vi.fn(),
  peekProjects: vi.fn(),
  peekCached: vi.fn(),
  readPrimary: vi.fn(),
  decideGrant: vi.fn(),
  onConfigChanged: vi.fn(),
  onProjectsChanged: vi.fn(),
  retireSpy: vi.fn(),
  registered: undefined as undefined | { projectPath?: string },
}));
vi.mock('./clubhouse-mcp/grant-check', () => ({
  callerGrants: () => [fx.wake, fx.message, fx.policyTag],
  decideGrant: (caller: string, action: GrantAction, target: GrantCallTarget) => fx.decideGrant(caller, action, target),
}));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => fx.revision }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => fx.registered } }));
vi.mock('./project-store', () => ({
  peekProjects: () => fx.peekProjects(),
  projectRegistryMutationState: () => fx.mutationState,
  onProjectsChanged: (listener: () => void) => fx.onProjectsChanged(listener),
}));
vi.mock('./agent-config', () => ({
  getDurableConfig: fx.launchLookup,
  peekDurableConfigs: fx.locate,
  peekCachedDurableConfig: (projectPath: string, agentId: string) => fx.peekCached(projectPath, agentId),
  onAgentConfigChanged: (listener: () => void) => fx.onConfigChanged(listener),
}));
vi.mock('./read-only-agent-target-witness', () => ({
  readReadOnlyLaunchAgentPrimary: (projectPath: string) => fx.readPrimary(projectPath),
}));
vi.mock('./grant-requests', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./grant-requests')>();
  return {
    ...actual,
    retireGrantRequest: (id: string) => {
      fx.retireSpy(id);
      return actual.retireGrantRequest(id);
    },
  };
});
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
const durableRow = () => ({
  id: 'recipient', name: 'Recipient', createdAt: fx.createdAt, worktreePath: fx.worktree,
  ...(fx.creation !== undefined && { creation: fx.creation }),
  ...(fx.disposedAt !== undefined && { disposedAt: fx.disposedAt }),
});

beforeEach(() => {
  _resetGrantRequestsForTesting();
  fx.wake = 'allow'; fx.message = 'allow'; fx.policyTag = 'default'; fx.revision = 'original';
  fx.mutationState = { pending: false, generation: 1 };
  fx.projects = [{ path: '/project' }];
  fx.createdAt = 'original-agent'; fx.worktree = '/project/worktree';
  fx.creation = undefined; fx.disposedAt = undefined;
  fx.cachedOverride = undefined; fx.primaryOverride = undefined; fx.registered = undefined;
  fx.retireSpy.mockReset();
  fx.onConfigChanged.mockReset().mockReturnValue(vi.fn());
  fx.onProjectsChanged.mockReset().mockReturnValue(vi.fn());
  fx.decideGrant.mockReset().mockImplementation((_caller: string, action: GrantAction) => {
    const outcome = action === 'agent.wake' ? fx.wake : fx.message;
    return outcome === 'refuse' ? { outcome, reason: 'no_grant' } : { outcome };
  });
  fx.peekProjects.mockReset().mockImplementation(async () => fx.projects);
  fx.peekCached.mockReset().mockImplementation(() => (fx.cachedOverride !== undefined ? fx.cachedOverride : durableRow()));
  fx.readPrimary.mockReset().mockImplementation(() => (
    fx.primaryOverride ? fx.primaryOverride() : { rootNamespace: 'original-project', raw: [durableRow()] }
  ));
  fx.locate.mockReset().mockImplementation(async () => [durableRow()]);
  fx.launchLookup.mockReset().mockImplementation(async () => durableRow());
});

afterEach(() => {
  _resetGrantRequestsForTesting();
});

describe('ordinary recipient wake grants', () => {
  it('subscribes onChange to config, project, and grant-request changes and unsubscribes all three', async () => {
    const offConfig = vi.fn(), offProjects = vi.fn();
    fx.onConfigChanged.mockReturnValue(offConfig);
    fx.onProjectsChanged.mockReturnValue(offProjects);
    const listener = vi.fn();
    const off = nativeWakeGrantReceiver.onChange!(listener);

    expect(fx.onConfigChanged).toHaveBeenCalledExactlyOnceWith(listener);
    expect(fx.onProjectsChanged).toHaveBeenCalledExactlyOnceWith(listener);

    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    const pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    expect(listener).toHaveBeenCalled();

    listener.mockClear();
    off();
    expect(offConfig).toHaveBeenCalledOnce();
    expect(offProjects).toHaveBeenCalledOnce();

    // Grant-request changes no longer notify listener after unsubscribe.
    admission.dispose();
    expect(listener).not.toHaveBeenCalled();
  });

  it.each([false, true])('allows unchanged local-equivalent grants without asking (first prompt=%s)', async message => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(message), () => {});
    expect(fx.peekCached).not.toHaveBeenCalled();
    expect(fx.readPrimary).not.toHaveBeenCalled();
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    expect(listGrantRequests()).toEqual([]);
    expect(fx.locate).toHaveBeenCalledWith('/project');
    expect(fx.launchLookup).not.toHaveBeenCalled();
    expect(fx.decideGrant).toHaveBeenCalledWith(
      `caller@${machine}`,
      'agent.wake',
      expect.objectContaining({ kind: 'agent', agentId: 'recipient', relations: ['connected'], wakeOn: true }),
    );
    if (!message) {
      expect(fx.decideGrant.mock.calls.map(c => c[1])).not.toContain('agent.message');
    }
    // Calling prepare() again after approval short-circuits immediately.
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
  });

  it('does not require agent.message grant when no first prompt is supplied', async () => {
    fx.message = 'refuse';
    const admission = nativeWakeGrantReceiver.capture(machine, body(false), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
  });

  it.each(['wake', 'message'] as const)('refuses %s Off before asking for another action', async action => {
    fx.wake = 'ask'; fx.message = 'ask'; fx[action] = 'refuse';
    const admission = nativeWakeGrantReceiver.capture(machine, body(true), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
    expect(fx.locate).not.toHaveBeenCalled(); expect(fx.launchLookup).not.toHaveBeenCalled();
  });

  it('validates wake args and requestIds before evaluating grants or resuming', async () => {
    const badExtra = { ...body(), args: { extra: 'nope' } };
    const badMsgType = { ...body(), args: { message: 42 as unknown as string } };
    expect(await nativeWakeGrantReceiver.capture(machine, badExtra, () => {}).prepare()).toEqual({ kind: 'refused', code: 'invalid_wake_args' });
    expect(await nativeWakeGrantReceiver.capture(machine, badMsgType, () => {}).prepare()).toEqual({ kind: 'refused', code: 'invalid_wake_args' });
    // Unsolicited requestIds when nothing is pending is refused as approval_changed.
    expect(await nativeWakeGrantReceiver.capture(machine, body(), () => {}).prepare(['req-1'])).toEqual({ kind: 'refused', code: 'approval_changed' });

    // A retired admission throws wake_authorization_retired even with invalid args.
    const retired = nativeWakeGrantReceiver.capture(machine, badExtra, () => {});
    retired.dispose();
    await expect(retired.prepare()).rejects.toThrow('wake_authorization_retired');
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
    expect(request.details).toContain('and deliver the supplied first prompt');
    expect(request.details).toContain('recipient'); expect(request.details).toContain('first prompt');
    expect(request.callerContext?.address).toBe(`caller@${machine}`);
    expect(await admission.prepare()).toEqual(pending);
    expect(await admission.prepare(['forged'])).toEqual({ kind: 'refused', code: 'approval_changed' });
    expect(await admission.prepare([])).toEqual({ kind: 'refused', code: 'approval_changed' });
    expect(await admission.prepare([pending.requestIds[0], 'extra'])).toEqual({ kind: 'refused', code: 'approval_changed' });
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare()).toEqual(pending); // Omitted identities cannot consume the answer.
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    // Calling prepare() again after an Ask approval is consumed short-circuits without re-asking.
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    expect(listGrantRequests()).toEqual([]);
    // After approval clears pending, dispose() does not retire an already-consumed request id.
    fx.retireSpy.mockClear();
    admission.dispose();
    expect(fx.retireSpy).not.toHaveBeenCalled();
    expect(() => admission.current()).toThrow('wake_authorization_retired');
  });

  it('requests only agent.wake without prompt text when no first message is given', async () => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(false), () => {});
    const pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    const [request] = listGrantRequests();
    expect(request.actions).toEqual(['agent.wake']);
    expect(request.details).not.toContain('and deliver the supplied first prompt');
    // Disposing twice retires the pending grant request only once.
    admission.dispose();
    admission.dispose();
    expect(fx.retireSpy).toHaveBeenCalledExactlyOnceWith(pending.requestIds[0]);
  });

  it('tracks approval-version revocation and legacy upgrade refusal when only one of two actions is Ask', async () => {
    fx.wake = 'allow'; fx.message = 'ask';
    const legacy = body(true); delete legacy.wake;
    expect(await nativeWakeGrantReceiver.capture(machine, legacy, () => {}).prepare()).toEqual({ kind: 'refused', code: 'wake_grants_upgrade_required' });

    const admission = nativeWakeGrantReceiver.capture(machine, body(true), () => {});
    const pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    dropCallApprovalsFor(`caller@${machine}`);
    expect(() => admission.current()).toThrow('wake_authorization_retired');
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

  it.each(['revision', 'generation', 'policy', 'pending', 'createdAt', 'worktree'] as const)('retires an approval across a change to %s and withdraws its remaining Ask', async field => {
    fx.wake = 'ask';
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {}), pending = await admission.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    if (field === 'generation') fx.mutationState.generation++;
    else if (field === 'pending') fx.mutationState.pending = true;
    else if (field === 'policy') fx.policyTag = 'changed';
    else fx[field] = 'replacement';
    await expect(admission.prepare(pending.requestIds)).rejects.toThrow('wake_authorization_retired');
    // Retirement is latched even if external state is later restored.
    fx.mutationState = { pending: false, generation: 1 };
    fx.revision = 'original'; fx.policyTag = 'default'; fx.createdAt = 'original-agent'; fx.worktree = '/project/worktree';
    expect(() => admission.current()).toThrow('wake_authorization_retired');
    admission.dispose(); expect(listGrantRequests()).toEqual([]);
  });

  it('rejects capture synchronously when initial authority or project registry mutation state is not ready', () => {
    expect(() => nativeWakeGrantReceiver.capture(machine, body(), () => { throw new Error('op_dead'); })).toThrow('op_dead');
    fx.mutationState.pending = true;
    expect(() => nativeWakeGrantReceiver.capture(machine, body(), () => {})).toThrow('wake_authorization_retired');
  });

  it('retains original authority across deferred peekProjects, peekDurableConfigs, and authorizeRemoteGrant waits', async () => {
    let releaseProjects!: () => void, active = true;
    fx.peekProjects.mockImplementationOnce(() => new Promise(resolve => { releaseProjects = () => resolve([{ path: '/project' }]); }));
    const a1 = nativeWakeGrantReceiver.capture(machine, body(), () => { if (!active) throw new Error('retired-projects'); });
    const p1 = a1.prepare();
    await vi.waitFor(() => expect(fx.peekProjects).toHaveBeenCalledOnce());
    active = false; releaseProjects();
    await expect(p1).rejects.toThrow('retired-projects');
    expect(fx.locate).not.toHaveBeenCalled();

    let releaseLocate!: () => void;
    active = true;
    fx.projects = [{ path: '/first' }, { path: '/second' }];
    fx.locate.mockImplementationOnce(() => new Promise(resolve => { releaseLocate = () => resolve([]); }));
    const a2 = nativeWakeGrantReceiver.capture(machine, body(), () => { if (!active) throw new Error('original authority retired'); });
    const p2 = a2.prepare();
    await vi.waitFor(() => expect(fx.locate).toHaveBeenCalledOnce());
    active = false; releaseLocate();
    await expect(p2).rejects.toThrow('original authority retired');
    expect(fx.locate).toHaveBeenCalledTimes(1);
    expect(listGrantRequests()).toEqual([]);
    fx.projects = [{ path: '/project' }];

    // Retire during authorizeRemoteGrant via revision change during async grant creation.
    fx.wake = 'ask';
    const a3 = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    const pending = await a3.prepare();
    if (pending.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    // Mutate revision while authorizeRemoteGrant finishes after its assertAuthorized check.
    const a4 = nativeWakeGrantReceiver.capture(machine, { ...body(), callId: 'retire-after-auth' }, () => {});
    const origPeek = fx.readPrimary.getMockImplementation()!;
    let calls = 0;
    fx.readPrimary.mockImplementation((p: string) => {
      calls++;
      if (calls === 3) fx.revision = 'changed-after-authorize';
      return origPeek(p);
    });
    await expect(a4.prepare()).rejects.toThrow('wake_authorization_retired');
  });

  it('scans multiple projects, prefers registered projectPath, refuses missing target, and fences quick-agent registrations', async () => {
    // Multi-project scan finds target in the second project.
    fx.projects = [{ path: '/first' }, { path: '/project' }];
    fx.locate.mockImplementation(async (p: string) => (p === '/project' ? [durableRow()] : []));
    expect(await nativeWakeGrantReceiver.capture(machine, body(), () => {}).prepare()).toEqual({ kind: 'approved' });
    expect(fx.locate).toHaveBeenCalledWith('/first');
    expect(fx.locate).toHaveBeenCalledWith('/project');

    // Registered projectPath bypasses peekProjects().
    fx.peekProjects.mockClear();
    fx.registered = { projectPath: '/project' };
    const durableReg = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await durableReg.prepare()).toEqual({ kind: 'approved' });
    expect(fx.peekProjects).not.toHaveBeenCalled();
    // Durable agents are not fenced on in-memory quickRegistration identity when projectPath is unchanged.
    fx.registered = { projectPath: '/project' };
    expect(() => durableReg.current()).not.toThrow();
    // Moving registered agent to another project retires the admission.
    fx.registered = { projectPath: '/other-project' };
    expect(() => durableReg.current()).toThrow('wake_authorization_retired');

    // Missing durable and missing registration refuses with wake_target_unavailable.
    fx.registered = undefined;
    fx.locate.mockResolvedValue([]);
    expect(await nativeWakeGrantReceiver.capture(machine, body(), () => {}).prepare()).toEqual({ kind: 'refused', code: 'wake_target_unavailable' });

    // Quick-agent fallback (registered without durable config): no primary read, supports Ask resume, fenced on registration reference.
    const quickReg = { projectPath: '/quick-project' };
    fx.registered = quickReg;
    fx.wake = 'ask';
    fx.readPrimary.mockClear();
    const quick = nativeWakeGrantReceiver.capture(machine, { ...body(), callId: 'quick-ask-op' }, () => {});
    const quickPending = await quick.prepare();
    if (quickPending.kind !== 'pending') throw new Error('not pending');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(quickPending.requestIds[0], true));
    expect(await quick.prepare(quickPending.requestIds)).toEqual({ kind: 'approved' });
    expect(fx.readPrimary).not.toHaveBeenCalled();
    expect(() => quick.current()).not.toThrow();
    // Replacing quick registration reference retires the admission.
    fx.registered = { projectPath: '/quick-project' };
    expect(() => quick.current()).toThrow('wake_authorization_retired');
  });

  it('detects cached-config drift, target relocation, and durable identity drift across resume', async () => {
    // Cache miss (null) is tolerated when primary still matches, but mismatched cache retires.
    fx.cachedOverride = null;
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    fx.cachedOverride = { id: 'recipient', createdAt: 'stale-cache', worktreePath: fx.worktree };
    expect(() => admission.current()).toThrow('wake_authorization_retired');

    // Target project or identity changing between initial pending prepare and resume throws wake_target_retired.
    fx.cachedOverride = undefined;
    fx.wake = 'ask';
    const relocated = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    const pendingRelocated = await relocated.prepare();
    if (pendingRelocated.kind !== 'pending') throw new Error('not pending');
    fx.projects = [{ path: '/other-project' }];
    await expect(relocated.prepare(pendingRelocated.requestIds)).rejects.toThrow('wake_target_retired');

    fx.projects = [{ path: '/project' }];
    const drifted = nativeWakeGrantReceiver.capture(machine, { ...body(), callId: 'drift-op' }, () => {});
    const pendingDrifted = await drifted.prepare();
    if (pendingDrifted.kind !== 'pending') throw new Error('not pending');
    fx.locate.mockResolvedValueOnce([{ ...durableRow(), createdAt: 'different-in-locate' }]);
    await expect(drifted.prepare(pendingDrifted.requestIds)).rejects.toThrow('wake_target_retired');
  });

  it.each([
    ['missing rootNamespace', () => ({ rootNamespace: '', raw: [durableRow()] })],
    ['non-array raw', () => ({ rootNamespace: 'original-project', raw: {} })],
    ['null row alongside valid target', () => ({ rootNamespace: 'original-project', raw: [durableRow(), null] })],
    ['primitive row alongside valid target', () => ({ rootNamespace: 'original-project', raw: [durableRow(), 'bad'] })],
    ['array row alongside valid target', () => ({ rootNamespace: 'original-project', raw: [durableRow(), []] })],
    ['non-string id row', () => ({ rootNamespace: 'original-project', raw: [durableRow(), { id: 123, name: 'Bad' }] })],
    ['non-string name row', () => ({ rootNamespace: 'original-project', raw: [durableRow(), { id: 'other', name: 123 }] })],
    ['duplicate id rows', () => ({ rootNamespace: 'original-project', raw: [durableRow(), { id: 'dup', name: 'A' }, { id: 'dup', name: 'B' }] })],
    ['missing target row', () => ({ rootNamespace: 'original-project', raw: [{ id: 'other', name: 'Other' }] })],
    ['disposed target row', () => ({ rootNamespace: 'original-project', raw: [{ ...durableRow(), disposedAt: '2026-01-01T00:00:00Z' }] })],
    ['changed target identity in primary', () => ({ rootNamespace: 'original-project', raw: [{ ...durableRow(), createdAt: 'primary-replaced' }] })],
    ['changed primary rootNamespace', () => ({ rootNamespace: 'different-project-namespace', raw: [durableRow()] })],
  ])('fails closed and latches retirement when primary witness has %s', async (_label, makePrimary) => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    // An unrelated valid row alongside the target is accepted.
    fx.primaryOverride = () => ({ rootNamespace: 'original-project', raw: [{ id: 'other', name: 'Other' }, durableRow()] });
    expect(() => admission.current()).not.toThrow();

    fx.primaryOverride = makePrimary;
    expect(() => admission.current()).toThrow('wake_authorization_retired');
    // Restoring primary does not resurrect a retired admission.
    fx.primaryOverride = undefined;
    expect(() => admission.current()).toThrow('wake_authorization_retired');
  });

  it('refuses a disposed durable target or empty primary rootNamespace at initial prepare before approving', async () => {
    fx.disposedAt = '2026-01-01T00:00:00Z';
    const disposed = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    await expect(disposed.prepare()).rejects.toThrow('wake_authorization_retired');

    fx.disposedAt = undefined;
    fx.primaryOverride = () => ({ rootNamespace: '', raw: [durableRow()] });
    const missingNs = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    await expect(missingNs.prepare()).rejects.toThrow('wake_authorization_retired');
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

  it('prepares a launch only after approval, checks current before/after lookup, handles null, and fences returned config', async () => {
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

    // Null config from launchLookup returns null cleanly.
    fx.launchLookup.mockResolvedValueOnce(null);
    expect(await admission.locate!('recipient')).toBeNull();

    // Config whose identity drifted from reviewed snapshot fails current(location).
    fx.launchLookup.mockResolvedValueOnce({ ...durableRow(), createdAt: 'tampered-launch' });
    await expect(admission.locate!('recipient')).rejects.toThrow('wake_authorization_retired');

    // Retired admission throws wake_authorization_retired before calling launchLookup or checking target.
    fx.launchLookup.mockClear();
    await expect(admission.locate!('replacement')).rejects.toThrow('wake_authorization_retired');
    expect(fx.launchLookup).not.toHaveBeenCalled();

    // Authority retiring during async getDurableConfig fails immediately after lookup, even if config is null.
    fx.wake = 'allow';
    const a2 = nativeWakeGrantReceiver.capture(machine, { ...body(), callId: 'locate-mid-retire' }, () => {});
    expect(await a2.prepare()).toEqual({ kind: 'approved' });
    fx.launchLookup.mockImplementationOnce(async () => { fx.revision = 'changed-in-locate'; return null; });
    await expect(a2.locate!('recipient')).rejects.toThrow('wake_authorization_retired');
  });

  it.each(['project', 'id', 'createdAt', 'worktree', 'creation', 'disposedAt'] as const)('fences the native launch location against a changed %s after approval', async field => {
    const admission = nativeWakeGrantReceiver.capture(machine, body(), () => {});
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const actual: { projectPath: string; agentConfig: Record<string, unknown> } = {
      projectPath: '/project',
      agentConfig: { id: 'recipient', createdAt: fx.createdAt, worktreePath: fx.worktree },
    };
    if (field === 'project') actual.projectPath = '/replacement';
    else if (field === 'id') actual.agentConfig.id = 'other-recipient';
    else if (field === 'createdAt') actual.agentConfig.createdAt = 'replacement-agent';
    else if (field === 'worktree') actual.agentConfig.worktreePath = '/replacement/worktree';
    else if (field === 'creation') actual.agentConfig.creation = { source: 'recreated' };
    else if (field === 'disposedAt') actual.agentConfig.disposedAt = '2026-02-02T00:00:00Z';
    expect(() => admission.current(actual as never)).toThrow('wake_authorization_retired');
  });
});
