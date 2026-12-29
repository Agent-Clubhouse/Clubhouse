import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { DurableAgentAutoSelectionResult } from '../../shared/agent-auto-routing';

const M = vi.hoisted(() => ({
  removeQueue: vi.fn(),
  durableConfig: null as DurableAgentConfig | null,
  resolveWake: vi.fn<(args: unknown) => Promise<DurableAgentAutoSelectionResult>>(),
  noteSwitch: vi.fn(),
  findParent: vi.fn<(...args: unknown[]) => Promise<{ projectPath: string; config: DurableAgentConfig } | null>>(async () => null),
  rerouteHelperWake: vi.fn<(...args: unknown[]) => Promise<{
    rerouted: boolean;
    provider?: import('../../shared/types').OrchestratorId;
    model?: string;
    effort?: string;
    cliChanged?: boolean;
    routing?: import('../../shared/helper-routing').HelperRouting;
    decisionId?: string;
  }>>(async () => ({ rerouted: false })),
  settleHelperWake: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  chatStarts: [] as Array<{ providerId: string; model?: string; effort?: string; contextWindow?: string; resume?: boolean; sessionId?: string; mission?: string }>,
  chatOutcome: 'chat' as 'chat' | 'failed',
  ptyRunning: false,
  helperSpawning: false,
  contextWindowForLaunch: vi.fn<(...args: unknown[]) => Promise<{ value: string }>>(async () => ({ value: '1m' })),
  updateDurableConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));

vi.mock('./provider-move-bootstrap', async (importOriginal) => ({
  ...await importOriginal<typeof import('./provider-move-bootstrap')>(),
  // More than one default queue chunk, still within the preserved file size.
  readPreservedQueue: async () => Array.from({ length: 10 }, (_, i) => ({
    messageId: 'q' + i, source: 'user', text: 'queued-' + i + ' ' + 'work '.repeat(180),
  })),
  removePreservedQueueMessages: M.removeQueue,
}));
vi.mock('./durable-agent-auto-routing', () => ({
  resolveDurableAgentWakeProvider: (...args: unknown[]) => M.resolveWake(args[0]),
  noteDurableAgentAutoSwitch: (...args: unknown[]) => M.noteSwitch(...args),
}));
vi.mock('./helper-index', () => ({
  findParent: (...args: unknown[]) => M.findParent(...args),
}));
vi.mock('./helper-activity', () => ({
  isHelperSpawning: () => M.helperSpawning,
}));
vi.mock('./clubhouse-mcp/tools/helper-tools', () => ({
  rerouteAutoHelperOnWake: (...args: unknown[]) => M.rerouteHelperWake(...args),
  settleAutoHelperWake: (...args: unknown[]) => M.settleHelperWake(...args),
}));

vi.mock('./config-pipeline', () => ({
  stripClubhouseHooksFromFile: vi.fn(async () => false),
  snapshotFile: vi.fn(),
  restoreForAgent: vi.fn(),
  getHooksConfigPath: vi.fn(() => null),
  restoreAll: vi.fn(),
}));
vi.mock('./pty-manager', () => ({
  spawn: vi.fn(),
  gracefulKill: vi.fn(),
  isRunning: vi.fn(() => M.ptyRunning),
  hasPendingCommand: vi.fn(() => false),
  processIdentity: vi.fn(() => undefined),
}));
vi.mock('./headless-manager', () => ({
  spawnHeadless: vi.fn(),
  kill: vi.fn(),
  isHeadless: vi.fn(() => false),
  hasPid: () => true,
}));
vi.mock('./headless-settings', () => ({ getSpawnMode: vi.fn(() => 'interactive') }));
vi.mock('./hook-server', () => ({ portEnv: vi.fn(() => ({})), waitReady: vi.fn(async () => 0) }));
vi.mock('./mcp-bridge-starter', () => ({ ensureMcpBridge: vi.fn(async () => {}) }));
vi.mock('./clubhouse-mcp/bridge-server', () => ({
  waitReady: vi.fn(async () => 12345),
  getCurrentAgentConnection: vi.fn(() => undefined),
}));
vi.mock('./context-window', () => ({ contextWindowForLaunch: (...args: unknown[]) => M.contextWindowForLaunch(...args) }));
vi.mock('./provider-profiles-removed', () => ({ removedProfileStateDirs: vi.fn(async () => []) }));
vi.mock('./agent-config', () => ({
  initializeDurableProject: vi.fn(async () => {}),
  getSessionHistory: vi.fn(async () => []),
  getDurableConfig: vi.fn(async () => M.durableConfig),
  peekCachedDurableConfig: () => M.durableConfig,
  addSessionEntry: vi.fn(async () => {}),
  updateSessionId: vi.fn(async () => {}),
  updateDurableConfig: (...args: unknown[]) => M.updateDurableConfig(...args),
}));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
  readCommandPrefix: vi.fn(async () => undefined),
  readLaunchWrapper: vi.fn(async () => undefined),
  readDefaultMcps: vi.fn(async () => []),
  readMcpConfigs: vi.fn(async () => ({})),
  readCopilotHooksConfig: vi.fn(async () => undefined),
}));
vi.mock('./free-agent-settings', () => ({
  getPermissionMode: vi.fn(() => 'auto'),
  agentAccess: vi.fn(() => 'auto'),
  accessForNewAgent: vi.fn(() => 'auto'),
}));
vi.mock('./chat-runtime-settings', () => ({
  isChatEnabled: vi.fn(() => true),
  getSettings: () => ({}),
}));
vi.mock('./agent-runtime/chat-spawn', () => ({
  tryStartChatAgent: vi.fn(async (params: { model?: string; effort?: string; contextWindow?: string; resume?: boolean; sessionId?: string; mission?: string }, provider: { id: string }) => {
    M.chatStarts.push({
      providerId: provider.id,
      model: params.model,
      effort: params.effort,
      contextWindow: params.contextWindow,
      resume: params.resume,
      ...(params.sessionId !== undefined && { sessionId: params.sessionId }),
      ...(params.mission !== undefined && { mission: params.mission }),
    });
    return M.chatOutcome;
  }),
  announceChatStartFailure: vi.fn(),
  cancelChatStart: vi.fn(),
}));
vi.mock('./agent-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-runtime')>(),
  getAgentRuntime: vi.fn(() => undefined),
  isSessionNotFound: vi.fn(() => false),
  takeChatStartFailure: vi.fn(() => undefined),
}));
vi.mock('./agent-runtime/chat-notices', () => ({
  noteNextStartNotice: vi.fn(),
}));
vi.mock('./clubhouse-mcp/mcp-call-gate', () => ({
  setMcpCaller: vi.fn(),
  setMcpCallerQuick: vi.fn(),
  setMcpCallerUnreadable: vi.fn(),
  syncOrchestrationGate: vi.fn(async () => {}),
  syncDispatcherGate: vi.fn(async () => {}),
}));
vi.mock('../orchestrators', () => {
  const mkProvider = (id: string) => ({
    id,
    displayName: id,
    conventions: { settingsFormat: 'json', mcpConfigFile: '.mcp.json' },
    checkAvailability: vi.fn(async () => ({ available: true })),
    getCapabilities: () => ({ permissions: true, headless: false, sessionHistory: true }),
    getDefaultPermissions: () => [],
    hasSession: vi.fn(async () => true),
  });
  const providers: Record<string, ReturnType<typeof mkProvider>> = {
    'claude-code': mkProvider('claude-code'),
    'codex-cli': mkProvider('codex-cli'),
  };
  return {
    getProvider: (id: string) => providers[id],
    getAllProviders: () => Object.values(providers),
    isSessionCapable: () => true,
    isHeadlessCapable: () => false,
    isHookCapable: () => false,
  };
});
vi.mock('./agent-registry', () => {
  const map = new Map<string, Record<string, unknown>>();
  return {
    agentRegistry: {
      register: (id: string, rec: Record<string, unknown>) => map.set(id, rec),
      get: (id: string) => map.get(id),
      untrack: (id: string) => map.delete(id),
      setRuntime: vi.fn(),
      setLaunchCap: vi.fn(),
      setNonce: vi.fn(),
    },
    resolveOrchestrator: vi.fn(async (_projectPath: string, requested?: string) => {
      const id = requested || 'claude-code';
      return {
        id,
        displayName: id,
        conventions: { settingsFormat: 'json', mcpConfigFile: '.mcp.json' },
        checkAvailability: vi.fn(async () => ({ available: true })),
        getCapabilities: () => ({ permissions: true, headless: false, sessionHistory: true }),
        getDefaultPermissions: (): string[] => [],
        hasSession: vi.fn(async () => true),
      };
    }),
    readProjectOrchestrator: vi.fn(async () => 'claude-code'),
    getAgentProjectPath: vi.fn(),
    getAgentOrchestrator: vi.fn(),
    getAgentNonce: vi.fn(),
    untrackAgent: vi.fn((id: string) => map.delete(id)),
  };
});

import { spawnAgent, withAutoWakeReroute } from './agent-system';

describe('durable agent fresh-session Auto wake integration (#4766)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    M.chatStarts = [];
    M.chatOutcome = 'chat';
    M.ptyRunning = false;
    M.helperSpawning = false;
    M.findParent.mockResolvedValue(null);
    M.rerouteHelperWake.mockResolvedValue({ rerouted: false });
    M.settleHelperWake.mockResolvedValue(undefined);
    M.durableConfig = {
      id: 'agent-1',
      name: 'Lead',
      color: 'indigo',
      createdAt: '2026-01-01T00:00:00.000Z',
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: '1m',
      autoRouting: {
        enabled: true,
        providerOrder: ['claude-code', 'codex-cli'],
        level: 'hard',
      },
    };
  });

  it('shares one pending Auto handoff across simultaneous app wakes even for a different target CLI (#6790)', async () => {
    const move = {
      previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'auto_failover:current_quota_exhausted',
      movedAt: '2026-12-06T02:00:00Z', bootstrapPending: true,
    };
    M.durableConfig!.providerMove = move;
    const wake = () => spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'claude-code', resume: true, sessionId: 'old',
    });
    await Promise.all([wake(), wake()]);
    expect(M.chatStarts).toEqual([expect.objectContaining({
      providerId: 'claude-code', resume: false, mission: expect.stringContaining('queued-9'),
    })]);
    expect(M.removeQueue).toHaveBeenCalledExactlyOnceWith('agent-1', Array.from({ length: 10 }, (_, i) => 'q' + i), { strict: true });
    expect(M.updateDurableConfig).toHaveBeenCalledWith('/proj', 'agent-1', {
      providerMove: { ...move, bootstrapPending: false },
    });
    expect(M.resolveWake).not.toHaveBeenCalled();
  });

  it('withAutoWakeReroute applies the chosen provider/model/effort and clears stale model/effort on default/null', () => {
    const base = {
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable' as const,
      orchestrator: 'claude-code', model: 'opus', effort: 'high', resume: false,
    };

    expect(withAutoWakeReroute(base, { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', cliChanged: true })).toMatchObject({
      orchestrator: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', resume: false, sessionId: undefined,
    });

    const defaultModel = withAutoWakeReroute(base, { provider: 'antigravity-cli', model: 'default', effort: null, cliChanged: true });
    expect(defaultModel.model).toBeUndefined();
    expect(defaultModel.effort).toBeUndefined();
  });

  it('uses Auto selection on fresh wake without bleeding old model/effort/contextWindow or mutating agents.json', async () => {
    M.resolveWake.mockResolvedValue({
      action: 'switch',
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      policyVersion: 1,
      evaluations: [],
    });

    await spawnAgent({
      agentId: 'agent-1',
      projectPath: '/proj',
      cwd: '/proj',
      kind: 'durable',
      orchestrator: 'claude-code',
      model: 'opus',
      resume: false,
    });

    expect(M.resolveWake).toHaveBeenCalledTimes(1);
    expect(M.chatStarts).toEqual([{
      providerId: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      contextWindow: undefined,
      resume: false,
    }]);
    expect(M.contextWindowForLaunch).not.toHaveBeenCalled();
    expect(M.updateDurableConfig).not.toHaveBeenCalled();
    expect(M.noteSwitch).toHaveBeenCalledWith('agent-1');
  });

  it('does not record a switch cooldown if the Auto-selected start fails', async () => {
    M.chatOutcome = 'failed';
    M.resolveWake.mockResolvedValue({
      action: 'switch',
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      policyVersion: 1,
      evaluations: [],
    });

    await spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'claude-code', model: 'opus', resume: false,
    });

    expect(M.noteSwitch).not.toHaveBeenCalled();
  });

  it('is completely inert when autoRouting is off, on resume, for helpers, or during pending providerMove bootstrap', async () => {
    // 1. Off by default
    M.durableConfig = { ...M.durableConfig!, autoRouting: undefined };
    await spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'claude-code', model: 'opus', resume: false,
    });
    expect(M.resolveWake).not.toHaveBeenCalled();
    expect(M.chatStarts[0]).toMatchObject({ providerId: 'claude-code', model: 'opus', effort: 'high', contextWindow: '1m' });

    // 2. Resume of an existing session never switches provider
    M.durableConfig = {
      ...M.durableConfig!,
      lastSessionId: 'sess-1',
      autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' },
    };
    await spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'claude-code', model: 'opus', resume: true, sessionId: 'sess-1',
    });
    expect(M.resolveWake).not.toHaveBeenCalled();

    // 3. Helper agents (parentAgentId set) are excluded from durable Auto routing
    M.durableConfig = { ...M.durableConfig!, parentAgentId: 'lead-1' };
    await spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'claude-code', model: 'opus', resume: false,
    });
    expect(M.resolveWake).not.toHaveBeenCalled();

    // 4. Pending Dispatcher providerMove bootstrap is preserved on wake
    M.durableConfig = {
      ...M.durableConfig!,
      parentAgentId: undefined,
      providerMove: {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_stall',
        movedAt: '2026-12-05T12:00:00.000Z',
        bootstrapPending: true,
      },
      orchestrator: 'codex-cli',
    };
    await spawnAgent({
      agentId: 'agent-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'codex-cli', resume: false,
    });
    expect(M.resolveWake).not.toHaveBeenCalled();
  });
});

describe('Auto-routed helper wake re-routing in spawnAgent', () => {
  const parentConfig: DurableAgentConfig = {
    id: 'orch-1',
    name: 'Orchestrator',
    color: 'indigo',
    createdAt: '2026-12-06T00:00:00.000Z',
    orchestrator: 'claude-code',
  };
  const autoHelperConfig = (overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
    id: 'helper-1',
    name: 'Helper',
    color: 'emerald',
    createdAt: '2026-12-06T00:00:00.000Z',
    parentAgentId: 'orch-1',
    orchestrator: 'codex-cli',
    model: 'gpt-6.1-sol',
    effort: 'high',
    contextWindow: '1m',
    lastSessionId: 'codex-sess-old',
    routing: {
      mode: 'auto',
      balanced: true,
      decidedAt: '2026-12-06T00:00:00.000Z',
      policyVersion: 4,
      taskProfile: 'implementation',
      requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
      resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
      source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
      reason: 'lower_pressure',
      fallback: 'none',
      context: { status: 'none' },
    },
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    M.chatStarts = [];
    M.chatOutcome = 'chat';
    M.ptyRunning = false;
    M.helperSpawning = false;
    M.findParent.mockResolvedValue({ projectPath: '/proj', config: parentConfig });
    M.rerouteHelperWake.mockResolvedValue({ rerouted: false });
    M.settleHelperWake.mockResolvedValue(undefined);
    M.durableConfig = autoHelperConfig();
  });

  it('withAutoWakeReroute drops resume and sessionId on CLI change while keeping mission, and preserves resume on same CLI', () => {
    const base = {
      agentId: 'helper-1', projectPath: '/proj', cwd: '/proj', kind: 'durable' as const,
      orchestrator: 'codex-cli' as const, model: 'gpt-6.1-sol', effort: 'high',
      resume: true, sessionId: 'codex-sess-old', mission: 'Finish task',
    };
    const switched = withAutoWakeReroute(base, {
      provider: 'claude-code', model: 'opus', effort: 'high', cliChanged: true,
    });
    expect(switched).toMatchObject({
      orchestrator: 'claude-code', model: 'opus', effort: 'high', resume: false, mission: 'Finish task',
    });
    expect(switched.sessionId).toBeUndefined();

    const sameCli = withAutoWakeReroute(base, {
      provider: 'codex-cli', model: 'gpt-6.1-terra', effort: 'medium', cliChanged: false,
    });
    expect(sameCli).toMatchObject({
      orchestrator: 'codex-cli', model: 'gpt-6.1-terra', effort: 'medium', resume: true, sessionId: 'codex-sess-old',
    });
  });

  it('reroutes a sleeping Auto helper on direct wake, drops stale resume id, delivers mission, and settles decision', async () => {
    M.rerouteHelperWake.mockResolvedValue({
      rerouted: true,
      provider: 'claude-code',
      model: 'opus',
      effort: 'high',
      cliChanged: true,
      decisionId: 'dec-wake-1',
    });

    await spawnAgent({
      agentId: 'helper-1',
      projectPath: '/proj',
      cwd: '/proj',
      kind: 'durable',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Deliver new task on wake',
    });

    expect(M.rerouteHelperWake).toHaveBeenCalledTimes(1);
    expect(M.chatStarts).toEqual([{
      providerId: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: undefined,
      resume: false,
      mission: 'Deliver new task on wake',
    }]);
    expect(M.contextWindowForLaunch).not.toHaveBeenCalled();
    expect(M.settleHelperWake).toHaveBeenCalledWith({
      decisionId: 'dec-wake-1',
      helperId: 'helper-1',
      provider: 'claude-code',
      result: 'started',
    });
  });

  it('does not reroute non-auto helpers or launches already resolved by wake_helper/start_helper', async () => {
    M.durableConfig = autoHelperConfig({
      routing: { ...autoHelperConfig().routing!, mode: 'preset', reason: 'preset_on_cli' },
    });
    await spawnAgent({
      agentId: 'helper-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'codex-cli', model: 'gpt-6.1-sol', resume: true, sessionId: 'codex-sess-old',
    });
    expect(M.rerouteHelperWake).not.toHaveBeenCalled();
    expect(M.chatStarts[0]).toMatchObject({ providerId: 'codex-cli', resume: true, sessionId: 'codex-sess-old' });

    M.durableConfig = autoHelperConfig();
    await spawnAgent({
      agentId: 'helper-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'codex-cli', model: 'gpt-6.1-sol', resume: true, sessionId: 'codex-sess-old',
      helperRoutingResolved: true,
    });
    expect(M.rerouteHelperWake).not.toHaveBeenCalled();
  });

  it('falls back to saved choice with no wake failure if rerouting throws', async () => {
    M.rerouteHelperWake.mockRejectedValueOnce(new Error('quota service exploded'));

    await spawnAgent({
      agentId: 'helper-1',
      projectPath: '/proj',
      cwd: '/proj',
      kind: 'durable',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Keep going',
    });

    expect(M.chatStarts).toEqual([{
      providerId: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      contextWindow: '1m',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Keep going',
    }]);
  });

  it('never passes a stale resume id across CLIs even when sessionHistory is absent', async () => {
    M.durableConfig = autoHelperConfig({
      routing: undefined,
      orchestrator: 'codex-cli',
      sessionHistory: undefined,
    });

    await spawnAgent({
      agentId: 'helper-1',
      projectPath: '/proj',
      cwd: '/proj',
      kind: 'durable',
      orchestrator: 'claude-code',
      model: 'opus',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Fresh session on claude',
    });

    expect(M.chatStarts).toEqual([{
      providerId: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: '1m',
      resume: false,
      mission: 'Fresh session on claude',
    }]);
  });

  it('preserves saved contextWindow and resume session on same-CLI reroute during a direct wake', async () => {
    M.rerouteHelperWake.mockResolvedValue({
      rerouted: true,
      provider: 'codex-cli',
      model: 'gpt-6.1-terra',
      effort: 'medium',
      cliChanged: false,
      decisionId: 'dec-same-cli-1',
    });

    await spawnAgent({
      agentId: 'helper-1',
      projectPath: '/proj',
      cwd: '/proj',
      kind: 'durable',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Same-CLI follow-up',
    });

    expect(M.contextWindowForLaunch).toHaveBeenCalledWith('/proj', 'codex-cli', 'helper-1', 'gpt-6.1-terra', '1m');
    expect(M.chatStarts).toEqual([{
      providerId: 'codex-cli',
      model: 'gpt-6.1-terra',
      effort: 'medium',
      contextWindow: '1m',
      resume: true,
      sessionId: 'codex-sess-old',
      mission: 'Same-CLI follow-up',
    }]);
  });

  it('skips Auto helper wake rerouting when the helper is already running or spawning', async () => {
    M.helperSpawning = true;
    await spawnAgent({
      agentId: 'helper-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'codex-cli', model: 'gpt-6.1-sol', resume: true, sessionId: 'codex-sess-old',
    });
    expect(M.rerouteHelperWake).not.toHaveBeenCalled();

    M.helperSpawning = false;
    M.ptyRunning = true;
    await spawnAgent({
      agentId: 'helper-1', projectPath: '/proj', cwd: '/proj', kind: 'durable',
      orchestrator: 'codex-cli', model: 'gpt-6.1-sol', resume: true, sessionId: 'codex-sess-old',
    });
    expect(M.rerouteHelperWake).not.toHaveBeenCalled();
  });
});
