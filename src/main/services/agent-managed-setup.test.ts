import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup } from '../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../shared/types';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { mutateGuardedRecord, setClubhouseFeatures, setManagedSetup } from './agent-managed-setup';
import { agentTransitionBusy, AgentTransitionError, withAgentTransition } from './agent-transition';

const store = vi.hoisted(() => ({
  readAgentsEntry: vi.fn(), writeAgents: vi.fn(), cloneAgent: structuredClone,
}));
const creation = vi.hoisted(() => ({
  activeCreations: new Map<string, { deferWritesUntilReady: boolean }>(), writeCreationMutation: vi.fn(),
}));
const git = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
vi.mock('./agent-config-store', () => store);
vi.mock('./agent-durable-creation', () => creation);
vi.mock('./agent-git', () => ({ currentCreationGit: git }));
vi.mock('./settings-audit', () => ({ auditChanges: audit }));

const root = path.resolve('project');
const id = 'agent';
const setup = (): ManagedAgentSetup => ({ version: 1, blocks: ['a'], skills: ['b'], mcps: ['c'] });
const plugin = { id: 'tools', enabled: true, excludedConstituents: ['shell'] };
const now = '2026-01-01T00:00:00.000Z';
let agent: DurableAgentConfig;
let agents: DurableAgentConfig[];

function guard() {
  return { prepare: vi.fn(async () => {}), check: vi.fn(), accepted: vi.fn() };
}

beforeEach(() => {
  agent = { id, name: 'Agent', color: 'blue', createdAt: now, persona: 'review', clubhouseFeatures: false };
  agents = [{ ...agent, id: 'other' }, agent];
  store.readAgentsEntry.mockResolvedValue({ agents, agentsById: new Map(agents.map(a => [a.id, a])) });
});

afterEach(() => {
  creation.activeCreations.clear();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('guarded record writes', () => {
  it('reads the replacement record only once preparation finishes and checks it before changing it', async () => {
    const condition = guard();
    let release!: () => void;
    condition.prepare.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const pending = setManagedSetup(root, id, setup(), condition);
    expect(store.readAgentsEntry).not.toHaveBeenCalled();
    const replacement = { ...agent, name: 'edited' };
    store.readAgentsEntry.mockResolvedValue({ agents: [replacement], agentsById: new Map([[id, replacement]]) });
    condition.check.mockImplementation(() => { throw new Error('stale review'); });
    release();
    await expect(pending).rejects.toThrow('stale review');
    expect(condition.check).toHaveBeenCalledWith(replacement);
    expect(replacement).not.toHaveProperty('managed');
    expect(creation.writeCreationMutation).not.toHaveBeenCalled();
  });

  it('prepares before reading and hands off independent rollback and persistence snapshots', async () => {
    const scope = { assertCurrent: vi.fn(), assertConsent: vi.fn(), assertFilesystem: vi.fn() };
    git.mockReturnValue(scope);
    const persistence = { prepare: vi.fn(), check: vi.fn() };
    const condition = { ...guard(), persistence };
    agent.managed = setup();
    const original = structuredClone(agent);
    const mutate = vi.fn((record: DurableAgentConfig) => { record.managed!.blocks.push('second'); });
    const defer = vi.fn(() => true);
    const result = await mutateGuardedRecord(root, id, condition, ['managed'], mutate, defer);
    expect(result).toBe(agent);
    expect(condition.check).toHaveBeenCalledWith(agent);
    expect(scope.assertCurrent).toHaveBeenCalledBefore(condition.prepare);
    expect(condition.prepare).toHaveBeenCalledBefore(store.readAgentsEntry);
    expect(store.readAgentsEntry).toHaveBeenCalledWith(root);
    expect(condition.check).toHaveBeenCalledBefore(scope.assertConsent);
    expect(scope.assertConsent).toHaveBeenCalledBefore(scope.assertFilesystem);
    expect(scope.assertFilesystem).toHaveBeenCalledBefore(mutate);
    expect(mutate).toHaveBeenCalledBefore(defer);
    expect(creation.writeCreationMutation).toHaveBeenCalledExactlyOnceWith(root, agents, agent, original, {
      persistence, persistenceBefore: original, accepted: condition.accepted, writtenFields: ['managed'], deferFlush: true,
    });
    const [, , , before, options] = creation.writeCreationMutation.mock.calls[0];
    expect(before).not.toBe(options.persistenceBefore);
    expect(agent.managed.blocks).toEqual(['a', 'second']);
    expect(condition.accepted).not.toHaveBeenCalled();
  });

  it.each(['assertConsent', 'assertFilesystem'] as const)('stops before mutation on revocation at %s', async stage => {
    const refusal = new Error('revoked');
    const condition = guard();
    const scope = { assertCurrent: vi.fn(), assertConsent: vi.fn(), assertFilesystem: vi.fn() };
    git.mockReturnValue(scope);
    scope[stage].mockImplementation(() => { throw refusal; });
    await expect(setManagedSetup(root, id, setup(), condition)).rejects.toBe(refusal);
    expect(agent.managed).toBeUndefined();
    expect(agent.switchedToManagedAt).toBeUndefined();
    expect(creation.writeCreationMutation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(agentTransitionBusy(id)).toBe(false);
  });

  it('propagates persistence refusal without recording a successful change', async () => {
    const refusal = new Error('record changed');
    creation.writeCreationMutation.mockRejectedValue(refusal);
    await expect(setManagedSetup(root, id, setup())).rejects.toBe(refusal);
    expect(audit).not.toHaveBeenCalled();
    expect(agentTransitionBusy(id)).toBe(false);
  });
});

describe('managed setup', () => {
  it('copies part lists, keeps legacy fields and audits only the selected fields after saving', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const input = {
      ...setup(), plugins: [structuredClone(plugin)], templateId: 'reviewer', updatedBy: 'owner', updatedAt: now,
      helperChanges: { added: ['a'], removed: ['d'] },
    };
    const expected = { ...structuredClone(input), version: 2, mcps: [CLUBHOUSE_MCP_PART_ID, 'c'] };
    const pending = setManagedSetup(root, id, input);
    expect(agentTransitionBusy(id)).toBe(true);
    creation.activeCreations.set(id, { deferWritesUntilReady: true });
    await expect(withAgentTransition(id, async () => {})).rejects.toBeInstanceOf(AgentTransitionError);
    await pending;
    expect(agentTransitionBusy(id)).toBe(false);
    expect(creation.writeCreationMutation).toHaveBeenCalledExactlyOnceWith(root, agents, agent, undefined, {
      deferFlush: true, writtenFields: ['managed', 'switchedToManagedAt'],
      persistence: undefined, persistenceBefore: undefined, accepted: undefined,
    });
    expect(creation.writeCreationMutation).toHaveBeenCalledBefore(audit);
    const legacy = { persona: 'review', clubhouseFeatures: false };
    expect(audit).toHaveBeenCalledExactlyOnceWith('agent', 'agent', id,
      { ...legacy, managed: false, 'managed.templateId': undefined, 'managed.blocks': undefined,
        'managed.skills': undefined, 'managed.mcps': undefined },
      { ...legacy, managed: true, 'managed.templateId': 'reviewer', 'managed.blocks': ['a'],
        'managed.skills': ['b'], 'managed.mcps': [CLUBHOUSE_MCP_PART_ID, 'c'] },
      { persona: 'value', clubhouseFeatures: 'value', managed: 'value', 'managed.templateId': 'value',
        'managed.blocks': 'changed', 'managed.skills': 'changed', 'managed.mcps': 'changed' });
    for (const list of [input.blocks, input.skills, input.mcps, input.helperChanges.added,
      input.helperChanges.removed, input.plugins[0].excludedConstituents]) list.push('later');
    expect(agent.managed).toStrictEqual(expected);
    expect(agent).toMatchObject({ ...legacy, switchedToManagedAt: now });
    expect(agents[0]).not.toHaveProperty('managed');
  });

  it('clears plugins explicitly, preserves MCP order and keeps the first switch time through plain mode', async () => {
    agent.managed = { ...setup(), version: 2, plugins: [plugin] };
    const mcps = ['c', CLUBHOUSE_MCP_PART_ID];
    await setManagedSetup(root, id, { ...setup(), version: 2, plugins: [], mcps });
    expect(agent.switchedToManagedAt).toBeUndefined();
    mcps.push('later');
    expect(agent.managed).toStrictEqual({ ...setup(), mcps: ['c', CLUBHOUSE_MCP_PART_ID] });
    agent.switchedToManagedAt = 'first';
    await setManagedSetup(root, id, null);
    expect(agent).not.toHaveProperty('managed');
    expect(agent).toMatchObject({ persona: 'review', clubhouseFeatures: false });
    await setManagedSetup(root, id, setup());
    expect(agent.switchedToManagedAt).toBe('first');
  });

  it.each([
    ['unknown input', undefined, { ...setup(), version: 3 }, /Managed setup version/],
    ['future record', { ...setup(), version: 3 }, setup(), /Saved managed setup version/],
    ['implicit plugin loss', { ...setup(), version: 2, plugins: [plugin] }, setup(), /Explicitly preserve/],
    ['duplicate plugins', undefined, { ...setup(), plugins: [plugin, plugin] }, /Invalid managed plugin/],
  ] as const)('rejects %s before altering any field', async (_label, saved, input, error) => {
    agent.managed = saved as ManagedAgentSetup | undefined;
    const original = structuredClone(agent);
    await expect(setManagedSetup(root, id, input as ManagedAgentSetup)).rejects.toThrow(error);
    expect(agent).toStrictEqual(original);
    expect(creation.writeCreationMutation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('Clubhouse features', () => {
  it('stores only an explicit opt-out and accepts a detached snapshot after writing', async () => {
    const condition = guard();
    const pending = setClubhouseFeatures(root, id, true, condition);
    expect(agentTransitionBusy(id)).toBe(true);
    await pending;
    expect(agentTransitionBusy(id)).toBe(false);
    expect(condition.prepare).toHaveBeenCalledBefore(store.readAgentsEntry);
    expect(condition.check).toHaveBeenCalledWith(agent);
    expect(condition.check).toHaveBeenCalledBefore(store.writeAgents);
    expect(store.writeAgents).toHaveBeenCalledExactlyOnceWith(root, agents);
    expect(store.writeAgents).toHaveBeenCalledBefore(condition.accepted);
    expect(condition.accepted).toHaveBeenCalledBefore(audit);
    expect(audit).toHaveBeenCalledWith('agent', 'agent', id, { clubhouseFeatures: false },
      { clubhouseFeatures: undefined }, { clubhouseFeatures: 'value' });
    expect(agent).not.toHaveProperty('clubhouseFeatures');
    const snapshot = condition.accepted.mock.calls[0][0];
    expect(snapshot).toStrictEqual(agent);
    await setClubhouseFeatures(root, id, false);
    expect(agent.clubhouseFeatures).toBe(false);
    expect(snapshot).not.toHaveProperty('clubhouseFeatures');
  });

  it('refuses missing and managed records before invoking the caller check', async () => {
    const condition = guard();
    await expect(setManagedSetup(root, 'missing', setup(), condition)).rejects.toBeInstanceOf(AgentNotFoundError);
    await expect(setClubhouseFeatures(root, 'missing', true, condition)).rejects.toBeInstanceOf(AgentNotFoundError);
    agent.managed = setup();
    await expect(setClubhouseFeatures(root, id, true, condition)).rejects.toBeInstanceOf(ManagedAgentClubhouseFeaturesError);
    expect(condition.check).not.toHaveBeenCalled();
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(creation.writeCreationMutation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a changed review before applying the opt-in', async () => {
    const condition = guard();
    condition.check.mockImplementation(() => { throw new Error('revoked'); });
    await expect(setClubhouseFeatures(root, id, true, condition)).rejects.toThrow('revoked');
    expect(agent.clubhouseFeatures).toBe(false);
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(condition.accepted).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('does not issue an acceptance or audit on save failure', async () => {
    const condition = guard();
    store.writeAgents.mockRejectedValue(new Error('write refused'));
    await expect(setClubhouseFeatures(root, id, true, condition)).rejects.toThrow('write refused');
    expect(condition.accepted).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(agentTransitionBusy(id)).toBe(false);
  });
});
