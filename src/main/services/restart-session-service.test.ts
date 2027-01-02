import { removeTestTempDir } from '../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fsp from 'fs/promises';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(),
    getVersion: () => '0.38.0',
  },
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn().mockResolvedValue(true),
}));

vi.mock('./agent-registry', () => {
  const registrations = new Map();
  return {
    agentRegistry: {
      getAllRegistrations: () => new Map(registrations),
      get: (id: string) => registrations.get(id),
      register: (id: string, reg: unknown) => registrations.set(id, reg),
      untrack: (id: string) => registrations.delete(id),
    },
  };
});

vi.mock('./pty-manager', () => ({
  getBuffer: vi.fn().mockReturnValue(''),
  getLastActivity: vi.fn().mockReturnValue(null),
  isRunning: vi.fn().mockReturnValue(false),
}));

vi.mock('../orchestrators', () => ({
  getProvider: vi.fn().mockReturnValue({
    id: 'claude-code',
    capabilities: { sessionResume: true, supportsAutoResumeAfterUpdate: true },
    extractSessionId: vi.fn().mockReturnValue(null),
  }),
  isSessionCapable: vi.fn().mockReturnValue(true),
  supportsAutoResumeAfterUpdate: vi.fn((provider: any) => provider.capabilities?.supportsAutoResumeAfterUpdate ?? provider.capabilities?.sessionResume ?? false),
}));

vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn().mockResolvedValue(null),
}));

vi.mock('./headless-manager', () => ({
  isHeadless: vi.fn().mockReturnValue(false),
}));

vi.mock('./agent-runtime', async () => {
  const actual = await vi.importActual<typeof import('./agent-runtime')>('./agent-runtime');
  return { ...actual, getAgentRuntime: vi.fn((id: string) => actual.getAgentRuntime(id)) };
});

import { captureAwakeDispatchersForRestart, captureSessionState, loadPendingResume, clearPendingResume, getLiveAgentsForUpdate, markAgentStoppedForUpdate } from './restart-session-service';
import { agentRegistry } from './agent-registry';
import * as ptyManager from './pty-manager';
import { getProvider, isSessionCapable } from '../orchestrators';
import { pathExists } from './fs-utils';
import { getDurableConfig } from './agent-config';
import * as headlessManager from './headless-manager';
import { getAgentRuntime } from './agent-runtime';
import type { AgentRuntime } from '../../shared/chat';
import { clearHookSessionIds, noteHookSessionId, takeHookSessionId } from './hook-session-ids';
import { closeLaunches, reopenLaunches, runAgentWork } from './launch-gate';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher/dispatcher-paths';

describe('restart-session-service', () => {
  let userDataPath: string;
  let statePath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-restart-session-'));
    statePath = path.join(userDataPath, 'restart-session-state.json');
    vi.mocked(app.getPath).mockReturnValue(userDataPath);
    for (const [id] of agentRegistry.getAllRegistrations()) {
      agentRegistry.untrack(id);
    }
  });

  afterEach(async () => {
    await removeTestTempDir(userDataPath);
  });

  describe('captureSessionState', () => {
    beforeEach(() => {
      vi.mocked(getProvider).mockReturnValue({
        capabilities: { sessionResume: true },
        extractSessionId: () => 'existing-session',
      } as never);
    });

    it('captures a newly woken agent after an earlier update stop was cancelled', async () => {
      const agentId = 'woken-after-update-stop';
      const registration = { projectPath: path.resolve('test-project'), orchestrator: 'claude-code' as const, runtime: 'chat' as const };
      agentRegistry.register(agentId, registration);
      markAgentStoppedForUpdate(agentId);
      agentRegistry.register(agentId, { ...registration });
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'new-session' } as AgentRuntime);

      await captureSessionState(new Map());

      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions).toEqual([
        expect.objectContaining({ agentId, sessionId: 'new-session' }),
      ]);
    });

    it('captures an agent whose update stop failed', async () => {
      const agentId = 'failed-update-stop';
      agentRegistry.register(agentId, { projectPath: path.resolve('test-project'), orchestrator: 'claude-code', runtime: 'chat' });
      const undoStop = markAgentStoppedForUpdate(agentId);
      undoStop();
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'live-session' } as AgentRuntime);

      await captureSessionState(new Map());

      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions).toEqual([
        expect.objectContaining({ agentId, sessionId: 'live-session' }),
      ]);
    });

    it.each(['pty', 'chat'] as const)('excludes a stopped %s agent even while it remains registered', async (runtime) => {
      const agentId = `stopped-update-${runtime}`;
      const projectPath = path.resolve('test-project');
      agentRegistry.register(agentId, { projectPath, orchestrator: 'claude-code', runtime });
      markAgentStoppedForUpdate(agentId);

      await captureSessionState(new Map([[agentId, 'Stopped agent']]));

      expect(agentRegistry.get(agentId)).toBeDefined();
      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions).toEqual([]);
      expect(getDurableConfig).not.toHaveBeenCalled();
    });

    it('excludes a stop requested while session discovery is still awaiting configuration', async () => {
      const agentId = 'stopped-during-capture';
      agentRegistry.register(agentId, { projectPath: path.resolve('test-project'), orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getDurableConfig).mockImplementationOnce(async () => {
        markAgentStoppedForUpdate(agentId);
        return null;
      });
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'stopped-session' } as AgentRuntime);

      await captureSessionState(new Map());

      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions).toEqual([]);
      expect(getDurableConfig).toHaveBeenCalledOnce();
    });

    it('excludes an already-discovered agent stopped while a later agent is being discovered', async () => {
      for (const agentId of ['first', 'second']) {
        agentRegistry.register(agentId, { projectPath: path.resolve('test-project'), orchestrator: 'claude-code', runtime: 'chat' });
      }
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'session' } as AgentRuntime);
      vi.mocked(getDurableConfig).mockImplementation(async (_projectPath, agentId) => {
        if (agentId === 'second') markAgentStoppedForUpdate('first');
        return null;
      });

      await captureSessionState(new Map());

      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions).toEqual([
        expect.objectContaining({ agentId: 'second' }),
      ]);
    });

    it.each(['pty', 'chat'] as const)('recovers durable identity for a live %s agent missing from the renderer', async (runtime) => {
      vi.mocked(pathExists).mockResolvedValue(true);
      const agentId = 'durable_missing';
      agentRegistry.register(agentId, { projectPath: '/projects/club', orchestrator: 'claude-code', runtime });
      const worktreePath = '/projects/club/.clubhouse/agents/packing-pm';
      vi.mocked(getDurableConfig).mockResolvedValue({
        id: agentId, name: 'packing-pm', worktreePath, color: 'blue', createdAt: '2026-10-24', freeAgentMode: true,
      });
      const listSessions = vi.fn().mockResolvedValue([{ sessionId: 'existing-session' }]);
      vi.mocked(getProvider).mockReturnValue({
        capabilities: { sessionResume: true }, extractSessionId: () => null, listSessions,
      } as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getAgentRuntime).mockReturnValue(runtime === 'chat'
        ? { kind: 'chat', getNativeSessionId: () => 'existing-session' } as AgentRuntime : undefined);

      await captureSessionState(new Map());
      const state = await loadPendingResume();
      expect(state?.sessions).toEqual([expect.objectContaining({
        agentId, agentName: 'packing-pm', worktreePath, projectPath: '/projects/club',
        sessionId: 'existing-session', kind: 'durable', freeAgentMode: true,
      })]);
      expect(pathExists).toHaveBeenCalledWith(worktreePath);
      if (runtime === 'pty') expect(listSessions).toHaveBeenCalledWith(worktreePath, { fresh: true });
      else expect(listSessions).not.toHaveBeenCalled();
      expect(getDurableConfig).toHaveBeenCalledTimes(1);
    });

    it('uses configured name when the renderer supplies its missing-agent ID fallback', async () => {
      vi.mocked(getProvider).mockReturnValue({ capabilities: { sessionResume: true } } as never);
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'existing-session' } as AgentRuntime);
      agentRegistry.register('durable_missing', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getDurableConfig).mockResolvedValue({
        id: 'durable_missing', name: 'real-name', color: 'blue', createdAt: '2026-10-24', worktreePath: '/p/worktree',
      });
      await captureSessionState(new Map([['durable_missing', 'durable_missing']]));
      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions[0]).toMatchObject({ agentName: 'real-name', worktreePath: '/p/worktree' });
    });

    it('preserves explicit renderer identity overrides', async () => {
      vi.mocked(getProvider).mockReturnValue({ capabilities: { sessionResume: true } } as never);
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'existing-session' } as AgentRuntime);
      agentRegistry.register('durable_one', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getDurableConfig).mockResolvedValue({
        id: 'durable_one', name: 'old-name', color: 'blue', createdAt: '2026-10-24', worktreePath: '/p/old',
      });
      await captureSessionState(new Map([['durable_one', 'new-name']]), new Map([
        ['durable_one', { kind: 'durable', worktreePath: '/p/current' }],
      ]));
      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions[0]).toMatchObject({ agentName: 'new-name', worktreePath: '/p/current' });
    });

    it('keeps quick agents quick when a phone captures without renderer metadata', async () => {
      vi.mocked(getProvider).mockReturnValue({ capabilities: { sessionResume: true } } as never);
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', getNativeSessionId: () => 'quick-session' } as AgentRuntime);
      vi.mocked(getDurableConfig).mockResolvedValue(null);
      agentRegistry.register('quick_123_abc', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      await captureSessionState(new Map());
      expect(JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions[0]).toMatchObject({ kind: 'quick', sessionId: 'quick-session' });
    });

    it('never falls back to PTY buffer or disk session scraping for a chat registration without a runtime (#4703)', async () => {
      const listSessions = vi.fn().mockResolvedValue([{ sessionId: 'other-agents-session' }]);
      const extractSessionId = vi.fn().mockReturnValue('stale-pty-session');
      vi.mocked(getProvider).mockReturnValue({
        id: 'claude-code', capabilities: { sessionResume: true }, extractSessionId, listSessions,
      } as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getAgentRuntime).mockReturnValue(undefined);
      agentRegistry.register('chat-preparing', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });

      await captureSessionState(new Map());

      const sessions = JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions;
      expect(sessions).toEqual([expect.objectContaining({
        agentId: 'chat-preparing', sessionId: null, sessionStarted: false, resumeStrategy: 'auto',
      })]);
      expect(extractSessionId).not.toHaveBeenCalled();
      expect(listSessions).not.toHaveBeenCalled();
    });

    it('skips an already-sleeping chat runtime while keeping running and starting chat sessions (#4703)', async () => {
      vi.mocked(getProvider).mockReturnValue({ id: 'claude-code', capabilities: { sessionResume: true } } as never);
      agentRegistry.register('chat-running', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('chat-starting', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('chat-sleeping', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('dispatcher-chat', { projectPath: getDispatcherChatPath(), orchestrator: 'claude-code', runtime: 'chat' });
      const runtimes: Record<string, AgentRuntime> = {
        'chat-running': { kind: 'chat', isRunning: () => true, getState: () => 'idle', getNativeSessionId: () => 'sess-run' } as AgentRuntime,
        'chat-starting': { kind: 'chat', isRunning: () => false, getState: () => 'starting', getNativeSessionId: () => undefined } as AgentRuntime,
        'chat-sleeping': { kind: 'chat', isRunning: () => false, getState: () => 'sleeping', getNativeSessionId: () => 'sess-dead' } as AgentRuntime,
        'dispatcher-chat': { kind: 'chat', isRunning: () => true, getState: () => 'idle', getNativeSessionId: () => 'sess-disp' } as AgentRuntime,
      };
      vi.mocked(getAgentRuntime).mockImplementation((id: string) => runtimes[id]);

      await captureSessionState(new Map());

      const sessions = JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions;
      expect(sessions).toEqual([
        expect.objectContaining({ agentId: 'chat-running', sessionId: 'sess-run', sessionStarted: true }),
        expect.objectContaining({ agentId: 'chat-starting', sessionId: null, sessionStarted: false }),
        expect.objectContaining({ agentId: 'dispatcher-chat', sessionId: 'sess-disp', sessionStarted: true }),
      ]);
      vi.mocked(getAgentRuntime).mockReset();
    });

    it('writes state file with PTY agents only', async () => {
      agentRegistry.register('darling-gazelle', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });
      agentRegistry.register('headless-one', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'headless',
      });

      const provider = {
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue('session-abc'),
      };
      vi.mocked(getProvider).mockReturnValue(provider as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(ptyManager.getBuffer).mockReturnValue('session: session-abc');
      vi.mocked(ptyManager.getLastActivity).mockReturnValue(Date.now());

      const agentNames = new Map([['darling-gazelle', 'darling-gazelle']]);
      await captureSessionState(agentNames);

      const raw = await fsp.readFile(statePath, 'utf-8');
      const state = JSON.parse(raw);

      expect(state.version).toBe(1);
      expect(state.sessions).toHaveLength(1);
      expect(state.sessions[0].agentId).toBe('darling-gazelle');
      expect(state.sessions[0].sessionId).toBe('session-abc');
      expect(state.sessions[0].resumeStrategy).toBe('auto');
    });

    it('captures freeAgentMode from durable config', async () => {
      agentRegistry.register('free-agent-test', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      const provider = {
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
      };
      vi.mocked(getProvider).mockReturnValue(provider as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getDurableConfig).mockResolvedValue({
        id: 'free-agent-test',
        name: 'Free Agent',
        color: 'red',
        createdAt: new Date().toISOString(),
        freeAgentMode: true,
      } as never);

      const agentNames = new Map([['free-agent-test', 'Free Agent']]);
      await captureSessionState(agentNames);

      const raw = await fsp.readFile(statePath, 'utf-8');
      const state = JSON.parse(raw);

      expect(state.sessions[0].freeAgentMode).toBe(true);
    });

    it('omits freeAgentMode when durable config is unavailable', async () => {
      agentRegistry.register('no-config-agent', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      const provider = {
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
      };
      vi.mocked(getProvider).mockReturnValue(provider as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getDurableConfig).mockRejectedValue(new Error('ENOENT'));

      const agentNames = new Map([['no-config-agent', 'No Config']]);
      await captureSessionState(agentNames);

      const raw = await fsp.readFile(statePath, 'utf-8');
      const state = JSON.parse(raw);

      expect(state.sessions[0].freeAgentMode).toBeUndefined();
    });

    it('captures freeAgentMode as undefined when config has no freeAgentMode', async () => {
      agentRegistry.register('normal-agent', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      const provider = {
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
      };
      vi.mocked(getProvider).mockReturnValue(provider as never);
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getDurableConfig).mockResolvedValue({
        id: 'normal-agent',
        name: 'Normal Agent',
        color: 'blue',
        createdAt: new Date().toISOString(),
      } as never);

      const agentNames = new Map([['normal-agent', 'Normal Agent']]);
      await captureSessionState(agentNames);

      const raw = await fsp.readFile(statePath, 'utf-8');
      const state = JSON.parse(raw);

      expect(state.sessions[0].freeAgentMode).toBeUndefined();
    });

    it('sets manual strategy when orchestrator lacks session capability', async () => {
      agentRegistry.register('mega-camel', {
        projectPath: '/projects/club',
        orchestrator: 'copilot-cli' as const,
        runtime: 'pty',
      });

      const provider = {
        id: 'copilot-cli',
        capabilities: { sessionResume: false },
      };
      vi.mocked(getProvider).mockReturnValue(provider as never);
      vi.mocked(isSessionCapable).mockReturnValue(false);

      const agentNames = new Map([['mega-camel', 'mega-camel']]);
      await captureSessionState(agentNames);

      const raw = await fsp.readFile(statePath, 'utf-8');
      const state = JSON.parse(raw);

      expect(state.sessions[0].resumeStrategy).toBe('manual');
      expect(state.sessions[0].sessionId).toBeNull();
    });
  });

  describe('captureAwakeDispatchersForRestart (#5641)', () => {
    const awake = (running: boolean) => ({ kind: 'chat', isRunning: () => running, getNativeSessionId: () => 'chat-session' }) as unknown as AgentRuntime;

    beforeEach(() => {
      vi.mocked(getProvider).mockReturnValue({ capabilities: { sessionResume: true } } as never);
    });

    it('records only an awake Dispatcher chat, for the window to wake after the relaunch', async () => {
      agentRegistry.register('chat', { projectPath: getDispatcherChatPath(), orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('work', { projectPath: getDispatcherPath(), orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.register('project', { projectPath: '/projects/club', orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getDurableConfig).mockResolvedValueOnce({ id: 'chat', name: 'Sage', color: 'blue', createdAt: '2026-12-11' });
      vi.mocked(getAgentRuntime).mockReturnValue(awake(true));

      await captureAwakeDispatchersForRestart();

      const sessions = JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions;
      expect(sessions).toEqual([expect.objectContaining({
        agentId: 'chat', agentName: 'Sage', projectPath: getDispatcherChatPath(), sessionId: 'chat-session', kind: 'durable', resumeStrategy: 'auto',
      })]);
      vi.mocked(pathExists).mockResolvedValue(true);
      expect((await loadPendingResume())?.sessions.map((session) => session.agentId)).toEqual(['chat']);
    });

    it('records nothing for a Dispatcher chat that is asleep, and clears an earlier record', async () => {
      await fsp.writeFile(statePath, JSON.stringify({ version: 1, capturedAt: new Date().toISOString(), appVersion: '0.38.0', sessions: [] }));
      agentRegistry.register('chat', { projectPath: getDispatcherChatPath(), orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getAgentRuntime).mockReturnValue(awake(false));

      await captureAwakeDispatchersForRestart();

      expect(fs.existsSync(statePath)).toBe(false);
    });

    it('leaves the record alone once a shutdown has closed launches', async () => {
      // The first restart (or the update restart) wrote this, then stopped its agents.
      const written = JSON.stringify({ version: 1, capturedAt: new Date().toISOString(), appVersion: '0.38.0', sessions: [{ agentId: 'chat', projectPath: getDispatcherChatPath(), resumeStrategy: 'auto' }] });
      await fsp.writeFile(statePath, written);
      agentRegistry.register('chat', { projectPath: getDispatcherChatPath(), orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getAgentRuntime).mockReturnValue(awake(false));
      closeLaunches('restarting');
      try {
        await captureAwakeDispatchersForRestart();
      } finally {
        reopenLaunches();
      }

      expect(await fsp.readFile(statePath, 'utf-8')).toBe(written);
    });

    it('records nothing once a shutdown has closed launches, even with a Dispatcher still awake', async () => {
      agentRegistry.register('chat', { projectPath: getDispatcherChatPath(), orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getAgentRuntime).mockReturnValue(awake(true));
      closeLaunches('quitting');
      try {
        await captureAwakeDispatchersForRestart();
      } finally {
        reopenLaunches();
      }

      expect(fs.existsSync(statePath)).toBe(false);
    });

    it('keeps an update restart\'s record when a Restart arrives during its shutdown', async () => {
      agentRegistry.register('project', { projectPath: '/projects/club', orchestrator: 'claude-code', runtime: 'chat' });
      vi.mocked(getAgentRuntime).mockReturnValue(awake(true));
      await captureSessionState(new Map([['project', 'packing-pm']]));
      const written = await fsp.readFile(statePath, 'utf-8');
      // The update restart's shutdown closes launches and stops the agent.
      closeLaunches('restarting');
      vi.mocked(getAgentRuntime).mockReturnValue(awake(false));
      try {
        await captureAwakeDispatchersForRestart();
      } finally {
        reopenLaunches();
      }

      expect(await fsp.readFile(statePath, 'utf-8')).toBe(written);
      expect(JSON.parse(written).sessions).toEqual([expect.objectContaining({ agentId: 'project' })]);
    });
  });

  describe('loadPendingResume', () => {
    it('keeps the visible Dispatcher chat but skips the work agent on resume', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(getDurableConfig).mockResolvedValueOnce({ id: 'chat', name: 'Sage', color: 'blue', createdAt: '' });
      await fsp.writeFile(statePath, JSON.stringify({
        version: 1, capturedAt: new Date().toISOString(), appVersion: '0.38.0',
        sessions: [
          { agentId: 'work', projectPath: getDispatcherPath(), resumeStrategy: 'auto' },
          { agentId: 'chat', projectPath: getDispatcherChatPath(), resumeStrategy: 'auto' },
          { agentId: 'project', projectPath: '/projects/dispatcher', resumeStrategy: 'auto' },
        ],
      }));
      const state = await loadPendingResume();
      expect(state?.sessions.map((session) => session.agentId)).toEqual(['chat', 'project']);
      expect(state?.sessions[0].agentName).toBe('Sage');
    });

    it('uses the Dispatcher role if a legacy chat name cannot be looked up', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(getDurableConfig).mockRejectedValueOnce(new Error('unavailable'));
      await fsp.writeFile(statePath, JSON.stringify({
        version: 1, capturedAt: new Date().toISOString(), appVersion: '0.38.0',
        sessions: [{ agentId: 'chat', agentName: 'chat', projectPath: getDispatcherChatPath(), resumeStrategy: 'manual' }],
      }));
      expect((await loadPendingResume())?.sessions[0].agentName).toBe('Dispatcher');
    });

    it('returns null when file does not exist', async () => {
      const result = await loadPendingResume();
      expect(result).toBeNull();
    });

    it('returns null and deletes file when version mismatches', async () => {
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      await fsp.writeFile(statePath, JSON.stringify({
        version: 999,
        capturedAt: new Date().toISOString(),
        appVersion: '0.38.0',
        sessions: [],
      }));

      const result = await loadPendingResume();
      expect(result).toBeNull();
    });

    it('returns null and deletes file when stale (>24h)', async () => {
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      await fsp.writeFile(statePath, JSON.stringify({
        version: 1,
        capturedAt: staleDate,
        appVersion: '0.38.0',
        sessions: [{ agentId: 'test', resumeStrategy: 'auto' }],
      }));

      const result = await loadPendingResume();
      expect(result).toBeNull();
    });

    it('returns sessions when file is valid and fresh', async () => {
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      await fsp.writeFile(statePath, JSON.stringify({
        version: 1,
        capturedAt: new Date().toISOString(),
        appVersion: '0.38.0',
        sessions: [{ agentId: 'darling-gazelle', resumeStrategy: 'auto', sessionId: 'abc', projectPath: '/projects/club' }],
      }));

      // pathExists must return true so directory validation doesn't filter out the session
      vi.mocked(pathExists).mockResolvedValue(true);

      const result = await loadPendingResume();
      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].agentId).toBe('darling-gazelle');
    });
  });

  describe('clearPendingResume', () => {
    it('deletes the state file', async () => {
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      await fsp.writeFile(statePath, '{}');

      await clearPendingResume();

      await expect(fsp.access(statePath)).rejects.toThrow();
    });

    it('does not throw when file does not exist', async () => {
      await expect(clearPendingResume()).resolves.not.toThrow();
    });
  });

  describe('getLiveAgentsForUpdate', () => {
    it('identifies Dispatcher roles without dropping either from the live set', () => {
      for (const [id, projectPath] of [
        ['work', getDispatcherPath()],
        ['chat', getDispatcherChatPath()],
        ['project', '/projects/dispatcher'],
      ]) agentRegistry.register(id, { projectPath, orchestrator: 'claude-code', runtime: 'pty' });
      const byId = Object.fromEntries(getLiveAgentsForUpdate().map((agent) => [agent.agentId, agent]));
      expect(byId.work.dispatcherRole).toBe('work');
      expect(byId.chat.dispatcherRole).toBe('chat');
      expect(byId.project.dispatcherRole).toBeUndefined();
    });

    it('counts queued and in-flight messages as work for remote approvals without changing the desktop gate', async () => {
      agentRegistry.register('pending-chat', { projectPath: '/project', orchestrator: 'claude-code', runtime: 'chat' });
      const runtime = {
        kind: 'chat', isRunning: () => true, getState: () => 'idle',
        getQueueState: () => ({ queuedMessageIds: ['queued'], queueStateSeq: 1, queueRemovalSupported: true }),
      } as AgentRuntime;
      vi.mocked(getAgentRuntime).mockReturnValue(runtime);
      expect(getLiveAgentsForUpdate()[0].isWorking).toBe(false);
      expect(getLiveAgentsForUpdate({ includePendingWork: true })[0].isWorking).toBe(true);
      runtime.getQueueState = () => ({ queuedMessageIds: [], queueStateSeq: 2, queueRemovalSupported: true });
      let finish!: () => void;
      const sending = runAgentWork('pending-chat', () => new Promise<void>((resolve) => { finish = resolve; }));
      expect(getLiveAgentsForUpdate({ includePendingWork: true })[0].isWorking).toBe(true);
      finish();
      await sending;
      expect(getLiveAgentsForUpdate({ includePendingWork: true })[0].isWorking).toBe(false);
      vi.mocked(getAgentRuntime).mockReset();
    });

    it('returns empty array when no agents are registered', () => {
      const result = getLiveAgentsForUpdate();
      expect(result).toEqual([]);
    });

    it('lists terminal, chat and headless agents the restart stops (#2053)', () => {
      const reg = (runtime: string) => ({ projectPath: '/projects/club', orchestrator: 'claude-code' as const, runtime });
      agentRegistry.register('pty-agent', reg('pty'));
      agentRegistry.register('chat-busy', reg('chat'));
      agentRegistry.register('chat-idle', reg('chat'));
      agentRegistry.register('chat-ended', reg('chat'));
      agentRegistry.register('headless-agent', reg('headless'));
      agentRegistry.register('headless-gone', reg('headless'));
      const chat = (running: boolean, state: string) => ({ kind: 'chat', isRunning: () => running, getState: () => state }) as unknown as AgentRuntime;
      const chats: Record<string, AgentRuntime> = {
        'chat-busy': chat(true, 'waiting_permission'),
        'chat-idle': chat(true, 'idle'),
        'chat-ended': chat(false, 'sleeping'),
      };
      vi.mocked(getAgentRuntime).mockImplementation((id: string) => chats[id]);
      vi.mocked(headlessManager.isHeadless).mockImplementation((id: string) => id === 'headless-agent');
      vi.mocked(ptyManager.getLastActivity).mockReturnValue(null);

      const byId = Object.fromEntries(getLiveAgentsForUpdate().map((a) => [a.agentId, a]));

      expect(Object.keys(byId).sort()).toEqual(['chat-busy', 'chat-idle', 'headless-agent', 'pty-agent']);
      expect(byId['chat-busy']).toMatchObject({ runtime: 'chat', isWorking: true });
      expect(byId['chat-idle']).toMatchObject({ runtime: 'chat', isWorking: false });
      // Chat resumes the way a terminal on the same provider does.
      expect(byId['chat-busy'].resumeStrategy).toBe(byId['pty-agent'].resumeStrategy);
      // A headless run ends with the restart; it isn't resumed.
      expect(byId['headless-agent']).toMatchObject({ runtime: 'headless', isWorking: true, resumeStrategy: 'manual' });
      expect(byId['pty-agent']).toMatchObject({ runtime: 'pty', isWorking: false });
      vi.mocked(getAgentRuntime).mockReset();
    });

    it('classifies agent as working when lastActivity is within 5 seconds', () => {
      agentRegistry.register('active-agent', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      const recentActivity = Date.now() - 2000; // 2 seconds ago — within threshold
      vi.mocked(ptyManager.getLastActivity).mockReturnValue(recentActivity);

      const result = getLiveAgentsForUpdate();

      expect(result).toHaveLength(1);
      expect(result[0].agentId).toBe('active-agent');
      expect(result[0].isWorking).toBe(true);
      expect(result[0].lastActivity).toBe(recentActivity);
    });

    it('classifies agent as idle when lastActivity is older than 5 seconds', () => {
      agentRegistry.register('idle-agent', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      const oldActivity = Date.now() - 10000; // 10 seconds ago — beyond threshold
      vi.mocked(ptyManager.getLastActivity).mockReturnValue(oldActivity);

      const result = getLiveAgentsForUpdate();

      expect(result).toHaveLength(1);
      expect(result[0].agentId).toBe('idle-agent');
      expect(result[0].isWorking).toBe(false);
      expect(result[0].lastActivity).toBe(oldActivity);
    });

    it('classifies agent as idle when lastActivity is null (no PTY data yet)', () => {
      agentRegistry.register('no-activity-agent', {
        projectPath: '/projects/club',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });

      vi.mocked(ptyManager.getLastActivity).mockReturnValue(null);

      const result = getLiveAgentsForUpdate();

      expect(result).toHaveLength(1);
      expect(result[0].agentId).toBe('no-activity-agent');
      expect(result[0].isWorking).toBe(false);
      expect(result[0].lastActivity).toBeNull();
    });

    it('handles multiple agents across different projects', () => {
      agentRegistry.register('agent-alpha', {
        projectPath: '/projects/alpha',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });
      agentRegistry.register('agent-beta', {
        projectPath: '/projects/beta',
        orchestrator: 'claude-code' as const,
        runtime: 'pty',
      });
      agentRegistry.register('agent-gamma-headless', {
        projectPath: '/projects/gamma',
        orchestrator: 'claude-code' as const,
        runtime: 'headless',
      });

      const now = Date.now();
      vi.mocked(ptyManager.getLastActivity).mockImplementation((agentId: string) => {
        if (agentId === 'agent-alpha') return now - 1000; // working (1 second ago)
        if (agentId === 'agent-beta') return now - 20000; // idle (20 seconds ago)
        return null;
      });

      const result = getLiveAgentsForUpdate();

      expect(result).toHaveLength(2);

      const alpha = result.find((r) => r.agentId === 'agent-alpha');
      const beta = result.find((r) => r.agentId === 'agent-beta');

      expect(alpha).toBeDefined();
      expect(alpha!.projectPath).toBe('/projects/alpha');
      expect(alpha!.isWorking).toBe(true);

      expect(beta).toBeDefined();
      expect(beta!.projectPath).toBe('/projects/beta');
      expect(beta!.isWorking).toBe(false);

      // Headless agent must not appear
      expect(result.find((r) => r.agentId === 'agent-gamma-headless')).toBeUndefined();
    });

    it('reports auto-resume for any provider that can resume sessions', () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getProvider).mockReturnValue({
        id: 'codex-cli',
        capabilities: { sessionResume: true, supportsAutoResumeAfterUpdate: true },
      } as never);
      agentRegistry.register('agent-codex', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'codex-cli',
      });

      const [entry] = getLiveAgentsForUpdate().filter((r) => r.agentId === 'agent-codex');
      // Previously hardcoded to claude-code in UpdateBanner, so Codex showed
      // "Manual resume" while the capture path already treated it as auto.
      expect(entry.resumeStrategy).toBe('auto');
    });

    it('reports manual resume when the provider cannot resume sessions', () => {
      vi.mocked(isSessionCapable).mockReturnValue(false);
      vi.mocked(getProvider).mockReturnValue({ id: 'basic-cli' } as never);
      agentRegistry.register('agent-basic', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'basic-cli',
      });

      const [entry] = getLiveAgentsForUpdate().filter((r) => r.agentId === 'agent-basic');
      expect(entry.resumeStrategy).toBe('manual');
    });

    it('agrees with the strategy the capture path records', async () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getProvider).mockReturnValue({
        id: 'codex-cli',
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions: vi.fn().mockResolvedValue([]),
      } as never);
      agentRegistry.register('agent-both', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'codex-cli',
      });

      const [preview] = getLiveAgentsForUpdate().filter((r) => r.agentId === 'agent-both');
      await captureSessionState(new Map());
      const written = JSON.parse(await fsp.readFile(statePath, 'utf-8'));
      const captured = written.sessions.find((x: { agentId: string }) => x.agentId === 'agent-both');

      // The badge shown before restarting must match what actually happens.
      expect(preview.resumeStrategy).toBe(captured.resumeStrategy);
    });
  });

  describe('session id resolution', () => {
    it('falls back to the provider session list when the CLI prints no id', async () => {
      // Codex's TUI prints no session id, so the buffer scrape finds nothing.
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(ptyManager.getBuffer).mockReturnValue('no id in here');
      const listSessions = vi.fn().mockResolvedValue([
        { sessionId: 'newest-session', startedAt: 'a', lastActiveAt: 'b' },
        { sessionId: 'older-session', startedAt: 'c', lastActiveAt: 'd' },
      ]);
      vi.mocked(getProvider).mockReturnValue({
        id: 'codex-cli',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions,
      } as never);

      agentRegistry.register('agent-fallback', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'codex-cli',
      });
      await captureSessionState(new Map());

      const written = JSON.parse(await fsp.readFile(statePath, 'utf-8'));
      const entry = written.sessions.find((x: { agentId: string }) => x.agentId === 'agent-fallback');
      // Without this the resume degrades to "most recent session in this cwd",
      // which picks the wrong conversation when agents share a directory.
      expect(entry.sessionId).toBe('newest-session');
      expect(entry.sessionStarted).toBe(true);
    });

    it('gives two agents that share a folder their own conversations, by their hooks', async () => {
      clearHookSessionIds();
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getProvider).mockReturnValue({
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions: vi.fn().mockResolvedValue(['nested', 'second', 'first', 'old'].map((sessionId) => ({ sessionId, startedAt: 'a', lastActiveAt: 'b' }))),
      } as never);
      for (const [id, nonce, reported, run] of [
        ['agent-first', 'n1', 'first', 'n1'],
        ['agent-second', 'n2', 'second', 'n2'],
        // Its hooks last spoke in an earlier run, or of a session not on disk yet: the newest one, as without them.
        ['agent-earlier', 'n3', 'old', 'n0'],
        ['agent-unsaved', 'n4', 'not-on-disk', 'n4'],
      ]) {
        agentRegistry.register(id, { runtime: 'pty', projectPath: '/proj', orchestrator: 'claude-code', nonce } as never);
        noteHookSessionId(id, 'claude-code', reported, undefined, { id: run });
      }
      try {
        await captureSessionState(new Map());
        const { sessions } = JSON.parse(await fsp.readFile(statePath, 'utf-8')) as { sessions: Array<{ agentId: string; sessionId: string }> };
        expect(Object.fromEntries(sessions.map((entry) => [entry.agentId, entry.sessionId]))).toEqual({
          'agent-first': 'first', 'agent-second': 'second', 'agent-earlier': 'nested', 'agent-unsaved': 'nested',
        });
        expect(takeHookSessionId('agent-first', 'claude-code', 0)).toBe('first');
      } finally { clearHookSessionIds(); }
    });

    it('takes the newest conversation when a new one began without the last turn ending, and the agent\'s own once it reports again', async () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getProvider).mockReturnValue({
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions: vi.fn().mockResolvedValue(['B', 'A'].map((sessionId) => ({ sessionId, startedAt: 'a', lastActiveAt: 'b' }))),
      } as never);
      agentRegistry.register('agent-cleared', { runtime: 'pty', projectPath: '/proj', orchestrator: 'claude-code', nonce: 'n1' } as never);
      const hook = (id: string, turn: 'started' | 'running' | 'ended') => noteHookSessionId('agent-cleared', 'claude-code', id, undefined, { id: 'n1', turn });
      const captured = async () => {
        await captureSessionState(new Map());
        return JSON.parse(await fsp.readFile(statePath, 'utf-8')).sessions[0].sessionId;
      };
      clearHookSessionIds();
      try {
        hook('A', 'started');
        hook('A', 'running');
        hook('B', 'started');
        hook('B', 'ended');
        expect(await captured()).toBe('B');
        hook('A', 'running');
        expect(await captured()).toBe('A');
      } finally { clearHookSessionIds(); }
    });

    // #2074: an agent still starting at restart has no session; resuming would
    // drop its mission, so the entry says it never started.
    it('records sessionStarted: false when no session exists on disk for the agent', async () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(ptyManager.getBuffer).mockReturnValue('still booting');
      vi.mocked(getProvider).mockReturnValue({
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions: vi.fn().mockResolvedValue([]),
      } as never);

      agentRegistry.register('agent-starting', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'claude-code',
      });
      await captureSessionState(new Map(), new Map([['agent-starting', { kind: 'durable' as const, mission: 'Do the thing' }]]));

      const written = JSON.parse(await fsp.readFile(statePath, 'utf-8'));
      const entry = written.sessions.find((x: { agentId: string }) => x.agentId === 'agent-starting');
      expect(entry).toMatchObject({ sessionId: null, sessionStarted: false, mission: 'Do the thing' });
    });

    it('prefers the id the CLI printed over the session list', async () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      const listSessions = vi.fn().mockResolvedValue([
        { sessionId: 'from-disk', startedAt: 'a', lastActiveAt: 'b' },
      ]);
      vi.mocked(getProvider).mockReturnValue({
        id: 'claude-code',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue('from-buffer'),
        listSessions,
      } as never);

      agentRegistry.register('agent-scraped', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'claude-code',
      });
      await captureSessionState(new Map());

      const written = JSON.parse(await fsp.readFile(statePath, 'utf-8'));
      const entry = written.sessions.find((x: { agentId: string }) => x.agentId === 'agent-scraped');
      expect(entry.sessionId).toBe('from-buffer');
      expect(listSessions).not.toHaveBeenCalled();
    });

    it('still captures the agent when the session lookup fails', async () => {
      vi.mocked(isSessionCapable).mockReturnValue(true);
      vi.mocked(getProvider).mockReturnValue({
        id: 'codex-cli',
        capabilities: { sessionResume: true },
        extractSessionId: vi.fn().mockReturnValue(null),
        listSessions: vi.fn().mockRejectedValue(new Error('store unreadable')),
      } as never);

      agentRegistry.register('agent-broken-store', {
        runtime: 'pty', projectPath: '/proj', orchestrator: 'codex-cli',
      });
      await captureSessionState(new Map());

      const written = JSON.parse(await fsp.readFile(statePath, 'utf-8'));
      const entry = written.sessions.find((x: { agentId: string }) => x.agentId === 'agent-broken-store');
      // A failed lookup degrades to resume-most-recent, never to losing the agent.
      expect(entry).toBeDefined();
      expect(entry.sessionId).toBeNull();
      expect(entry.resumeStrategy).toBe('auto');
      // Can't tell whether a session exists: left unset, so the queue resumes the most recent one
      expect(entry.sessionStarted).toBeUndefined();
    });
  });
});
