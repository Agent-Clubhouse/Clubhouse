import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperRouting } from '../../shared/helper-routing';
import type { ScribeRun } from '../../shared/scribe';
import type { DurableAgentConfig } from '../../shared/types';

const store = vi.hoisted(() => ({
  agents: [] as DurableAgentConfig[],
  readAgentsEntry: vi.fn<(projectPath: string) => Promise<{ agents: DurableAgentConfig[]; agentsById: Map<string, DurableAgentConfig> }>>(),
  writeAgents: vi.fn<(projectPath: string, agents: DurableAgentConfig[]) => Promise<void>>(),
  execGitFileAsync: vi.fn<(args: string[], cwd: string) => Promise<string>>(),
  isSameProject: vi.fn<(a: string, b: string) => Promise<boolean>>(),
  pathExists: vi.fn<(p: string) => Promise<boolean>>(),
}));

vi.mock('./agent-config-store', () => ({
  cloneAgent: (agent: DurableAgentConfig) => structuredClone(agent),
  readAgentsEntry: store.readAgentsEntry,
  writeAgents: store.writeAgents,
}));

vi.mock('./agent-git', () => ({
  execGitFileAsync: store.execGitFileAsync,
}));

vi.mock('./agent-ids', () => ({
  isSameProject: store.isSameProject,
}));

vi.mock('./fs-utils', () => ({
  pathExists: store.pathExists,
}));

import {
  setHelperHandoff,
  setHelperStartFields,
  transferHelperParent,
} from './agent-helper-link';
import { AgentTransitionError, assertProviderSelection, withAgentTransition } from './agent-transition';

const PROJECT_A = path.resolve('/projects/alpha');
const PROJECT_B = path.resolve('/projects/beta');
const FULL_SHA = 'A'.repeat(40);
const DISPOSED_AT = '2026-12-25T10:00:00.000Z';

function makeAgent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id,
    name: id,
    color: 'blue',
    createdAt: '2026-12-25T00:00:00.000Z',
    ...extra,
  };
}

function seed(agents: DurableAgentConfig[]): void {
  store.agents = agents;
}

function makeRouting(provider = 'claude-code'): HelperRouting {
  return {
    mode: 'auto',
    balanced: true,
    decidedAt: '2026-12-25T12:00:00.000Z',
    policyVersion: 5,
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider, model: 'sonnet', effort: 'medium', difficulty: 'medium' },
    source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
    reason: 'rerouted_on_wake',
    fallback: 'none',
    context: { status: 'none' },
  };
}

beforeEach(() => {
  store.agents = [];
  store.readAgentsEntry.mockImplementation(async () => ({
    agents: store.agents,
    agentsById: new Map(store.agents.map((a) => [a.id, a])),
  }));
  store.writeAgents.mockImplementation(async (_projectPath, next) => {
    store.agents = next;
  });
  store.isSameProject.mockImplementation(async (a, b) => a === b);
  store.pathExists.mockResolvedValue(false);
  store.execGitFileAsync.mockResolvedValue(`${FULL_SHA}\n`);
});

describe('transferHelperParent', () => {
  it('transfers a helper within the same project, clears cross-project parentProjectPath, persists all rows, and returns a clone', async () => {
    const parentA = makeAgent('parent_a');
    const parentB = makeAgent('parent_b');
    const sibling = makeAgent('sibling_1', { parentAgentId: 'parent_a' });
    const helper = makeAgent('helper_1', { parentAgentId: 'parent_a', parentProjectPath: PROJECT_B });
    seed([parentA, parentB, sibling, helper]);

    const result = await transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a',
      newParentId: 'parent_b',
      newParentProjectPath: PROJECT_A,
    });

    const expectedHelper = makeAgent('helper_1', { parentAgentId: 'parent_b' });
    expect(result).toEqual(expectedHelper);
    expect('parentProjectPath' in result).toBe(false);
    expect(result).not.toBe(helper);
    result.name = 'mutated-caller-copy';
    expect(helper.name).toBe('helper_1');

    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    const [writtenPath, writtenRows] = store.writeAgents.mock.calls[0];
    expect(writtenPath).toBe(PROJECT_A);
    expect(writtenRows).toHaveLength(4);
    expect(writtenRows).toEqual([
      makeAgent('parent_a'),
      makeAgent('parent_b'),
      makeAgent('sibling_1', { parentAgentId: 'parent_a' }),
      expectedHelper,
    ]);
    expect('parentProjectPath' in writtenRows[3]).toBe(false);
  });

  it('sets parentProjectPath when transferring to a manager in another project, persists all rows, and bypasses local parentLinkError', async () => {
    seed([
      makeAgent('parent_a'),
      makeAgent('sibling_1', { parentAgentId: 'parent_a' }),
      makeAgent('helper_1', { parentAgentId: 'parent_a' }),
    ]);

    const result = await transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a',
      newParentId: 'remote_parent_in_b',
      newParentProjectPath: PROJECT_B,
    });

    const expectedHelper = makeAgent('helper_1', { parentAgentId: 'remote_parent_in_b', parentProjectPath: PROJECT_B });
    expect(result).toEqual(expectedHelper);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    const [writtenPath, writtenRows] = store.writeAgents.mock.calls[0];
    expect(writtenPath).toBe(PROJECT_A);
    expect(writtenRows).toHaveLength(3);
    expect(writtenRows).toEqual([
      makeAgent('parent_a'),
      makeAgent('sibling_1', { parentAgentId: 'parent_a' }),
      expectedHelper,
    ]);
  });

  it('runs custom guard on cross-project transfer with original live helper and aborts without writing on refusal', async () => {
    const helper = makeAgent('helper_1', { parentAgentId: 'parent_a' });
    seed([makeAgent('parent_a'), helper]);
    const guard = vi.fn((agent: Readonly<DurableAgentConfig>) => {
      expect(agent).toBe(helper);
      expect(agent.parentAgentId).toBe('parent_a');
      expect('parentProjectPath' in agent).toBe(false);
      return 'cross-project guard refused';
    });

    await expect(transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a',
      newParentId: 'remote_parent_in_b',
      newParentProjectPath: PROJECT_B,
      guard,
    })).rejects.toThrow('cross-project guard refused');

    expect(guard).toHaveBeenCalledTimes(1);
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect(helper.parentAgentId).toBe('parent_a');
    expect('parentProjectPath' in helper).toBe(false);
  });

  it('rejects missing, disposed, non-helper, scribe, controller, wrong-owner, creating, failed, and self-parenting transfers', async () => {
    seed([
      makeAgent('parent_a'),
      makeAgent('parent_b'),
      makeAgent('not_a_helper'),
      makeAgent('disposed_helper', { parentAgentId: 'parent_a', disposedAt: DISPOSED_AT }),
      makeAgent('scribe_helper', { parentAgentId: 'parent_a', scribe: true }),
      makeAgent('controller_helper', { parentAgentId: 'parent_a', controllerHelper: true }),
      makeAgent('creating_helper', { parentAgentId: 'parent_a', creation: { state: 'creating', startedAt: '2026-12-25T00:00:00.000Z' } }),
      makeAgent('failed_helper', { parentAgentId: 'parent_a', creation: { state: 'failed', startedAt: '2026-12-25T00:00:00.000Z' } }),
      makeAgent('live_helper', { parentAgentId: 'parent_a' }),
    ]);

    const base = { expectedParentId: 'parent_a', newParentId: 'parent_b', newParentProjectPath: PROJECT_A };
    await expect(transferHelperParent(PROJECT_A, 'missing', base)).rejects.toThrow('Helper not found');
    await expect(transferHelperParent(PROJECT_A, 'disposed_helper', base)).rejects.toThrow('disposed helper');
    await expect(transferHelperParent(PROJECT_A, 'not_a_helper', base)).rejects.toThrow('Only helper agents');
    await expect(transferHelperParent(PROJECT_A, 'scribe_helper', base)).rejects.toThrow('Scribe helper');
    await expect(transferHelperParent(PROJECT_A, 'controller_helper', base)).rejects.toThrow('Dispatcher controller helper');
    await expect(transferHelperParent(PROJECT_A, 'live_helper', { ...base, expectedParentId: 'wrong_parent' })).rejects.toThrow('ownership changed');
    await expect(transferHelperParent(PROJECT_A, 'creating_helper', base)).rejects.toThrow('still being created');
    await expect(transferHelperParent(PROJECT_A, 'failed_helper', base)).rejects.toThrow('failed to create');
    await expect(transferHelperParent(PROJECT_A, 'live_helper', { ...base, newParentId: 'live_helper' }))
      .rejects.toThrow('A helper cannot be its own parent');
    await expect(transferHelperParent(PROJECT_A, 'live_helper', { ...base, newParentId: 'live_helper', newParentProjectPath: PROJECT_B }))
      .rejects.toThrow('A helper cannot be its own parent');
    expect(store.writeAgents).not.toHaveBeenCalled();
  });

  it('rejects same-project cycles, missing newParentId, disposed newParentId, and custom guard refusals', async () => {
    seed([
      makeAgent('parent_a'),
      makeAgent('helper_1', { parentAgentId: 'parent_a' }),
      makeAgent('child_2', { parentAgentId: 'helper_1' }),
      makeAgent('grandchild_3', { parentAgentId: 'child_2' }),
      makeAgent('disposed_parent', { disposedAt: DISPOSED_AT }),
      makeAgent('parent_b'),
    ]);

    await expect(transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a', newParentId: 'grandchild_3', newParentProjectPath: PROJECT_A,
    })).rejects.toThrow(/cycle/);
    await expect(transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a', newParentId: 'missing_parent', newParentProjectPath: PROJECT_A,
    })).rejects.toThrow(/not found/);
    await expect(transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a', newParentId: 'disposed_parent', newParentProjectPath: PROJECT_A,
    })).rejects.toThrow('disposed agent');
    await expect(transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a',
      newParentId: 'parent_b',
      newParentProjectPath: PROJECT_A,
      guard: () => 'custom refusal reason',
    })).rejects.toThrow('custom refusal reason');
    expect(store.writeAgents).not.toHaveBeenCalled();

    // Guard returning null allows transfer
    const ok = await transferHelperParent(PROJECT_A, 'helper_1', {
      expectedParentId: 'parent_a',
      newParentId: 'parent_b',
      newParentProjectPath: PROJECT_A,
      guard: (a) => (a.id === 'helper_1' ? null : 'unexpected'),
    });
    expect(ok.parentAgentId).toBe('parent_b');
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
  });

  it('serializes under withAgentActivity and rejects when agent transition holds a reservation', async () => {
    seed([makeAgent('parent_a'), makeAgent('parent_b'), makeAgent('helper_busy', { parentAgentId: 'parent_a' })]);

    let releaseTransition!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => { entered = r; });
    const releasePromise = new Promise<void>((r) => { releaseTransition = r; });

    const transitionPromise = withAgentTransition('helper_busy', async () => {
      entered();
      await releasePromise;
    });
    await enteredPromise;

    try {
      await expect(
        transferHelperParent(PROJECT_A, 'helper_busy', {
          expectedParentId: 'parent_a', newParentId: 'parent_b', newParentProjectPath: PROJECT_A,
        }),
      ).rejects.toBeInstanceOf(AgentTransitionError);
    } finally {
      releaseTransition();
      await transitionPromise;
    }
  });
});

describe('setHelperHandoff', () => {
  it('records handoff with trimmed/lowercased landingCommit and lowercased git HEAD SHA when worktree .git exists', async () => {
    const wt = path.join(PROJECT_A, '.clubhouse', 'agents', 'helper_1');
    seed([makeAgent('parent_a'), makeAgent('helper_1', { parentAgentId: 'parent_a', worktreePath: wt })]);
    store.pathExists.mockImplementation(async (p) => p === path.join(wt, '.git'));
    store.execGitFileAsync.mockResolvedValue(`  ${FULL_SHA}  \n`);

    const record = await setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', {
      how: 'merged',
      note: 'PR #42',
      landingCommit: '  ABCDEF1234  ',
    });

    expect(record.how).toBe('merged');
    expect(record.note).toBe('PR #42');
    expect(record.headSha).toBe(FULL_SHA.toLowerCase());
    expect(record.landingCommit).toBe('abcdef1234');
    expect(Number.isFinite(Date.parse(record.at))).toBe(true);
    expect(store.execGitFileAsync).toHaveBeenCalledWith(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], wt);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.agents[1].handoff).toEqual(record);
  });

  it('omits headSha and landingCommit keys when worktree has no .git, git throws, or git output is not a valid SHA', async () => {
    const wt = path.join(PROJECT_A, '.clubhouse', 'agents', 'helper_1');
    seed([makeAgent('parent_a'), makeAgent('helper_1', { parentAgentId: 'parent_a', worktreePath: wt })]);

    // No .git
    store.pathExists.mockResolvedValue(false);
    const r1 = await setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'pushed', note: 'pushed' });
    expect('headSha' in r1).toBe(false);
    expect('landingCommit' in r1).toBe(false);
    expect(store.execGitFileAsync).not.toHaveBeenCalled();

    // Git fails (advisory — must not fail handoff)
    store.pathExists.mockResolvedValue(true);
    store.execGitFileAsync.mockRejectedValue(new Error('git missing'));
    const r2 = await setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'copied', note: 'copied' });
    expect('headSha' in r2).toBe(false);

    // Git returns valid abbreviated 7-char hex (accepted for landingCommit, NOT full host HEAD SHA)
    store.execGitFileAsync.mockResolvedValue('abcdef1\n');
    const r3 = await setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', {
      how: 'merged',
      note: 'abbreviated head ignored',
      landingCommit: 'a1b2c3d',
    });
    expect('headSha' in r3).toBe(false);
    expect(r3.landingCommit).toBe('a1b2c3d');

    // Git returns 64-char SHA-256 HEAD and 64-char hex landingCommit (both accepted and lowercased)
    const sha256 = 'B'.repeat(64);
    const landing64 = 'F'.repeat(64);
    store.execGitFileAsync.mockResolvedValue(`${sha256}\n`);
    const r4 = await setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', {
      how: 'merged',
      note: 'sha256 head',
      landingCommit: landing64,
    });
    expect(r4.headSha).toBe('b'.repeat(64));
    expect(r4.landingCommit).toBe('f'.repeat(64));
  });

  it('rejects unknown handoff, invalid landingCommit, wrong parent, missing helper, and disposed helper', async () => {
    seed([
      makeAgent('parent_a'),
      makeAgent('helper_1', { parentAgentId: 'parent_a' }),
      makeAgent('disposed_1', { name: 'OldHelper', parentAgentId: 'parent_a', disposedAt: DISPOSED_AT }),
    ]);

    await expect(setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'teleported' as 'merged', note: '' }))
      .rejects.toThrow('Unknown handoff');
    await expect(setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'merged', note: '', landingCommit: 'abc123' }))
      .rejects.toThrow('Invalid landingCommit');
    await expect(setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'merged', note: '', landingCommit: 'a'.repeat(65) }))
      .rejects.toThrow('Invalid landingCommit');
    await expect(setHelperHandoff(PROJECT_A, 'helper_1', 'parent_a', { how: 'merged', note: '', landingCommit: 'z'.repeat(10) }))
      .rejects.toThrow('Invalid landingCommit');
    await expect(setHelperHandoff(PROJECT_A, 'missing', 'parent_a', { how: 'merged', note: '' }))
      .rejects.toThrow('Not a helper of this agent');
    await expect(setHelperHandoff(PROJECT_A, 'helper_1', 'other_parent', { how: 'merged', note: '' }))
      .rejects.toThrow('Not a helper of this agent');
    await expect(setHelperHandoff(PROJECT_A, 'disposed_1', 'parent_a', { how: 'merged', note: '' }))
      .rejects.toThrow('OldHelper was already deleted');
    expect(store.writeAgents).not.toHaveBeenCalled();
  });
});

describe('setHelperStartFields', () => {
  it('returns false without writing when agent is missing or any guard precondition fails', async () => {
    seed([
      makeAgent('helper_1', { parentAgentId: 'parent_a', pendingTask: 'task-1' }),
      makeAgent('disposed_h', { parentAgentId: 'parent_a', disposedAt: DISPOSED_AT }),
      makeAgent('empty_task', { parentAgentId: 'parent_a' }),
    ]);

    expect(await setHelperStartFields(PROJECT_A, 'missing', { pendingTask: 'x' })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'x', guard: { parentAgentId: 'wrong' } })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'disposed_h', { pendingTask: 'x', guard: { parentAgentId: 'parent_a' } })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'x', guard: { expectedPendingTask: 'other' } })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'x', guard: { expectedPendingTask: null } })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'empty_task', { pendingTask: 'x', guard: { expectedPendingTask: 'task-1' } })).toBe(false);
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'x', guard: { match: () => false } })).toBe(false);
    expect(store.writeAgents).not.toHaveBeenCalled();

    // Matching null expectedPendingTask + parentAgentId + match predicate succeeds
    expect(await setHelperStartFields(PROJECT_A, 'empty_task', {
      pendingTask: 'new-task',
      guard: { parentAgentId: 'parent_a', expectedPendingTask: null, match: (a) => a.id === 'empty_task' },
    })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.agents[2].pendingTask).toBe('new-task');
  });

  it('sets and clears pendingTask, requestedAccess, routingContext, preserves unspecified fields, keeps array identity on non-reroute writes, and skips writeAgents on true no-ops', async () => {
    const existingScribe = { watched: ['w1'], brief: 'Keep', endAtMs: 1_700_000_000_000 } as unknown as ScribeRun;
    const initialAgents = [makeAgent('helper_1', { parentAgentId: 'parent_a', routing: makeRouting(), scribeRun: existingScribe })];
    seed(initialAgents);

    expect(await setHelperStartFields(PROJECT_A, 'helper_1', {
      pendingTask: 'Do work',
      requestedAccess: 'auto',
      routingContext: 'applied',
    })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.writeAgents.mock.calls[0][1]).toBe(initialAgents);
    expect(store.agents[0]).toMatchObject({
      pendingTask: 'Do work',
      requestedAccess: 'auto',
      routing: { context: { status: 'applied' } },
      scribeRun: existingScribe,
    });

    // Each single-field update triggers exactly 1 write and an identical repeat triggers 0 writes
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'Do more work' })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.writeAgents.mock.calls[0][1][0]).toMatchObject({ pendingTask: 'Do more work', requestedAccess: 'auto', scribeRun: existingScribe });
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: 'Do more work' })).toBe(true);
    expect(store.writeAgents).not.toHaveBeenCalled();

    // requestedAccess-only update triggers exactly 1 write; identical repeat triggers 0 writes
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { requestedAccess: 'plan' })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.writeAgents.mock.calls[0][1][0]).toMatchObject({ pendingTask: 'Do more work', requestedAccess: 'plan', scribeRun: existingScribe });
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { requestedAccess: 'plan' })).toBe(true);
    expect(store.writeAgents).not.toHaveBeenCalled();

    // routingContext-only update triggers exactly 1 write; identical repeat triggers 0 writes
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { routingContext: 'reset' })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.writeAgents.mock.calls[0][1][0]).toMatchObject({
      pendingTask: 'Do more work',
      requestedAccess: 'plan',
      routing: { context: { status: 'reset' } },
      scribeRun: existingScribe,
    });
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { routingContext: 'reset' })).toBe(true);
    expect(store.writeAgents).not.toHaveBeenCalled();

    // Combined identical write is a no-op returning true without calling writeAgents
    store.writeAgents.mockClear();
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', {
      pendingTask: 'Do more work',
      requestedAccess: 'plan',
      routingContext: 'reset',
    })).toBe(true);
    expect(store.writeAgents).not.toHaveBeenCalled();

    // Clearing pendingTask and requestedAccess drops properties
    expect(await setHelperStartFields(PROJECT_A, 'helper_1', { pendingTask: null, requestedAccess: null })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect('pendingTask' in store.writeAgents.mock.calls[0][1][0]).toBe(false);
    expect('requestedAccess' in store.writeAgents.mock.calls[0][1][0]).toBe(false);
    expect(store.writeAgents.mock.calls[0][1][0].scribeRun).toEqual(existingScribe);
  });

  it('ignores routingContext when agent has no routing, and deep-clones scribeRun while always writing', async () => {
    seed([makeAgent('helper_scribe', { parentAgentId: 'parent_a' })]);
    expect(await setHelperStartFields(PROJECT_A, 'helper_scribe', { routingContext: 'reset' })).toBe(true);
    expect(store.writeAgents).not.toHaveBeenCalled();
    expect('routing' in store.agents[0]).toBe(false);

    const scribeRun = { watched: ['a'], brief: 'Watch', endAtMs: 1_700_000_000_000 } as unknown as ScribeRun;
    expect(await setHelperStartFields(PROJECT_A, 'helper_scribe', { scribeRun })).toBe(true);
    expect(store.writeAgents).toHaveBeenCalledTimes(1);
    expect(store.agents[0].scribeRun).toEqual(scribeRun);
    expect(store.agents[0].scribeRun).not.toBe(scribeRun);
  });

  it('reroutes CLI on wake: clones record, forgets old CLI state, drops default model, clones routing, applies routingContext, and notes provider selection only after write succeeds', async () => {
    const helperId = 'helper_reroute_switch_1';
    const original = makeAgent(helperId, {
      parentAgentId: 'parent_a',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      lastSessionId: 'sess-old',
      contextWindow: '1m',
      sessionHistory: [{ sessionId: 'sess-old', startedAt: '2026-12-25T00:00:00.000Z', lastActiveAt: '2026-12-25T00:05:00.000Z' }],
    });
    const other = makeAgent('sibling_untouched', { parentAgentId: 'parent_a' });
    seed([original, other]);

    const routingInput = makeRouting('antigravity-cli');
    expect(await setHelperStartFields(PROJECT_A, helperId, {
      reroute: {
        orchestrator: 'antigravity-cli',
        model: 'default',
        effort: null,
        routing: routingInput,
      },
      routingContext: 'reset',
    })).toBe(true);

    // Original object untouched because reroute cloned it; sibling kept identity
    expect(original.orchestrator).toBe('codex-cli');
    expect(store.agents[1]).toBe(other);

    const updated = store.agents[0];
    expect(updated).not.toBe(original);
    expect(updated.orchestrator).toBe('antigravity-cli');
    expect('model' in updated).toBe(false);
    expect('effort' in updated).toBe(false);
    expect('lastSessionId' in updated).toBe(false);
    expect('contextWindow' in updated).toBe(false);
    expect(updated.contextWindowNotice).toContain('another CLI');
    expect(updated.sessionHistory?.[0].orchestrator).toBe('codex-cli');
    expect(updated.routing?.context.status).toBe('reset');
    expect(routingInput.context.status).toBe('none');

    // noteProviderSelection was called for the new provider
    expect(() => assertProviderSelection(helperId, 'antigravity-cli')).not.toThrow();
    expect(() => assertProviderSelection(helperId, 'codex-cli')).toThrow(AgentTransitionError);
  });

  it('reroutes same CLI without clearing session/context or notifying provider change, clones routing, and preserves non-default model/effort', async () => {
    const helperId = 'helper_reroute_same_cli_1';
    seed([makeAgent(helperId, {
      parentAgentId: 'parent_a',
      orchestrator: 'claude-code',
      model: 'haiku',
      effort: 'low',
      lastSessionId: 'sess-keep',
      contextWindow: '1m',
    })]);

    const routingInput = makeRouting('claude-code');
    expect(await setHelperStartFields(PROJECT_A, helperId, {
      reroute: {
        orchestrator: 'claude-code',
        model: 'opus',
        effort: 'high',
        routing: routingInput,
      },
    })).toBe(true);

    const updated = store.agents[0];
    expect(updated.orchestrator).toBe('claude-code');
    expect(updated.model).toBe('opus');
    expect(updated.effort).toBe('high');
    expect(updated.lastSessionId).toBe('sess-keep');
    expect(updated.contextWindow).toBe('1m');
    expect(updated.routing).toEqual(routingInput);
    expect(updated.routing).not.toBe(routingInput);
    routingInput.resolved.model = 'mutated-after-save';
    expect(updated.routing?.resolved.model).toBe('sonnet');
    expect(() => assertProviderSelection(helperId, 'codex-cli')).not.toThrow();
  });

  it('does not mutate existing record or note provider selection when writeAgents rejects during reroute', async () => {
    const helperId = 'helper_reroute_write_fail_1';
    const original = makeAgent(helperId, {
      parentAgentId: 'parent_a',
      orchestrator: 'codex-cli',
      lastSessionId: 'sess-keep',
    });
    seed([original]);
    store.writeAgents.mockRejectedValueOnce(new Error('disk full'));

    await expect(setHelperStartFields(PROJECT_A, helperId, {
      reroute: {
        orchestrator: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        routing: makeRouting('claude-code'),
      },
    })).rejects.toThrow('disk full');

    expect(original.orchestrator).toBe('codex-cli');
    expect(original.lastSessionId).toBe('sess-keep');
    expect(() => assertProviderSelection(helperId, 'codex-cli')).not.toThrow();
  });
});
