import * as path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import type { DurableAgentConfig } from '../../../../shared/types';
import type { ChatEvent } from '../../../../shared/chat';
import type { McpToolResult } from '../types';
import { execFile } from 'child_process';
import { getGitInfo, readWorkTreeBranch } from '../../git-service';

const satellites = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../annex-client', () => ({ getSatellites: () => satellites }));
const remoteRead = vi.hoisted(() => ({ caller: undefined as undefined | { agentId: string; machineId: string } }));
vi.mock('../../annex-agent-calls', () => ({ isNetworkComputer: (id: string) => id === 'member', currentRemoteCaller: () => remoteRead.caller }));

// ── Mocks: no CLI, git or disk is touched ──────────────────────────────────

// Spied so the git-count test can run the real git-service readers with no git.
vi.mock('child_process', async (original) => {
  const actual = await original<typeof import('child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const PROJECT_A = path.join(path.sep, 'tmp', 'alpha');
const PROJECT_B = path.join(path.sep, 'tmp', 'beta');
const DISPATCHER_DIR = path.join(path.sep, 'tmp', 'clubhouse', 'dispatcher');

/** Agents by project path. */
const agentsIn = new Map<string, DurableAgentConfig[]>();
/** Resolved policies by agent id; a missing id has no policy. */
const policies = new Map<string, Record<string, unknown>>();
const projects: Array<{ id: string; name: string; path: string; displayName?: string }> = [];
const running = new Set<string>();
const connections = new Map<string, { connectedAt: number; toolCount: number | null }>();
const branches = new Map<string, string>();
/** Running helpers' runtimes by id; a running id not here is an idle chat agent with no transcript. */
const runtimes = new Map<string, { kind: 'chat' | 'pty'; getState?: () => string; isRunning: () => boolean; readTranscript: ReturnType<typeof vi.fn> }>();
const savedTranscripts = new Map<string, ChatEvent[]>();
const ptyActivity = new Map<string, number>();
const dispatcherState = vi.hoisted(() => ({ enabled: true, agentId: 'dispatcher' as string | null }));
const dispatcherListeners = vi.hoisted(() => new Set<() => void>());

function findAgent(projectPath: string, id: string): DurableAgentConfig | null {
  return agentsIn.get(projectPath)?.find((a) => a.id === id) ?? null;
}

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('../../agent-config', () => ({
  listDurable: vi.fn(async (projectPath: string) => [...(agentsIn.get(projectPath) ?? [])]),
  getDurableConfig: vi.fn(async (projectPath: string, id: string) => findAgent(projectPath, id)),
  isSameProject: vi.fn(async (a: string, b: string) => path.resolve(a) === path.resolve(b)),
  onAgentConfigChanged: vi.fn(() => () => {}),
}));
vi.mock('../../agent-creation', () => ({ startDurableCreation: vi.fn() }));
vi.mock('../../helper-index', () => ({
  // A helper is in the project it is listed in; its parent is in its parentProjectPath, else there.
  listHelpersEverywhere: vi.fn(async (home: string, id: string) => {
    const result: Array<{ projectPath: string; config: DurableAgentConfig }> = [];
    for (const [projectPath, agents] of agentsIn) {
      for (const config of agents) {
        if (config.parentAgentId === id && !config.disposedAt && (config.parentProjectPath ?? projectPath) === home) result.push({ projectPath, config });
      }
    }
    return result;
  }),
  findParent: vi.fn(async () => null),
}));
vi.mock('../../project-store', () => ({ list: async () => [...projects] }));
vi.mock('../../agent-mcp-servers', () => ({}));
vi.mock('../../agent-system', () => ({
  spawnAgent: vi.fn(),
  killAgent: vi.fn(),
  isAgentRunning: (id: string) => running.has(id),
  isAgentStopping: () => false,
  waitForAgentStopped: vi.fn(),
}));
vi.mock('../../agent-runtime', () => ({
  getAgentRuntime: (id: string) => runtimes.get(id) ?? (running.has(id)
    ? { kind: 'chat', isRunning: () => true, getState: () => (id.startsWith('busy') ? 'running' : 'idle'), readTranscript: async () => ({ kind: 'chat', events: [] }) }
    : undefined),
}));
vi.mock('../../agent-runtime/chat-transcript', () => ({
  transcriptExists: (id: string) => savedTranscripts.has(id),
  readChatTranscript: vi.fn(async (id: string) => {
    if (!savedTranscripts.has(id)) throw new Error('read a transcript that does not exist');
    return savedTranscripts.get(id);
  }),
}));
/** Agent cards by agent id (#3041); an agent not here has no record. */
const cardStatuses = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('../../dispatcher/dispatcher-agent-cards-watch', () => ({
  getAgentCards: () => ({ status: async (id: string) => cardStatuses.get(id) ?? null }),
}));
vi.mock('../../pty-manager', () => ({ getLastActivity: (id: string) => ptyActivity.get(id) ?? null }));
vi.mock('../../git-service', () => ({
  getGitInfo: vi.fn(async (dir: string) => ({ hasGit: true, branch: branches.get(dir) ?? 'main', ahead: 0, behind: 0, status: [], log: [] })),
  readWorkTreeBranch: vi.fn(async (dir: string) => branches.get(dir) ?? 'main'),
  findGitCommonDir: async (dir: string) => (dir === DISPATCHER_DIR ? null : path.join(dir, '.git')),
  getDefaultBranch: async () => 'main',
}));
vi.mock('../../orchestration-policy', () => ({
  isCrossProjectAllowed: vi.fn(async () => false),
  checkHelperLimitFor: vi.fn(),
  getOrchestrationPolicy: vi.fn(async (_projectPath: string, id: string) => policies.get(id) ?? null),
  resolveOrchestrationPolicies: vi.fn(async (_projectPath: string, agents: DurableAgentConfig[]) =>
    new Map(agents.flatMap((a) => (policies.has(a.id) ? [[a.id, policies.get(a.id)]] : [])))),
  resolveHelperLaunchSettings: vi.fn(),
}));
vi.mock('../../../orchestrators', () => ({
  getProvider: (id: string) => ({ id, getCapabilities: () => ({}) }),
  getAllProviders: () => [{ id: 'claude-code' }],
}));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../bridge-server', () => ({ getAgentConnection: (id: string) => connections.get(id) ?? null }));
vi.mock('../../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => dispatcherState.enabled }));
vi.mock('../../dispatcher/dispatcher-paths', () => ({
  isDispatcherPath: (p: string) => path.resolve(p) === path.resolve(DISPATCHER_DIR),
  isDispatcherCoordinatorPath: (p: string) => path.resolve(p) === path.resolve(DISPATCHER_DIR),
  isDispatcherChatPath: () => false,
}));
vi.mock('../../dispatcher/dispatcher-service', () => ({
  isDispatcherAgentId: (id: string | null | undefined) => !!id && id === dispatcherState.agentId,
  isDispatcherChatAgentId: () => false,
  onDispatcherChanged: (listener: () => void) => {
    dispatcherListeners.add(listener);
    return () => { dispatcherListeners.delete(listener); };
  },
}));

import { setMcpCaller, setMcpCallerQuick } from '../mcp-call-gate';
import { registerDispatcherTools } from './dispatcher-tools';
import { registerHelperTools, _resetHelperToolsForTesting } from './helper-tools';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { bindingManager } from '../binding-manager';
import { onOrchestrationGateChange, setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { isDispatcherAgent, setDispatcherChatAgent, syncDispatcherGate, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import * as agentConfig from '../../agent-config';
import { readChatTranscript } from '../../agent-runtime/chat-transcript';
import { getOrchestrationPolicy, resolveOrchestrationPolicies } from '../../orchestration-policy';
import { resolveOrchestrationPolicy } from '../../../../shared/orchestration-policy';

// ── Fixtures ───────────────────────────────────────────────────────────────

const HELPER_TOOLS = ['start_helper', 'list_helpers', 'sleep_helper', 'wake_helper'];

function addAgent(projectPath: string, config: Partial<DurableAgentConfig> & { id: string }): DurableAgentConfig {
  const full: DurableAgentConfig = {
    name: config.id,
    color: 'indigo',
    createdAt: '2026-10-31T10:00:00.000Z',
    orchestrator: 'claude-code',
    ...config,
  };
  agentsIn.set(projectPath, [...(agentsIn.get(projectPath) ?? []), full]);
  return full;
}

function policy(fields: Record<string, unknown>): Record<string, unknown> {
  return { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, crossProjectHelpers: false, ...fields };
}

/** A running agent the MCP knows. */
function runAgent(id: string, projectPath: string): void {
  running.add(id);
  agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'chat' });
}

async function runDispatcher(): Promise<void> {
  addAgent(DISPATCHER_DIR, { id: 'dispatcher', name: 'Dispatcher' });
  runAgent('dispatcher', DISPATCHER_DIR);
  await syncDispatcherGate(DISPATCHER_DIR, 'dispatcher');
}

function names(agentId: string): string[] {
  return getScopedToolList(agentId).map((t) => t.name);
}

function parse(result: McpToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  cardStatuses.clear();
  for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);
  _resetForTesting();
  _resetHelperToolsForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  agentsIn.clear();
  policies.clear();
  projects.length = 0;
  running.clear();
  connections.clear();
  branches.clear();
  runtimes.clear();
  savedTranscripts.clear();
  ptyActivity.clear();
  dispatcherState.enabled = true;
  dispatcherState.agentId = 'dispatcher';
  dispatcherListeners.clear();
  projects.push({ id: 'proj_a', name: 'alpha', path: PROJECT_A }, { id: 'proj_b', name: 'beta', displayName: 'Beta', path: PROJECT_B });
  registerHelperTools();
  registerDispatcherTools();
});

// ── Gate ───────────────────────────────────────────────────────────────────

describe('dispatcher gate', () => {
  it('opens at spawn only for the Dispatcher in its own folder', async () => {
    await runDispatcher();
    expect(isDispatcherAgent('dispatcher')).toBe(true);
    expect(names('dispatcher')).toEqual(expect.arrayContaining(['list_agents', 'list_projects']));

    // The same id outside the folder, or another agent in it, gets nothing.
    await syncDispatcherGate(PROJECT_A, 'dispatcher');
    expect(isDispatcherAgent('dispatcher')).toBe(false);
    await syncDispatcherGate(DISPATCHER_DIR, 'someone-else');
    expect(isDispatcherAgent('someone-else')).toBe(false);
  });

  it('opens helper tools for the Dispatcher controller while keeping dispatcherChat strictly blocked (#4749)', async () => {
    await runDispatcher();
    const listed = names('dispatcher');
    for (const tool of HELPER_TOOLS) expect(listed, tool).toContain(tool);

    setMcpCaller('dispatcher-chat', DISPATCHER_DIR, {});
    setDispatcherChatAgent('dispatcher-chat', true);
    setOrchestrationEnabled('dispatcher-chat', true, { crossProject: true });
    const chatListed = names('dispatcher-chat');
    for (const tool of HELPER_TOOLS) expect(chatListed, `chat ${tool}`).not.toContain(tool);
    for (const tool of HELPER_TOOLS) expect((await callTool('dispatcher-chat', tool, { name: 'x', task: 'y', helper: 'x' })).isError).toBe(true);
  });

  it('orchestrators never get list_agents', async () => {
    addAgent(PROJECT_A, { id: 'orch' });
    runAgent('orch', PROJECT_A);
    setOrchestrationEnabled('orch', true, { crossProject: true });
    expect(names('orch')).not.toContain('list_agents');
    expect(names('orch')).toEqual(expect.arrayContaining([...HELPER_TOOLS, 'list_projects']));
    const refused = await callTool('orch', 'list_agents', {});
    expect(refused).toMatchObject({ isError: true, content: [{ text: 'Only the Dispatcher can use this tool.' }] });
  });

  it('closes when the Dispatcher is turned off, and refreshes the tool list', async () => {
    await runDispatcher();
    expect(names('dispatcher')).toContain('list_agents');
    const listener = vi.fn();
    const off = onOrchestrationGateChange(listener);
    dispatcherState.enabled = false;
    for (const l of dispatcherListeners) l();
    off();
    expect(listener).toHaveBeenCalledWith('dispatcher');
    expect(names('dispatcher')).not.toContain('list_agents');
  });

  it('closes when the Dispatcher is untracked', async () => {
    await runDispatcher();
    agentRegistry.untrack('dispatcher');
    expect(isDispatcherAgent('dispatcher')).toBe(false);
  });
});

// ── list_agents ─────────────────────────────────────────────────────

describe('list_agents', () => {
  it('keeps the saved branch when the live Git read reports uncertainty', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead-a', name: 'Lead A', branch: 'saved/branch' });
    policies.set('lead-a', policy({ connectToDispatcher: true }));
    vi.mocked(readWorkTreeBranch).mockImplementation(async (dir) => {
      if (dir === PROJECT_A) throw new Error('git timed out');
      return 'main';
    });
    try {
      const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
      expect(rows.find(row => row.id === 'lead-a')).toHaveProperty('branch', 'saved/branch');
    } finally {
      vi.mocked(readWorkTreeBranch).mockImplementation(async (dir) => branches.get(dir) ?? 'main');
    }
  });
  it("reads the caller's bindings once however many rows there are", async () => {
    await runDispatcher();
    const read = vi.spyOn(bindingManager, 'getBindingsForAgent').mockReturnValue(
      ['wired', 'quick', 'far@member'].map((targetId) => ({ agentId: 'dispatcher', targetId, targetKind: 'agent', label: targetId })));
    const list = async () => {
      read.mockClear();
      const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<{ id: string; connected_to_dispatcher: boolean }>;
      return { rows, reads: read.mock.calls.length };
    };
    try {
      // The tool registry reads them too, so compare against a call with one row.
      addAgent(PROJECT_A, { id: 'wired' });
      const alone = await list();
      expect(alone.rows).toHaveLength(1);
      for (const id of ['unwired', 'other']) addAgent(PROJECT_A, { id });
      runAgent('quick', PROJECT_B);
      setMcpCallerQuick('quick', PROJECT_B);
      satellites.push({ fingerprint: 'member', alias: 'member', snapshot: { agents: { project: [{ id: 'far' }, { id: 'near' }] } } });
      const many = await list();
      expect(many.rows).toHaveLength(6);
      expect(many.reads).toBe(alone.reads);
      expect(many.rows.filter((row) => row.connected_to_dispatcher).map((row) => row.id).sort()).toEqual(['far@member', 'quick', 'wired']);
    } finally { read.mockRestore(); satellites.length = 0; }
  });
  it('runs one git process per distinct folder', async () => {
    const actual = await vi.importActual<typeof import('../../git-service')>('../../git-service');
    const mocked = { info: vi.mocked(getGitInfo).getMockImplementation()!, branch: vi.mocked(readWorkTreeBranch).getMockImplementation()! };
    const realExecFile = vi.mocked(execFile).getMockImplementation()!;
    vi.mocked(getGitInfo).mockImplementation(actual.getGitInfo);
    vi.mocked(readWorkTreeBranch).mockImplementation(actual.readWorkTreeBranch);
    const gitFolders: string[] = [];
    vi.mocked(execFile).mockImplementation(((file: string, _args: string[], options: { cwd: string }, done: (error: null, stdout: string, stderr: string) => void) => {
      if (file === 'git') gitFolders.push(options.cwd);
      done(null, 'true\nfeature/x\n', '');
    }) as unknown as typeof execFile);
    try {
      await runDispatcher();
      const worktree = path.join(PROJECT_A, 'wt');
      addAgent(PROJECT_A, { id: 'one' });
      addAgent(PROJECT_A, { id: 'two' });
      addAgent(PROJECT_A, { id: 'three', worktreePath: worktree });
      addAgent(PROJECT_B, { id: 'four' });
      const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
      expect(gitFolders.sort()).toEqual([PROJECT_A, worktree, PROJECT_B].sort());
      expect(rows.map(row => [row.id, row.branch])).toEqual([['one', 'feature/x'], ['two', 'feature/x'], ['three', 'feature/x'], ['four', 'feature/x']]);
    } finally {
      vi.mocked(getGitInfo).mockImplementation(mocked.info);
      vi.mocked(readWorkTreeBranch).mockImplementation(mocked.branch);
      vi.mocked(execFile).mockImplementation(realExecFile);
    }
  });
  it('gives each agent sharing a folder its own fallback, and none outside a repository', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'kept', branch: 'saved/one' });
    addAgent(PROJECT_A, { id: 'bare' });
    addAgent(PROJECT_B, { id: 'outside', branch: 'saved/two' });
    vi.mocked(readWorkTreeBranch).mockImplementation(async (dir) => {
      if (dir === PROJECT_A) throw new Error('git failed');
      return dir === PROJECT_B ? null : 'main';
    });
    try {
      const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
      expect(rows.filter(row => row.id !== 'dispatcher').map(row => [row.id, row.branch])).toEqual([['kept', 'saved/one'], ['bare', null], ['outside', null]]);
    } finally {
      vi.mocked(readWorkTreeBranch).mockImplementation(async (dir) => branches.get(dir) ?? 'main');
    }
  });
  it('describes at most four agents at once and keeps their order', async () => {
    await runDispatcher();
    const ids = Array.from({ length: 11 }, (_, index) => `agent-${index}`);
    for (const id of ids) addAgent(PROJECT_A, { id, worktreePath: path.join(PROJECT_A, id) });
    const waiting: Array<() => void> = [];
    let running = 0;
    let most = 0;
    vi.mocked(readWorkTreeBranch).mockImplementation((dir) => new Promise((resolve) => {
      most = Math.max(most, ++running);
      waiting.push(() => { running--; resolve(path.basename(dir)); });
    }));
    try {
      let done = false;
      const call = callTool('dispatcher', 'list_agents', {}).finally(() => { done = true; });
      // Release the newest first, so rows finish out of order.
      while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        waiting.pop()?.();
      }
      const rows = (parse(await call).agents as Array<Record<string, unknown>>).filter(row => row.id !== 'dispatcher');
      expect(most).toBe(4);
      expect(rows.map(row => row.id)).toEqual(ids);
      expect(rows.map(row => row.branch)).toEqual(ids);
    } finally {
      vi.mocked(readWorkTreeBranch).mockImplementation(async (dir) => branches.get(dir) ?? 'main');
    }
  });
  it('includes a running unconnected quick agent', async () => {
    await runDispatcher();
    runAgent('quick', PROJECT_B);
    setMcpCallerQuick('quick', PROJECT_B);
    const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ id: 'quick', kind: 'quick', connected_to_dispatcher: false })]);
  });
  it('lists unconnected agents on network members, excluding other peers', async () => {
    await runDispatcher();
    satellites.push(...['member', 'outsider'].map((fingerprint) => ({ fingerprint, alias: fingerprint, snapshot: { agents: { project: [{ id: 'remote', name: 'Remote' }] } } })));
    try {
      const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<{ id: string }>;
      expect(rows.map((row) => row.id)).toEqual(['remote@member']);
      expect(rows[0]).toMatchObject({ connected_to_dispatcher: false });
    } finally { satellites.length = 0; }
  });
  it('marks another computer\'s rows with their source and age (MCP-10)', async () => {
    await runDispatcher();
    const at = Date.now() - 90_000;
    satellites.push(
      { fingerprint: 'member', alias: 'Mini', state: 'disconnected', snapshotAt: at, snapshot: { agents: { project: [{ id: 'remote', name: 'Remote', status: 'running' }] } } },
      { fingerprint: 'member', alias: 'Mini', state: 'connected', snapshot: { agents: { project: [{ id: 'old', name: 'Old' }] } } },
    );
    try {
      const body = parse(await callTool('dispatcher', 'list_agents', {})) as { agents: Array<Record<string, any>>; remote_sources: Array<Record<string, any>> };
      const cached = body.agents.find((row) => row.id === 'remote@member')!;
      expect(cached.machine).toMatchObject({ connection: 'disconnected' });
      expect(cached.snapshot).toMatchObject({ source: 'cached', as_of: new Date(at).toISOString() });
      expect(cached.snapshot.age_seconds).toBeGreaterThanOrEqual(90);
      // No receipt time kept: unknown, not zero or now.
      expect(body.agents.find((row) => row.id === 'old@member')!.snapshot).toEqual({ source: 'connected', as_of: null, age_seconds: null });
      expect(body.remote_sources).toHaveLength(2);
    } finally { satellites.length = 0; }
  });
  it('returns only this computer\'s own agents when read for another computer\'s Dispatcher (#4138)', async () => {
    await runDispatcher();
    satellites.push({ fingerprint: 'member', alias: 'Mini', snapshot: { agents: { project: [{ id: 'remote', name: 'Remote' }] } } });
    remoteRead.caller = { agentId: 'their-dispatcher', machineId: 'member' };
    try {
      const body = parse(await callTool('dispatcher', 'list_agents', {}));
      expect((body.agents as Array<{ id: string }>).map((row) => row.id)).not.toContain('remote@member');
      expect(body).not.toHaveProperty('remote_sources');
    } finally { satellites.length = 0; remoteRead.caller = undefined; }
  });
  it('omits remote_sources when no other computer contributes rows', async () => {
    await runDispatcher();
    expect(parse(await callTool('dispatcher', 'list_agents', {}))).not.toHaveProperty('remote_sources');
  });
  it('lists connected agents across projects with status, connection, branch and helpers', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead-a', name: 'Lead A' });
    addAgent(PROJECT_B, { id: 'busy-b', name: 'Lead B', worktreePath: path.join(PROJECT_B, 'wt') });
    addAgent(PROJECT_A, { id: 'h1', name: 'Helper 1', parentAgentId: 'lead-a' });
    // A helper of lead-a in the other project.
    addAgent(PROJECT_B, { id: 'h2', name: 'Helper 2', parentAgentId: 'lead-a', parentProjectPath: PROJECT_A });
    policies.set('lead-a', policy({ connectToDispatcher: true }));
    policies.set('busy-b', policy({ connectToDispatcher: true }));
    runAgent('lead-a', PROJECT_A);
    connections.set('lead-a', { connectedAt: 1, toolCount: 10 });
    runAgent('busy-b', PROJECT_B);
    runAgent('h1', PROJECT_A);
    branches.set(PROJECT_A, 'feature/a');
    branches.set(path.join(PROJECT_B, 'wt'), 'feature/b');
    cardStatuses.set('lead-a', { state: 'ready', asking: false, page: 'agents/lead-a-alpha.md', card: {}, text: 'What it\'s for: Leads alpha.' });

    const result = await callTool('dispatcher', 'list_agents', {});
    expect(result.isError).toBeFalsy();
    const all = parse(result).agents as Array<Record<string, unknown>>;
    expect(all.map((row) => row.id)).toEqual(['lead-a', 'h1', 'busy-b', 'h2']);
    expect(all.filter((row) => !['h1', 'h2'].includes(row.id as string))).toEqual([
      {
        id: 'lead-a',
        name: 'Lead A',
        project: { name: 'alpha', path: PROJECT_A },
        status: 'idle',
        orchestrates: true,
        connected_to_dispatcher: true,
        connected: true,
        branch: 'feature/a',
        helpers: {
          count: 2,
          helpers: [
            { id: 'h1', name: 'Helper 1', project: 'alpha', status: 'idle' },
            { id: 'h2', name: 'Helper 2', project: 'Beta', status: 'sleeping' },
          ],
        },
        card: { description: 'What it\'s for: Leads alpha.', page: 'agents/lead-a-alpha.md' },
      },
      {
        id: 'busy-b',
        name: 'Lead B',
        project: { name: 'Beta', path: PROJECT_B },
        status: 'running',
        orchestrates: true,
        connected_to_dispatcher: true,
        // Running, but not connected to the bridge yet.
        connected: false,
        branch: 'feature/b',
        helpers: { count: 0, helpers: [] },
        // Never answered, or not asked yet.
        card: { description: 'No description yet' },
      },
    ]);
  });

  it('a sleeping agent is listed as sleeping and not connected', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead-a' });
    policies.set('lead-a', policy({ connectToDispatcher: true }));
    // Left over from an earlier run.
    connections.set('lead-a', { connectedAt: 1, toolCount: 10 });
    const [row] = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
    expect(row).toMatchObject({ id: 'lead-a', status: 'sleeping', connected: false });
  });

  it('lists a plain agent that is connected, and says it does not orchestrate (#2578)', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'plain' });
    addAgent(PROJECT_A, { id: 'lead' });
    policies.set('plain', policy({ orchestrate: false, connectToDispatcher: true }));
    policies.set('lead', policy({ connectToDispatcher: true }));
    const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r.id, r.orchestrates])).toEqual([['plain', false], ['lead', true]]);
  });

  it('includes helpers while leaving their Dispatcher connection off (#3467)', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead', orchestration: { orchestrate: true } });
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead', orchestration: { connectToDispatcher: true } });
    // Once: only the project with agents resolves.
    vi.mocked(resolveOrchestrationPolicies).mockImplementationOnce(async (_p, agents) =>
      new Map(agents.map((a) => [a.id, resolveOrchestrationPolicy(a.orchestration, { helper: !!a.parentAgentId })])));
    const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(['lead', 'h']);
    expect(rows[1]).toMatchObject({ connected_to_dispatcher: false });
  });

  it('includes unconnected agents and leaves out disposed agents', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'opted-out' });
    addAgent(PROJECT_A, { id: 'no-field' });
    addAgent(PROJECT_A, { id: 'not-orch' });
    addAgent(PROJECT_A, { id: 'no-policy' });
    addAgent(PROJECT_B, { id: 'gone', disposedAt: '2026-10-30T10:00:00.000Z' });
    addAgent(PROJECT_B, { id: 'kept' });
    policies.set('opted-out', policy({ connectToDispatcher: false }));
    // Before #2534 the resolved policy has no connectToDispatcher: read as off.
    policies.set('no-field', policy({}));
    policies.set('not-orch', policy({ orchestrate: false, connectToDispatcher: false }));
    policies.set('gone', policy({ connectToDispatcher: true }));
    policies.set('kept', policy({ connectToDispatcher: true }));

    const body = parse(await callTool('dispatcher', 'list_agents', {}));
    expect((body.agents as Array<{ id: string }>).map((o) => o.id)).toEqual(['opted-out', 'no-field', 'not-orch', 'no-policy', 'kept']);
  });

  it('reads each project\'s agents once, and resolves its policies in one call', async () => {
    await runDispatcher();
    for (const id of ['a1', 'a2', 'a3']) {
      addAgent(PROJECT_A, { id });
      policies.set(id, policy({ connectToDispatcher: true }));
    }
    addAgent(PROJECT_B, { id: 'b1' });
    vi.mocked(agentConfig.listDurable).mockClear();
    vi.mocked(agentConfig.getDurableConfig).mockClear();
    vi.mocked(getOrchestrationPolicy).mockClear();
    vi.mocked(resolveOrchestrationPolicies).mockClear();

    const body = parse(await callTool('dispatcher', 'list_agents', {}));
    expect((body.agents as Array<{ id: string }>).map((o) => o.id)).toEqual(['a1', 'a2', 'a3', 'b1']);
    const reads = vi.mocked(agentConfig.listDurable).mock.calls.map(([p]) => p);
    expect(reads.filter((p) => p === PROJECT_A)).toHaveLength(1);
    expect(reads.filter((p) => p === PROJECT_B)).toHaveLength(1);
    expect(agentConfig.getDurableConfig).not.toHaveBeenCalled();
    expect(getOrchestrationPolicy).not.toHaveBeenCalled();
    expect(vi.mocked(resolveOrchestrationPolicies).mock.calls.map(([p]) => p).sort()).toEqual([PROJECT_A, PROJECT_B].sort());
  });

  it('never lists the Dispatcher itself (its folder is not a project)', async () => {
    await runDispatcher();
    policies.set('dispatcher', policy({ connectToDispatcher: true }));
    expect(parse(await callTool('dispatcher', 'list_agents', {})).agents).toEqual([]);
  });
});

// ── inspect_helper ─────────────────────────────────────────────────────────

describe('inspect_helper', () => {
  const NOW = Date.parse('2026-11-01T12:00:00.000Z');
  const ISO_NOW = new Date(NOW).toISOString();

  function chatEvent(text: string, ts = NOW): ChatEvent {
    return { v: 1, agentId: 'h', sessionId: 's', seq: 1, ts, type: 'agent_message', data: { messageId: 'm', text } } as unknown as ChatEvent;
  }

  /** A chat helper's runtime, mid-turn, with this transcript. */
  function chatRuntime(id: string, events: ChatEvent[]) {
    running.add(id);
    const readTranscript = vi.fn(async () => ({ kind: 'chat', events }));
    runtimes.set(id, { kind: 'chat', getState: () => 'running', isRunning: () => true, readTranscript });
    return readTranscript;
  }

  /** A terminal helper's runtime with this buffer. */
  function terminalRuntime(id: string, text: string) {
    running.add(id);
    const readTranscript = vi.fn(async () => ({ kind: 'pty', text }));
    runtimes.set(id, { kind: 'pty', isRunning: () => true, readTranscript });
    return readTranscript;
  }

  async function connectedLead(): Promise<void> {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead', name: 'Lead' });
    policies.set('lead', policy({ connectToDispatcher: true }));
  }

  const inspect = (helper: unknown, extra: Record<string, unknown> = {}, caller = 'dispatcher') =>
    callTool(caller, 'inspect_helper', { helper, ...extra });

  it('reads a chat helper: state, branch, parent and recent chat output', async () => {
    await connectedLead();
    const worktree = path.join(PROJECT_A, 'wt');
    addAgent(PROJECT_A, { id: 'h', name: 'Helper', parentAgentId: 'lead', worktreePath: worktree });
    branches.set(worktree, 'feature/h');
    chatRuntime('h', [chatEvent('Tests are green.')]);

    const body = parse(await inspect('h'));
    expect(body).toMatchObject({
      helperId: 'h',
      name: 'Helper',
      project: 'alpha',
      status: 'running',
      branch: 'feature/h',
      lastActivity: ISO_NOW,
      parent: { id: 'lead', name: 'Lead', project: 'alpha' },
      runtime: 'chat',
      output: 'Tests are green.',
      outputSource: 'live',
    });
    expect(body).not.toHaveProperty('activityAt');
  });

  it('reads a terminal helper: running, recent buffer without control sequences, terminal activity', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    const read = terminalRuntime('h', '\x1b[32mok\x1b[0m line\r\n\x1b]0;title\x1b\\next\x07');
    ptyActivity.set('h', NOW);

    const body = parse(await inspect('h', { lines: 10 }));
    expect(body).toMatchObject({ status: 'running', runtime: 'terminal', output: 'ok line\nnext', outputSource: 'live', lastActivity: ISO_NOW });
    expect(read).toHaveBeenCalledWith({ tail: 10 });
  });

  it.each([
    ['chat', chatRuntime],
    ['terminal', terminalRuntime],
  ] as const)('covers a %s helper in another project', async (_kind, start) => {
    await connectedLead();
    addAgent(PROJECT_B, { id: 'h', parentAgentId: 'lead', parentProjectPath: PROJECT_A });
    if (start === chatRuntime) chatRuntime('h', [chatEvent('remote')]);
    else terminalRuntime('h', 'remote');
    const result = await inspect('h');
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ project: 'Beta', parent: { project: 'alpha' }, output: 'remote' });
  });

  describe.each([
    ['chat', (id: string) => chatRuntime(id, [chatEvent('secret')])],
    ['terminal', (id: string) => terminalRuntime(id, 'secret')],
  ] as const)('refuses, on a %s target', (_kind, start) => {
    const refused = (result: McpToolResult) => {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/not a helper of an agent connected to you/);
      expect(result.content[0].text).not.toContain('secret');
    };

    it('a helper whose parent is not connected', async () => {
      await connectedLead();
      addAgent(PROJECT_A, { id: 'other' });
      policies.set('other', policy({ connectToDispatcher: false }));
      addAgent(PROJECT_A, { id: 'h', parentAgentId: 'other' });
      start('h');
      refused(await inspect('h'));
    });

    it('a helper whose parent has no policy, or is disposed', async () => {
      await connectedLead();
      addAgent(PROJECT_A, { id: 'no-policy' });
      addAgent(PROJECT_A, { id: 'h', parentAgentId: 'no-policy' });
      addAgent(PROJECT_A, { id: 'gone', disposedAt: '2026-10-30T10:00:00.000Z' });
      policies.set('gone', policy({ connectToDispatcher: true }));
      addAgent(PROJECT_A, { id: 'h2', parentAgentId: 'gone' });
      start('h');
      start('h2');
      refused(await inspect('h'));
      refused(await inspect('h2'));
    });

    it('a connected agent, which is not a helper, and a plain agent', async () => {
      await connectedLead();
      addAgent(PROJECT_A, { id: 'plain' });
      start('lead');
      start('plain');
      refused(await inspect('lead'));
      refused(await inspect('plain'));
    });

    it('a disposed helper, a helper of a helper, an unknown id and a helper\'s name', async () => {
      await connectedLead();
      addAgent(PROJECT_A, { id: 'h', name: 'Named', parentAgentId: 'lead' });
      addAgent(PROJECT_A, { id: 'old', parentAgentId: 'lead', disposedAt: '2026-10-30T10:00:00.000Z' });
      addAgent(PROJECT_A, { id: 'grand', parentAgentId: 'h' });
      for (const id of ['h', 'old', 'grand']) start(id);
      refused(await inspect('old'));
      refused(await inspect('grand'));
      refused(await inspect('nobody'));
      refused(await inspect('Named'));
    });

    it('any caller but the Dispatcher, even the parent', async () => {
      await connectedLead();
      runAgent('lead', PROJECT_A);
      setOrchestrationEnabled('lead', true, { crossProject: true });
      addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
      start('h');
      expect(names('lead')).not.toContain('inspect_helper');
      expect(await inspect('h', {}, 'lead')).toMatchObject({ isError: true, content: [{ text: 'Only the Dispatcher can use this tool.' }] });
    });
  });

  it('refuses a missing helper argument', async () => {
    await connectedLead();
    expect((await callTool('dispatcher', 'inspect_helper', {})).isError).toBe(true);
  });

  it('inspects another orchestrator\'s helper read-only while controller helper tools stay scoped to its own helpers (#4749)', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    const listed = names('dispatcher');
    expect(listed).toContain('inspect_helper');
    // Controller can list its own helper tools, but cannot mutate another orchestrator's helper.
    for (const tool of [...HELPER_TOOLS]) expect(listed, tool).toContain(tool);
    const sleepOther = await callTool('dispatcher', 'sleep_helper', { helper: 'h' });
    expect(sleepOther.isError).toBe(true);
    // dispatcherChat gets none of the helper tools.
    setMcpCaller('dispatcher-chat', DISPATCHER_DIR, {});
    setDispatcherChatAgent('dispatcher-chat', true);
    const chatListed = names('dispatcher-chat');
    for (const tool of [...HELPER_TOOLS, 'dispose_helper']) expect(chatListed, `chat ${tool}`).not.toContain(tool);
  });

  it('bounds the output: lines clamped, and a long tail cut to the size limit', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    const read = terminalRuntime('h', `${'x'.repeat(40_000)}END`);

    const body = parse(await inspect('h', { lines: 100_000 }));
    expect(read).toHaveBeenLastCalledWith({ tail: 200 });
    expect((body.output as string).length).toBe(16_000);
    expect(body.output).toMatch(/END$/);
    expect(body.outputTruncated).toBe(true);

    // 0 would otherwise read the whole buffer.
    await inspect('h', { lines: 0 });
    expect(read).toHaveBeenLastCalledWith({ tail: 1 });
    await inspect('h', { lines: 2.5 });
    expect(read).toHaveBeenLastCalledWith({ tail: 2 });
    expect((await inspect('h', { lines: 'many' })).isError).toBe(true);
  });

  it('keeps only the requested lines of chat output', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    const read = chatRuntime('h', [chatEvent('one\ntwo\nthree')]);
    expect(parse(await inspect('h', { lines: 2 })).output).toBe('two\nthree');
    expect(read).toHaveBeenCalledWith({ tail: 8 });
  });

  it('a sleeping helper with saved chat history returns it, marked saved', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    savedTranscripts.set('h', [chatEvent('Finished earlier.')]);
    expect(parse(await inspect('h'))).toMatchObject({
      status: 'sleeping', runtime: 'chat', output: 'Finished earlier.', outputSource: 'saved', lastActivity: ISO_NOW,
    });
  });

  it('a sleeping helper with no history returns its state and says output is not available', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    vi.mocked(readChatTranscript).mockClear();
    const result = await inspect('h');
    expect(result.isError).toBeFalsy();
    const body = parse(result);
    expect(body).toMatchObject({ status: 'sleeping', runtime: null, output: null, outputSource: null, lastActivity: '2026-10-31T10:00:00.000Z' });
    expect(body.outputNote).toMatch(/not available/);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('keeps a newer saved time, and reports a live helper with no output yet', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead', lastSleep: { at: '2026-11-01T13:00:00.000Z' } as DurableAgentConfig['lastSleep'] });
    terminalRuntime('h', '');
    ptyActivity.set('h', NOW);
    expect(parse(await inspect('h'))).toMatchObject({ lastActivity: '2026-11-01T13:00:00.000Z', output: null, outputNote: 'No output yet.', outputSource: 'live' });
  });

  it('still returns the state when the output can\'t be read', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead' });
    const read = chatRuntime('h', []);
    read.mockRejectedValueOnce(new Error('disk full'));
    const result = await inspect('h');
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ status: 'running', output: null, outputNote: 'Could not read its output: disk full' });
  });

  it('points a helper that never got its task at its parent, not at wake_helper', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', parentAgentId: 'lead', pendingTask: 'do it' } as Partial<DurableAgentConfig> & { id: string });
    const body = parse(await inspect('h'));
    expect(body.taskPending).toBe(true);
    expect(body.note).toMatch(/Ask its parent/);
    expect(body.note).not.toMatch(/wake_helper/);
  });

  it('a project that can\'t be read doesn\'t hide a helper in the next', async () => {
    await runDispatcher();
    addAgent(PROJECT_B, { id: 'lead' });
    policies.set('lead', policy({ connectToDispatcher: true }));
    addAgent(PROJECT_B, { id: 'h', parentAgentId: 'lead' });
    vi.mocked(agentConfig.listDurable).mockRejectedValueOnce(new Error('unreadable'));
    expect((await inspect('h')).isError).toBeFalsy();
  });

  it('exposes bounded, scrubbed pendingQuestions and question text when a helper is waiting_input (#4751)', async () => {
    await connectedLead();
    addAgent(PROJECT_A, { id: 'h', name: 'Helper', parentAgentId: 'lead' });
    const secret = 'ghp_1234567890abcdefghijklmnop';
    const questionEvent = {
      v: 2, agentId: 'h', sessionId: 's1', seq: 1, ts: NOW, type: 'question',
      data: {
        requestId: 'req-h1',
        questions: [{
          id: 'Which mode?',
          header: 'Mode',
          prompt: `Which mode for ${secret}?`,
          options: [{ id: 'fast', label: 'Fast', description: 'Skip slow checks' }, { id: 'full', label: 'Full' }],
          multiSelect: false,
          allowFreeText: true,
        }],
      },
    } as unknown as ChatEvent;
    let state: 'waiting_input' | 'running' = 'waiting_input';
    let events: ChatEvent[] = [questionEvent];
    running.add('h');
    runtimes.set('h', {
      kind: 'chat',
      getState: () => state,
      isRunning: () => true,
      readTranscript: vi.fn(async () => ({ kind: 'chat', events })),
    });

    const waiting = parse(await inspect('h'));
    expect(waiting.status).toBe('waiting_input');
    expect(waiting.output).toContain('1. Mode. Which mode for');
    expect(waiting.output).toContain('Options: "Fast" (Skip slow checks); "Full"');
    expect(waiting.output).not.toContain(secret);
    expect(waiting.pendingPermissions).toEqual([]);
    expect(waiting.pendingQuestions).toHaveLength(1);
    expect(JSON.stringify(waiting.pendingQuestions)).not.toContain(secret);
    expect(JSON.stringify(waiting.pendingQuestions)).not.toContain('req-h1');

    // Once resolved, pendingQuestions clears and resolved answer appears in output.
    state = 'running';
    events = [
      questionEvent,
      { v: 2, agentId: 'h', sessionId: 's1', seq: 2, ts: NOW + 1000, type: 'question_resolved', data: { requestId: 'req-h1', answers: { 'Which mode?': 'fast' } } } as unknown as ChatEvent,
    ];
    const resolved = parse(await inspect('h'));
    expect(resolved.status).toBe('running');
    expect(resolved).not.toHaveProperty('pendingQuestions');
    expect(resolved.output).toContain('[question resolved]');
    expect(resolved.output).toContain('Mode: "Fast"');
  });

  it('offers the machine argument on inspect_helper to the Dispatcher controller only (#4751)', async () => {
    await connectedLead();
    const defs = getScopedToolList('dispatcher');
    const inspectDef = defs.find((t) => t.name === 'inspect_helper')!;
    expect(Object.keys(inspectDef.inputSchema.properties as object)).toContain('machine');
  });
});

// ── list_projects for the Dispatcher ───────────────────────────────────────

describe('list_projects for the Dispatcher', () => {
  it('lists every project and marks none of them "yours"', async () => {
    await runDispatcher();
    const body = parse(await callTool('dispatcher', 'list_projects', {}));
    expect(body.projects).toEqual([
      { name: 'alpha', path: PROJECT_A, defaultBranch: 'main' },
      { name: 'Beta', path: PROJECT_B, defaultBranch: 'main' },
    ]);
  });
});


describe('list_agents cards (#3041)', () => {
  it('says when an agent is being asked for its card', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'lead-a' });
    policies.set('lead-a', policy({ connectToDispatcher: true }));
    cardStatuses.set('lead-a', { state: 'asking', asking: true, page: 'agents/lead-a-alpha.md', card: null, text: 'No description yet' });
    const [row] = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
    expect(row.card).toEqual({ description: 'No description yet', page: 'agents/lead-a-alpha.md', asking: true });
  });

  it('surfaces provider_move provenance on list_agents when present and omits it when absent (#4765)', async () => {
    await runDispatcher();
    addAgent(PROJECT_A, { id: 'plain-a' });
    addAgent(PROJECT_A, {
      id: 'moved-a',
      orchestrator: 'codex-cli',
      providerMove: {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        movedAt: '2026-12-06T02:00:00Z',
        resetsAt: '2026-12-06T05:00:00Z',
        previousModel: 'claude-opus-4-6',
        previousEffort: 'high',
        bootstrapPending: true,
      },
    });
    const rows = parse(await callTool('dispatcher', 'list_agents', {})).agents as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.id === 'plain-a')).not.toHaveProperty('provider_move');
    expect(rows.find((r) => r.id === 'moved-a')?.provider_move).toEqual({
      previous_provider: 'claude-code',
      target_provider: 'codex-cli',
      reason: 'quota_exhausted',
      moved_at: '2026-12-06T02:00:00Z',
      resets_at: '2026-12-06T05:00:00Z',
      previous_model: 'claude-opus-4-6',
      previous_effort: 'high',
      bootstrap_pending: true,
    });
  });
});
