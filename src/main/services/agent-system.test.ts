import { captureRemoteManagementAuthority, RemoteManagementAuthorityError, withRemoteManagementAuthority } from './remote-management-authority';
import { sessionCaptureOutcome, noteSessionCaptureOutcome, sessionCaptureFor, trackSessionCapture, whenSessionCapturesSettled } from './session-capture-barrier';
import { beginProviderAttempt, getProviderRecovery, noteProviderRecovery } from './provider-recovery';
import { managedProviderPlatformCapability } from './managed-provider-platform';
import { federationTurnInputs, startFederationTurnTracking, withFederationInput } from './dispatcher-federation-context';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { _setLocalWorkStoreForTesting, createLocalWorkStore } from './dispatcher-federation-local-work';
import { app } from 'electron';
import { getProvider, type OrchestratorConventions, type OrchestratorProvider } from '../orchestrators';
import type { AgentRuntimeMode, ChatRuntimeSettings } from '../../shared/chat';
import * as chatRuntimeSettings from './chat-runtime-settings';
import { installationDelivery, type InstallationLaunch } from './mcp-installations/launch-plan';
import { CHAT_DRIVER_PREFERENCE_CASES, RUNTIME_PREFERENCE_CASES, type RuntimePreferenceCase } from './dispatcher/__fixtures__/runtime-preference-cases';
import { ATTR } from '../../shared/telemetry/attributes';
import { IPC } from '../../shared/ipc-channels';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import type { TelemetryRuntime } from '../telemetry/types';
import type { FreeAgentPermissionMode } from '../../shared/types';
import { mcpCallAccess } from './clubhouse-mcp/mcp-call-gate';
import { launchAccessFor, providerAccessLevel, resolveHelperAccess, type AgentLaunchAccess } from '../../shared/orchestration-policy';

// Mock config-pipeline
const mockSnapshotFile = vi.fn();
const mockRestoreForAgent = vi.fn();
const mockGetHooksConfigPath = vi.fn(() => '/project/.claude/settings.local.json');
const mockStripClubhouseHooksFromFile = vi.fn(async () => false);
vi.mock('./config-pipeline', () => ({
  stripClubhouseHooksFromFile: (...args: unknown[]) => mockStripClubhouseHooksFromFile(...args),
  snapshotFile: (...args: unknown[]) => mockSnapshotFile(...args),
  restoreForAgent: (...args: unknown[]) => mockRestoreForAgent(...args),
  getHooksConfigPath: (...args: unknown[]) => mockGetHooksConfigPath(...args),
  restoreAll: vi.fn(),
}));

// Mock pty-manager
const mockPtySpawn = vi.fn();
const mockPtyGracefulKill = vi.fn();
const mockPtyIsRunning = vi.fn(() => false);
const mockPtyHasPendingCommand = vi.fn((_agentId?: string) => false);
const mockPtyProcessIdentity = vi.fn((): string | undefined => undefined);
vi.mock('./pty-manager', () => ({
  spawn: (...args: unknown[]) => mockPtySpawn(...args),
  gracefulKill: (...args: unknown[]) => mockPtyGracefulKill(...args),
  isRunning: (...args: unknown[]) => mockPtyIsRunning(...args),
  hasPendingCommand: (...args: unknown[]) => mockPtyHasPendingCommand(...(args as [string?])),
  processIdentity: (...args: unknown[]) => mockPtyProcessIdentity(...args),
}));

// Only the tests that run the real pty-manager get this far down (#4354).
const mockNodePtySpawn = vi.hoisted(() => vi.fn());
vi.mock('node-pty', () => ({ spawn: (...args: unknown[]) => mockNodePtySpawn(...args) }));

// The real shell module, except that a test can hold a start on the environment load (#1638).
const mockWaitForShellEnvironment = vi.hoisted(() => vi.fn());
vi.mock('../util/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('../util/shell')>(),
  waitForShellEnvironment: () => mockWaitForShellEnvironment(),
}));

// Mock headless-manager
const mockHeadlessSpawn = vi.fn();
const mockHeadlessKill = vi.fn();
const mockIsHeadless = vi.fn(() => false);
vi.mock('./headless-manager', () => ({
  spawnHeadless: (...args: unknown[]) => mockHeadlessSpawn(...args),
  kill: (...args: unknown[]) => mockHeadlessKill(...args),
  isHeadless: (...args: unknown[]) => mockIsHeadless(...args),
  hasPid: () => true,
}));

// Mock headless-settings
const mockGetSpawnMode = vi.fn(() => 'interactive' as const);
vi.mock('./headless-settings', () => ({
  getSpawnMode: (...args: unknown[]) => mockGetSpawnMode(...args),
}));

// Mock hook-server
vi.mock('./hook-server', () => ({
  portEnv: vi.fn(() => ({ CLUBHOUSE_HOOK_PORT: '9999' })),
  waitReady: vi.fn(() => Promise.resolve(12345)),
}));

// The Clubhouse MCP always runs: every spawn asks for the bridge.
const mockEnsureMcpBridge = vi.fn();
vi.mock('./mcp-bridge-starter', () => ({
  ensureMcpBridge: (...args: unknown[]) => mockEnsureMcpBridge(...args),
}));

// The real gate, watched, so a test can see what it held when a nonce was set.
const { mockSetMcpCaller } = vi.hoisted(() => ({ mockSetMcpCaller: vi.fn() }));
vi.mock('./clubhouse-mcp/mcp-call-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./clubhouse-mcp/mcp-call-gate')>();
  return {
    ...actual,
    setMcpCaller: (...args: Parameters<typeof actual.setMcpCaller>) => { mockSetMcpCaller('config', ...args); actual.setMcpCaller(...args); },
    setMcpCallerQuick: (...args: Parameters<typeof actual.setMcpCallerQuick>) => { mockSetMcpCaller('quick', ...args); actual.setMcpCallerQuick(...args); },
    setMcpCallerUnreadable: (...args: Parameters<typeof actual.setMcpCallerUnreadable>) => { mockSetMcpCaller('unreadable', ...args); actual.setMcpCallerUnreadable(...args); },
  };
});

// Mock agent-config
const mockGetDurableConfig = vi.fn(() => null);
const mockAddSessionEntry = vi.fn();
const mockUpdateSessionId = vi.fn(async () => {});
const mockGetSessionHistory = vi.fn(async (): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>> => []);
const mockRemoveSessionEntries = vi.fn(async () => {});
const mockContextWindowForLaunch = vi.fn();
vi.mock('./context-window', () => ({
  contextWindowForLaunch: (...args: unknown[]) => mockContextWindowForLaunch(...args),
}));

// Saved provider profiles' old state folders (#2749): none unless a test says so.
const mockRemovedProfileStateDirs = vi.fn(async (_providerId: string): Promise<string[]> => []);
vi.mock('./provider-profiles-removed', () => ({ removedProfileStateDirs: (id: string) => mockRemovedProfileStateDirs(id) }));

vi.mock('./agent-config', () => ({
  initializeDurableProject: vi.fn(async () => {}),
  getSessionHistory: (...args: unknown[]) => mockGetSessionHistory(...(args as [])),
  removeSessionEntries: (...args: unknown[]) => mockRemoveSessionEntries(...(args as [])),
  getDurableConfig: (...args: unknown[]) => mockGetDurableConfig(...args),
  peekCachedDurableConfig: () => mockGetDurableConfig(),
  addSessionEntry: (...args: unknown[]) => mockAddSessionEntry(...args),
  updateSessionId: (...args: unknown[]) => mockUpdateSessionId(...args),
  updateDurableConfig: (...args: unknown[]) => mockUpdateDurableConfig(...args),
}));
const mockUpdateDurableConfig = vi.fn(async () => {});

// One folder stands for the Dispatcher's (#3185), another for its chat's (#3578).
vi.mock('./dispatcher/dispatcher-paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher/dispatcher-paths')>(),
  isDispatcherPath: (p: string | undefined | null) => p === '/dispatcher-folder' || p === '/dispatcher-chat-folder',
  isDispatcherCoordinatorPath: (p: string | undefined | null) => p === '/dispatcher-folder',
  isDispatcherChatPath: (p: string | undefined | null) => p === '/dispatcher-chat-folder',
}));
// 'dispatcher-id' is the controller's id and 'dispatcher-chat-id' is the chat's id (#3578, #5929); the gate asks the service.
vi.mock('./dispatcher/dispatcher-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher/dispatcher-service')>(),
  isDispatcherAgentId: (id: string | undefined | null) => id === 'dispatcher-id',
  isDispatcherChatAgentId: (id: string | undefined | null) => id === 'dispatcher-chat-id',
}));
// The Dispatcher is off as saved unless a test turns it on, so its durable starts are refused.
const dispatcherOn = vi.hoisted(() => ({ value: false }));
vi.mock('./dispatcher/dispatcher-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dispatcher/dispatcher-settings')>();
  return { ...actual, dispatcherEnablement: () => (dispatcherOn.value ? { ...actual.dispatcherEnablement(), enabled: true } : actual.dispatcherEnablement()) };
});

// Chat start runs for real unless a test stands in for it (to fail a chat resume).
const { mockTryStartChatAgent, mockCancelChatStart } = vi.hoisted(() => ({ mockTryStartChatAgent: vi.fn(), mockCancelChatStart: vi.fn() }));
vi.mock('./agent-runtime/chat-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-runtime/chat-spawn')>();
  mockTryStartChatAgent.mockImplementation(actual.tryStartChatAgent);
  mockCancelChatStart.mockImplementation(actual.cancelChatStart);
  return {
    ...actual,
    tryStartChatAgent: (...args: Parameters<typeof actual.tryStartChatAgent>) => mockTryStartChatAgent(...args),
    cancelChatStart: (...args: Parameters<typeof actual.cancelChatStart>) => mockCancelChatStart(...args),
  };
});

const mockCleanupStaleJsonInTomlConfigs = vi.fn();
const mockStripLegacyClubhouseBridgeToml = vi.fn(async () => false);
const mockDeliverForSpawn = vi.fn(async () => {});
const mockManagedProviderStartGuard = vi.hoisted(() => vi.fn(async () => () => {}));
vi.mock('./managed-provider-transition', async (original) => ({ ...await original<typeof import('./managed-provider-transition')>(), managedProviderStartGuard: mockManagedProviderStartGuard }));
const mockQuickLaunchFor = vi.fn();
vi.mock('./managed-agents', () => ({
  deliverForSpawn: (...args: unknown[]) => mockDeliverForSpawn(...(args as [])),
  quickLaunchFor: (...args: unknown[]) => mockQuickLaunchFor(...args),
}));
// The automatic switch to managed (D59): null starts the agent as it is. auto-migrate.test covers the switch.
const mockMigrateAtSpawn = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
vi.mock('./managed-agents/auto-migrate', () => ({
  migrateAtSpawn: (...args: unknown[]) => mockMigrateAtSpawn(...args),
}));

vi.mock('./agent-mcp-servers', () => ({
  resolveProjectMcpServers: vi.fn(async () => ({})),
}));
vi.mock('./toml-config-cleanup', () => ({
  cleanupStaleJsonInTomlConfigs: (...args: unknown[]) => mockCleanupStaleJsonInTomlConfigs(...args),
  stripLegacyClubhouseBridgeToml: (...args: unknown[]) => mockStripLegacyClubhouseBridgeToml(...args),
}));

// Mock agent-settings-service
const mockReadProjectAgentDefaults = vi.fn(() => ({}));
const mockReadLaunchWrapper = vi.fn(() => undefined);
const mockReadDefaultMcps = vi.fn(() => []);
const mockReadMcpConfigs = vi.fn(() => ({}));
vi.mock('./agent-settings-service', () => ({
  UnsupportedPermissionRulesError: class UnsupportedPermissionRulesError extends Error {},
  readProjectAgentDefaults: (...args: unknown[]) => mockReadProjectAgentDefaults(...args),
  readLaunchWrapper: (...args: unknown[]) => mockReadLaunchWrapper(...args),
  readDefaultMcps: (...args: unknown[]) => mockReadDefaultMcps(...args),
  readMcpConfigs: (...args: unknown[]) => mockReadMcpConfigs(...args),
}));

// Mock log-service
const mockAppLog = vi.fn();
vi.mock('./log-service', () => ({
  appLog: (...args: unknown[]) => mockAppLog(...args),
}));

// Mock orchestrators/shared so we can control wrapper validation outcomes
const mockApplyLaunchWrapper = vi.fn(
  (_cfg: unknown, _id: string, binary: string, args: string[], _mcpIds?: string[], _mcpConfigs?: unknown) => ({ binary: '/wrapped/bin', args: ['--wrap', ...args] }),
);
const mockValidateWrapperConfig = vi.fn(() => ({ ok: true as const }));
vi.mock('../orchestrators/shared', () => ({
  applyLaunchWrapper: (...args: unknown[]) => mockApplyLaunchWrapper(...args),
  validateWrapperConfig: (...args: unknown[]) => mockValidateWrapperConfig(...(args as [unknown, string, { isPluginEnabled: (id: string) => boolean }])),
}));

// Mock ipc-broadcast — track AGENT_AWOKE/AGENT_WAKING/etc. broadcasts so tests
// can verify the renderer signal path that flips agent cards from sleeping to
// running.  Without this signal the MCP wake path leaves cards stuck in the
// sleeping mascot view even though the PTY started in main.
const mockBroadcastToAllWindows = vi.fn();
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
  setChannelPolicy: vi.fn(),
  clearChannelPolicy: vi.fn(),
  clearAllPolicies: vi.fn(),
  flushAllPending: vi.fn(),
  pendingCount: vi.fn(() => 0),
}));

// Mock fs/promises for readProjectOrchestrator
const mockReadFile = vi.fn(() => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
const mockWriteFile = vi.fn(async (_file: unknown, _content: unknown, _encoding?: unknown) => {});
const mockRename = vi.fn(async (_from: unknown, _to: unknown) => {});
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    // The real pty-manager's cwd check.
    realpath: async (p: string) => p,
    stat: async () => ({ isDirectory: () => true }),
    readFile: (...args: unknown[]) => mockReadFile(...args),
    writeFile: (...args: Parameters<typeof mockWriteFile>) => mockWriteFile(...args),
    rename: (...args: Parameters<typeof mockRename>) => mockRename(...args),
  });
});

// The project list, where "Agents run on" is saved (#2975).
const mockPeekProjects = vi.fn(async (): Promise<Array<{ path: string; orchestrator?: string }>> => []);
vi.mock('./project-store', () => ({
  peekProjects: () => mockPeekProjects(),
}));

// Mock the orchestrator registry
const mockClaudeConventions: OrchestratorConventions = {
  configDir: '.claude',
  localInstructionsFile: 'CLAUDE.md',
  legacyInstructionsFile: 'CLAUDE.md',
  mcpConfigFile: '.mcp.json',
  skillsDir: 'skills',
  agentTemplatesDir: 'agents',
  localSettingsFile: 'settings.local.json',
};

const mockProvider = {
  id: 'claude-code',
  displayName: 'Claude Code',
  shortName: 'CC',
  checkAvailability: vi.fn(() => Promise.resolve({ available: true })),
  buildSpawnCommand: vi.fn(() => Promise.resolve({ binary: '/usr/local/bin/claude', args: ['--model', 'opus'] })),
  getExitCommand: vi.fn(() => '/exit\r'),
  writeHooksConfig: vi.fn(() => Promise.resolve()),
  parseHookEvent: vi.fn(),
  readInstructions: vi.fn(() => ''),
  writeInstructions: vi.fn(),
  conventions: mockClaudeConventions,
  getModelOptions: vi.fn(() => []),
  getDefaultPermissions: vi.fn((kind: string) => kind === 'quick' ? ['Read', 'Write'] : []),
  toolVerb: vi.fn(),
  getCapabilities: vi.fn(() => ({
    headless: true, structuredOutput: true, hooks: true,
    sessionResume: true, permissions: true,
  })),
};

const mockCodexConventions: OrchestratorConventions = {
  configDir: '.codex',
  localInstructionsFile: 'AGENTS.md',
  legacyInstructionsFile: 'AGENTS.md',
  mcpConfigFile: '.codex/config.toml',
  skillsDir: 'skills',
  agentTemplatesDir: 'agents',
  localSettingsFile: 'config.toml',
  settingsFormat: 'toml',
};

const mockCodexProvider = {
  ...mockProvider,
  id: 'codex-cli',
  displayName: 'Codex CLI',
  shortName: 'CX',
  getExitCommand: vi.fn(() => '/quit\r'),
  conventions: mockCodexConventions,
  getCapabilities: vi.fn(() => ({
    headless: true, structuredOutput: false, hooks: false,
    sessionResume: true, permissions: true,
  })),
  // Codex passes its mission as a bare trailing positional argument, so
  // buildSpawnCommand puts it in trailingArgs (see SpawnCommandResult) and
  // buildMcpArgs must be spliced in ahead of it, never appended after.
  buildMcpArgs: vi.fn(() => ['-c', 'mcp_servers.clubhouse.command=node']),
};

const mockCopilotProvider = {
  ...mockProvider,
  id: 'copilot-cli',
  displayName: 'GitHub Copilot CLI',
  shortName: 'GH',
  getCapabilities: vi.fn(() => ({
    headless: false, structuredOutput: false, hooks: false,
    sessionResume: false, permissions: true,
  })),
};

// Mocks for the MCP bridge/injection path exercised when mcpPort > 0.
// Default to the real module's "not started" rejection so existing tests
// (which don't care about MCP injection) keep seeing mcpPort stay 0.
const mockMcpWaitReady = vi.fn(() => Promise.reject(new Error('MCP bridge server not started')));
vi.mock('./clubhouse-mcp/bridge-server', () => ({
  waitReady: (...args: unknown[]) => mockMcpWaitReady(...args),
  NONCE_HEADER: 'X-Clubhouse-Nonce',
  agentEndpointUrl: (port: number, agentId: string) => `http://127.0.0.1:${port}/mcp/${agentId}`,
}));

const mockInjectClubhouseMcp = vi.fn(() => Promise.resolve());
const mockBuildClubhouseMcpDef = vi.fn((port: number) => ({
  command: 'node',
  args: ['bridge.js'],
  env: { CLUBHOUSE_MCP_PORT: String(port) },
}));
vi.mock('./clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: (...args: unknown[]) => mockInjectClubhouseMcp(...args),
  buildClubhouseMcpDef: (...args: unknown[]) => mockBuildClubhouseMcpDef(...args),
  CLUBHOUSE_NONCE_ENV: 'CLUBHOUSE_HOOK_NONCE',
}));

vi.mock('../orchestrators', () => ({
  getProvider: vi.fn((id: string) => {
    if (id === 'claude-code') return mockProvider;
    if (id === 'codex-cli') return mockCodexProvider;
    if (id === 'copilot-cli') return mockCopilotProvider;
    return undefined;
  }),
  getAllProviders: vi.fn(() => [mockProvider, mockCodexProvider]),
  isHookCapable: vi.fn((p: any) => p.getCapabilities().hooks && typeof p.writeHooksConfig === 'function'),
  isHeadlessCapable: vi.fn((p: any) => p.getCapabilities().headless && typeof p.buildHeadlessCommand === 'function'),
  isSessionCapable: vi.fn((p: any) => p.getCapabilities().sessionResume && typeof p.listSessions === 'function'),
  isAgentFileCapable: vi.fn((p: any) => typeof p.buildAgentFileArgs === 'function'),
}));

// Per-orchestrator hook server gating. Defaults to enabled so existing
// injection assertions hold; individual tests override it to exercise the gate.
const mockIsHookServerEnabled = vi.fn(() => true);
const mockAntigravityHeldOff = vi.fn(() => false);
vi.mock('./orchestrator-settings', () => ({
  isHookServerEnabled: (...args: unknown[]) => mockIsHookServerEnabled(...(args as [])),
  isAntigravityHeldOff: () => mockAntigravityHeldOff(),
}));

// The project's free-agent permission mode: skip-all, the shipped default.
const mockGetPermissionMode = vi.fn((): FreeAgentPermissionMode => 'skip-all');
vi.mock('./free-agent-settings', () => ({
  getPermissionMode: (...args: unknown[]) => mockGetPermissionMode(...(args as [])),
}));

// A helper's ceiling: the real ranking against `orchestratorLive` (undefined
// when the orchestrator isn't running), as resolveHelperLaunchSettings does.
let orchestratorLive: AgentLaunchAccess | undefined;
const mockResolveHelperLaunchSettings = vi.fn(
  async (_projectPath: string, _orchestratorId: string, options: { helperProvider?: string } = {}) =>
    resolveHelperAccess(orchestratorLive, 'same', options.helperProvider),
);
// A helper's parent, in parentProjectPath when set (#2513), else the helper's project.
const mockFindParent = vi.fn(
  async (helperPath: string, helper: { parentAgentId?: string; parentProjectPath?: string }) =>
    helper.parentAgentId ? { projectPath: helper.parentProjectPath || helperPath, config: { id: helper.parentAgentId } } : null,
);
vi.mock('./helper-index', () => ({
  findParent: (...args: Parameters<typeof mockFindParent>) => mockFindParent(...args),
}));
vi.mock('./orchestration-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orchestration-policy')>()),
  resolveHelperLaunchSettings: (...args: Parameters<typeof mockResolveHelperLaunchSettings>) => mockResolveHelperLaunchSettings(...args),
}));

import {
  resolveOrchestrator,
  spawnAgent,
  killAgent,
  checkAvailability,
  getAvailableOrchestrators,
  getAgentProjectPath,
  getAgentOrchestrator,
  getAgentNonce,
  untrackAgent,
  isHeadlessAgent,
  isAgentRunning,
  getRunningAgentIds,
  expandHome,
  listSessions,
  RESUME_BLOCKED_NOTICE,
  spawnAccess,
  withDispatcherStartModel,
} from './agent-system';
import * as os from 'os';
import { broadcastAgentExit } from './agent-exit-broadcast';
import { agentRegistry } from './agent-registry';
import { onAgentInputReady } from './agent-input-ready';
import { createGroupWakeRegistrationFence } from './group-wake-registration';
import { resolveProjectMcpServers } from './agent-mcp-servers';
import { onAppEvent, publishAppEvent, resetAppEventBus, type AppEvent } from './app-event-bus';
import { lastSleepReason, noteLastSleepReason } from './agent-runtime/last-sleep-reason';
import { beginQuickAgentRun, clearQuickAgentRuns, knownQuickAgents, noteQuickAgentTurn, quickAgentExitOutcome, quickRuntimeDisplay, quickRuntimeIsCurrent, type QuickAgentRun } from './quick-agent-events';

/** Give a mock provider the SessionCapable surface, with the real CLIs' "resume <uuid>" pattern. */
function sessionCapable(provider: Record<string, unknown>): void {
  provider.listSessions = vi.fn(async () => []);
  provider.readSessionTranscript = vi.fn(async () => null);
  provider.extractSessionId = vi.fn((buffer: string) => buffer.match(/resume[:\s]+([0-9a-f-]{36})/i)?.[1] ?? null);
}

function notSessionCapable(provider: Record<string, unknown>): void {
  delete provider.listSessions;
  delete provider.readSessionTranscript;
  delete provider.extractSessionId;
  delete provider.findRunSession;
  delete provider.hasSession;
  delete provider.hasSessionForCwd;
  delete provider.hasSessionInStore;
}

describe('agent-system', () => {
  // Spawns persist local work under userData, which the app always has. The electron mock's folder
  // is never created, so a run on a fresh temp dir (CI) would fail every later save in this file.
  beforeAll(() => { mkdirSync(app.getPath('userData'), { recursive: true }); });
  beforeEach(() => {
    vi.clearAllMocks();
    mockPtyHasPendingCommand.mockReset().mockReturnValue(false);
    mockManagedProviderStartGuard.mockReset().mockResolvedValue(() => {});
    clearQuickAgentRuns();
    resetAppEventBus();
    mockPeekProjects.mockReset().mockResolvedValue([]);
    mockHeadlessSpawn.mockImplementation((agentId: string) => {
      mockIsHeadless.mockImplementation((trackedAgentId: string) => trackedAgentId === agentId);
    });
    mockHeadlessKill.mockImplementation((agentId: string) => {
      mockIsHeadless.mockImplementation((trackedAgentId: string) => trackedAgentId !== agentId);
    });
  });

  afterEach(() => {
    notSessionCapable(mockProvider);
    notSessionCapable(mockCodexProvider);
    // Clean up tracked agents
    untrackAgent('test-agent');
    untrackAgent('agent-1');
    untrackAgent('test-headless');
    mockIsHeadless.mockReturnValue(false);
  });

  describe('resolveOrchestrator', () => {
    it('uses agent-level override when provided', async () => {
      const provider = await resolveOrchestrator('/project', 'codex-cli');
      expect(provider.id).toBe('codex-cli');
    });

    it('falls back to project-level setting', async () => {
      mockPeekProjects.mockResolvedValueOnce([{ path: '/project', orchestrator: 'codex-cli' }]);
      const provider = await resolveOrchestrator('/project');
      expect(provider.id).toBe('codex-cli');
    });

    it('falls back to default (claude-code)', async () => {
      const provider = await resolveOrchestrator('/project');
      expect(provider.id).toBe('claude-code');
    });

    it('throws for unknown orchestrator', async () => {
      await expect(resolveOrchestrator('/project', 'nonexistent'))
        .rejects.toThrowError('Unknown orchestrator: nonexistent');
    });

    it('agent override takes priority over project setting', async () => {
      mockReadFile.mockResolvedValueOnce(
        JSON.stringify({ orchestrator: 'codex-cli' })
      );
      const provider = await resolveOrchestrator('/project', 'claude-code');
      expect(provider.id).toBe('claude-code');
    });
  });

  describe('spawnAgent', () => {
    it('holds a start while the shell environment is still loading (#1638)', async () => {
      let loaded!: () => void;
      mockWaitForShellEnvironment.mockReturnValueOnce(new Promise<null>((resolve) => { loaded = () => resolve(null); }));
      mockTryStartChatAgent.mockResolvedValueOnce(false);
      const start = spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      try {
        await vi.waitFor(() => expect(mockWaitForShellEnvironment).toHaveBeenCalled(), { timeout: 5000 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockProvider.checkAvailability).not.toHaveBeenCalled();
        expect(mockPtySpawn).not.toHaveBeenCalled();
      } finally {
        loaded();
        await start;
      }
      expect(mockPtySpawn).toHaveBeenCalledTimes(1);
    });

    it('forwards only a supplied main-owned first-input fence to chat startup', async () => {
      const beforeInput = vi.fn();
      mockTryStartChatAgent.mockResolvedValueOnce('terminal');
      await spawnAgent({ agentId: 'scoped-wake-input', projectPath: '/project', cwd: '/project', kind: 'durable', mission: 'scoped message', beforeInput });
      expect(mockTryStartChatAgent.mock.calls.at(-1)![0].beforeInput).toBe(beforeInput);
      mockTryStartChatAgent.mockResolvedValueOnce('terminal');
      await spawnAgent({ agentId: 'local-wake-input', projectPath: '/project', cwd: '/project', kind: 'durable', mission: 'local message' });
      expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).not.toHaveProperty('beforeInput');
    });

    it("tells chat startup a run is unattended only when its caller said so", async () => {
      const started = async (unattended?: boolean) => {
        mockTryStartChatAgent.mockResolvedValueOnce('terminal');
        await spawnAgent({ agentId: `unattended-${unattended}`, projectPath: '/project', cwd: '/project', kind: 'durable', unattended });
        return mockTryStartChatAgent.mock.calls.at(-1)![0];
      };
      expect((await started(true)).unattended).toBe(true);
      expect(await started(false)).not.toHaveProperty('unattended');
      expect(await started()).not.toHaveProperty('unattended');
    });
    it('#3998 a deferred start reports login-required until its actual terminal creation completes', async () => {
      const id = 'queued-recovery-fixture';
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      mockGetSpawnMode.mockReturnValue('interactive'); mockPtyIsRunning.mockReturnValue(false);
      mockTryStartChatAgent.mockImplementationOnce(async () => {
        const attempt = beginProviderAttempt(id, 'claude-code'); noteProviderRecovery(id, attempt, 'login_required'); return 'terminal';
      });
      mockPtySpawn.mockImplementationOnce(async () => { await gate; mockPtyIsRunning.mockReturnValue(true); });
      try {
        // Models a queue's deferred invocation; approval/admission policy is unchanged and outside this fixture.
        const start = Promise.resolve().then(() => spawnAgent({ agentId: id, projectPath: '/project', cwd: '/project', kind: 'durable' }));
        await vi.waitFor(() => expect(mockPtySpawn).toHaveBeenCalled());
        expect(getProviderRecovery(id)?.state).toBe('login_required');
        release(); await start;
        expect(getProviderRecovery(id)?.state).toBe('terminal_ready');
      } finally { release?.(); mockPtyIsRunning.mockReturnValue(false); untrackAgent(id); }
    });

    it.each(['ready', 'failed', 'restarted', 'registration-replaced'])('#3998 terminal fallback records only this attempt: %s', async (outcome) => {
      const id = 'provider-recovery-fixture';
      let attempt = '';
      mockGetSpawnMode.mockReturnValue('interactive'); mockPtyIsRunning.mockReturnValue(false);
      mockTryStartChatAgent.mockImplementationOnce(async () => {
        attempt = beginProviderAttempt(id, 'claude-code'); noteProviderRecovery(id, attempt, 'login_required'); return 'terminal';
      });
      mockPtySpawn.mockImplementationOnce(async () => {
        if (outcome === 'failed') throw new Error('synthetic terminal failure');
        if (outcome === 'registration-replaced') agentRegistry.register(id, { ...agentRegistry.get(id)! });
        if (outcome === 'restarted') { const newer = beginProviderAttempt(id, 'claude-code'); noteProviderRecovery(id, newer, 'login_required'); }
        mockPtyIsRunning.mockReturnValue(true);
      });
      try {
        const start = spawnAgent({ agentId: id, projectPath: '/project', cwd: '/project', kind: 'durable' });
        if (outcome === 'failed') await expect(start).rejects.toThrow('synthetic terminal failure'); else await start;
        expect(getProviderRecovery(id)?.state).toBe(outcome === 'ready' ? 'terminal_ready' : outcome === 'failed' ? 'terminal_failed' : 'login_required');
        if (outcome === 'restarted') expect(getProviderRecovery(id)?.attemptId).not.toBe(attempt);
      } finally { mockPtyIsRunning.mockReturnValue(false); untrackAgent(id); }
    });

    it.each(['started', 'registration-replaced', 'untracked', 'run-replaced', 'runtime-replaced', 'failed'] as const)('binds quick display only to the specific created runtime during an awaited spawn: %s', async (condition) => {
      const id = 'display-quick';
      let run: QuickAgentRun | undefined;
      mockPtyIsRunning.mockReturnValue(false); mockPtyProcessIdentity.mockReturnValue(undefined); mockGetSpawnMode.mockReturnValue('interactive');
      mockTryStartChatAgent.mockResolvedValueOnce('terminal');
      mockPtySpawn.mockImplementationOnce(async (...args: Parameters<typeof import('./pty-manager').spawn>) => {
        run = knownQuickAgents().get(id);
        const expected = agentRegistry.get(id)!;
        expect(args[7]).toBeUndefined(); // Display observation does not enable managed beforeCreate/exit behavior.
        expect(typeof args[8]).toBe('function');
        await Promise.resolve();
        if (condition === 'failed') throw new Error('creation failed');
        if (condition === 'registration-replaced') agentRegistry.register(id, { ...expected, orchestrator: 'codex-cli' });
        if (condition === 'untracked') untrackAgent(id);
        if (condition === 'run-replaced') beginQuickAgentRun({ agentId: id, projectPath: '/project', name: 'Replacement' });
        mockPtyProcessIdentity.mockReturnValue(condition === 'runtime-replaced' ? 'other-runtime' : 'created-runtime');
        mockPtyIsRunning.mockReturnValue(true);
        args[8]?.('created-runtime');
      });
      try {
        const pending = spawnAgent({ agentId: id, projectPath: '/project', cwd: '/project', kind: 'quick' });
        if (condition === 'failed') await expect(pending).rejects.toThrow('creation failed'); else await pending;
        expect(run).toBeDefined();
        if (condition === 'started') {
          expect(quickRuntimeDisplay(run!)).toEqual({ provider: 'claude-code', runtime: 'pty', cwd: '/project' });
          expect(quickRuntimeIsCurrent(run!, agentRegistry.get(id))).toBe(true);
        } else expect(quickRuntimeDisplay(run!)).toBeUndefined();
      } finally {
        mockPtyIsRunning.mockReturnValue(false); mockPtyProcessIdentity.mockReturnValue(undefined); untrackAgent(id);
      }
    });
    it('registers a terminal mission after old-session teardown and chat fallback', async () => {
      const stop = startFederationTurnTracking('agent-1');
      const input = { id: 'remote-mission', cause: { rootId: 'root', depth: 4 } } as FederatedRequest;
      mockTryStartChatAgent.mockImplementationOnce(async () => {
        publishAppEvent({ type: 'agent.asleep', agentId: 'agent-1' });
        return false;
      });
      mockPtySpawn.mockImplementationOnce(async () => {
        // The old session has ended. The new process can call tools before spawn returns.
        publishAppEvent({ type: 'turn.started', agentId: 'agent-1', via: 'hook' });
        expect(federationTurnInputs('agent-1')).toEqual([input]);
      });
      try {
        await withFederationInput(input, () => spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', mission: 'Remote work' }));
        expect(mockPtySpawn).toHaveBeenCalledTimes(1);
      } finally { stop(); }
    });
    it('wakes a durable agent with no mission through the real PTY spawn while the local work ledger is unreadable (#4359)', async () => {
      const ledger = path.join(app.getPath('userData'), 'dispatcher-federation-local-work.json');
      writeFileSync(ledger, '{not json');
      _setLocalWorkStoreForTesting(createLocalWorkStore());
      try {
        mockTryStartChatAgent.mockResolvedValueOnce(false);
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
        expect(mockPtySpawn).toHaveBeenCalled();
        expect(readFileSync(ledger, 'utf8')).toBe('{not json');
      } finally {
        _setLocalWorkStoreForTesting();
        for (const file of [ledger, `${ledger}.unreadable`]) rmSync(file, { force: true });
      }
    });
    it.each(['durable', 'quick'] as const)('redacts planted mission/system prompts in the %s PTY spawn log (#1919)', async (kind) => {
      const mission = `PTY-${kind}-PRIVATE-MISSION-1919`;
      const system = `PTY-${kind}-PRIVATE-SYSTEM-1919`;
      const args = ['-p', mission, '--system-prompt', system, '--model', 'opus'];
      mockProvider.buildSpawnCommand.mockResolvedValueOnce({ binary: '/usr/local/bin/claude', args });
      mockTryStartChatAgent.mockResolvedValueOnce(false);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind, mission });
      const logs = mockAppLog.mock.calls;
      const log = logs.find((call) => call[2] === `Spawning ${kind} agent`);
      expect(log?.[3]?.meta.args).toEqual(['-p', `<redacted: ${mission.length} chars>`, '--system-prompt', `<redacted: ${system.length} chars>`, '--model', 'opus']);
      expect(JSON.stringify(logs)).not.toContain(mission);
      expect(JSON.stringify(logs)).not.toContain(system);
      expect(mockPtySpawn.mock.calls.at(-1)?.[3]).toEqual(args);
    });

    it('rechecks the strict creation guard after the PTY preparation await', async () => {
      let permitted = true;
      const effect = vi.fn();
      mockPtySpawn.mockImplementationOnce(async (...args: Parameters<typeof import('./pty-manager').spawn>) => {
        await Promise.resolve();
        permitted = false;
        args[7]?.beforeCreate();
        effect();
      });
      await expect(spawnAgent({
        agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable',
        beforeCreate: () => { if (!permitted) throw new Error('restart authority changed'); },
      })).rejects.toThrow('restart authority changed');
      expect(effect).not.toHaveBeenCalled();
    });

    it.each(['unchanged', 'replacement'] as const)('binds the group wake to its exact native registration through PTY preparation: %s', async mode => {
      const original = agentRegistry.get('agent-1');
      let own: ReturnType<typeof agentRegistry.get>;
      const effect = vi.fn();
      const groupWakeRegistration = createGroupWakeRegistrationFence(() => {
        expect(agentRegistry.get('agent-1')).toBe(original);
      }, record => { own = record; expect(agentRegistry.get('agent-1')).toBe(record); });
      mockPtySpawn.mockImplementationOnce(async (...args: Parameters<typeof import('./pty-manager').spawn>) => {
        await Promise.resolve();
        if (mode === 'replacement') agentRegistry.register('agent-1', { ...own!, cwd: '/unrelated' });
        args[7]?.beforeCreate(); effect();
      });
      const run = spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', groupWakeRegistration,
        beforeCreate: () => { if (!own || agentRegistry.get('agent-1') !== own) throw new Error('group wake target replaced'); } });
      if (mode === 'replacement') { await expect(run).rejects.toThrow('group wake target replaced'); expect(effect).not.toHaveBeenCalled(); }
      else { await run; expect(effect).toHaveBeenCalledOnce(); }
      expect(own).toBeDefined();
    });

    it.each(['own', 'replacement'] as const)('cleans only its own installed registration when group registered() rejects: %s', async kind => {
      let installed: ReturnType<typeof agentRegistry.get>;
      const groupWakeRegistration = createGroupWakeRegistrationFence(() => {}, record => {
        installed = record;
        if (kind === 'replacement') agentRegistry.register('agent-1', { ...record, cwd: '/unrelated' });
        throw new Error('registered rejected');
      });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', groupWakeRegistration })).rejects.toThrow('registered rejected');
      expect(installed).toBeDefined();
      if (kind === 'own') expect(agentRegistry.get('agent-1')).toBeUndefined();
      else expect(agentRegistry.get('agent-1')?.cwd).toBe('/unrelated');
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('rejects a wire-shaped or forged group registration hook before provider preparation or runtime creation', async () => {
      const before = vi.fn(), registered = vi.fn();
      for (const groupWakeRegistration of [{ beforeRegister: 'claimed', registered: 'claimed' }, { beforeRegister: before, registered }]) {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', groupWakeRegistration: groupWakeRegistration as never })).rejects.toThrow('untrusted_group_wake_registration');
      }
      expect(before).not.toHaveBeenCalled(); expect(registered).not.toHaveBeenCalled(); expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('rechecks original group authority after provider availability and before registering anything', async () => {
      const original = agentRegistry.get('agent-1'); let current = true;
      const registered = vi.fn();
      mockProvider.checkAvailability.mockImplementationOnce(async () => { await Promise.resolve(); current = false; return { available: true }; });
      const groupWakeRegistration = createGroupWakeRegistrationFence(() => { if (!current) throw new Error('original group authority retired'); }, registered);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', groupWakeRegistration })).rejects.toThrow('original group authority retired');
      expect(registered).not.toHaveBeenCalled(); expect(agentRegistry.get('agent-1')).toBe(original); expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    // A host without managed provider support reads the saved policy before the start reserves. Both paths run everywhere.
    it.each([
      ['with', 'linux', 1],
      ['without', 'win32', 0],
    ] as const)('holds an activity reservation until a start finishes, on a host %s managed provider support (#4361)', async (_label, host, reservedAtOnce) => {
      const platform = await import('./managed-provider-platform');
      const transitions = await import('./agent-transition');
      const { withAgentActivity, withAgentTransition } = transitions;
      const support = vi.spyOn(platform, 'managedProviderPlatformCapability').mockReturnValue(platform.managedProviderPlatformCapability(host));
      let reserved!: () => void;
      const atReservation = new Promise<void>((resolve) => { reserved = resolve; });
      const activity = vi.spyOn(transitions, 'withAgentActivity').mockImplementationOnce((id, run) => {
        const held = withAgentActivity(id, run);
        reserved();
        return held;
      });
      let entered!: () => void;
      let release!: () => void;
      const atProcessCreate = new Promise<void>((resolve) => { entered = resolve; });
      const holdProcessCreate = new Promise<void>((resolve) => { release = resolve; });
      mockPtySpawn.mockImplementationOnce(async () => { entered(); await holdProcessCreate; });
      const spawn = spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
      const reached = (step: Promise<void>) => Promise.race([step, spawn.then(() => { throw new Error('Spawn returned early'); })]);
      try {
        expect(activity).toHaveBeenCalledTimes(reservedAtOnce);
        await reached(atReservation);
        await expect(withAgentTransition('agent-1', async () => undefined)).rejects.toMatchObject({ code: 'agent_transition_busy' });
        await reached(atProcessCreate);
        await expect(withAgentTransition('agent-1', async () => undefined)).rejects.toMatchObject({ code: 'agent_transition_busy' });
      } finally {
        release();
        await spawn;
        activity.mockRestore();
        support.mockRestore();
      }
      await expect(withAgentTransition('agent-1', async () => 'released')).resolves.toBe('released');
    });

    it('starts under its own transition reservation while refusing a competing activity', async () => {
      const { withAgentActivity, withAgentTransition } = await import('./agent-transition');
      let entered!: () => void;
      let release!: () => void;
      const atProcessCreate = new Promise<void>((resolve) => { entered = resolve; });
      const holdProcessCreate = new Promise<void>((resolve) => { release = resolve; });
      mockPtySpawn.mockImplementationOnce(async () => { entered(); await holdProcessCreate; });
      const spawn = withAgentTransition('agent-1', () => spawnAgent({
        agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable',
      }));
      try {
        await Promise.race([atProcessCreate, spawn.then(() => { throw new Error('Spawn returned before process creation'); })]);
        await expect(withAgentActivity('agent-1', async () => undefined)).rejects.toMatchObject({ code: 'agent_transition_busy' });
        expect(mockPtySpawn).toHaveBeenCalledOnce();
      } finally {
        release();
        await spawn;
      }
      await expect(withAgentActivity('agent-1', async () => 'released')).resolves.toBe('released');
    }, 2000);

    it('publishes readiness only after spawn settles and keeps observer failure outside local launch', async () => {
      const { isAgentStarting } = await import('./agent-system');
      const states: boolean[] = [];
      const offBad = onAgentInputReady(() => { throw new Error('observer fixture failed'); });
      const off = onAgentInputReady(id => { if (id === 'agent-1') states.push(isAgentStarting(id)); });
      mockPtySpawn.mockImplementationOnce(async () => { mockPtyIsRunning.mockReturnValue(true); });
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' })).resolves.toBeUndefined();
        expect(states).toEqual([false]);
        expect(mockPtySpawn).toHaveBeenCalledTimes(1);
      } finally { offBad(); off(); }
    });

    it('keeps isAgentStarting true and defers input-ready while a PTY launch command is pending (#5341)', async () => {
      const { isAgentStarting } = await import('./agent-system');
      const ready: string[] = [];
      const off = onAgentInputReady(id => { ready.push(id); });
      mockPtySpawn.mockImplementationOnce(async () => {
        mockPtyIsRunning.mockReturnValue(true);
        mockPtyHasPendingCommand.mockReturnValue(true);
      });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
        expect(isAgentStarting('agent-1')).toBe(true);
        expect(ready).toEqual([]);
        mockPtyHasPendingCommand.mockReturnValue(false);
        expect(isAgentStarting('agent-1')).toBe(false);
      } finally {
        off();
        mockPtyIsRunning.mockReturnValue(false);
        mockPtyHasPendingCommand.mockReturnValue(false);
      }
    });

    describe('one start per agent (#3879)', () => {
      const wake = (extra: Partial<Parameters<typeof spawnAgent>[0]> = {}) =>
        spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable', ...extra });
      const holdProcessCreate = () => {
        let entered!: () => void; let release!: () => void;
        const atCreate = new Promise<void>((resolve) => { entered = resolve; });
        const hold = new Promise<void>((resolve) => { release = resolve; });
        mockPtySpawn.mockImplementationOnce(async () => { entered(); await hold; mockPtyIsRunning.mockReturnValue(true); });
        return { atCreate, release };
      };

      it('a second wake while the first is starting shares it: one terminal, both resolve', async () => {
        const { atCreate, release } = holdProcessCreate();
        const first = wake();
        await atCreate;
        const second = wake();
        release();
        await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
        expect(mockPtySpawn).toHaveBeenCalledOnce();
      });

      describe('matching the in-flight start (#5623)', () => {
        type WakeSettings = Partial<Parameters<typeof spawnAgent>[0]>;
        const mismatches: [string, WakeSettings, WakeSettings][] = [
          ['lower access', { access: 'full_access' }, { access: 'ask' }],
          ['higher access', { access: 'ask' }, { access: 'full_access' }],
          ['legacy permission mode', { freeAgentMode: true, permissionMode: 'auto' }, { freeAgentMode: true, permissionMode: 'skip-all' }],
          ['legacy free agent toggle', {}, { freeAgentMode: true }],
          ['tool set', { allowedTools: ['Read'] }, { allowedTools: ['Read', 'Write'] }],
          ['model', {}, { model: 'other' }],
          ['provider', {}, { orchestrator: 'codex-cli' }],
          ['resume', {}, { resume: true }],
          ['session', {}, { sessionId: 'another' }],
          ['system prompt', {}, { systemPrompt: 'different' }],
          ['turn limit', {}, { maxTurns: 3 }],
          ['budget', {}, { maxBudgetUsd: 1 }],
          ['project path', {}, { projectPath: '/other' }],
          ['working directory', {}, { cwd: '/other' }],
          ['missing working directory', {}, { cwd: '' }],
          ['unknown project path', {}, { projectPath: 'relative' }],
          ['agent kind', {}, { kind: 'quick' }],
          ['person or agent behind it', {}, { unattended: true }],
        ];
        it.each(mismatches)('refuses a different %s without replacing the leading start', async (_label, first, other) => {
          const { atCreate, release } = holdProcessCreate();
          const leader = wake(first);
          await atCreate;
          const follower = wake(other);
          release();
          await expect(follower).rejects.toThrow('already starting');
          await leader;
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        });

        it('matches saved access, default flags and equivalent paths in the same tick', async () => {
          mockGetDurableConfig.mockResolvedValue({ id: 'agent-1', access: 'auto', freeAgentMode: true });
          const { atCreate, release } = holdProcessCreate();
          const leader = wake();
          const joined = wake({ access: 'auto', resume: false, allowedTools: [], cwd: '/my/project/.' });
          const legacy = wake({ freeAgentMode: true, permissionMode: 'auto' });
          const refused = expect(wake({ access: 'ask' })).rejects.toThrow('already starting');
          await atCreate;
          release();
          await Promise.all([leader, joined, legacy, refused]);
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        });

        it('uses the filtered quick defaults, and compares explicit tools as a set', async () => {
          const quick = { kind: 'quick' } as const;
          const { atCreate, release } = holdProcessCreate();
          const leader = wake(quick);
          await atCreate;
          const joined = wake({ ...quick, allowedTools: ['Read'], access: 'ask', permissionMode: 'auto', freeAgentMode: false });
          const refused = expect(wake({ ...quick, allowedTools: ['Read', 'Write'] })).rejects.toThrow('already starting');
          release();
          await Promise.all([leader, joined, refused]);
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        });

        it('snapshots the leading tool set and waits for the launch before settling equivalent wakes', async () => {
          const { atCreate, release } = holdProcessCreate();
          const tools = ['Read', 'Write'];
          const leader = wake({ allowedTools: tools });
          tools.pop();
          const settled = vi.fn();
          const joined = wake({ allowedTools: ['Write', 'Read', 'Write'] }).then(settled);
          await atCreate;
          expect(settled).not.toHaveBeenCalled();
          release();
          await Promise.all([leader, joined]);
          expect(settled).toHaveBeenCalledOnce();
          expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(expect.objectContaining({ allowedTools: ['Read', 'Write'] }));
        });

        it('cleans up after refusal and launch failure before a successful retry', async () => {
          mockPtySpawn.mockRejectedValueOnce(new Error('first attempt failed'));
          const results = await Promise.allSettled([wake(), wake({ model: 'different' }), wake({ access: 'ask' })]);
          expect(results).toMatchObject([
            { status: 'rejected', reason: { message: 'first attempt failed' } },
            { status: 'rejected', reason: { message: expect.stringContaining('already starting') } },
            { status: 'rejected', reason: { message: 'first attempt failed' } },
          ]);
          await expect(wake({ model: 'different' })).resolves.toBeUndefined();
          expect(mockPtySpawn).toHaveBeenCalledTimes(2);
        });

        it('settles both wakes when the saved settings fail before comparison', async () => {
          mockGetDurableConfig.mockRejectedValueOnce(new Error('read failed'));
          const results = await Promise.allSettled([wake(), wake()]);
          expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
          await expect(wake()).resolves.toBeUndefined();
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        });

        it.each(['cancelled', 'failed'])('does not report a %s chat start as a successful joined wake', async outcome => {
          mockTryStartChatAgent.mockResolvedValueOnce(outcome);
          const onOutcome = vi.fn();
          const leader = wake({ onOutcome });
          const joined = wake();
          await expect(joined).rejects.toThrow('did not start');
          await leader;
          expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'not_started' }));
          await expect(wake()).resolves.toBeUndefined();
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        });

        it('settles the shared result even when the final readiness check throws', async () => {
          const leader = wake({ onOutcome: () => {
            mockPtyIsRunning.mockImplementationOnce(() => { throw new Error('readiness unavailable'); });
          } });
          const joined = wake();
          await expect(leader).rejects.toThrow('readiness unavailable');
          await expect(joined).resolves.toBeUndefined();
        });
      });

      it.each(['darwin', 'win32'])('two wakes in the same tick share one start (%s)', async (hostPlatform) => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { ...platform, value: hostPlatform });
        try {
          mockPtySpawn.mockImplementationOnce(async () => { mockPtyIsRunning.mockReturnValue(true); });
          await expect(Promise.all([wake(), wake()])).resolves.toEqual([undefined, undefined]);
          expect(mockPtySpawn).toHaveBeenCalledOnce();
        } finally { Object.defineProperty(process, 'platform', platform); }
      });

      it('a failed start fails every wake that shared it, and the next wake starts afresh', async () => {
        mockPtySpawn.mockImplementationOnce(async () => { throw new Error('pty failed'); });
        const [first, second] = [wake(), wake()];
        await expect(first).rejects.toThrow('pty failed');
        await expect(second).rejects.toThrow('pty failed');
        expect(mockPtySpawn).toHaveBeenCalledOnce();
        mockPtySpawn.mockImplementationOnce(async () => { mockPtyIsRunning.mockReturnValue(true); });
        await expect(wake()).resolves.toBeUndefined();
        expect(mockPtySpawn).toHaveBeenCalledTimes(2);
      });

      it('a start with its own mission or checks is refused while one runs, and the running one carries on', async () => {
        const { atCreate, release } = holdProcessCreate();
        const first = wake();
        await atCreate;
        const onOutcome = vi.fn();
        await expect(wake({ mission: 'Do the thing' })).rejects.toThrow('already starting');
        await expect(wake({ onOutcome })).rejects.toThrow('already starting');
        release();
        await expect(first).resolves.toBeUndefined();
        expect(mockPtySpawn).toHaveBeenCalledOnce();
        expect(onOutcome).not.toHaveBeenCalled();
      });

      it('another agent starts alongside', async () => {
        const { atCreate, release } = holdProcessCreate();
        const first = wake();
        await atCreate;
        mockPtySpawn.mockImplementationOnce(async () => undefined);
        const other = spawnAgent({ agentId: 'agent-2', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
        release();
        await Promise.all([first, other]);
        expect(mockPtySpawn).toHaveBeenCalledTimes(2);
      });
    });

    it('refuses to launch while the app shuts down (#2053)', async () => {
      const { closeLaunches, reopenLaunches, LaunchesClosedError } = await import('./launch-gate');
      closeLaunches('quitting');
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' }))
          .rejects.toBeInstanceOf(LaunchesClosedError);
        expect(mockPtySpawn).not.toHaveBeenCalled();
        expect(getAgentProjectPath('agent-1')).toBeUndefined();
      } finally {
        reopenLaunches();
      }
    });

    it.each(['darwin', 'win32'])('a spawn already past the entry check doesn\'t start its terminal once shutdown closed launches (%s)', async (hostPlatform) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: hostPlatform });
      const { closeLaunches, reopenLaunches, LaunchesClosedError } = await import('./launch-gate');
      const { isAgentStarting, whenSpawnsSettled } = await import('./agent-system');
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      // Quit lands while the spawn reads the agent's config.
      mockGetDurableConfig.mockImplementationOnce((async () => { await gate; return null; }) as never);
      const spawn = spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
      void spawn.catch(() => {}); // Attach immediately while the test holds the read.
      let settled = false;
      const drained = whenSpawnsSettled().then(() => { settled = true; });
      try {
        expect(isAgentStarting('agent-1')).toBe(true);
        expect(isAgentStarting('another-agent')).toBe(false);
        closeLaunches('quitting');
        for (let i = 0; i < 16; i++) await Promise.resolve();
        expect(settled).toBe(false);
        release();
        await expect(spawn).rejects.toBeInstanceOf(LaunchesClosedError);
        await drained;
        expect(isAgentStarting('agent-1')).toBe(false);
        expect(mockPtySpawn).not.toHaveBeenCalled();
      } finally {
        release(); await spawn.catch(() => {}); await drained;
        Object.defineProperty(process, 'platform', platform); reopenLaunches();
      }
    });

    it('tracks a reentrant Windows platform read and rechecks shutdown before activation', async () => {
      const { closeLaunches, reopenLaunches, LaunchesClosedError } = await import('./launch-gate');
      const { whenSpawnsSettled } = await import('./agent-system');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const activity = vi.spyOn(await import('./agent-transition'), 'withAgentActivity');
      let release!: () => void; let entered!: () => void; let settled = false;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const readEntered = new Promise<void>((resolve) => { entered = resolve; });
      let drained = Promise.resolve();
      mockGetDurableConfig.mockImplementationOnce((async () => {
        // A synchronous callback during the first read must already see this spawn.
        drained = whenSpawnsSettled().then(() => { settled = true; });
        closeLaunches('quitting'); entered();
        await gate; return null;
      }) as never);
      const spawn = spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
      void spawn.catch(() => {});
      try {
        await readEntered; for (let i = 0; i < 16; i++) await Promise.resolve();
        expect(settled).toBe(false); expect(activity).not.toHaveBeenCalled();
        release(); await expect(spawn).rejects.toBeInstanceOf(LaunchesClosedError); await drained;
        expect(settled).toBe(true); expect(activity).not.toHaveBeenCalled();
        expect(mockGetDurableConfig).toHaveBeenCalledTimes(1);
        expect((await import('./agent-config')).initializeDurableProject).not.toHaveBeenCalled();
        expect(mockCleanupStaleJsonInTomlConfigs).not.toHaveBeenCalled(); expect(mockDeliverForSpawn).not.toHaveBeenCalled();
        expect(mockPtySpawn).not.toHaveBeenCalled(); expect(mockTryStartChatAgent).not.toHaveBeenCalled();
      } finally {
        release(); await spawn.catch(() => {}); await drained; activity.mockRestore();
        Object.defineProperty(process, 'platform', platform); reopenLaunches();
      }
    });

    it('never starts a deleted helper (#2224)', async () => {
      mockGetDurableConfig.mockImplementation((async () => ({
        id: 'agent-1', name: 'gone', color: 'blue', createdAt: 'x', disposedAt: '2026-10-18T00:00:00.000Z',
      })) as never);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' }))
        .rejects.toThrow(/deleted/);
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(getAgentProjectPath('agent-1')).toBeUndefined();
      mockGetDurableConfig.mockReset();
    });

    it('QA3686 dispatcher: verifies corrupt primary before a launch prelude can recover backup', async () => {
      dispatcherOn.value = true;
      const dispatcher = await import('./dispatcher/dispatcher-service');
      let recovered = false;
      mockGetDurableConfig.mockImplementation((async (_p: string, id: string, options?: { forLaunch?: boolean }) => {
        if (options?.forLaunch && !recovered) throw new Error('corrupt primary');
        if (!options?.forLaunch) recovered = true;
        return { id, name: 'backup', access: 'full_access', orchestrator: 'codex-cli' };
      }) as never);
      // This is the ordinary read done by prepareDispatcherSessionStart at line 210.
      const prepare = vi.spyOn(dispatcher, 'prepareDispatcherSessionStart').mockImplementation(async (dir, id) => {
        await mockGetDurableConfig(dir, id);
        return null;
      });
      try {
        const result = await spawnAgent({ agentId: 'dispatcher-chat-id', projectPath: '/dispatcher-folder', cwd: '/dispatcher-folder', kind: 'durable', orchestrator: 'codex-cli' })
          .then(() => 'LAUNCHED', (e) => String(e));
        console.log('QA3686 dispatcher receipt', JSON.stringify({ result, preludeCalled: prepare.mock.calls.length, recovered, spawned: mockPtySpawn.mock.calls.length }));
        expect(result).toContain('Cannot verify the saved execution policy');
        expect(prepare).not.toHaveBeenCalled();
        expect(mockPtySpawn).not.toHaveBeenCalled();
      } finally {
        prepare.mockRestore();
        dispatcherOn.value = false;
        mockGetDurableConfig.mockReset();
        untrackAgent('dispatcher-chat-id');
      }
    });

    it('tracks agent project path', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/my/project',
        cwd: '/my/project',
        kind: 'durable',
      });
      expect(getAgentProjectPath('agent-1')).toBe('/my/project');
    });

    describe('a saved context choice in a terminal (#2660)', () => {
      const notices = () => mockBroadcastToAllWindows.mock.calls.filter((c) => c[0] === IPC.CHAT.RUNTIME_NOTICE);
      const spawnWith = async () => {
        mockBroadcastToAllWindows.mockClear();
        mockGetDurableConfig.mockResolvedValue({ id: 'agent-1', orchestrator: 'claude-code', contextWindow: '500000' });
        await spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
      };
      afterEach(() => { mockContextWindowForLaunch.mockReset(); mockGetDurableConfig.mockReset(); });

      it.each([
        ['refused', 'Started without the saved context choice, and cleared it. Not offered.'],
        ['unknown', 'Started without the saved context choice. No catalog.'],
      ])('says so when the choice is %s, and passes no flag', async (_state, message) => {
        const notice = { level: 'warn', code: 'context_window_not_applied', message };
        mockContextWindowForLaunch.mockResolvedValue({ notice });
        await spawnWith();
        expect(notices()).toEqual([[IPC.CHAT.RUNTIME_NOTICE, 'agent-1', notice]]);
        expect(mockPtySpawn).toHaveBeenCalled();
      });

      it('says nothing when the choice applies', async () => {
        mockContextWindowForLaunch.mockResolvedValue({ value: '500000' });
        await spawnWith();
        expect(notices()).toEqual([]);
      });
    });

    describe('a saved effort next to a saved context choice (#2671)', () => {
      const spawnWith = async () => {
        mockGetDurableConfig.mockResolvedValue({ id: 'agent-1', orchestrator: 'claude-code', effort: 'high', contextWindow: '500000' });
        await spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
      };
      afterEach(() => { mockContextWindowForLaunch.mockReset(); mockGetDurableConfig.mockReset(); });

      it('forwards a saved named Context tier on the next explicit wake without converting it to a token limit (#4297)', async () => {
        mockGetDurableConfig.mockResolvedValue({ id: 'agent-1', orchestrator: 'copilot-cli', model: 'exact', contextWindow: 'long_context' });
        mockContextWindowForLaunch.mockResolvedValue({ value: 'long_context' });
        await spawnAgent({ agentId: 'agent-1', projectPath: '/my/project', cwd: '/my/project', kind: 'durable' });
        expect(mockContextWindowForLaunch).toHaveBeenCalledWith('/my/project', expect.any(String), 'agent-1', expect.anything(), 'long_context');
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ contextWindow: 'long_context' }));
      });

      it('passes both when the choice applies', async () => {
        mockContextWindowForLaunch.mockResolvedValue({ value: '500000' });
        await spawnWith();
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'high', contextWindow: '500000' }));
      });

      it('still passes the effort when the launch doesn\'t use the choice', async () => {
        mockContextWindowForLaunch.mockResolvedValue({ notice: { level: 'warn', code: 'context_window_not_applied', message: 'Not offered.' } });
        await spawnWith();
        const opts = (mockProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
        expect(opts.effort).toBe('high');
        expect(opts.contextWindow).toBeUndefined();
      });
    });

    it('tracks agent orchestrator when specified', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/my/project',
        cwd: '/my/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });
      expect(getAgentOrchestrator('agent-1')).toBe('codex-cli');
    });

    it('tracks resolved orchestrator even when not explicitly specified', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/my/project',
        cwd: '/my/project',
        kind: 'durable',
      });
      expect(getAgentOrchestrator('agent-1')).toBe('claude-code');
    });

    it('tracks the project-level orchestrator from the project list', async () => {
      mockPeekProjects.mockResolvedValue([{ path: '/my/project', orchestrator: 'codex-cli' }]);
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/my/project',
        cwd: '/my/project',
        kind: 'durable',
      });
      expect(getAgentOrchestrator('agent-1')).toBe('codex-cli');
    });

    it.each([false, true])('repairs version-only Copilot hooks before terminal launch with hook server %s', async (enabled) => {
      mockIsHookServerEnabled.mockReturnValue(enabled);
      const cwd = path.resolve('copilot-project');
      const file = path.join(cwd, '.github', 'hooks', 'hooks.json');
      let contents = '{"version":1}';
      let temporary = '';
      let temporaryContents = '';
      mockReadFile.mockImplementation(async (target: unknown) => {
        if (target === file) return contents;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      mockWriteFile.mockImplementation(async (target, value) => {
        temporary = String(target);
        expect(path.dirname(temporary)).toBe(path.dirname(file));
        expect(temporary).not.toBe(file);
        temporaryContents = String(value);
      });
      mockRename.mockImplementation(async (from, to) => {
        expect(from).toBe(temporary);
        expect(to).toBe(file);
        contents = temporaryContents;
      });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: cwd, cwd, kind: 'durable', orchestrator: 'copilot-cli' });
        expect(JSON.parse(contents)).toEqual({ version: 1, hooks: {} });
        expect(mockWriteFile).toHaveBeenCalledTimes(1);
        expect(mockRename).toHaveBeenCalledTimes(1);
        expect(mockPtySpawn).toHaveBeenCalled();
      } finally {
        mockReadFile.mockReset().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        mockWriteFile.mockReset();
        mockRename.mockReset();
      }
    });

    it.each([false, true])('refuses an ambiguous Copilot hook document before launch with hook server %s', async (enabled) => {
      mockIsHookServerEnabled.mockReturnValue(enabled);
      const hookFile = path.join('/project', '.github', 'hooks', 'hooks.json');
      mockReadFile.mockImplementation(async (file: unknown) => {
        // Permissions beside other content still needs review; permissions alone is moved aside (#2866).
        if (file === hookFile) return JSON.stringify({ version: 1, hooks: {}, permissions: { allow: ['Read'] } });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'copilot-cli' }))
          .rejects.toThrow(/repair.*wake the agent again/i);
        expect(mockReadFile).toHaveBeenCalledWith(hookFile, 'utf-8');
        expect(mockPtySpawn).not.toHaveBeenCalled();
        expect(mockTryStartChatAgent).not.toHaveBeenCalled();
      } finally {
        mockReadFile.mockReset().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }
    });

    it('writes hooks config with base URL (no agentId)', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });
      expect(mockProvider.writeHooksConfig).toHaveBeenCalledWith(
        '/project',
        'http://127.0.0.1:12345/hook'
      );
    });

    it('does NOT write hooks config when the orchestrator hook server is disabled', async () => {
      mockIsHookServerEnabled.mockReturnValueOnce(false);
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });
      expect(mockProvider.writeHooksConfig).not.toHaveBeenCalled();
    });

    it('generates and tracks a nonce per spawn', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });
      const nonce = getAgentNonce('agent-1');
      expect(nonce).toBeDefined();
      expect(typeof nonce).toBe('string');
      expect(nonce!.length).toBeGreaterThan(0);
    });

    it('passes CLUBHOUSE_AGENT_ID and CLUBHOUSE_HOOK_NONCE env vars to pty', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project/worktree',
        kind: 'durable',
      });
      const nonce = getAgentNonce('agent-1');
      expect(mockPtySpawn).toHaveBeenCalledWith(
        'agent-1',
        '/project/worktree',
        '/usr/local/bin/claude',
        ['--model', 'opus'],
        expect.objectContaining({
          CLUBHOUSE_AGENT_ID: 'agent-1',
          CLUBHOUSE_HOOK_NONCE: nonce,
        }),
        expect.any(Function),
        undefined, // commandPrefix
      );
    });

    it('starts on the provider\'s own environment when old settings still name a profile (#2749)', async () => {
      mockReadProjectAgentDefaults.mockReturnValue({ profileId: 'work' } as never);
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/worktree', kind: 'durable' });
        expect(mockProvider.checkAvailability).toHaveBeenCalledWith();
        const env = mockPtySpawn.mock.calls.at(-1)![4] as Record<string, string>;
        expect(env).toMatchObject({ CLUBHOUSE_AGENT_ID: 'agent-1' });
        expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
      } finally {
        mockReadProjectAgentDefaults.mockReturnValue({});
      }
    });

    it('uses quick default permissions when kind is quick and no allowedTools', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
      });
      expect(mockProvider.getDefaultPermissions).toHaveBeenCalledWith('quick');
    });

    it('pre-allows only reading tools for a quick agent below Auto-accept edits (#3007)', async () => {
      const toolsFor = async (extra: Record<string, unknown>) => {
        await spawnAgent({ agentId: 'agent-q', projectPath: '/project', cwd: '/project', kind: 'quick', ...extra });
        const opts = mockProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { allowedTools?: string[] };
        untrackAgent('agent-q');
        return opts.allowedTools;
      };
      expect(await toolsFor({})).toEqual(['Read']);
      expect(await toolsFor({ access: 'auto_edit' })).toEqual(['Read', 'Write']);
      expect(await toolsFor({ access: 'full_access' })).toEqual(['Read', 'Write']);
      // Tools passed explicitly stay as given.
      expect(await toolsFor({ allowedTools: ['Bash(make:*)'] })).toEqual(['Bash(make:*)']);
      // Copilot runs a terminal quick agent one-shot and can't ask: it keeps its defaults.
      const provider = mockProvider as { id: string };
      provider.id = 'copilot-cli';
      try {
        expect(await toolsFor({})).toEqual(['Read', 'Write']);
      } finally {
        provider.id = 'claude-code';
      }
    });

    describe('a saved effort (#2671)', () => {
      afterEach(() => {
        mockGetDurableConfig.mockReset();
        mockGetDurableConfig.mockImplementation(() => null);
      });
      const spawnWith = (config: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => {
        mockGetDurableConfig.mockImplementation((async () => (config && { id: 'agent-1', ...config })) as never);
        return spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', ...extra });
      };

      it('reaches the provider on a start and on a resume', async () => {
        await spawnWith({ effort: 'high' });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'high' }));
        await spawnWith({ effort: 'high', lastSessionId: 's1' }, { resume: true, sessionId: 's1' });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'high', resume: true }));
      });

      it('passes none without one', async () => {
        await spawnWith({});
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ effort: undefined }));
      });

      it('never passes a hand-edited value that can\'t be a level', async () => {
        await spawnWith({ effort: 'high; rm -rf /' });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ effort: undefined }));
      });
    });

    it('uses provided allowedTools over defaults', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        allowedTools: ['Bash(git:*)'],
      });
      expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(
        expect.objectContaining({ allowedTools: ['Bash(git:*)'] })
      );
    });

    it.each([['durable', true], ['quick', false]] as const)('asks the provider for an interactive session only for %s agents', async (kind, interactive) => {
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind, mission: 'Go' });
      expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(expect.objectContaining({ mission: 'Go', interactive }));
    });

    it('asks for an interactive session for a quick agent someone follows (#3002)', async () => {
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'Go', interactive: true });
      expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(expect.objectContaining({ mission: 'Go', interactive: true }));
    });

    it('starts the Dispatcher without the CLI\'s desktop control, in chat and the terminal (#3185)', async () => {
      const off = vi.fn(() => ['--disable', 'plugins']);
      Object.assign(mockProvider, { desktopControlOffArgs: off });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'Go' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).not.toHaveProperty('extraArgs');
        expect(mockProvider.buildSpawnCommand.mock.calls.at(-1)![0]).not.toHaveProperty('noDesktopControl');
        await spawnAgent({ agentId: 'agent-2', projectPath: '/dispatcher-folder', cwd: '/dispatcher-folder', kind: 'quick', mission: 'Go' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).toMatchObject({ extraArgs: ['--disable', 'plugins'] });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ noDesktopControl: true }));
      } finally {
        delete (mockProvider as { desktopControlOffArgs?: unknown }).desktopControlOffArgs;
      }
    });

    it('starts helpers and the Dispatcher without the CLI\'s own sub-agents, in chat and the terminal (#3781)', async () => {
      const subagentsOff = ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'];
      Object.assign(mockProvider, { desktopControlOffArgs: vi.fn(() => ['--disable', 'plugins']), nativeSubagentsOffArgs: vi.fn(() => subagentsOff) });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'Go' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).not.toHaveProperty('extraArgs');
        expect((mockProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).not.toHaveProperty('noNativeSubagents');

        await spawnAgent({ agentId: 'agent-2', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'Go', parentAgentId: 'orch-1' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).toMatchObject({ extraArgs: subagentsOff });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ noNativeSubagents: true }));

        await spawnAgent({ agentId: 'agent-3', projectPath: '/dispatcher-folder', cwd: '/dispatcher-folder', kind: 'quick', mission: 'Go' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).toMatchObject({ extraArgs: ['--disable', 'plugins', ...subagentsOff] });
        expect(mockProvider.buildSpawnCommand).toHaveBeenLastCalledWith(expect.objectContaining({ noDesktopControl: true, noNativeSubagents: true }));
      } finally {
        delete (mockProvider as { desktopControlOffArgs?: unknown }).desktopControlOffArgs;
        delete (mockProvider as { nativeSubagentsOffArgs?: unknown }).nativeSubagentsOffArgs;
      }
    });

    describe('every tool up front, never behind tool search (#3615)', () => {
      beforeEach(() => { dispatcherOn.value = true; });
      afterEach(() => { dispatcherOn.value = false; });

      it.each([
        ['the Dispatcher\'s coordinator', '/dispatcher-folder', 'dispatcher-id'],
        ['the Dispatcher\'s chat', '/dispatcher-chat-folder', 'dispatcher-chat-id'],
      ] as const)('is asked for %s', async (_who, projectPath, agentId) => {
        await spawnAgent({ agentId, projectPath, cwd: projectPath, kind: 'durable' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0].loadAllTools).toBe(true);
      });

      it.each([
        ['an ordinary agent', '/project', 'durable'],
        ['a quick agent in the coordinator\'s folder', '/dispatcher-folder', 'quick'],
        ['a quick agent in the chat\'s folder', '/dispatcher-chat-folder', 'quick'],
      ] as const)('is not asked for %s', async (_who, projectPath, kind) => {
        await spawnAgent({ agentId: 'a', projectPath, cwd: projectPath, kind });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).not.toHaveProperty('loadAllTools');
      });
    });

    describe('the Dispatcher chat\'s own tools (#3578)', () => {
      beforeEach(() => { dispatcherOn.value = true; });
      afterEach(() => { dispatcherOn.value = false; });
      const dispatcherStart = (projectPath: string) => spawnAgent({ agentId: 'dispatcher-chat-id', projectPath, cwd: projectPath, kind: 'durable' });

      it('skip the CLI\'s permission check for the chat alone: the internal handoff and voice-context tools, in chat and the terminal', async () => {
        await dispatcherStart('/dispatcher-chat-folder');
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0].preapprovedClubhouseTools).toEqual(['start_work', 'tell_user', 'voice_call_context', 'voice_offer_floor']);
        expect(mockProvider.buildSpawnCommand.mock.calls.at(-1)![0].allowedTools).toEqual(['mcp__clubhouse__start_work', 'mcp__clubhouse__tell_user', 'mcp__clubhouse__voice_call_context', 'mcp__clubhouse__voice_offer_floor']);
      });

      it('preapproves only voice_call_context for the durable Dispatcher controller in its own folder (#5929)', async () => {
        await spawnAgent({ agentId: 'dispatcher-id', projectPath: '/dispatcher-folder', cwd: '/dispatcher-folder', kind: 'durable' });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0].preapprovedClubhouseTools).toEqual(['voice_call_context']);
        const lastSpawn = mockProvider.buildSpawnCommand.mock.calls[mockProvider.buildSpawnCommand.mock.calls.length - 1] as unknown as [{ allowedTools?: string[] }];
        expect(lastSpawn[0].allowedTools).toEqual(['mcp__clubhouse__voice_call_context']);
      });

      it.each([
        ['the Dispatcher\'s coordinator', '/dispatcher-folder', 'durable'],
        ['an ordinary agent', '/project', 'durable'],
        ['a quick agent in the chat\'s folder', '/dispatcher-chat-folder', 'quick'],
        ['another durable agent in the chat\'s folder', '/dispatcher-chat-folder', 'durable'],
      ] as const)('are not given to %s', async (_who, projectPath, kind) => {
        // Its id is not the chat's, whatever folder it starts in.
        await spawnAgent({ agentId: 'a', projectPath, cwd: projectPath, kind });
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).not.toHaveProperty('preapprovedClubhouseTools');
        const allowed = mockProvider.buildSpawnCommand.mock.calls.at(-1)![0].allowedTools ?? [];
        expect(allowed.filter((t: string) => t.startsWith('mcp__'))).toEqual([]);
      });

      it('are pre-approved only on Claude Code; another CLI\'s terminal gets no Claude rule', async () => {
        const id = mockProvider.id;
        Object.assign(mockProvider, { id: 'codex-cli' });
        try {
          await dispatcherStart('/dispatcher-chat-folder');
          expect(mockProvider.buildSpawnCommand.mock.calls.at(-1)![0].allowedTools).toBeUndefined();
        } finally {
          Object.assign(mockProvider, { id });
        }
      });
    });

    it('throws with descriptive error when pre-flight check fails', async () => {
      mockProvider.checkAvailability.mockResolvedValueOnce({
        available: false,
        error: 'OPENAI_API_KEY is not set',
      });

      await expect(
        spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'durable',
        })
      ).rejects.toThrowError('OPENAI_API_KEY is not set');
    });

    it('never starts Antigravity CLI while a preview opt-out holds it off (v1.0)', async () => {
      const { id } = mockProvider;
      Object.assign(mockProvider, { id: 'antigravity-cli' });
      mockAntigravityHeldOff.mockReturnValue(true);
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' }))
          .rejects.toThrowError('Antigravity CLI is off. Turn it on in Settings > Agents & CLIs to start this agent.');
        expect(mockProvider.checkAvailability).not.toHaveBeenCalled();
        expect(mockProvider.buildSpawnCommand).not.toHaveBeenCalled();
      } finally {
        mockAntigravityHeldOff.mockReturnValue(false);
        Object.assign(mockProvider, { id });
      }
    });

    it('counts a failed pre-flight as a spawn with error.type preflight_failed', async () => {
      const count = vi.fn();
      setProducingRuntime({
        level: 'standard',
        flow: (_n: string, _o: unknown, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        step: (_n: string, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        count,
      } as unknown as TelemetryRuntime);
      try {
        mockProvider.checkAvailability.mockResolvedValueOnce({ available: false, error: 'not installed' });
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick' })).rejects.toThrow();
        expect(count).toHaveBeenCalledWith('clubhouse.agent.spawns', 1, [
          // No runtime yet: the spawn failed before choosing one.
          ATTR.agentKind('quick'), ATTR.orchestrator('claude-code'),
          ATTR.outcome('error'), ATTR.errorType('preflight_failed'),
        ]);
      } finally {
        setProducingRuntime(null);
      }
    });

    it('records a cancelled chat start as a cancelled chat.start span, and opens nothing (#2304)', async () => {
      const replaySpan = vi.fn();
      const event = vi.fn();
      setProducingRuntime({
        level: 'standard',
        flow: (_n: string, _o: unknown, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        step: (_n: string, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        count: vi.fn(),
        replaySpan,
        event,
      } as unknown as TelemetryRuntime);
      const realStart = mockTryStartChatAgent.getMockImplementation()!;
      mockTryStartChatAgent.mockImplementationOnce(async (...args: unknown[]) => {
        (args[4] as () => void)();
        Object.assign(args[5] as object, { attempts: [{ driver: 'claude_agent_sdk', checkMs: 5 }], reason: 'killed' });
        return 'cancelled';
      });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
        expect(mockPtySpawn).not.toHaveBeenCalled();
        const span = replaySpan.mock.calls.map((c) => c[0]).find((sp: { name: string }) => sp.name === 'clubhouse.chat.start');
        expect(span).toMatchObject({ outcome: 'cancelled' });
        expect(span.attrs).toEqual(expect.arrayContaining([
          ATTR.chatStartResult('cancelled'), ATTR.chatStartReason('killed'), ATTR.orchestrator('claude-code'), ATTR.agentResume(false),
        ]));
        expect(event.mock.calls.map((c) => c[0])).not.toContain('clubhouse.chat.fallback');
      } finally {
        mockTryStartChatAgent.mockImplementation(realStart);
        setProducingRuntime(null);
      }
    });

    it('passes commandPrefix from project settings to ptyManager.spawn', async () => {
      mockReadProjectAgentDefaults.mockReturnValue({ commandPrefix: '. ./init.sh' });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // The 7th argument to ptyManager.spawn should be the command prefix
      expect(mockPtySpawn).toHaveBeenCalledWith(
        'agent-1',
        '/project',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        expect.any(Function),
        '. ./init.sh',
      );
    });

    it('passes undefined commandPrefix when not configured', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // The 7th argument should be undefined
      expect(mockPtySpawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        expect.any(Function),
        undefined,
      );
    });

    it('does not spawn PTY when pre-flight check fails', async () => {
      mockProvider.checkAvailability.mockResolvedValueOnce({
        available: false,
        error: 'CLI not found',
      });

      await expect(
        spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'durable',
        })
      ).rejects.toThrow();

      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('cleans up tracking maps when PTY spawn fails', async () => {
      mockProvider.buildSpawnCommand.mockRejectedValueOnce(new Error('spawn failed'));

      await expect(
        spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'durable',
        })
      ).rejects.toThrow('spawn failed');

      expect(getAgentProjectPath('agent-1')).toBeUndefined();
      expect(getAgentOrchestrator('agent-1')).toBeUndefined();
      expect(getAgentNonce('agent-1')).toBeUndefined();
    });

    it('cleans up tracking maps when headless spawn fails', async () => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );
      mockHeadlessSpawn.mockImplementationOnce(() => { throw new Error('headless spawn failed'); });

      await expect(
        spawnAgent({
          agentId: 'test-headless',
          projectPath: '/project',
          cwd: '/project',
          kind: 'quick',
          name: 'Review',
          quickOwner: { kind: 'action', actionId: 'review' },
          chain: ['review'],
          mission: 'test',
        })
      ).rejects.toThrow('headless spawn failed');

      expect(getAgentProjectPath('test-headless')).toBeUndefined();
      expect(getAgentOrchestrator('test-headless')).toBeUndefined();
      expect(isHeadlessAgent('test-headless')).toBe(false);
      expect(events.filter((event) => event.type === 'agent.quick_finished')).toMatchObject([{
        agentId: 'test-headless', name: 'Review', outcome: 'failed',
        owner: { kind: 'action', actionId: 'review' }, chain: ['review'],
      }]);

      delete (mockProvider as any).buildHeadlessCommand;
    });

    it.each([
      [undefined, 'auto'],
      ['ask', 'auto'],
      ['full_access', 'skip-all'],
    ] as const)('a headless quick agent at %s runs with mode %s, never skipping prompts below Full access (#2761)', async (access, mode) => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockGetPermissionMode.mockReturnValue('skip-all');
      mockProvider.buildHeadlessCommand = vi.fn(() => Promise.resolve(null)) as never;
      await spawnAgent({ agentId: 'hq', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'm', ...(access && { access }) }).catch(() => {});
      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: mode }));
      delete (mockProvider as any).buildHeadlessCommand;
      untrackAgent('hq');
    });

    it.each([
      ['a helper', { parentAgentId: 'parent-1' }, true],
      ['a quick agent with no parent', {}, false],
    ] as const)('%s run headless gets the CLI sub-agents turned off: %s (#3781)', async (_label, extra, off) => {
      mockGetSpawnMode.mockReturnValue('headless' as never);
      const buildHeadless = vi.fn(async (_opts: Record<string, unknown>) => null);
      (mockProvider as { buildHeadlessCommand?: unknown }).buildHeadlessCommand = buildHeadless;
      await spawnAgent({ agentId: 'hq', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'm', ...extra }).catch(() => {});
      const opts = buildHeadless.mock.calls.at(-1)![0];
      if (off) expect(opts).toMatchObject({ noNativeSubagents: true });
      else expect(opts).not.toHaveProperty('noNativeSubagents');
      delete (mockProvider as any).buildHeadlessCommand;
      untrackAgent('hq');
    });

    it('runs an unattended quick agent headless even when the project starts quick agents in a terminal (#3033)', async () => {
      mockGetSpawnMode.mockReturnValue('interactive');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({ binary: '/usr/bin/claude', args: ['-p'], env: {}, outputKind: 'stream-json' as const }),
      ) as never;
      mockHeadlessSpawn.mockImplementationOnce(() => {
        expect(knownQuickAgents().get('unattended')).toMatchObject({
          name: 'Review', owner: { kind: 'action', actionId: 'review' }, chain: ['review'],
        });
      });
      await spawnAgent({ agentId: 'unattended', projectPath: '/project', cwd: '/project', kind: 'quick', name: 'Review', quickOwner: { kind: 'action', actionId: 'review' }, chain: ['review'], mission: 'm', access: 'full_access', headless: true });
      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'skip-all' }));
      expect(mockHeadlessSpawn).toHaveBeenCalled();
      expect(mockPtySpawn).not.toHaveBeenCalled();
      delete (mockProvider as any).buildHeadlessCommand;
      untrackAgent('unattended');
    });

    it('fails an unattended quick agent rather than open a terminal when it has no headless run (#3033)', async () => {
      mockGetSpawnMode.mockReturnValue('interactive');
      mockProvider.buildHeadlessCommand = vi.fn(() => Promise.resolve(null)) as never;
      await expect(
        spawnAgent({ agentId: 'unattended', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'm', access: 'full_access', headless: true }),
      ).rejects.toThrow('Claude Code can’t run without a window, so this quick agent can’t start unattended.');
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(getAgentProjectPath('unattended')).toBeUndefined();
      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('propagates the original error after cleanup on spawn failure', async () => {
      const originalError = new Error('specific spawn error');
      mockProvider.buildSpawnCommand.mockRejectedValueOnce(originalError);

      await expect(
        spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'durable',
        })
      ).rejects.toThrow(originalError);
    });

    // Regression guard for Wave 10 #10: the MCP wake_agent path used to leave
    // agent cards stuck in the sleeping mascot view because nothing flipped
    // status from 'waking' → 'running'.  The renderer now subscribes to
    // AGENT_AWOKE; spawnAgent must broadcast it on every successful path so
    // any caller (renderer IPC, MCP tool, plugin) converges on the same state.
    it('broadcasts AGENT_AWOKE after a successful PTY spawn', async () => {
      mockBroadcastToAllWindows.mockClear();
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-awoke', 'agent-1');
    });

    it('forgets the last sleep reason once the agent is up (#5506)', async () => {
      noteLastSleepReason('agent-1', 'idle');
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });
      expect(lastSleepReason('agent-1')).toBeUndefined();
    });

    it('does not broadcast AGENT_AWOKE when spawn fails', async () => {
      mockBroadcastToAllWindows.mockClear();
      mockProvider.buildSpawnCommand.mockRejectedValueOnce(new Error('boom'));
      await expect(
        spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'durable',
        })
      ).rejects.toThrow('boom');
      expect(mockBroadcastToAllWindows).not.toHaveBeenCalledWith('agent:agent-awoke', 'agent-1');
    });

    it('broadcasts AGENT_AWOKE after a successful headless spawn', async () => {
      mockBroadcastToAllWindows.mockClear();
      mockGetSpawnMode.mockReturnValueOnce('headless');
      const mockBuildHeadlessCommand = vi.fn(() => Promise.resolve({
        binary: '/usr/local/bin/claude',
        args: ['-p', 'mission'],
        env: {},
        outputKind: 'stream-json' as const,
      }));
      (mockProvider as any).buildHeadlessCommand = mockBuildHeadlessCommand;
      try {
        await spawnAgent({
          agentId: 'agent-1',
          projectPath: '/project',
          cwd: '/project',
          kind: 'quick',
          mission: 'do thing',
        });
        expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-awoke', 'agent-1');
      } finally {
        delete (mockProvider as any).buildHeadlessCommand;
      }
    });
  });

  describe('MCP nonce stays in the CLI env (#2222)', () => {
    it('headless quick agent gets its own nonce and identity in its spawn env', async () => {
      mockGetSpawnMode.mockReturnValueOnce('headless');
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      const headlessProvider = mockProvider as unknown as { buildHeadlessCommand?: unknown };
      headlessProvider.buildHeadlessCommand = vi.fn(() => Promise.resolve({
        binary: '/usr/local/bin/claude', args: ['-p', 'mission'], env: {}, outputKind: 'stream-json' as const,
      }));
      try {
        await spawnAgent({ agentId: 'quick-1', projectPath: '/project', cwd: '/project/parent-wt', kind: 'quick', mission: 'do thing' });
        const nonce = getAgentNonce('quick-1');
        expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
        const env = mockHeadlessSpawn.mock.calls.at(-1)![4] as Record<string, string>;
        expect(env).toMatchObject({ CLUBHOUSE_AGENT_ID: 'quick-1', CLUBHOUSE_HOOK_NONCE: nonce, CLUBHOUSE_MCP_PORT: '23456' });
      } finally {
        delete headlessProvider.buildHeadlessCommand;
      }
    });

    it.each([
      ['claude-code', undefined],
      ['codex-cli', 'codex-cli'],
    ] as const)('%s PTY: the nonce is in the spawn env, not in the config or argv', async (_label, orchestrator) => {
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project/worktree',
        kind: 'durable',
        ...(orchestrator ? { orchestrator } : {}),
      });
      const nonce = getAgentNonce('agent-1')!;
      expect(nonce).toBeTruthy();
      const [, , , args, env] = mockPtySpawn.mock.calls[0] as unknown as [string, string, string, string[], Record<string, string>];
      expect(env).toMatchObject({ CLUBHOUSE_AGENT_ID: 'agent-1', CLUBHOUSE_HOOK_NONCE: nonce, CLUBHOUSE_MCP_PORT: '23456' });
      expect(args.join(' ')).not.toContain(nonce);
      // injectClubhouseMcp(cwd, agentId, port, conventions): no nonce argument.
      // Codex gets the bridge only as launch flags, never in .codex/config.toml (#1728).
      expect(mockInjectClubhouseMcp).toHaveBeenCalledTimes(orchestrator === 'codex-cli' ? 0 : 1);
      for (const injectArgs of mockInjectClubhouseMcp.mock.calls as unknown[][]) {
        expect(injectArgs.slice(0, 3)).toEqual(['/project/worktree', 'agent-1', 23456]);
        // Nothing decides whether it's injected: every agent gets the bridge.
        expect(injectArgs).toHaveLength(4);
        expect(JSON.stringify(injectArgs)).not.toContain(nonce);
      }
      // Codex takes MCP servers as `-c` launch flags built from this definition.
      if (orchestrator === 'codex-cli') expect(mockBuildClubhouseMcpDef).toHaveBeenCalled();
      for (const call of mockBuildClubhouseMcpDef.mock.calls as unknown[][]) {
        expect(call).toEqual([23456, 'agent-1']);
      }
    });
  });

  describe('CLUBHOUSE_MCP_PORT follows this bridge, not the base env (#2620)', () => {
    const spawnHeadless = async () => {
      mockGetSpawnMode.mockReturnValueOnce('headless');
      const headlessProvider = mockProvider as unknown as { buildHeadlessCommand?: unknown };
      headlessProvider.buildHeadlessCommand = vi.fn(() => Promise.resolve({
        binary: '/usr/local/bin/claude', args: ['-p', 'mission'], env: { CLUBHOUSE_MCP_PORT: '40001' }, outputKind: 'stream-json' as const,
      }));
      try {
        await spawnAgent({ agentId: 'quick-1', projectPath: '/project', cwd: '/project/wt', kind: 'quick', mission: 'do thing' });
      } finally {
        delete headlessProvider.buildHeadlessCommand;
      }
      return mockHeadlessSpawn.mock.calls.at(-1)![4] as Record<string, string>;
    };
    const spawnPty = async () => {
      (mockProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        binary: '/usr/local/bin/claude', args: [], env: { CLUBHOUSE_MCP_PORT: '40001' },
      });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/wt', kind: 'durable' });
      return mockPtySpawn.mock.calls.at(-1)![4] as unknown as Record<string, string>;
    };

    it.each([['headless', spawnHeadless], ['PTY', spawnPty]] as const)('%s: removed when there is no bridge', async (_label, spawn) => {
      const env = await spawn();
      expect(env).not.toHaveProperty('CLUBHOUSE_MCP_PORT');
      expect(env.CLUBHOUSE_HOOK_NONCE).toBeTruthy();
    });

    it.each([['headless', spawnHeadless], ['PTY', spawnPty]] as const)('%s: the bridge\'s port wins when there is one', async (_label, spawn) => {
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      expect((await spawn()).CLUBHOUSE_MCP_PORT).toBe('23456');
    });
  });

  describe('MCP arg injection ordering (spawnPtyAgent)', () => {
    it('inserts buildMcpArgs output before trailingArgs so a positional mission stays last', async () => {
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        binary: '/usr/local/bin/codex',
        args: ['--full-auto'],
        trailingArgs: ['Fix the bug'],
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
        mission: 'Fix the bug',
      });

      expect(mockPtySpawn).toHaveBeenCalledWith(
        'agent-1',
        '/project',
        '/usr/local/bin/codex',
        ['--full-auto', '-c', 'mcp_servers.clubhouse.command=node', 'Fix the bug'],
        expect.anything(),
        expect.any(Function),
        undefined,
      );
    });

    it('passes Codex hooks as launch flags before trailingArgs, with no hook file snapshotted (#1728)', async () => {
      const codex = mockCodexProvider as unknown as Record<string, unknown>;
      const caps = mockCodexProvider.getCapabilities;
      codex.getCapabilities = vi.fn(() => ({ ...caps(), hooks: true }));
      codex.writeHooksConfig = vi.fn(() => Promise.resolve());
      const buildHookArgs = vi.fn(() => ['-c', 'hooks.Stop=[]']);
      codex.buildHookArgs = buildHookArgs;
      mockIsHookServerEnabled.mockReturnValue(true);
      mockSnapshotFile.mockClear();
      mockStripClubhouseHooksFromFile.mockClear();
      mockGetHooksConfigPath.mockReturnValue('/project/.codex/hooks.json');
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        binary: '/usr/local/bin/codex',
        args: ['--full-auto'],
        trailingArgs: ['Fix the bug'],
      });
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'codex-cli', mission: 'Fix the bug' });
      } finally {
        codex.getCapabilities = caps;
        delete codex.writeHooksConfig;
        delete codex.buildHookArgs;
        mockGetHooksConfigPath.mockReturnValue('/project/.claude/settings.local.json');
      }
      expect(buildHookArgs).toHaveBeenCalledWith('http://127.0.0.1:12345/hook');
      // Older entries are stripped once per start, before the runtime is chosen.
      expect(mockStripClubhouseHooksFromFile).toHaveBeenCalledTimes(1);
      expect(mockStripClubhouseHooksFromFile).toHaveBeenCalledWith('/project/.codex/hooks.json');
      expect(mockPtySpawn.mock.calls.at(-1)![3]).toEqual(['--full-auto', '-c', 'mcp_servers.clubhouse.command=node', '-c', 'hooks.Stop=[]', 'Fix the bug']);
      for (const call of mockSnapshotFile.mock.calls) expect(String(call[1])).not.toContain(path.join('.codex', 'hooks.json'));
    });

    it.each(['chat', 'headless', 'terminal'] as const)('cleans up what an older Clubhouse left in .codex before a %s start, hooks off (#1728)', async (mode) => {
      const codex = mockCodexProvider as unknown as Record<string, unknown>;
      const caps = mockCodexProvider.getCapabilities;
      codex.getCapabilities = vi.fn(() => ({ ...caps(), hooks: true }));
      codex.writeHooksConfig = vi.fn(() => Promise.resolve());
      codex.buildHookArgs = vi.fn(() => []);
      mockIsHookServerEnabled.mockReturnValue(false);
      mockGetHooksConfigPath.mockReturnValue('/project/.codex/hooks.json');
      if (mode === 'headless') {
        mockGetSpawnMode.mockReturnValueOnce('headless' as never);
        codex.buildHeadlessCommand = vi.fn(() => Promise.resolve({ binary: 'codex', args: ['exec'], env: {}, outputKind: 'stream-json' as const }));
      }
      mockStripLegacyClubhouseBridgeToml.mockClear();
      mockStripClubhouseHooksFromFile.mockClear();
      mockTryStartChatAgent.mockClear();
      mockPtySpawn.mockClear();
      if (mode === 'chat') mockTryStartChatAgent.mockResolvedValueOnce(true);
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: mode === 'headless' ? 'quick' : 'durable', orchestrator: 'codex-cli', mission: 'Go' } as never);
      } finally {
        codex.getCapabilities = caps;
        delete codex.writeHooksConfig;
        delete codex.buildHookArgs;
        delete codex.buildHeadlessCommand;
        mockIsHookServerEnabled.mockReturnValue(true);
        mockGetHooksConfigPath.mockReturnValue('/project/.claude/settings.local.json');
        untrackAgent('agent-1');
      }
      expect(mockStripLegacyClubhouseBridgeToml).toHaveBeenCalledWith('/project', mockCodexProvider.conventions);
      expect(mockStripClubhouseHooksFromFile).toHaveBeenCalledWith('/project/.codex/hooks.json');
      // Before the runtime is chosen, so a chat start gets it too.
      if (mode === 'chat') {
        expect(mockTryStartChatAgent).toHaveBeenCalled();
        expect(mockPtySpawn).not.toHaveBeenCalledWith('agent-1', expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
        expect(mockStripClubhouseHooksFromFile.mock.invocationCallOrder[0]).toBeLessThan(mockTryStartChatAgent.mock.invocationCallOrder[0]);
      }
    });

    it('appends nothing extra when the provider has no trailingArgs', async () => {
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        binary: '/usr/local/bin/codex',
        args: ['--full-auto'],
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });

      expect(mockPtySpawn).toHaveBeenCalledWith(
        'agent-1',
        '/project',
        '/usr/local/bin/codex',
        ['--full-auto', '-c', 'mcp_servers.clubhouse.command=node'],
        expect.anything(),
        expect.any(Function),
        undefined,
      );
    });
  });

  describe('the Clubhouse MCP for every agent (#2610)', () => {
    const spawn = () => spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'codex-cli' });
    const withConfig = (config: Record<string, unknown>) =>
      mockGetDurableConfig.mockImplementation((async () => ({ id: 'agent-1', ...config })) as never);
    const flagsFromBuild = () => (mockCodexProvider.buildMcpArgs as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;

    beforeEach(() => {
      mockEnsureMcpBridge.mockClear();
      (mockCodexProvider.buildMcpArgs as ReturnType<typeof vi.fn>).mockClear();
      mockInjectClubhouseMcp.mockClear();
      mockPtySpawn.mockClear();
      mockMcpWaitReady.mockResolvedValue(23456);
      (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockResolvedValue({ binary: '/usr/local/bin/codex', args: ['--full-auto'] });
      vi.mocked(resolveProjectMcpServers).mockResolvedValue({ github: { command: 'gh' } } as never);
    });

    afterEach(() => {
      mockGetDurableConfig.mockReset();
      mockGetDurableConfig.mockImplementation(() => null);
      mockMcpWaitReady.mockReset();
      mockMcpWaitReady.mockImplementation(() => Promise.reject(new Error('MCP bridge server not started')));
      vi.mocked(resolveProjectMcpServers).mockReset();
      vi.mocked(resolveProjectMcpServers).mockResolvedValue({});
      (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockReset();
      untrackAgent('agent-1');
    });

    it.each([
      ['a plain agent', {}],
      ['a helper', { parentAgentId: 'orch-1' }],
      ['an agent with a saved mcpOverride false from before', { mcpOverride: false }],
    ])('gives %s the bridge and its project servers', async (_label, own) => {
      withConfig(own);
      await spawn();
      expect(mockEnsureMcpBridge).toHaveBeenCalled();
      // Codex's bridge is the launch flag, with nothing written to .codex/config.toml (#1728).
      expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();
      expect(mockSnapshotFile).not.toHaveBeenCalledWith('agent-1', path.join('/project', '.codex', 'config.toml'));
      expect(Object.keys(flagsFromBuild()!).sort()).toEqual(['clubhouse', 'github']);
    });

    it.each([
      ['a helper', { parentAgentId: 'orch-1' }, true],
      ['a plain agent', {}, false],
    ])('asks the CLI to start %s without its own sub-agents only when it is a helper (#3781)', async (_label, own, off) => {
      withConfig(own);
      await spawn();
      const opts = (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as Record<string, unknown>;
      if (off) expect(opts).toMatchObject({ noNativeSubagents: true });
      else expect(opts).not.toHaveProperty('noNativeSubagents');
    });

    it('tells the person through the setup notice when project MCP servers were left out (D10)', async () => {
      withConfig({});
      vi.mocked(resolveProjectMcpServers).mockImplementation((async (_p: string, _a: unknown, onNotice?: (m: string) => void) => {
        onNotice?.('left out');
        return {};
      }) as never);
      mockBroadcastToAllWindows.mockClear();
      await spawn();
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'left out');
    });

    it('tells the person through the setup notice when Codex launch flags left MCP env variables out (#2932)', async () => {
      withConfig({});
      const build = mockCodexProvider.buildMcpArgs as ReturnType<typeof vi.fn>;
      build.mockImplementationOnce((_servers: unknown, onNotice?: (m: string) => void) => {
        onNotice?.('env left out');
        return [];
      });
      mockBroadcastToAllWindows.mockClear();
      await spawn();
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'env left out');
    });

    it('gives a managed agent its own MCP servers and the bridge, a saved mcpOverride from before ignored (#2896)', async () => {
      withConfig({ mcpOverride: false, worktreePath: '/project/wt', managed: { version: 1, blocks: [], skills: [], mcps: ['part-github'] } });
      await spawn();
      expect(Object.keys(flagsFromBuild()!).sort()).toEqual(['clubhouse', 'github']);
    });

    describe('a quick agent started from a template (D25)', () => {
      const PROJECT = path.join(path.sep, 'work', 'project');
      const launch = (over: Record<string, unknown> = {}) => ({
        templateId: 'tpl', instructions: 'You are swift-otter.', servers: { workiq: { command: 'workiq' } }, skippedSkills: 0, missing: 0, ...over,
      });
      const quick = (extra: Record<string, unknown> = {}) => spawnAgent({
        agentId: 'quick-1', projectPath: PROJECT, cwd: PROJECT, kind: 'quick', orchestrator: 'codex-cli',
        mission: 'Fix it', systemPrompt: 'Write a summary.', managedTemplate: { id: 'tpl', agentName: 'swift-otter' }, ...extra,
      });
      beforeEach(() => {
        mockQuickLaunchFor.mockReset().mockResolvedValue(launch());
        (mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mockClear();
      });
      afterEach(() => {
        untrackAgent('quick-1');
      });

      it('puts the template\'s instructions first in the system prompt and its servers in the launch flags, in place of the project\'s', async () => {
        await quick();
        expect(mockQuickLaunchFor).toHaveBeenCalledWith(PROJECT, PROJECT, 'quick-1', { id: 'tpl', agentName: 'swift-otter' }, expect.objectContaining({ id: 'codex-cli' }));
        expect((mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].systemPrompt).toBe('You are swift-otter.\n\nWrite a summary.');
        expect(Object.keys(flagsFromBuild()!).sort()).toEqual(['clubhouse', 'workiq']);
        expect(resolveProjectMcpServers).not.toHaveBeenCalled();
      });

      it('always gets the bridge, which its hooks share the nonce with', async () => {
        await quick();
        expect(Object.keys(flagsFromBuild()!).sort()).toEqual(['clubhouse', 'workiq']);
        const env = mockPtySpawn.mock.calls.at(-1)![4] as Record<string, string>;
        expect(env.CLUBHOUSE_HOOK_NONCE).toBe(agentRegistry.get('quick-1')?.nonce);
      });

      it('fails the start when the template can\'t be read', async () => {
        mockQuickLaunchFor.mockRejectedValue(new Error('not_found'));
        await expect(quick()).rejects.toThrow('not_found');
        expect(mockPtySpawn).not.toHaveBeenCalled();
      });

      it('passes the template\'s servers to a headless run too, after its own flags', async () => {
        mockGetSpawnMode.mockReturnValueOnce('headless');
        const codex = mockCodexProvider as unknown as { buildHeadlessCommand?: unknown };
        codex.buildHeadlessCommand = vi.fn(() => Promise.resolve({ binary: 'codex', args: ['exec', 'prompt', '--json'], outputKind: 'stream-json' as const }));
        (mockCodexProvider.buildMcpArgs as ReturnType<typeof vi.fn>).mockClear();
        try {
          await quick();
        } finally {
          delete codex.buildHeadlessCommand;
        }
        expect(Object.keys(flagsFromBuild()!).sort()).toEqual(['clubhouse', 'workiq']);
        expect(flagsFromBuild()!.workiq).toEqual({ command: 'workiq' });
        expect(mockHeadlessSpawn.mock.calls.at(-1)![3]).toEqual(['exec', 'prompt', '--json', '-c', 'mcp_servers.clubhouse.command=node']);
      });

      it('leaves a quick agent without a template as it was', async () => {
        await quick({ managedTemplate: undefined });
        expect(mockQuickLaunchFor).not.toHaveBeenCalled();
        expect((mockCodexProvider.buildSpawnCommand as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].systemPrompt).toBe('Write a summary.');
      });
    });

    it('does not start a helper the bridge cannot serve, and says why', async () => {
      withConfig({ parentAgentId: 'orch-1' });
      mockMcpWaitReady.mockReset();
      mockMcpWaitReady.mockImplementation(() => Promise.reject(new Error('port in use')));
      await expect(spawn()).rejects.toThrow(/needs Clubhouse MCP to report to its orchestrator.*port in use/);
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('does not start a helper whose MCP config could not be written', async () => {
      withConfig({ parentAgentId: 'orch-1' });
      mockInjectClubhouseMcp.mockRejectedValueOnce(new Error('EACCES'));
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' })).rejects.toThrow(/needs Clubhouse MCP.*EACCES/);
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('still starts a plain agent whose bridge couldn\'t start, without the bridge', async () => {
      withConfig({});
      mockMcpWaitReady.mockReset();
      mockMcpWaitReady.mockImplementation(() => Promise.reject(new Error('MCP bridge server not started')));
      await spawn();
      expect(mockEnsureMcpBridge).toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
      expect(Object.keys(flagsFromBuild()!)).toEqual(['github']);
    });
  });

  describe('headless quick agents get the bridge too (D69)', () => {
    type HeadlessMock = { buildHeadlessCommand?: unknown; buildMcpArgs?: unknown; getCapabilities: ReturnType<typeof vi.fn> };
    const withHeadless = async (provider: HeadlessMock, orchestrator: string | undefined, binary: string) => {
      mockGetSpawnMode.mockReturnValueOnce('headless');
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      const caps = provider.getCapabilities;
      const hadMcpArgs = 'buildMcpArgs' in provider;
      const mcpArgs = vi.fn(() => ['--mcp-flag']);
      provider.getCapabilities = vi.fn(() => ({ ...caps(), headless: true }));
      provider.buildHeadlessCommand = vi.fn(() => Promise.resolve({ binary, args: ['-p', 'mission'], env: {}, outputKind: 'stream-json' as const }));
      if (orchestrator) provider.buildMcpArgs = mcpArgs;
      try {
        await spawnAgent({ agentId: 'quick-1', projectPath: '/project', cwd: '/project/parent-wt', kind: 'quick', mission: 'do thing', ...(orchestrator ? { orchestrator } : {}) } as never);
      } finally {
        provider.getCapabilities = caps;
        delete provider.buildHeadlessCommand;
        if (!hadMcpArgs) delete provider.buildMcpArgs;
        untrackAgent('quick-1');
      }
      return mcpArgs;
    };

    beforeEach(() => {
      mockInjectClubhouseMcp.mockClear();
      mockSnapshotFile.mockClear();
      mockBuildClubhouseMcpDef.mockClear();
      mockEnsureMcpBridge.mockClear();
    });

    it('Claude: the bridge goes in the folder\'s MCP config, snapshotted first and restored on exit', async () => {
      await withHeadless(mockProvider as unknown as HeadlessMock, undefined, '/usr/local/bin/claude');
      expect(mockSnapshotFile).toHaveBeenCalledWith('quick-1', path.join('/project/parent-wt', '.mcp.json'));
      expect(mockInjectClubhouseMcp).toHaveBeenCalledWith('/project/parent-wt', 'quick-1', 23456, mockClaudeConventions);
      expect(mockSnapshotFile.mock.invocationCallOrder[0]).toBeLessThan(mockInjectClubhouseMcp.mock.invocationCallOrder[0]);
      expect(mockHeadlessSpawn.mock.calls.at(-1)![3]).toEqual(['-p', 'mission']);
      const onExit = mockHeadlessSpawn.mock.calls.at(-1)![6] as (id: string) => void;
      mockRestoreForAgent.mockClear();
      onExit('quick-1');
      expect(mockRestoreForAgent).toHaveBeenCalledWith('quick-1');
    });

    it('does not inject the bridge until the config snapshot has resolved (#4475)', async () => {
      let release!: () => void;
      mockSnapshotFile.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      const started = withHeadless(mockProvider as unknown as HeadlessMock, undefined, '/usr/local/bin/claude');
      await vi.waitFor(() => expect(mockSnapshotFile).toHaveBeenCalledWith('quick-1', path.join('/project/parent-wt', '.mcp.json')));
      // The snapshot is still pending: nothing may be written into the folder yet.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();
      release();
      await started;
      expect(mockInjectClubhouseMcp).toHaveBeenCalledWith('/project/parent-wt', 'quick-1', 23456, mockClaudeConventions);
    });

    it.each([
      ['Codex', mockCodexProvider, 'codex-cli', '/usr/local/bin/codex'],
      ['Copilot', mockCopilotProvider, 'copilot-cli', '/usr/local/bin/copilot'],
    ] as const)('%s: the bridge is in the launch flags, after the command\'s own', async (_label, provider, orchestrator, binary) => {
      const mcpArgs = await withHeadless(provider as unknown as HeadlessMock, orchestrator, binary);
      expect(mcpArgs).toHaveBeenCalledTimes(1);
      expect(Object.keys((mcpArgs.mock.calls[0] as unknown[])[0] as Record<string, unknown>)).toEqual(['clubhouse']);
      expect(mockBuildClubhouseMcpDef).toHaveBeenCalledWith(23456, 'quick-1');
      expect(mockHeadlessSpawn.mock.calls.at(-1)![3]).toEqual(['-p', 'mission', '--mcp-flag']);
      // Codex reads MCP only from launch flags, so nothing goes in .codex/config.toml (#1728).
      if (orchestrator === 'codex-cli') expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();
      else expect(mockInjectClubhouseMcp).toHaveBeenCalledWith('/project/parent-wt', 'quick-1', 23456, provider.conventions);
    });

    it('starts without the bridge when it isn\'t up, after asking for it again', async () => {
      mockGetSpawnMode.mockReturnValueOnce('headless');
      const codex = mockCodexProvider as unknown as HeadlessMock;
      codex.buildHeadlessCommand = vi.fn(() => Promise.resolve({ binary: 'codex', args: ['exec'], env: {}, outputKind: 'stream-json' as const }));
      (mockCodexProvider.buildMcpArgs as ReturnType<typeof vi.fn>).mockClear();
      try {
        await spawnAgent({ agentId: 'quick-1', projectPath: '/project', cwd: '/project', kind: 'quick', orchestrator: 'codex-cli', mission: 'x' });
      } finally {
        delete codex.buildHeadlessCommand;
        untrackAgent('quick-1');
      }
      expect(mockEnsureMcpBridge).toHaveBeenCalled();
      expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();
      expect(mockCodexProvider.buildMcpArgs).not.toHaveBeenCalled();
      expect(mockHeadlessSpawn.mock.calls.at(-1)![3]).toEqual(['exec']);
    });
  });

  describe('a bridge that failed at app start is retried for every spawn', () => {
    beforeEach(() => mockEnsureMcpBridge.mockClear());

    it.each([
      ['a quick agent', 'quick'],
      ['a durable agent', 'durable'],
    ] as const)('%s asks for the bridge again', async (_label, kind) => {
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind, mission: 'x' });
      expect(mockEnsureMcpBridge).toHaveBeenCalledTimes(1);
    });

    it('a quick agent doesn\'t wait for or fail on a bridge that is still down', async () => {
      mockMcpWaitReady.mockImplementation(() => Promise.reject(new Error('port in use')));
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick', mission: 'x' });
      } finally {
        mockMcpWaitReady.mockImplementation(() => Promise.reject(new Error('MCP bridge server not started')));
      }
      expect(mockEnsureMcpBridge).toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
    });
  });

  describe('killAgent', () => {
    it('gives an accepted runtime independent event resources after its creation fence', async () => {
      let release!: () => void, later: Promise<unknown> | undefined;
      const event = new Promise<void>(resolve => { release = resolve; });
      mockGetSpawnMode.mockReturnValue('interactive');
      mockPtySpawn.mockImplementationOnce(async (...args) => {
        args[7].beforeCreate();
        later = event.then(() => captureRemoteManagementAuthority());
      });
      const projectPath = path.resolve('project');
      await withRemoteManagementAuthority(() => {},
        () => spawnAgent({ agentId: 'accepted-remote', projectPath, cwd: projectPath, kind: 'quick' }));
      release();
      expect(await later).toBeUndefined();
    });
    it('carries remote authority to the final PTY creation callback after native preparation', async () => {
      let live = true;
      mockGetSpawnMode.mockReturnValue('interactive');
      mockPtySpawn.mockImplementationOnce(async (...args) => {
        await Promise.resolve(); live = false;
        expect(args[7]?.beforeCreate).toBeTypeOf('function');
        args[7].beforeCreate();
      });
      const projectPath = path.resolve('project');
      await expect(withRemoteManagementAuthority(() => { if (!live) throw new RemoteManagementAuthorityError(); },
        () => spawnAgent({ agentId: 'remote-create', projectPath, cwd: projectPath, kind: 'quick' }))).rejects.toThrow('No further management effect');
    });

    it.each(['cancel', 'provider'] as const)('refuses revoked remote authority after the %s await without a local stop override', async stage => {
      let live = true;
      if (stage === 'cancel') mockCancelChatStart.mockImplementationOnce(async () => { await Promise.resolve(); live = false; return false; });
      else mockPeekProjects.mockImplementationOnce(async () => { await Promise.resolve(); live = false; return []; });
      await expect(withRemoteManagementAuthority(() => { if (!live) throw new RemoteManagementAuthorityError(); },
        () => killAgent('agent-1', path.resolve('project')))).rejects.toThrow('No further management effect');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    // #4447: the exit sent after a terminal quick agent's finished turn isn't a person's stop.
    it.each([
      ['a person\'s stop', {}, true, 'cancelled', 'cancelled'],
      ['the exit after a finished turn', { quickAutoExit: true }, false, 'completed', 'failed'],
    ] as const)('records %s on the quick run as stopped: %s', async (_name, opts, stopped, onZero, onNonZero) => {
      beginQuickAgentRun({ agentId: 'quick-auto', name: 'Quick', projectPath: '/project' });
      try {
        noteQuickAgentTurn('quick-auto', 'completed');
        await killAgent('quick-auto', '/project', undefined, 'user', opts);
        expect(!!knownQuickAgents().get('quick-auto')?.stopped).toBe(stopped);
        // What the phone's agent:completed and Actions then report for the exit.
        expect(quickAgentExitOutcome('quick-auto', 0)).toBe(onZero);
        expect(quickAgentExitOutcome('quick-auto', 137)).toBe(onNonZero);
      } finally {
        clearQuickAgentRuns();
      }
    });

    it('refuses a strict stop at entry before cancelling a chat start', async () => {
      await expect(killAgent('agent-1', '/project', undefined, 'user', {
        throwOnFailure: true, beforeStop: () => { throw new Error('restart authority changed'); },
      })).rejects.toThrow('restart authority changed');
      expect(mockCancelChatStart).not.toHaveBeenCalled();
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it.each(['cancel', 'provider'] as const)('rechecks strict stop authority after the %s await', async (stage) => {
      let permitted = true;
      if (stage === 'cancel') mockCancelChatStart.mockImplementationOnce(async () => { await Promise.resolve(); permitted = false; return false; });
      else mockPeekProjects.mockImplementationOnce(async () => { await Promise.resolve(); permitted = false; return []; });
      await expect(killAgent('agent-1', '/project', undefined, 'user', {
        throwOnFailure: true, beforeStop: () => { if (!permitted) throw new Error('restart authority changed'); },
      })).rejects.toThrow('restart authority changed');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it('calls gracefulKill with provider exit command', async () => {
      await killAgent('agent-1', '/project');
      expect(mockPtyGracefulKill).toHaveBeenCalledWith('agent-1', '/exit\r');
    });

    describe('waitForExit (restart with resume)', () => {
      it.each([true, false])('waits for a cancelled chat start’s capture only with waitForExit=%s (#5731)', async waitForExit => {
        const id = 'cancelled-chat-start';
        let release!: () => void;
        const write = new Promise<void>(resolve => { release = resolve; });
        mockCancelChatStart.mockImplementationOnce(async () => {
          trackSessionCapture(id, write);
          return true;
        });
        let settled = false;
        const killed = killAgent(id, '/project', undefined, 'user', { waitForExit }).then(() => { settled = true; });
        try {
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(settled).toBe(!waitForExit);
          expect(mockPtyGracefulKill).not.toHaveBeenCalled();
        } finally {
          release();
          await killed;
          await sessionCaptureFor(id);
        }
        expect(settled).toBe(true);
      });

      async function spawnDurable() {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', resume: true, sessionId: 'sess-1' });
        return mockPtySpawn.mock.calls[0][5] as (id: string, code: number, buffer?: string, killed?: boolean) => void;
      }

      it.each(['success', 'failure'] as const)('returns from a durable PTY exit before pending sleep persistence %s while the stop barrier waits', async disposition => {
        const onExit = await spawnDurable();
        let finish!: () => void, reject!: (error: Error) => void;
        mockUpdateDurableConfig.mockReturnValueOnce(new Promise<void>((done, fail) => { finish = done; reject = fail; }));
        // The PTY has exited already. Neither observable status nor callback return waits for bookkeeping.
        mockPtyIsRunning.mockReturnValue(false);
        expect(onExit('agent-1', 0)).toBeUndefined();
        expect(getAgentProjectPath('agent-1')).toBeUndefined();
        expect(isAgentRunning('agent-1')).toBe(false);
        const pending = sessionCaptureFor('agent-1'); expect(pending).toBeDefined();
        let settled = false; void pending!.then(() => { settled = true; }); await Promise.resolve(); expect(settled).toBe(false);
        expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { lastSleep: { reason: 'exited', at: expect.any(String) } });
        if (disposition === 'success') finish(); else reject(new Error('fixture sleep persistence failure'));
        await pending;
        expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: 'sess-1' }));
        if (disposition === 'failure') expect(mockAppLog).toHaveBeenCalledWith('core:agent', 'warn', 'Failed to save sleep reason', expect.any(Object));
      });

      it('resolves only after the PTY exited and its session id was persisted', async () => {
        const onExit = await spawnDurable();
        let persist!: () => void;
        mockAddSessionEntry.mockReturnValueOnce(new Promise<void>((r) => { persist = r; }));
        mockPtyIsRunning.mockReturnValueOnce(true);

        let settled = false;
        const killed = killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true }).then(() => { settled = true; });
        await vi.waitFor(() => expect(mockPtyGracefulKill).toHaveBeenCalled());
        expect(settled).toBe(false);

        // pty-manager order on a normal exit: exit callback, then broadcast.
        onExit('agent-1', 0);
        broadcastAgentExit('agent-1', 0);
        await Promise.resolve();
        expect(settled).toBe(false); // session entry not written yet

        persist();
        await killed;
        expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: 'sess-1' }));
      });

      it('also waits for the capture when the exit callback runs after the broadcast (SIGKILL path)', async () => {
        sessionCapable(mockProvider);
        const onExit = await spawnDurable();
        let persist!: () => void;
        mockAddSessionEntry.mockReturnValueOnce(new Promise<void>((r) => { persist = r; }));
        mockPtyIsRunning.mockReturnValueOnce(true);

        let settled = false;
        const killed = killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true }).then(() => { settled = true; });
        await vi.waitFor(() => expect(mockPtyGracefulKill).toHaveBeenCalled());

        broadcastAgentExit('agent-1', 1, '');
        onExit('agent-1', 1, 'To continue this session, run claude --resume 11111111-2222-3333-4444-555555555555', true);
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        persist();
        await killed;
      });

      it('ignores exits of other agents', async () => {
        await spawnDurable();
        mockPtyIsRunning.mockReturnValueOnce(true);
        let settled = false;
        const killed = killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true }).then(() => { settled = true; });
        await vi.waitFor(() => expect(mockPtyGracefulKill).toHaveBeenCalled());

        broadcastAgentExit('someone-else', 0);
        await Promise.resolve();
        expect(settled).toBe(false);

        broadcastAgentExit('agent-1', 0);
        await killed;
      });

      it('gives up after the timeout so a lost exit cannot wedge the switch', async () => {
        await spawnDurable();
        mockPtyIsRunning.mockReturnValueOnce(true);
        vi.useFakeTimers();
        try {
          const killed = killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true });
          await vi.advanceTimersByTimeAsync(12_000);
          await killed;
        } finally {
          vi.useRealTimers();
        }
      });

      it('returns at once when no PTY is running', async () => {
        mockPtyIsRunning.mockReturnValueOnce(false);
        await killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true });
        expect(mockPtyGracefulKill).toHaveBeenCalledWith('agent-1', '/exit\r');
      });

      it('rejects an unconfirmed exit when the caller must not delete or acknowledge', async () => {
        await spawnDurable();
        mockPtyIsRunning.mockReturnValueOnce(true);
        vi.useFakeTimers();
        try {
          const killed = killAgent('agent-1', '/project', undefined, 'user', { waitForExit: true, throwOnFailure: true });
          const rejected = expect(killed).rejects.toThrow('Timed out waiting for agent exit');
          await vi.advanceTimersByTimeAsync(12_000);
          await rejected;
        } finally { vi.useRealTimers(); }
      });
    });

    it('uses orchestrator from agentOrchestratorMap set at spawn time', async () => {
      await spawnAgent({
        agentId: 'agent-orch',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });
      await killAgent('agent-orch', '/project');
      expect(mockPtyGracefulKill).toHaveBeenCalledWith('agent-orch', '/quit\r');
    });

    it('uses tracked orchestrator from spawn rather than caller-provided', async () => {
      // Spawn with codex-cli orchestrator
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });

      // Kill without specifying orchestrator — should use the tracked one (codex-cli)
      await killAgent('agent-1', '/project');
      expect(mockPtyGracefulKill).toHaveBeenCalledWith('agent-1', '/quit\r');
    });

    it('uses tracked project-level orchestrator when spawned from settings', async () => {
      // Spawn with orchestrator resolved from project settings (codex-cli)
      mockPeekProjects.mockResolvedValue([{ path: '/project', orchestrator: 'codex-cli' }]);
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // Kill without specifying orchestrator — should use the tracked one (codex-cli)
      await killAgent('agent-1', '/project');
      expect(mockPtyGracefulKill).toHaveBeenCalledWith('agent-1', '/quit\r');
    });

    it('uses tracked headless runtime even if the manager lookup is stale', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      mockIsHeadless.mockReturnValue(false);

      await killAgent('test-headless', '/project');

      expect(mockHeadlessKill).toHaveBeenCalledWith('test-headless');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();

      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('does not reject when gracefulKill throws (process already dead)', async () => {
      mockPtyGracefulKill.mockImplementationOnce(() => { throw new Error('process already dead'); });
      await expect(killAgent('agent-1', '/project')).resolves.toBeUndefined();
    });

    it('reports a failed PTY stop to strict callers', async () => {
      mockPtyGracefulKill.mockImplementationOnce(() => { throw new Error('stop failed'); });
      await expect(killAgent('agent-1', '/project', undefined, 'user', { throwOnFailure: true })).rejects.toThrow('stop failed');
    });

    it('uses a known shell exit command and waits for its confirmed exit', async () => {
      mockPtyIsRunning.mockReturnValue(true);
      let settled = false;
      const killed = killAgent('plain-shell', '/shell-cwd', undefined, 'user', {
        waitForExit: true, throwOnFailure: true, exitCommand: 'exit\r',
      }).then(() => { settled = true; });
      await vi.waitFor(() => expect(mockPtyGracefulKill).toHaveBeenCalledWith('plain-shell', 'exit\r'));
      expect(settled).toBe(false);
      broadcastAgentExit('plain-shell', 0);
      await killed;
      expect(settled).toBe(true);
    });

    it('an old unknown wake result cannot untrack a different runtime with the same agent id', async () => {
      const { registerChatRuntime, clearChatRuntimes, getAgentRuntime } = await import('./agent-runtime');
      const original = { kind: 'chat', agentId: 'agent-1', isRunning: () => false };
      const replacement = { kind: 'chat', agentId: 'agent-1', isRunning: () => true };
      const unknown = Object.assign(new Error('Delivery unknown.'), { code: 'chat_input_outcome_unknown' });
      mockTryStartChatAgent.mockImplementationOnce(async params => {
        params.observeCandidate?.(original);
        registerChatRuntime(replacement as never); agentRegistry.setRuntime('agent-1', 'chat');
        throw unknown;
      });
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', mission: 'first prompt' })).rejects.toBe(unknown);
        expect(getAgentRuntime('agent-1')).toBe(replacement); expect(agentRegistry.get('agent-1')).toBeDefined();
      } finally { clearChatRuntimes(); }
    });

    it('uses confirmed process exit only for restart callers and lets an unconfirmed stop be retried', async () => {
      const { registerChatRuntime, clearChatRuntimes, getAgentRuntime } = await import('./agent-runtime');
      const stop = vi.fn(async () => {});
      const stopForRestart = vi.fn().mockResolvedValueOnce({ exitConfirmed: false }).mockResolvedValueOnce({ exitConfirmed: true });
      const runtime = { agentId: 'synthetic-restart', kind: 'chat', isRunning: () => true, stop, stopForRestart };
      registerChatRuntime(runtime as never);
      try {
        await expect(killAgent(runtime.agentId, '/project', undefined, 'user', { confirmRestartExit: true })).rejects.toThrow('has not exited');
        expect(getAgentRuntime(runtime.agentId)).toBe(runtime);
        expect(stop).not.toHaveBeenCalled();
        await killAgent(runtime.agentId, '/project', undefined, 'user', { confirmRestartExit: true });
        expect(stopForRestart).toHaveBeenCalledTimes(2);
        await killAgent(runtime.agentId, '/project');
        expect(stop).toHaveBeenCalledOnce();
        expect(stopForRestart).toHaveBeenCalledTimes(2);
      } finally { clearChatRuntimes(); }
    });

    it('cancels an opening chat start for Restart before launching anything else', async () => {
      mockCancelChatStart.mockResolvedValueOnce(true);
      await killAgent('opening-restart', '/project', undefined, 'user', { confirmRestartExit: true, throwOnFailure: true });
      expect(mockCancelChatStart).toHaveBeenLastCalledWith('opening-restart', { confirmRestartExit: true, throwOnFailure: true });
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it('treats a chat provider without confirmed-stop support as unconfirmed', async () => {
      const { registerChatRuntime, clearChatRuntimes } = await import('./agent-runtime');
      const stop = vi.fn(async () => {});
      registerChatRuntime({ agentId: 'synthetic-unsupported', kind: 'chat', isRunning: () => true, stop } as never);
      try {
        await expect(killAgent('synthetic-unsupported', '/project', undefined, 'user', { confirmRestartExit: true })).rejects.toThrow('has not exited');
        expect(stop).not.toHaveBeenCalled();
      } finally { clearChatRuntimes(); }
    });

    it('awaits the chat runtime stop instead of falling through to PTY shutdown', async () => {
      const { registerChatRuntime, clearChatRuntimes } = await import('./agent-runtime');
      let finish!: () => void;
      let exit!: () => void;
      const stop = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      registerChatRuntime({ agentId: 'chat-stop', kind: 'chat', isRunning: () => true, stop, onExit: (listener: () => void) => { exit = listener; return () => {}; } } as never);
      try {
        let settled = false;
        const killed = killAgent('chat-stop', '/project', undefined, 'user', { waitForExit: true, throwOnFailure: true })
          .then(() => { settled = true; });
        await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
        expect(stop).toHaveBeenCalledWith({ throwOnFailure: true });
        expect(settled).toBe(false);
        expect(mockPtyGracefulKill).not.toHaveBeenCalled();
        finish(); exit(); broadcastAgentExit('chat-stop', 0);
        await killed;
      } finally { clearChatRuntimes(); }
    });

    it('does not miss chat exit bookkeeping registered after stop resolves', async () => {
      const { registerChatRuntime, clearChatRuntimes } = await import('./agent-runtime');
      const stop = vi.fn(async () => {}); let release!: () => void;
      let exit!: () => void;
      registerChatRuntime({ agentId: 'chat-late-exit', kind: 'chat', isRunning: () => true, stop, onExit: (listener: () => void) => { exit = listener; return () => {}; } } as never);
      try {
        let settled = false;
        const killed = killAgent('chat-late-exit', '/project', undefined, 'user', { waitForExit: true, throwOnFailure: true }).then(() => { settled = true; });
        await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
        await Promise.resolve(); expect(settled).toBe(false); expect(sessionCaptureFor('chat-late-exit')).toBeUndefined();
        broadcastAgentExit('chat-late-exit', 0); await Promise.resolve(); expect(settled).toBe(false);
        trackSessionCapture('chat-late-exit', new Promise<void>(done => { release = done; }));
        exit();
        await Promise.resolve(); expect(settled).toBe(false);
        release(); await killed; expect(settled).toBe(true);
      } finally { release?.(); clearChatRuntimes(); }
    });

    it('releases the original chat exit subscription immediately when a strict stop fails', async () => {
      const { registerChatRuntime, clearChatRuntimes } = await import('./agent-runtime');
      const off = vi.fn(), stop = vi.fn(async () => { throw new Error('original stop failed'); });
      registerChatRuntime({ agentId: 'chat-stop-failure', kind: 'chat', isRunning: () => true, stop, onExit: () => off } as never);
      try {
        await expect(killAgent('chat-stop-failure', '/project', undefined, 'user', { waitForExit: true, throwOnFailure: true })).rejects.toThrow('original stop failed');
        expect(off).toHaveBeenCalledOnce(); expect(mockPtyGracefulKill).not.toHaveBeenCalled();
      } finally { clearChatRuntimes(); }
    });

    it('waits for a headless exit before confirming a strict stop', async () => {
      mockIsHeadless.mockReturnValue(true);
      let settled = false;
      const killed = killAgent('headless-stop', '/project', undefined, 'user', { waitForExit: true, throwOnFailure: true })
        .then(() => { settled = true; });
      await vi.waitFor(() => expect(mockHeadlessKill).toHaveBeenCalledWith('headless-stop'));
      expect(settled).toBe(false);
      broadcastAgentExit('headless-stop', 0);
      await killed;
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it('retains a headless registration when strict shutdown cannot confirm exit', async () => {
      vi.useFakeTimers();
      agentRegistry.register('headless-timeout', { projectPath: '/project', orchestrator: 'claude-code', runtime: 'headless' });
      mockIsHeadless.mockReturnValue(true);
      try {
        const stopped = expect(killAgent('headless-timeout', '/project', undefined, 'user', {
          waitForExit: true, throwOnFailure: true,
        })).rejects.toThrow('Timed out waiting for agent exit');
        await vi.advanceTimersByTimeAsync(12_000);
        await stopped;
        expect(agentRegistry.get('headless-timeout')?.projectPath).toBe('/project');
      } finally {
        untrackAgent('headless-timeout');
        vi.useRealTimers();
      }
    });

    it('does not reject for unknown orchestrator', async () => {
      await expect(killAgent('agent-1', '/project', 'nonexistent' as any)).resolves.toBeUndefined();
    });
  });

  describe('session capture on PTY exit (#2086)', () => {
    const DEAD = 'dead0000-0000-4000-8000-000000000000';
    const REAL = 'a1b2c3d4-0000-4000-8000-000000000001';
    type OnExit = (id: string, code: number, buffer?: string, killed?: boolean) => void;

    // What each CLI's terminal prints when told to resume a session it doesn't have.
    const providers = [
      { id: 'claude-code', provider: mockProvider, notFound: `No conversation found with session ID: ${DEAD}\r\n` },
      { id: 'codex-cli', provider: mockCodexProvider, notFound: `\x1b[31mError:\x1b[0m No saved session found with ID ${DEAD}. Run \`codex resume\` without an ID.\r\n` },
    ] as const;

    let config: { lastSessionId?: string };
    beforeEach(() => {
      config = { lastSessionId: DEAD };
      mockGetDurableConfig.mockImplementation(async () => ({ id: 'agent-1', runtimeMode: 'terminal', ...config }));
      mockUpdateSessionId.mockImplementation(async (_p: string, _a: string, id: string | null) => {
        if (id) config.lastSessionId = id; else delete config.lastSessionId;
      });
      mockAddSessionEntry.mockImplementation(async (_p: string, _a: string, entry: { sessionId: string }) => {
        config.lastSessionId = entry.sessionId;
      });
    });
    afterEach(() => {
      mockGetDurableConfig.mockReset();
      mockGetDurableConfig.mockReturnValue(null);
      mockAddSessionEntry.mockReset();
    });

    /** Wake the agent the way the renderer does: resume when it has a last session id. */
    async function wake(orchestrator: string): Promise<{ onExit: OnExit; resumedWith?: string }> {
      const resumedWith = config.lastSessionId;
      mockPtySpawn.mockClear();
      await spawnAgent({
        agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable',
        orchestrator: orchestrator as 'claude-code',
        resume: !!resumedWith, sessionId: resumedWith,
      });
      return { onExit: mockPtySpawn.mock.calls[0][5] as OnExit, resumedWith };
    }

    /** Let the exit handler's config writes finish. */
    const settle = () => vi.waitFor(() => expect(mockAppLog).toHaveBeenCalledWith('core:agent', expect.any(String), expect.stringMatching(/Captured|Cleared|No session ID|Resume failed/), expect.anything()));

    describe('a CLI that exits before it starts (#4619)', () => {
      const lastSleeps = () => (mockUpdateDurableConfig.mock.calls as unknown[][])
        .map((c) => (c[2] as { lastSleep?: unknown }).lastSleep).filter(Boolean);
      /** The Clubhouse MCP bridge is up for the next start (its mock is typed to reject). */
      const bridgeReady = () => (mockMcpWaitReady as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(23456);
      beforeEach(() => { mockUpdateDurableConfig.mockClear(); });

      it('is a start failure that names its trust question, which Clubhouse never answers', async () => {
        bridgeReady();
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, 'Quick safety check: Is this a project you created or one you trust?\r\n> 1. Yes, I trust this folder\r\n  2. No, exit\r\n');
        await vi.waitFor(() => expect(lastSleeps()).toEqual([expect.objectContaining({ reason: 'crashed', exitCode: 1, startFailure: 'trust_prompt' })]));
        // Nothing was typed into the CLI on the person's behalf.
        expect(mockAppLog).toHaveBeenCalledWith('core:agent', 'warn', 'The CLI exited before it started', expect.objectContaining({ meta: expect.objectContaining({ startFailure: 'trust_prompt' }) }));
      });

      it('is an ordinary crash once the CLI reached Clubhouse', async () => {
        bridgeReady();
        const { onExit } = await wake('claude-code');
        const { emitAgentMcpConnected } = await import('./clubhouse-mcp/connection-events');
        emitAgentMcpConnected('agent-1');
        onExit('agent-1', 1, 'Error: tool failed');
        await vi.waitFor(() => expect(lastSleeps()).toHaveLength(1));
        expect(lastSleeps()[0]).toEqual(expect.objectContaining({ reason: 'crashed', exitCode: 1 }));
        expect(lastSleeps()[0]).not.toHaveProperty('startFailure');
      });

      it('is not judged for a CLI that may connect later (Codex)', async () => {
        sessionCapable(mockCodexProvider);
        bridgeReady();
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 1, 'worked for a while\r\nError: stream closed\r\n');
        await vi.waitFor(() => expect(lastSleeps()).toHaveLength(1));
        expect(lastSleeps()[0]).toEqual(expect.objectContaining({ reason: 'crashed', exitCode: 1 }));
        expect(lastSleeps()[0]).not.toHaveProperty('startFailure');
      });

      it('is not judged without the Clubhouse MCP, which it could never reach', async () => {
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, 'Do you trust the files in this folder?');
        await vi.waitFor(() => expect(lastSleeps()).toHaveLength(1));
        expect(lastSleeps()[0]).not.toHaveProperty('startFailure');
      });
    });

    describe('where the start ended up (#4619)', () => {
      it('a chat resume of a session that is gone reports a new chat session and why', async () => {
        const { noteChatStartFailure } = await import('./agent-runtime/stale-session');
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        mockTryStartChatAgent.mockImplementationOnce(async (params: { agentId: string }) => {
          noteChatStartFailure(params.agentId, `No conversation found with session ID: ${DEAD}`);
          return 'terminal';
        }).mockImplementationOnce(async () => 'chat');
        const outcomes: unknown[] = [];
        try {
          mockPtySpawn.mockClear();
          await spawnAgent({
            agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable',
            orchestrator: 'claude-code', resume: true, sessionId: DEAD, onOutcome: (o) => outcomes.push(o),
          });
          expect(mockPtySpawn).not.toHaveBeenCalled();
          expect(outcomes).toEqual([{ runtime: 'chat', resumed: false, freshReason: 'session_not_found' }]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
        }
      });

      it('a chat agent that lands in the terminal says so and why', async () => {
        mockGetDurableConfig.mockImplementation(async () => ({ id: 'agent-1', ...config }));
        const features = await import('./experimental-settings');
        const enabled = vi.spyOn(features, 'isGraduatedFeatureOn').mockReturnValue(true);
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        mockTryStartChatAgent.mockImplementationOnce(async (...args: unknown[]) => {
          (args[5] as { terminalReason?: string }).terminalReason = 'Claude Code requires sign-in';
          return 'terminal';
        });
        const outcomes: unknown[] = [];
        try {
          const { resolveLaunchRuntimePreference } = await import('./agent-runtime/launch-runtime-preference');
          expect(resolveLaunchRuntimePreference('claude-code', undefined).mode).toBe('chat');
          await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'claude-code', onOutcome: (o) => outcomes.push(o) });
          expect(outcomes).toEqual([{ runtime: 'terminal', resumed: false, terminalFallback: 'Claude Code requires sign-in' }]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
          enabled.mockRestore();
        }
      });

      it('a chat start that failed with no terminal reports not_started and why', async () => {
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        mockTryStartChatAgent.mockImplementationOnce(async (...args: unknown[]) => {
          (args[5] as { failure?: string }).failure = "Antigravity chat didn't start: the bridge never authenticated";
          return 'failed';
        });
        const outcomes: unknown[] = [];
        try {
          mockPtySpawn.mockClear();
          await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'claude-code', onOutcome: (o) => outcomes.push(o) });
          expect(mockPtySpawn).not.toHaveBeenCalled();
          expect(outcomes).toEqual([{ runtime: 'not_started', resumed: false, notStarted: 'start_failed', failure: "Antigravity chat didn't start: the bridge never authenticated" }]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
        }
      });

      it('a cancelled start reports not_started', async () => {
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        mockTryStartChatAgent.mockImplementationOnce(async () => 'cancelled');
        const outcomes: unknown[] = [];
        try {
          mockPtySpawn.mockClear();
          await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'claude-code', onOutcome: (o) => outcomes.push(o) });
          expect(mockPtySpawn).not.toHaveBeenCalled();
          expect(outcomes).toEqual([{ runtime: 'not_started', resumed: false, notStarted: 'cancelled' }]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
        }
      });

      it('a terminal agent reports no fallback', async () => {
        const outcomes: unknown[] = [];
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'claude-code', resume: false, onOutcome: (o) => outcomes.push(o) });
        expect(outcomes).toEqual([{ runtime: 'terminal', resumed: false }]);
      });
    });

    for (const { id, provider, notFound } of providers) {
      describe(id, () => {
        beforeEach(() => sessionCapable(provider));

        it('a failed resume followed by a retry does not loop on made-up ids', async () => {
          const first = await wake(id);
          expect(first.resumedWith).toBe(DEAD);
          first.onExit('agent-1', 1, notFound);
          await vi.waitFor(() => expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null));
          expect(mockAddSessionEntry).not.toHaveBeenCalled();
          expect(config.lastSessionId).toBeUndefined();
          expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
            IPC.CHAT.RUNTIME_NOTICE, 'agent-1', expect.objectContaining({ code: 'resume_session_missing' }),
          );

          // The retry starts fresh and its real id is the one saved.
          const second = await wake(id);
          expect(second.resumedWith).toBeUndefined();
          second.onExit('agent-1', 0, `To continue this session, run ${id === 'codex-cli' ? 'codex' : 'claude --'}resume ${REAL}\r\n`);
          await vi.waitFor(() => expect(config.lastSessionId).toBe(REAL));
          expect(mockAddSessionEntry).toHaveBeenCalledTimes(1);
          expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL }));
        });

        it('a resume that exits non-zero at once without a message saves nothing and clears the id', async () => {
          const { onExit } = await wake(id);
          onExit('agent-1', 1, '\x1b[?25h\x1b[?2026l');
          await vi.waitFor(() => expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null));
          expect(mockAddSessionEntry).not.toHaveBeenCalled();
          expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
            IPC.CHAT.RUNTIME_NOTICE, 'agent-1', expect.objectContaining({ code: 'resume_failed' }),
          );
        });

        it('a fresh run without capture leaves the saved pointer but supplies negative exit evidence', async () => {
          noteSessionCaptureOutcome('agent-1', DEAD);
          await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: id as 'claude-code', resume: false });
          const onExit = mockPtySpawn.mock.calls.at(-1)![5] as OnExit;
          onExit('agent-1', 0, 'no session reported');
          await settle();
          expect(config.lastSessionId).toBe(DEAD);
          expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: null });
        });

        it('a successful run saves the id the CLI printed', async () => {
          config = {};
          const { onExit } = await wake(id);
          onExit('agent-1', 0, `resume ${REAL}`);
          await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
          expect(mockUpdateSessionId).not.toHaveBeenCalled();
          await vi.waitFor(() => expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: REAL }));
        });
      });
    }

    describe('a session another CLI made (#2593)', () => {
      const history = (orchestrator: string) => [{ sessionId: DEAD, startedAt: 'x', lastActiveAt: 'x', orchestrator }];

      it('starts fresh instead of asking the new CLI, even one with no store to check', async () => {
        sessionCapable(mockProvider);
        expect((mockProvider as Record<string, unknown>).hasSession).toBeUndefined();
        mockGetDurableConfig.mockImplementation(async () => ({ id: 'agent-1', runtimeMode: 'terminal', sessionHistory: history('codex-cli'), ...config }));
        await wake('claude-code');
        const spawnArgs = mockProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
        expect(spawnArgs.resume).toBe(false);
        expect(spawnArgs.sessionId).toBeUndefined();
        expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null);
      });

      it('still resumes its own', async () => {
        sessionCapable(mockProvider);
        mockGetDurableConfig.mockImplementation(async () => ({ id: 'agent-1', runtimeMode: 'terminal', sessionHistory: history('claude-code'), ...config }));
        await wake('claude-code');
        const spawnArgs = mockProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
        expect(spawnArgs.resume).toBe(true);
        expect(spawnArgs.sessionId).toBe(DEAD);
        expect(mockUpdateSessionId).not.toHaveBeenCalled();
      });
    });

    it('a resumed run that exits cleanly without printing an id keeps the resumed id', async () => {
      const { onExit } = await wake('claude-code');
      onExit('agent-1', 0, 'bye');
      await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: DEAD })));
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
    });

    it('a killed resume keeps its id even when it exits non-zero right away', async () => {
      const { onExit } = await wake('claude-code');
      onExit('agent-1', 1, '', true);
      await settle();
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
      expect(mockAddSessionEntry).not.toHaveBeenCalled();
      expect(config.lastSessionId).toBe(DEAD);
    });

    it('a resume that ran for a while before exiting non-zero keeps its id', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { onExit } = await wake('claude-code');
        vi.setSystemTime(Date.now() + 60_000);
        onExit('agent-1', 1, 'some crash');
        await settle();
        expect(mockUpdateSessionId).not.toHaveBeenCalled();
        expect(config.lastSessionId).toBe(DEAD);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores a "not found" message far back in a long session that exited cleanly', async () => {
      sessionCapable(mockProvider);
      const { onExit } = await wake('claude-code');
      onExit('agent-1', 0, `No conversation found with session ID: x\n${'.'.repeat(5000)}\nresume ${REAL}`);
      await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
    });

    it('opens the terminal fresh when chat could not resume because the session is gone', async () => {
      const { noteChatStartFailure } = await import('./agent-runtime/stale-session');
      const realStart = mockTryStartChatAgent.getMockImplementation()!;
      mockTryStartChatAgent.mockImplementationOnce(async (params: { agentId: string }) => {
        noteChatStartFailure(params.agentId, `RPC error: no rollout found for thread id ${DEAD}`);
        return 'terminal';
      });
      try {
        await wake('codex-cli');
        expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null);
        const spawnArgs = mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
        expect(spawnArgs.resume).toBe(false);
        expect(spawnArgs.sessionId).toBeUndefined();
      } finally {
        mockTryStartChatAgent.mockImplementation(realStart);
      }
    });

    it('keeps resuming in the terminal when chat failed for another reason', async () => {
      const { noteChatStartFailure } = await import('./agent-runtime/stale-session');
      mockTryStartChatAgent.mockImplementationOnce(async (params: { agentId: string }) => {
        noteChatStartFailure(params.agentId, "RPC request 'session/new' timed out after 30000ms");
        return 'terminal';
      });
      await wake('codex-cli');
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
      const spawnArgs = mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
      expect(spawnArgs).toMatchObject({ resume: true, sessionId: DEAD });
    });

    it('never resumes a quarantined session, whichever wake asked, and says so (#3240)', async () => {
      config.quarantinedSessionIds = [DEAD];
      mockBroadcastToAllWindows.mockClear();
      const { resumedWith } = await wake('codex-cli');
      expect(resumedWith).toBe(DEAD);
      const spawnArgs = mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
      expect(spawnArgs.resume).toBe(false);
      expect(spawnArgs.sessionId).toBeUndefined();
      // A terminal start says it where other runtime notices go, once.
      const blocked = mockBroadcastToAllWindows.mock.calls.filter((c) => c[0] === IPC.CHAT.RUNTIME_NOTICE && (c[2] as { code?: string }).code === 'resume_blocked');
      expect(blocked).toEqual([[IPC.CHAT.RUNTIME_NOTICE, 'agent-1', { level: 'warn', code: 'resume_blocked', message: RESUME_BLOCKED_NOTICE }]]);
      const { takeNextStartNotices } = await import('./agent-runtime/stale-session');
      expect(takeNextStartNotices('agent-1')).toEqual([]);
    });

    describe('Codex runs that print no id (#2132)', () => {
      beforeEach(() => sessionCapable(mockCodexProvider));

      it('saves the session the CLI recorded for this run', async () => {
        config = {};
        const findRunSession = vi.fn(async () => REAL);
        (mockCodexProvider as Record<string, unknown>).findRunSession = findRunSession;
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, '\x1b[?25h\x1b[?2026l');
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
        const [run] = findRunSession.mock.calls[0] as unknown as [{ cwd: string; startedAt: number; endedAt: number; resumedId?: string }];
        expect(run.cwd).toBe('/project');
        expect(run.endedAt).toBeGreaterThanOrEqual(run.startedAt);
        expect(run.resumedId).toBeUndefined();
      });

      it('passes the resumed id, and skips the lookup when the resume failed', async () => {
        const findRunSession = vi.fn(async () => DEAD);
        (mockCodexProvider as Record<string, unknown>).findRunSession = findRunSession;
        const first = await wake('codex-cli');
        first.onExit('agent-1', 0, 'bye');
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalled());
        expect(findRunSession.mock.calls[0]).toEqual([expect.objectContaining({ resumedId: DEAD })]);

        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          findRunSession.mockClear();
          const second = await wake('codex-cli');
          vi.setSystemTime(Date.now() + 60_000);
          second.onExit('agent-1', 1, 'crash');
          await settle();
          expect(findRunSession).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it('saves nothing when the store has no session for the run', async () => {
        config = {};
        (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => null);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, 'bye');
        await settle();
        expect(mockAddSessionEntry).not.toHaveBeenCalled();
      });

      it('starts fresh when the saved id has no rollout, and clears it', async () => {
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
        const { resumedWith } = await wake('codex-cli');
        expect(resumedWith).toBe(DEAD);
        expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null);
        expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
          IPC.CHAT.RUNTIME_NOTICE, 'agent-1', expect.objectContaining({ code: 'resume_session_missing' }),
        );
        const spawnArgs = mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
        expect(spawnArgs.resume).toBe(false);
        expect(spawnArgs.sessionId).toBeUndefined();
        expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).toMatchObject({ resume: false, sessionId: undefined });
      });

      it('keeps resuming when the rollout exists or the store can\'t be read', async () => {
        for (const answer of [true, undefined]) {
          mockUpdateSessionId.mockClear();
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => answer);
          await wake('codex-cli');
          expect(mockUpdateSessionId).not.toHaveBeenCalled();
          const spawnArgs = mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0] as { resume?: boolean; sessionId?: string };
          expect(spawnArgs).toMatchObject({ resume: true, sessionId: DEAD });
        }
      });
    });

    describe('never saving an id the CLI store lacks (#2156)', () => {
      beforeEach(() => sessionCapable(mockCodexProvider));

      it('drops a scraped id the store does not have and uses the run\'s real session', async () => {
        config = {};
        const SCRAPED = 'a27ef93a-2030-45fd-943e-6e07ac0a811c';
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => id !== SCRAPED);
        (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(SCRAPED);
        (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, `session: ${SCRAPED}`);
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
        expect(mockAddSessionEntry).not.toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: SCRAPED }));
      });

      it('does not save the resumed id on a clean exit when the store does not have it', async () => {
        // Present when the wake checked it, gone by the time the run ended
        const hasSession = vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValue(false);
        (mockCodexProvider as Record<string, unknown>).hasSession = hasSession;
        (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => null);
        const { onExit, resumedWith } = await wake('codex-cli');
        expect(resumedWith).toBe(DEAD);
        onExit('agent-1', 0, 'bye');
        await settle();
        expect(mockAddSessionEntry).not.toHaveBeenCalled();
      });

      it('drops a scraped id that is a real session from another cwd (#2172)', async () => {
        config = {};
        const OTHER = 'b0b0b0b0-0000-4000-8000-000000000002';
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => true);
        const hasSessionForCwd = vi.fn(async (id: string) => id !== OTHER);
        (mockCodexProvider as Record<string, unknown>).hasSessionForCwd = hasSessionForCwd;
        (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(OTHER);
        (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, `session: ${OTHER}`);
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
        expect(hasSessionForCwd).toHaveBeenCalledWith(OTHER, '/project');
        expect(mockAddSessionEntry).not.toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: OTHER }));
      });

      it('keeps a scraped id when the cwd check can\'t tell', async () => {
        config = {};
        (mockCodexProvider as Record<string, unknown>).hasSessionForCwd = vi.fn(async () => undefined);
        (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(REAL);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, `session: ${REAL}`);
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
      });

      it('saves the id the provider assigned a fresh session without searching for it', async () => {
        config = {};
        mockCodexProvider.buildSpawnCommand.mockResolvedValueOnce({ binary: 'copilot', args: ['--session-id', REAL], sessionId: REAL } as never);
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => undefined);
        const findRunSession = vi.fn(async () => DEAD);
        (mockCodexProvider as Record<string, unknown>).findRunSession = findRunSession;
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, 'bye');
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
        expect(findRunSession).not.toHaveBeenCalled();
        expect(mockCodexProvider.extractSessionId).not.toHaveBeenCalled();
      });

      it('falls back to the store when the assigned id was never created', async () => {
        config = {};
        const ASSIGNED = 'c0c0c0c0-0000-4000-8000-000000000003';
        mockCodexProvider.buildSpawnCommand.mockResolvedValueOnce({ binary: 'copilot', args: ['--session-id', ASSIGNED], sessionId: ASSIGNED } as never);
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => id !== ASSIGNED);
        (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, 'bye');
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
        expect(mockAddSessionEntry).not.toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: ASSIGNED }));
      });

      it('keeps a scraped id when the store can\'t tell', async () => {
        config = {};
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => undefined);
        (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(REAL);
        const { onExit } = await wake('codex-cli');
        onExit('agent-1', 0, `session: ${REAL}`);
        await vi.waitFor(() => expect(mockAddSessionEntry).toHaveBeenCalledWith('/project', 'agent-1', expect.objectContaining({ sessionId: REAL })));
      });
    });

    it('does not clear an id that a newer run has replaced', async () => {
      const { onExit } = await wake('claude-code');
      config.lastSessionId = REAL;
      onExit('agent-1', 1, `No conversation found with session ID: ${DEAD}`);
      await settle();
      await Promise.resolve();
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
      expect(config.lastSessionId).toBe(REAL);
    });

    describe('telemetry (#2305)', () => {
      let event: ReturnType<typeof vi.fn>;
      beforeEach(() => {
        event = vi.fn();
        setProducingRuntime({ level: 'standard', flow: (_n: string, _o: unknown, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
          step: (_n: string, fn: (s: unknown) => unknown) => fn({ set: () => {} }), count: vi.fn(), replaySpan: vi.fn(), event } as unknown as TelemetryRuntime);
      });
      afterEach(() => setProducingRuntime(null));

      /** Each recorded event of `name`, as key → value. */
      const recorded = (name: string) => event.mock.calls
        .filter(([n]) => n === name)
        .map(([, attrs]) => Object.fromEntries((attrs as Array<{ key: string; value: unknown }>).map((a) => [a.key, a.value])));
      const capture = (name = 'clubhouse.agent.session_capture') => vi.waitFor(() => {
        expect(recorded(name)).toHaveLength(1);
        return recorded(name)[0];
      });
      /** No exported value is a session id: only enums, the exit code and the (hashed) agent id. */
      const expectNoSessionIds = () => {
        for (const [, attrs] of event.mock.calls) {
          for (const a of attrs as Array<{ value: unknown }>) expect([DEAD, REAL]).not.toContain(a.value);
        }
      };

      it('a fresh run that printed its id: captured from the output, no resume outcome', async () => {
        sessionCapable(mockProvider);
        config = {};
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 0, `resume ${REAL}`);
        expect(await capture()).toEqual({
          'clubhouse.orchestrator': 'claude-code', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.agent.runtime': 'pty',
          'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'output_scrape', 'process.exit.code': 0,
        });
        expect(recorded('clubhouse.agent.resume_outcome')).toEqual([]);
        expectNoSessionIds();
      });

      it('a resume the CLI has no session for: resume_failed_no_session, cleared exit_not_found, failed_not_found', async () => {
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, `No conversation found with session ID: ${DEAD}\r\n`);
        expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'resume_failed_no_session', 'clubhouse.session.capture.source': 'none', 'process.exit.code': 1 });
        expect(await capture('clubhouse.agent.session_stale_cleared')).toEqual({
          'clubhouse.orchestrator': 'claude-code', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.session.stale.reason': 'exit_not_found',
        });
        expect(await capture('clubhouse.agent.resume_outcome')).toMatchObject({ 'clubhouse.agent.runtime': 'pty', 'clubhouse.session.resume.result': 'failed_not_found' });
        expectNoSessionIds();
      });

      it('a resume that quits at once: resume_failed_early_exit, cleared exit_early, failed_early_exit', async () => {
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, '\x1b[?25h');
        expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'resume_failed_early_exit' });
        expect(await capture('clubhouse.agent.session_stale_cleared')).toMatchObject({ 'clubhouse.session.stale.reason': 'exit_early' });
        expect(await capture('clubhouse.agent.resume_outcome')).toMatchObject({ 'clubhouse.session.resume.result': 'failed_early_exit' });
      });

      it('no stale-clear event when a newer run already replaced the id', async () => {
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        config.lastSessionId = REAL;
        onExit('agent-1', 1, `No conversation found with session ID: ${DEAD}`);
        await capture('clubhouse.agent.resume_outcome');
        expect(recorded('clubhouse.agent.session_stale_cleared')).toEqual([]);
      });

      it('a killed resume: kept_previous, and the resume counts as resumed', async () => {
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, '', true);
        expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'kept_previous', 'clubhouse.session.capture.source': 'none' });
        expect(await capture('clubhouse.agent.resume_outcome')).toMatchObject({ 'clubhouse.session.resume.result': 'resumed' });
      });

      it('a clean resumed exit with no printed id: captured from the resumed id', async () => {
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 0, 'bye');
        expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'resumed_id' });
      });

      describe('Codex and assigned ids', () => {
        beforeEach(() => sessionCapable(mockCodexProvider));

        it('captured from the CLI\'s run files', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, 'bye');
          expect(await capture()).toMatchObject({ 'clubhouse.orchestrator': 'codex-cli', 'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'run_store' });
        });

        it('captured from the id Clubhouse assigned the run', async () => {
          config = {};
          mockCodexProvider.buildSpawnCommand.mockResolvedValueOnce({ binary: 'copilot', args: ['--session-id', REAL], sessionId: REAL } as never);
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => true);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, 'bye');
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'assigned' });
        });

        it('an assigned id the CLI never created is not a rejected id', async () => {
          config = {};
          mockCodexProvider.buildSpawnCommand.mockResolvedValueOnce({ binary: 'copilot', args: ['--session-id', REAL], sessionId: REAL } as never);
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => null);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, 'bye');
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'kept_previous', 'clubhouse.session.capture.source': 'none' });
        });

        it('a made-up scraped id and nothing else: ignored_not_in_store (#2086)', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
          (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(DEAD);
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => null);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, `session: ${DEAD}`);
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'ignored_not_in_store', 'clubhouse.session.capture.source': 'none' });
          expectNoSessionIds();
        });

        it('a scraped id from another cwd and nothing else: ignored_foreign', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).hasSessionForCwd = vi.fn(async () => false);
          (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(REAL);
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => null);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, `session: ${REAL}`);
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'ignored_foreign' });
        });

        it('a rejected id followed by a real one is still captured', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => id !== DEAD);
          (mockCodexProvider.extractSessionId as ReturnType<typeof vi.fn>).mockReturnValueOnce(DEAD);
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, `session: ${DEAD}`);
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'run_store' });
        });

        it('persist_failed when the session entry can\'t be written', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => REAL);
          mockAddSessionEntry.mockRejectedValueOnce(new Error('EACCES'));
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, 'bye');
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'persist_failed', 'clubhouse.session.capture.source': 'run_store' });
        });

        it('capture_failed when the lookup throws', async () => {
          config = {};
          (mockCodexProvider as Record<string, unknown>).findRunSession = vi.fn(async () => { throw new Error('boom'); });
          const { onExit } = await wake('codex-cli');
          onExit('agent-1', 0, 'bye');
          expect(await capture()).toMatchObject({ 'clubhouse.session.capture.result': 'capture_failed' });
        });

        it('a saved id only a removed provider profile\'s store has: fresh, kept, nothing cleared (#2749)', async () => {
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
          const inStore = vi.fn(async () => true);
          (mockCodexProvider as Record<string, unknown>).hasSessionInStore = inStore;
          mockRemovedProfileStateDirs.mockResolvedValueOnce(['/old/codex-home']);
          mockCodexProvider.buildSpawnCommand.mockClear();
          const { resumedWith } = await wake('codex-cli');
          expect(resumedWith).toBeTruthy();
          expect(inStore).toHaveBeenCalledWith(resumedWith, '/old/codex-home');
          expect(mockCodexProvider.buildSpawnCommand.mock.calls.at(-1)![0]).toMatchObject({ resume: false });
          expect(recorded('clubhouse.agent.session_stale_cleared')).toEqual([]);
          expect(recorded('clubhouse.agent.resume_outcome')).toEqual([
            { 'clubhouse.orchestrator': 'codex-cli', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.session.resume.result': 'fresh_not_found' },
          ]);
          expect(config.lastSessionId).toBe(resumedWith);
        });

        it('a saved id the store lacks at wake: cleared store_missing, fresh_not_found', async () => {
          (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
          await wake('codex-cli');
          expect(recorded('clubhouse.agent.session_stale_cleared')).toEqual([
            { 'clubhouse.orchestrator': 'codex-cli', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.session.stale.reason': 'store_missing' },
          ]);
          expect(recorded('clubhouse.agent.resume_outcome')).toEqual([
            { 'clubhouse.orchestrator': 'codex-cli', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.session.resume.result': 'fresh_not_found' },
          ]);
        });
      });

      it('guided resume refuses a missing native session without falling back fresh', async () => {
        sessionCapable(mockCodexProvider);
        config.sessionHistory = [{ sessionId: DEAD, orchestrator: 'codex-cli' }];
        (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
        mockPtySpawn.mockClear();
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'codex-cli', resume: true, strictResume: true, sessionId: DEAD })).rejects.toThrow('resume_unverified');
        expect(mockPtySpawn).not.toHaveBeenCalled();
        expect(config.lastSessionId).toBe(DEAD);
      });

      it('chat could not resume a gone session: cleared chat_not_found, fresh_not_found in the terminal', async () => {
        const { noteChatStartFailure } = await import('./agent-runtime/stale-session');
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        mockTryStartChatAgent.mockImplementationOnce(async (params: { agentId: string }) => {
          noteChatStartFailure(params.agentId, `RPC error: no rollout found for thread id ${DEAD}`);
          return 'terminal';
        });
        try {
          await wake('codex-cli');
          expect(recorded('clubhouse.agent.session_stale_cleared')).toEqual([expect.objectContaining({ 'clubhouse.session.stale.reason': 'chat_not_found' })]);
          expect(recorded('clubhouse.agent.resume_outcome')).toEqual([
            expect.objectContaining({ 'clubhouse.agent.runtime': 'pty', 'clubhouse.session.resume.result': 'fresh_not_found' }),
          ]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
        }
      });

      it('chat could not resume a gone session: retries a fresh chat before the terminal', async () => {
        const { noteChatStartFailure } = await import('./agent-runtime/stale-session');
        const realStart = mockTryStartChatAgent.getMockImplementation()!;
        const resumes: Array<boolean | undefined> = [];
        mockTryStartChatAgent.mockImplementationOnce(async (params: { agentId: string; resume?: boolean }) => {
          resumes.push(params.resume);
          noteChatStartFailure(params.agentId, `RPC error: no rollout found for thread id ${DEAD}`);
          return 'terminal';
        }).mockImplementationOnce(async (params: { resume?: boolean }) => {
          resumes.push(params.resume);
          return 'chat';
        });
        try {
          mockPtySpawn.mockClear();
          await spawnAgent({
            agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable',
            orchestrator: 'codex-cli', resume: true, sessionId: DEAD,
          });
          expect(resumes).toEqual([true, false]);
          expect(mockPtySpawn).not.toHaveBeenCalled();
          expect(recorded('clubhouse.agent.session_stale_cleared')).toEqual([expect.objectContaining({ 'clubhouse.session.stale.reason': 'chat_not_found' })]);
          expect(recorded('clubhouse.agent.resume_outcome')).toEqual([
            expect.objectContaining({ 'clubhouse.agent.runtime': 'chat', 'clubhouse.session.resume.result': 'fresh_not_found' }),
          ]);
        } finally {
          mockTryStartChatAgent.mockImplementation(realStart);
        }
      });

      it('a wake the user started fresh although a session exists: fresh_user', async () => {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'claude-code', resume: false });
        expect(recorded('clubhouse.agent.resume_outcome')).toEqual([
          { 'clubhouse.orchestrator': 'claude-code', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.session.resume.result': 'fresh_user' },
        ]);
      });

      it('records nothing with telemetry off', async () => {
        setProducingRuntime(null);
        sessionCapable(mockProvider);
        const { onExit } = await wake('claude-code');
        onExit('agent-1', 1, `No conversation found with session ID: ${DEAD}`);
        await vi.waitFor(() => expect(mockUpdateSessionId).toHaveBeenCalledWith('/project', 'agent-1', null));
        expect(event).not.toHaveBeenCalled();
      });
    });
  });

  describe('unfinished creation (#2226)', () => {
    afterEach(() => mockGetDurableConfig.mockImplementation(() => null));

    it('refuses to start an agent that is still being created', async () => {
      mockGetDurableConfig.mockImplementation((async () => ({ id: 'agent-1', creation: { state: 'creating', startedAt: '2026-10-18T00:00:00.000Z' } })) as never);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' })).rejects.toThrow(/still being created/);
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('refuses to start an agent whose creation failed, with the reason', async () => {
      mockGetDurableConfig.mockImplementation((async () => ({ id: 'agent-1', creation: { state: 'failed', startedAt: '2026-10-18T00:00:00.000Z', reason: 'git said no.' } })) as never);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' })).rejects.toThrow(/could not be created: git said no\./);
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });
  });

  describe('a run the real pty-manager ends itself (#4354)', () => {
    const FIRST = 'a1b2c3d4-0000-4000-8000-0000000000a1';
    type Manager = typeof import('./pty-manager');
    let manager: Manager;

    beforeAll(async () => { manager = await vi.importActual<Manager>('./pty-manager'); });
    beforeEach(() => {
      sessionCapable(mockProvider);
      mockGetDurableConfig.mockImplementation(async () => ({ id: 'agent-1', runtimeMode: 'terminal' }));
      mockAddSessionEntry.mockResolvedValue(undefined);
      mockPtySpawn.mockImplementation((...args: Parameters<Manager['spawn']>) => manager.spawn(...args));
    });
    afterEach(async () => {
      vi.useRealTimers();
      manager.kill('agent-1');
      await whenSessionCapturesSettled();
      mockPtySpawn.mockReset();
      mockNodePtySpawn.mockReset();
      mockAddSessionEntry.mockReset();
      mockGetDurableConfig.mockReset();
      mockGetDurableConfig.mockReturnValue(null);
    });

    /** Wake the agent on a fake process and let it print `output`. */
    async function wake(output: string) {
      const proc = { pid: 4354, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
      mockNodePtySpawn.mockReturnValueOnce(proc);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      manager.resize('agent-1', 120, 30); // sends the pending command, so output is kept
      proc.onData.mock.calls[0][0](output);
      return proc;
    }
    const saved = () => mockAddSessionEntry.mock.calls.map((c) => (c[2] as { sessionId: string }).sessionId);

    it('saves the session id of a run still working when quit kills it', async () => {
      await wake(`To continue, resume: ${FIRST}\r\n`);
      vi.useFakeTimers();
      const quitting = manager.killAll();
      await vi.advanceTimersByTimeAsync(2000);
      await quitting;
      vi.useRealTimers();
      await whenSessionCapturesSettled();

      expect(saved()).toEqual([FIRST]);
      expect(mockRestoreForAgent).toHaveBeenCalledWith('agent-1');
      expect(agentRegistry.get('agent-1')).toBeUndefined();
    });

    it('releases the agent after a hard stop, so a later wake starts it', async () => {
      await wake('working');
      manager.kill('agent-1');
      expect(agentRegistry.get('agent-1')).toBeUndefined();
      await wake('working again');
      expect(manager.isRunning('agent-1')).toBe(true);
    });

    it('stays starting after spawnAgent returns until the real PTY flushes its pending command (#5341)', async () => {
      const { isAgentStarting } = await import('./agent-system');
      mockPtyIsRunning.mockImplementation(((id: string) => manager.isRunning(id)) as never);
      mockPtyHasPendingCommand.mockImplementation((id?: string) => !!id && manager.hasPendingCommand(id));
      const ready: string[] = [];
      const off = onAgentInputReady(id => { if (id === 'agent-1') ready.push(id); });
      const proc = { pid: 5341, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
      mockNodePtySpawn.mockReturnValueOnce(proc);
      try {
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
        expect(manager.isRunning('agent-1')).toBe(true);
        expect(manager.hasPendingCommand('agent-1')).toBe(true);
        expect(isAgentStarting('agent-1')).toBe(true);
        expect(ready).toEqual([]);
        proc.onData.mock.calls[0][0]('$ ');
        expect(manager.hasPendingCommand('agent-1')).toBe(false);
        expect(isAgentStarting('agent-1')).toBe(false);
        expect(ready).toEqual(['agent-1']);
      } finally {
        off();
        mockPtyIsRunning.mockReset().mockReturnValue(false);
        mockPtyHasPendingCommand.mockReset().mockReturnValue(false);
      }
    });

    it("saves a replaced run's session id and leaves the new run's registration and config alone", async () => {
      await wake(`To continue, resume: ${FIRST}\r\n`);
      mockRestoreForAgent.mockClear();
      mockUpdateDurableConfig.mockClear();
      const second = await wake('second run');
      await whenSessionCapturesSettled();

      expect(saved()).toEqual([FIRST]);
      expect(agentRegistry.get('agent-1')).toBeDefined();
      expect(mockRestoreForAgent).not.toHaveBeenCalled();
      expect(mockUpdateDurableConfig).not.toHaveBeenCalledWith('/project', 'agent-1', { lastSleep: expect.objectContaining({}) });

      second.onExit.mock.calls[0][0]({ exitCode: 0 });
      expect(agentRegistry.get('agent-1')).toBeUndefined();
      expect(mockRestoreForAgent).toHaveBeenCalledOnce();
    });
  });

  describe('sleep reason on PTY exit (#2104)', () => {
    it("drops the last sleep's reason when the agent wakes again", async () => {
      const slept = { id: 'agent-1', lastSleep: { reason: 'agent', at: '2026-10-17T00:00:00.000Z', by: 'PM' } };
      // All wake preflights see the same saved record; the next wake sees the cleared reason.
      mockGetDurableConfig.mockResolvedValue(slept as never);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { lastSleep: null });
      mockUpdateDurableConfig.mockClear();
      mockGetDurableConfig.mockReset();
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockUpdateDurableConfig).not.toHaveBeenCalled();
    });

    async function spawnDurable(): Promise<(id: string, code: number, buffer?: string, killed?: boolean) => void> {
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      return mockPtySpawn.mock.calls.at(-1)![5];
    }
    const saved = () => mockUpdateDurableConfig.mock.calls.map((c) => (c[2] as { lastSleep?: { reason: string; by?: string; exitCode?: number } }).lastSleep);

    it('records a Stop as the user, and sleep_agent with the caller', async () => {
      let onExit = await spawnDurable();
      await killAgent('agent-1', '/project');
      onExit('agent-1', 0, '', true);
      onExit = await spawnDurable();
      await killAgent('agent-1', '/project', undefined, 'agent_tool', { by: 'Clubhouse-PM' });
      onExit('agent-1', 0, '', true);
      await vi.waitFor(() => expect(saved()).toHaveLength(2));
      expect(saved()).toMatchObject([{ reason: 'user' }, { reason: 'agent', by: 'Clubhouse-PM' }]);
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEP_REASON, 'agent-1', expect.objectContaining({ reason: 'agent' }));
    });

    it('records a CLI that exited on its own, by exit code', async () => {
      let onExit = await spawnDurable();
      onExit('agent-1', 2, 'boom');
      onExit = await spawnDurable();
      onExit('agent-1', 0, 'bye');
      await vi.waitFor(() => expect(saved()).toHaveLength(2));
      expect(saved()).toMatchObject([{ reason: 'crashed', exitCode: 2 }, { reason: 'exited' }]);
    });

    it("records nothing for Clubhouse's own kill (quitting), and forgets a kill that found nothing running", async () => {
      const onExit = await spawnDurable();
      onExit('agent-1', 1, '', true);
      // A Stop for an agent that wasn't running leaves a request; the next run must not inherit it.
      await killAgent('agent-1', '/project');
      const next = await spawnDurable();
      next('agent-1', 3, 'crash');
      await vi.waitFor(() => expect(saved()).toHaveLength(1));
      expect(saved()).toMatchObject([{ reason: 'crashed', exitCode: 3 }]);
    });
  });

  describe('untrackAgent', () => {
    it('removes agent from all maps including nonce', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });
      expect(getAgentProjectPath('agent-1')).toBe('/project');
      expect(getAgentOrchestrator('agent-1')).toBe('codex-cli');
      expect(getAgentNonce('agent-1')).toBeDefined();

      untrackAgent('agent-1');
      expect(getAgentProjectPath('agent-1')).toBeUndefined();
      expect(getAgentOrchestrator('agent-1')).toBeUndefined();
      expect(getAgentNonce('agent-1')).toBeUndefined();
    });
  });

  describe('checkAvailability', () => {
    it('defaults to claude-code when no params', async () => {
      const result = await checkAvailability();
      expect(result.available).toBe(true);
      expect(mockProvider.checkAvailability).toHaveBeenCalled();
    });

    it('checks specific orchestrator', async () => {
      const result = await checkAvailability(undefined, 'codex-cli');
      expect(result.available).toBe(true);
    });

    it('returns error for unknown orchestrator', async () => {
      const result = await checkAvailability(undefined, 'nonexistent');
      expect(result.available).toBe(false);
      expect(result.error).toContain('Unknown orchestrator');
    });

    it('reads project-level orchestrator setting', async () => {
      mockReadFile.mockResolvedValueOnce(
        JSON.stringify({ orchestrator: 'codex-cli' })
      );
      await checkAvailability('/project');
      expect(mockCodexProvider.checkAvailability).toHaveBeenCalled();
    });
  });

  describe('getAvailableOrchestrators', () => {
    it('returns all registered providers with capabilities and runtime metadata', () => {
      const result = getAvailableOrchestrators();
      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({
        id: 'claude-code',
        displayName: 'Claude Code',
        shortName: 'CC',
        capabilities: expect.objectContaining({ headless: true }),
        conventions: mockClaudeConventions,
      });
      expect(result[1]).toMatchObject({
        id: 'codex-cli',
        displayName: 'Codex CLI',
        shortName: 'CX',
        capabilities: expect.objectContaining({ hooks: false }),
        conventions: expect.objectContaining({ configDir: '.codex' }),
      });
    });
  });

  describe('config pipeline integration', () => {
    it('calls snapshotFile before writeHooksConfig', async () => {
      const callOrder: string[] = [];
      mockSnapshotFile.mockImplementation((_agentId: string, file: string) => { callOrder.push(file.endsWith('settings.local.json') ? 'snapshot' : 'snapshot-mcp'); });
      mockProvider.writeHooksConfig.mockImplementation(() => {
        callOrder.push('writeHooks');
        return Promise.resolve();
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockSnapshotFile).toHaveBeenCalledWith('agent-1', '/project/.claude/settings.local.json');
      expect(callOrder.filter((c) => c !== 'snapshot-mcp')).toEqual(['snapshot', 'writeHooks']);
    });

    it('writes no hooks or MCP config until each snapshot has resolved (#4475)', async () => {
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      const releases: Array<() => void> = [];
      const pending = () => new Promise<void>((resolve) => { releases.push(resolve); });
      mockSnapshotFile.mockImplementationOnce(pending).mockImplementationOnce(pending);
      mockInjectClubhouseMcp.mockClear();
      mockProvider.writeHooksConfig.mockClear();
      const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };

      const started = spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      await flush();
      // The hooks snapshot is pending: neither the MCP snapshot nor any write has run.
      expect(releases).toHaveLength(1);
      expect(mockProvider.writeHooksConfig).not.toHaveBeenCalled();
      expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();

      releases[0]();
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      await flush();
      // The MCP snapshot is pending: the setup block that writes both files has not started.
      expect(mockProvider.writeHooksConfig).not.toHaveBeenCalled();
      expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();

      releases[1]();
      await started;
      expect(mockProvider.writeHooksConfig).toHaveBeenCalled();
      expect(mockInjectClubhouseMcp).toHaveBeenCalled();
    });

    it('passes onExit callback to pty spawn that calls restoreForAgent', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // pty spawn should have received an onExit callback as the 6th arg
      expect(mockPtySpawn).toHaveBeenCalled();
      const onExitCallback = mockPtySpawn.mock.calls[0][5];
      expect(typeof onExitCallback).toBe('function');

      // Simulate agent exit
      onExitCallback('agent-1', 0);
      expect(mockRestoreForAgent).toHaveBeenCalledWith('agent-1');
    });

    it('PTY onExit callback calls untrackAgent to clean up tracking state', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        orchestrator: 'codex-cli',
      });

      // Verify agent is tracked before exit
      expect(getAgentProjectPath('agent-1')).toBe('/project');
      expect(getAgentOrchestrator('agent-1')).toBe('codex-cli');
      expect(getAgentNonce('agent-1')).toBeDefined();

      // Simulate natural agent exit via PTY onExit callback
      const onExitCallback = mockPtySpawn.mock.calls[0][5];
      onExitCallback('agent-1', 0);

      // Verify agent tracking state is fully cleaned up
      expect(getAgentProjectPath('agent-1')).toBeUndefined();
      expect(getAgentOrchestrator('agent-1')).toBeUndefined();
      expect(getAgentNonce('agent-1')).toBeUndefined();
    });

    it('PTY onExit never invents a session id when the CLI reported none (#2086)', async () => {
      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      const onExitCallback = mockPtySpawn.mock.calls[0][5];
      onExitCallback('agent-1', 0);
      await Promise.resolve();

      expect(mockAddSessionEntry).not.toHaveBeenCalled();
      expect(mockUpdateSessionId).not.toHaveBeenCalled();
    });

    it('PTY onExit uses provider extractSessionId when available', async () => {
      // Make provider session-capable
      mockProvider.extractSessionId = vi.fn(() => 'provider-session-123');
      mockProvider.listSessions = vi.fn(async () => []);
      mockProvider.readSessionTranscript = vi.fn(async () => null);
      mockProvider.getCapabilities.mockReturnValue({
        headless: true, structuredOutput: false, hooks: true,
        sessionResume: true, permissions: false,
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      const onExitCallback = mockPtySpawn.mock.calls[0][5];
      // Pass buffer so extractSessionId can be called
      onExitCallback('agent-1', 0, 'Session ID: provider-session-123');

      await vi.waitFor(() => {
        expect(mockAddSessionEntry).toHaveBeenCalledWith(
          '/project',
          'agent-1',
          expect.objectContaining({
            sessionId: 'provider-session-123',
          }),
        );
      });
    });

    it('PTY onExit does NOT record session entry for quick agents', async () => {
      await spawnAgent({
        agentId: 'agent-quick',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
      });

      const onExitCallback = mockPtySpawn.mock.calls[0][5];
      onExitCallback('agent-quick', 0);

      // Flush microtasks for any async operations
      for (let i = 0; i < 16; i++) await Promise.resolve();
      expect(mockAddSessionEntry).not.toHaveBeenCalled();
    });

    it('headless onExit callback calls untrackAgent to clean up tracking state', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test mission',
      });

      // Verify agent is tracked before exit
      expect(getAgentProjectPath('test-headless')).toBe('/project');

      // Extract and invoke the onExit callback (7th argument, index 6)
      const onExitCallback = mockHeadlessSpawn.mock.calls[0][6];
      onExitCallback('test-headless', 0);

      // Verify agent tracking state is fully cleaned up
      expect(getAgentProjectPath('test-headless')).toBeUndefined();
      expect(getAgentOrchestrator('test-headless')).toBeUndefined();
      expect(getAgentNonce('test-headless')).toBeUndefined();
      expect(mockRestoreForAgent).toHaveBeenCalledWith('test-headless');
    });

    it('skips the hooks snapshot when provider does not support hooks, and still snapshots the MCP file', async () => {
      mockGetHooksConfigPath.mockReturnValueOnce(null);

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // The Clubhouse MCP always runs, so only the MCP file is snapshotted.
      expect(mockSnapshotFile.mock.calls.map(([, file]) => path.basename(file as string))).toEqual(['.mcp.json']);
    });
  });

  describe('headless spawn path', () => {
    beforeEach(() => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['-p', 'test mission', '--output-format', 'stream-json'],
          env: { CUSTOM_VAR: 'val' },
          outputKind: 'stream-json' as const,
        }),
      );
    });

    afterEach(() => {
      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('spawns via headless-manager when mode is headless and kind is quick', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project/worktree',
        kind: 'quick',
        mission: 'test mission',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-headless',
        '/project/worktree',
        '/usr/bin/claude',
        ['-p', 'test mission', '--output-format', 'stream-json'],
        expect.objectContaining({
          CUSTOM_VAR: 'val',
          CLUBHOUSE_AGENT_ID: 'test-headless',
        }),
        'stream-json',
        expect.any(Function),
        undefined, // commandPrefix
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // display observation of the created headless session
        expect.objectContaining({ provider: 'claude-code' }), // run settings, for the usage line
      );
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('does not spawn headless for an interactive quick agent (started from a phone)', async () => {
      await spawnAgent({
        agentId: 'test-interactive',
        projectPath: '/project',
        cwd: '/project/worktree',
        kind: 'quick',
        mission: 'test mission',
        interactive: true,
      });

      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
      expect(mockTryStartChatAgent.mock.calls.at(-1)?.[0]).toMatchObject({ agentId: 'test-interactive', kind: 'quick', interactive: true });
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('does not spawn headless for durable agents', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('falls back to PTY when buildHeadlessCommand returns null', async () => {
      (mockProvider.buildHeadlessCommand as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test mission',
      });

      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('falls back to PTY when provider lacks buildHeadlessCommand', async () => {
      delete (mockProvider as any).buildHeadlessCommand;

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test mission',
      });

      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('passes mission and systemPrompt to buildHeadlessCommand', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'do stuff',
        systemPrompt: 'be concise',
        model: 'opus',
      });

      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          mission: 'do stuff',
          systemPrompt: 'be concise',
          model: 'opus',
          agentId: 'test-headless',
          noSessionPersistence: true,
        }),
      );
    });

    it('passes allowedTools from quick defaults to buildHeadlessCommand', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          // The defaults follow the level (#3007): Ask first pre-allows only reading tools.
          allowedTools: ['Read'],
        }),
      );
    });

    it('passes explicit allowedTools over defaults to buildHeadlessCommand', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
        allowedTools: ['Bash(git:*)'],
      });

      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedTools: ['Bash(git:*)'],
        }),
      );
    });

    it('tracks headless agent and marks it as headless', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(isHeadlessAgent('test-headless')).toBe(true);
      expect(getAgentProjectPath('test-headless')).toBe('/project');
      expect(getAgentOrchestrator('test-headless')).toBe('claude-code');
    });

    it('passes commandPrefix to headless spawn', async () => {
      mockReadProjectAgentDefaults.mockReturnValue({ commandPrefix: '. ./init.sh' });

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      // commandPrefix is the 8th argument (index 7) to spawnHeadless
      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-headless',
        '/project',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        expect.any(String),
        expect.any(Function),
        '. ./init.sh',
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // display observation of the created headless session
        expect.objectContaining({ provider: 'claude-code' }), // run settings, for the usage line
      );
    });

    it('forwards the caller\'s beforeCreate fence into the headless spawn (#3613 P5)', async () => {
      const beforeCreate = vi.fn();
      await spawnAgent({
        agentId: 'test-headless-fenced',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
        beforeCreate,
      });
      expect(mockHeadlessSpawn.mock.calls.at(-1)![9]).toBe(beforeCreate);
    });

    it('headless onExit calls restoreForAgent and untrackAgent', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(getAgentProjectPath('test-headless')).toBe('/project');

      // Extract and invoke the onExit callback (7th argument, index 6)
      const onExitCallback = mockHeadlessSpawn.mock.calls[0][6];
      onExitCallback('test-headless', 0);

      expect(mockRestoreForAgent).toHaveBeenCalledWith('test-headless');
      expect(getAgentProjectPath('test-headless')).toBeUndefined();
      expect(getAgentOrchestrator('test-headless')).toBeUndefined();
    });

    it('passes freeAgentMode to buildHeadlessCommand', async () => {
      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
        freeAgentMode: true,
      });

      expect(mockProvider.buildHeadlessCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          freeAgentMode: true,
        }),
      );
    });
  });

  describe('managed agent delivery (#2896)', () => {
  // Independent QA3731 regression, copied with attribution from qa-provider-apply-v2.
    it.skipIf(!managedProviderPlatformCapability().supported)('QA3731 valid marked terminal resume reaches PTY after provenance verification', async () => {
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'terminal',
        managed: { version: 1, blocks: [], skills: [], mcps: [] }, providerTransition: { version: 2, provider: 'codex-cli' },
        lastSessionId: 'valid-native', sessionHistory: [{ sessionId: 'valid-native', orchestrator: 'codex-cli' }] });
      const { resolveLaunchRuntimePreference } = await import('./agent-runtime/launch-runtime-preference');
      expect(resolveLaunchRuntimePreference('codex-cli', 'terminal').mode).toBe('terminal');
      sessionCapable(mockCodexProvider);
      (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => true);
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli',
        resume: true, sessionId: 'valid-native' })).resolves.toBeUndefined();
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('QA3731 marked quarantined strict resume must refuse rather than create fresh', async () => {
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'terminal',
        managed: { version: 1, blocks: [], skills: [], mcps: [] }, providerTransition: { version: 2, provider: 'codex-cli' },
        lastSessionId: 'quarantined-native', quarantinedSessionIds: ['quarantined-native'],
        sessionHistory: [{ sessionId: 'quarantined-native', orchestrator: 'codex-cli' }] });
      mockMcpWaitReady.mockResolvedValueOnce(23456);
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli',
        resume: true, strictResume: true, sessionId: 'quarantined-native' })).rejects.toThrow(managedProviderPlatformCapability().supported ? 'resume_unverified' : 'managed_platform_unsupported');
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('strict chat resume still refuses a terminal fallback without clearing native history', async () => {
      const config = { id: 'agent-1', name: 'agent-1', orchestrator: 'codex-cli', runtimeMode: 'chat', lastSessionId: 'native',
        sessionHistory: [{ sessionId: 'native', orchestrator: 'codex-cli' }] };
      mockGetDurableConfig.mockReturnValue(config); sessionCapable(mockCodexProvider);
      (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => true);
      const { resolveLaunchRuntimePreference } = await import('./agent-runtime/launch-runtime-preference');
      const features = await import('./experimental-settings');
      const enabled = vi.spyOn(features, 'isGraduatedFeatureOn').mockReturnValue(true);
      try {
        expect(resolveLaunchRuntimePreference('codex-cli', 'chat').mode).toBe('chat');
        mockTryStartChatAgent.mockResolvedValueOnce('terminal');
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'codex-cli', resume: true, strictResume: true, sessionId: 'native' })).rejects.toThrow('resume_failed');
        expect(mockPtySpawn).not.toHaveBeenCalled(); expect(config.lastSessionId).toBe('native');
      } finally { enabled.mockRestore(); }
    });

    it('refuses an invalid durable transition before cleanup, managed delivery or runtime creation', async () => {
      const config = { id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli',
        managed: { version: 1, blocks: [], skills: [], mcps: [] }, providerTransition: { version: 2, provider: 'codex-cli' }, sessionHistory: [{ sessionId: 'keep' }] };
      mockGetDurableConfig.mockReturnValue(config);
      mockManagedProviderStartGuard.mockRejectedValueOnce(new Error('managed_transition_stale'));
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli' })).rejects.toThrow(managedProviderPlatformCapability().supported ? 'managed_transition_stale' : 'managed_platform_unsupported');
      expect(mockCleanupStaleJsonInTomlConfigs).not.toHaveBeenCalled(); expect(mockStripLegacyClubhouseBridgeToml).not.toHaveBeenCalled();
      expect(mockDeliverForSpawn).not.toHaveBeenCalled(); expect(mockPtySpawn).not.toHaveBeenCalled(); expect(mockTryStartChatAgent).not.toHaveBeenCalled();
      expect(config.sessionHistory).toEqual([{ sessionId: 'keep' }]);
    });
    it('never routes an unprepared strict v2 managed start into legacy delivery', async () => {
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', strictManagedDelivery: true })).rejects.toThrow(managedProviderPlatformCapability().supported ? 'managed_delivery_unsupported' : 'managed_platform_unsupported');
      expect(mockDeliverForSpawn).not.toHaveBeenCalled(); expect(mockPtySpawn).not.toHaveBeenCalled();
    });
    it.skipIf(!managedProviderPlatformCapability().supported)('still refuses an unprepared strict v2 read-only Codex terminal start without a marker (#5886)', async () => {
      mockDeliverForSpawn.mockClear(); mockPtySpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'terminal',
        managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true })).rejects.toThrow('managed_delivery_unsupported');
      expect(mockDeliverForSpawn).not.toHaveBeenCalled(); expect(mockPtySpawn).not.toHaveBeenCalled();
    });
    it.skipIf(!managedProviderPlatformCapability().supported)('delivers managed setup at wake for strict v2 managed chat and fails closed if delivery fails (#5886)', async () => {
      mockDeliverForSpawn.mockClear(); mockTryStartChatAgent.mockClear(); mockPtySpawn.mockClear();
      const features = await import('./experimental-settings');
      const enabled = vi.spyOn(features, 'isGraduatedFeatureOn').mockReturnValue(true);
      try {
        mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'chat',
          managed: { version: 1, blocks: ['b1'], skills: ['s1'], mcps: [] } });
        mockTryStartChatAgent.mockResolvedValueOnce('chat');
        const beforeCreate = vi.fn();
        await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true, beforeCreate });
        expect(mockDeliverForSpawn).toHaveBeenCalledWith('/project', expect.objectContaining({ id: 'agent-1' }), expect.objectContaining({ id: 'codex-cli' }));
        expect(mockTryStartChatAgent).toHaveBeenCalledWith(expect.objectContaining({ beforeCreate, strictManagedMcp: true }), expect.objectContaining({ id: 'codex-cli' }), undefined, expect.objectContaining({ id: 'agent-1' }), expect.any(Function), expect.any(Object));

        // Delivery failure under strictManagedDelivery must refuse rather than fall through.
        agentRegistry.untrack('agent-1');
        mockDeliverForSpawn.mockRejectedValueOnce(new Error('disk full'));
        mockTryStartChatAgent.mockClear();
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true })).rejects.toThrow('disk full');
        expect(mockTryStartChatAgent).not.toHaveBeenCalled();

        // Chat-configured strict v2 start must refuse terminal fallback and propagate chat failures.
        agentRegistry.untrack('agent-1');
        mockTryStartChatAgent.mockResolvedValueOnce('terminal');
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true })).rejects.toThrow('managed_delivery_unsupported');
        expect(mockPtySpawn).not.toHaveBeenCalled();

        agentRegistry.untrack('agent-1');
        mockTryStartChatAgent.mockResolvedValueOnce('failed');
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true })).rejects.toThrow('chat_start_failed');
        expect(mockPtySpawn).not.toHaveBeenCalled();

        // Launch wrapper must be refused before deliverForSpawn mutates the worktree.
        agentRegistry.untrack('agent-1');
        mockDeliverForSpawn.mockClear();
        mockReadLaunchWrapper.mockReturnValueOnce({ binary: 'wrap', separator: '--', orchestratorMap: {} } as never);
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true })).rejects.toThrow('managed_delivery_unsupported');
        expect(mockDeliverForSpawn).not.toHaveBeenCalled();
      } finally { enabled.mockRestore(); }
    });
    it.skipIf(!managedProviderPlatformCapability().supported)('delivers managed setup at wake for strict v2 managed agents with skills (#5886)', async () => {
      mockDeliverForSpawn.mockClear(); mockPtySpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'terminal',
        managed: { version: 1, blocks: ['b1'], skills: ['s1'], mcps: [] } });
      mockMcpWaitReady.mockResolvedValueOnce(23456 as never);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', strictManagedDelivery: true });
      expect(mockDeliverForSpawn).toHaveBeenCalledWith('/project', expect.objectContaining({ id: 'agent-1' }), expect.objectContaining({ id: 'codex-cli' }));
      expect(mockPtySpawn).toHaveBeenCalled();
    });
    it.skipIf(!managedProviderPlatformCapability().supported)('refuses strict v2 managed start when agentFile or agentSource is saved on config (#5886)', async () => {
      mockDeliverForSpawn.mockClear(); mockPtySpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'claude-code', runtimeMode: 'chat',
        agentFile: 'custom.md', managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'claude-code', strictManagedDelivery: true })).rejects.toThrow('managed_delivery_unsupported');
      expect(mockDeliverForSpawn).not.toHaveBeenCalled();
    });
    it.skipIf(!managedProviderPlatformCapability().supported)('uses read-only admission on ordinary wake and reaches the actual creation fence without native delivery writes', async () => {
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli',
        managed: { version: 1, blocks: [], skills: [], mcps: [] }, providerTransition: { version: 2, provider: 'codex-cli' } });
      const fence = vi.fn(); const created = vi.fn(); mockManagedProviderStartGuard.mockResolvedValueOnce(fence);
      mockMcpWaitReady.mockResolvedValueOnce(23456 as never);
      mockPtySpawn.mockImplementationOnce(async (...args) => { args[7]?.beforeCreate(); args[7]?.onCreated('exact-created-pty'); });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', onRuntimeCreated: created });
      expect(fence).toHaveBeenCalledTimes(2); expect(created).toHaveBeenCalledWith('exact-created-pty');
      expect(mockCleanupStaleJsonInTomlConfigs).not.toHaveBeenCalled(); expect(mockDeliverForSpawn).not.toHaveBeenCalled(); expect(mockInjectClubhouseMcp).not.toHaveBeenCalled();
    });
    it.each([['entry', false], ['entry', true], ['inner', false], ['inner', true], ['entry-unmanaged-marker', false]])('refuses Windows marked %s start resume=%s before probing or any launch effects', async (boundary, resume) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const config = { id: 'agent-1', name: 'agent-1', worktreePath: '/project/work', orchestrator: 'codex-cli', runtimeMode: 'terminal',
        managed: { version: 1, blocks: [], skills: [], mcps: [] }, providerTransition: { version: 2, provider: 'codex-cli' },
        lastSessionId: 'keep-native', sessionHistory: [{ sessionId: 'keep-native', orchestrator: 'codex-cli' }] };
      if (boundary === 'entry-unmanaged-marker') delete (config as { managed?: unknown }).managed;
      const before = structuredClone(config); mockGetDurableConfig.mockReturnValue(config);
      sessionCapable(mockCodexProvider); const hasSession = vi.fn(async () => true);
      (mockCodexProvider as Record<string, unknown>).hasSession = hasSession;
      Object.defineProperty(process, 'platform', { ...platform, value: boundary === 'inner' ? 'darwin' : 'win32' });
      if (boundary === 'inner') mockGetDurableConfig.mockImplementationOnce(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); return config; });
      try {
        await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project/work', kind: 'durable', orchestrator: 'codex-cli', resume: resume === true, sessionId: 'keep-native' })).rejects.toMatchObject({ code: 'managed_platform_unsupported' });
        expect(hasSession).not.toHaveBeenCalled(); expect(mockManagedProviderStartGuard).not.toHaveBeenCalled();
        expect((await import('./agent-config')).initializeDurableProject).not.toHaveBeenCalled();
        expect(mockCleanupStaleJsonInTomlConfigs).not.toHaveBeenCalled(); expect(mockStripLegacyClubhouseBridgeToml).not.toHaveBeenCalled();
        expect(mockDeliverForSpawn).not.toHaveBeenCalled(); expect(mockPtySpawn).not.toHaveBeenCalled(); expect(mockTryStartChatAgent).not.toHaveBeenCalled();
        expect(config).toEqual(before);
      } finally { Object.defineProperty(process, 'platform', platform); }
    });
    it('delivers a managed setup before the start', async () => {
      mockDeliverForSpawn.mockClear();
      const config = {
        id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1',
        managed: { version: 1, blocks: ['builtin-block-identity'], skills: [], mcps: [] },
      };
      mockGetDurableConfig.mockReturnValue(config);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockDeliverForSpawn).toHaveBeenCalledWith('/project', expect.objectContaining({ id: 'agent-1' }), expect.objectContaining({ id: 'claude-code' }));
    });

    it('keeps starting when delivery fails, and says why', async () => {
      mockDeliverForSpawn.mockRejectedValueOnce(new Error('disk full'));
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1',
        managed: { version: 1, blocks: [], skills: [], mcps: [] },
      });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'disk full');
    });

    it('does not start when delivery refuses the start (#3792)', async () => {
      const { ManagedStartRefused } = await import('./managed-agents/start-refused');
      const refusal = new ManagedStartRefused('antigravity_instructions_too_large', 'AGENTS.md would be 24,001 bytes');
      mockDeliverForSpawn.mockRejectedValueOnce(refusal);
      mockPtySpawn.mockClear(); mockTryStartChatAgent.mockClear();
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1',
        managed: { version: 1, blocks: [], skills: [], mcps: [] },
      });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' })).rejects.toBe(refusal);
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'AGENTS.md would be 24,001 bytes');
      expect(mockPtySpawn).not.toHaveBeenCalled(); expect(mockTryStartChatAgent).not.toHaveBeenCalled();
    });

    it('does not start when the copy before a Codex write could not be made (#3792)', async () => {
      const { ManagedStartRefused } = await import('./managed-agents/start-refused');
      const refusal = new ManagedStartRefused('antigravity_codex_backup_failed', 'Clubhouse couldn\'t keep a copy of AGENTS.md');
      mockDeliverForSpawn.mockRejectedValueOnce(refusal);
      mockPtySpawn.mockClear(); mockTryStartChatAgent.mockClear();
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1', orchestrator: 'codex-cli',
        managed: { version: 1, blocks: [], skills: [], mcps: [] },
      });
      await expect(spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', orchestrator: 'codex-cli' })).rejects.toBe(refusal);
      expect(mockPtySpawn).not.toHaveBeenCalled(); expect(mockTryStartChatAgent).not.toHaveBeenCalled();
    });

    it('still starts after a delivery error that is not a refusal', async () => {
      mockDeliverForSpawn.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'antigravity_instructions_too_large' }));
      mockPtySpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1',
        managed: { version: 1, blocks: [], skills: [], mcps: [] },
      });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('delivers to an agent from the start after it switches to managed (#2901)', async () => {
      mockDeliverForSpawn.mockClear();
      const legacy = { id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1', persona: 'qa' };
      mockGetDurableConfig.mockReturnValue(legacy);
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockDeliverForSpawn).not.toHaveBeenCalled();

      // Switch to managed saves a setup on the config and leaves the rest as it was.
      mockGetDurableConfig.mockReturnValue({ ...legacy, managed: { version: 1, blocks: ['agent-1-notes'], skills: [], mcps: [] } });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockDeliverForSpawn).toHaveBeenCalledTimes(1);
    });

    it('switches a legacy-configured agent to managed before anything is written, and starts it as managed (D59)', async () => {
      mockDeliverForSpawn.mockClear();
      mockMigrateAtSpawn.mockClear();
      const legacy = { id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1' };
      const managedConfig = { ...legacy, managed: { version: 1, blocks: ['agent-1-notes'], skills: [], mcps: [] } };
      mockGetDurableConfig.mockReturnValue(legacy);
      mockMigrateAtSpawn.mockImplementationOnce(async () => {
        // Nothing has been written into its folder yet.
        expect(mockDeliverForSpawn).not.toHaveBeenCalled();
        mockGetDurableConfig.mockReturnValue(managedConfig);
        return managedConfig;
      });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockMigrateAtSpawn).toHaveBeenCalledWith('/project', expect.objectContaining({ id: 'agent-1' }));
      expect(mockDeliverForSpawn).toHaveBeenCalledWith('/project', managedConfig, expect.objectContaining({ id: 'claude-code' }));

      // The next start is an ordinary managed one: no switch.
      mockMigrateAtSpawn.mockClear();
      mockDeliverForSpawn.mockClear();
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockMigrateAtSpawn).not.toHaveBeenCalled();
      expect(mockDeliverForSpawn).toHaveBeenCalledTimes(1);
    });

    it('starts the agent on the files in its folder when the switch fails or does not apply (D59, #2901)', async () => {
      mockDeliverForSpawn.mockClear();
      mockMigrateAtSpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1' });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockMigrateAtSpawn).toHaveBeenCalledTimes(1);
      expect(mockDeliverForSpawn).not.toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalled();
    });

    it('never asks to switch a quick agent', async () => {
      mockMigrateAtSpawn.mockClear();
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'quick' });
      expect(mockMigrateAtSpawn).not.toHaveBeenCalled();
    });

    it('does nothing for an agent that is not managed', async () => {
      mockDeliverForSpawn.mockClear();
      mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', worktreePath: '/project/.clubhouse/agents/agent-1' });
      await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable' });
      expect(mockDeliverForSpawn).not.toHaveBeenCalled();
    });
  });

  describe('killAgent spawn path routing', () => {
    it('kills headless agent via headless-manager', async () => {
      // Spawn a headless agent
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      await killAgent('test-headless', '/project');

      expect(mockHeadlessKill).toHaveBeenCalledWith('test-headless');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();

      // Clean up
      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('kills headless agent detected by headless-manager.isHeadless', async () => {
      mockIsHeadless.mockReturnValue(true);

      await killAgent('ext-headless', '/project');

      expect(mockHeadlessKill).toHaveBeenCalledWith('ext-headless');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it('untrackAgent is called after killing headless agent', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(getAgentProjectPath('test-headless')).toBe('/project');

      await killAgent('test-headless', '/project');

      expect(getAgentProjectPath('test-headless')).toBeUndefined();
      expect(getAgentOrchestrator('test-headless')).toBeUndefined();

      // Clean up
      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('does not reject when headless kill throws', async () => {
      mockIsHeadless.mockReturnValue(true);
      mockHeadlessKill.mockImplementation(() => { throw new Error('kill failed'); });

      await expect(killAgent('ext-headless', '/project')).resolves.toBeUndefined();
    });

    it('untrackAgent is called even when headless kill throws', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['--headless'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );

      await spawnAgent({
        agentId: 'test-headless',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(getAgentProjectPath('test-headless')).toBe('/project');

      mockHeadlessKill.mockImplementation(() => { throw new Error('kill failed'); });
      await killAgent('test-headless', '/project');

      // Agent should still be untracked despite kill failure
      expect(getAgentProjectPath('test-headless')).toBeUndefined();
      expect(getAgentOrchestrator('test-headless')).toBeUndefined();

      // Clean up
      delete (mockProvider as any).buildHeadlessCommand;
    });
  });

  describe('TOML config cleanup', () => {
    it('calls cleanupStaleJsonInTomlConfigs for TOML-format providers before spawn', async () => {
      await spawnAgent({
        agentId: 'codex-agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        orchestrator: 'codex-cli',
      });

      expect(mockCleanupStaleJsonInTomlConfigs).toHaveBeenCalledWith(
        '/project',
        mockCodexConventions,
      );
    });

    it('does not call cleanupStaleJsonInTomlConfigs for JSON-format providers', async () => {
      await spawnAgent({
        agentId: 'claude-agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
      });

      expect(mockCleanupStaleJsonInTomlConfigs).not.toHaveBeenCalled();
    });

    it('continues spawn even if cleanup fails', async () => {
      mockCleanupStaleJsonInTomlConfigs.mockRejectedValueOnce(new Error('cleanup failed'));

      await spawnAgent({
        agentId: 'codex-agent-2',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        orchestrator: 'codex-cli',
      });

      // Spawn should still proceed
      expect(mockPtySpawn).toHaveBeenCalled();
    });
  });

  describe('durable config fallback for agentFile / agentSource', () => {
    it('threads agentFile and agentSource from durable config to buildSpawnCommand', async () => {
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1',
        name: 'agent-1',
        agentFile: 'k8s-assistant',
        agentSource: '/home/user/.copilot/agents',
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          agentFile: 'k8s-assistant',
          agentSource: '/home/user/.copilot/agents',
        }),
      );
    });

    it('does not override caller-provided agentFile with durable config', async () => {
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1',
        name: 'agent-1',
        agentFile: 'stored-agent',
        agentSource: '/stored/path',
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
        agentFile: 'caller-agent',
      });

      expect(mockProvider.buildSpawnCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          agentFile: 'caller-agent',
        }),
      );
    });

    it('does not set agentFile/agentSource when durable config has none', async () => {
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1',
        name: 'agent-1',
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      const callArgs = mockProvider.buildSpawnCommand.mock.calls[0][0];
      expect(callArgs.agentFile).toBeUndefined();
      expect(callArgs.agentSource).toBeUndefined();
    });

    it('expands tilde in agentSource before passing to buildSpawnCommand (PTY path)', async () => {
      mockGetDurableConfig.mockReturnValue({
        id: 'agent-1',
        name: 'agent-1',
        agentFile: 'k8s-assistant',
        agentSource: '~/.copilot/agents',
      });

      await spawnAgent({
        agentId: 'agent-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      const callArgs = mockProvider.buildSpawnCommand.mock.calls[0][0];
      // agentFile is a name, never expanded
      expect(callArgs.agentFile).toBe('k8s-assistant');
      // agentSource must be tilde-expanded — must NOT contain a leading ~
      expect(callArgs.agentSource).toBe(path.join(os.homedir(), '.copilot/agents'));
      expect(callArgs.agentSource.startsWith('~')).toBe(false);
    });

    it('does not apply agentFile/agentSource fallback for kind: "quick"', async () => {
      // Even if a durable config exists with these fields, quick agents must not
      // receive them (the durable-config fallback block is gated on kind === "durable").
      mockGetDurableConfig.mockReturnValue({
        id: 'quick-1',
        name: 'quick-1',
        agentFile: 'should-not-leak',
        agentSource: '/should/not/leak',
      });

      await spawnAgent({
        agentId: 'quick-1',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'do a thing',
      });

      const callArgs = mockProvider.buildSpawnCommand.mock.calls[0][0];
      expect(callArgs.agentFile).toBeUndefined();
      expect(callArgs.agentSource).toBeUndefined();
    });
  });

  describe('expandHome', () => {
    const home = os.homedir();

    it('returns home dir for `~` alone', () => {
      expect(expandHome('~')).toBe(home);
    });

    it('expands `~/foo` to <home>/foo', () => {
      expect(expandHome('~/foo')).toBe(path.join(home, 'foo'));
    });

    it('expands `~\\foo` to <home>/foo (Windows-style)', () => {
      expect(expandHome('~\\foo')).toBe(path.join(home, 'foo'));
    });

    it('preserves absolute paths unchanged', () => {
      expect(expandHome('/abs/path')).toBe('/abs/path');
    });

    it('preserves relative paths unchanged', () => {
      expect(expandHome('relative/path')).toBe('relative/path');
    });

    it('does NOT expand a tilde that is not at the start', () => {
      expect(expandHome('foo~bar')).toBe('foo~bar');
      expect(expandHome('/foo/~/bar')).toBe('/foo/~/bar');
    });

    it('preserves an empty string', () => {
      expect(expandHome('')).toBe('');
    });
  });

  describe('launch wrapper validation', () => {
    const wrapperCfg = {
      binary: 'node',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      env: { WRAPPER_ENV_VAR: 'on' },
    };

    beforeEach(() => {
      mockReadLaunchWrapper.mockReturnValue(wrapperCfg);
      mockValidateWrapperConfig.mockReturnValue({ ok: true });
      mockApplyLaunchWrapper.mockImplementation(
        (_cfg: unknown, _id: string, binary: string, args: string[]) => ({ binary: '/wrapped/bin', args: ['--wrap', ...args] }),
      );
    });

    afterEach(() => {
      mockReadLaunchWrapper.mockReturnValue(undefined);
    });

    it('applies wrapper and merges wrapperConfig.env when validation passes (PTY)', async () => {
      await spawnAgent({
        agentId: 'agent-wrap-ok',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockValidateWrapperConfig).toHaveBeenCalled();
      expect(mockApplyLaunchWrapper).toHaveBeenCalled();
      expect(mockPtySpawn).toHaveBeenCalledWith(
        'agent-wrap-ok',
        '/project',
        '/wrapped/bin',
        expect.arrayContaining(['--wrap']),
        expect.objectContaining({ WRAPPER_ENV_VAR: 'on' }),
        expect.any(Function),
        undefined,
      );
    });

    it('skips wrapping and omits wrapper env when validation fails (PTY)', async () => {
      mockValidateWrapperConfig.mockReturnValue({ ok: false, reason: 'wrapper binary is not available on PATH' });

      await spawnAgent({
        agentId: 'agent-wrap-skip',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      // applyLaunchWrapper must NOT have been called
      expect(mockApplyLaunchWrapper).not.toHaveBeenCalled();

      // PTY spawn used the original binary, not the wrapped one
      const spawnCall = mockPtySpawn.mock.calls.find((c) => c[0] === 'agent-wrap-skip');
      expect(spawnCall).toBeDefined();
      expect(spawnCall![2]).toBe('/usr/local/bin/claude');
      // wrapperConfig.env must NOT leak through when validation failed
      expect(spawnCall![4]).not.toHaveProperty('WRAPPER_ENV_VAR');

      // Warning logged with the validation reason
      const warnCall = mockAppLog.mock.calls.find(
        (c) => c[1] === 'warn' && typeof c[2] === 'string' && c[2].includes('Skipping wrapper'),
      );
      expect(warnCall).toBeDefined();
      expect(warnCall![2]).toContain('not available on PATH');
      expect(warnCall![3]).toMatchObject({ meta: { agentId: 'agent-wrap-skip' } });
    });

    it('skips wrapping and omits wrapper env when validation fails (headless)', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockProvider.buildHeadlessCommand = vi.fn(() =>
        Promise.resolve({
          binary: '/usr/bin/claude',
          args: ['-p', 'mission'],
          env: {},
          outputKind: 'stream-json' as const,
        }),
      );
      mockValidateWrapperConfig.mockReturnValue({ ok: false, reason: 'wrapper plugin foo is not enabled' });

      await spawnAgent({
        agentId: 'headless-wrap-skip',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'mission',
      });

      expect(mockApplyLaunchWrapper).not.toHaveBeenCalled();

      const spawnCall = mockHeadlessSpawn.mock.calls.find((c) => c[0] === 'headless-wrap-skip');
      expect(spawnCall).toBeDefined();
      expect(spawnCall![2]).toBe('/usr/bin/claude');
      expect(spawnCall![4]).not.toHaveProperty('WRAPPER_ENV_VAR');

      const warnCall = mockAppLog.mock.calls.find(
        (c) => c[1] === 'warn' && typeof c[2] === 'string' && c[2].includes('Skipping wrapper'),
      );
      expect(warnCall).toBeDefined();
      expect(warnCall![2]).toContain('not enabled');

      delete (mockProvider as any).buildHeadlessCommand;
    });

    it('passes mcpConfigs to applyLaunchWrapper (PTY)', async () => {
      const testConfigs = { 'my-mcp': { port: '3000', verbose: 'true' } };
      mockReadMcpConfigs.mockReturnValue(testConfigs);
      mockReadDefaultMcps.mockReturnValue(['my-mcp']);

      await spawnAgent({
        agentId: 'agent-mcp-configs',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockApplyLaunchWrapper).toHaveBeenCalledWith(
        wrapperCfg,
        'claude-code',
        expect.any(String),
        expect.any(Array),
        ['my-mcp'],
        testConfigs,
      );
    });
  });

  describe('isAgentRunning / getRunningAgentIds', () => {
    it('reports running when a PTY session is live', () => {
      mockPtyIsRunning.mockImplementation((id: string) => id === 'pty_agent');
      expect(isAgentRunning('pty_agent')).toBe(true);
      expect(isAgentRunning('other')).toBe(false);
    });

    it('a plain shell running under an agent\'s id is not the agent running', async () => {
      const { registerShellSessionLookup } = await import('./pty-shell-sessions');
      mockPtyIsRunning.mockImplementation(((id: string) => id === 'durable_squatted' || id === 'pty_agent') as never);
      registerShellSessionLookup((id) => id === 'durable_squatted');
      try {
        expect(isAgentRunning('durable_squatted')).toBe(false);
        expect(isAgentRunning('pty_agent')).toBe(true);
        // The window's status read on project load: the agent shows asleep, so its terminal isn't opened on the shell.
        expect(getRunningAgentIds(['durable_squatted', 'pty_agent'])).toEqual(['pty_agent']);
      } finally { registerShellSessionLookup(() => false); }
    });

    it('reports running for headless sessions', () => {
      mockIsHeadless.mockImplementation((id: string) => id === 'headless_agent');
      expect(isAgentRunning('headless_agent')).toBe(true);
    });

    it('reports not running when no manager has a session', () => {
      expect(isAgentRunning('idle_agent')).toBe(false);
    });

    it('filters a candidate list to only the live agents', () => {
      mockPtyIsRunning.mockImplementation((id: string) => id === 'a');
      mockIsHeadless.mockImplementation((id: string) => id === 'b');
      expect(getRunningAgentIds(['a', 'b', 'c'])).toEqual(['a', 'b']);
    });

    it('returns an empty array when none are running', () => {
      expect(getRunningAgentIds(['x', 'y'])).toEqual([]);
    });
  });
});

describe('listSessions: saved ids the CLI store lacks (#2156)', () => {
  const entry = (id: string) => ({ sessionId: id, startedAt: '2026-10-17T00:00:00Z', lastActiveAt: '2026-10-17T01:00:00Z' });

  afterEach(() => notSessionCapable(mockCodexProvider));

  it('lists a quarantined session marked blocked (#3240)', async () => {
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli', quarantinedSessionIds: ['bad-1'] });
    mockGetSessionHistory.mockResolvedValue([entry('bad-1'), entry('good-1')]);
    const sessions = await listSessions('/project', 'durable_cp', 'codex-cli');
    expect(sessions.find((s) => s.sessionId === 'bad-1')).toMatchObject({ blocked: true });
    expect(sessions.find((s) => s.sessionId === 'good-1')).not.toHaveProperty('blocked');
  });

  it('hides missing provider history entries without rewriting the saved record', async () => {
    sessionCapable(mockCodexProvider);
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli', worktreePath: '/wt' });
    mockGetSessionHistory.mockResolvedValue([entry('dead-1'), entry('real-1'), entry('unknown-1')]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => (id === 'dead-1' ? false : id === 'real-1' ? true : undefined));

    const sessions = await listSessions('/project', 'durable_cp', 'codex-cli');

    expect(sessions.map((s) => s.sessionId).sort()).toEqual(['real-1', 'unknown-1']);
    expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
  });

  it('prunes nothing when the store can\'t tell (no store where it looked)', async () => {
    sessionCapable(mockCodexProvider);
    mockRemoveSessionEntries.mockClear();
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli' });
    mockGetSessionHistory.mockResolvedValue([entry('a-1'), entry('b-1')]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => undefined);
    const sessions = await listSessions('/project', 'durable_cp', 'codex-cli');
    expect(sessions.map((s) => s.sessionId).sort()).toEqual(['a-1', 'b-1']);
    expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
  });

  it('leaves another CLI\'s sessions out without pruning them, whether or not this CLI has a store (#2593)', async () => {
    sessionCapable(mockCodexProvider);
    mockRemoveSessionEntries.mockClear();
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli' });
    mockGetSessionHistory.mockResolvedValue([{ ...entry('claude-1'), orchestrator: 'claude-code' }, { ...entry('codex-1'), orchestrator: 'codex-cli' }]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => id === 'codex-1');

    const sessions = await listSessions('/project', 'durable_cp', 'codex-cli');

    expect(sessions.map((s) => s.sessionId)).toEqual(['codex-1']);
    expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
  });

  it('hides unavailable entries without pruning saved history, including removed provider profiles (#2749)', async () => {
    sessionCapable(mockCodexProvider);
    mockRemoveSessionEntries.mockClear();
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli' });
    mockGetSessionHistory.mockResolvedValue([entry('old-profile-1'), entry('dead-1'), entry('real-1')]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async (id: string) => id === 'real-1');
    const inStore = vi.fn(async (id: string, dir: string) => dir === '/old/codex-home' && id === 'old-profile-1');
    (mockCodexProvider as Record<string, unknown>).hasSessionInStore = inStore;
    mockRemovedProfileStateDirs.mockResolvedValue(['/old/codex-home']);
    try {
      const sessions = await listSessions('/project', 'durable_cp', 'codex-cli');
      expect(sessions.map((s) => s.sessionId)).toEqual(['real-1']);
      expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
      expect(mockRemovedProfileStateDirs).toHaveBeenCalledWith('codex-cli');
    } finally {
      mockRemovedProfileStateDirs.mockResolvedValue([]);
    }
  });

  it('keeps an entry when a removed profile\'s store can\'t be read (#2749)', async () => {
    sessionCapable(mockCodexProvider);
    mockRemoveSessionEntries.mockClear();
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli' });
    mockGetSessionHistory.mockResolvedValue([entry('old-profile-1')]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => false);
    (mockCodexProvider as Record<string, unknown>).hasSessionInStore = vi.fn(async () => undefined);
    mockRemovedProfileStateDirs.mockResolvedValue(['/old/codex-home']);
    try {
      await listSessions('/project', 'durable_cp', 'codex-cli');
      expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
    } finally {
      mockRemovedProfileStateDirs.mockResolvedValue([]);
    }
  });

  it('prunes nothing when every entry exists', async () => {
    sessionCapable(mockCodexProvider);
    mockRemoveSessionEntries.mockClear();
    mockGetDurableConfig.mockResolvedValue({ id: 'durable_cp', orchestrator: 'codex-cli' });
    mockGetSessionHistory.mockResolvedValue([entry('real-1')]);
    (mockCodexProvider as Record<string, unknown>).hasSession = vi.fn(async () => true);
    await listSessions('/project', 'durable_cp', 'codex-cli');
    expect(mockRemoveSessionEntries).not.toHaveBeenCalled();
  });
});

describe('spawnAccess (#2761)', () => {
  it('an explicit level wins', () => {
    expect(spawnAccess({ access: 'auto_edit', freeAgentMode: true }, { access: 'plan' }, 'skip-all')).toBe('auto_edit');
  });
  it('a durable agent starts at its saved level, migrating one saved before #2761', () => {
    expect(spawnAccess({}, { access: 'plan' }, 'skip-all')).toBe('plan');
    expect(spawnAccess({}, { freeAgentMode: true }, 'auto')).toBe('auto');
    expect(spawnAccess({}, { freeAgentMode: true }, 'skip-all')).toBe('full_access');
  });
  it('a legacy on/off that agrees with the saved level keeps it', () => {
    expect(spawnAccess({ freeAgentMode: false }, { access: 'auto_edit' }, 'skip-all')).toBe('auto_edit');
    expect(spawnAccess({ freeAgentMode: true }, { access: 'auto', freeAgentMode: true }, 'skip-all')).toBe('auto');
  });
  it('a restart entry\'s mode wins for an on level', () => {
    expect(spawnAccess({ freeAgentMode: true, permissionMode: 'skip-all' }, { access: 'auto', freeAgentMode: true }, 'auto')).toBe('full_access');
  });
  it('a quick agent starts at Ask first unless asked otherwise', () => {
    expect(spawnAccess({}, undefined, 'skip-all')).toBe('ask');
    expect(spawnAccess({ freeAgentMode: true }, undefined, 'auto')).toBe('auto');
  });
});

describe('helper launch ceiling on the normal spawn path', () => {
  const getAgentLaunchAccess = (id: string) => agentRegistry.get(id)?.launchAccess;
  const projectPath = path.join(path.sep, 'project');
  const helper = (extra: Record<string, unknown> = {}) => ({
    id: 'helper-1',
    name: 'helper',
    parentAgentId: 'orch-1',
    freeAgentMode: true,
    ...extra,
  });
  const lastBuild = () => (mockProvider.buildSpawnCommand.mock.calls.at(-1) as unknown as [{ freeAgentMode?: boolean; permissionMode?: string }] | undefined)?.[0];
  const wake = (extra: Record<string, unknown> = {}) =>
    spawnAgent({ agentId: 'helper-1', projectPath, cwd: projectPath, kind: 'durable', ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    mockMcpWaitReady.mockResolvedValue(23456);
    mockGetPermissionMode.mockReturnValue('skip-all');
    orchestratorLive = launchAccessFor('auto');
  });

  afterEach(() => {
    untrackAgent('helper-1');
    mockGetDurableConfig.mockReset();
    mockGetDurableConfig.mockImplementation(() => null);
  });

  it('a helper woken with no mode gets its Auto orchestrator\'s level, not the project\'s skip-all', async () => {
    mockGetDurableConfig.mockImplementation((async () => helper()) as never);
    await wake();
    expect(mockResolveHelperLaunchSettings).toHaveBeenCalledWith(projectPath, 'orch-1', { helperProvider: 'claude-code' });
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
    expect(getAgentLaunchAccess('helper-1')).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
  });

  it('a helper saved at Auto-accept edits starts at Ask first under a standard ceiling (#2761)', async () => {
    orchestratorLive = undefined;
    mockGetDurableConfig.mockImplementation((async () => helper({ freeAgentMode: undefined, access: 'auto_edit' })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, access: 'ask' });
  });

  it('a durable agent starts at its saved level, with the legacy pair derived and the mode at auto (#2761)', async () => {
    mockGetDurableConfig.mockImplementation((async () => ({ id: 'helper-1', name: 'plain', access: 'plan' })) as never);
    await wake({ freeAgentMode: false });
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'auto', access: 'plan' });
  });

  it('an agent saved before #2761 starts exactly as before, with the old mode below Free Agent Mode', async () => {
    mockGetDurableConfig.mockImplementation((async () => ({ id: 'helper-1', name: 'old' })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'skip-all', access: 'ask' });
  });

  it('a helper of an orchestrator at Plan starts at Plan, whatever it was saved at (#3000)', async () => {
    orchestratorLive = { ...launchAccessFor('standard'), access: 'plan' } as AgentLaunchAccess;
    mockGetDurableConfig.mockImplementation((async () => helper({ freeAgentMode: undefined, access: 'auto_edit' })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, access: 'plan' });
  });

  it('a helper saved at Plan stays at Plan when its ceiling lowers the legacy pair', async () => {
    orchestratorLive = undefined;
    mockGetDurableConfig.mockImplementation((async () => helper({ freeAgentMode: undefined, access: 'plan' })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, access: 'plan' });
  });

  it('a helper whose orchestrator is in another project gets the orchestrator\'s ceiling from there', async () => {
    const orchestratorProject = path.join(path.sep, 'orchestrator-project');
    mockGetDurableConfig.mockImplementation((async () => helper({ parentProjectPath: orchestratorProject })) as never);
    await wake();
    expect(mockFindParent).toHaveBeenCalledWith(projectPath, expect.objectContaining({ parentAgentId: 'orch-1', parentProjectPath: orchestratorProject }));
    expect(mockResolveHelperLaunchSettings).toHaveBeenCalledWith(orchestratorProject, 'orch-1', { helperProvider: 'claude-code' });
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
    expect(getAgentLaunchAccess('helper-1')).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
  });

  it('starts at standard when the orchestrator can\'t be found in any project', async () => {
    mockFindParent.mockResolvedValueOnce(null);
    mockGetDurableConfig.mockImplementation((async () => helper({ parentProjectPath: path.join(path.sep, 'gone') })) as never);
    await wake();
    expect(mockResolveHelperLaunchSettings).not.toHaveBeenCalled();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('also lowers an explicit skip-all a caller passes', async () => {
    mockGetDurableConfig.mockImplementation((async () => helper()) as never);
    await wake({ freeAgentMode: true, permissionMode: 'skip-all' });
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
  });

  it('starts at standard when the orchestrator isn\'t running', async () => {
    orchestratorLive = undefined;
    mockGetDurableConfig.mockImplementation((async () => helper()) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
    expect(getAgentLaunchAccess('helper-1')).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('starts at standard when the orchestrator can\'t be read', async () => {
    mockResolveHelperLaunchSettings.mockRejectedValueOnce(new Error('Orchestrator not found'));
    mockGetDurableConfig.mockImplementation((async () => helper()) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('holds the helper to the lower access start_helper asked for', async () => {
    orchestratorLive = launchAccessFor('bypass');
    mockGetDurableConfig.mockImplementation((async () => helper({ requestedAccess: 'auto' })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
  });

  it('keeps a lower level the caller passed', async () => {
    orchestratorLive = launchAccessFor('bypass');
    mockGetDurableConfig.mockImplementation((async () => helper({ freeAgentMode: false })) as never);
    await wake();
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'skip-all' });
  });

  it('a Copilot helper under an Auto orchestrator never gets --yolo', async () => {
    mockGetDurableConfig.mockImplementation((async () => helper({ orchestrator: 'copilot-cli' })) as never);
    await wake({ orchestrator: 'copilot-cli' });
    expect(mockResolveHelperLaunchSettings).toHaveBeenCalledWith(projectPath, 'orch-1', { helperProvider: 'copilot-cli' });
    // Any Free Agent Mode adds --yolo on Copilot, and Auto launch settings
    // carry it, so the ranking drops to standard: no --yolo, no --allow-all-tools.
    const launch = lastBuild();
    expect(launch).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
    expect(providerAccessLevel('copilot-cli', launch as AgentLaunchAccess)).toBe('standard');
    expect(getAgentLaunchAccess('helper-1')).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('a Copilot helper with its orchestrator asleep starts at standard', async () => {
    orchestratorLive = undefined;
    mockGetDurableConfig.mockImplementation((async () => helper({ orchestrator: 'copilot-cli' })) as never);
    await wake({ orchestrator: 'copilot-cli' });
    expect(lastBuild()).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('QA3686 control: refuses unreadable saved config when caller carries the restriction', async () => {
    mockGetDurableConfig.mockImplementation((async () => { throw new Error('EACCES agents.json'); }) as never);
    await expect(wake({ orchestrator: 'codex-cli', sandbox: 'read-only' })).rejects.toThrow('Cannot verify the saved execution policy');
    expect(mockPtySpawn).not.toHaveBeenCalled();
  });

  it('QA3686 adversarial: must fail closed on unreadable saved policy when normal wake omits it', async () => {
    mockGetDurableConfig.mockImplementation((async () => { throw new Error('EACCES agents.json'); }) as never);
    const result = await wake({ orchestrator: 'codex-cli', resume: true }).then(() => 'LAUNCHED', (e) => String(e));
    expect({ result, spawned: mockPtySpawn.mock.calls.length, launch: lastBuild() }).toMatchObject({
      result: expect.stringContaining('Cannot verify the saved execution policy'), spawned: 0,
    });
  });


  it('resumes the latest saved policy rather than a broader stale restart snapshot (#3686)', async () => {
    mockGetDurableConfig.mockImplementation((async () => ({ id: 'helper-1', name: 'plain', access: 'full_access', sandbox: 'read-only', approvalPolicy: 'on-request' })) as never);
    await wake({ orchestrator: 'codex-cli', resume: true, sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(lastBuild()).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request' });
  });

  it.each([false, true])('refuses a wake/resume=%s when the saved read-only record becomes unreadable (#3686)', async (resume) => {
    const saved = { id: 'helper-1', name: 'plain', sandbox: 'read-only', approvalPolicy: 'untrusted' };
    mockGetDurableConfig.mockImplementationOnce((async () => saved) as never);
    mockGetDurableConfig.mockImplementation((async () => { throw new Error('agents.json is unreadable'); }) as never);
    await expect(wake({ orchestrator: 'codex-cli', resume })).rejects.toThrow('Cannot verify the saved execution policy');
    expect(mockTryStartChatAgent).not.toHaveBeenCalled();
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockHeadlessSpawn).not.toHaveBeenCalled();
    expect(mockProvider.buildSpawnCommand).not.toHaveBeenCalled();
    expect(agentRegistry.get('helper-1')).toBeUndefined();
  });

  it.each([{ sandbox: 'unknown' }, { sandbox: null }, { approvalPolicy: 7 }, { approvalPolicy: null }])('refuses unparseable saved policy %j even when the caller overrides it (#3686)', async (policy) => {
    mockGetDurableConfig.mockImplementation((async () => ({ id: 'helper-1', name: 'plain', ...policy })) as never);
    await expect(wake({ orchestrator: 'codex-cli', sandbox: 'read-only', approvalPolicy: 'untrusted' })).rejects.toThrow('Cannot verify the saved execution policy');
    expect(mockTryStartChatAgent).not.toHaveBeenCalled();
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockHeadlessSpawn).not.toHaveBeenCalled();
  });

  it('hands the chat runtime the capped values', async () => {
    mockGetDurableConfig.mockImplementation((async () => helper()) as never);
    await wake({ freeAgentMode: true, permissionMode: 'skip-all' });
    expect(mockTryStartChatAgent).toHaveBeenCalled();
    expect(mockTryStartChatAgent.mock.calls.at(-1)![0]).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
  });

  it('leaves a durable agent that isn\'t a helper at the project setting', async () => {
    mockGetDurableConfig.mockImplementation((async () => ({ id: 'helper-1', name: 'plain', freeAgentMode: true })) as never);
    await wake();
    expect(mockResolveHelperLaunchSettings).not.toHaveBeenCalled();
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'skip-all' });
    expect(getAgentLaunchAccess('helper-1')).toMatchObject({ freeAgentMode: true, permissionMode: 'skip-all' });
  });

  it('leaves quick agents alone', async () => {
    await spawnAgent({ agentId: 'helper-1', projectPath, cwd: projectPath, kind: 'quick', freeAgentMode: true });
    expect(mockResolveHelperLaunchSettings).not.toHaveBeenCalled();
    expect(lastBuild()).toMatchObject({ freeAgentMode: true, permissionMode: 'skip-all' });
  });
});

describe('the MCP call gate is set before anything can call a tool', () => {
  const projectPath = path.join(path.sep, 'project');
  const id = 'gate-order';
  const start = (extra: Record<string, unknown> = {}) => spawnAgent({ agentId: id, projectPath, cwd: projectPath, kind: 'durable', ...extra });
  /** What the gate said at the moment the nonce arrived: the bridge refuses everything before that. */
  let atNonce: string[];
  let setNonce: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    atNonce = [];
    mockMcpWaitReady.mockResolvedValue(23456);
    const real = agentRegistry.setNonce.bind(agentRegistry);
    setNonce = vi.spyOn(agentRegistry, 'setNonce').mockImplementation((agentId: string, nonce: string) => {
      atNonce.push(mcpCallAccess(agentId, agentRegistry.get(agentId)?.projectPath));
      real(agentId, nonce);
    });
  });

  afterEach(() => {
    setNonce.mockRestore();
    untrackAgent(id);
    mockGetDurableConfig.mockReset();
    mockGetDurableConfig.mockImplementation(() => null);
  });

  it('an agent reads open when its nonce arrives, a helper and a saved mcpOverride false from before included', async () => {
    for (const config of [{ id, name: 'plain' }, { id, name: 'helper', parentAgentId: 'lead' }, { id, name: 'old', mcpOverride: false }]) {
      atNonce = [];
      mockGetDurableConfig.mockImplementation((async () => config) as never);
      await start();
      untrackAgent(id);
      expect(atNonce.length).toBeGreaterThan(0);
      expect(atNonce.every((access) => access === 'open')).toBe(true);
    }
  });

  it('goes before the chat runtime, which sets its nonce inside', async () => {
    mockGetDurableConfig.mockImplementation((async () => ({ id, name: 'legacy' })) as never);
    const atChat: string[] = [];
    // Stands in for the runtime, and goes on to the terminal as the real one can.
    mockTryStartChatAgent.mockImplementationOnce(async () => {
      atChat.push(mcpCallAccess(id, agentRegistry.get(id)?.projectPath));
      return 'terminal';
    });
    await start();
    expect(atChat).toEqual(['open']);
  });

  it('goes before a headless agent\'s nonce, with no config for a quick agent', async () => {
    mockGetSpawnMode.mockReturnValueOnce('headless');
    mockMcpWaitReady.mockResolvedValueOnce(23456);
    const headless = mockProvider as unknown as { buildHeadlessCommand?: unknown };
    headless.buildHeadlessCommand = vi.fn(async () => ({ binary: '/usr/bin/claude', args: [], env: {} }));
    try {
      await start({ kind: 'quick', mission: 'do thing' });
      expect(mockHeadlessSpawn).toHaveBeenCalled();
    } finally {
      delete headless.buildHeadlessCommand;
    }
    expect(mockSetMcpCaller).toHaveBeenCalledWith('quick', id, projectPath);
    expect(setNonce.mock.invocationCallOrder[0]).toBeGreaterThan(mockSetMcpCaller.mock.invocationCallOrder[0]);
  });

  it('refuses an unreadable config before a nonce or any runtime can start', async () => {
    mockGetDurableConfig.mockImplementation((async () => { throw new Error('unreadable'); }) as never);
    await expect(start()).rejects.toThrow('Cannot verify the saved execution policy');
    expect(mockSetMcpCaller).not.toHaveBeenCalled();
    expect(atNonce).toEqual([]);
    expect(mockTryStartChatAgent).not.toHaveBeenCalled();
    expect(mockPtySpawn).not.toHaveBeenCalled();
  });

  it('a readable legacy row with no policies keeps the existing open gate', async () => {
    const config = { id, name: 'legacy' };
    mockGetDurableConfig.mockImplementation((async () => config) as never);
    await start();
    expect(mockSetMcpCaller).toHaveBeenCalledWith('config', id, projectPath, config);
    expect(atNonce.every((access) => access === 'open')).toBe(true);
  });
});


describe('runtime preference from the launch plan (#5462)', () => {
  const CASES = [...RUNTIME_PREFERENCE_CASES, ...CHAT_DRIVER_PREFERENCE_CASES];
  const CLIS = [...new Set(CASES.map((c) => c.provider))];
  const TERMINAL = 'reached the terminal';
  const providers = new Map<string, unknown>(
    [mockProvider, mockCodexProvider, mockCopilotProvider].map((p): [string, unknown] => [p.id, p]),
  );
  /** The exact object: no `driver` key when there is none. */
  const expected = (c: Pick<RuntimePreferenceCase, 'mode' | 'driver'>) => (c.driver ? { mode: c.mode, driver: c.driver } : { mode: c.mode });
  const casesFor = (provider: string): RuntimePreferenceCase[] => CASES.filter((c) => c.provider === provider);

  let chatEnabled: boolean;
  let providerRuntime: ChatRuntimeSettings;
  let settingsReads: number;
  function use(enabled: boolean, settings: ChatRuntimeSettings): void {
    chatEnabled = enabled; providerRuntime = settings; settingsReads = 0;
  }
  function save(config: Record<string, unknown>, runtimeMode?: AgentRuntimeMode): void {
    mockGetDurableConfig.mockReturnValue({ id: 'agent-1', name: 'agent-1', ...config, ...(runtimeMode && { runtimeMode }) } as never);
  }
  const start = async (extra: Partial<Parameters<typeof spawnAgent>[0]>): Promise<void> => {
    untrackAgent('agent-1');
    await spawnAgent({ agentId: 'agent-1', projectPath: '/project', cwd: '/project', kind: 'durable', ...extra });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    use(true, {});
    vi.spyOn(chatRuntimeSettings, 'isChatEnabled').mockImplementation(() => chatEnabled);
    vi.spyOn(chatRuntimeSettings, 'getSettings').mockImplementation(() => { settingsReads++; return providerRuntime; });
    vi.mocked(getProvider).mockImplementation((id) => (providers.get(id) ?? { ...mockProvider, id }) as unknown as OrchestratorProvider);
  });
  afterEach(() => {
    untrackAgent('agent-1');
    mockGetDurableConfig.mockReset();
    mockGetDurableConfig.mockImplementation(() => null);
  });

  /** Records the runtime the installation is planned with, and the one its route is checked with. */
  function watchInstallation() {
    const planned: Array<{ runtime: { mode: string; driver?: string }; settingsReads: number }> = [];
    const route = vi.fn<InstallationLaunch['route']>();
    vi.spyOn(installationDelivery, 'plan').mockImplementation((_agentId, read) => {
      const before = settingsReads;
      const facts = read();
      planned.push({ runtime: 'driver' in facts ? { mode: facts.mode, driver: facts.driver } : { mode: facts.mode }, settingsReads: settingsReads - before });
      return { route } as unknown as InstallationLaunch;
    });
    return { planned, route };
  }

  it.each(CLIS)('plans and routes an installation with the exact runtime on %s', async (provider) => {
    const { planned, route } = watchInstallation();
    mockTryStartChatAgent.mockResolvedValue('chat');
    const cases = casesFor(provider);
    expect(cases).toHaveLength(30);
    for (const c of cases) {
      use(c.chatEnabled, c.providerRuntime);
      save({ orchestrator: provider }, c.runtimeMode);
      planned.length = 0; route.mockClear();
      await start({ orchestrator: provider });
      expect(planned, c.name).toStrictEqual([{ runtime: expected(c), settingsReads: c.chatEnabled ? 1 : 0 }]);
      expect(route.mock.calls, c.name).toStrictEqual([[provider, expected(c), false]]);
      if (!c.chatEnabled) expect(settingsReads, c.name).toBe(0);
    }
  });

  it.each([
    { chat: true, runtimeMode: undefined, mode: 'chat', routed: 'terminal' },
    { chat: true, runtimeMode: 'chat', mode: 'chat', routed: 'chat' },
    { chat: true, runtimeMode: 'terminal', mode: 'terminal', routed: 'terminal' },
    { chat: false, runtimeMode: undefined, mode: 'terminal', routed: 'terminal' },
    { chat: false, runtimeMode: 'chat', mode: 'terminal', routed: 'terminal' },
  ] as const)("plans an agent with no CLI at $mode with Chat $chat and override $runtimeMode, without the default CLI's setting", async ({ chat, runtimeMode, mode, routed }) => {
    const { planned, route } = watchInstallation();
    mockTryStartChatAgent.mockResolvedValue('chat');
    for (const extra of [{}, { orchestrator: '' }]) {
      use(chat, { 'claude-code': { mode: 'terminal', driver: 'claude_stream_json' } });
      save({}, runtimeMode);
      planned.length = 0; route.mockClear();
      await start(extra);
      expect(planned).toStrictEqual([{ runtime: { mode }, settingsReads: 0 }]);
      // Once the CLI is resolved, its own setting counts.
      expect(route.mock.calls).toStrictEqual([['claude-code', chat ? { mode: routed, driver: 'claude_stream_json' } : { mode: 'terminal' }, false]]);
    }
  });

  it.each(CLIS)('refuses a strict resume that chat did not take only when %s prefers chat', async (provider) => {
    vi.spyOn(agentRegistry, 'setNonce').mockImplementation(() => { throw new Error(TERMINAL); });
    mockTryStartChatAgent.mockResolvedValue('terminal');
    for (const c of casesFor(provider)) {
      use(c.chatEnabled, c.providerRuntime);
      save({ orchestrator: provider, lastSessionId: 'native', sessionHistory: [{ sessionId: 'native', orchestrator: provider }] }, c.runtimeMode);
      await expect(start({ orchestrator: provider, resume: true, strictResume: true, sessionId: 'native' }), c.name)
        .rejects.toThrow(c.mode === 'chat' ? 'resume_failed' : TERMINAL);
      if (!c.chatEnabled) expect(settingsReads, c.name).toBe(0);
    }
  });

  it.skipIf(!managedProviderPlatformCapability().supported).each(CLIS)('refuses a strict managed start that chat did not take only when %s prefers chat', async (provider) => {
    vi.spyOn(agentRegistry, 'setNonce').mockImplementation(() => { throw new Error(TERMINAL); });
    mockTryStartChatAgent.mockResolvedValue('terminal');
    for (const c of casesFor(provider)) {
      use(c.chatEnabled, c.providerRuntime);
      // A skill keeps Codex off the read-only lane, which refuses earlier.
      save({ orchestrator: provider, worktreePath: '/project/work', managed: { version: 1, blocks: [], skills: ['s1'], mcps: [] } }, c.runtimeMode);
      await expect(start({ orchestrator: provider, cwd: '/project/work', strictManagedDelivery: true }), c.name)
        .rejects.toThrow(c.mode === 'chat' ? 'managed_delivery_unsupported' : TERMINAL);
      expect(mockTryStartChatAgent, c.name).toHaveBeenCalled();
      mockTryStartChatAgent.mockClear();
      if (!c.chatEnabled) expect(settingsReads, c.name).toBe(0);
    }
  });

  // An Antigravity terminal needs its real MCP config and an authenticated bridge, so it isn't started here.
  it.each([...providers.keys()])('says a start fell back to the terminal only when %s prefers chat', async (provider) => {
    mockTryStartChatAgent.mockResolvedValue('terminal');
    for (const c of casesFor(provider)) {
      use(c.chatEnabled, c.providerRuntime);
      save({ orchestrator: provider }, c.runtimeMode);
      const outcomes: unknown[] = [];
      await start({ orchestrator: provider, onOutcome: (o) => outcomes.push(o) });
      expect(outcomes, c.name).toEqual([{ runtime: 'terminal', resumed: false, ...(c.mode === 'chat' && { terminalFallback: 'chat did not start' }) }]);
      if (!c.chatEnabled) expect(settingsReads, c.name).toBe(0);
    }
  });
});

describe('withDispatcherStartModel (#3045, #3191)', () => {
  const base = { agentId: 'd', projectPath: '/dispatcher-folder', cwd: '/dispatcher-folder', kind: 'durable' as const, model: 'old', orchestrator: 'claude-code' as const, resume: true, sessionId: 's1' };

  it('leaves a start alone with no model, and takes Behavior\'s model over the caller\'s', () => {
    expect(withDispatcherStartModel(base, null)).toBe(base);
    expect(withDispatcherStartModel(base, { model: 'sonnet' })).toEqual({ ...base, model: 'sonnet' });
  });

  it('starts a pick on its own provider, dropping a session the caller saw on another CLI', () => {
    expect(withDispatcherStartModel(base, { model: 'opus', orchestrator: 'claude-code' })).toEqual({ ...base, model: 'opus' });
    expect(withDispatcherStartModel(base, { model: 'terra', orchestrator: 'codex-cli' }))
      .toEqual({ ...base, model: 'terra', orchestrator: 'codex-cli', resume: false, sessionId: undefined });
    // A caller that named no CLI keeps its session, unless the record itself just moved to another CLI (QA L7).
    expect(withDispatcherStartModel({ ...base, orchestrator: undefined }, { model: 'terra', orchestrator: 'codex-cli' }))
      .toEqual({ ...base, model: 'terra', orchestrator: 'codex-cli' });
    expect(withDispatcherStartModel({ ...base, orchestrator: undefined }, { model: 'terra', orchestrator: 'codex-cli', providerChanged: true }))
      .toEqual({ ...base, model: 'terra', orchestrator: 'codex-cli', resume: false, sessionId: undefined });
    expect(withDispatcherStartModel({ ...base, orchestrator: 'codex-cli' }, { model: 'terra', orchestrator: 'codex-cli', providerChanged: true }))
      .toEqual({ ...base, model: 'terra', orchestrator: 'codex-cli', resume: false, sessionId: undefined });
  });
});
