import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';

// Mock config-pipeline
const mockSnapshotFile = vi.fn();
const mockRestoreForAgent = vi.fn();
const mockGetHooksConfigPath = vi.fn((...args: unknown[]) =>
  path.join(typeof args[1] === 'string' ? args[1] : '/project', '.claude/settings.local.json'));
vi.mock('./config-pipeline', () => ({
  snapshotFile: (...args: unknown[]) => mockSnapshotFile(...args),
  restoreForAgent: (...args: unknown[]) => mockRestoreForAgent(...args),
  getHooksConfigPath: (...args: unknown[]) => mockGetHooksConfigPath(...args),
  restoreAll: vi.fn(),
}));

// Mock pty-manager
const mockPtySpawn = vi.fn();
const mockPtyGracefulKill = vi.fn();
vi.mock('./pty-manager', () => ({
  spawn: (...args: unknown[]) => mockPtySpawn(...args),
  gracefulKill: (...args: unknown[]) => mockPtyGracefulKill(...args),
  // spawnAgent checks for a live session before noting a start; none exists in these tests.
  isRunning: () => false,
  hasPendingCommand: () => false,
}));

// Mock hook-server
vi.mock('./hook-server', () => ({
  portEnv: vi.fn(() => ({ CLUBHOUSE_HOOK_PORT: '9999' })),
  waitReady: vi.fn(() => Promise.resolve(12345)),
}));

// Mock headless-manager
const mockHeadlessSpawn = vi.fn();
const mockHeadlessKill = vi.fn();
const mockHeadlessIsHeadless = vi.hoisted(() => vi.fn<(id: string) => boolean>(() => false));
const mockReadTranscript = vi.fn(() => null);
vi.mock('./headless-session', () => ({ isHeadless: mockHeadlessIsHeadless }));
vi.mock('./headless-manager', () => ({
  spawnHeadless: (...args: unknown[]) => mockHeadlessSpawn(...args),
  kill: (...args: unknown[]) => mockHeadlessKill(...args),
  isHeadless: mockHeadlessIsHeadless,
  readTranscript: (...args: unknown[]) => mockReadTranscript(...args),
  hasPid: () => true,
}));

// Mock headless-settings
const mockGetSettings = vi.fn(() => ({ enabled: false }));
const mockGetSpawnMode = vi.fn(() => 'interactive' as const);
vi.mock('./headless-settings', () => ({
  getSettings: () => mockGetSettings(),
  getSpawnMode: (...args: unknown[]) => mockGetSpawnMode(...args),
  saveSettings: vi.fn(),
}));

// Mock free-agent-settings
vi.mock('./free-agent-settings', () => ({
  getPermissionMode: vi.fn(() => 'auto'),
  getSettings: vi.fn(() => ({ defaultMode: 'auto' })),
  saveSettings: vi.fn(),
}));

// Mock fs/promises for readProjectOrchestrator
vi.mock('fs/promises', () => ({
  readFile: vi.fn(async (file: string) => {
    // A verified empty primary means the synthetic durable id has no saved policy.
    if (String(file).endsWith('agents.json')) return '[]';
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
}));

// Mock the orchestrator registry with a provider that supports headless
const mockBuildHeadlessCommand = vi.fn();
const mockProvider = {
  id: 'claude-code',
  displayName: 'Claude Code',
  checkAvailability: vi.fn(() => Promise.resolve({ available: true })),
  buildSpawnCommand: vi.fn(() => Promise.resolve({ binary: '/usr/local/bin/claude', args: ['test'] })),
  buildHeadlessCommand: mockBuildHeadlessCommand,
  getExitCommand: vi.fn(() => '/exit\r'),
  writeHooksConfig: vi.fn(() => Promise.resolve()),
  parseHookEvent: vi.fn(),
  readInstructions: vi.fn(() => ''),
  writeInstructions: vi.fn(),
  conventions: {},
  getModelOptions: vi.fn(() => []),
  getDefaultPermissions: vi.fn((kind: string) => kind === 'quick' ? ['Read', 'Write'] : []),
  toolVerb: vi.fn(),
  getCapabilities: vi.fn(() => ({
    headless: true, structuredOutput: true, hooks: true,
    sessionResume: true, permissions: true,
  })),
};
type MockHeadlessProvider = typeof mockProvider & { listSessions?: unknown };

vi.mock('../orchestrators', () => ({
  getProvider: vi.fn(() => mockProvider),
  getAllProviders: vi.fn(() => [mockProvider]),
  isHookCapable: vi.fn((p: MockHeadlessProvider) => p.getCapabilities().hooks && typeof p.writeHooksConfig === 'function'),
  isHeadlessCapable: vi.fn((p: MockHeadlessProvider) => p.getCapabilities().headless && typeof p.buildHeadlessCommand === 'function'),
  isSessionCapable: vi.fn((p: MockHeadlessProvider) => p.getCapabilities().sessionResume && typeof p.listSessions === 'function'),
}));

import {
  spawnAgent,
  killAgent,
  isHeadlessAgent,
  untrackAgent,
} from './agent-system';

describe('Headless integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHeadlessSpawn.mockImplementation((agentId: string) => {
      mockHeadlessIsHeadless.mockImplementation((trackedAgentId: string) => trackedAgentId === agentId);
    });
    mockHeadlessKill.mockImplementation((agentId: string) => {
      mockHeadlessIsHeadless.mockImplementation((trackedAgentId: string) => trackedAgentId !== agentId);
    });
    mockGetSettings.mockReturnValue({ enabled: false });
    mockGetSpawnMode.mockReturnValue('interactive');
    mockBuildHeadlessCommand.mockResolvedValue({
      binary: '/usr/local/bin/claude',
      args: ['-p', 'Fix bug', '--output-format', 'stream-json'],
      outputKind: 'stream-json',
    });
  });

  afterEach(() => {
    untrackAgent('test-agent');
    mockHeadlessIsHeadless.mockReturnValue(false);
  });

  describe('headless spawn routing', () => {
    it('uses PTY when headless is disabled', async () => {
      mockGetSettings.mockReturnValue({ enabled: false });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockPtySpawn).toHaveBeenCalled();
      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
    });

    it('uses headless when enabled and kind is quick', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalled();
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('uses PTY for durable agents even when headless is enabled', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'durable',
      });

      expect(mockPtySpawn).toHaveBeenCalled();
      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
    });

    it('falls back to PTY when buildHeadlessCommand returns null', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockBuildHeadlessCommand.mockResolvedValue(null);

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockPtySpawn).toHaveBeenCalled();
      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
    });

    it('passes correct args to headless spawn', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project/worktree',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-agent',
        '/project/worktree',
        '/usr/local/bin/claude',
        ['-p', 'Fix bug', '--output-format', 'stream-json'],
        expect.objectContaining({
          CLUBHOUSE_AGENT_ID: 'test-agent',
        }),
        'stream-json',
        expect.any(Function),
        undefined, // commandPrefix
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // observeStarted: a quick run reports its runtime
        expect.objectContaining({ provider: expect.any(String) }), // run settings, for the usage line
      );
    });

    it('headless agents skip hook server setup', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      // writeHooksConfig should NOT be called for headless
      expect(mockProvider.writeHooksConfig).not.toHaveBeenCalled();
    });

    it('headless provider receives correct opts', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
        model: 'sonnet',
        systemPrompt: 'Be thorough',
        allowedTools: ['Read'],
      });

      expect(mockBuildHeadlessCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: '/project',
          mission: 'Fix bug',
          model: 'sonnet',
          systemPrompt: 'Be thorough',
          allowedTools: ['Read'],
          noSessionPersistence: true,
        })
      );
    });
  });

  describe('headless agent tracking', () => {
    it('isHeadlessAgent returns true for headless agents', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(isHeadlessAgent('test-agent')).toBe(true);
    });

    it('isHeadlessAgent returns false for PTY agents', async () => {
      mockGetSettings.mockReturnValue({ enabled: false });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(isHeadlessAgent('test-agent')).toBe(false);
    });
  });

  describe('per-project spawn mode routing', () => {
    it('getSpawnMode is called with projectPath', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/my/specific/project',
        cwd: '/my/specific/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockGetSpawnMode).toHaveBeenCalledWith('/my/specific/project');
    });

    it('project set to headless spawns headless even if global is interactive', async () => {
      // Simulate per-project override returning headless
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/headless-project',
        cwd: '/headless-project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalled();
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });

    it('project set to interactive spawns PTY even if global is headless', async () => {
      // Simulate per-project override returning interactive
      mockGetSpawnMode.mockReturnValue('interactive');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/interactive-project',
        cwd: '/interactive-project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockPtySpawn).toHaveBeenCalled();
      expect(mockHeadlessSpawn).not.toHaveBeenCalled();
    });
  });

  describe('outputKind passthrough', () => {
    it('passes stream-json outputKind to headless manager', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockBuildHeadlessCommand.mockResolvedValue({
        binary: '/usr/local/bin/claude',
        args: ['-p', 'test'],
        outputKind: 'stream-json',
      });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test'],
        expect.any(Object),
        'stream-json',
        expect.any(Function),
        undefined, // commandPrefix
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // observeStarted: a quick run reports its runtime
        expect.objectContaining({ provider: expect.any(String) }), // run settings, for the usage line
      );
    });

    it('passes text outputKind to headless manager', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockBuildHeadlessCommand.mockResolvedValue({
        binary: '/usr/local/bin/copilot',
        args: ['-p', 'test', '--allow-all'],
        outputKind: 'text',
      });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-agent', '/project', '/usr/local/bin/copilot', ['-p', 'test', '--allow-all'],
        expect.any(Object),
        'text',
        expect.any(Function),
        undefined, // commandPrefix
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // observeStarted: a quick run reports its runtime
        expect.objectContaining({ provider: expect.any(String) }), // run settings, for the usage line
      );
    });

    it('defaults to stream-json when provider does not set outputKind', async () => {
      mockGetSpawnMode.mockReturnValue('headless');
      mockBuildHeadlessCommand.mockResolvedValue({
        binary: '/usr/local/bin/claude',
        args: ['-p', 'test'],
        // No outputKind property
      });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'test',
      });

      expect(mockHeadlessSpawn).toHaveBeenCalledWith(
        'test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test'],
        expect.any(Object),
        'stream-json',
        expect.any(Function),
        undefined, // commandPrefix
        undefined, // createEventNormalizer
        undefined, // beforeSpawn: no fence given
        expect.any(Function), // observeStarted: a quick run reports its runtime
        expect.objectContaining({ provider: expect.any(String) }), // run settings, for the usage line
      );
    });
  });

  describe('does not pass outputFormat to provider but passes permissionMode', () => {
    it('omits outputFormat from headless opts', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      const callArgs = mockBuildHeadlessCommand.mock.calls[0][0];
      expect(callArgs.outputFormat).toBeUndefined();
    });

    it('passes permissionMode from free-agent-settings to headless opts', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      const callArgs = mockBuildHeadlessCommand.mock.calls[0][0];
      expect(callArgs.permissionMode).toBe('auto');
    });
  });

  describe('killAgent routing', () => {
    it('kills headless agents via headless manager', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      await killAgent('test-agent', '/project');

      expect(mockHeadlessKill).toHaveBeenCalledWith('test-agent');
      expect(mockPtyGracefulKill).not.toHaveBeenCalled();
    });

    it('kills PTY agents via pty manager', async () => {
      mockGetSettings.mockReturnValue({ enabled: false });

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      await killAgent('test-agent', '/project');

      expect(mockPtyGracefulKill).toHaveBeenCalledWith('test-agent', '/exit\r');
      expect(mockHeadlessKill).not.toHaveBeenCalled();
    });
  });

  describe('config pipeline integration (headless)', () => {
    it('headless spawn does NOT call snapshotFile (no hooks for headless)', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      expect(mockSnapshotFile).not.toHaveBeenCalled();
    });

    it('headless spawn passes onExit callback that calls restoreForAgent', async () => {
      mockGetSpawnMode.mockReturnValue('headless');

      await spawnAgent({
        agentId: 'test-agent',
        projectPath: '/project',
        cwd: '/project',
        kind: 'quick',
        mission: 'Fix bug',
      });

      // headless spawn should have received an onExit callback as the 7th arg (index 6)
      expect(mockHeadlessSpawn).toHaveBeenCalled();
      const onExitCallback = mockHeadlessSpawn.mock.calls[0][6];
      expect(typeof onExitCallback).toBe('function');

      // Simulate agent exit
      onExitCallback('test-agent', 0);
      expect(mockRestoreForAgent).toHaveBeenCalledWith('test-agent');
    });
  });
});
