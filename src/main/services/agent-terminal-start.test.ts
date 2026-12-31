import * as path from 'path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import type { DurableAgentConfig, LaunchWrapperConfig } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators';
import { ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS, AntigravityMcpConfigError, FENCE_REASONS } from '../orchestrators/antigravity/mcp-config';
import type { SpawnFacts } from '../telemetry/spawn-telemetry';
import type { SpawnAgentParams } from './agent-spawn-request';
import { MobileControlError } from './mobile-control';

const mocks = vi.hoisted(() => {
  const registry = new Map<string, { nonce?: string }>();
  const mcpConnectedListeners: Array<(id: string) => void> = [];
  const authChangeListeners: Array<(id: string) => void> = [];

  return {
    registry,
    mcpConnectedListeners,
    authChangeListeners,
    providerDescriptor: vi.fn((_id: string) => undefined as { managedMcpMergeModel?: string } | undefined),
    isHookCapable: vi.fn((p: Record<string, unknown>) => typeof p.writeHooksConfig === 'function'),
    awaitAuthenticatedBridge: vi.fn(),
    noteSpawnKind: vi.fn(),
    broadcastToAllWindows: vi.fn(),
    getDurableConfig: vi.fn(),
    assertDispatcherCanStart: vi.fn(),
    helperMcpError: vi.fn((err: unknown) => new Error(`helper_mcp:${err instanceof Error ? err.message : String(err)}`)),
    unverifiedPolicyError: vi.fn((id: string, msg: string) => new Error(`unverified:${id}:${msg}`)),
    agentSpawnEnv: vi.fn((base: Record<string, string>, id: string, nonce: string, port: number) => ({
      ...base,
      CLUBHOUSE_AGENT_ID: id,
      CLUBHOUSE_HOOK_NONCE: nonce,
      ...(port > 0 ? { CLUBHOUSE_MCP_PORT: String(port) } : {}),
    })),
    expandHome: vi.fn((p: string) => p.replace(/^~/, '/home/tester')),
    mcpLaunchArgs: vi.fn(() => ['--mcp-arg', 'val']),
    refuseAntigravityMcpCollisions: vi.fn(async () => {}),
    wrapLaunch: vi.fn((_cfg: unknown, _p: unknown, _id: string, binary: string, args: string[]) => ({
      binary,
      args,
      env: undefined as Record<string, string> | undefined,
      applied: false,
    })),
    untrackAgent: vi.fn(),
    isAgentRunning: vi.fn(() => false),
    recordSleep: vi.fn(async () => {}),
    sleepInfoForExit: vi.fn((_kill: unknown, exitCode: number, _at: unknown, startFailure?: string) => ({
      reason: exitCode === 0 ? 'exited' : 'crashed',
      exitCode,
      startFailure,
    })),
    takeKillRequest: vi.fn(() => undefined as { trigger: 'user' | 'agent_tool'; by?: string } | undefined),
    terminalStartFailure: vi.fn(() => undefined as string | undefined),
    takeNextStartNotices: vi.fn(() => [] as unknown[]),
    captureSession: vi.fn(() => undefined as Promise<void> | undefined),
    recordBreadcrumb: vi.fn(),
    unbindAgent: vi.fn(),
    getCurrentAgentConnection: vi.fn(() => null as { connectedAt: number } | null),
    waitMcpBridgeReady: vi.fn(async () => 4567),
    injectClubhouseMcp: vi.fn(async () => {}),
    writeStrictClaudeMcpConfig: vi.fn(async () => {}),
    writeRunMcp: vi.fn(async (_bridge: boolean) => {}),
    removeRunMcp: vi.fn(async () => {}),
    getHooksConfigPath: vi.fn((_p: unknown, cwd: string) => path.join(cwd, '.claude', 'settings.json') as string | null),
    snapshotFile: vi.fn(async () => {}),
    preserveUnchangedSnapshot: vi.fn(async () => {}),
    restoreForAgent: vi.fn(async () => {}),
    captureFederationInputs: vi.fn(() => [] as unknown[]),
    prepareFederationInputs: vi.fn(() => [] as Array<{ accepted: ReturnType<typeof vi.fn>; refused: ReturnType<typeof vi.fn> }>),
    activateLocalCausalInput: vi.fn(async () => undefined as (() => Promise<void>) | undefined),
    isDispatcherPath: vi.fn(() => false),
    getPermissionMode: vi.fn(() => 'auto' as const),
    waitHookServerReady: vi.fn(async () => 8765),
    assertLaunchesOpen: vi.fn(),
    logFailure: vi.fn(),
    appLog: vi.fn(),
    isHookServerEnabled: vi.fn(() => true),
    noteProviderRecovery: vi.fn(),
    ptySpawn: vi.fn(async (..._args: unknown[]) => {}),
    ptyIsRunning: vi.fn(() => true),
    ptyKill: vi.fn(),
    assertRemoteManagementAuthority: vi.fn(),
    outsideRemoteManagementCall: vi.fn(<T>(fn: () => T) => fn()),
    trackSessionCapture: vi.fn(),
    resolveProjectMcpServers: vi.fn(async (_proj?: string, _cfg?: unknown, _onError?: (m: string) => void) => ({ fs: { command: 'node' } })),
    recordMcpStartProblems: vi.fn(),
    missingMcpEnv: vi.fn(() => [] as Array<{ server: string; missing: string[] }>),
    missingEnvNotice: vi.fn((p: { server: string }) => `missing-env:${p.server}`),
    getShellEnvironment: vi.fn(() => ({ SHELL_VAR: '1' })),
    setNonce: vi.fn((id: string, nonce: string) => {
      const existing = registry.get(id);
      if (existing) existing.nonce = nonce;
      else registry.set(id, { nonce });
    }),
    onAgentMcpConnected: vi.fn((listener: (id: string) => void) => {
      mcpConnectedListeners.push(listener);
      return vi.fn(() => {
        const idx = mcpConnectedListeners.indexOf(listener);
        if (idx >= 0) mcpConnectedListeners.splice(idx, 1);
      });
    }),
    onAuthChange: vi.fn((listener: (id: string) => void) => {
      authChangeListeners.push(listener);
      return vi.fn(() => {
        const idx = authChangeListeners.indexOf(listener);
        if (idx >= 0) authChangeListeners.splice(idx, 1);
      });
    }),
  };
});

vi.mock('../../shared/providers/descriptors', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../shared/providers/descriptors')>();
  return { ...orig, providerDescriptor: (id: string) => ({
    ...orig.providerDescriptor(id),
    // Existing tests opt into the Antigravity merge model explicitly.
    managedMcpMergeModel: undefined,
    ...mocks.providerDescriptor(id),
  }) };
});
vi.mock('../orchestrators', () => ({ isHookCapable: mocks.isHookCapable }));
vi.mock('../orchestrators/antigravity/mcp-config', () => {
  class AntigravityMcpConfigError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
      this.name = 'AntigravityMcpConfigError';
    }
  }
  return {
    ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS: 60_000,
    AntigravityMcpConfigError,
    FENCE_REASONS: {
      timeout: 'The Clubhouse MCP bridge did not authenticate for this launch in time, so the agent was not given Clubhouse tools.',
      nonce_changed: 'The agent was restarted or stopped before its Clubhouse MCP bridge authenticated.',
      aborted: 'The start was cancelled before the Clubhouse MCP bridge authenticated.',
    },
    awaitAuthenticatedBridge: mocks.awaitAuthenticatedBridge,
  };
});
vi.mock('./mobile-control', () => ({
  MobileControlError: class MobileControlError extends Error {
    constructor(readonly code: string) {
      super(code);
      this.name = 'MobileControlError';
    }
  },
}));
vi.mock('../telemetry/agent-telemetry', () => ({ noteSpawnKind: mocks.noteSpawnKind }));
vi.mock('../telemetry/facade', () => ({
  tel: { step: (_name: string, fn: () => unknown) => fn() },
  withErrorType: (_type: string, fn: () => unknown) => fn(),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: mocks.broadcastToAllWindows }));
vi.mock('./agent-config', () => ({ getDurableConfig: mocks.getDurableConfig }));
vi.mock('./agent-launch-checks', () => ({
  assertDispatcherCanStart: mocks.assertDispatcherCanStart,
  helperMcpError: mocks.helperMcpError,
  unverifiedPolicyError: mocks.unverifiedPolicyError,
}));
vi.mock('./agent-launch-command', () => ({
  agentSpawnEnv: mocks.agentSpawnEnv,
  expandHome: mocks.expandHome,
  mcpLaunchArgs: mocks.mcpLaunchArgs,
  refuseAntigravityMcpCollisions: mocks.refuseAntigravityMcpCollisions,
  wrapLaunch: mocks.wrapLaunch,
}));
vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => mocks.registry.get(id),
    setNonce: mocks.setNonce,
    onAuthChange: mocks.onAuthChange,
  },
  untrackAgent: mocks.untrackAgent,
}));
vi.mock('./agent-running', () => ({ isAgentRunning: mocks.isAgentRunning }));
vi.mock('./agent-runtime/sleep-reason', () => ({
  recordSleep: mocks.recordSleep,
  sleepInfoForExit: mocks.sleepInfoForExit,
  takeKillRequest: mocks.takeKillRequest,
  terminalStartFailure: mocks.terminalStartFailure,
}));
vi.mock('./agent-runtime/stale-session', () => ({ takeNextStartNotices: mocks.takeNextStartNotices }));
vi.mock('./agent-sessions', () => ({ captureSession: mocks.captureSession }));
vi.mock('./breadcrumbs', () => ({ recordBreadcrumb: mocks.recordBreadcrumb }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { unbindAgent: mocks.unbindAgent } }));
vi.mock('./clubhouse-mcp/bridge-server', () => ({
  getCurrentAgentConnection: mocks.getCurrentAgentConnection,
  waitReady: mocks.waitMcpBridgeReady,
}));
vi.mock('./clubhouse-mcp/connection-events', () => ({ onAgentMcpConnected: mocks.onAgentMcpConnected }));
vi.mock('./clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: mocks.injectClubhouseMcp,
  writeStrictClaudeMcpConfig: mocks.writeStrictClaudeMcpConfig,
  quickClaudeMcpConfig: () => ({ file: '/scratch/agent-1/mcp-run.json', write: mocks.writeRunMcp, cleanup: mocks.removeRunMcp }),
}));
vi.mock('./config-pipeline', () => ({
  getHooksConfigPath: mocks.getHooksConfigPath,
  snapshotFile: mocks.snapshotFile,
  preserveUnchangedSnapshot: mocks.preserveUnchangedSnapshot,
  restoreForAgent: mocks.restoreForAgent,
}));
vi.mock('./dispatcher-federation-context', () => ({
  captureFederationInputs: mocks.captureFederationInputs,
  prepareFederationInputs: mocks.prepareFederationInputs,
}));
vi.mock('./dispatcher-federation-local-work', () => ({ activateLocalCausalInput: mocks.activateLocalCausalInput }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ isDispatcherPath: mocks.isDispatcherPath }));
vi.mock('./free-agent-settings', () => ({ getPermissionMode: mocks.getPermissionMode }));
vi.mock('./hook-server', () => ({ waitReady: mocks.waitHookServerReady }));
vi.mock('./launch-gate', () => ({ assertLaunchesOpen: mocks.assertLaunchesOpen }));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./orchestrator-settings', () => ({ isHookServerEnabled: mocks.isHookServerEnabled }));
vi.mock('./provider-recovery', () => ({ noteProviderRecovery: mocks.noteProviderRecovery }));
vi.mock('./pty-manager', () => ({
  spawn: mocks.ptySpawn,
  isRunning: mocks.ptyIsRunning,
  kill: mocks.ptyKill,
}));
vi.mock('./remote-management-authority', () => ({
  assertRemoteManagementAuthority: mocks.assertRemoteManagementAuthority,
  outsideRemoteManagementCall: mocks.outsideRemoteManagementCall,
}));
vi.mock('./session-capture-barrier', () => ({ trackSessionCapture: mocks.trackSessionCapture }));
vi.mock('./agent-mcp-servers', () => ({ resolveProjectMcpServers: mocks.resolveProjectMcpServers }));
vi.mock('./managed-agents', () => ({ recordMcpStartProblems: mocks.recordMcpStartProblems }));
vi.mock('../../shared/mcp-start-problems', () => ({
  missingMcpEnv: mocks.missingMcpEnv,
  missingEnvNotice: mocks.missingEnvNotice,
}));
vi.mock('../util/shell', () => ({ getShellEnvironment: mocks.getShellEnvironment }));

import { spawnPtyAgent } from './agent-terminal-start';

function makeParams(overrides: Partial<SpawnAgentParams> = {}): SpawnAgentParams {
  return {
    agentId: 'agent-1',
    projectPath: '/repo',
    cwd: '/repo/worktree',
    kind: 'durable',
    model: 'sonnet',
    ...overrides,
  };
}

type MockHookProvider = OrchestratorProvider & {
  writeHooksConfig: ReturnType<typeof vi.fn>;
  buildHookArgs?: ReturnType<typeof vi.fn>;
};

function makeProvider(overrides: Partial<MockHookProvider> = {}): MockHookProvider {
  return {
    id: 'claude-code',
    conventions: {
      mcpConfigFile: '.mcp.json',
      settingsFormat: 'json',
    },
    writeHooksConfig: vi.fn(async () => {}),
    buildSpawnCommand: vi.fn(async () => ({
      binary: 'claude',
      args: ['--model', 'sonnet'],
      env: { BASE_ENV: 'yes' },
      sessionId: 'assigned-sess-1',
    })),
    ...overrides,
  } as unknown as MockHookProvider;
}

function resetMocks() {
  mocks.registry.clear();
  mocks.mcpConnectedListeners.length = 0;
  mocks.authChangeListeners.length = 0;
  mocks.providerDescriptor.mockReturnValue(undefined);
  mocks.isHookCapable.mockImplementation((p: Record<string, unknown>) => typeof p.writeHooksConfig === 'function');
  mocks.awaitAuthenticatedBridge.mockResolvedValue({ ok: true, connectedAt: Date.now() });
  mocks.getDurableConfig.mockResolvedValue({ id: 'agent-1', name: 'A1' } as DurableAgentConfig);
  mocks.assertDispatcherCanStart.mockImplementation(() => {});
  mocks.helperMcpError.mockImplementation((err: unknown) => new Error(`helper_mcp:${err instanceof Error ? err.message : String(err)}`));
  mocks.unverifiedPolicyError.mockImplementation((id: string, msg: string) => new Error(`unverified:${id}:${msg}`));
  mocks.agentSpawnEnv.mockImplementation((base: Record<string, string>, id: string, nonce: string, port: number) => ({
    ...base,
    CLUBHOUSE_AGENT_ID: id,
    CLUBHOUSE_HOOK_NONCE: nonce,
    ...(port > 0 ? { CLUBHOUSE_MCP_PORT: String(port) } : {}),
  }));
  mocks.expandHome.mockImplementation((p: string) => p.replace(/^~/, '/home/tester'));
  mocks.mcpLaunchArgs.mockReturnValue(['--mcp-arg', 'val']);
  mocks.refuseAntigravityMcpCollisions.mockResolvedValue(undefined);
  mocks.wrapLaunch.mockImplementation((_cfg: unknown, _p: unknown, _id: string, binary: string, args: string[]) => ({
    binary,
    args,
    env: undefined,
    applied: false,
  }));
  mocks.isAgentRunning.mockReturnValue(false);
  mocks.recordSleep.mockResolvedValue(undefined);
  mocks.sleepInfoForExit.mockImplementation((_kill: unknown, exitCode: number, _at: unknown, startFailure?: string) => ({
    reason: exitCode === 0 ? 'exited' : 'crashed',
    exitCode,
    startFailure,
  }));
  mocks.takeKillRequest.mockReturnValue(undefined);
  mocks.terminalStartFailure.mockReturnValue(undefined);
  mocks.takeNextStartNotices.mockReturnValue([]);
  mocks.captureSession.mockReturnValue(undefined);
  mocks.getCurrentAgentConnection.mockReturnValue(null);
  mocks.waitMcpBridgeReady.mockResolvedValue(4567);
  mocks.injectClubhouseMcp.mockResolvedValue(undefined);
  mocks.getHooksConfigPath.mockImplementation((_p: unknown, cwd: string) => path.join(cwd, '.claude', 'settings.json'));
  mocks.snapshotFile.mockResolvedValue(undefined);
  mocks.preserveUnchangedSnapshot.mockResolvedValue(undefined);
  mocks.restoreForAgent.mockResolvedValue(undefined);
  mocks.captureFederationInputs.mockReturnValue([]);
  mocks.prepareFederationInputs.mockReturnValue([]);
  mocks.activateLocalCausalInput.mockResolvedValue(undefined);
  mocks.isDispatcherPath.mockReturnValue(false);
  mocks.getPermissionMode.mockReturnValue('auto');
  mocks.waitHookServerReady.mockResolvedValue(8765);
  mocks.assertLaunchesOpen.mockImplementation(() => {});
  mocks.isHookServerEnabled.mockReturnValue(true);
  mocks.ptySpawn.mockResolvedValue(undefined);
  mocks.ptyIsRunning.mockReturnValue(true);
  mocks.assertRemoteManagementAuthority.mockImplementation(() => {});
  mocks.outsideRemoteManagementCall.mockImplementation(<T>(fn: () => T) => fn());
  mocks.resolveProjectMcpServers.mockResolvedValue({ fs: { command: 'node' } });
  mocks.missingMcpEnv.mockReturnValue([]);
  mocks.missingEnvNotice.mockImplementation((p: { server: string }) => `missing-env:${p.server}`);
  mocks.getShellEnvironment.mockReturnValue({ SHELL_VAR: '1' });
  mocks.setNonce.mockImplementation((id: string, nonce: string) => {
    const existing = mocks.registry.get(id);
    if (existing) existing.nonce = nonce;
    else mocks.registry.set(id, { nonce });
  });
}

describe('agent-terminal-start (spawnPtyAgent)', () => {
  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('argument assembly, snapshots, hooks, MCP delivery, and wrapper', () => {
    it('snapshots hooks and MCP files, builds ordered args (base -> mcp -> hook -> trailing), wraps launch, and sends notices', async () => {
      const reg = { nonce: undefined as string | undefined };
      mocks.registry.set('agent-1', reg);
      mocks.isDispatcherPath.mockReturnValue(true);
      mocks.takeNextStartNotices.mockReturnValue(['notice-a', 'notice-b']);
      const durableCfg = { id: 'agent-1', name: 'A1' } as DurableAgentConfig;
      mocks.getDurableConfig.mockResolvedValue(durableCfg);
      mocks.resolveProjectMcpServers.mockImplementationOnce(async (_proj, _cfg, onError?: (m: string) => void) => {
        onError?.('mcp-warn-detail');
        return { fs: { command: 'node' } };
      });
      const SECRET_SENTINEL = 'TOP_SECRET_MISSION_SENTINEL_999';
      mocks.wrapLaunch.mockReturnValue({
        binary: '/usr/bin/wrapper',
        args: ['--wrapped', '--mission', SECRET_SENTINEL],
        env: { WRAP_VAR: 'w' },
        applied: true,
      });

      const provider = makeProvider({
        conventions: { mcpConfigFile: '.custom-mcp.json', settingsFormat: 'json' } as never,
        buildHookArgs: vi.fn((url: string) => [`--hook-url=${url}`]),
        buildMcpArgs: vi.fn(() => ['--mcp-built']),
        buildSpawnCommand: vi.fn(async () => ({
          binary: 'claude',
          args: ['--base'],
          trailingArgs: ['do work'],
          env: { BASE_ENV: '1' },
          sessionId: 'sess-assigned',
        })),
      });

      const facts: SpawnFacts = {};
      const wrapperConfig = { binary: '/usr/bin/wrapper' } as unknown as LaunchWrapperConfig;
      const params = makeParams({
        agentSource: '~/agents/a.md',
        nativeSubagentsOff: true,
        contextWindowNotice: 'ctx-trimmed' as never,
        permissionMode: 'skip-all',
      });
      await spawnPtyAgent(
        params,
        provider,
        ['bash'],
        'source .env &&',
        wrapperConfig,
        ['mcp-1'],
        { 'mcp-1': { k: 'v' } },
        facts,
        null,
        undefined,
        'rec-1',
      );

      // Because provider has buildHookArgs, hooks config file is NOT snapshotted; custom MCP file IS snapshotted
      expect(mocks.snapshotFile).toHaveBeenCalledTimes(1);
      expect(mocks.snapshotFile).toHaveBeenCalledWith('agent-1', path.join('/repo/worktree', '.custom-mcp.json'));
      expect(mocks.getDurableConfig).toHaveBeenCalledWith('/repo', 'agent-1', { forLaunch: true });
      expect(mocks.getPermissionMode).not.toHaveBeenCalled();
      expect(mocks.refuseAntigravityMcpCollisions).not.toHaveBeenCalled();
      expect(mocks.awaitAuthenticatedBridge).not.toHaveBeenCalled();
      expect(mocks.recordMcpStartProblems).not.toHaveBeenCalled(); // unmanaged durable agent
      expect(mocks.noteSpawnKind).toHaveBeenCalledWith('agent-1', 'durable');
      expect(mocks.assertDispatcherCanStart).toHaveBeenCalledWith(params);

      // resolveProjectMcpServers received durableCfg and its error callback broadcasts materialization failure
      expect(mocks.resolveProjectMcpServers).toHaveBeenCalledWith('/repo', durableCfg, expect.any(Function));
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'mcp-warn-detail');

      // Hooks configured and facts updated
      expect(facts.hooksEnabled).toBe(true);
      expect(facts.wrapperApplied).toBe(true);
      expect(provider.writeHooksConfig).toHaveBeenCalledWith('/repo/worktree', 'http://127.0.0.1:8765/hook');
      expect(mocks.injectClubhouseMcp).toHaveBeenCalledWith('/repo/worktree', 'agent-1', 4567, provider.conventions);

      // buildSpawnCommand received expanded agentSource, interactive, noDesktopControl, noNativeSubagents
      expect(provider.buildSpawnCommand).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'agent-1',
        cwd: '/repo/worktree',
        allowedTools: ['bash'],
        permissionMode: 'skip-all',
        agentSource: '/home/tester/agents/a.md',
        interactive: true,
        noDesktopControl: true,
        noNativeSubagents: true,
      }));

      // Argument ordering before wrapLaunch: base -> mcp -> single-element hook -> single-element trailing
      expect(mocks.wrapLaunch).toHaveBeenCalledWith(
        wrapperConfig,
        provider,
        'agent-1',
        'claude',
        ['--base', '--mcp-arg', 'val', '--hook-url=http://127.0.0.1:8765/hook', 'do work'],
        ['mcp-1'],
        { 'mcp-1': { k: 'v' } },
      );

      // Runtime notices broadcast
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.CHAT.RUNTIME_NOTICE, 'agent-1', 'ctx-trimmed');
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.CHAT.RUNTIME_NOTICE, 'agent-1', 'notice-a');
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.CHAT.RUNTIME_NOTICE, 'agent-1', 'notice-b');

      // Spawn env merged base + wrapper env
      expect(mocks.agentSpawnEnv).toHaveBeenCalledWith({ BASE_ENV: '1', WRAP_VAR: 'w' }, 'agent-1', expect.any(String), 4567);

      // Recovery reported as terminal_ready
      expect(mocks.noteProviderRecovery).toHaveBeenCalledWith('agent-1', 'rec-1', 'terminal_ready');

      // ptyManager.spawn got actual unredacted args + commandPrefix as 7th arg
      expect(mocks.ptySpawn).toHaveBeenCalledWith(
        'agent-1',
        '/repo/worktree',
        '/usr/bin/wrapper',
        ['--wrapped', '--mission', SECRET_SENTINEL],
        expect.objectContaining({ BASE_ENV: '1', WRAP_VAR: 'w', CLUBHOUSE_MCP_PORT: '4567' }),
        expect.any(Function),
        'source .env &&',
      );

      // Logged spawn metadata redacts the sentinel secret while preserving safe flag names
      const spawnLogCall = mocks.appLog.mock.calls.find(
        (call) => call[0] === 'core:agent' && call[1] === 'info' && call[2] === 'Spawning durable agent',
      );
      expect(spawnLogCall).toBeDefined();
      const spawnLogMeta = (spawnLogCall?.[3] as { meta: { args: string[] } }).meta;
      expect(JSON.stringify(spawnLogMeta)).not.toContain(SECRET_SENTINEL);
      expect(spawnLogMeta.args).toEqual(['--wrapped', '--mission', `<redacted: ${SECRET_SENTINEL.length} chars>`]);
    });

    it('falls back to .mcp.json when mcpConfigFile is empty and skips recovery reporting when absent or registration replaced', async () => {
      const reg = { nonce: undefined as string | undefined };
      mocks.registry.set('agent-1', reg);
      const provider = makeProvider({
        conventions: { mcpConfigFile: '', settingsFormat: 'json' } as never,
      });

      // Without recoveryAttempt -> noteProviderRecovery is never called
      await spawnPtyAgent(makeParams(), provider, undefined);
      expect(mocks.snapshotFile).toHaveBeenCalledWith('agent-1', path.join('/repo/worktree', '.mcp.json'));
      expect(mocks.noteProviderRecovery).not.toHaveBeenCalled();

      // With recoveryAttempt, if registration object is replaced before spawn finishes -> noteProviderRecovery is NOT called
      mocks.ptySpawn.mockImplementationOnce(async () => {
        mocks.registry.set('agent-1', { nonce: 'other-reg' });
      });
      await spawnPtyAgent(makeParams(), provider, undefined, undefined, undefined, undefined, undefined, {}, null, undefined, 'rec-stale');
      expect(mocks.noteProviderRecovery).not.toHaveBeenCalled();
    });

    it('skips MCP file snapshot/injection for TOML providers, skips hooks when clubhouseFeatures=false or hook server disabled, and uses quickManaged servers', async () => {
      const provider = makeProvider({
        id: 'codex-cli',
        conventions: { mcpConfigFile: '', settingsFormat: 'toml' } as never,
        buildMcpArgs: vi.fn(() => []),
      });
      mocks.isHookServerEnabled.mockReturnValue(false);
      const quickManaged = { isolateMcps: false, servers: { custom: { command: 'srv' } } } as never;
      const facts: SpawnFacts = {};

      await spawnPtyAgent(
        makeParams({ kind: 'quick', interactive: false }),
        provider,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        facts,
        quickManaged,
      );

      // Quick agent skips getDurableConfig; hooks file IS snapshotted (no buildHookArgs); MCP file NOT snapshotted (toml)
      expect(mocks.getDurableConfig).not.toHaveBeenCalled();
      expect(mocks.onAgentMcpConnected).not.toHaveBeenCalled(); // quick agent never watches durable connect
      expect(mocks.snapshotFile).toHaveBeenCalledTimes(1);
      expect(mocks.snapshotFile).toHaveBeenCalledWith('agent-1', path.join('/repo/worktree', '.claude', 'settings.json'), '/repo/worktree');
      expect(mocks.injectClubhouseMcp).not.toHaveBeenCalled();
      expect(provider.writeHooksConfig).not.toHaveBeenCalled();
      expect(facts.hooksEnabled).toBe(false);
      expect(mocks.getPermissionMode).toHaveBeenCalledWith('/repo');
      expect(mocks.resolveProjectMcpServers).not.toHaveBeenCalled();
      expect(mocks.mcpLaunchArgs).toHaveBeenCalledWith(provider, 'agent-1', 4567, { custom: { command: 'srv' } }, false);
      expect(provider.buildSpawnCommand).toHaveBeenCalledWith(expect.objectContaining({
        interactive: false,
        agentSource: undefined,
      }));

      // clubhouseFeatures === false disables hooks even when hook server is enabled
      mocks.isHookServerEnabled.mockReturnValue(true);
      mocks.getDurableConfig.mockResolvedValue({ id: 'agent-1', clubhouseFeatures: false });
      const facts2: SpawnFacts = {};
      await spawnPtyAgent(makeParams({ kind: 'durable' }), provider, undefined, undefined, undefined, undefined, undefined, facts2);
      expect(provider.writeHooksConfig).not.toHaveBeenCalled();
      expect(facts2.hooksEnabled).toBe(false);
    });

    it('writes the exact managed Claude MCP file before the isolated CLI starts', async () => {
      const provider = makeProvider();
      const mcpConfig = path.join('/repo/worktree', '.mcp.json');
      mocks.getDurableConfig.mockResolvedValue({ id: 'agent-1', managed: true } as unknown as DurableAgentConfig);
      await spawnPtyAgent(makeParams(), provider, undefined);
      expect(mocks.writeStrictClaudeMcpConfig).toHaveBeenCalledWith(mcpConfig, 'agent-1', 4567, { fs: { command: 'node' } });
      expect(mocks.writeStrictClaudeMcpConfig).toHaveBeenCalledBefore(mocks.ptySpawn);
      expect(mocks.ptySpawn.mock.calls[0][3]).toEqual(['--strict-mcp-config', '--no-chrome', '--mcp-config', mcpConfig, '--model', 'sonnet']);
      expect(mocks.ptySpawn.mock.calls[0][4]).toHaveProperty('ENABLE_CLAUDEAI_MCP_SERVERS', 'false');
    });

    it.each([true, false])('requires a ready bridge in a terminal when Isolate MCPs is %s', async (isolateMcps) => {
      mocks.getDurableConfig.mockResolvedValue({ id: 'agent-1', managed: {}, isolateMcps });
      mocks.waitMcpBridgeReady.mockResolvedValueOnce(0);
      const started = spawnPtyAgent(makeParams(), makeProvider(), undefined);
      if (isolateMcps) {
        await expect(started).rejects.toMatchObject({ code: 'managed_mcp_unavailable' });
        expect(mocks.ptySpawn).not.toHaveBeenCalled();
      } else {
        await started;
        expect(mocks.ptySpawn).toHaveBeenCalledOnce();
      }
    });

    const quickManaged = { isolateMcps: true, servers: { docs: { command: 'docs' } } } as never;
    const quickClaude = (provider: OrchestratorProvider) => spawnPtyAgent(
      makeParams({ kind: 'quick' }), provider, undefined, undefined, undefined, undefined, undefined, {}, quickManaged,
    );
    it('waits for failed PTY preparation siblings before restoring files and never creates the run-owned file', async () => {
      let finishHooks!: () => void;
      const hooks = new Promise<void>((resolve) => { finishHooks = resolve; });
      const provider = makeProvider({ writeHooksConfig: vi.fn(() => hooks) });
      vi.mocked(provider.buildSpawnCommand).mockRejectedValueOnce(new Error('command failed'));
      const started = expect(quickClaude(provider)).rejects.toThrow('command failed');
      await vi.waitFor(() => expect(provider.writeHooksConfig).toHaveBeenCalledOnce());
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
      expect(mocks.writeRunMcp).not.toHaveBeenCalled();
      finishHooks();
      await started;
      expect(mocks.restoreForAgent).toHaveBeenCalledOnce();
      expect(mocks.writeRunMcp).not.toHaveBeenCalled();
    });

    it('releases a quick run MCP file on a replaced PTY exit without restoring the next run’s files', async () => {
      await quickClaude(makeProvider());
      expect(mocks.writeRunMcp).toHaveBeenCalledBefore(mocks.ptySpawn);
      expect(mocks.snapshotFile).not.toHaveBeenCalledWith('agent-1', '/scratch/agent-1/mcp-run.json');
      const onExit = mocks.ptySpawn.mock.calls[0][5] as (...args: unknown[]) => void;
      onExit('agent-1', 0, '', false, true);
      expect(mocks.removeRunMcp).toHaveBeenCalledOnce();
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
    });

    it('refuses a symlinked hook directory before quick launch snapshots or writes the workspace', async () => {
      const root = await fs.mkdtemp(path.join(process.env.CLUBHOUSE_SCRATCH_DIR ?? os.tmpdir(), 'pty-symlink-'));
      try {
        const cwd = path.join(root, 'workspace');
        await fs.mkdir(cwd);
        await fs.symlink(root, path.join(cwd, '.claude'), 'dir');
        await expect(spawnPtyAgent(makeParams({ kind: 'quick', cwd }), makeProvider(), undefined)).rejects.toThrow('safely prepare a workspace config');
        expect(mocks.snapshotFile).not.toHaveBeenCalled();
        expect(mocks.injectClubhouseMcp).not.toHaveBeenCalled();
        expect(mocks.ptySpawn).not.toHaveBeenCalled();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('reports managed terminal MCP missing env problems unless commandPrefix is set, and never fails start on check error', async () => {
      mocks.getDurableConfig.mockResolvedValue({ id: 'agent-1', managed: true, isolateMcps: false } as unknown as DurableAgentConfig);
      mocks.missingMcpEnv.mockReturnValue([{ server: 'github', missing: ['GITHUB_TOKEN'] }]);

      await spawnPtyAgent(makeParams(), makeProvider(), undefined);
      expect(mocks.recordMcpStartProblems).toHaveBeenCalledWith('agent-1', [{ server: 'github', missing: ['GITHUB_TOKEN'] }]);
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', 'missing-env:github');

      // With commandPrefix -> records empty problems without resolving servers
      mocks.recordMcpStartProblems.mockClear();
      mocks.broadcastToAllWindows.mockClear();
      mocks.resolveProjectMcpServers.mockClear();
      await spawnPtyAgent(makeParams(), makeProvider(), undefined, 'source .env &&');
      expect(mocks.recordMcpStartProblems).toHaveBeenCalledWith('agent-1', []);
      expect(mocks.resolveProjectMcpServers).not.toHaveBeenCalled();
      expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();

      // Error inside noteTerminalMcpProblems is logged and swallowed
      mocks.resolveProjectMcpServers.mockRejectedValueOnce(new Error('mcp read fail'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).resolves.toBeUndefined();
      expect(mocks.logFailure).toHaveBeenCalledWith('core:agent', 'Could not check managed MCP server variables', expect.any(Error), { agentId: 'agent-1' });
    });
  });

  describe('fail-closed security, policy, MCP bridge, and Antigravity collision guards', () => {
    it('fails closed when saved durable config cannot be verified', async () => {
      mocks.getDurableConfig.mockRejectedValueOnce(new Error('corrupt json'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined))
        .rejects.toThrow('unverified:agent-1:Could not verify saved execution settings during terminal preparation');
      expect(mocks.ptySpawn).not.toHaveBeenCalled();
    });

    it('checks Antigravity collisions with exact inputs before taking workspace snapshots', async () => {
      mocks.providerDescriptor.mockReturnValue({ managedMcpMergeModel: 'shared_user_file' });
      const durableCfg = { id: 'agent-1', name: 'A1', managed: true } as unknown as DurableAgentConfig;
      mocks.getDurableConfig.mockResolvedValueOnce(durableCfg);
      mocks.refuseAntigravityMcpCollisions.mockRejectedValueOnce(new AntigravityMcpConfigError('collision', 'conflict'));

      const provider = makeProvider({ id: 'antigravity' });
      await expect(
        spawnPtyAgent(makeParams({ projectPath: '/project-root', cwd: '/project-root/worktree' }), provider, undefined),
      ).rejects.toThrow(AntigravityMcpConfigError);

      expect(mocks.refuseAntigravityMcpCollisions).toHaveBeenCalledWith('/project-root', durableCfg, null);
      expect(mocks.snapshotFile).not.toHaveBeenCalled();
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
      expect(provider.writeHooksConfig).not.toHaveBeenCalled();
      expect(mocks.injectClubhouseMcp).not.toHaveBeenCalled();
      expect(mocks.ptySpawn).not.toHaveBeenCalled();

      // Quick managed launch passes undefined durableConfig and exact quickManaged into collision check; null hookConfigPath skips preserve
      const quickManaged = { servers: { docs: { command: 'node' } } } as never;
      mocks.refuseAntigravityMcpCollisions.mockClear();
      mocks.preserveUnchangedSnapshot.mockClear();
      mocks.restoreForAgent.mockClear();
      mocks.getHooksConfigPath.mockReturnValueOnce(null);
      mocks.refuseAntigravityMcpCollisions.mockRejectedValueOnce(new AntigravityMcpConfigError('collision', 'conflict'));
      await expect(
        spawnPtyAgent(
          makeParams({ kind: 'quick', projectPath: '/project-root', cwd: '/project-root/worktree' }),
          makeProvider({ id: 'antigravity' }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {},
          quickManaged,
        ),
      ).rejects.toThrow(AntigravityMcpConfigError);
      expect(mocks.refuseAntigravityMcpCollisions).toHaveBeenCalledWith('/project-root', undefined, quickManaged);
      expect(mocks.preserveUnchangedSnapshot).not.toHaveBeenCalled();
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
    });

    it('enforces MCP bridge failure rules: rethrows AntigravityMcpConfigError and helper errors, degrades gracefully for plain agents', async () => {
      // AntigravityMcpConfigError rethrown
      mocks.injectClubhouseMcp.mockRejectedValueOnce(new AntigravityMcpConfigError('unparsable', 'bad mcp'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).rejects.toThrow(AntigravityMcpConfigError);

      // Helper (parentAgentId) throws helperMcpError
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', parentAgentId: 'orch-1' });
      mocks.waitMcpBridgeReady.mockRejectedValueOnce(new Error('bridge down'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).rejects.toThrow('helper_mcp:bridge down');

      // Plain agent logs and continues with mcpPort=0 and bridgeOffered=false
      mocks.onAgentMcpConnected.mockClear();
      mocks.agentSpawnEnv.mockClear();
      mocks.waitMcpBridgeReady.mockRejectedValueOnce(new Error('bridge optional'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).resolves.toBeUndefined();
      expect(mocks.logFailure).toHaveBeenCalledWith('core:mcp', 'MCP bridge injection skipped', expect.any(Error), { agentId: 'agent-1' });
      expect(mocks.agentSpawnEnv).toHaveBeenCalledWith(expect.anything(), 'agent-1', expect.any(String), 0);
      expect(mocks.onAgentMcpConnected).not.toHaveBeenCalled();

      // mcpPort === 0 sets bridgeOffered=false (no connect watcher); mcpPort === 1 sets bridgeOffered=true (watches connect)
      mocks.onAgentMcpConnected.mockClear();
      mocks.waitMcpBridgeReady.mockResolvedValueOnce(0);
      await spawnPtyAgent(makeParams(), makeProvider(), undefined);
      expect(mocks.onAgentMcpConnected).not.toHaveBeenCalled();

      mocks.waitMcpBridgeReady.mockResolvedValueOnce(1);
      await spawnPtyAgent(makeParams(), makeProvider(), undefined);
      expect(mocks.onAgentMcpConnected).toHaveBeenCalledTimes(1);
    });

    it('enforces strictManagedMcp refusal with exact managed_mcp_unavailable code and forwards strict=true on live ports', async () => {
      mocks.waitMcpBridgeReady.mockResolvedValue(0);

      // providerTransition triggers strictManagedMcp refusal with exact MobileControlError('managed_mcp_unavailable') and zero spawn
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', providerTransition: { from: 'a', to: 'b' } });
      const transitionErr = await spawnPtyAgent(makeParams(), makeProvider(), undefined).catch((e: unknown) => e);
      expect(transitionErr).toBeInstanceOf(MobileControlError);
      expect((transitionErr as MobileControlError).code).toBe('managed_mcp_unavailable');
      expect(mocks.ptySpawn).not.toHaveBeenCalled();

      // strictManagedDelivery && managed triggers strictManagedMcp refusal with exact MobileControlError('managed_mcp_unavailable') and zero spawn
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', managed: true });
      const managedErr = await spawnPtyAgent(makeParams({ strictManagedDelivery: true }), makeProvider(), undefined).catch((e: unknown) => e);
      expect(managedErr).toBeInstanceOf(MobileControlError);
      expect((managedErr as MobileControlError).code).toBe('managed_mcp_unavailable');
      expect(mocks.ptySpawn).not.toHaveBeenCalled();

      // providerTransition with live port forwards strict=true into mcpLaunchArgs
      const mcpProvider = makeProvider({ buildMcpArgs: vi.fn(() => ['--mcp']) });
      mocks.waitMcpBridgeReady.mockResolvedValueOnce(4567);
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', providerTransition: { from: 'a', to: 'b' } });
      await expect(spawnPtyAgent(makeParams(), mcpProvider, undefined)).resolves.toBeUndefined();
      expect(mocks.mcpLaunchArgs).toHaveBeenLastCalledWith(mcpProvider, 'agent-1', 4567, { fs: { command: 'node' } }, true);

      // strictManagedDelivery && managed with live port (boundary = 1) succeeds and forwards strict=true
      mocks.waitMcpBridgeReady.mockResolvedValueOnce(1);
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', managed: true });
      await expect(spawnPtyAgent(makeParams({ strictManagedDelivery: true }), mcpProvider, undefined))
        .resolves.toBeUndefined();
      expect(mocks.mcpLaunchArgs).toHaveBeenLastCalledWith(mcpProvider, 'agent-1', 1, { fs: { command: 'node' } }, true);

      // strictManagedDelivery without managed does NOT throw when mcpPort === 0 and forwards strict=false
      mocks.getDurableConfig.mockResolvedValueOnce({ id: 'agent-1', managed: false });
      await expect(spawnPtyAgent(makeParams({ strictManagedDelivery: true }), mcpProvider, undefined))
        .resolves.toBeUndefined();
      expect(mocks.mcpLaunchArgs).toHaveBeenLastCalledWith(mcpProvider, 'agent-1', 0, { fs: { command: 'node' } }, false);
    });

    it('enforces Antigravity bridge identity fence with exact launch nonce: leaves ok/nonce_changed alone and kills on timeout/aborted/rejection', async () => {
      mocks.providerDescriptor.mockReturnValue({ managedMcpMergeModel: 'shared_user_file' });

      // 0. Matching-nonce ok result leaves the run alive with zero failure broadcast and exact launch nonce
      mocks.awaitAuthenticatedBridge.mockResolvedValueOnce({ ok: true, connectedAt: Date.now() });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      const okNonce = mocks.setNonce.mock.calls[mocks.setNonce.mock.calls.length - 1][1];
      expect(typeof okNonce).toBe('string');
      expect(okNonce.length).toBeGreaterThan(0);
      expect(mocks.agentSpawnEnv).toHaveBeenLastCalledWith(expect.anything(), 'agent-1', okNonce, 4567);
      expect(mocks.awaitAuthenticatedBridge).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentId: 'agent-1', expectedNonce: okNonce, deadlineMs: ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS }),
        expect.objectContaining({
          getAgentNonce: expect.any(Function),
          getCurrentAgentConnection: mocks.getCurrentAgentConnection,
          onAgentMcpConnected: mocks.onAgentMcpConnected,
        }),
      );
      expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
      expect(mocks.ptyKill).not.toHaveBeenCalled();

      // 1. Timeout with matching nonce -> broadcasts timeout reason and kills PTY
      mocks.awaitAuthenticatedBridge.mockResolvedValueOnce({ ok: false, reason: 'timeout' });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      const timeoutNonce = mocks.setNonce.mock.calls[mocks.setNonce.mock.calls.length - 1][1];
      expect(mocks.awaitAuthenticatedBridge).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentId: 'agent-1', expectedNonce: timeoutNonce, deadlineMs: ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS }),
        expect.anything(),
      );
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', FENCE_REASONS.timeout);
      expect(mocks.ptyKill).toHaveBeenCalledWith('agent-1');

      // 1b. Aborted with matching nonce -> broadcasts aborted reason and kills PTY
      mocks.broadcastToAllWindows.mockClear();
      mocks.ptyKill.mockClear();
      mocks.awaitAuthenticatedBridge.mockResolvedValueOnce({ ok: false, reason: 'aborted' });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      const abortedNonce = mocks.setNonce.mock.calls[mocks.setNonce.mock.calls.length - 1][1];
      expect(mocks.awaitAuthenticatedBridge).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentId: 'agent-1', expectedNonce: abortedNonce }),
        expect.anything(),
      );
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, 'agent-1', FENCE_REASONS.aborted);
      expect(mocks.ptyKill).toHaveBeenCalledWith('agent-1');

      // 2. Nonce changed before settlement -> leaves newer run alone
      mocks.broadcastToAllWindows.mockClear();
      mocks.ptyKill.mockClear();
      mocks.awaitAuthenticatedBridge.mockImplementationOnce(async () => {
        mocks.registry.set('agent-1', { nonce: 'newer-nonce' });
        return { ok: false, reason: 'timeout' };
      });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      expect(mocks.ptyKill).not.toHaveBeenCalled();

      // 3. reason === 'nonce_changed' -> leaves alone
      mocks.awaitAuthenticatedBridge.mockResolvedValueOnce({ ok: false, reason: 'nonce_changed' });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      expect(mocks.ptyKill).not.toHaveBeenCalled();

      // 4. Bridge check throws with matching nonce -> fails closed and kills PTY
      mocks.broadcastToAllWindows.mockClear();
      mocks.ptyKill.mockClear();
      mocks.awaitAuthenticatedBridge.mockRejectedValueOnce(new Error('fence crash'));
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:mcp',
        'Antigravity bridge identity check failed; stopping the run',
        expect.any(Error),
        { agentId: 'agent-1' },
        'error',
      );
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(
        IPC.AGENT.AGENT_MATERIALIZATION_FAILED,
        'agent-1',
        'Clubhouse could not check this agent\'s Clubhouse MCP connection, so it was stopped.',
      );
      expect(mocks.ptyKill).toHaveBeenCalledWith('agent-1');

      // 5. Bridge check throws after nonce changed -> logs but does NOT kill newer run
      mocks.ptyKill.mockClear();
      mocks.awaitAuthenticatedBridge.mockImplementationOnce(async () => {
        mocks.registry.set('agent-1', { nonce: 'replaced-nonce' });
        throw new Error('late fence crash');
      });
      await spawnPtyAgent(makeParams(), makeProvider({ id: 'antigravity' }), undefined);
      await new Promise((r) => setImmediate(r));
      expect(mocks.ptyKill).not.toHaveBeenCalled();
    });
  });

  describe('lifecycle hooks, federation rollback, catch cleanup, and PTY exit races', () => {
    it('wires beforeCreate/beforeInput/onRuntimeCreated and observeCreated padding correctly', async () => {
      const beforeCreate = vi.fn();
      const beforeInput = vi.fn();
      const onRuntimeCreated = vi.fn();
      const observeCreated = vi.fn();

      // Case 1: observeCreated ONLY (no lifecycle hooks) -> 8th arg undefined, 9th arg observeCreated
      await spawnPtyAgent(makeParams({ kind: 'quick' }), makeProvider(), undefined, undefined, undefined, undefined, undefined, {}, null, observeCreated);
      expect(mocks.ptySpawn.mock.calls[0]).toHaveLength(9);
      expect(mocks.ptySpawn.mock.calls[0][7]).toBeUndefined();
      expect(mocks.ptySpawn.mock.calls[0][8]).toBe(observeCreated);

      // Case 2: lifecycle hooks WITH mission -> beforeCreate asserts authority & launchesOpen, calls beforeCreate & beforeInput
      mocks.ptySpawn.mockClear();
      mocks.assertLaunchesOpen.mockClear();
      await spawnPtyAgent(
        makeParams({ mission: 'go', beforeCreate, beforeInput, onRuntimeCreated }),
        makeProvider(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {},
        null,
        observeCreated,
      );
      const hooks = mocks.ptySpawn.mock.calls[0][7] as { beforeCreate(): void; onCreated(id: string): void };
      expect(mocks.ptySpawn.mock.calls[0][8]).toBe(observeCreated);
      hooks.beforeCreate();
      expect(mocks.assertRemoteManagementAuthority).toHaveBeenCalledTimes(1);
      expect(mocks.assertLaunchesOpen).toHaveBeenCalledTimes(2); // once in spawn, once in beforeCreate
      expect(beforeCreate).toHaveBeenCalledTimes(1);
      expect(beforeInput).toHaveBeenCalledTimes(1);
      hooks.onCreated('proc-1');
      expect(onRuntimeCreated).toHaveBeenCalledWith('proc-1');

      // Case 3: lifecycle hooks WITHOUT mission -> does NOT call beforeInput
      beforeInput.mockClear();
      mocks.ptySpawn.mockClear();
      await spawnPtyAgent(makeParams({ beforeInput }), makeProvider(), undefined);
      const hooksNoMission = mocks.ptySpawn.mock.calls[0][7] as { beforeCreate(): void };
      hooksNoMission.beforeCreate();
      expect(beforeInput).not.toHaveBeenCalled();
    });

    it('accepts federation on success and rolls back assignment/federation/config/watcher on pre-creation failure only', async () => {
      const reg = { nonce: undefined as string | undefined };
      mocks.registry.set('agent-1', reg);
      const fed = { accepted: vi.fn(), refused: vi.fn() };
      const rollback = vi.fn(async () => {});
      mocks.captureFederationInputs.mockReturnValue([{ id: 'req-1' }]);
      mocks.activateLocalCausalInput.mockResolvedValue(rollback);
      mocks.prepareFederationInputs.mockReturnValue([fed]);

      // Success path -> accepted('prompt'), terminal_closed if !ptyManager.isRunning
      mocks.ptyIsRunning.mockReturnValueOnce(false);
      await spawnPtyAgent(makeParams(), makeProvider(), undefined, undefined, undefined, undefined, undefined, {}, null, undefined, 'rec-2');
      expect(fed.accepted).toHaveBeenCalledWith('prompt');
      expect(fed.refused).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
      expect(mocks.noteProviderRecovery).toHaveBeenCalledWith('agent-1', 'rec-2', 'terminal_closed');

      // Failure BEFORE process created -> refused, rollback, stopWatchingConnect, restoreForAgent, terminal_failed
      mocks.mcpConnectedListeners.length = 0;
      fed.accepted.mockClear();
      fed.refused.mockClear();
      mocks.restoreForAgent.mockClear();
      mocks.noteProviderRecovery.mockClear();
      mocks.ptyIsRunning.mockReturnValue(false);
      mocks.isAgentRunning.mockReturnValue(false);
      mocks.ptySpawn.mockRejectedValueOnce(new Error('spawn boom'));

      await expect(
        spawnPtyAgent(makeParams(), makeProvider(), undefined, undefined, undefined, undefined, undefined, {}, null, undefined, 'rec-3'),
      ).rejects.toThrow('spawn boom');

      expect(mocks.noteProviderRecovery).toHaveBeenCalledWith('agent-1', 'rec-3', 'terminal_failed');
      expect(fed.refused).toHaveBeenCalledTimes(1);
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(mocks.restoreForAgent).toHaveBeenCalledWith('agent-1');
      expect(mocks.mcpConnectedListeners).toHaveLength(0);

      // Failure AFTER onCreated fired -> skips rollback, skips restoreForAgent, keeps watcher
      mocks.mcpConnectedListeners.length = 0;
      rollback.mockClear();
      mocks.restoreForAgent.mockClear();
      mocks.ptyIsRunning.mockReturnValue(false);
      mocks.ptySpawn.mockImplementationOnce(async (...args: unknown[]) => {
        const hooks = args[7] as { onCreated(id: string): void };
        hooks.onCreated('pid-live');
        throw new Error('post-create fail');
      });
      await expect(
        spawnPtyAgent(makeParams({ onRuntimeCreated: vi.fn() }), makeProvider(), undefined),
      ).rejects.toThrow('post-create fail');
      expect(rollback).not.toHaveBeenCalled();
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
      expect(mocks.mcpConnectedListeners).toHaveLength(1);

      // Failure BEFORE createdIdentity while ptyManager reports still running -> keeps watcher
      mocks.mcpConnectedListeners.length = 0;
      mocks.ptyIsRunning.mockReturnValue(true);
      mocks.isAgentRunning.mockReturnValue(false);
      mocks.ptySpawn.mockRejectedValueOnce(new Error('concurrent running'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).rejects.toThrow('concurrent running');
      expect(mocks.mcpConnectedListeners).toHaveLength(1);

      // Failure BEFORE createdIdentity while isAgentRunning is true (another runtime/process active) -> does NOT restore config files
      mocks.mcpConnectedListeners.length = 0;
      rollback.mockClear();
      mocks.restoreForAgent.mockClear();
      mocks.ptyIsRunning.mockReturnValue(false);
      mocks.isAgentRunning.mockReturnValue(true);
      mocks.ptySpawn.mockRejectedValueOnce(new Error('other runtime active'));
      await expect(spawnPtyAgent(makeParams(), makeProvider(), undefined)).rejects.toThrow('other runtime active');
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(mocks.mcpConnectedListeners).toHaveLength(0);
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
    });

    it('handles PTY exit for durable, quick, killed, replaced, and early-crash startFailure paths', async () => {
      const reg = { nonce: undefined as string | undefined };
      mocks.registry.set('agent-1', reg);
      const capturePromise = Promise.resolve();
      mocks.captureSession.mockReturnValue(capturePromise);
      mocks.terminalStartFailure.mockReturnValue('trust_prompt');

      await spawnPtyAgent(makeParams(), makeProvider(), undefined, undefined, undefined, undefined, undefined, {}, null, undefined, 'rec-exit');
      const exitCb = mocks.ptySpawn.mock.calls[0][5] as (
        id: string,
        code: number,
        buffer: string,
        killed?: boolean,
        replaced?: boolean,
      ) => void;

      // Wrong agentId or wrong nonce does NOT mark connected
      const savedNonce = mocks.registry.get('agent-1')?.nonce;
      mocks.mcpConnectedListeners[0]('other-agent');
      mocks.registry.set('agent-1', { nonce: 'wrong-nonce' });
      mocks.mcpConnectedListeners[0]('agent-1');
      mocks.registry.set('agent-1', reg);
      reg.nonce = savedNonce;

      // Simulate MCP connection with matching agentId and nonce
      mocks.mcpConnectedListeners[0]('agent-1');

      // Normal non-zero exit (not killed, not replaced)
      mocks.appLog.mockClear();
      exitCb('agent-1', 1, 'trust this folder?', false, false);
      expect(mocks.mcpConnectedListeners).toHaveLength(0); // stopWatchingConnect invoked on exit
      expect(mocks.noteProviderRecovery).toHaveBeenCalledWith('agent-1', 'rec-exit', 'terminal_closed');
      expect(mocks.restoreForAgent).toHaveBeenCalledWith('agent-1');
      expect(mocks.unbindAgent).not.toHaveBeenCalled(); // durable keeps bindings
      expect(mocks.untrackAgent).toHaveBeenCalledWith('agent-1');
      expect(mocks.recordBreadcrumb).toHaveBeenCalledWith('error', 'pty.exit_error', 1);
      expect(mocks.terminalStartFailure).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'claude-code',
        exitCode: 1,
        killed: false,
        connected: true,
        bridgeOffered: true,
        buffer: 'trust this folder?',
      }));
      expect(mocks.appLog).toHaveBeenCalledWith('core:agent', 'warn', 'The CLI exited before it started', expect.anything());
      expect(mocks.recordSleep).toHaveBeenCalledTimes(1);
      expect(mocks.trackSessionCapture).toHaveBeenCalledTimes(2);
      expect(mocks.trackSessionCapture.mock.calls[1][0]).toBe('agent-1');
      expect(mocks.trackSessionCapture.mock.calls[1][1]).toBe(capturePromise);
      expect(mocks.captureSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'agent-1',
        expect.objectContaining({ exitCode: 1, buffer: 'trust this folder?', killed: false, assignedId: 'assigned-sess-1' }),
      );

      // Durable exit WITHOUT MCP connection passes connected: false; undefined startFailure skips warn log; undefined capture skips trackSessionCapture
      mocks.ptySpawn.mockClear();
      mocks.terminalStartFailure.mockReset();
      mocks.terminalStartFailure.mockReturnValue(undefined);
      mocks.captureSession.mockReturnValue(undefined);
      mocks.trackSessionCapture.mockClear();
      mocks.appLog.mockClear();
      await spawnPtyAgent(makeParams(), makeProvider(), undefined);
      const exitUnconnected = mocks.ptySpawn.mock.calls[0][5] as (
        id: string,
        code: number,
        buffer: string,
        killed?: boolean,
        replaced?: boolean,
      ) => void;
      // Fire connect for wrong agent & wrong nonce only -> connected must remain false
      const liveNonce = mocks.registry.get('agent-1')?.nonce;
      mocks.mcpConnectedListeners[0]('other-agent');
      mocks.registry.set('agent-1', { nonce: 'stale-nonce' });
      mocks.mcpConnectedListeners[0]('agent-1');
      mocks.registry.set('agent-1', { nonce: liveNonce });
      exitUnconnected('agent-1', 1, 'err', false, false);
      expect(mocks.terminalStartFailure).toHaveBeenCalledWith(expect.objectContaining({ connected: false, bridgeOffered: true }));
      expect(mocks.appLog).not.toHaveBeenCalledWith('core:agent', 'warn', 'The CLI exited before it started', expect.anything());
      expect(mocks.trackSessionCapture).toHaveBeenCalledTimes(1); // only recordSleep, NOT undefined capture

      // Replaced exit: does NOT restore, untrack, takeKillRequest, or recordSleep, STILL captures session with killed: true
      mocks.restoreForAgent.mockClear();
      mocks.untrackAgent.mockClear();
      mocks.takeKillRequest.mockClear();
      mocks.recordSleep.mockClear();
      mocks.captureSession.mockClear();
      mocks.trackSessionCapture.mockClear();
      exitCb('agent-1', 0, '', true, true);
      expect(mocks.restoreForAgent).not.toHaveBeenCalled();
      expect(mocks.untrackAgent).not.toHaveBeenCalled();
      expect(mocks.takeKillRequest).not.toHaveBeenCalled();
      expect(mocks.recordSleep).not.toHaveBeenCalled();
      expect(mocks.trackSessionCapture).not.toHaveBeenCalled(); // capture was undefined
      expect(mocks.recordBreadcrumb).toHaveBeenCalledWith('event', 'pty.exit', 0);
      expect(mocks.captureSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'agent-1',
        expect.objectContaining({ exitCode: 0, killed: true }),
      );

      // Killed without killRequest (Clubhouse shutdown): skips recordSleep
      mocks.recordSleep.mockClear();
      mocks.takeKillRequest.mockReturnValueOnce(undefined);
      exitCb('agent-1', 143, '', true, false);
      expect(mocks.recordSleep).not.toHaveBeenCalled();
      expect(mocks.recordBreadcrumb).toHaveBeenCalledWith('event', 'pty.exit', 143);

      // Killed WITH user killRequest: records sleep and skips terminalStartFailure
      mocks.recordSleep.mockClear();
      mocks.terminalStartFailure.mockClear();
      mocks.takeKillRequest.mockReturnValueOnce({ trigger: 'user' });
      exitCb('agent-1', 143, '', true, false);
      expect(mocks.terminalStartFailure).not.toHaveBeenCalled();
      expect(mocks.recordSleep).toHaveBeenCalledTimes(1);

      // Quick agent exit: unbinds agent, skips durable sleep/session capture
      mocks.ptySpawn.mockClear();
      mocks.unbindAgent.mockClear();
      mocks.recordSleep.mockClear();
      mocks.captureSession.mockClear();
      await spawnPtyAgent(makeParams({ kind: 'quick' }), makeProvider(), undefined);
      const quickExit = mocks.ptySpawn.mock.calls[0][5] as (id: string, code: number, buf: string, killed?: boolean, replaced?: boolean) => void;
      quickExit('agent-1', 0, '', false, false);
      expect(mocks.unbindAgent).toHaveBeenCalledWith('agent-1');
      expect(mocks.recordSleep).not.toHaveBeenCalled();
      expect(mocks.captureSession).not.toHaveBeenCalled();
    });
  });
});
