import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

vi.mock('electron', async (importOriginal) => {
  const { app } = await importOriginal<typeof import('electron')>();
  return {
    app: {
      getPath: app.getPath,
    },
  };
});

const mockGetProvider = vi.fn();
vi.mock('../orchestrators', () => ({
  getProvider: (...args: unknown[]) => mockGetProvider(...args),
}));

const mockAppLog = vi.fn();
vi.mock('./log-service', () => ({
  appLog: (...args: unknown[]) => mockAppLog(...args),
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
}));

const mockPeekProjects = vi.fn(async (): Promise<Array<{ path: string; orchestrator?: string }>> => []);
vi.mock('./project-store', () => ({
  peekProjects: () => mockPeekProjects(),
}));

import * as fsp from 'fs/promises';
import { isOrchestrationEnabled, setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import {
  agentRegistry,
  getAgentProjectPath,
  getAgentOrchestrator,
  getAgentNonce,
  untrackAgent,
  resolveOrchestrator,
  readProjectOrchestrator,
  DEFAULT_ORCHESTRATOR,
} from './agent-registry';
import { delivered } from './managed-agents/delivery-records';

describe('agent-registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Clean up any leftover registrations
    untrackAgent('test-agent');
    untrackAgent('agent-1');
    untrackAgent('agent-2');
  });

  describe('AgentRegistry', () => {
    it('tells auth listeners when a nonce changes or an agent is untracked', () => {
      const seen: string[] = [];
      const off = agentRegistry.onAuthChange((id) => seen.push(id));
      agentRegistry.register('agent-1', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'pty' });
      agentRegistry.setNonce('agent-1', 'n1');
      agentRegistry.setNonce('agent-1', 'n1'); // unchanged: no event
      agentRegistry.setNonce('agent-1', 'n2');
      untrackAgent('agent-1');
      untrackAgent('agent-1'); // already gone: no event
      off();
      agentRegistry.register('agent-2', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'pty' });
      agentRegistry.setNonce('agent-2', 'n3');
      expect(seen).toEqual(['agent-1', 'agent-1', 'agent-1']);
    });

    it('registers and retrieves agents', () => {
      agentRegistry.register('agent-1', {
        projectPath: '/project/a',
        orchestrator: 'claude-code',
        runtime: 'pty',
      });

      expect(getAgentProjectPath('agent-1')).toBe('/project/a');
      expect(getAgentOrchestrator('agent-1')).toBe('claude-code');
    });

    it('keeps when each registration was made, a respawn getting its own time, and none once untracked', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000);
        agentRegistry.register('agent-t', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'pty' });
        expect(agentRegistry.registeredAt('agent-t')).toBe(1_000);
        vi.setSystemTime(5_000);
        agentRegistry.setRuntime('agent-t', 'chat');
        expect(agentRegistry.registeredAt('agent-t')).toBe(1_000);
        agentRegistry.register('agent-t', { projectPath: '/p', orchestrator: 'codex-cli', runtime: 'pty' });
        expect(agentRegistry.registeredAt('agent-t')).toBe(5_000);
        agentRegistry.untrack('agent-t');
        expect(agentRegistry.registeredAt('agent-t')).toBeNull();
        expect(agentRegistry.registeredAt('never')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts the conversation at the later of the spawn and the last clear, and a respawn starts over', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000);
        agentRegistry.register('agent-c', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
        expect(agentRegistry.conversationStartedAt('agent-c')).toBe(1_000);
        vi.setSystemTime(4_000);
        agentRegistry.markConversationStart('agent-c');
        expect(agentRegistry.conversationStartedAt('agent-c')).toBe(4_000);
        expect(agentRegistry.registeredAt('agent-c')).toBe(1_000);
        vi.setSystemTime(6_000);
        agentRegistry.register('agent-c', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
        expect(agentRegistry.conversationStartedAt('agent-c')).toBe(6_000);
        agentRegistry.untrack('agent-c');
        expect(agentRegistry.conversationStartedAt('agent-c')).toBeNull();
        agentRegistry.markConversationStart('agent-c');
        expect(agentRegistry.conversationStartedAt('agent-c')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns undefined for unregistered agents', () => {
      expect(getAgentProjectPath('nonexistent')).toBeUndefined();
      expect(getAgentOrchestrator('nonexistent')).toBeUndefined();
      expect(getAgentNonce('nonexistent')).toBeUndefined();
    });

    it('sets and retrieves nonce', () => {
      agentRegistry.register('agent-1', {
        projectPath: '/project/a',
        orchestrator: 'claude-code',
        runtime: 'pty',
      });

      expect(getAgentNonce('agent-1')).toBeUndefined();

      agentRegistry.setNonce('agent-1', 'nonce-123');
      expect(getAgentNonce('agent-1')).toBe('nonce-123');
    });

    it('ignores setNonce for unregistered agent', () => {
      agentRegistry.setNonce('nonexistent', 'nonce-123');
      expect(getAgentNonce('nonexistent')).toBeUndefined();
    });

    it('sets and retrieves runtime', () => {
      agentRegistry.register('agent-1', {
        projectPath: '/project/a',
        orchestrator: 'claude-code',
        runtime: 'pty',
      });

      expect(agentRegistry.get('agent-1')?.runtime).toBe('pty');

      agentRegistry.setRuntime('agent-1', 'headless');
      expect(agentRegistry.get('agent-1')?.runtime).toBe('headless');
    });

    it('ignores setRuntime for unregistered agent', () => {
      agentRegistry.setRuntime('nonexistent', 'headless');
      expect(agentRegistry.get('nonexistent')).toBeUndefined();
    });

    it('untracks agents', () => {
      agentRegistry.register('agent-1', {
        projectPath: '/project/a',
        orchestrator: 'claude-code',
        runtime: 'pty',
      });

      untrackAgent('agent-1');
      expect(getAgentProjectPath('agent-1')).toBeUndefined();
    });

    it('untrack is idempotent — calling twice does not throw (#566)', () => {
      agentRegistry.register('agent-1', {
        projectPath: '/project/a',
        orchestrator: 'claude-code',
        runtime: 'pty',
      });

      untrackAgent('agent-1');
      untrackAgent('agent-1'); // second call is a no-op
      expect(getAgentProjectPath('agent-1')).toBeUndefined();
    });
  });

  describe('DEFAULT_ORCHESTRATOR', () => {
    it('is claude-code', () => {
      expect(DEFAULT_ORCHESTRATOR).toBe('claude-code');
    });
  });

  describe('readProjectOrchestrator', () => {
    it('reads orchestrator from settings file', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ orchestrator: 'copilot-cli' }));

      const result = await readProjectOrchestrator('/project');
      expect(result).toBe('copilot-cli');
      expect(fsp.readFile).toHaveBeenCalledWith(path.join('/project', '.clubhouse', 'settings.json'), 'utf-8');
    });

    it('returns undefined when settings file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));

      const result = await readProjectOrchestrator('/project');
      expect(result).toBeUndefined();
    });

    // #2975: "Agents run on" in project settings saves to projects.json.
    it('reads the project\'s "Agents run on" from the project list first', async () => {
      const project = path.resolve('/project');
      mockGetProvider.mockImplementation((id: string) => ({ id }));
      mockPeekProjects.mockResolvedValueOnce([
        { path: path.resolve('/other'), orchestrator: 'copilot-cli' },
        { path: project, orchestrator: 'codex-cli' },
      ]);
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ orchestrator: 'copilot-cli' }));

      expect(await readProjectOrchestrator(path.join(project, '.'))).toBe('codex-cli');
    });

    it('skips a project value naming a CLI the app no longer has, so agents still start', async () => {
      mockGetProvider.mockImplementation((id: string) => (id === 'opencode' ? undefined : { id }));
      mockPeekProjects.mockResolvedValue([{ path: path.resolve('/project'), orchestrator: 'opencode' }]);
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));

      expect(await readProjectOrchestrator('/project')).toBeUndefined();
      expect((await resolveOrchestrator('/project')).id).toBe('claude-code');
      expect(mockAppLog).toHaveBeenCalledWith('core:agent', 'warn', expect.stringContaining('does not have'), { meta: { orchestratorId: 'opencode' } });
      mockPeekProjects.mockReset().mockResolvedValue([]);
      mockGetProvider.mockReset();
    });

    it('falls back to the project file when the list has no value for it, or cannot be read', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ orchestrator: 'copilot-cli' }));
      mockPeekProjects.mockResolvedValueOnce([{ path: path.resolve('/project') }]);
      expect(await readProjectOrchestrator('/project')).toBe('copilot-cli');
      mockPeekProjects.mockRejectedValueOnce(new Error('unreadable'));
      expect(await readProjectOrchestrator('/project')).toBe('copilot-cli');
    });
  });

  describe('resolveOrchestrator', () => {
    const mockProvider = {
      id: 'claude-code',
      displayName: 'Claude Code',
    };

    it('resolves agent-level orchestrator override', async () => {
      mockGetProvider.mockReturnValue(mockProvider);

      const result = await resolveOrchestrator('/project', 'claude-code');
      expect(result).toBe(mockProvider);
      expect(mockGetProvider).toHaveBeenCalledWith('claude-code');
    });

    it('falls back to project setting', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ orchestrator: 'copilot-cli' }));
      const copilotProvider = { id: 'copilot-cli', displayName: 'Copilot CLI' };
      mockGetProvider.mockReturnValue(copilotProvider);

      const result = await resolveOrchestrator('/project');
      expect(result).toBe(copilotProvider);
      expect(mockGetProvider).toHaveBeenCalledWith('copilot-cli');
    });

    it('uses the project list\'s "Agents run on" for an agent with no CLI of its own (#2975)', async () => {
      mockPeekProjects.mockResolvedValueOnce([{ path: path.resolve('/project'), orchestrator: 'codex-cli' }]);
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      const codex = { id: 'codex-cli', displayName: 'Codex' };
      mockGetProvider.mockReturnValue(codex);

      expect(await resolveOrchestrator('/project')).toBe(codex);
      expect(mockGetProvider).toHaveBeenCalledWith('codex-cli');
    });

    it('falls back to default orchestrator', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      mockGetProvider.mockReturnValue(mockProvider);

      const result = await resolveOrchestrator('/project');
      expect(result).toBe(mockProvider);
      expect(mockGetProvider).toHaveBeenCalledWith('claude-code');
    });

    it('throws for unknown orchestrator', async () => {
      mockGetProvider.mockReturnValue(undefined);

      await expect(resolveOrchestrator('/project', 'unknown' as any)).rejects.toThrow('Unknown orchestrator: unknown');
      expect(mockAppLog).toHaveBeenCalledWith(
        'core:agent', 'error',
        expect.stringContaining('Unknown orchestrator'),
        expect.any(Object),
      );
    });
  });

  describe('getAllRegistrations', () => {
    it('returns empty map when no agents registered', () => {
      const all = agentRegistry.getAllRegistrations();
      expect(all.size).toBe(0);
    });

    it('returns all registered agents', () => {
      agentRegistry.register('agent-1', { projectPath: '/projects/a', orchestrator: 'claude-code', runtime: 'pty' });
      agentRegistry.register('agent-2', { projectPath: '/projects/b', orchestrator: 'copilot-cli', runtime: 'pty' });
      const all = agentRegistry.getAllRegistrations();
      expect(all.size).toBe(2);
      expect(all.get('agent-1')?.projectPath).toBe('/projects/a');
      expect(all.get('agent-2')?.orchestrator).toBe('copilot-cli');
    });

    it('returns a copy — mutations do not affect the registry', () => {
      agentRegistry.register('agent-1', { projectPath: '/projects/a', orchestrator: 'claude-code', runtime: 'pty' });
      const copy = agentRegistry.getAllRegistrations();
      copy.delete('agent-1');
      expect(agentRegistry.get('agent-1')).toBeDefined();
    });
  });

  describe('no circular dependency', () => {
    it('does not import from hook-server or agent-system', async () => {
      // This test verifies the module can be imported independently.
      // If there were a circular dependency, the import above would fail
      // or produce incomplete module exports.
      expect(agentRegistry).toBeDefined();
      expect(getAgentProjectPath).toBeInstanceOf(Function);
      expect(resolveOrchestrator).toBeInstanceOf(Function);
    });
  });

  describe('launch access and the orchestration gate (#2228)', () => {
    it('sets the spawn cap once, on a tracked agent only', () => {
      agentRegistry.register('la-1', { projectPath: path.join('p', 'a'), orchestrator: 'claude-code', runtime: 'pty' });
      agentRegistry.setLaunchCap('la-1', { freeAgentMode: true, permissionMode: 'auto' });
      agentRegistry.setLaunchCap('la-1', { freeAgentMode: true, permissionMode: 'skip-all' });
      expect(agentRegistry.get('la-1')?.launchCap).toEqual({ freeAgentMode: true, permissionMode: 'auto' });
      expect(agentRegistry.get('la-1')?.launchAccess).toEqual({ freeAgentMode: true, permissionMode: 'auto' });
      agentRegistry.setLaunchCap('la-missing', { freeAgentMode: true, permissionMode: 'skip-all' });
      expect(agentRegistry.get('la-missing')).toBeUndefined();
      agentRegistry.untrack('la-1');
    });

    it('clamps reports to max(spawn cap, user level)', () => {
      agentRegistry.register('la-3', { projectPath: path.join('p', 'a'), orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('la-3', { freeAgentMode: false, permissionMode: 'skip-all' });
      agentRegistry.reportLaunchAccess('la-3', { freeAgentMode: true, permissionMode: 'skip-all' });
      expect(agentRegistry.get('la-3')?.launchAccess).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
      agentRegistry.setUserLaunchAccess('la-3', { freeAgentMode: true, permissionMode: 'auto' });
      agentRegistry.reportLaunchAccess('la-3', { freeAgentMode: true, permissionMode: 'skip-all' });
      expect(agentRegistry.get('la-3')?.launchAccess).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
      agentRegistry.setUserLaunchAccess('la-3', undefined);
      agentRegistry.reportLaunchAccess('la-3', { freeAgentMode: true, permissionMode: 'auto' });
      expect(agentRegistry.get('la-3')?.launchAccess?.freeAgentMode).toBe(false);
      agentRegistry.untrack('la-3');
    });

    it('a report clamped to a Plan spawn stays at Plan; a change within the rank is the person\'s (#3000)', () => {
      agentRegistry.register('la-5', { projectPath: path.join('p', 'a'), orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('la-5', { freeAgentMode: false, permissionMode: 'auto', access: 'plan' });
      agentRegistry.reportLaunchAccess('la-5', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
      expect(agentRegistry.get('la-5')?.launchAccess).toMatchObject({ freeAgentMode: false, access: 'plan' });
      // Approving the plan moves Claude to Auto-accept edits: within the rank, so it stands.
      agentRegistry.reportLaunchAccess('la-5', { freeAgentMode: false, permissionMode: 'auto', access: 'auto_edit' });
      expect(agentRegistry.get('la-5')?.launchAccess?.access).toBe('auto_edit');
      agentRegistry.untrack('la-5');
    });

    it('reads an agent with no cap as standard', () => {
      agentRegistry.register('la-4', { projectPath: path.join('p', 'a'), orchestrator: 'claude-code', runtime: 'pty' });
      agentRegistry.reportLaunchAccess('la-4', { freeAgentMode: true, permissionMode: 'skip-all' });
      expect(agentRegistry.get('la-4')?.launchAccess?.freeAgentMode).toBe(false);
      agentRegistry.untrack('la-4');
    });

    it('closes the agent\'s orchestration gate when it is untracked', () => {
      agentRegistry.register('la-2', { projectPath: path.join('p', 'a'), orchestrator: 'claude-code', runtime: 'pty' });
      setOrchestrationEnabled('la-2', true);
      agentRegistry.untrack('la-2');
      expect(isOrchestrationEnabled('la-2')).toBe(false);
    });

    it('tracks and normalizes the live active model on a registration', () => {
      agentRegistry.register('m-1', { projectPath: path.join('p', 'a'), orchestrator: 'antigravity-cli', runtime: 'chat' });
      expect(agentRegistry.get('m-1')?.model).toBeUndefined();
      agentRegistry.setModel('m-1', ' gemini-3-pro ');
      expect(agentRegistry.get('m-1')?.model).toBe('gemini-3-pro');
      agentRegistry.setModel('m-1', 'default');
      expect(agentRegistry.get('m-1')?.model).toBeNull();
      agentRegistry.setModel('m-1', 'claude-opus-4-6');
      expect(agentRegistry.get('m-1')?.model).toBe('claude-opus-4-6');
      agentRegistry.setModel('m-1', null);
      expect(agentRegistry.get('m-1')?.model).toBeNull();
      agentRegistry.setModel('m-1', undefined);
      expect(agentRegistry.get('m-1')?.model).toBeUndefined();
      agentRegistry.setModel('m-missing', 'gemini-3-pro');
      expect(agentRegistry.get('m-missing')).toBeUndefined();
      agentRegistry.untrack('m-1');
    });
  });
});

describe('untrackAgent and managed delivery records (D79)', () => {
  it('drops what a managed session started with once it ends, keeping the fingerprint', () => {
    delivered.set('agent-ended', {
      fingerprint: 'f', deliveredAt: 't', parts: {}, order: [],
      snapshot: { deliveredAt: 't', instructions: 'x', rawInstructions: 'x', skills: [], mcps: [], settings: [] },
    });
    untrackAgent('agent-ended');
    expect(delivered.get('agent-ended')).toEqual({ fingerprint: 'f', deliveredAt: 't', parts: {}, order: [] });
    delivered.delete('agent-ended');
  });
});
