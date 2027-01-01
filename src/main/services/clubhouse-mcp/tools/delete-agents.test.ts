import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, WorktreeStatus } from '../../../../shared/types';
import type { GrantCallTarget } from '../../../../shared/agent-grants';
import { GRANT_REQUEST_DETAILS_MAX, GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';
import type { McpToolHandler } from '../types';
import {
  _resetGrantRequestsForTesting,
  callKey,
  dropCallApprovalsFor,
  finishGrantAnswer,
  listGrantRequests,
  recordGrantRequest,
  takeGrantRequest,
  type CallApprovalScope,
} from '../../grant-requests';
import {
  assertDeleteReview, assertDeleteReviewCurrent, assertDeleteReviewRecords, deleteReviewForceAllowed,
  noteDeleteReviewEffect, noteDeleteReviewProgress,
} from '../../delete-review-guard';
import { RemoteManagementAuthorityError, withRemoteManagementAuthority } from '../../remote-management-authority';
import { QuickAgentInWorktreeError } from '../../agent-delete';
import { isDeleteRunning } from '../../delete-in-progress';
import { registerDeleteAgentsTool } from './delete-agents';

interface MockProject {
  id: string;
  name: string;
  displayName?: string;
  path: string;
}

interface MockHelper {
  projectPath: string;
  config: DurableAgentConfig;
}

const tools = vi.hoisted(() => new Map<string, { definition: Record<string, unknown>; handler: McpToolHandler; options: unknown }>());

const env = vi.hoisted(() => ({
  projects: [] as MockProject[],
  registryMutation: { pending: false, generation: 1 },
  durableByProject: new Map<string, DurableAgentConfig[]>(),
  worktreeStatus: vi.fn<(_project: string, _agentId: string, _excludedBranches?: string[]) => Promise<WorktreeStatus>>(),
  fingerprint: vi.fn<(_config: DurableAgentConfig, _work?: WorktreeStatus, _project?: string) => Promise<string>>(),
  helpersByKey: new Map<string, MockHelper[]>(),
  listHelpersEverywhere: vi.fn<(_projectPath: string, _agentId: string, _opts?: { recursive?: boolean }) => Promise<MockHelper[]>>(),
  resolvedTarget: vi.fn<(_caller: string, _config: DurableAgentConfig, _project: string) => Promise<GrantCallTarget>>(),
  checkDeleteTarget: vi.fn<(_caller: string, _targetId: string) => string | undefined>(),
  checkToolGrant: vi.fn<(..._args: unknown[]) => { ok: true } | { ok: false; reason: string; message: string }>(),
  isDispatcher: vi.fn<(_caller: string) => boolean>(),
  deleteAgent: vi.fn(),
  assertNoQuickAgentsIn: vi.fn<(_path?: string) => void>(),
  isDeleteRefusal: vi.fn<(res: { ok: boolean; code?: string }) => boolean>(),
  registryGet: vi.fn<(_id: string) => { projectPath: string } | undefined>(),
  agentNameOf: vi.fn<(_id: string, _projectPath: string) => Promise<string>>(),
  contextOverride: null as null | ((...args: unknown[]) => string),
}));

vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, definition: Record<string, unknown>, handler: McpToolHandler, options: unknown) => {
    tools.set(name, { definition, handler, options });
  },
  grantApprovalContext: (caller: string, tool: string, args: Record<string, unknown>, _grant: unknown, targetMap: Map<unknown, GrantCallTarget[]>) => {
    if (env.contextOverride) return env.contextOverride(caller, tool, args, targetMap);
    const resolved = [...targetMap.values()].flat();
    return JSON.stringify({ caller, tool, args, resolved });
  },
}));

vi.mock('../../project-store', () => ({
  peekProjects: vi.fn(async () => [...env.projects]),
  projectRegistryMutationState: vi.fn(() => ({ ...env.registryMutation })),
}));

vi.mock('../../agent-config', () => ({
  peekDurableConfigs: vi.fn(async (projectPath: string) => [...(env.durableByProject.get(projectPath) ?? [])]),
  getDurableConfig: vi.fn(async (projectPath: string, id: string) => (env.durableByProject.get(projectPath) ?? []).find((a) => a.id === id) ?? null),
  getWorktreeStatus: (project: string, id: string, excludedBranches?: string[]) => env.worktreeStatus(project, id, excludedBranches),
}));

vi.mock('../../delete-review-state', () => ({
  deleteReviewFingerprint: (config: DurableAgentConfig, work?: WorktreeStatus, project?: string) => env.fingerprint(config, work, project),
}));

vi.mock('../../helper-index', () => ({
  listHelpersEverywhere: (projectPath: string, agentId: string, opts?: { recursive?: boolean }) => env.listHelpersEverywhere(projectPath, agentId, opts),
}));

vi.mock('../arg-targets', () => ({
  resolvedAgentGrantTarget: (caller: string, config: DurableAgentConfig, project: string) => env.resolvedTarget(caller, config, project),
}));

vi.mock('../grant-check', () => ({
  checkDeleteAgentsTarget: (caller: string, targetId: string) => env.checkDeleteTarget(caller, targetId),
  checkToolGrant: (...args: unknown[]) => env.checkToolGrant(...args),
}));

vi.mock('../dispatcher-gate', () => ({
  isDispatcherAgent: (caller: string) => env.isDispatcher(caller),
}));

vi.mock('../../agent-delete', () => ({
  deleteAgent: (...args: unknown[]) => env.deleteAgent(...args),
  assertNoQuickAgentsIn: (path?: string) => env.assertNoQuickAgentsIn(path),
  QuickAgentInWorktreeError: class extends Error { constructor() { super('A quick agent is running.'); } },
  isDeleteRefusal: (res: { ok: boolean; code?: string }) => env.isDeleteRefusal(res),
}));

vi.mock('../../agent-registry', () => ({
  agentRegistry: { get: (id: string) => env.registryGet(id) },
}));

vi.mock('../ask-first', () => ({
  agentNameOf: (id: string, projectPath: string) => env.agentNameOf(id, projectPath),
}));

vi.mock('../../grant-telemetry', () => ({
  recordGrantRequest: vi.fn(),
}));

const BASE_NOW = Date.parse('2026-12-15T12:00:00Z');
const CALLER = 'dispatcher_1';

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent_1',
    name: 'Alpha',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    worktreePath: '/repo/.clubhouse/agents/alpha',
    branch: 'alpha/standby',
    ...overrides,
  };
}

function dirtyFile(filePath: string) {
  return { path: filePath, status: 'M', staged: false };
}

function unpushedCommit(hash: string) {
  return { hash, shortHash: hash.slice(0, 7), subject: 'wip', author: 'dev', date: '2026-01-01T00:00:00Z' };
}

function cleanWork(overrides: Partial<WorktreeStatus> = {}): WorktreeStatus {
  return {
    isValid: true,
    branch: 'alpha/standby',
    uncommittedFiles: [],
    unpushedCommits: [],
    hasRemote: true,
    ...overrides,
  };
}

function makeItem(overrides: Record<string, unknown> = {}) {
  return {
    project: '/repo',
    agent: 'agent_1',
    worktree: 'delete',
    helpers: 'dispose',
    ...overrides,
  };
}

async function callDeleteAgents(args: Record<string, unknown>, caller = CALLER) {
  const result = await tools.get('delete_agents')!.handler(caller, args);
  return { result, body: JSON.parse(result.content[0].text!) as Record<string, unknown> };
}

function approvePending(requestId: string, now = Date.now()) {
  const taken = takeGrantRequest(requestId, true, now);
  expect(taken).toBeDefined();
  finishGrantAnswer(requestId);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_NOW);
  _resetGrantRequestsForTesting();
  tools.clear();
  env.projects = [
    { id: 'proj_1', name: 'Repo', displayName: 'Main Repo', path: '/repo' },
    { id: 'proj_2', name: 'Other', displayName: 'Other Repo', path: '/other' },
  ];
  env.registryMutation = { pending: false, generation: 1 };
  env.durableByProject = new Map([
    ['/repo', [makeAgent()]],
    ['/other', []],
  ]);
  env.helpersByKey = new Map();
  env.assertNoQuickAgentsIn.mockReset();
  env.listHelpersEverywhere.mockImplementation(async (projectPath, agentId) => [...(env.helpersByKey.get(`${projectPath}\0${agentId}`) ?? [])]);
  env.worktreeStatus.mockResolvedValue(cleanWork());
  env.fingerprint.mockImplementation(async (config, work) => `fp:${config.id}:${work?.uncommittedFiles.length ?? 0}:${work?.unpushedCommits.length ?? 0}`);
  env.resolvedTarget.mockImplementation(async (_caller, config, project) => ({ kind: 'agent', agentId: config.id, projectPath: project }));
  env.checkDeleteTarget.mockReturnValue(undefined);
  env.checkToolGrant.mockReturnValue({ ok: true });
  env.isDispatcher.mockReturnValue(true);
  env.deleteAgent.mockResolvedValue({ ok: true, message: 'Deleted' });
  env.isDeleteRefusal.mockReturnValue(false);
  env.registryGet.mockReturnValue({ projectPath: '/dispatcher' });
  env.agentNameOf.mockResolvedValue('Dispatcher');
  env.contextOverride = null;
  registerDeleteAgentsTool();
});

afterEach(() => {
  _resetGrantRequestsForTesting();
  tools.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('delete_agents registration and top-level bounds', () => {
  it('registers under dispatcher group with agent.dispose grant declaration', () => {
    const entry = tools.get('delete_agents');
    expect(entry).toBeDefined();
    expect(entry?.options).toEqual({
      group: 'dispatcher',
      grant: { actions: ['agent.dispose'], target: 'agent_arg' },
    });
  });

  it('refuses missing, empty, over-50, and oversized argument payloads with isError, while allowing exact GRANT_REQUEST_DETAILS_MAX payload', async () => {
    for (const args of [
      {},
      { items: 'not-an-array' },
      { items: [] },
      { items: Array.from({ length: 51 }, () => makeItem()) },
    ]) {
      const { result, body } = await callDeleteAgents(args);
      expect(result.isError).toBe(true);
      expect(body.status).toBe('refused');
      expect(body.reason).toContain('1 and 50');
    }

    // Exact JSON.stringify(args).length === GRANT_REQUEST_DETAILS_MAX is accepted into prepare (not top-level refused); +1 is top-level refused
    const baseArgs = { items: [makeItem({ agent: '' })] };
    const padLen = GRANT_REQUEST_DETAILS_MAX - JSON.stringify(baseArgs).length;
    const exactArgs = { items: [makeItem({ agent: 'a'.repeat(padLen) })] };
    expect(JSON.stringify(exactArgs).length).toBe(GRANT_REQUEST_DETAILS_MAX);
    const exactRes = await callDeleteAgents(exactArgs);
    expect(exactRes.result.isError).toBeUndefined();
    expect(exactRes.body.reason).toBeUndefined();

    const overArgs = { items: [makeItem({ agent: 'a'.repeat(padLen + 1) })] };
    expect(JSON.stringify(overArgs).length).toBe(GRANT_REQUEST_DETAILS_MAX + 1);
    const overRes = await callDeleteAgents(overArgs);
    expect(overRes.result.isError).toBe(true);
    expect(overRes.body.reason).toContain('1 and 50');

    expect(listGrantRequests()).toHaveLength(0);
  });

  it('accepts exactly 50 items and records a single batch approval request', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => makeAgent({ id: `a_${i}`, name: `Agent${i}`, worktreePath: undefined, branch: undefined }));
    env.durableByProject.set('/repo', fifty);
    const items = fifty.map((a) => makeItem({ agent: a.id }));
    const { result, body } = await callDeleteAgents({ items });
    expect(result.isError).toBeUndefined();
    expect(body.status).toBe('needs_approval');
    expect((body.items as unknown[]).length).toBe(50);
  });

  it('uses the selected project for checkout identity on approval and recheck', async () => {
    const args = { items: [makeItem({ project: 'proj_1' })] };
    env.fingerprint.mockClear();
    const review = await callDeleteAgents(args);
    expect(review.body.status).toBe('needs_approval');
    approvePending(review.body.requestId as string);
    const count = env.fingerprint.mock.calls.length;
    expect(count).toBeGreaterThan(0);
    expect((await callDeleteAgents(args)).body.status).toBe('done');
    expect(env.fingerprint.mock.calls.length).toBeGreaterThan(count);
    for (const [agent, , project] of env.fingerprint.mock.calls) {
      expect(agent.id).toBe('agent_1');
      expect(project).toBe('/repo');
    }
  });

  it('refuses without disclosing a project registry error before resolving the first row', async () => {
    const { peekProjects } = await import('../../project-store');
    vi.mocked(peekProjects).mockRejectedValueOnce(new Error('cannot read /private/registry'));
    const { body } = await callDeleteAgents({ items: [makeItem()] });
    expect(body).toMatchObject({ status: 'refused', reason: expect.stringContaining('project list') });
    expect(JSON.stringify(body)).not.toContain('/private/');
    expect(listGrantRequests()).toHaveLength(0);
  });

  it('reuses an already-waiting approval request for identical arguments', async () => {
    const args = { items: [makeItem()] };
    const first = await callDeleteAgents(args);
    expect(first.body.status).toBe('needs_approval');

    const second = await callDeleteAgents(args);
    expect(second.body.status).toBe('needs_approval');
    expect(second.body.requestId).toBe(first.body.requestId);
    expect(second.body.message).toContain('already waiting');
    expect(listGrantRequests()).toHaveLength(1);
  });

  it('refuses when caller is unregistered or permissions version changes during review', async () => {
    env.registryGet.mockReturnValue(undefined);
    const unregistered = await callDeleteAgents({ items: [makeItem()] });
    expect(unregistered.body.status).toBe('refused');
    expect(unregistered.body.reason).toContain('no longer registered');

    env.registryGet.mockReturnValue({ projectPath: '/dispatcher' });
    env.fingerprint.mockImplementationOnce(async () => {
      dropCallApprovalsFor(CALLER);
      return 'fp:bumped';
    });
    const changed = await callDeleteAgents({ items: [makeItem()] });
    expect(changed.body.status).toBe('refused');
    expect(changed.body.reason).toContain('Permissions changed during review');
  });

  it('refuses when pending grant request quota is exhausted', async () => {
    for (let i = 0; i < 8; i++) {
      recordGrantRequest(`other_${i}`, {
        kind: 'call', agentId: CALLER, agentName: 'Dispatcher', projectPath: '/dispatcher',
        toolName: 'other', actions: ['agent.dispose'], where: 'elsewhere',
      });
    }
    const { body } = await callDeleteAgents({ items: [makeItem()] });
    expect(body.status).toBe('refused');
    expect(body.reason).toContain('pending requests');
  });

  it('ignores a consumed approval whose snapshot kind or context does not match', async () => {
    const args = { items: [makeItem()] };
    const key = callKey(CALLER, 'delete_agents', args);
    const badKindScope: CallApprovalScope = {
      context: 'ctx_expected',
      asks: [{ action: 'agent.dispose', where: 'batch' }],
      snapshot: { kind: 'wrong_kind', version: 0, until: BASE_NOW + 1000, context: 'ctx_expected', items: [] },
    };
    const rec = recordGrantRequest(key, {
      kind: 'call', agentId: CALLER, agentName: 'Dispatcher', projectPath: '/dispatcher',
      toolName: 'delete_agents', actions: ['agent.dispose'], where: 'batch',
    }, BASE_NOW, badKindScope);
    expect(rec.ok).toBe(true);
    if (rec.ok) approvePending(rec.request.requestId, BASE_NOW);

    // Falls through to prepare and creates a new approval request instead of executing.
    const { body } = await callDeleteAgents(args);
    expect(body.status).toBe('needs_approval');
    expect(env.deleteAgent).not.toHaveBeenCalled();

    // Correct kind ('delete_agents') but mismatched snapshot.context vs approval.scope.context must also fall through
    _resetGrantRequestsForTesting();
    const mismatchedContextScope: CallApprovalScope = {
      context: 'ctx_approved',
      asks: [{ action: 'agent.dispose', where: 'batch' }],
      snapshot: { kind: 'delete_agents', version: 0, until: BASE_NOW + 1000, context: 'ctx_stale', items: [] },
    };
    const rec2 = recordGrantRequest(key, {
      kind: 'call', agentId: CALLER, agentName: 'Dispatcher', projectPath: '/dispatcher',
      toolName: 'delete_agents', actions: ['agent.dispose'], where: 'batch',
    }, BASE_NOW, mismatchedContextScope);
    expect(rec2.ok).toBe(true);
    if (rec2.ok) approvePending(rec2.request.requestId, BASE_NOW);

    const res2 = await callDeleteAgents(args);
    expect(res2.body.status).toBe('needs_approval');
    expect(env.deleteAgent).not.toHaveBeenCalled();
  });
});

describe('delete_agents prepare validation, resolution, cascades, and worktree safety', () => {
  it('validates item shapes, required fields, mode, worktree, helpers, and force types', async () => {
    const badItems: unknown[] = [
      null,
      [],
      makeItem({ project: '' }),
      makeItem({ agent: '' }),
      makeItem({ mode: 'save-patch', worktree: 'delete' }),
      makeItem({ mode: 'delete', worktree: 'keep' }),
      makeItem({ worktree: 'destroy' }),
      makeItem({ helpers: 'remove' }),
      makeItem({ force: 'yes' }),
    ];
    const { body } = await callDeleteAgents({ items: badItems });
    expect(body.status).toBe('refused');
    const rows = body.items as Array<{ status: string; reason?: string }>;
    expect(rows.every((r) => r.status === 'refused')).toBe(true);
    expect(rows[0].reason).toContain('project and agent');
    expect(rows[1].reason).toContain('project and agent');
    expect(rows[2].reason).toContain('project and agent');
    expect(rows[3].reason).toContain('project and agent');
    expect(rows[4].reason).toContain('invalid_review');
    expect(rows[5].reason).toContain('invalid_review');
    expect(rows[6].reason).toContain('worktree');
    expect(rows[7].reason).toContain('helpers');
    expect(rows[8].reason).toContain('boolean');
  });

  it('allows explicit mode: delete when worktree is delete', async () => {
    const { body } = await callDeleteAgents({ items: [makeItem({ mode: 'delete', worktree: 'delete' })] });
    expect(body.status).toBe('needs_approval');
    expect((body.items as Array<{ status: string }>)[0].status).toBe('ready');
  });

  it('resolves projects by exact path/id before case-insensitive name/displayName and refuses ambiguous matches', async () => {
    env.projects = [
      { id: 'proj_exact', name: 'Dup', displayName: 'Unique Display', path: '/exact' },
      { id: 'proj_dup', name: 'Dup', displayName: 'Another', path: '/dup' },
    ];
    env.durableByProject.set('/exact', [makeAgent({ id: 'a1', name: 'Worker', worktreePath: undefined })]);
    env.durableByProject.set('/dup', [makeAgent({ id: 'a2', name: 'Worker', worktreePath: undefined })]);

    const { body } = await callDeleteAgents({
      items: [
        makeItem({ project: 'proj_exact', agent: 'a1' }),
        makeItem({ project: 'unique display', agent: 'worker' }), // duplicate target of a1!
        makeItem({ project: 'dup', agent: 'a2' }), // ambiguous project name
        makeItem({ project: 'missing', agent: 'a2' }), // not found
      ],
    });
    expect(body.status).toBe('needs_approval');
    const rows = body.items as Array<{ status: string; reason?: string }>;
    expect(rows[0].status).toBe('ready');
    expect(rows[1].status).toBe('refused');
    expect(rows[1].reason).toContain('already in the batch');
    expect(rows[2].status).toBe('refused');
    expect(rows[2].reason).toContain('exactly one registered local project');
    expect(rows[3].status).toBe('refused');
    expect(rows[3].reason).toContain('exactly one registered local project');
  });

  it('resolves agents by id before active name, rejects disposed/creating/protected targets and denied grants', async () => {
    env.durableByProject.set('/repo', [
      makeAgent({ id: 'a_active', name: 'Same', worktreePath: undefined }),
      makeAgent({ id: 'a_disposed', name: 'Same', disposedAt: '2026-01-02T00:00:00Z', worktreePath: undefined }),
      makeAgent({ id: 'a_creating', name: 'Building', creation: { state: 'creating' } as DurableAgentConfig['creation'], worktreePath: undefined }),
      makeAgent({ id: 'a_self', name: 'Self', worktreePath: undefined }),
      makeAgent({ id: 'a_denied', name: 'Denied', worktreePath: undefined }),
      makeAgent({ id: 'a_ask', name: 'AskMe', worktreePath: undefined }),
    ]);
    env.checkDeleteTarget.mockImplementation((_caller, id) => (id === 'a_self' ? 'Cannot delete yourself.' : undefined));
    env.checkToolGrant.mockImplementation((...args) => {
      const targetMap = args[4] as Map<unknown, GrantCallTarget[]>;
      const target = [...targetMap.values()].flat()[0];
      if (target?.agentId === 'a_denied') return { ok: false, reason: 'no_grant', message: 'Grant denied for a_denied.' };
      if (target?.agentId === 'a_ask') return { ok: false, reason: 'ask_first', message: 'Ask first.' };
      return { ok: true };
    });

    const { body } = await callDeleteAgents({
      items: [
        makeItem({ agent: 'same' }), // ignores disposed agent with same name -> resolves a_active
        makeItem({ agent: 'a_disposed' }), // by id -> caught as disposed
        makeItem({ agent: 'a_creating' }),
        makeItem({ agent: 'a_self' }),
        makeItem({ agent: 'a_denied' }),
        makeItem({ agent: 'a_ask' }), // ask_first is permitted into batch review
        makeItem({ agent: 'unknown_agent' }),
      ],
    });
    expect(body.status).toBe('needs_approval');
    const rows = body.items as Array<{ status: string; reason?: string; target?: { agentId: string } }>;
    expect(rows[0]).toMatchObject({ status: 'ready', target: { agentId: 'a_active' } });
    expect(rows[1]).toMatchObject({ status: 'refused', reason: 'This agent is disposed.' });
    expect(rows[2]).toMatchObject({ status: 'refused', reason: 'This agent is still being created.' });
    expect(rows[3]).toMatchObject({ status: 'refused', reason: 'Cannot delete yourself.' });
    expect(rows[4]).toMatchObject({ status: 'refused', reason: 'Grant denied for a_denied.' });
    expect(rows[5]).toMatchObject({ status: 'ready', target: { agentId: 'a_ask' } });
    expect(rows[6].status).toBe('refused');
    expect(rows[6].reason).toContain('exactly one agent');
  });

  it('refuses when a project is registered more than once for the same path', async () => {
    env.projects = [
      { id: 'proj_1', name: 'Repo1', path: '/repo' },
      { id: 'proj_dup', name: 'Repo2', path: '/repo' },
    ];
    const { body } = await callDeleteAgents({ items: [makeItem({ project: 'proj_1' })] });
    expect(body.status).toBe('refused');
    expect((body.items as Array<{ reason?: string }>)[0].reason).toContain('registered exactly once');
  });

  it('refuses overlapping helper cascades (helper also a root target, or shared helper across roots)', async () => {
    const rootA = makeAgent({ id: 'root_a', name: 'RootA', worktreePath: undefined });
    const rootB = makeAgent({ id: 'root_b', name: 'RootB', worktreePath: undefined });
    const rootC = makeAgent({ id: 'root_c', name: 'RootC', worktreePath: undefined });
    const sharedHelper = makeAgent({ id: 'helper_shared', name: 'SharedH', worktreePath: undefined });
    env.durableByProject.set('/repo', [rootA, rootB, rootC, sharedHelper]);
    // rootA has helper rootB (which is a root) -> rootA refused
    env.helpersByKey.set('/repo\0root_a', [{ projectPath: '/repo', config: rootB }]);
    // rootB and rootC both claim sharedHelper -> rootB keeps it, rootC refused
    env.helpersByKey.set('/repo\0root_b', [{ projectPath: '/repo', config: sharedHelper }]);
    env.helpersByKey.set('/repo\0root_c', [{ projectPath: '/repo', config: sharedHelper }]);

    const { body } = await callDeleteAgents({
      items: [
        makeItem({ agent: 'root_a' }),
        makeItem({ agent: 'root_b' }),
        makeItem({ agent: 'root_c' }),
      ],
    });
    expect(body.status).toBe('needs_approval');
    const rows = body.items as Array<{ status: string; reason?: string }>;
    expect(rows[0].status).toBe('refused');
    expect(rows[0].reason).toContain('overlaps another target');
    expect(rows[1].status).toBe('ready');
    expect(rows[2].status).toBe('refused');
    expect(rows[2].reason).toContain('overlaps another target');
    expect(env.listHelpersEverywhere).toHaveBeenCalledWith('/repo', 'root_a', { recursive: true });
  });

  it('clears row.target on overlap refusal and ignores already-refused rows with partial helpers', async () => {
    // Case 1: rootA overlaps rootB (and rootB is refused in pass 2 for dirty worktree) -> no ready target remains (delete row.target verified)
    const rootA = makeAgent({ id: 'root_a', name: 'RootA', branch: 'branch_a' });
    const rootB = makeAgent({ id: 'root_b', name: 'RootB', branch: 'branch_b' });
    env.durableByProject.set('/repo', [rootA, rootB]);
    env.helpersByKey.set('/repo\0root_a', [{ projectPath: '/repo', config: rootB }]);
    env.worktreeStatus.mockImplementation(async (_p, id) =>
      id === 'root_b' ? cleanWork({ uncommittedFiles: [dirtyFile('dirty.ts')] }) : cleanWork(),
    );

    const overlapAllRefused = await callDeleteAgents({
      items: [makeItem({ agent: 'root_a', helpers: 'keep' }), makeItem({ agent: 'root_b', force: false })],
    });
    expect(overlapAllRefused.body.status).toBe('refused');
    expect(listGrantRequests()).toHaveLength(0);

    // Case 2: item 0 fails during its 2nd helper snapshot (leaving helper1 in row.helpers with row.target undefined)
    // while helper1 is item 1 -> item 0 keeps its original reason and does NOT falsely overlap item 1
    const parent = makeAgent({ id: 'parent', name: 'Parent', worktreePath: undefined });
    const hOk = makeAgent({ id: 'h_ok', name: 'HOk', worktreePath: undefined });
    const hDisposed = makeAgent({ id: 'h_disp', name: 'HDisp', disposedAt: '2026-01-02T00:00:00Z', worktreePath: undefined });
    env.durableByProject.set('/repo', [parent, hOk, hDisposed]);
    env.helpersByKey.set('/repo\0parent', [
      { projectPath: '/repo', config: hOk },
      { projectPath: '/repo', config: hDisposed },
    ]);
    const partialHelperRes = await callDeleteAgents({
      items: [makeItem({ agent: 'parent' }), makeItem({ agent: 'h_ok' })],
    });
    expect(partialHelperRes.body.status).toBe('needs_approval');
    const partialRows = partialHelperRes.body.items as Array<{ status: string; reason?: string }>;
    expect(partialRows[0]).toMatchObject({ status: 'refused', reason: 'This agent is disposed.' });
    expect(partialRows[1]).toMatchObject({ status: 'ready' });
  });

  it('passes excluded branches from deleted siblings in same project and checks dirty worktrees / checkError', async () => {
    const a1 = makeAgent({ id: 'a1', name: 'A1', branch: 'b1' });
    const a2 = makeAgent({ id: 'a2', name: 'A2', branch: 'b2' });
    const a3 = makeAgent({ id: 'a3', name: 'A3', branch: 'b3' });
    const h1 = makeAgent({ id: 'h1', name: 'H1', branch: 'hb1' });
    env.durableByProject.set('/repo', [a1, a2, a3, h1]);
    env.helpersByKey.set('/repo\0a1', [{ projectPath: '/repo', config: h1 }]);

    env.worktreeStatus.mockImplementation(async (_project, id) => {
      if (id === 'a2') return cleanWork({ uncommittedFiles: [dirtyFile('dirty.ts')] });
      if (id === 'a3') return cleanWork({ checkError: 'git index corrupt' });
      if (id === 'h1') return cleanWork({ unpushedCommits: [unpushedCommit('abc1234567')], nested: [{ path: '.clubhouse/tmp', dirty: 0, unpushed: 1 }] });
      return cleanWork();
    });

    const { body } = await callDeleteAgents({
      items: [
        makeItem({ agent: 'a1', worktree: 'delete', helpers: 'dispose', force: false }), // h1 has unpushedCommits -> refused
        makeItem({ agent: 'a2', worktree: 'delete', helpers: 'keep', force: true }), // force overrides uncommittedFiles -> ready
        makeItem({ agent: 'a3', worktree: 'delete', helpers: 'keep', force: true }), // force NEVER overrides checkError -> refused
      ],
    });
    expect(body.status).toBe('needs_approval');
    const rows = body.items as Array<{ status: string; reason?: string }>;
    expect(rows[0].status).toBe('refused');
    expect(rows[0].reason).toContain('uncommitted or unpushed work');
    expect(rows[0].reason).toContain('The Git worktree inside it, .clubhouse/tmp, has 1 commit on no branch. Keep its files or');
    expect(rows[1].status).toBe('ready');
    expect(rows[2].status).toBe('refused');
    expect(rows[2].reason).toContain('could not be checked');

    // Verify excludedBranches in second pass included same-project branches being removed (b1, hb1, b2, b3).
    const secondPassA2 = env.worktreeStatus.mock.calls.filter((c) => c[1] === 'a2' && (c[2]?.length ?? 0) > 0);
    expect(secondPassA2.length).toBe(1);
    expect(secondPassA2[0][2]).toEqual(expect.arrayContaining(['b1', 'hb1', 'b2', 'b3']));
  });

  it('refuses a clean worktree with an unfinished Git operation unless force is set', async () => {
    env.worktreeStatus.mockResolvedValue(cleanWork({ unfinished: 'rebase' }));
    const refused = await callDeleteAgents({ items: [makeItem({ worktree: 'delete', helpers: 'keep', force: false })] });
    expect(refused.body.items).toMatchObject([{ status: 'refused', reason: expect.stringContaining('has an unfinished rebase.') }]);
    const forced = await callDeleteAgents({ items: [makeItem({ worktree: 'delete', helpers: 'keep', force: true })] });
    expect(forced.body.items).toMatchObject([{ status: 'ready' }]);
  });

  it('allows dirty worktree when worktree is keep and helpers are keep', async () => {
    env.worktreeStatus.mockResolvedValue(cleanWork({ uncommittedFiles: [dirtyFile('wip.ts')], checkError: 'err' }));
    const { body } = await callDeleteAgents({
      items: [makeItem({ worktree: 'keep', helpers: 'keep', force: false })],
    });
    expect(body.status).toBe('needs_approval');
    expect((body.items as Array<{ status: string }>)[0].status).toBe('ready');
  });

  it('refuses item if agent disappears during second-pass prepare refresh', async () => {
    let calls = 0;
    env.worktreeStatus.mockImplementation(async () => {
      calls++;
      if (calls === 1) env.durableByProject.set('/repo', []);
      return cleanWork();
    });
    const { body } = await callDeleteAgents({ items: [makeItem()] });
    expect(body.status).toBe('refused');
    expect((body.items as Array<{ reason?: string }>)[0].reason).toContain('removed during review');
  });
});

describe('delete_agents approved execution, live guards, and receipt aggregation', () => {
  it('executes approved batch, resolves canonical project/agent in receipts, passes exact deleteAgent options, and returns done', async () => {
    const a1 = makeAgent({ id: 'a1', name: 'AlphaOne' });
    const a2 = makeAgent({ id: 'a2', name: 'AlphaTwo' });
    env.durableByProject.set('/repo', [a1, a2]);
    const args = {
      items: [
        makeItem({ project: 'proj_1', agent: 'AlphaOne', worktree: 'delete', helpers: 'dispose', force: true }),
        makeItem({ project: 'Main Repo', agent: 'AlphaTwo', worktree: 'keep', helpers: 'keep', force: false }),
      ],
    };
    const reviewRes = await callDeleteAgents(args);
    approvePending(reviewRes.body.requestId as string);
    env.listHelpersEverywhere.mockClear();

    const execRes = await callDeleteAgents(args);
    expect(execRes.body.status).toBe('done');
    const receipts = execRes.body.items as Array<{ project: string; agent: string; status: string }>;
    expect(receipts[0]).toMatchObject({ project: '/repo', agent: 'a1', status: 'done' });
    expect(receipts[1]).toMatchObject({ project: '/repo', agent: 'a2', status: 'done' });
    expect(env.listHelpersEverywhere.mock.calls.every((c) => c[2]?.recursive === true)).toBe(true);
    expect(env.deleteAgent).toHaveBeenNthCalledWith(1, '/repo', 'a1', {
      mode: 'force', helpers: 'dispose', checkWorktree: true, forceWorktree: true, forceHelpers: true,
    });
    expect(env.deleteAgent).toHaveBeenNthCalledWith(2, '/repo', 'a2', {
      mode: 'unregister', helpers: 'keep', checkWorktree: true, forceWorktree: false, forceHelpers: false,
    });
  });

  it('Given an approved batch, When it runs, Then its own rechecks count as a delete under way (#6823)', async () => {
    env.durableByProject.set('/repo', [makeAgent({ id: 'a1', name: 'A1' })]);
    const args = { items: [makeItem({ agent: 'a1' })] };
    const reviewRes = await callDeleteAgents(args);
    approvePending(reviewRes.body.requestId as string);
    const seen: boolean[] = [];
    env.listHelpersEverywhere.mockImplementation(async () => { seen.push(isDeleteRunning()); return []; });

    await callDeleteAgents(args);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(isDeleteRunning()).toBe(false);
  });

  it('refuses a snapshot row marked refused even if row.target is still present', async () => {
    const a1 = makeAgent({ id: 'a1', name: 'A1', worktreePath: undefined });
    env.durableByProject.set('/repo', [a1]);
    const args = { items: [makeItem({ agent: 'a1' })] };
    const key = callKey(CALLER, 'delete_agents', args);
    const plan = {
      kind: 'delete_agents',
      version: 0,
      until: BASE_NOW + GRANT_REQUEST_TTL_MS,
      context: 'ctx_refused_row',
      items: [
        {
          review: {
            index: 0, requestedProject: '/repo', requestedAgent: 'a1', status: 'refused', reason: 'stale refusal',
            worktree: 'delete', helpers: 'dispose', force: false, helperTargets: [],
          },
          target: { review: { project: '/repo', agentId: 'a1', name: 'A1' }, fingerprint: 'fp', grant: { kind: 'agent', agentId: 'a1' }, projectId: 'proj_1', excludedBranches: [] },
          helpers: [],
        },
      ],
    };
    const rec = recordGrantRequest(key, {
      kind: 'call', agentId: CALLER, agentName: 'Dispatcher', projectPath: '/dispatcher',
      toolName: 'delete_agents', actions: ['agent.dispose'], where: 'batch',
    }, BASE_NOW, { context: 'ctx_refused_row', asks: [{ action: 'agent.dispose', where: 'batch' }], snapshot: plan });
    expect(rec.ok).toBe(true);
    if (rec.ok) approvePending(rec.request.requestId, BASE_NOW);

    const execRes = await callDeleteAgents(args);
    expect(execRes.body.status).toBe('refused');
    expect((execRes.body.items as Array<{ status: string; reason?: string }>)[0]).toMatchObject({
      status: 'refused',
      reason: 'stale refusal',
    });
    expect(env.deleteAgent).not.toHaveBeenCalled();
  });

  it('refuses execution when approval expires at exact plan.until boundary during batch execution', async () => {
    const a1 = makeAgent({ id: 'a1', name: 'A1', worktreePath: undefined });
    const a2 = makeAgent({ id: 'a2', name: 'A2', worktreePath: undefined });
    env.durableByProject.set('/repo', [a1, a2]);
    const args = { items: [makeItem({ agent: 'a1' }), makeItem({ agent: 'a2' })] };
    const reviewRes = await callDeleteAgents(args);
    approvePending(reviewRes.body.requestId as string, BASE_NOW);

    // Start 1ms before expiry so item 1 succeeds, then advance 1ms to exact plan.until so item 2 is refused.
    vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS - 1);
    env.deleteAgent.mockImplementationOnce(async () => {
      vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS);
      return { ok: true, message: 'Deleted a1' };
    });

    const execRes = await callDeleteAgents(args);
    expect(execRes.body.status).toBe('partial');
    const items = execRes.body.items as Array<{ status: string; reason?: string }>;
    expect(items[0].status).toBe('done');
    expect(items[1].status).toBe('refused');
    expect(items[1].reason).toContain('expired');
    expect(env.deleteAgent).toHaveBeenCalledTimes(1);
  });

  it('refuses execution when Dispatcher stops, policy changes, registry mutates, project removed, agent removed, or fingerprint/grant changes', async () => {
    const scenarios: Array<{ name: string; mutate: () => void; expected: RegExp }> = [
      {
        name: 'dispatcher inactive',
        mutate: () => { env.isDispatcher.mockReturnValue(false); },
        expected: /Dispatcher is no longer active/,
      },
      {
        name: 'approval version changed after consumption',
        mutate: () => {
          // Bump version right when guard starts (after consumeCallApprovalScope succeeds)
          env.isDispatcher.mockImplementationOnce(() => {
            dropCallApprovalsFor(CALLER);
            return true;
          });
        },
        expected: /Permissions or policy changed/,
      },
      {
        name: 'approval context changed',
        mutate: () => { env.contextOverride = () => 'changed-context'; },
        expected: /Permissions or policy changed/,
      },
      {
        name: 'project registry mutation pending',
        mutate: () => { env.registryMutation = { pending: true, generation: 1 }; },
        expected: /project registry is changing/,
      },
      {
        name: 'project removed',
        mutate: () => { env.projects = []; },
        expected: /registered project was removed/,
      },
      {
        name: 'agent removed after review',
        mutate: () => { env.durableByProject.set('/repo', []); },
        expected: /agent was removed after review/,
      },
      {
        name: 'fingerprint changed after review',
        mutate: () => { env.fingerprint.mockResolvedValue('fp:mutated'); },
        expected: /changed after review/,
      },
      {
        name: 'projectId changed after review',
        mutate: () => { env.projects = [{ id: 'proj_recreated', name: 'Repo', path: '/repo' }]; },
        expected: /changed after review/,
      },
      {
        name: 'resolved grant changed after review',
        mutate: () => { env.resolvedTarget.mockResolvedValue({ kind: 'agent', agentId: 'agent_1', projectPath: '/repo', relations: ['connected'] }); },
        expected: /changed after review/,
      },
      {
        name: 'tool grant denied after review',
        mutate: () => { env.checkToolGrant.mockReturnValue({ ok: false, reason: 'no_grant', message: 'Revoked before execute.' }); },
        expected: /Revoked before execute/,
      },
      {
        name: 'helper added after review',
        mutate: () => {
          const added = makeAgent({ id: 'h_new', name: 'NewHelper', worktreePath: undefined });
          env.helpersByKey.set('/repo\0agent_1', [{ projectPath: '/repo', config: added }]);
        },
        expected: /helper was added after review/,
      },
    ];

    for (const scenario of scenarios) {
      _resetGrantRequestsForTesting();
      env.isDispatcher.mockReturnValue(true);
      env.contextOverride = null;
      env.registryMutation = { pending: false, generation: 1 };
      env.projects = [{ id: 'proj_1', name: 'Repo', path: '/repo' }];
      env.durableByProject.set('/repo', [makeAgent()]);
      env.helpersByKey = new Map();
      env.fingerprint.mockImplementation(async (config) => `fp:${config.id}`);
      env.resolvedTarget.mockImplementation(async (_c, config, project) => ({ kind: 'agent', agentId: config.id, projectPath: project }));
      env.checkToolGrant.mockReturnValue({ ok: true });
      env.deleteAgent.mockClear();

      const args = { items: [makeItem()] };
      const reviewRes = await callDeleteAgents(args);
      expect(reviewRes.body.status, scenario.name).toBe('needs_approval');
      approvePending(reviewRes.body.requestId as string);

      scenario.mutate();
      const execRes = await callDeleteAgents(args);
      expect(execRes.body.status, scenario.name).toBe('refused');
      expect((execRes.body.items as Array<{ reason?: string }>)[0].reason, scenario.name).toMatch(scenario.expected);
      expect(env.deleteAgent, scenario.name).not.toHaveBeenCalled();
    }
  });

  it('refuses when registry, expiry, version, or context changes mid-guard or an unapproved target is guarded inside deleteAgent', async () => {
    const args = { items: [makeItem()] };
    const midGuardMutations: Array<{ name: string; mutate: () => void }> = [
      { name: 'registry generation advanced', mutate: () => { env.registryMutation = { pending: false, generation: 2 }; } },
      { name: 'registry pending became true', mutate: () => { env.registryMutation = { pending: true, generation: 1 }; } },
      { name: 'exact plan.until reached mid-guard', mutate: () => { vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS); } },
      { name: 'approval version bumped mid-guard', mutate: () => { dropCallApprovalsFor(CALLER); } },
      { name: 'approval context changed mid-guard', mutate: () => { env.contextOverride = () => 'mid-guard-ctx'; } },
    ];

    for (const scenario of midGuardMutations) {
      vi.setSystemTime(BASE_NOW);
      _resetGrantRequestsForTesting();
      env.registryMutation = { pending: false, generation: 1 };
      env.contextOverride = null;
      env.checkToolGrant.mockReturnValue({ ok: true });
      env.deleteAgent.mockClear();

      const reviewRes = await callDeleteAgents(args);
      approvePending(reviewRes.body.requestId as string, BASE_NOW);

      // Start 1ms before expiry for the exact-until case; mutate inside checkToolGrant (mid-guard)
      if (scenario.name.includes('plan.until')) vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS - 1);
      env.checkToolGrant.mockImplementationOnce(() => {
        scenario.mutate();
        return { ok: true };
      });
      const raceRes = await callDeleteAgents(args);
      expect(raceRes.body.status, scenario.name).toBe('refused');
      expect((raceRes.body.items as Array<{ reason?: string }>)[0].reason, scenario.name).toContain('Authorization changed');
      expect(env.deleteAgent, scenario.name).not.toHaveBeenCalled();
    }

    // Guard invoked inside withDeleteReview for an unapproved agent id (both thrown and swallowed-by-deleteAgent cases)
    vi.setSystemTime(BASE_NOW);
    _resetGrantRequestsForTesting();
    env.registryMutation = { pending: false, generation: 1 };
    env.contextOverride = null;
    env.checkToolGrant.mockReturnValue({ ok: true });
    const review2 = await callDeleteAgents(args);
    approvePending(review2.body.requestId as string, BASE_NOW);
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'unapproved_agent');
      return { ok: true };
    });
    const unapprovedRes = await callDeleteAgents(args);
    expect(unapprovedRes.body.status).toBe('refused');
    expect((unapprovedRes.body.items as Array<{ reason?: string }>)[0].reason).toContain('not in the approved review');

    // Guard refusal swallowed by deleteAgent still preserves guard refusal reason over generic deleted.message
    _resetGrantRequestsForTesting();
    const review3 = await callDeleteAgents(args);
    approvePending(review3.body.requestId as string, BASE_NOW);
    env.deleteAgent.mockImplementationOnce(async () => {
      try { await assertDeleteReview('/repo', 'unapproved_agent'); } catch { /* deleteAgent reports refusal */ }
      return { ok: false, message: 'generic wrapper message' };
    });
    const swallowedRes = await callDeleteAgents(args);
    expect(swallowedRes.body.status).toBe('refused');
    expect((swallowedRes.body.items as Array<{ reason?: string }>)[0].reason).toContain('not in the approved review');
  });

  it('checks approved helpers without re-listing helper subtrees, catches added same-project helper or removed helper, and checks helper fingerprints', async () => {
    const root = makeAgent({ id: 'root', name: 'Root', worktreePath: undefined });
    const h1 = makeAgent({ id: 'h1', name: 'H1', worktreePath: undefined });
    const h2 = makeAgent({ id: 'h2', name: 'H2', worktreePath: undefined });
    env.durableByProject.set('/repo', [root, h1, h2]);
    env.helpersByKey.set('/repo\0root', [{ projectPath: '/repo', config: h1 }]);

    const args = { items: [makeItem({ agent: 'root' })] };
    // Successful execution with same-project helper: guard(helper) must NOT call listHelpersEverywhere for h1
    const reviewOk = await callDeleteAgents(args);
    approvePending(reviewOk.body.requestId as string);
    env.listHelpersEverywhere.mockClear();
    const execOk = await callDeleteAgents(args);
    expect(execOk.body.status).toBe('done');
    expect(env.listHelpersEverywhere.mock.calls.some((c) => c[1] === 'h1')).toBe(false);
    expect(env.listHelpersEverywhere.mock.calls.every((c) => c[2]?.recursive === true)).toBe(true);

    // Adding a second helper in the SAME project after review must be caught as "A helper was added after review."
    _resetGrantRequestsForTesting();
    const reviewAdded = await callDeleteAgents(args);
    approvePending(reviewAdded.body.requestId as string);
    env.helpersByKey.set('/repo\0root', [
      { projectPath: '/repo', config: h1 },
      { projectPath: '/repo', config: h2 },
    ]);
    const execAdded = await callDeleteAgents(args);
    expect(execAdded.body.status).toBe('refused');
    expect((execAdded.body.items as Array<{ reason?: string }>)[0].reason).toContain('helper was added after review');
    expect(env.deleteAgent).toHaveBeenCalledTimes(1); // still only from execOk

    // Helper disappeared between review and execute -> helper list changed!
    _resetGrantRequestsForTesting();
    env.helpersByKey.set('/repo\0root', [{ projectPath: '/repo', config: h1 }]);
    const reviewRes = await callDeleteAgents(args);
    approvePending(reviewRes.body.requestId as string);

    env.helpersByKey.set('/repo\0root', []);
    const execRes = await callDeleteAgents(args);
    expect(execRes.body.status).toBe('refused');
    expect((execRes.body.items as Array<{ reason?: string }>)[0].reason).toContain('helper list changed');

    // Helper still present, but helper's fingerprint changed -> helper guard refuses!
    _resetGrantRequestsForTesting();
    env.helpersByKey.set('/repo\0root', [{ projectPath: '/repo', config: h1 }]);
    const review2 = await callDeleteAgents(args);
    approvePending(review2.body.requestId as string);
    env.fingerprint.mockImplementation(async (config) => (config.id === 'h1' ? 'fp:h1-mutated' : `fp:${config.id}:0:0`));
    const exec2 = await callDeleteAgents(args);
    expect(exec2.body.status).toBe('refused');
    expect((exec2.body.items as Array<{ reason?: string }>)[0].reason).toContain('H1 or its worktree changed');
    expect(env.deleteAgent).toHaveBeenCalledTimes(1);
  });

  it('distinguishes refused vs failed with effectsStarted and aggregates partial and failed batch statuses', async () => {
    const a1 = makeAgent({ id: 'a1', name: 'A1', worktreePath: undefined });
    const a2 = makeAgent({ id: 'a2', name: 'A2', worktreePath: undefined });
    const a3 = makeAgent({ id: 'a3', name: 'A3', worktreePath: undefined });
    env.durableByProject.set('/repo', [a1, a2, a3]);
    const args = {
      items: [
        makeItem({ agent: 'a1' }),
        makeItem({ agent: 'a2' }),
        makeItem({ agent: 'a3' }),
        makeItem({ agent: 'missing_at_prepare' }),
      ],
    };
    const reviewRes = await callDeleteAgents(args);
    approvePending(reviewRes.body.requestId as string);

    env.deleteAgent.mockImplementation(async (_proj, id) => {
      if (id === 'a1') return { ok: true, message: 'done' };
      if (id === 'a2') {
        noteDeleteReviewEffect();
        return { ok: false, message: 'cleanup failed after stop' };
      }
      if (id === 'a3') {
        env.isDeleteRefusal.mockReturnValueOnce(true);
        return { ok: false, message: 'refused cleanly' };
      }
      return { ok: true };
    });

    const execRes = await callDeleteAgents(args);
    expect(execRes.body.status).toBe('partial');
    const items = execRes.body.items as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ index: 0, status: 'done' });
    expect(items[1]).toMatchObject({ index: 1, status: 'failed', effectsStarted: true, reason: 'cleanup failed after stop' });
    expect(items[2]).toMatchObject({ index: 2, status: 'refused', reason: 'refused cleanly' });
    expect(items[2].effectsStarted).toBeUndefined();
    expect(items[3]).toMatchObject({ index: 3, status: 'refused', project: '/repo', agent: 'missing_at_prepare' });

    // Mixed failed + refused (no done), stoppedQuickAgents-only effect fallback, and guard throw AFTER effectsStarted
    _resetGrantRequestsForTesting();
    const args2 = { items: [makeItem({ agent: 'a1' }), makeItem({ agent: 'a2' }), makeItem({ agent: 'a3' }), makeItem({ agent: 'missing_item' })] };
    const review2 = await callDeleteAgents(args2);
    approvePending(review2.body.requestId as string);
    env.deleteAgent.mockImplementation(async (_proj, id) => {
      if (id === 'a1') return { ok: false, message: 'partial helper fail', helpers: { helperIds: ['h1'] } };
      if (id === 'a2') {
        noteDeleteReviewEffect();
        await assertDeleteReview('/repo', 'unapproved_after_effect');
        return { ok: true };
      }
      // Neither noteDeleteReviewEffect() nor helpers.helperIds — only stoppedQuickAgents indicates effects started
      env.isDeleteRefusal.mockReturnValueOnce(true);
      return { ok: false, message: 'failed after stopping quick agent', stoppedQuickAgents: ['quick_1'] };
    });
    const exec2 = await callDeleteAgents(args2);
    expect(exec2.body.status).toBe('failed');
    const items2 = exec2.body.items as Array<Record<string, unknown>>;
    expect(items2[0]).toMatchObject({ status: 'failed', effectsStarted: true });
    expect(items2[1]).toMatchObject({ status: 'failed', effectsStarted: true });
    expect(items2[2]).toMatchObject({ status: 'failed', effectsStarted: true, reason: 'failed after stopping quick agent' });
    expect(items2[3]).toMatchObject({ status: 'refused', project: '/repo', agent: 'missing_item' });
  });
});

describe('delete_agents authority at each effect', () => {
  const session = { projectPath: '/dispatcher', nonce: 'nonce_1' };
  let remoteRevoked: boolean;

  beforeEach(() => {
    session.nonce = 'nonce_1';
    remoteRevoked = false;
    env.registryGet.mockReturnValue(session);
  });

  async function approve(args: Record<string, unknown>) {
    const review = await callDeleteAgents(args);
    expect(review.body.status).toBe('needs_approval');
    approvePending(review.body.requestId as string);
  }

  function executeRemotely(args: Record<string, unknown>) {
    return withRemoteManagementAuthority(
      () => { if (remoteRevoked) throw new RemoteManagementAuthorityError(); },
      () => callDeleteAgents(args),
    );
  }

  it.each([false, true])('uses the approved force value at the removal step (%s)', async force => {
    const args = { items: [makeItem({ force })] };
    await approve(args);
    const allowed: boolean[] = [];
    env.deleteAgent.mockImplementationOnce(async () => {
      allowed.push(deleteReviewForceAllowed());
      return { ok: true, message: 'Deleted' };
    });
    expect((await callDeleteAgents(args)).body.status).toBe('done');
    expect(allowed).toEqual([force]);
  });

  it.each(['root', 'helper'])('blocks a new quick agent inside the %s folder at the actual effect', async where => {
    const helper = makeAgent({ id: 'h', parentAgentId: 'agent_1', worktreePath: '/repo/helper' });
    env.helpersByKey.set('/repo\0agent_1', [{ projectPath: '/repo', config: helper }]);
    env.durableByProject.get('/repo')!.push(helper);
    const args = { items: [makeItem({ force: true })] };
    await approve(args);
    let submitted = false;
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      env.assertNoQuickAgentsIn.mockImplementation(folder => {
        if (folder === (where === 'root' ? makeAgent().worktreePath : helper.worktreePath)) throw new Error('/private/quick');
      });
      noteDeleteReviewEffect();
      submitted = true;
      return { ok: true, message: 'Deleted' };
    });
    const { body } = await callDeleteAgents(args);
    expect(body.status).toBe('refused');
    expect((body.items as unknown[])[0]).toMatchObject({ reason: expect.stringContaining('quick agent') });
    expect(JSON.stringify(body)).not.toContain('/private/quick');
    expect(submitted).toBe(false);
  });

  it('latches a quick-agent refusal even if the agent exits before the next effect', async () => {
    const args = { items: [makeItem()] };
    await approve(args);
    let original: unknown;
    const refusal = new QuickAgentInWorktreeError();
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      env.assertNoQuickAgentsIn.mockImplementationOnce(() => { throw refusal; });
      try { noteDeleteReviewEffect(); } catch (error) { original = error; }
      noteDeleteReviewEffect();
      return { ok: true, message: 'Unexpected' };
    });
    const { body } = await callDeleteAgents(args);
    expect(original).toBe(refusal);
    expect(body.status).toBe('refused');
    expect((body.items as { effectsStarted?: boolean }[])[0].effectsStarted).toBeUndefined();
  });

  it('leaves a quick agent in a kept folder outside the request', async () => {
    env.assertNoQuickAgentsIn.mockImplementation(() => { throw new Error('would refuse'); });
    const args = { items: [makeItem({ worktree: 'keep', helpers: 'keep' })] };
    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      noteDeleteReviewEffect();
      return { ok: true, message: 'Kept' };
    });
    expect((await callDeleteAgents(args)).body.status).toBe('done');
    expect(env.assertNoQuickAgentsIn).not.toHaveBeenCalled();
  });

  it.each(['added', 'replaced', 'moved', 'detached', 'not kept', 'different project', 'duplicate', 'unchanged'])(
    'checks the actual row to release at the write (%s)', async change => {
      const helper = makeAgent({ id: 'h', parentAgentId: 'agent_1', worktreePath: '/repo/helper' });
      env.helpersByKey.set('/repo\0agent_1', [{ projectPath: '/repo', config: helper }]);
      env.durableByProject.get('/repo')!.push(helper);
      const args = { items: [makeItem({ helpers: change === 'not kept' ? 'dispose' : 'keep' })] };
      await approve(args);
      let wrote = false;
      env.deleteAgent.mockImplementationOnce(async () => {
        await assertDeleteReview('/repo', 'agent_1');
        const current = { ...helper };
        if (change === 'added') current.id = 'late';
        if (change === 'replaced') current.createdAt = '2026-02-12';
        if (change === 'moved') current.worktreePath = '/repo/moved';
        if (change === 'detached') delete current.parentAgentId;
        assertDeleteReviewRecords(change === 'different project' ? '/other' : '/repo',
          change === 'duplicate' ? [current, helper] : [current], { release: [current.id] });
        noteDeleteReviewEffect();
        wrote = true;
        return { ok: true, message: 'Kept' };
      });
      const { body } = await callDeleteAgents(args);
      expect(wrote).toBe(change === 'unchanged');
      expect(body.status === 'done').toBe(wrote);
      if (!wrote) expect((body.items as { effectsStarted?: boolean }[])[0].effectsStarted).toBeUndefined();
    },
  );

  it.each(['prepare', 'recheck', 'execute'])('keeps unexpected errors private during %s', async phase => {
    const args = { items: [makeItem()] };
    if (phase !== 'prepare') await approve(args);
    const unexpected = new Error('provider output with a path /private/fixture');
    if (phase === 'execute') {
      env.deleteAgent.mockImplementationOnce(async () => {
        noteDeleteReviewEffect();
        noteDeleteReviewProgress('helperStopped');
        throw unexpected;
      });
    } else {
      env.fingerprint.mockRejectedValueOnce(unexpected);
    }
    const { body } = await callDeleteAgents(args);
    expect(body.status).toBe(phase === 'execute' ? 'failed' : 'refused');
    const [receipt] = body.items as { reason: string }[];
    expect(receipt.reason).toContain('could not complete');
    if (phase === 'execute') expect(receipt.reason).toContain('helpers already stopped');
    expect(JSON.stringify(body)).not.toContain('provider output');
    expect(JSON.stringify(body)).not.toContain('/private/fixture');
  });

  it.each(['returned', 'thrown'])('retains completed steps across a later %s failure', async failure => {
    const args = { items: [makeItem()] };
    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      noteDeleteReviewEffect();
      noteDeleteReviewProgress('stopped');
      noteDeleteReviewProgress('helperStopped');
      noteDeleteReviewProgress('scratch');
      noteDeleteReviewProgress('media');
      noteDeleteReviewProgress('transcripts');
      noteDeleteReviewProgress('trash');
      noteDeleteReviewProgress('registration');
      noteDeleteReviewProgress('checkout');
      noteDeleteReviewProgress('branch');
      noteDeleteReviewProgress('disposed');
      noteDeleteReviewProgress('removed');
      vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS);
      if (failure === 'thrown') assertDeleteReviewCurrent();
      return { ok: false, message: 'Cleanup stopped.' };
    });
    const { body } = await callDeleteAgents(args);
    const [receipt] = body.items as { status: string; reason: string; result?: { message: string } }[];
    expect(receipt).toMatchObject({ status: 'failed', effectsStarted: true });
    expect(receipt.reason).toContain(failure === 'thrown' ? 'approval expired' : 'Cleanup stopped.');
    for (const word of [
      'Trash', 'registration', 'folders', 'branch', 'disposed', 'removed from the list',
      'agent already stopped', 'helpers already stopped', 'temporary files', 'Chat media', 'chat history',
    ]) {
      expect(receipt.reason).toContain(word);
    }
    if (failure === 'returned') expect(receipt.result?.message).toBe(receipt.reason);
  });

  const lapses: Array<{ name: string; lapse: () => void; reason: string }> = [
    { name: 'the approval expiring', lapse: () => { vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS); }, reason: 'This batch approval expired.' },
    { name: 'the registry generation advancing', lapse: () => { env.registryMutation = { pending: false, generation: 2 }; }, reason: 'The project registry changed after this target was checked.' },
    { name: 'a pending registry change', lapse: () => { env.registryMutation = { pending: true, generation: 1 }; }, reason: 'The project registry changed after this target was checked.' },
    { name: 'the Dispatcher stopping', lapse: () => { env.isDispatcher.mockReturnValue(false); }, reason: 'The originating Dispatcher is no longer active.' },
    { name: 'another Dispatcher session', lapse: () => { env.registryGet.mockReturnValue({ ...session }); }, reason: 'The originating Dispatcher is no longer active.' },
    { name: 'a new Dispatcher nonce', lapse: () => { session.nonce = 'nonce_2'; }, reason: 'The originating Dispatcher is no longer active.' },
    { name: 'the Dispatcher session ending', lapse: () => { env.registryGet.mockReturnValue(undefined); }, reason: 'The originating Dispatcher is no longer active.' },
    { name: 'a permission change', lapse: () => { dropCallApprovalsFor(CALLER); }, reason: 'Permissions or policy changed after review. Request approval again.' },
    { name: 'a policy context change', lapse: () => { env.contextOverride = () => 'changed-context'; }, reason: 'Permissions or policy changed after review. Request approval again.' },
    { name: 'a revoked grant', lapse: () => { env.checkToolGrant.mockReturnValue({ ok: false, reason: 'no_grant', message: 'Revoked.' }); }, reason: 'Revoked.' },
    { name: 'the target becoming protected', lapse: () => { env.checkDeleteTarget.mockReturnValue('Never yourself or the Dispatcher.'); }, reason: 'Never yourself or the Dispatcher.' },
    { name: 'a lost remote connection', lapse: () => { remoteRevoked = true; }, reason: new RemoteManagementAuthorityError().message },
    { name: 'a check that cannot run', lapse: () => { env.contextOverride = () => { throw new Error('/private/detail'); }; }, reason: 'Authorization could not be rechecked.' },
  ];

  it.each(lapses)('refuses the first effect after $name', async ({ lapse, reason }) => {
    const args = { items: [makeItem()] };
    await approve(args);
    const removed: string[] = [];
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      await Promise.resolve();
      lapse();
      noteDeleteReviewEffect();
      removed.push('first');
      return { ok: true };
    });

    const { body } = await executeRemotely(args);

    expect(env.deleteAgent).toHaveBeenCalledTimes(1);
    expect(removed).toEqual([]);
    expect(body.status).toBe('refused');
    const [receipt] = body.items as Array<Record<string, unknown>>;
    expect(receipt).toMatchObject({ status: 'refused', reason });
    expect(receipt.effectsStarted).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('/private/detail');
  });

  it('includes the Trash recovery advice in the receipt if approval expired after a move', async () => {
    const args = { items: [makeItem()] };
    await approve(args);
    const moved = ' Earlier deliveries were already moved to Trash and can be restored from there.';
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      noteDeleteReviewEffect();
      vi.setSystemTime(BASE_NOW + GRANT_REQUEST_TTL_MS);
      try {
        noteDeleteReviewEffect();
      } catch (error) {
        return { ok: false, message: (error as Error).message + moved };
      }
      throw new Error('expected a refusal');
    });
    const { body } = await executeRemotely(args);
    expect((body.items as unknown[])[0]).toMatchObject({
      status: 'failed', effectsStarted: true, reason: 'This batch approval expired.' + moved,
    });
  });

  it.each(lapses)('keeps earlier effects and refuses the next after $name', async ({ lapse, reason }) => {
    const args = { items: [makeItem()] };
    await approve(args);
    const removed: string[] = [];
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      noteDeleteReviewEffect();
      removed.push('first');
      await Promise.resolve();
      lapse();
      noteDeleteReviewEffect();
      removed.push('second');
      return { ok: true };
    });

    const { body } = await executeRemotely(args);

    expect(removed).toEqual(['first']);
    expect(body.status).toBe('failed');
    expect((body.items as unknown[])[0]).toMatchObject({ status: 'failed', effectsStarted: true, reason });
    expect(JSON.stringify(body)).not.toContain('/private/detail');
  });

  it('does not require files or helpers this item has already removed', async () => {
    const root = makeAgent({ id: 'root', name: 'Root' });
    const helper = makeAgent({ id: 'h1', name: 'H1' });
    env.durableByProject.set('/repo', [root, helper]);
    env.helpersByKey.set('/repo\0root', [{ projectPath: '/repo', config: helper }]);
    const args = { items: [makeItem({ agent: 'root' })] };
    await approve(args);
    const removed: string[] = [];
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'h1');
      noteDeleteReviewEffect();
      removed.push('helper');
      env.durableByProject.set('/repo', []);
      env.helpersByKey.clear();
      env.fingerprint.mockResolvedValue('fp:removed');
      env.worktreeStatus.mockResolvedValue(cleanWork({ isValid: false, checkError: 'gone' }));
      assertDeleteReviewCurrent();
      noteDeleteReviewEffect();
      removed.push('root file');
      return { ok: true };
    });

    const { body } = await callDeleteAgents(args);

    expect(removed).toEqual(['helper', 'root file']);
    expect(body.status).toBe('done');
  });

  it('accepts Ask first at an effect, and a registry change the guard has since checked', async () => {
    const args = { items: [makeItem()] };
    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      env.registryMutation = { pending: false, generation: 2 };
      await assertDeleteReview('/repo', 'agent_1');
      env.checkToolGrant.mockReturnValue({ ok: false, reason: 'ask_first', message: 'Ask first.' });
      noteDeleteReviewEffect();
      return { ok: true };
    });

    const { body } = await callDeleteAgents(args);

    expect(body.status).toBe('done');
  });

  it('keeps an item refused when the condition comes back, and allows a freshly approved retry', async () => {
    const args = { items: [makeItem()] };
    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      env.isDispatcher.mockReturnValue(false);
      expect(() => assertDeleteReviewCurrent()).toThrow('no longer active');
      env.isDispatcher.mockReturnValue(true);
      expect(() => noteDeleteReviewEffect()).toThrow('no longer active');
      return { ok: false, message: 'generic wrapper message' };
    });

    const refused = await callDeleteAgents(args);

    expect(refused.body.status).toBe('refused');
    expect((refused.body.items as unknown[])[0]).toMatchObject({ status: 'refused', reason: 'The originating Dispatcher is no longer active.' });

    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      noteDeleteReviewEffect();
      return { ok: true };
    });
    expect((await callDeleteAgents(args)).body.status).toBe('done');
  });

  it('does not rely on an earlier pass after the guard has failed', async () => {
    const args = { items: [makeItem()] };
    await approve(args);
    env.deleteAgent.mockImplementationOnce(async () => {
      await assertDeleteReview('/repo', 'agent_1');
      await expect(assertDeleteReview('/repo', 'unapproved_agent')).rejects.toThrow('not in the approved review');
      noteDeleteReviewEffect();
      return { ok: true };
    });

    const { body } = await callDeleteAgents(args);

    expect(body.status).toBe('refused');
    expect((body.items as unknown[])[0]).toMatchObject({ status: 'refused', reason: 'This target was not in the approved review.' });
  });

  it('holds later items to the Dispatcher session that started the batch', async () => {
    env.durableByProject.set('/repo', [makeAgent({ id: 'a1', name: 'A1' }), makeAgent({ id: 'a2', name: 'A2' })]);
    const args = { items: [makeItem({ agent: 'a1' }), makeItem({ agent: 'a2' })] };
    await approve(args);
    const removed: string[] = [];
    env.deleteAgent.mockImplementation(async (_project: string, id: string) => {
      noteDeleteReviewEffect();
      removed.push(id);
      env.registryGet.mockReturnValue({ ...session });
      return { ok: true };
    });

    const { body } = await callDeleteAgents(args);

    expect(removed).toEqual(['a1']);
    expect(body.status).toBe('partial');
    expect((body.items as unknown[])[1]).toMatchObject({ status: 'refused', reason: 'The originating Dispatcher is no longer active.' });
  });
});
