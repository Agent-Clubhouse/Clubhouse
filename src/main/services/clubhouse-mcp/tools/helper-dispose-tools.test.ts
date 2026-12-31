import { describe, it, expect, vi, beforeEach } from 'vitest';

import { _setHelperEvalsStoreForTesting, type HelperEvalsStore } from '../../helper-evals-store';
const evalStore = {
  start: vi.fn(async (..._args: unknown[]) => {}),
  spawn: vi.fn(async (..._args: unknown[]) => {}),
  wake: vi.fn(async (..._args: unknown[]) => {}),
  reroute: vi.fn(async (..._args: unknown[]) => {}),
  transfer: vi.fn(async (..._args: unknown[]) => {}),
  handoff: vi.fn(async (..._args: unknown[]) => {}),
  dispose: vi.fn(async (..._args: unknown[]) => {}),
  read: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  recordUsage: vi.fn(async (..._args: unknown[]) => {}),
  addArtifacts: vi.fn(async (..._args: unknown[]) => {}),
  turnCutOff: vi.fn(async (..._args: unknown[]) => {}),
};

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import * as path from 'path';
import { IPC } from '../../../../shared/ipc-channels';
import type { DurableAgentConfig, HelperDisposeChecks } from '../../../../shared/types';
import type { ResolvedOrchestrationPolicy } from '../../../../shared/orchestration-policy';

const PROJECT = path.join(process.cwd(), 'dispose-tools-project');
const OTHER_PROJECT = path.join(process.cwd(), 'dispose-tools-other');

const mocks = vi.hoisted(() => ({
  agents: [] as DurableAgentConfig[],
  /** The project each agent's row is in, when not PROJECT (#2515). */
  where: new Map<string, string>(),
  checks: new Map<string, HelperDisposeChecks>(),
  /** Checks disposeHelper sees after the stop, when they differ. */
  checksAfterStop: new Map<string, HelperDisposeChecks>(),
  control: 'hands-off' as string,
  running: new Set<string>(),
  midTurn: new Set<string>(),
  broadcast: vi.fn(),
  mainWindowSend: vi.fn(),
  hasMainWindow: true,
  killAgent: vi.fn(async (..._args: unknown[]) => undefined),
  disposeHelper: vi.fn(),
  setHelperHandoff: vi.fn(),
  recordDisposed: vi.fn(),
}));

function clean(): HelperDisposeChecks {
  return { dirty: 0, unpushed: 0, unmerged: 0 };
}

const projectOf = (id: string) => mocks.where.get(id) ?? PROJECT;

vi.mock('../../helper-index', () => ({
  // A helper's parent is in its parentProjectPath, else in the helper's own project.
  listHelpersEverywhere: vi.fn(async (home: string, parentId: string, opts: { includeDisposed?: boolean } = {}) =>
    mocks.agents
      .filter((a) => a.parentAgentId === parentId && (a.parentProjectPath ?? projectOf(a.id)) === home
        && (opts.includeDisposed || !a.disposedAt))
      .map((config) => ({ projectPath: projectOf(config.id), config }))),
}));

vi.mock('../../agent-config', () => ({
  isSameProject: vi.fn(async (a: string, b: string) => path.resolve(a) === path.resolve(b)),
  getDisposeChecks: vi.fn(async (_p: string, id: string) => mocks.checks.get(id) ?? clean()),
  getWorktreeStatus: vi.fn(async (_p: string, id: string) => ({
    isValid: true,
    branch: `${id}/standby`,
    uncommittedFiles: Array.from({ length: mocks.checks.get(id)?.dirty ?? 0 }, (_, i) => ({ path: `src/file${i}.ts`, status: 'M', staged: false })),
    unpushedCommits: [],
    hasRemote: true,
  })),
  disposeHelper: mocks.disposeHelper,
  setHelperHandoff: mocks.setHelperHandoff,
}));

vi.mock('../../../ipc/window-handlers', () => ({
  findMainWindow: () => (mocks.hasMainWindow ? { webContents: { send: mocks.mainWindowSend } } : undefined),
}));

vi.mock('../../orchestration-policy', () => ({
  withAgentLock: vi.fn((_p: string, _id: string, fn: () => Promise<unknown>) => fn()),
  getOrchestrationPolicy: vi.fn(async (_p: string, id: string) => (
    mocks.agents.some((a) => a.id === id)
      ? { orchestrate: true, access: 'same', control: mocks.control, maxHelpers: 5 } as unknown as ResolvedOrchestrationPolicy
      : null
  )),
}));

vi.mock('../../agent-system', () => ({
  isAgentRunning: vi.fn((id: string) => mocks.running.has(id)),
  killAgent: mocks.killAgent,
}));

vi.mock('../../project-store', () => ({
  list: vi.fn(async () => [{ id: 'proj_1', name: 'p', path: PROJECT }, { id: 'proj_2', name: 'o', path: OTHER_PROJECT }]),
}));

vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (...args: unknown[]) => mocks.broadcast(...args),
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-runtime/registry', () => ({ getAgentRuntime: (id: string) => ({ kind: 'chat', getState: () => (mocks.midTurn.has(id) ? 'running' : 'idle') }) }));
vi.mock('../../git-service', () => ({ getGithubRepo: async () => 'acme/app' }));
vi.mock('../../../telemetry/helper-usage', () => ({ recordHelperDisposed: (id: string) => mocks.recordDisposed(id) }));

import { registerHelperDisposeTools } from './helper-dispose-tools';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { agentRegistry } from '../../agent-registry';
import { getOrchestrationPolicy, withAgentLock } from '../../orchestration-policy';
import * as agentConfig from '../../agent-config';
import { _resetDisposeRequestsForTesting, takeDisposeRequest } from '../../helper-dispose-requests';

function agent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id, color: 'blue', createdAt: '2026-10-18T00:00:00.000Z', ...extra };
}

function register(id: string, projectPath = PROJECT): void {
  agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
  setOrchestrationEnabled(id, true);
}

async function call(tool: string, args: Record<string, unknown>, caller = 'orch') {
  const result = await callTool(caller, tool, args);
  const text = result.content[0].text ?? '';
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { result, text, json };
}

beforeEach(() => {
  for (const method of Object.values(evalStore)) method.mockReset().mockResolvedValue(undefined);
  _setHelperEvalsStoreForTesting(evalStore as unknown as HelperEvalsStore);
  _resetDisposeRequestsForTesting();
  vi.clearAllMocks();
  _resetForTesting();
  _resetOrchestrationGateForTesting();
  for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);
  mocks.agents = [
    agent('orch'),
    agent('helper', { parentAgentId: 'orch', disposable: true }),
    agent('other_orch'),
    agent('their_helper', { parentAgentId: 'other_orch' }),
    agent('plain'),
  ];
  mocks.where.clear();
  mocks.checks.clear();
  mocks.checksAfterStop.clear();
  mocks.control = 'hands-off';
  mocks.running.clear();
  mocks.midTurn.clear();
  mocks.hasMainWindow = true;
  mocks.disposeHelper.mockImplementation(async (_p: string, id: string, opts: { force?: boolean } = {}) => {
    const checks = mocks.checksAfterStop.get(id) ?? mocks.checks.get(id) ?? clean();
    if (checks.error || (!opts.force && (checks.dirty > 0 || checks.unpushed > 0))) {
      return { ok: false, message: `${id} has work that disposing would lose`, checks };
    }
    return { ok: true, message: 'Disposed', checks };
  });
  mocks.setHelperHandoff.mockImplementation(async (_p: string, id: string, _parent: string, h: { how: string; note: string }) => {
    const record = { ...h, at: '2026-10-18T02:00:00.000Z' };
    const row = mocks.agents.find((a) => a.id === id);
    if (row) row.handoff = record as DurableAgentConfig['handoff'];
    return record;
  });
  registerHelperDisposeTools();
  register('orch');
  register('other_orch');
});

describe('gating', () => {
  it('lists the tools only for agents with orchestration on, and refuses them otherwise', async () => {
    expect(getScopedToolList('orch').map((t) => t.name)).toEqual(expect.arrayContaining(['hand_off', 'dispose_helper']));
    setOrchestrationEnabled('orch', false);
    expect(getScopedToolList('orch').map((t) => t.name)).not.toContain('dispose_helper');
    const { result, text } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/Orchestration is turned off/);
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('reinforces immediate one-and-done disposal in hand_off and dispose_helper descriptions', () => {
    const tools = getScopedToolList('orch');
    const handOffDesc = tools.find((t) => t.name === 'hand_off')?.description ?? '';
    const disposeDesc = tools.find((t) => t.name === 'dispose_helper')?.description ?? '';
    expect(handOffDesc).toContain('one-and-done');
    expect(handOffDesc).toContain('unrelated tasks');
    expect(disposeDesc).toContain('one-and-done');
    expect(disposeDesc).toContain('hand_off');
  });
});

describe('what the tools say happens to a folder', () => {
  it('is that it goes to the Trash whole, also when it is clean', () => {
    const about = getScopedToolList('orch').find((t) => t.name === 'dispose_helper')?.description ?? '';
    expect(about).toContain('Its folder is moved to the Trash whole, files Git ignores included, and never erased');
    expect(about).not.toMatch(/erased along with/);
  });
});

describe('dispose_helper', () => {
  it('disposes a clean helper: stops it first, then refreshes the rail', async () => {
    mocks.running.add('helper');
    const { result, json } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({ status: 'disposed', helper: { id: 'helper' }, forced: false });
    expect(mocks.killAgent).toHaveBeenCalledWith('helper', PROJECT, undefined, 'agent_tool', { waitForExit: true });
    expect(mocks.killAgent.mock.invocationCallOrder[0]).toBeLessThan(mocks.disposeHelper.mock.invocationCallOrder[0]);
    expect(mocks.disposeHelper).toHaveBeenCalledWith(PROJECT, 'helper', { force: false, expectedParentId: 'orch' });
    expect(withAgentLock).toHaveBeenCalledWith(PROJECT, 'orch', expect.any(Function));
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'proj_1');
  });

  it('records a disposal before refreshing the rail, so a refresh that fails can\'t lose it', async () => {
    const projectStore = await import('../../project-store');
    vi.mocked(projectStore.list).mockRejectedValueOnce(new Error('store unreadable'));
    mocks.recordDisposed.mockClear();
    const { json } = await call('dispose_helper', { helper: 'helper' });
    expect(json).toMatchObject({ status: 'disposed' });
    expect(mocks.recordDisposed).toHaveBeenCalledWith('helper');
    expect(mocks.recordDisposed.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.disposeHelper.mock.invocationCallOrder[0]);
  });

  it('records no disposal when the helper is held', async () => {
    mocks.checks.set('helper', { dirty: 1, unpushed: 0, unmerged: 0 });
    mocks.recordDisposed.mockClear();
    await call('dispose_helper', { helper: 'helper' });
    expect(mocks.recordDisposed).not.toHaveBeenCalled();
  });

  it('holds a helper with work at risk and returns the facts, changing nothing', async () => {
    mocks.running.add('helper');
    mocks.checks.set('helper', { dirty: 2, unpushed: 3, unmerged: 4 });
    const { result, json } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({
      status: 'held',
      reason: 'work-at-risk',
      canForce: true,
      uncommittedFiles: 2,
      uncommittedPaths: ['src/file0.ts', 'src/file1.ts'],
      unpushedCommits: 3,
      unmergedCommits: 4,
      errors: [],
    });
    expect(mocks.killAgent).not.toHaveBeenCalled();
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('holds a helper whose only work is an unfinished Git operation, and names it', async () => {
    mocks.checks.set('helper', { dirty: 0, unpushed: 0, unmerged: 0, unfinished: 'rebase' });
    const { json } = await call('dispose_helper', { helper: 'helper' });
    expect(json).toMatchObject({ status: 'held', reason: 'work-at-risk', canForce: true, unfinishedGitOperation: 'rebase' });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('force disposes a helper with work at risk', async () => {
    mocks.checks.set('helper', { dirty: 1, unpushed: 1, unmerged: 1 });
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'disposed', forced: true, uncommittedFiles: 1, unpushedCommits: 1 });
    expect(mocks.disposeHelper).toHaveBeenCalledWith(PROJECT, 'helper', { force: true, expectedParentId: 'orch' });
  });

  it('reports the facts and forced from the re-check after the stop', async () => {
    mocks.running.add('helper');
    mocks.checks.set('helper', { dirty: 1, unpushed: 0, unmerged: 0 });
    // The helper committed and pushed before it stopped: nothing was lost after all.
    mocks.checksAfterStop.set('helper', { dirty: 0, unpushed: 0, unmerged: 5 });
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'disposed', forced: false, uncommittedFiles: 0, unpushedCommits: 0, unmergedCommits: 5 });
    expect(json).not.toHaveProperty('uncommittedPaths');
  });

  it('reports a forced loss the re-check found even when the pre-check was clean', async () => {
    mocks.running.add('helper');
    mocks.checksAfterStop.set('helper', { dirty: 3, unpushed: 1, unmerged: 1 });
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'disposed', forced: true, uncommittedFiles: 3, unpushedCommits: 1 });
  });

  it('says the worktree folder is gone when the helper was released while git ran', async () => {
    mocks.disposeHelper.mockResolvedValueOnce({ ok: false, message: 'released', worktreeRemoved: true });
    const { result, text } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/worktree folder was already removed/);
    expect(text).toMatch(/not marked disposed/);
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'proj_1');
  });

  it('refuses when the helper was released before the dispose re-read', async () => {
    mocks.disposeHelper.mockResolvedValueOnce({ ok: false, message: 'helper is no longer a helper of this agent' });
    const { result, text } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/no longer a helper/);
    expect(mocks.broadcast).not.toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, expect.anything());
  });

  it('force can not override a check that could not run', async () => {
    mocks.running.add('helper');
    mocks.checks.set('helper', { dirty: 0, unpushed: 0, unmerged: null, error: "couldn't check, git failed" });
    const { result, json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({ status: 'held', reason: 'check-failed', canForce: false, errors: ["couldn't check, git failed"] });
    expect(mocks.killAgent).not.toHaveBeenCalled();
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('force can not override a creation another window owns', async () => {
    mocks.checks.set('helper', { dirty: 0, unpushed: 0, unmerged: null, error: 'it is still being created in another Clubhouse window' });
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'held', canForce: false, errors: [expect.stringMatching(/another Clubhouse window/)] });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('holds when the check after the stop fails, and says the helper was stopped', async () => {
    mocks.running.add('helper');
    mocks.checksAfterStop.set('helper', { dirty: 0, unpushed: 0, unmerged: null, error: "couldn't check, disk gone" });
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'held', reason: 'check-failed', canForce: false, stopped: true });
    expect(mocks.broadcast).not.toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, expect.anything());
  });

  it('under ask-everything refuses force and sends the dispose to the user', async () => {
    mocks.control = 'ask-everything';
    mocks.running.add('helper');
    mocks.checks.set('helper', { dirty: 1, unpushed: 0, unmerged: 2 });
    const { result, json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({ status: 'sent-to-user', delivered: true, forceRefused: true, uncommittedFiles: 1, unmergedCommits: 2 });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
    expect(mocks.killAgent).not.toHaveBeenCalled();
    // Only the main window gets it, never every window.
    expect(mocks.broadcast).not.toHaveBeenCalledWith(IPC.AGENT.HELPER_DISPOSE_REQUEST, expect.anything());
    expect(mocks.mainWindowSend).toHaveBeenCalledWith(IPC.AGENT.HELPER_DISPOSE_REQUEST, {
      projectPath: PROJECT,
      orchestratorId: 'orch',
      helperId: 'helper',
      helperName: 'helper',
      checks: { dirty: 1, unpushed: 0, unmerged: 2 },
      forceRequested: true,
    });
    // Recorded, so the user's answer can be reported to this orchestrator once (#2232).
    expect(takeDisposeRequest(PROJECT, 'helper', 'someone-else')).toBe(false);
    expect(takeDisposeRequest(PROJECT, 'helper', 'orch')).toBe(true);
    expect(takeDisposeRequest(PROJECT, 'helper', 'orch')).toBe(false);
  });

  it('under ask-everything a clean dispose also goes to the user', async () => {
    mocks.control = 'ask-everything';
    const { json } = await call('dispose_helper', { helper: 'helper' });
    expect(json).toMatchObject({ status: 'sent-to-user' });
    expect(json).not.toHaveProperty('forceRefused');
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('under ask-everything with no main window says the user could not be asked', async () => {
    mocks.control = 'ask-everything';
    mocks.hasMainWindow = false;
    const { json } = await call('dispose_helper', { helper: 'helper' });
    expect(json).toMatchObject({ status: 'sent-to-user', delivered: false, message: expect.stringMatching(/ask the user directly/) });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
    // Nothing was sent, so there is nothing to answer.
    expect(takeDisposeRequest(PROJECT, 'helper', 'orch')).toBe(false);
  });

  it('accepts the helper by name', async () => {
    mocks.agents.find((a) => a.id === 'helper')!.name = 'Docs Writer';
    const { json } = await call('dispose_helper', { helper: 'docs writer' });
    expect(json).toMatchObject({ status: 'disposed', helper: { id: 'helper', name: 'Docs Writer' } });
  });

  it.each([
    ['another orchestrator\'s helper', 'their_helper'],
    ['a top-level agent', 'plain'],
    ['the orchestrator itself', 'orch'],
    ['an unknown agent', 'nobody'],
  ])('refuses %s', async (_label, target) => {
    const { result, text } = await call('dispose_helper', { helper: target, force: true });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not one of your helpers/);
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
    expect(mocks.killAgent).not.toHaveBeenCalled();
  });

  it('refuses a caller running in another project', async () => {
    agentRegistry.register('orch', { projectPath: OTHER_PROJECT, orchestrator: 'claude-code', runtime: 'pty' });
    const { result, text } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not one of your helpers/);
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('never disposes a helper that has helpers of its own', async () => {
    mocks.agents.push(agent('grandchild', { parentAgentId: 'helper' }));
    const { json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(json).toMatchObject({ status: 'held', reason: 'has-helpers', canForce: false });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });

  it('reports landedProof and the final-content caveat when disposed via landed content (#5883)', async () => {
    const landingSha = '1234567890abcdef1234567890abcdef12345678';
    mocks.checks.set('helper', {
      dirty: 0,
      unpushed: 0,
      unmerged: 3,
      unmergedBase: 'origin/main',
      landedProof: { commitCount: 3, commit: landingSha, shortCommit: '1234567', remoteDefaultBranch: 'origin/main' },
    });
    const { result, json } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({
      status: 'disposed',
      forced: false,
      unpushedCommits: 0,
      unmergedCommits: 3,
      unmergedBase: 'origin/main',
      landedProof: { commitCount: 3, commit: landingSha, shortCommit: '1234567', remoteDefaultBranch: 'origin/main' },
      message: expect.stringMatching(/3 commits aren't on the remote, but their final content is in 1234567 on origin\/main \(intermediate commits whose changes were later undone on the same branch aren't checked separately\)\./),
    });
  });

  it('lists unpushedCommitDetails and unmergedBase when held for work at risk (#5883)', async () => {
    mocks.checks.set('helper', {
      dirty: 0,
      unpushed: 2,
      unmerged: 2,
      unmergedBase: 'origin/main',
      unpushedCommits: [
        { sha: 'aaaa111', subject: 'add feature', ref: 'fix/foo' },
        { sha: 'bbbb222', subject: 'fix typo', ref: 'fix/foo' },
      ],
    });
    const { result, json } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({
      status: 'held',
      reason: 'work-at-risk',
      unpushedCommits: 2,
      unpushedCommitDetails: [
        { sha: 'aaaa111', subject: 'add feature', ref: 'fix/foo' },
        { sha: 'bbbb222', subject: 'fix typo', ref: 'fix/foo' },
      ],
      unmergedBase: 'origin/main',
    });
  });

  it('holds when a new unlanded commit is added between pre-stop check and post-stop check (#5883)', async () => {
    mocks.running.add('helper');
    mocks.checks.set('helper', {
      dirty: 0,
      unpushed: 0,
      unmerged: 1,
      unmergedBase: 'origin/main',
      landedProof: { commitCount: 1, commit: 'a'.repeat(40), shortCommit: 'aaaaaaa', remoteDefaultBranch: 'origin/main' },
    });
    mocks.checksAfterStop.set('helper', {
      dirty: 0,
      unpushed: 2,
      unmerged: 2,
      unmergedBase: 'origin/main',
      unpushedCommits: [{ sha: 'cccc333', subject: 'late commit before exit', ref: 'fix/foo' }],
    });
    const { result, json } = await call('dispose_helper', { helper: 'helper' });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({
      status: 'held',
      reason: 'work-at-risk',
      canForce: true,
      stopped: true,
      unpushedCommits: 2,
      unpushedCommitDetails: [{ sha: 'cccc333', subject: 'late commit before exit', ref: 'fix/foo' }],
    });
    expect(mocks.recordDisposed).not.toHaveBeenCalled();
  });

  it('answers plainly for a helper already disposed', async () => {
    mocks.agents.find((a) => a.id === 'helper')!.disposedAt = '2026-10-18T01:00:00.000Z';
    const { json } = await call('dispose_helper', { helper: 'helper' });
    expect(json).toMatchObject({ status: 'disposed', message: expect.stringMatching(/already disposed.*retained for helper history.*excluded from the live helper list/) });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
  });
});

describe('hand_off', () => {
  it('records the handoff on the helper and does not dispose', async () => {
    const { result, json } = await call('hand_off', { helper: 'helper', how: 'merged', note: '  PR #12 merged  ' });
    expect(result.isError).toBe(false);
    expect(mocks.setHelperHandoff).toHaveBeenCalledWith(PROJECT, 'helper', 'orch', { how: 'merged', note: 'PR #12 merged' });
    expect(json).toMatchObject({ status: 'handed-off', handoff: { how: 'merged', note: 'PR #12 merged' } });
    expect(mocks.agents.find((a) => a.id === 'helper')?.handoff).toMatchObject({ how: 'merged' });
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
    expect(mocks.killAgent).not.toHaveBeenCalled();
  });

  it('rejects an unknown how', async () => {
    const { result, text } = await call('hand_off', { helper: 'helper', how: 'emailed' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/pushed, merged, copied/);
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });

  it('refuses another orchestrator\'s helper and a non-helper', async () => {
    for (const target of ['their_helper', 'plain']) {
      const { result } = await call('hand_off', { helper: target, how: 'pushed' });
      expect(result.isError).toBe(true);
    }
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });

  it('records a validated landingCommit on hand_off and rejects invalid ones (#5883)', async () => {
    const sha = 'ABCDEF1234567890';
    const { result, json } = await call('hand_off', {
      helper: 'helper', how: 'merged', note: 'squash PR #42', landingCommit: `  ${sha}  `,
    });
    expect(result.isError).toBe(false);
    expect(mocks.setHelperHandoff).toHaveBeenCalledWith(PROJECT, 'helper', 'orch', {
      how: 'merged', note: 'squash PR #42', landingCommit: sha.toLowerCase(),
    });
    expect(json).toMatchObject({ status: 'handed-off', handoff: { how: 'merged', landingCommit: sha.toLowerCase() } });

    mocks.setHelperHandoff.mockClear();
    for (const bad of ['--exec=whoami', 'origin/main', 'HEAD~1', 'abc123', 'dead beef']) {
      const res = await call('hand_off', { helper: 'helper', how: 'merged', landingCommit: bad });
      expect(res.result.isError).toBe(true);
      expect(res.text).toMatch(/landingCommit must be a hex commit SHA/);
    }
    const nonString = await call('hand_off', { helper: 'helper', how: 'merged', landingCommit: 12345 });
    expect(nonString.result.isError).toBe(true);
    expect(nonString.text).toMatch(/Invalid type for argument "landingCommit"/);
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });

  it('is refused while orchestration is off', async () => {
    setOrchestrationEnabled('orch', false);
    const { result } = await call('hand_off', { helper: 'helper', how: 'pushed' });
    expect(result.isError).toBe(true);
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });
});

describe('helpers in another project (#2515)', () => {
  beforeEach(() => {
    mocks.agents.push(agent('far', { parentAgentId: 'orch', parentProjectPath: PROJECT, disposable: true }));
    mocks.where.set('far', OTHER_PROJECT);
  });

  it('disposes it in its own project, under the orchestrator\'s policy', async () => {
    mocks.running.add('far');
    const { json } = await call('dispose_helper', { helper: 'far' });
    expect(json).toMatchObject({ status: 'disposed' });
    expect(vi.mocked(getOrchestrationPolicy)).toHaveBeenCalledWith(PROJECT, 'orch');
    expect(vi.mocked(agentConfig.getDisposeChecks)).toHaveBeenCalledWith(OTHER_PROJECT, 'far');
    expect(mocks.killAgent).toHaveBeenCalledWith('far', OTHER_PROJECT, undefined, 'agent_tool', { waitForExit: true });
    expect(mocks.disposeHelper).toHaveBeenCalledWith(OTHER_PROJECT, 'far', { force: false, expectedParentId: 'orch' });
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'proj_2');
  });

  it('sends an ask-everything dispose with both projects', async () => {
    mocks.control = 'ask-everything';
    const { json } = await call('dispose_helper', { helper: 'far' });
    expect(json).toMatchObject({ status: 'sent-to-user', delivered: true });
    expect(mocks.mainWindowSend).toHaveBeenCalledWith(IPC.AGENT.HELPER_DISPOSE_REQUEST, expect.objectContaining({
      projectPath: OTHER_PROJECT, orchestratorProjectPath: PROJECT, helperId: 'far', orchestratorId: 'orch',
    }));
    expect(takeDisposeRequest(OTHER_PROJECT, 'far', 'orch')).toBe(true);
  });

  it('records a pushed hand-off in its own project', async () => {
    const { result } = await call('hand_off', { helper: 'far', how: 'pushed', note: 'PR #3' });
    expect(result.isError).toBe(false);
    expect(mocks.setHelperHandoff).toHaveBeenCalledWith(OTHER_PROJECT, 'far', 'orch', { how: 'pushed', note: 'PR #3' });
  });

  it('refuses a merged hand-off and says to hand off as pushed', async () => {
    const { result, text } = await call('hand_off', { helper: 'far', how: 'merged' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/another project/);
    expect(text).toMatch(/"pushed"/);
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });

  it('does not find a helper of the same id whose parent is in another project', async () => {
    mocks.agents.push(agent('stray', { parentAgentId: 'orch' }));
    mocks.where.set('stray', OTHER_PROJECT);
    const { result, text } = await call('dispose_helper', { helper: 'stray' });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/not one of your helpers/);
  });
});

describe('device-local lifecycle eval hooks (#5937)', () => {
  it('captures authoritative handoff HEAD/landing hints and the helper branch', async () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    mocks.agents.find((a) => a.id === 'helper')!.branch = 'feat/fix';
    mocks.setHelperHandoff.mockResolvedValueOnce({ how: 'pushed', note: 'PR #42', at: '2026-10-18T02:00:00.000Z', headSha: sha, landingCommit: '1234567' });
    const { result } = await call('hand_off', { helper: 'helper', how: 'pushed', note: 'PR #42', landingCommit: '1234567' });
    expect(result.isError).toBe(false);
    expect(evalStore.handoff).toHaveBeenCalledWith('helper', expect.objectContaining({ headSha: sha, landingCommit: '1234567' }), 'feat/fix');
  });

  it('captures the final post-stop disposal facts, rather than the initial check', async () => {
    mocks.running.add('helper');
    mocks.checksAfterStop.set('helper', { dirty: 2, unpushed: 3, unmerged: 4 });
    const { result, json } = await call('dispose_helper', { helper: 'helper', force: true });
    expect(result.isError).toBe(false);
    expect(json).toMatchObject({ status: 'disposed', forced: true });
    expect(evalStore.dispose).toHaveBeenCalledWith('helper', true, { dirty: 2, unpushed: 3, unmerged: 4 });
  });

  it.each([[true, 1], [false, 0]])('notes a turn the stop cut off (mid-turn: %s)', async (midTurn, times) => {
    mocks.running.add('helper');
    if (midTurn) mocks.midTurn.add('helper');
    expect((await call('dispose_helper', { helper: 'helper' })).json?.status).toBe('disposed');
    expect(evalStore.turnCutOff).toHaveBeenCalledTimes(times);
  });

  it('describes the optional review facts in the hand_off schema, and requires neither', () => {
    const schema = getScopedToolList('orch').find((tool) => tool.name === 'hand_off')?.inputSchema;
    expect(schema?.properties).toMatchObject({
      reviewRounds: { type: 'number', minimum: 0, maximum: 1_000 },
      verdict: { type: 'string', enum: ['accepted', 'accepted_with_changes', 'rejected'] },
    });
    expect(schema?.required).toEqual(['helper', 'how']);
  });

  it('keeps handoff and disposal successful when eval writes fail', async () => {
    evalStore.handoff.mockRejectedValue(new Error('disk full'));
    evalStore.dispose.mockRejectedValue(new Error('disk full'));
    expect((await call('hand_off', { helper: 'helper', how: 'pushed', note: 'saved' })).json?.status).toBe('handed-off');
    expect((await call('dispose_helper', { helper: 'helper' })).json?.status).toBe('disposed');
    expect(mocks.disposeHelper).toHaveBeenCalledTimes(1);
  });

  it('passes on review rounds and a verdict only when given', async () => {
    await call('hand_off', { helper: 'helper', how: 'pushed', reviewRounds: 2, verdict: 'accepted_with_changes' });
    expect(evalStore.handoff).toHaveBeenLastCalledWith('helper', expect.anything(), undefined, { reviewRounds: 2, verdict: 'accepted_with_changes' });
    // They are eval facts, not part of the helper's own row.
    expect(mocks.setHelperHandoff).toHaveBeenLastCalledWith(PROJECT, 'helper', 'orch', { how: 'pushed', note: '' });
    await call('hand_off', { helper: 'helper', how: 'pushed' });
    expect(evalStore.handoff).toHaveBeenLastCalledWith('helper', expect.anything(), undefined);
  });

  it.each([{ reviewRounds: -1 }, { reviewRounds: 1.5 }, { reviewRounds: 1_001 }, { verdict: 'great' }])('refuses %j before recording anything', async (extra) => {
    const { result } = await call('hand_off', { helper: 'helper', how: 'pushed', ...extra });
    expect(result.isError).toBe(true);
    expect(mocks.setHelperHandoff).not.toHaveBeenCalled();
  });

  it('records the pull request a note names, in the helper\'s repository', async () => {
    await call('hand_off', { helper: 'helper', how: 'pushed', note: 'PR #42, for issue #7' });
    await vi.waitFor(() => expect(evalStore.addArtifacts).toHaveBeenCalledWith('helper', [{ kind: 'pr', ref: 'https://github.com/acme/app/pull/42' }]));
    expect(evalStore.addArtifacts).toHaveBeenCalledTimes(1);
  });

  it('reads usage at hand-off and again at disposal, and neither waits for it nor fails with it', async () => {
    evalStore.read.mockReturnValue(new Promise(() => {}));
    expect((await call('hand_off', { helper: 'helper', how: 'pushed' })).json?.status).toBe('handed-off');
    expect(evalStore.read).toHaveBeenCalledTimes(1);
    evalStore.read.mockRejectedValue(new Error('unreadable'));
    expect((await call('dispose_helper', { helper: 'helper' })).json?.status).toBe('disposed');
    expect(evalStore.read).toHaveBeenCalledTimes(2);
    expect(evalStore.dispose.mock.invocationCallOrder[0]).toBeLessThan(evalStore.read.mock.invocationCallOrder[1]);
  });

  it('does not seal an eval when disposal is held', async () => {
    mocks.checks.set('helper', { dirty: 1, unpushed: 0, unmerged: 0 });
    expect((await call('dispose_helper', { helper: 'helper' })).json?.status).toBe('held');
    expect(evalStore.dispose).not.toHaveBeenCalled();
  });
});
