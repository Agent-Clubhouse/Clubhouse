import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from '../../../../shared/agent-grants';
import type { AgentGrantChanges } from '../../../../shared/agent-grant-changes';
import type { OrchestrationControl, ResolvedOrchestrationPolicy } from '../../../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../../../shared/types';

const env = vi.hoisted(() => ({
  peekCachedDurableConfig: vi.fn<(_home: string, _id: string) => DurableAgentConfig | undefined>(),
  getAgentGrantChanges: vi.fn<(_id: string) => AgentGrantChanges | undefined>(),
  getAgentGrantRevision: vi.fn<(_id: string) => string>(),
  registryGet: vi.fn<(_id: string) => { projectPath: string } | undefined>(),
  callApprovalVersion: vi.fn<(_id: string) => number>(),
  getOrchestrationPolicy: vi.fn<(_home: string, _id: string) => Promise<ResolvedOrchestrationPolicy | null>>(),
  withAgentLock: vi.fn(),
  isDispatcherAgent: vi.fn<(_id: string) => boolean>(),
  callerGrants: vi.fn<(_id: string) => Grant[]>(),
  decideGrant: vi.fn<(_id: string, _action: string, _target: unknown) => { outcome: 'allow' | 'ask' | 'refuse' }>(),
  isOrchestrationEnabled: vi.fn<(_id: string) => boolean>(),
  orchestrationControl: vi.fn<(_id: string) => OrchestrationControl | undefined>(),
}));

vi.mock('../../agent-config', () => ({
  peekCachedDurableConfig: (home: string, id: string) => env.peekCachedDurableConfig(home, id),
}));
vi.mock('../../agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => env.getAgentGrantChanges(id),
  getAgentGrantRevision: (id: string) => env.getAgentGrantRevision(id),
}));
vi.mock('../../agent-registry', () => ({
  agentRegistry: { get: (id: string) => env.registryGet(id) },
}));
vi.mock('../../grant-requests', () => ({
  callApprovalVersion: (id: string) => env.callApprovalVersion(id),
}));
vi.mock('../../orchestration-policy', () => ({
  getOrchestrationPolicy: (home: string, id: string) => env.getOrchestrationPolicy(home, id),
  withAgentLock: (home: string, id: string, fn: () => Promise<unknown>) => env.withAgentLock(home, id, fn),
}));
vi.mock('../dispatcher-gate', () => ({
  isDispatcherAgent: (id: string) => env.isDispatcherAgent(id),
}));
vi.mock('../grant-check', () => ({
  callerGrants: (id: string) => env.callerGrants(id),
  decideGrant: (id: string, action: string, target: unknown) => env.decideGrant(id, action, target),
}));
vi.mock('../orchestration-gate', () => ({
  isOrchestrationEnabled: (id: string) => env.isOrchestrationEnabled(id),
  orchestrationControl: (id: string) => env.orchestrationControl(id),
}));

import {
  StartAdmissionRefused,
  createUnderCurrentPolicy,
  dispatcherHelperCreate,
  startAdmissionFence,
  startApprovalBinding,
} from './helper-start-gate';

function makePolicy(overrides: Partial<ResolvedOrchestrationPolicy> = {}): ResolvedOrchestrationPolicy {
  return {
    orchestrate: true,
    access: 'same',
    control: 'hands-off',
    maxHelpers: 5,
    crossProjectHelpers: false,
    connectToDispatcher: true,
    autoHelpers: false,
    sources: {
      orchestrate: 'agent',
      access: 'default',
      control: 'agent',
      maxHelpers: 'default',
      crossProjectHelpers: 'default',
      connectToDispatcher: 'default',
      autoHelpers: 'default',
    },
    ...overrides,
  };
}

function makeStoredConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'orch_1',
    name: 'Orch',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestration: { orchestrate: true, control: 'hands-off' },
    ...overrides,
  };
}

beforeEach(() => {
  env.peekCachedDurableConfig.mockReturnValue(makeStoredConfig());
  env.getAgentGrantChanges.mockReturnValue(undefined);
  env.getAgentGrantRevision.mockReturnValue('rev_1');
  env.registryGet.mockReturnValue({ projectPath: '/proj' });
  env.callApprovalVersion.mockReturnValue(7);
  env.getOrchestrationPolicy.mockResolvedValue(makePolicy());
  env.withAgentLock.mockImplementation((_home: string, _id: string, fn: () => Promise<unknown>) => fn());
  env.isDispatcherAgent.mockReturnValue(false);
  env.callerGrants.mockReturnValue([]);
  env.decideGrant.mockReturnValue({ outcome: 'allow' });
  env.isOrchestrationEnabled.mockReturnValue(true);
  env.orchestrationControl.mockReturnValue('hands-off');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startApprovalBinding and dispatcherHelperCreate', () => {
  it('captures current callApprovalVersion and grant revision', () => {
    expect(startApprovalBinding('disp_1')).toEqual({ version: 7, revision: 'rev_1' });
    expect(env.callApprovalVersion).toHaveBeenCalledWith('disp_1');
    expect(env.getAgentGrantRevision).toHaveBeenCalledWith('disp_1');
  });

  it('refuses immediately when base decideGrant refuses, regardless of callerGrants allow rows', () => {
    env.decideGrant.mockReturnValue({ outcome: 'refuse' });
    env.callerGrants.mockReturnValue([{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }]);
    expect(dispatcherHelperCreate('disp_1')).toBe('refuse');
    expect(env.decideGrant).toHaveBeenCalledWith('disp_1', 'agent.create', { kind: 'agent', relations: ['my_helper'] });
    expect(env.callerGrants).not.toHaveBeenCalled();
  });

  it('applies strictest rank between base decision and my_helpers row (allow/ask/saved-off/legacy)', () => {
    // Non-matching rows are ignored -> falls back to saved/base
    env.callerGrants.mockReturnValue([
      { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'ask' },
      { action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'ask' },
    ]);
    expect(dispatcherHelperCreate('disp_1')).toBe('allow');

    // Explicit my_helpers ask lowers base allow -> ask
    env.callerGrants.mockReturnValue([{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }]);
    expect(dispatcherHelperCreate('disp_1')).toBe('ask');

    // Explicit my_helpers allow + ask resolves row to allow, but never raises base ask
    env.callerGrants.mockReturnValue([
      { action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' },
      { action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' },
    ]);
    env.decideGrant.mockReturnValue({ outcome: 'allow' });
    expect(dispatcherHelperCreate('disp_1')).toBe('allow');
    env.decideGrant.mockReturnValue({ outcome: 'ask' });
    expect(dispatcherHelperCreate('disp_1')).toBe('ask');

    // No live row + saved off in changes -> refuse
    env.callerGrants.mockReturnValue([]);
    env.decideGrant.mockReturnValue({ outcome: 'allow' });
    env.getAgentGrantChanges.mockReturnValue({
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'off' }],
    });
    expect(dispatcherHelperCreate('disp_1')).toBe('refuse');

    // No live row + saved off in template -> refuse
    env.getAgentGrantChanges.mockReturnValue({
      changes: [],
      template: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'off' }],
    });
    expect(dispatcherHelperCreate('disp_1')).toBe('refuse');

    // No live row + saved non-off change -> stays base
    env.getAgentGrantChanges.mockReturnValue({
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }],
    });
    expect(dispatcherHelperCreate('disp_1')).toBe('allow');
  });
});

describe('startAdmissionFence', () => {
  it('enforces live registration, orchestration enabled, samePath approval binding, and stored/gate control', () => {
    // Missing from registry -> off
    env.registryGet.mockReturnValueOnce(undefined);
    expect(() => startAdmissionFence('/proj', 'orch_1', undefined).check()).toThrowError(StartAdmissionRefused);
    try {
      env.registryGet.mockReturnValueOnce(undefined);
      startAdmissionFence('/proj', 'orch_1', undefined).check();
    } catch (err) {
      expect(err).toBeInstanceOf(StartAdmissionRefused);
      expect((err as StartAdmissionRefused).name).toBe('StartAdmissionRefused');
      expect((err as StartAdmissionRefused).outcome).toEqual({ kind: 'off' });
    }

    // Orchestration gate off -> off
    env.isOrchestrationEnabled.mockReturnValueOnce(false);
    expect(() => startAdmissionFence('/proj', 'orch_1', undefined).check()).toThrow('admission: off');

    // Approved start in a different project -> off; normalized equivalent path -> allowed
    expect(() => startAdmissionFence('/proj', 'orch_1', '/other').check()).toThrow('admission: off');
    expect(() => startAdmissionFence('/proj', 'orch_1', '/proj/sub/..').check()).not.toThrow();

    // Stored policy orchestrate: false -> off even when approved
    env.peekCachedDurableConfig.mockReturnValueOnce(makeStoredConfig({ orchestration: { orchestrate: false, control: 'hands-off' } }));
    expect(() => startAdmissionFence('/proj', 'orch_1', '/proj').check()).toThrow('admission: off');

    // Stored policy ask-before-start -> refuses unapproved, allows approved
    env.peekCachedDurableConfig.mockReturnValue(makeStoredConfig({ orchestration: { orchestrate: true, control: 'ask-before-start' } }));
    expect(() => startAdmissionFence('/proj', 'orch_1', undefined).check()).toThrow('admission: ask');
    expect(() => startAdmissionFence('/proj', 'orch_1', '/proj').check()).not.toThrow();

    // Cache miss falls back to orchestrationControl
    env.peekCachedDurableConfig.mockReturnValue(undefined);
    env.orchestrationControl.mockReturnValueOnce('ask-everything');
    expect(() => startAdmissionFence('/proj', 'orch_1', undefined).check()).toThrow('admission: ask');

    env.orchestrationControl.mockReturnValueOnce(undefined);
    expect(() => startAdmissionFence('/proj', 'orch_1', undefined).check()).not.toThrow();
  });

  it('latches admitted=true after first passing check so later checks succeed, while failed checks do not latch', () => {
    const fence = startAdmissionFence('/proj', 'orch_1', undefined);
    env.isOrchestrationEnabled.mockReturnValue(false);
    // Repeated checks while disabled must both throw (proving failed check never latched admitted=true)
    expect(() => fence.check()).toThrow('admission: off');
    expect(() => fence.check()).toThrow('admission: off');

    // Still not latched after refusals; succeeds once enabled and now latches admitted=true
    env.isOrchestrationEnabled.mockReturnValue(true);
    expect(() => fence.check()).not.toThrow();

    // Now latched: turning off orchestration and untracking do not fail subsequent fence checks
    env.isOrchestrationEnabled.mockReturnValue(false);
    env.registryGet.mockReturnValue(undefined);
    expect(() => fence.check()).not.toThrow();
  });

  it('applies Dispatcher row checks (denied, ask, changed version/revision, allow) and still verifies approvedIn project path', () => {
    env.isDispatcherAgent.mockReturnValue(true);
    env.isOrchestrationEnabled.mockReturnValue(false); // Dispatcher is not blocked by ordinary orchestration gate
    env.peekCachedDurableConfig.mockReturnValue(makeStoredConfig({ orchestration: { orchestrate: false, control: 'hands-off' } }));

    // Allowed row passes even with orchestration flag false when unapproved
    expect(() => startAdmissionFence('/proj', 'disp_1', undefined).check()).not.toThrow();

    // Denied row refuses even when approved
    env.decideGrant.mockReturnValueOnce({ outcome: 'refuse' });
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', { version: 7, revision: 'rev_1' }).check()).toThrow('admission: denied');

    // Ask row: unapproved -> ask; missing/stale binding -> changed; matching binding -> passes
    env.callerGrants.mockReturnValue([{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }]);
    expect(() => startAdmissionFence('/proj', 'disp_1', undefined).check()).toThrow('admission: ask');
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', undefined).check()).toThrow('admission: changed');
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', { version: 6, revision: 'rev_1' }).check()).toThrow('admission: changed');
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', { version: 7, revision: 'rev_old' }).check()).toThrow('admission: changed');
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', { version: 7, revision: 'rev_1' }).check()).not.toThrow();

    // Even for Dispatcher, approvedIn mismatching live projectPath refuses with off
    expect(() => startAdmissionFence('/proj', 'disp_1', '/wrong', { version: 7, revision: 'rev_1' }).check()).toThrow('admission: off');
    env.registryGet.mockReturnValueOnce(undefined);
    expect(() => startAdmissionFence('/proj', 'disp_1', '/proj', { version: 7, revision: 'rev_1' }).check()).toThrow('admission: off');
  });
});

describe('createUnderCurrentPolicy', () => {
  it('releases the agent lock before invoking create and returns created outcome on success', async () => {
    const events: string[] = [];
    env.withAgentLock.mockImplementation(async (_home: string, _id: string, fn: () => Promise<unknown>) => {
      events.push('lock:enter');
      try {
        return await fn();
      } finally {
        events.push('lock:exit');
      }
    });

    const outcome = await createUnderCurrentPolicy('/proj', 'orch_1', undefined, undefined, async (fence) => {
      events.push('create:start');
      fence.check();
      events.push('create:done');
      return 'helper_id';
    });

    expect(outcome).toEqual({ kind: 'created', value: 'helper_id' });
    expect(events).toEqual(['lock:enter', 'lock:exit', 'create:start', 'create:done']);
  });

  it('refuses early under lock for non-dispatcher off/null policy/disabled gate or non-hands-off control', async () => {
    const create = vi.fn(async () => 'never');

    env.getOrchestrationPolicy.mockResolvedValueOnce(null);
    expect(await createUnderCurrentPolicy('/proj', 'orch_1', undefined, undefined, create)).toEqual({ kind: 'off' });

    env.getOrchestrationPolicy.mockResolvedValueOnce(makePolicy({ orchestrate: false }));
    expect(await createUnderCurrentPolicy('/proj', 'orch_1', '/proj', undefined, create)).toEqual({ kind: 'off' });

    env.isOrchestrationEnabled.mockReturnValueOnce(false);
    expect(await createUnderCurrentPolicy('/proj', 'orch_1', '/proj', undefined, create)).toEqual({ kind: 'off' });

    env.getOrchestrationPolicy.mockResolvedValueOnce(makePolicy({ control: 'ask-everything' }));
    expect(await createUnderCurrentPolicy('/proj', 'orch_1', undefined, undefined, create)).toEqual({
      kind: 'ask',
      control: 'ask-everything',
    });

    expect(create).not.toHaveBeenCalled();
  });

  it('enforces Dispatcher row early under lock and allows Dispatcher even when ordinary orchestration policy is null/off', async () => {
    env.isDispatcherAgent.mockReturnValue(true);
    env.getOrchestrationPolicy.mockResolvedValue(null);
    env.isOrchestrationEnabled.mockReturnValue(false);
    const create = vi.fn(async (fence) => {
      fence.check();
      return 'disp_helper';
    });

    // Allowed Dispatcher row succeeds without ordinary orchestration
    expect(await createUnderCurrentPolicy('/proj', 'disp_1', undefined, undefined, create)).toEqual({
      kind: 'created',
      value: 'disp_helper',
    });

    // Dispatcher row ask / denied / changed refuses early without calling create
    create.mockClear();
    env.callerGrants.mockReturnValue([{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }]);
    expect(await createUnderCurrentPolicy('/proj', 'disp_1', undefined, undefined, create)).toEqual({
      kind: 'ask',
      control: 'ask-before-start',
    });
    expect(await createUnderCurrentPolicy('/proj', 'disp_1', '/proj', { version: 99, revision: 'rev_1' }, create)).toEqual({
      kind: 'changed',
    });

    env.decideGrant.mockReturnValueOnce({ outcome: 'refuse' });
    expect(await createUnderCurrentPolicy('/proj', 'disp_1', '/proj', { version: 7, revision: 'rev_1' }, create)).toEqual({
      kind: 'denied',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('catches StartAdmissionRefused from create and returns its outcome, while rethrowing unexpected errors', async () => {
    const refused = await createUnderCurrentPolicy('/proj', 'orch_1', undefined, undefined, async (fence) => {
      env.isOrchestrationEnabled.mockReturnValueOnce(false);
      fence.check();
      return 'never';
    });
    expect(refused).toEqual({ kind: 'off' });

    await expect(
      createUnderCurrentPolicy('/proj', 'orch_1', undefined, undefined, async () => {
        throw new Error('disk failure');
      }),
    ).rejects.toThrow('disk failure');
  });
});
