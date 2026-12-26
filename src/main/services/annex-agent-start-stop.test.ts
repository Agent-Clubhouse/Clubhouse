import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { DurableAgentConfig, Project } from '../../shared/types';
import type { AgentRegistration } from './agent-registry';
import type { QuickAgentEntry } from './quick-agent-service';

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  registryUntrack: vi.fn(),
  killAgent: vi.fn(),
  spawnAgent: vi.fn(),
  findAgentAcrossProjects: vi.fn(),
  waitForAgentRunning: vi.fn(),
  isAgentRunning: vi.fn(),
  noteAgentActivity: vi.fn(),
  broadcastAndBuffer: vi.fn(),
  safeSend: vi.fn(),
  boundedErrorMeta: vi.fn(),
  broadcastSnapshotRefresh: vi.fn(),
  controlFence: vi.fn(),
  controlStillAllowed: vi.fn(),
  sendWsError: vi.fn(),
  shellsIsAnothers: vi.fn(),
  logFailure: vi.fn(),
  appLog: vi.fn(),
  getShellCwd: vi.fn(),
  startQuickAgent: vi.fn(),
}));

vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: mocks.registryGet,
    untrack: mocks.registryUntrack,
  },
}));
vi.mock('./agent-system', () => ({
  killAgent: mocks.killAgent,
  spawnAgent: mocks.spawnAgent,
}));
vi.mock('./annex-agent-lookup', () => ({
  findAgentAcrossProjects: mocks.findAgentAcrossProjects,
  findProjectById: vi.fn(),
  waitForAgentRunning: mocks.waitForAgentRunning,
}));
vi.mock('./annex-agent-status', () => ({
  isAgentRunning: mocks.isAgentRunning,
  noteAgentActivity: mocks.noteAgentActivity,
}));
vi.mock('./annex-live-frames', () => ({
  broadcastAndBuffer: mocks.broadcastAndBuffer,
  safeSend: mocks.safeSend,
}));
vi.mock('./annex-route', () => ({
  boundedErrorMeta: mocks.boundedErrorMeta,
}));
vi.mock('./annex-snapshot', () => ({
  broadcastSnapshotRefresh: mocks.broadcastSnapshotRefresh,
}));
vi.mock('./annex-sockets', () => ({
  controlFence: mocks.controlFence,
  controlStillAllowed: mocks.controlStillAllowed,
}));
vi.mock('./annex-terminals', () => ({
  sendWsError: mocks.sendWsError,
  shells: {
    isAnothers: mocks.shellsIsAnothers,
  },
}));
vi.mock('./log-failure', () => ({
  logFailure: mocks.logFailure,
}));
vi.mock('./log-service', () => ({
  appLog: mocks.appLog,
}));
vi.mock('./pty-manager', () => ({
  getShellCwd: mocks.getShellCwd,
}));
vi.mock('./quick-agent-service', () => ({
  startQuickAgent: mocks.startQuickAgent,
}));

import {
  handleKillAgentWs,
  handleSpawnQuickAgentWs,
  handleWakeAgentWs,
  stopAgentForAnnex,
} from './annex-agent-start-stop';

function makeWs(): WebSocket {
  return { readyState: 1 } as unknown as WebSocket;
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'Demo',
    path: '/workspace/demo',
    orchestrator: 'codex',
    ...overrides,
  };
}

function makeDurableConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'bold-falcon',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00.000Z',
    worktreePath: '/workspace/demo/.clubhouse/agents/bold-falcon',
    model: 'sonnet',
    orchestrator: 'claude-code',
    freeAgentMode: false,
    lastSessionId: 'sess-42',
    ...overrides,
  };
}

function makeRegistration(overrides: Partial<AgentRegistration> = {}): AgentRegistration {
  return {
    projectPath: '/workspace/reg',
    orchestrator: 'copilot-cli',
    runtime: 'pty',
    ...overrides,
  };
}

function makeQuickEntry(overrides: Partial<QuickAgentEntry> = {}): QuickAgentEntry {
  return {
    id: 'quick-1',
    name: 'swift-otter',
    kind: 'quick',
    status: 'starting',
    prompt: 'Fix lint',
    model: 'opus',
    orchestrator: 'codex',
    freeAgentMode: true,
    parentAgentId: 'agent-1',
    projectId: 'proj-1',
    spawnedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('annex-agent-start-stop', () => {
  let fenceFn: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    fenceFn = vi.fn();
    mocks.controlFence.mockReturnValue(fenceFn);
    mocks.controlStillAllowed.mockReturnValue(true);
    mocks.shellsIsAnothers.mockReturnValue(false);
    mocks.isAgentRunning.mockReturnValue(false);
    mocks.registryGet.mockReturnValue(undefined);
    mocks.getShellCwd.mockReturnValue(undefined);
    mocks.findAgentAcrossProjects.mockResolvedValue(null);
    mocks.killAgent.mockResolvedValue(undefined);
    mocks.spawnAgent.mockResolvedValue(undefined);
    mocks.waitForAgentRunning.mockResolvedValue(undefined);
    mocks.boundedErrorMeta.mockReturnValue({ errorName: 'Error' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('handleSpawnQuickAgentWs', () => {
    it('spawns a quick agent with explicit payload fields, control fence, and sends spawn ack', async () => {
      const ws = makeWs();
      const project = makeProject({ orchestrator: 'codex' });
      mocks.startQuickAgent.mockResolvedValue(makeQuickEntry());

      await handleSpawnQuickAgentWs(ws, project, {
        prompt: 'Check build',
        model: 'opus',
        orchestrator: 'copilot-cli',
        freeAgentMode: true,
        parentAgentId: 'parent-9',
      });

      expect(mocks.controlFence).toHaveBeenCalledWith(ws);
      expect(mocks.startQuickAgent).toHaveBeenCalledWith({
        project: { id: 'proj-1', path: '/workspace/demo' },
        prompt: 'Check build',
        model: 'opus',
        orchestrator: 'copilot-cli',
        freeAgentMode: true,
        parentAgentId: 'parent-9',
        beforeCreate: fenceFn,
      });
      expect(mocks.safeSend).toHaveBeenCalledTimes(1);
      const [sentWs, sentRaw] = mocks.safeSend.mock.calls[0];
      expect(sentWs).toBe(ws);
      expect(JSON.parse(sentRaw as string)).toEqual({
        type: 'agent:spawn:ack',
        payload: { id: 'quick-1', name: 'swift-otter', status: 'starting' },
      });
      expect(mocks.sendWsError).not.toHaveBeenCalled();
      expect(mocks.appLog).not.toHaveBeenCalled();
    });

    it('falls back to project.orchestrator then claude-code, and defaults freeAgentMode to false', async () => {
      const ws = makeWs();
      mocks.startQuickAgent.mockResolvedValue(makeQuickEntry({ id: 'quick-2', name: 'calm-hare' }));

      await handleSpawnQuickAgentWs(ws, makeProject({ orchestrator: 'codex' }), {
        prompt: 'Run tests',
        orchestrator: '',
        parentAgentId: null,
      });
      expect(mocks.startQuickAgent.mock.calls[0][0]).toEqual({
        project: { id: 'proj-1', path: '/workspace/demo' },
        prompt: 'Run tests',
        model: undefined,
        orchestrator: 'codex',
        freeAgentMode: false,
        parentAgentId: null,
        beforeCreate: fenceFn,
      });

      await handleSpawnQuickAgentWs(ws, makeProject({ orchestrator: undefined }), {
        prompt: 'Default cli',
        parentAgentId: null,
      });
      expect(mocks.startQuickAgent.mock.calls[1][0]).toEqual({
        project: { id: 'proj-1', path: '/workspace/demo' },
        prompt: 'Default cli',
        model: undefined,
        orchestrator: 'claude-code',
        freeAgentMode: false,
        parentAgentId: null,
        beforeCreate: fenceFn,
      });
    });

    it('logs bounded metadata and sends spawn_failed when startQuickAgent throws', async () => {
      const ws = makeWs();
      const boom = new Error('sensitive prompt text must not be logged directly');
      mocks.startQuickAgent.mockRejectedValue(boom);
      mocks.boundedErrorMeta.mockReturnValue({ errorName: 'Error', errorCode: 'EFAIL' });

      await handleSpawnQuickAgentWs(ws, makeProject(), { prompt: 'Oops', parentAgentId: null });

      expect(mocks.boundedErrorMeta).toHaveBeenCalledWith(boom);
      expect(mocks.appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Annex quick agent spawn failed', {
        meta: { errorName: 'Error', errorCode: 'EFAIL' },
      });
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'spawn_failed');
      expect(mocks.safeSend).not.toHaveBeenCalled();
    });
  });

  describe('stopAgentForAnnex', () => {
    it('defaults plainShell to false, omits exitCommand and beforeStop when absent, and checks isAgentRunning after killAgent', async () => {
      const callOrder: string[] = [];
      mocks.killAgent.mockImplementation(async () => {
        callOrder.push('killAgent');
      });
      mocks.isAgentRunning.mockImplementation(() => {
        callOrder.push('isAgentRunning');
        return false;
      });

      await stopAgentForAnnex('agent-1', '/workspace/demo', 'claude-code');

      expect(callOrder).toEqual(['killAgent', 'isAgentRunning']);
      expect(mocks.killAgent).toHaveBeenCalledWith(
        'agent-1',
        '/workspace/demo',
        'claude-code',
        'user',
        { waitForExit: true, throwOnFailure: true },
      );
      const passedOpts = mocks.killAgent.mock.calls[0][4] as Record<string, unknown>;
      expect('exitCommand' in passedOpts).toBe(false);
      expect('beforeStop' in passedOpts).toBe(false);
      expect(mocks.isAgentRunning).toHaveBeenCalledWith('agent-1');
    });

    it('passes exitCommand for plain shells and forwards beforeStop when provided', async () => {
      const beforeStop = vi.fn();
      await stopAgentForAnnex('shell-1', '/workspace/demo', undefined, true, beforeStop);

      expect(mocks.killAgent).toHaveBeenCalledWith(
        'shell-1',
        '/workspace/demo',
        undefined,
        'user',
        { waitForExit: true, throwOnFailure: true, exitCommand: 'exit\r', beforeStop },
      );
    });

    it('throws agent_still_running if agent remains running after killAgent', async () => {
      mocks.isAgentRunning.mockReturnValue(true);

      await expect(stopAgentForAnnex('agent-1', '/workspace/demo')).rejects.toThrow('agent_still_running');
    });

    it('propagates killAgent rejection without checking isAgentRunning', async () => {
      mocks.killAgent.mockRejectedValue(new Error('kill_timeout'));

      await expect(stopAgentForAnnex('agent-1', '/workspace/demo')).rejects.toThrow('kill_timeout');
      expect(mocks.isAgentRunning).not.toHaveBeenCalled();
    });
  });

  describe('handleKillAgentWs', () => {
    it('stops a durable agent, prefers info.project.path over registration.projectPath and registration.orchestrator over config.orchestrator, and waits for stop before acking', async () => {
      const ws = makeWs();
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig({ orchestrator: 'claude-code' }),
        project: makeProject({ path: '/workspace/durable-proj' }),
      });
      mocks.registryGet.mockReturnValue(
        makeRegistration({ projectPath: '/workspace/reg-proj', orchestrator: 'codex' }),
      );

      let resolveKill!: () => void;
      mocks.killAgent.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveKill = resolve;
          }),
      );

      const killPromise = handleKillAgentWs(ws, 'agent-1');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mocks.killAgent).toHaveBeenCalledTimes(1);
      expect(mocks.safeSend).not.toHaveBeenCalled();

      resolveKill();
      await killPromise;

      expect(mocks.controlFence).toHaveBeenCalledWith(ws);
      expect(mocks.killAgent).toHaveBeenCalledWith(
        'agent-1',
        '/workspace/durable-proj',
        'codex',
        'user',
        { waitForExit: true, throwOnFailure: true, beforeStop: fenceFn },
      );
      expect(mocks.safeSend).toHaveBeenCalledTimes(1);
      expect(mocks.safeSend.mock.calls[0][0]).toBe(ws);
      expect(JSON.parse(mocks.safeSend.mock.calls[0][1] as string)).toEqual({
        type: 'agent:kill:ack',
        payload: { agentId: 'agent-1' },
      });
    });

    it('falls back to registration.projectPath for quick agents without durable config', async () => {
      const ws = makeWs();
      mocks.findAgentAcrossProjects.mockResolvedValue(null);
      mocks.registryGet.mockReturnValue(
        makeRegistration({ projectPath: '/workspace/quick-proj', orchestrator: 'copilot-cli' }),
      );
      mocks.getShellCwd.mockReturnValue(undefined);

      await handleKillAgentWs(ws, 'quick-7');

      expect(mocks.killAgent).toHaveBeenCalledWith(
        'quick-7',
        '/workspace/quick-proj',
        'copilot-cli',
        'user',
        { waitForExit: true, throwOnFailure: true, beforeStop: fenceFn },
      );
    });

    it('falls back to shellCwd with exitCommand for plain shells and treats empty-string shellCwd as plainShell', async () => {
      const ws = makeWs();
      mocks.getShellCwd.mockReturnValue('/workspace/plain-shell');

      await handleKillAgentWs(ws, 'shell-9');

      expect(mocks.killAgent).toHaveBeenCalledWith(
        'shell-9',
        '/workspace/plain-shell',
        undefined,
        'user',
        { waitForExit: true, throwOnFailure: true, exitCommand: 'exit\r', beforeStop: fenceFn },
      );

      // Empty-string shellCwd is !== undefined so plainShell remains true while projectPath falls back to info
      mocks.killAgent.mockClear();
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig({ orchestrator: 'claude-code' }),
        project: makeProject({ path: '/workspace/demo' }),
      });
      mocks.getShellCwd.mockReturnValue('');

      await handleKillAgentWs(ws, 'agent-empty-cwd');

      expect(mocks.killAgent).toHaveBeenCalledWith(
        'agent-empty-cwd',
        '/workspace/demo',
        'claude-code',
        'user',
        { waitForExit: true, throwOnFailure: true, exitCommand: 'exit\r', beforeStop: fenceFn },
      );
    });

    it('returns agent_not_found when no projectPath can be resolved without checking controlStillAllowed', async () => {
      const ws = makeWs();
      await handleKillAgentWs(ws, 'unknown-agent');

      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'agent_not_found');
      expect(mocks.controlStillAllowed).not.toHaveBeenCalled();
      expect(mocks.killAgent).not.toHaveBeenCalled();
    });

    it('answers another controller shell as agent_not_found only after deferred lookup settles (no existence oracle)', async () => {
      const ws = makeWs();
      const events: string[] = [];
      let resolveLookup!: (value: { config: DurableAgentConfig; project: Project }) => void;
      mocks.shellsIsAnothers.mockImplementation(() => {
        events.push('isAnothers');
        return true;
      });
      mocks.findAgentAcrossProjects.mockImplementation(
        () =>
          new Promise((resolve) => {
            events.push('findAgentAcrossProjects');
            resolveLookup = resolve;
          }),
      );
      mocks.registryGet.mockReturnValue(makeRegistration());
      mocks.getShellCwd.mockReturnValue('/workspace/shell');
      mocks.sendWsError.mockImplementation(() => {
        events.push('sendWsError');
      });

      const killPromise = handleKillAgentWs(ws, 'foreign-shell');
      await Promise.resolve();
      await Promise.resolve();

      // Lookup has started, but no response may be sent before lookup settles
      expect(events).toEqual(['isAnothers', 'findAgentAcrossProjects']);
      expect(mocks.sendWsError).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();

      resolveLookup({ config: makeDurableConfig(), project: makeProject() });
      await killPromise;

      expect(events).toEqual(['isAnothers', 'findAgentAcrossProjects', 'sendWsError']);
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'agent_not_found');
      expect(mocks.controlStillAllowed).not.toHaveBeenCalled();
      expect(mocks.killAgent).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();
    });

    it('re-checks control and shell ownership AFTER lookup settles, returning authorization_revoked without killing', async () => {
      const ws = makeWs();

      // Case 1: control is revoked while lookup is pending
      let controlAllowed = true;
      let resolveLookup1!: (value: { config: DurableAgentConfig; project: Project }) => void;
      mocks.controlStillAllowed.mockImplementation(() => controlAllowed);
      mocks.findAgentAcrossProjects.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLookup1 = resolve;
          }),
      );

      const p1 = handleKillAgentWs(ws, 'agent-1');
      await Promise.resolve();
      expect(mocks.controlStillAllowed).not.toHaveBeenCalled();
      expect(mocks.sendWsError).not.toHaveBeenCalled();

      controlAllowed = false;
      resolveLookup1({ config: makeDurableConfig(), project: makeProject() });
      await p1;

      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'authorization_revoked');
      expect(mocks.killAgent).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();

      // Case 2: controlStillAllowed stays true, but shell becomes another controller's while lookup is pending
      mocks.sendWsError.mockClear();
      mocks.shellsIsAnothers.mockClear();
      controlAllowed = true;
      let foreignNow = false;
      let resolveLookup2!: (value: { config: DurableAgentConfig; project: Project }) => void;
      mocks.shellsIsAnothers.mockImplementation(() => foreignNow);
      mocks.findAgentAcrossProjects.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLookup2 = resolve;
          }),
      );

      const p2 = handleKillAgentWs(ws, 'shell-raced');
      await Promise.resolve();
      // Only the initial entry check ran before lookup settled
      expect(mocks.shellsIsAnothers).toHaveBeenCalledTimes(1);
      expect(mocks.sendWsError).not.toHaveBeenCalled();

      foreignNow = true;
      resolveLookup2({ config: makeDurableConfig(), project: makeProject() });
      await p2;

      expect(mocks.shellsIsAnothers).toHaveBeenCalledTimes(2);
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'authorization_revoked');
      expect(mocks.killAgent).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();
    });

    it('logs failure, forwards Error message or stop_failed, and never sends kill:ack on rejected kills', async () => {
      const ws = makeWs();
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig(),
        project: makeProject(),
      });

      const err = new Error('kill_denied');
      mocks.killAgent.mockRejectedValueOnce(err);
      await handleKillAgentWs(ws, 'agent-1');
      expect(mocks.logFailure).toHaveBeenCalledWith('core:annex', 'Failed to stop remote agent', err, { agentId: 'agent-1' });
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'kill_denied');
      expect(mocks.safeSend).not.toHaveBeenCalled();

      mocks.logFailure.mockClear();
      mocks.sendWsError.mockClear();
      mocks.safeSend.mockClear();
      mocks.killAgent.mockRejectedValueOnce('raw non-error rejection');
      await handleKillAgentWs(ws, 'agent-1');
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Failed to stop remote agent',
        'raw non-error rejection',
        { agentId: 'agent-1' },
      );
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'stop_failed');
      expect(mocks.safeSend).not.toHaveBeenCalled();
    });
  });

  describe('handleWakeAgentWs', () => {
    it('enforces lookup -> controlStillAllowed -> isAgentRunning guard order', async () => {
      const ws = makeWs();

      await handleWakeAgentWs(ws, 'missing', {});
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'agent_not_found');
      expect(mocks.controlStillAllowed).not.toHaveBeenCalled();
      expect(mocks.spawnAgent).not.toHaveBeenCalled();

      // Revoked authorization takes precedence over agent_already_running
      mocks.sendWsError.mockClear();
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig(),
        project: makeProject(),
      });
      mocks.controlStillAllowed.mockReturnValue(false);
      mocks.isAgentRunning.mockReturnValue(true);

      await handleWakeAgentWs(ws, 'agent-1', {});
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'authorization_revoked');
      expect(mocks.isAgentRunning).not.toHaveBeenCalled();
      expect(mocks.registryUntrack).not.toHaveBeenCalled();
      expect(mocks.spawnAgent).not.toHaveBeenCalled();

      // Already running blocks wake and does not untrack
      mocks.sendWsError.mockClear();
      mocks.controlStillAllowed.mockReturnValue(true);
      mocks.isAgentRunning.mockReturnValue(true);

      await handleWakeAgentWs(ws, 'agent-1', {});
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'agent_already_running');
      expect(mocks.registryUntrack).not.toHaveBeenCalled();
      expect(mocks.spawnAgent).not.toHaveBeenCalled();
    });

    it('untracks stale registration, logs wake lifecycle, waits for running before snapshot/ack, and sends wake ack', async () => {
      const ws = makeWs();
      const events: string[] = [];
      const config = makeDurableConfig({
        id: 'cfg-agent-1',
        name: 'bold-falcon',
        lastSessionId: 'sess-99',
        freeAgentMode: true,
        orchestrator: 'codex',
        model: 'sonnet',
        worktreePath: '/workspace/demo/.clubhouse/agents/bold-falcon',
      });
      const project = makeProject({ id: 'proj-1', path: '/workspace/demo' });
      mocks.findAgentAcrossProjects.mockResolvedValue({ config, project });
      mocks.registryGet.mockReturnValue(makeRegistration({ projectPath: '/stale/path', runtime: 'headless' }));

      let resolveWait!: () => void;
      const waitPromise = new Promise<void>((resolve) => {
        resolveWait = resolve;
      });
      mocks.registryUntrack.mockImplementation(() => { events.push('untrack'); });
      mocks.spawnAgent.mockImplementation(async () => { events.push('spawnAgent'); });
      mocks.noteAgentActivity.mockImplementation(() => { events.push('noteAgentActivity'); });
      mocks.broadcastAndBuffer.mockImplementation(() => { events.push('broadcastAndBuffer'); });
      mocks.waitForAgentRunning.mockImplementation(() => {
        events.push('waitForAgentRunning');
        return waitPromise;
      });
      mocks.broadcastSnapshotRefresh.mockImplementation(() => { events.push('broadcastSnapshotRefresh'); });
      mocks.safeSend.mockImplementation(() => { events.push('safeSend'); });

      const wakePromise = handleWakeAgentWs(ws, 'agent-1', { resume: true, mission: 'Ship it', model: 'opus' });

      // Flush microtasks up to waitForAgentRunning
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual(['untrack', 'spawnAgent', 'noteAgentActivity', 'broadcastAndBuffer', 'waitForAgentRunning']);
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();

      resolveWait();
      await wakePromise;

      expect(events).toEqual([
        'untrack',
        'spawnAgent',
        'noteAgentActivity',
        'broadcastAndBuffer',
        'waitForAgentRunning',
        'broadcastSnapshotRefresh',
        'safeSend',
      ]);
      expect(mocks.appLog).toHaveBeenNthCalledWith(
        1,
        'core:annex',
        'warn',
        'Stale agent registration found during WS wake — cleaning up before respawn',
        { meta: { agentId: 'agent-1', existingRegistration: { projectPath: '/stale/path', runtime: 'headless' } } },
      );
      expect(mocks.appLog).toHaveBeenNthCalledWith(
        2,
        'core:annex',
        'info',
        'Waking durable agent (WS)',
        {
          meta: {
            agentId: 'agent-1',
            agentName: 'bold-falcon',
            projectId: 'proj-1',
            cwd: '/workspace/demo/.clubhouse/agents/bold-falcon',
            model: 'opus',
            orchestrator: 'codex',
            resume: true,
          },
        },
      );
      expect(mocks.appLog).toHaveBeenNthCalledWith(
        3,
        'core:annex',
        'info',
        'Agent spawn completed successfully (WS)',
        { meta: { agentId: 'agent-1', agentName: 'bold-falcon' } },
      );
      expect(mocks.spawnAgent).toHaveBeenCalledWith({
        agentId: 'cfg-agent-1',
        projectPath: '/workspace/demo',
        cwd: '/workspace/demo/.clubhouse/agents/bold-falcon',
        kind: 'durable',
        model: 'opus',
        mission: 'Ship it',
        orchestrator: 'codex',
        freeAgentMode: true,
        resume: true,
        sessionId: 'sess-99',
        beforeCreate: fenceFn,
      });
      expect(mocks.noteAgentActivity).toHaveBeenCalledWith('cfg-agent-1');
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:woken', {
        agentId: 'cfg-agent-1',
        source: 'annex-v2',
      });
      expect(mocks.waitForAgentRunning).toHaveBeenCalledWith('cfg-agent-1');
      expect(mocks.safeSend.mock.calls[0][0]).toBe(ws);
      expect(JSON.parse(mocks.safeSend.mock.calls[0][1] as string)).toEqual({
        type: 'agent:wake:ack',
        payload: { agentId: 'cfg-agent-1', status: 'starting' },
      });
    });

    it('falls back to project.path, config defaults, and only sets resume when both options.resume and lastSessionId are truthy', async () => {
      const ws = makeWs();
      const project = makeProject({ id: 'proj-2', path: '/workspace/fallback' });

      // Case 1: options.resume=true without lastSessionId, and no model/orchestrator/worktreePath
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig({
          id: 'agent-2',
          worktreePath: undefined,
          model: undefined,
          orchestrator: undefined,
          lastSessionId: undefined,
        }),
        project,
      });

      await handleWakeAgentWs(ws, 'agent-2', { resume: true });

      expect(mocks.registryUntrack).not.toHaveBeenCalled();
      expect(mocks.appLog).toHaveBeenNthCalledWith(1, 'core:annex', 'info', 'Waking durable agent (WS)', {
        meta: {
          agentId: 'agent-2',
          agentName: 'bold-falcon',
          projectId: 'proj-2',
          cwd: '/workspace/fallback',
          model: 'default',
          orchestrator: 'default',
          resume: true,
        },
      });
      expect(mocks.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        cwd: '/workspace/fallback',
        model: undefined,
        orchestrator: undefined,
        resume: false,
        sessionId: undefined,
      }));

      // Case 2: options.resume=false with lastSessionId present -> resume: false, sessionId: undefined
      mocks.spawnAgent.mockClear();
      mocks.findAgentAcrossProjects.mockResolvedValue({
        config: makeDurableConfig({
          id: 'agent-3',
          model: 'haiku',
          lastSessionId: 'sess-existing',
        }),
        project,
      });

      await handleWakeAgentWs(ws, 'agent-3', { resume: false });

      expect(mocks.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        model: 'haiku',
        resume: false,
        sessionId: undefined,
      }));
    });

    it('logs failure at error level and sends wake_failed when spawnAgent or waitForAgentRunning rejects', async () => {
      const ws = makeWs();
      const config = makeDurableConfig();
      mocks.findAgentAcrossProjects.mockResolvedValue({ config, project: makeProject() });

      const spawnErr = new Error('spawn_crash');
      mocks.spawnAgent.mockRejectedValueOnce(spawnErr);
      await handleWakeAgentWs(ws, 'agent-1', {});

      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Failed to wake agent (WS)',
        spawnErr,
        { agentId: 'agent-1', agentName: 'bold-falcon' },
        'error',
      );
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'wake_failed');
      expect(mocks.noteAgentActivity).not.toHaveBeenCalled();
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();

      // Failure during waitForAgentRunning also catches and avoids ack/refresh
      mocks.logFailure.mockClear();
      mocks.sendWsError.mockClear();
      const waitErr = new Error('wait_crash');
      mocks.waitForAgentRunning.mockRejectedValueOnce(waitErr);
      await handleWakeAgentWs(ws, 'agent-1', {});

      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Failed to wake agent (WS)',
        waitErr,
        { agentId: 'agent-1', agentName: 'bold-falcon' },
        'error',
      );
      expect(mocks.sendWsError).toHaveBeenCalledWith(ws, 'wake_failed');
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();
      expect(mocks.safeSend).not.toHaveBeenCalled();
    });
  });
});
