import { vi } from 'vitest';
import type { FreeAgentPermissionMode, SpawnMode } from '../../../shared/types';
import type { HeadlessCapable, OrchestratorConventions } from '../../orchestrators';

// Mock headless-settings
export const mockGetSpawnMode = vi.fn((..._args: unknown[]): SpawnMode => 'interactive');
vi.mock('../headless-settings', () => ({
  getSpawnMode: (...args: unknown[]) => mockGetSpawnMode(...args),
}));

// Mock hook-server
vi.mock('../hook-server', () => ({
  portEnv: vi.fn(() => ({ CLUBHOUSE_HOOK_PORT: '9999' })),
  waitReady: vi.fn(() => Promise.resolve(12345)),
}));

// The Clubhouse MCP always runs: every spawn asks for the bridge.
export const mockEnsureMcpBridge = vi.fn();
vi.mock('../mcp-bridge-starter', () => ({
  ensureMcpBridge: (...args: unknown[]) => mockEnsureMcpBridge(...args),
}));

// The real gate, watched, so a test can see what it held when a nonce was set.
const { mockSetMcpCaller } = vi.hoisted(() => ({ mockSetMcpCaller: vi.fn() }));
vi.mock('../clubhouse-mcp/mcp-call-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../clubhouse-mcp/mcp-call-gate')>();
  return {
    ...actual,
    setMcpCaller: (...args: Parameters<typeof actual.setMcpCaller>) => { mockSetMcpCaller('config', ...args); actual.setMcpCaller(...args); },
    setMcpCallerQuick: (...args: Parameters<typeof actual.setMcpCallerQuick>) => { mockSetMcpCaller('quick', ...args); actual.setMcpCallerQuick(...args); },
    setMcpCallerUnreadable: (...args: Parameters<typeof actual.setMcpCallerUnreadable>) => { mockSetMcpCaller('unreadable', ...args); actual.setMcpCallerUnreadable(...args); },
  };
});

// Mock agent-config
export const mockGetDurableConfig = vi.fn((..._args: unknown[]) => null);
export const mockAddSessionEntry = vi.fn();
export const mockUpdateSessionId = vi.fn(async (..._args: unknown[]) => {});
export const mockGetSessionHistory = vi.fn(async (..._args: unknown[]): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>> => []);
export const mockContextWindowForLaunch = vi.fn();
vi.mock('../context-window', () => ({
  contextWindowForLaunch: (...args: unknown[]) => mockContextWindowForLaunch(...args),
}));

// Saved provider profiles' old state folders (#2749): none unless a test says so.
export const mockRemovedProfileStateDirs = vi.fn(async (_providerId: string): Promise<string[]> => []);
vi.mock('../provider-profiles-removed', () => ({ removedProfileStateDirs: (id: string) => mockRemovedProfileStateDirs(id) }));

vi.mock('../agent-config', () => ({
  initializeDurableProject: vi.fn(async () => {}),
  getSessionHistory: (...args: unknown[]) => mockGetSessionHistory(...args),
  getDurableConfig: (...args: unknown[]) => mockGetDurableConfig(...args),
  peekCachedDurableConfig: () => mockGetDurableConfig(),
  addSessionEntry: (...args: unknown[]) => mockAddSessionEntry(...args),
  updateSessionId: (...args: unknown[]) => mockUpdateSessionId(...args),
  updateDurableConfig: (...args: unknown[]) => mockUpdateDurableConfig(...args),
}));
export const mockUpdateDurableConfig = vi.fn(async (..._args: unknown[]) => {});

// The Dispatcher is off as saved unless a test turns it on, so its durable starts are refused.
const dispatcherOn = vi.hoisted(() => ({ value: false }));
vi.mock('../dispatcher/dispatcher-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dispatcher/dispatcher-settings')>();
  return { ...actual, dispatcherEnablement: () => (dispatcherOn.value ? { ...actual.dispatcherEnablement(), enabled: true } : actual.dispatcherEnablement()) };
});

// Chat start runs for real unless a test stands in for it (to fail a chat resume).
const { mockTryStartChatAgent, mockCancelChatStart } = vi.hoisted(() => ({ mockTryStartChatAgent: vi.fn(), mockCancelChatStart: vi.fn() }));
vi.mock('../agent-runtime/chat-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent-runtime/chat-spawn')>();
  mockTryStartChatAgent.mockImplementation(actual.tryStartChatAgent);
  mockCancelChatStart.mockImplementation(actual.cancelChatStart);
  return {
    ...actual,
    tryStartChatAgent: (...args: Parameters<typeof actual.tryStartChatAgent>) => mockTryStartChatAgent(...args),
    cancelChatStart: (...args: Parameters<typeof actual.cancelChatStart>) => mockCancelChatStart(...args),
  };
});

export const mockCleanupStaleJsonInTomlConfigs = vi.fn();
export const mockStripLegacyClubhouseBridgeToml = vi.fn(async (..._args: unknown[]) => false);
export const mockDeliverForSpawn = vi.fn(async (..._args: unknown[]) => {});
const mockManagedProviderStartGuard = vi.hoisted(() => vi.fn(async () => () => {}));
vi.mock('../managed-provider-transition', async (original) => ({ ...await original<typeof import('../managed-provider-transition')>(), managedProviderStartGuard: mockManagedProviderStartGuard }));
export const mockQuickLaunchFor = vi.fn();
vi.mock('../managed-agents', () => ({
  deliverForSpawn: (...args: unknown[]) => mockDeliverForSpawn(...args),
  quickLaunchFor: (...args: unknown[]) => mockQuickLaunchFor(...args),
}));

vi.mock('../agent-mcp-servers', () => ({
  resolveProjectMcpServers: vi.fn(async () => ({})),
}));
vi.mock('../toml-config-cleanup', () => ({
  cleanupStaleJsonInTomlConfigs: (...args: unknown[]) => mockCleanupStaleJsonInTomlConfigs(...args),
  stripLegacyClubhouseBridgeToml: (...args: unknown[]) => mockStripLegacyClubhouseBridgeToml(...args),
}));

// Mock agent-settings-service
export const mockReadProjectAgentDefaults = vi.fn((..._args: unknown[]) => ({}));
export const mockReadLaunchWrapper = vi.fn((..._args: unknown[]) => undefined);
export const mockReadDefaultMcps = vi.fn((..._args: unknown[]) => []);
export const mockReadMcpConfigs = vi.fn((..._args: unknown[]) => ({}));
vi.mock('../agent-settings-service', () => ({
  UnsupportedPermissionRulesError: class UnsupportedPermissionRulesError extends Error {},
  readProjectAgentDefaults: (...args: unknown[]) => mockReadProjectAgentDefaults(...args),
  readLaunchWrapper: (...args: unknown[]) => mockReadLaunchWrapper(...args),
  readDefaultMcps: (...args: unknown[]) => mockReadDefaultMcps(...args),
  readMcpConfigs: (...args: unknown[]) => mockReadMcpConfigs(...args),
}));

// Mock log-service
export const mockAppLog = vi.fn();
vi.mock('../log-service', () => ({
  appLog: (...args: unknown[]) => mockAppLog(...args),
}));

// Mock orchestrators/shared so we can control wrapper validation outcomes
export const mockApplyLaunchWrapper = vi.fn(
  (_cfg: unknown, _id: string, args: string[], _mcpIds?: string[], _mcpConfigs?: unknown) => ({ binary: '/wrapped/bin', args: ['--wrap', ...args] }),
);
export const mockWrapperProblem = vi.fn((..._args: unknown[]): string | undefined => undefined);
vi.mock('../../orchestrators/shared', () => ({
  applyLaunchWrapper: (...args: Parameters<typeof mockApplyLaunchWrapper>) => mockApplyLaunchWrapper(...args),
  wrapperProblem: (...args: unknown[]) => mockWrapperProblem(...args),
}));

// Mock ipc-broadcast — track AGENT_AWOKE/AGENT_WAKING/etc. broadcasts so tests
// can verify the renderer signal path that flips agent cards from sleeping to
// running.  Without this signal the MCP wake path leaves cards stuck in the
// sleeping mascot view even though the PTY started in main.
export const mockBroadcastToAllWindows = vi.fn();
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
  setChannelPolicy: vi.fn(),
  clearAllPolicies: vi.fn(),
  flushAllPending: vi.fn(),
  pendingCount: vi.fn(() => 0),
}));

// The project list, where "Agents run on" is saved (#2975).
export const mockPeekProjects = vi.fn(async (): Promise<Array<{ path: string; orchestrator?: string }>> => []);
vi.mock('../project-store', () => ({
  peekProjects: () => mockPeekProjects(),
}));

export const mockInjectClubhouseMcp = vi.fn((..._args: unknown[]) => Promise.resolve());
export const mockBuildClubhouseMcpDef = vi.fn((port: number) => ({
  command: 'node',
  args: ['bridge.js'],
  env: { CLUBHOUSE_MCP_PORT: String(port) },
}));
vi.mock('../clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: (...args: unknown[]) => mockInjectClubhouseMcp(...args),
  writeStrictClaudeMcpConfig: vi.fn(async () => {}),
  buildClubhouseMcpDef: (...args: Parameters<typeof mockBuildClubhouseMcpDef>) => mockBuildClubhouseMcpDef(...args),
  CLUBHOUSE_NONCE_ENV: 'CLUBHOUSE_HOOK_NONCE',
}));

// The project's free-agent permission mode: skip-all, the shipped default.
export const mockGetPermissionMode = vi.fn((..._args: unknown[]): FreeAgentPermissionMode => 'skip-all');
vi.mock('../free-agent-settings', async () => {
  const { savedAccess } = await import('../../../shared/agent-access');
  return {
    getPermissionMode: (...args: unknown[]) => mockGetPermissionMode(...args),
    agentAccess: (record: Parameters<typeof savedAccess>[0], projectPath?: string) => savedAccess(record, mockGetPermissionMode(projectPath)),
  };
});

export { mockSetMcpCaller, dispatcherOn, mockTryStartChatAgent, mockCancelChatStart, mockManagedProviderStartGuard };

// Only the Antigravity suite starts with a headless builder. Codex and Copilot
// inherit the Claude mocks by reference, including that builder when present.
export function launchProviders<T extends Partial<HeadlessCapable>>(headless: T) {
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
    ...headless,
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

  return { mockProvider, mockCodexProvider, mockCopilotProvider, mockClaudeConventions, mockCodexConventions };
}
