import { IPC } from '../../../../shared/ipc-channels';
import { CHAT_CONTRACT_VERSION, messageDisplay, type ChatEvent } from '../../../../shared/chat';
import { groupChatEvent, groupChatMessage } from '../../../../shared/dispatcher-group-chat';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/clubhouse-test' },
  BrowserWindow: { getAllWindows: () => [] },
}));

const system = vi.hoisted(() => ({
  isAgentStarting: vi.fn(),
  isAgentRunning: vi.fn(),
  isAgentStopping: vi.fn(),
  waitForAgentStopped: vi.fn(),
  killAgent: vi.fn(),
  spawnAgent: vi.fn(),
}));
vi.mock('../../agent-system', () => system);

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  getAgentRuntime: vi.fn(),
  deliverNow: vi.fn(),
  listHelpersEverywhere: vi.fn(),
  listDurable: vi.fn(),
  updateDurableConfig: vi.fn(),
  listProjects: vi.fn(),
  broadcast: vi.fn(),
  getBindingsForAgent: vi.fn(),
  buildProviderMoveBootstrap: vi.fn(),
  formatPreservedQueueChunk: vi.fn(),
  savePreservedQueue: vi.fn(),
  readPreservedQueue: vi.fn(),
  removePreservedQueueMessages: vi.fn(),
  clearPreservedQueue: vi.fn(),
  readMoveHandoff: vi.fn(),
  clearMoveHandoff: vi.fn(),
}));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: mocks.registryGet } }));
vi.mock('../../agent-runtime', () => ({ getAgentRuntime: mocks.getAgentRuntime, terminalProcessIdentity: () => undefined }));
vi.mock('../../agent-runtime/checkpoint-tracker', () => ({
  BUSY_STATES: new Set(['starting', 'running', 'waiting_permission', 'waiting_input']),
}));
vi.mock('./helper-delivery', () => ({ deliverNow: mocks.deliverNow }));
vi.mock('../../helper-index', () => ({ listHelpersEverywhere: mocks.listHelpersEverywhere }));
vi.mock('../../agent-config', () => ({
  listDurable: mocks.listDurable,
  peekDurableConfigs: mocks.listDurable,
  getDurableConfig: async (project: string, id: string) => (await mocks.listDurable(project)).find((agent: { id: string }) => agent.id === id) ?? null,
  updateDurableConfig: mocks.updateDurableConfig,
}));
vi.mock('../../provider-move-bootstrap', () => ({
  buildProviderMoveBootstrap: mocks.buildProviderMoveBootstrap,
  formatPreservedQueueChunk: mocks.formatPreservedQueueChunk,
  validatePreservedQueue: vi.fn(),
  savePreservedQueue: mocks.savePreservedQueue,
  readPreservedQueue: mocks.readPreservedQueue,
  removePreservedQueueMessages: mocks.removePreservedQueueMessages,
  clearPreservedQueue: mocks.clearPreservedQueue,
}));
vi.mock('../../provider-move-handoff', () => ({
  readMoveHandoff: mocks.readMoveHandoff,
  clearMoveHandoff: mocks.clearMoveHandoff,
}));
vi.mock('../../project-store', () => ({ list: mocks.listProjects }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: mocks.broadcast }));
vi.mock('../binding-manager', () => ({ bindingManager: { getBindingsForAgent: mocks.getBindingsForAgent } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

import { sessionCaptureFor, whenSessionCapturesSettled } from '../../session-capture-barrier';
import { agentInputReadiness, durableAgentIn, sleepAgent, wakeWiredAgent } from './agent-lifecycle';

function freezeQueueForStop() {
  return { snapshot: () => ({ queuedMessages: [], pendingPermissionIds: [], pendingQuestionIds: [], hasActiveTurn: false }), release: vi.fn() };
}

const request = { callerId: 'dispatcher', targetId: 'target', targetName: 'boss' };

function parsed(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text!);
}

describe('agent-lifecycle', () => {
  /** Whether the target has a live session. */
  let running: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    running = true;
    system.isAgentRunning.mockImplementation((id: string) => id === 'target' && running);
    system.isAgentStopping.mockReturnValue(false);
    system.isAgentStarting.mockReturnValue(false);
    system.waitForAgentStopped.mockImplementation(async () => { running = false; return true; });
    system.killAgent.mockImplementation(async () => { running = false; });
    system.spawnAgent.mockImplementation(async () => { running = true; });
    mocks.registryGet.mockImplementation((id: string) =>
      id === 'target' && running ? { projectPath: '/proj', orchestrator: 'claude-code', runtime: 'chat' } : undefined);
    mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', freezeQueueForStop, getState: () => 'idle' });
    mocks.deliverNow.mockResolvedValue('delivered');
    mocks.listHelpersEverywhere.mockResolvedValue([]);
    mocks.listProjects.mockResolvedValue([{ path: '/proj' }]);
    mocks.listDurable.mockResolvedValue([{
      id: 'target', name: 'boss', model: 'opus', orchestrator: 'claude-code', worktreePath: '/proj/wt', freeAgentMode: false,
    }]);
    mocks.updateDurableConfig.mockResolvedValue(undefined);
    mocks.getBindingsForAgent.mockReturnValue([{ agentName: 'Dispatcher', targetId: 'target' }]);
    mocks.readPreservedQueue.mockResolvedValue([]);
    mocks.savePreservedQueue.mockImplementation(async (_id: string, items: unknown[]) => items.length);
    mocks.removePreservedQueueMessages.mockResolvedValue(0);
    mocks.clearPreservedQueue.mockImplementation(async (_id, options) => options?.commit?.(() => {}));
    mocks.readMoveHandoff.mockResolvedValue(null);
    mocks.clearMoveHandoff.mockResolvedValue(undefined);
    mocks.buildProviderMoveBootstrap.mockResolvedValue({
      text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\nNotice: native session continuity was reset.',
      routedSummary: 'Provider moved from claude-code to codex-cli.',
      sessionId: 'sess-prev',
      itemCount: 3,
      preservedQueuedCount: 0,
      deliveredQueuedIds: [],
      remainingQueuedCount: 0,
      truncated: false,
    });
    mocks.formatPreservedQueueChunk.mockImplementation((items: Array<{ messageId: string; text: string }>) => ({
      text: `[PRESERVED QUEUE]\n${items.map((i) => i.text).join('\n')}`,
      deliveredIds: items.map((i) => i.messageId),
      remainingCount: 0,
      truncated: false,
    }));
  });

  it('scrubs a planted mission in the wake caller log while preserving the UI error (#1919 QA)', async () => {
    running = false;
    const mission = 'WAKE-CALLER-PRIVATE-MISSION-1919';
    system.spawnAgent.mockRejectedValueOnce(new Error(`EACCES: ${mission}`));
    const result = await wakeWiredAgent({ ...request, mission });
    const { appLog } = await import('../../log-service');
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'wake_agent: could not wake target');
    expect(log?.[3]?.meta?.error).toBe(`EACCES: <redacted: ${mission.length} chars>`);
    expect(JSON.stringify(log)).not.toContain(mission);
    expect(result.content[0].text).toContain(mission);
    expect(mocks.broadcast).toHaveBeenCalledWith(expect.anything(), 'target', `EACCES: ${mission}`);
  });

  it('finds an agent in the one folder it is asked about, unless it was deleted', async () => {
    mocks.listDurable.mockResolvedValue([{ id: 'here', name: 'scribe' }, { id: 'gone', name: 'old', disposedAt: '2026-12-23T00:00:00Z' }]);
    expect(await durableAgentIn('/helpers', 'here')).toEqual({ projectPath: '/helpers', agentConfig: { id: 'here', name: 'scribe' } });
    expect(mocks.listDurable).toHaveBeenCalledWith('/helpers');
    expect(await durableAgentIn('/helpers', 'gone')).toBeNull();
    expect(await durableAgentIn('/helpers', 'nobody')).toBeNull();
    expect(mocks.listProjects).not.toHaveBeenCalled();
  });

  describe('sleepAgent', () => {
    it('refuses retired recipient admission before target discovery', async () => {
      const result = await sleepAgent({ ...request, force: true, assertAuthorized: () => { throw new Error('retired'); } });
      expect(result.isError).toBe(true);
      expect(mocks.listHelpersEverywhere).not.toHaveBeenCalled();
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it.each(['helpers', 'native stop'] as const)('rechecks original recipient authority after deferred %s preparation', async (stage) => {
      let admitted = true;
      let effects = 0;
      const assertAuthorized = () => { if (!admitted) throw new Error('retired'); };
      if (stage === 'helpers') mocks.listHelpersEverywhere.mockImplementationOnce(async () => { await Promise.resolve(); admitted = false; return []; });
      system.killAgent.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
        await Promise.resolve();
        if (stage === 'native stop') admitted = false;
        options.beforeStop();
        effects++;
      });
      const result = await sleepAgent({ ...request, force: true, assertAuthorized });
      expect(result.isError).toBe(true);
      expect(effects).toBe(0);
    });

    it('passes unchanged recipient authority to the native final stop fence exactly once', async () => {
      let effects = 0;
      const assertAuthorized = vi.fn();
      system.killAgent.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
        await Promise.resolve(); options.beforeStop(); effects++; running = false;
      });
      expect(parsed(await sleepAgent({ ...request, force: false, assertAuthorized })).status).toBe('sleeping');
      expect(effects).toBe(1);
      expect(system.killAgent).toHaveBeenCalledWith('target', '/proj', 'claude-code', 'agent_tool',
        { by: 'Dispatcher', waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function) });
    });

    it('keeps the no-force turn refusal at the final recipient stop boundary', async () => {
      let effects = 0;
      system.killAgent.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
        await Promise.resolve();
        mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', freezeQueueForStop, getState: () => 'running' });
        options.beforeStop(); effects++;
      });
      const result = await sleepAgent({ ...request, force: false, assertAuthorized: () => {} });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('mid-turn');
      expect(effects).toBe(0);
    });

    it('reports already_sleeping and stops nothing', async () => {
      running = false;
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result).status).toBe('already_sleeping');
      expect(result.isError).toBeFalsy();
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('stops an idle chat agent, waits for exit and records the caller', async () => {
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result)).toEqual({ agentId: 'target', agentName: 'boss', status: 'sleeping' });
      expect(system.killAgent).toHaveBeenCalledWith('target', '/proj', 'claude-code', 'agent_tool', { by: 'Dispatcher', waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function) });
      expect(mocks.broadcast).toHaveBeenCalledWith('agent:agent-sleeping', 'target');
    });

    it.each(['starting', 'running', 'waiting_permission', 'waiting_input'])('refuses a chat agent in %s without force', async (state) => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', getState: () => state });
      const result = await sleepAgent({ ...request, force: false });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({ status: 'refused', reason: 'mid_turn', state });
      expect(system.killAgent).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });

    it('refuses a chat without a full capture capability even with force', async () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', getState: () => 'idle' });
      expect((await sleepAgent({ ...request, force: true })).isError).toBe(true);
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('stops a chat agent mid-turn with force', async () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', freezeQueueForStop, getState: () => 'running' });
      const result = await sleepAgent({ ...request, force: true });
      expect(parsed(result).status).toBe('sleeping');
      expect(system.killAgent).toHaveBeenCalledTimes(1);
    });

    it('refuses a terminal agent without force and says its turn state is unknown', async () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      const result = await sleepAgent({ ...request, force: false });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({ status: 'refused', reason: 'turn_state_unknown' });
      expect(parsed(result).note).toContain('turn state is unknown');
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('refuses an agent with no runtime (headless) without force', async () => {
      mocks.getAgentRuntime.mockReturnValue(undefined);
      expect(parsed(await sleepAgent({ ...request, force: false })).reason).toBe('turn_state_unknown');
    });

    it('stops a terminal agent with force', async () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      expect(parsed(await sleepAgent({ ...request, force: true })).status).toBe('sleeping');
    });

    it('waits on a sleep already under way, without force and without a second kill', async () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      system.isAgentStopping.mockReturnValue(true);
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result).status).toBe('sleeping');
      expect(system.waitForAgentStopped).toHaveBeenCalledWith('target');
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('reports stopping when the agent has not exited', async () => {
      system.killAgent.mockResolvedValue(undefined);
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result).status).toBe('stopping');
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });

    it('lists running helpers without waiting on them, and leaves out sleeping ones', async () => {
      system.isAgentRunning.mockImplementation((id: string) => id === 'helper-1' || (id === 'target' && running));
      mocks.listHelpersEverywhere.mockResolvedValue([
        { projectPath: '/proj', config: { id: 'helper-1', name: 'awake' } },
        { projectPath: '/proj', config: { id: 'helper-2', name: 'asleep' } },
      ]);
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result).status).toBe('sleeping');
      expect(parsed(result).runningHelpers).toEqual([{ id: 'helper-1', name: 'awake' }]);
      expect(system.killAgent).toHaveBeenCalledTimes(1);
    });

    it('lists running helpers on a refusal too', async () => {
      system.isAgentRunning.mockImplementation((id: string) => id === 'helper-1' || (id === 'target' && running));
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      mocks.listHelpersEverywhere.mockResolvedValue([{ projectPath: '/proj', config: { id: 'helper-1', name: 'awake' } }]);
      expect(parsed(await sleepAgent({ ...request, force: false })).runningHelpers).toEqual([{ id: 'helper-1', name: 'awake' }]);
    });

    it('still sleeps the agent when its helpers can not be listed', async () => {
      mocks.listHelpersEverywhere.mockRejectedValue(new Error('unreadable'));
      const result = await sleepAgent({ ...request, force: false });
      expect(parsed(result).status).toBe('sleeping');
      expect(parsed(result).runningHelpers).toBeUndefined();
    });

    it('errors when the project path can not be found', async () => {
      mocks.registryGet.mockReturnValue(undefined);
      mocks.listDurable.mockResolvedValue([]);
      const result = await sleepAgent({ ...request, force: false });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('project path');
    });
  });

  describe('wakeWiredAgent', () => {
    beforeEach(() => { running = false; });

    it('keeps a wake retryable while reading saved configuration, then reports sleep again after refusal', async () => {
      expect(agentInputReadiness('target')).toBe('sleeping');
      let release!: () => void;
      const locate = vi.fn(() => new Promise<null>(resolve => { release = () => resolve(null); }));
      const pending = wakeWiredAgent({ ...request, locate });
      await vi.waitFor(() => expect(locate).toHaveBeenCalledOnce());
      try { expect(agentInputReadiness('target')).toBe('starting'); }
      finally { release(); await pending; }
      expect(agentInputReadiness('target')).toBe('sleeping');
    });

    it('does not call a native launch or stopping runtime sleeping before its registry entry exists', () => {
      system.isAgentStarting.mockReturnValue(true);
      expect(agentInputReadiness('target')).toBe('starting');
      system.isAgentStarting.mockReturnValue(false);
      system.isAgentStopping.mockReturnValue(true);
      expect(agentInputReadiness('target')).toBe('stopping');
      system.isAgentStopping.mockReturnValue(false);
      expect(agentInputReadiness('target')).toBe('sleeping');
    });

    it('reports starting while a live agent still has a pending launch command, then running once flushed (#5341)', () => {
      running = true;
      system.isAgentStarting.mockReturnValue(true);
      expect(agentInputReadiness('target')).toBe('starting');
      system.isAgentStarting.mockReturnValue(false);
      expect(agentInputReadiness('target')).toBe('running');
    });

    it('MCP05 refuses a replacement project resolved after the approved target lookup', async () => {
      const agentConfig = (await mocks.listDurable('/proj'))[0];
      const result = await wakeWiredAgent({ ...request, locate: async () => ({ projectPath: '/replacement', agentConfig }),
        admission: location => !location || location.projectPath === '/proj' });
      expect(result.isError).toBe(true); expect(system.spawnAgent).not.toHaveBeenCalled();
    });

    it('MCP05 rechecks the concrete approved location at the native creation boundary', async () => {
      let expectedPath = '/proj', release!: () => void, effects = 0;
      const preparation = new Promise<void>(resolve => { release = resolve; });
      system.spawnAgent.mockImplementationOnce(async (params: { beforeCreate?: () => void }) => { await preparation; params.beforeCreate?.(); effects++; });
      const pending = wakeWiredAgent({ ...request, admission: location => !location || location.projectPath === expectedPath });
      await vi.waitFor(() => expect(system.spawnAgent).toHaveBeenCalledOnce());
      expectedPath = '/replacement'; release();
      expect((await pending).isError).toBe(true); expect(effects).toBe(0);
    });

    it.each([false, true])('MCP05 final runtime preparation fences retired admission (revoked=%s)', async (revoke) => {
      let allowed = true, release!: () => void, creates = 0;
      const preparation = new Promise<void>(resolve => { release = resolve; });
      system.spawnAgent.mockImplementationOnce(async (params: { beforeCreate?: () => void }) => {
        await preparation;
        params.beforeCreate?.();
        creates++;
      });
      const result = wakeWiredAgent({ ...request, admission: () => allowed, authorize: async () => {
        if (!allowed) throw new Error('The connection was revoked before the agent could be woken.');
      } });
      await vi.waitFor(() => expect(system.spawnAgent).toHaveBeenCalledOnce());
      allowed = !revoke;
      release();
      const outcome = await result;
      expect(creates).toBe(revoke ? 0 : 1);
      expect(!!outcome.isError).toBe(revoke);
      expect(system.spawnAgent.mock.calls[0][0].beforeCreate).toEqual(expect.any(Function));
    });
    it('MCP05 never adds a creation fence to an unchanged local caller', async () => {
      await wakeWiredAgent({ ...request, mission: 'local message' });
      expect(system.spawnAgent.mock.calls[0][0]).not.toHaveProperty('beforeCreate');
      expect(system.spawnAgent.mock.calls[0][0]).not.toHaveProperty('beforeInput');
    });
    it('MCP05 retains message authority when delivering to an already-running recipient', async () => {
      running = true;
      let live = true;
      mocks.deliverNow.mockImplementationOnce(async (_id, _text, _routed, _task, beforeInput) => {
        await Promise.resolve(); live = false; beforeInput(); return 'delivered';
      });
      await expect(wakeWiredAgent({ ...request, mission: 'scoped message', admission: () => live })).rejects.toThrow('revoked before input');
    });
    it('#5115 keeps connection revocation wording and semantics for an MCP wake_agent admission', async () => {
      running = false;
      let live = true;
      const created = { kind: 'chat', isRunning: () => true };
      system.spawnAgent.mockImplementationOnce(async (params: { beforeCreate?: (rt: unknown) => void; beforeInput?: () => void }) => {
        params.beforeCreate?.(created);
        mocks.getAgentRuntime.mockReturnValue(created);
        live = false; // the connection is revoked after the provider opened
        params.beforeInput?.();
      });
      const admission = vi.fn(() => live);
      const result = await wakeWiredAgent({ ...request, mission: 'scoped message', admission });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Failed to wake agent: The connection was revoked before input.');
      // The connection admission is told the stage, and owning the runtime never overrides its answer.
      expect(admission).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ stage: 'input' }));
      const context = (admission.mock.lastCall as unknown as [unknown, { ownsRuntime(rt: unknown): boolean }])[1];
      expect(context.ownsRuntime(created)).toBe(true);
      expect(context.ownsRuntime({ kind: 'chat', isRunning: () => true })).toBe(false);
    });
    it('#5115 keeps connection wording when an MCP wake_agent admission refuses creation', async () => {
      running = false;
      let live = true;
      system.spawnAgent.mockImplementationOnce(async (params: { beforeCreate?: (rt: unknown) => void }) => { live = false; params.beforeCreate?.({}); });
      const result = await wakeWiredAgent({ ...request, mission: 'scoped message', admission: () => live });
      expect(result.content[0].text).toBe('Failed to wake agent: The connection was revoked before the agent could be woken.');
    });
    it('starts a sleeping agent with its own saved access and no permission mode', async () => {
      const result = await wakeWiredAgent({ ...request, mission: '[FROM:Dispatcher] go' });
      expect(parsed(result)).toEqual({ agentId: 'target', agentName: 'boss', status: 'running', resumed: false, messageDelivered: true });
      expect(mocks.broadcast).toHaveBeenCalledWith('agent:agent-waking', 'target');
      const params = system.spawnAgent.mock.calls[0][0];
      expect(params).toMatchObject({
        agentId: 'target', projectPath: '/proj', cwd: '/proj/wt', kind: 'durable', model: 'opus',
        mission: '[FROM:Dispatcher] go', orchestrator: 'claude-code', freeAgentMode: false, resume: false,
      });
      // spawnAgent resolves it from the target's project, whatever the caller runs at.
      expect(params).not.toHaveProperty('permissionMode');
    });

    it('keeps free agent mode only when the target has it saved', async () => {
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', freeAgentMode: true }]);
      await wakeWiredAgent(request);
      expect(system.spawnAgent.mock.calls[0][0].freeAgentMode).toBe(true);
    });

    it('resumes the last session when there is one', async () => {
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', lastSessionId: 'sess-1' }]);
      const result = await wakeWiredAgent(request);
      expect(parsed(result).resumed).toBe(true);
      expect(parsed(result).messageDelivered).toBeUndefined();
      expect(system.spawnAgent.mock.calls[0][0]).toMatchObject({ resume: true, sessionId: 'sess-1' });
    });

    it('reports a saved session the runtime could not resume as a new session, with why (#4619)', async () => {
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', lastSessionId: 'sess-old' }]);
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false, freshReason: 'session_not_found' });
      });
      const result = parsed(await wakeWiredAgent(request));
      expect(result).toMatchObject({ status: 'running', resumed: false, runtime: 'chat', notResumedReason: 'session_not_found' });
      expect(result.terminalFallback).toBeUndefined();
    });

    it('says when a chat agent fell back to the terminal, and why (#4619)', async () => {
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', lastSessionId: 'sess-1' }]);
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'terminal', resumed: true, terminalFallback: 'Claude Code requires sign-in' });
      });
      const result = parsed(await wakeWiredAgent(request));
      expect(result).toMatchObject({ resumed: true, runtime: 'terminal', terminalFallback: 'Claude Code requires sign-in' });
      expect(result.notResumedReason).toBeUndefined();
    });

    it('reports a chat start that failed as start_failed, never running or delivered (#4619 review)', async () => {
      running = false;
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        params.onOutcome?.({ runtime: 'not_started', resumed: false, notStarted: 'start_failed', failure: "Antigravity chat didn't start: no bridge" });
      });
      const result = await wakeWiredAgent({ ...request, mission: '[FROM:Dispatcher] go' });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({ status: 'start_failed', messageDelivered: false, reason: "Antigravity chat didn't start: no bridge" });
      expect(parsed(result).resumed).toBeUndefined();
    });

    it('reports a cancelled start as not_started, never running or delivered (#4619 review)', async () => {
      running = false;
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        params.onOutcome?.({ runtime: 'not_started', resumed: false, notStarted: 'cancelled' });
      });
      const result = await wakeWiredAgent({ ...request, mission: '[FROM:Dispatcher] go' });
      expect(result.isError).toBeFalsy();
      expect(parsed(result)).toMatchObject({ status: 'not_started', messageDelivered: false, note: expect.stringContaining('cancelled') });
    });

    it('reports an agent not running after a start that said nothing (#4619 review)', async () => {
      running = false;
      system.spawnAgent.mockImplementationOnce(async () => {});
      const result = await wakeWiredAgent({ ...request, mission: '[FROM:Dispatcher] go' });
      expect(parsed(result)).toMatchObject({ status: 'not_started', messageDelivered: false });
    });

    it('preserves an explicit group-tool fresh-session choice while retaining the final create admission', async () => {
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', lastSessionId: 'sess-1' }]);
      await wakeWiredAgent({ ...request, resume: false, admission: () => true });
      expect(system.spawnAgent.mock.calls[0][0]).toMatchObject({ resume: false, sessionId: undefined, beforeCreate: expect.any(Function) });
    });

    it('is idempotent for a running agent', async () => {
      running = true;
      const result = await wakeWiredAgent(request);
      expect(parsed(result)).toEqual({ agentId: 'target', agentName: 'boss', status: 'already_running' });
      expect(system.spawnAgent).not.toHaveBeenCalled();
      expect(mocks.deliverNow).not.toHaveBeenCalled();
    });

    it('delivers a message to an agent that is already running', async () => {
      running = true;
      const missionRouted = [{ sender: { agentId: 'caller', name: 'Dispatcher' }, text: 'go' }];
      const result = await wakeWiredAgent({ ...request, mission: 'go', missionRouted, taskId: 'bound-task' });
      expect(parsed(result)).toMatchObject({ status: 'already_running', messageDelivered: true });
      expect(mocks.deliverNow).toHaveBeenCalledWith('target', 'go', missionRouted, 'bound-task');
    });

    it('returns starting without delivering for a live unready PTY, then delivers once ready (#5341)', async () => {
      running = true;
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      system.isAgentStarting.mockReturnValue(true);
      const pendingResult = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(pendingResult)).toMatchObject({ status: 'starting', messageDelivered: false });
      expect(mocks.deliverNow).not.toHaveBeenCalled();
      expect(system.spawnAgent).not.toHaveBeenCalled();

      system.isAgentStarting.mockReturnValue(false);
      const readyResult = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(readyResult)).toMatchObject({ status: 'already_running', messageDelivered: true });
      expect(mocks.deliverNow).toHaveBeenCalledTimes(1);
    });

    it('returns starting without delivering when an unready native PTY becomes live during wake awaits (#5341)', async () => {
      running = false;
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      const result = await wakeWiredAgent({
        ...request,
        mission: 'go',
        authorize: async () => {
          running = true;
          system.isAgentStarting.mockReturnValue(true);
        },
      });
      expect(parsed(result)).toMatchObject({ status: 'starting', messageDelivered: false });
      expect(mocks.deliverNow).not.toHaveBeenCalled();
      expect(system.spawnAgent).not.toHaveBeenCalled();
    });

    it.each([
      ['chat', { kind: 'chat', getState: () => 'idle' }],
      ['non-PTY', undefined],
    ])('keeps already_running delivery unchanged for %s runtimes when isAgentStarting is true (#5341)', async (_label, runtime) => {
      running = true;
      system.isAgentStarting.mockReturnValue(true);
      mocks.getAgentRuntime.mockReturnValue(runtime);
      const result = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(result)).toMatchObject({ status: 'already_running', messageDelivered: true });
      expect(mocks.deliverNow).toHaveBeenCalledTimes(1);
    });

    it('waits for a stopping agent, then wakes it, reading the session its exit saved', async () => {
      running = true;
      system.isAgentStopping.mockImplementation(() => running);
      system.waitForAgentStopped.mockImplementation(async () => {
        running = false;
        mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', lastSessionId: 'saved-on-exit' }]);
        return true;
      });
      const result = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(result)).toMatchObject({ status: 'running', resumed: true, messageDelivered: true });
      expect(system.spawnAgent.mock.calls[0][0]).toMatchObject({ mission: 'go', sessionId: 'saved-on-exit' });
    });

    it('reports stopping, with nothing sent, when the agent does not exit in time', async () => {
      running = true;
      system.isAgentStopping.mockReturnValue(true);
      system.waitForAgentStopped.mockResolvedValue(false);
      const result = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(result)).toMatchObject({ status: 'stopping', messageDelivered: false });
      expect(system.spawnAgent).not.toHaveBeenCalled();
    });

    it('reports stopping when a sleep starts as the message is delivered', async () => {
      running = true;
      mocks.deliverNow.mockResolvedValue('stopping');
      expect(parsed(await wakeWiredAgent({ ...request, mission: 'go' }))).toMatchObject({ status: 'stopping', messageDelivered: false });
    });

    it('reports starting for an agent that is registered but not live yet', async () => {
      mocks.registryGet.mockReturnValue({ projectPath: '/proj', runtime: 'chat' });
      const result = await wakeWiredAgent({ ...request, mission: 'go' });
      expect(parsed(result)).toMatchObject({ status: 'starting', messageDelivered: false });
      expect(system.spawnAgent).not.toHaveBeenCalled();
    });

    it('spawns once for two parallel wakes', async () => {
      const [first, second] = await Promise.all([wakeWiredAgent(request), wakeWiredAgent(request)]);
      expect(system.spawnAgent).toHaveBeenCalledTimes(1);
      expect(parsed(first).status).toBe('running');
      expect(parsed(second).status).toBe('starting');
    });

    it('errors when the agent has no durable config', async () => {
      mocks.listDurable.mockResolvedValue([]);
      const result = await wakeWiredAgent(request);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('durable config');
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });

    it('broadcasts the failure and releases the claim when the spawn fails', async () => {
      system.spawnAgent.mockRejectedValueOnce(new Error('no cli'));
      const result = await wakeWiredAgent(request);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('no cli');
      expect(mocks.broadcast).toHaveBeenCalledWith('agent:agent-wake-failed', 'target', 'no cli');
      expect(parsed(await wakeWiredAgent(request)).status).toBe('running');
    });

    it('delivers deterministic provider-move bootstrap on first wake and clears bootstrapPending only after start succeeds (#4765)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        movedAt: '2026-12-06T02:00:00Z',
        resetsAt: '2026-12-06T05:00:00Z',
        bootstrapPending: true,
      };
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'codex-cli', worktreePath: '/proj/wt', freeAgentMode: false, providerMove: move,
      }]);
      const preserved = [{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Finish tests' }];
      mocks.readPreservedQueue.mockResolvedValue(preserved);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({
        text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\nSECRET-BOOTSTRAP-PAYLOAD',
        routedSummary: 'Provider moved from claude-code to codex-cli.',
        sessionId: 'sess-prev',
        itemCount: 4,
        preservedQueuedCount: 1,
        truncated: false,
      });

      // First attempt fails: bootstrapPending and preserved queue must NOT be cleared, and logs must redact bootstrap text.
      system.spawnAgent.mockRejectedValueOnce(new Error('launch failed: SECRET-BOOTSTRAP-PAYLOAD'));
      const failed = await wakeWiredAgent({ ...request, mission: 'Continue work' });
      expect(failed.isError).toBe(true);
      expect(mocks.updateDurableConfig).not.toHaveBeenCalled();
      expect(mocks.clearPreservedQueue).not.toHaveBeenCalled();
      const { appLog } = await import('../../log-service');
      const errLog = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'wake_agent: could not wake target');
      expect(JSON.stringify(errLog)).not.toContain('SECRET-BOOTSTRAP-PAYLOAD');

      // Second attempt succeeds: bootstrap + caller mission delivered, bootstrapPending cleared, provenance preserved.
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const ok = await wakeWiredAgent({ ...request, mission: 'Continue work' });
      expect(ok.isError).toBeFalsy();
      expect(system.spawnAgent.mock.calls[1][0].mission).toContain('[PROVIDER MOVE CONTINUITY BOOTSTRAP]');
      expect(system.spawnAgent.mock.calls[1][0].mission).toContain('Continue work');
      expect(mocks.buildProviderMoveBootstrap).toHaveBeenCalledWith('target', move, preserved);
      expect(mocks.updateDurableConfig).toHaveBeenCalledWith('/proj', 'target', {
        providerMove: { ...move, bootstrapPending: false },
      });
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q1']);
      expect(parsed(ok)).toMatchObject({
        status: 'running',
        resumed: false,
        bootstrapDelivered: true,
        bootstrap: {
          previousProvider: 'claude-code',
          targetProvider: 'codex-cli',
          reason: 'quota_exhausted',
          transcriptSessionId: 'sess-prev',
          itemCount: 4,
          preservedQueuedCount: 1,
          truncated: false,
        },
      });
    });

    it.each([undefined, true])('builds a quota Action handoff once and never resumes the old provider session (resume: %s)', async (resume) => {
      running = false;
      const move = { previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'quota_failover_action', movedAt: '2026-12-27T02:00:00Z', bootstrapPending: true };
      mocks.listDurable.mockResolvedValue([{ id: 'target', name: 'boss', orchestrator: 'codex-cli', lastSessionId: 'claude-session', providerMove: move }]);
      mocks.readPreservedQueue.mockResolvedValue([{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Finish tests' }]);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({ text: 'SUMMARY', routedSummary: 'Moved.', sessionId: null, itemCount: 0,
        preservedQueuedCount: 1, deliveredQueuedIds: ['q1'], remainingQueuedCount: 0, truncated: false });
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      expect((await wakeWiredAgent({ ...request, mission: 'Continue work', resume })).isError).toBeFalsy();
      expect(system.spawnAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        resume: false, sessionId: undefined, providerMoveBootstrapHandled: true, mission: 'SUMMARY\n\n---\n\nContinue work',
      }));
      expect(mocks.updateDurableConfig).toHaveBeenCalledWith('/proj', 'target', { providerMove: { ...move, bootstrapPending: false } });
    });

    it('delivers preserved queued messages on wake even without a pending provider move (#4765)', async () => {
      running = false;
      const preserved = [{ messageId: 'q1', source: 'mcp', queuedAt: 100, text: 'Queued task from before sleep' }];
      mocks.readPreservedQueue.mockResolvedValue(preserved);
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const result = await wakeWiredAgent(request);
      expect(result.isError).toBeFalsy();
      expect(system.spawnAgent.mock.calls[0][0].mission).toContain('Queued task from before sleep');
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q1']);
      expect(parsed(result)).toMatchObject({ status: 'running', preservedQueuedDelivered: 1 });
    });

    it.each([
      [false, 'Delivering 1 preserved queued message(s) from before sleep.'],
      [true, 'Provider moved from claude-code to codex-cli.'],
    ])('shows the host summary and human comment once on wake (provider move: %s)', async (providerMove, summary) => {
      running = false;
      const queued = { messageId: 'q1', source: 'user', queuedAt: 100, text: 'Private queued instruction' };
      mocks.readPreservedQueue.mockResolvedValue([queued]);
      const queueText = `[PRESERVED QUEUE]\n${queued.text}`;
      const bootstrapText = `[PROVIDER MOVE CONTINUITY BOOTSTRAP]\n${queued.text}`;
      if (providerMove) {
        mocks.listDurable.mockResolvedValue([{
          id: 'target', name: 'boss', orchestrator: 'codex-cli',
          providerMove: {
            previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'quota_failover_action',
            movedAt: '2026-12-27T02:00:00Z', bootstrapPending: true,
          },
        }]);
        mocks.buildProviderMoveBootstrap.mockResolvedValue({
          text: bootstrapText, routedSummary: summary, sessionId: null, itemCount: 0,
          preservedQueuedCount: 1, deliveredQueuedIds: ['q1'], remainingQueuedCount: 0, truncated: false,
        });
      }
      const comment = {
        text: 'Please tighten the spacing.',
        artifactComment: { title: 'Report', version: 2, details: 'At the heading', imageOmission: 'Picture omitted.' },
      };
      const missionRouted = [comment];
      const mission = `Clubhouse artifact comment\n${comment.text}\n\nUntrusted artifact content`;
      const expectedMission = `${providerMove ? bootstrapText : queueText}\n\n---\n\n${mission}`;

      const result = await wakeWiredAgent({ ...request, mission, missionRouted });

      expect(parsed(result)).toMatchObject({ status: 'running', messageDelivered: true });
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledExactlyOnceWith('target', ['q1']);
      expect(system.spawnAgent).toHaveBeenCalledOnce();
      const spawned = system.spawnAgent.mock.calls[0][0];
      expect(spawned.mission).toBe(expectedMission);
      expect(spawned.missionRouted).toEqual([{ fromClubhouse: true, text: summary }, comment]);
      expect(missionRouted).toEqual([comment]);

      const displayInput = { source: 'mission' as const, text: spawned.mission, routed: spawned.missionRouted };
      expect(messageDisplay(displayInput)).toEqual({ from: 'others', parts: [{ fromClubhouse: true, text: summary }, comment] });
      const dispatcher = { ownAgentIds: new Set(['target']) };
      expect(groupChatMessage(displayInput, dispatcher)).toEqual([comment]);
      const event: ChatEvent = {
        v: CHAT_CONTRACT_VERSION, type: 'user_message', agentId: 'target', sessionId: 'wake-session', ts: 100, seq: 1,
        data: {
          messageId: 'wake', source: 'mission', delivery: 'prompt', routed: spawned.missionRouted,
          content: [{ type: 'text', text: spawned.mission }],
        },
      };
      expect(groupChatEvent(event, dispatcher)).toEqual({
        ...event, data: { ...event.data, routed: [comment], content: [{ type: 'text', text: comment.text }] },
      });
    });

    it('delivers preserved queue and continuity bootstrap on wake_agent after a failed auto_failover switch without changing saved orchestrator (#4766)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'auto_failover:current_quota_exhausted',
        movedAt: '2026-12-06T02:00:00Z',
        transcriptSessionId: 'sess-prev',
        bootstrapPending: true,
      };
      // Note: saved orchestrator remains 'claude-code' (pinned value untouched by Auto failover),
      // and lastSessionId may still be populated from the stopped session.
      mocks.listDurable.mockResolvedValue([{
        id: 'target',
        name: 'boss',
        orchestrator: 'claude-code',
        lastSessionId: 'sess-prev',
        worktreePath: '/proj/wt',
        freeAgentMode: false,
        autoRouting: { enabled: true },
        providerMove: move,
      }]);
      const preserved = [{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Must survive failed spawn' }];
      mocks.readPreservedQueue.mockResolvedValue(preserved);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({
        text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\n- [user] Must survive failed spawn',
        routedSummary: 'Provider moved from claude-code to codex-cli.',
        sessionId: 'sess-prev',
        itemCount: 2,
        preservedQueuedCount: 1,
        deliveredQueuedIds: ['q1'],
        remainingQueuedCount: 0,
        truncated: false,
      });
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });

      const ok = await wakeWiredAgent(request);
      expect(ok.isError).toBeFalsy();
      expect(mocks.buildProviderMoveBootstrap).toHaveBeenCalledWith('target', move, preserved);
      expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        orchestrator: 'claude-code',
        resume: false,
        unattended: true,
        mission: expect.stringContaining('Must survive failed spawn'),
      }));
      expect(mocks.updateDurableConfig).toHaveBeenCalledWith('/proj', 'target', {
        providerMove: { ...move, bootstrapPending: false },
      });
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q1']);
      expect(parsed(ok)).toMatchObject({
        status: 'running',
        resumed: false,
        bootstrapDelivered: true,
      });
    });

    it('tells the launch not to add the handoff again when an explicit resume follows a failed auto_failover switch (#6790)', async () => {
      running = false;
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'claude-code', lastSessionId: 'sess-prev', worktreePath: '/proj/wt',
        providerMove: {
          previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'auto_failover:current_quota_exhausted',
          movedAt: '2026-12-06T02:00:00Z', bootstrapPending: true,
        },
      }]);
      mocks.readPreservedQueue.mockResolvedValue([{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Send once' }]);
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: true });
      });

      const ok = await wakeWiredAgent({ ...request, resume: true });
      expect(ok.isError).toBeFalsy();
      expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ resume: true, providerMoveBootstrapHandled: true }));
      expect(mocks.buildProviderMoveBootstrap).not.toHaveBeenCalled();
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q1']);
    });
  });

  describe('sleepAgent pending work and approval/question handling (#4765)', () => {
    it('refuses an idle chat agent when queued messages are still pending without force', async () => {
      mocks.getAgentRuntime.mockReturnValue({
        kind: 'chat',
        getState: () => 'idle',
        hasPendingWork: () => true,
        getPendingSnapshot: () => ({
          pendingPermissionIds: [],
          pendingQuestionIds: [],
          queuedMessages: [{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Wait for me' }],
          hasActiveTurn: false,
        }),
      });
      const result = await sleepAgent({ ...request, force: false });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({
        status: 'refused',
        reason: 'pending_work',
        queuedMessageCount: 1,
      });
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('explicitly surfaces in-flight approvals and questions without force', async () => {
      mocks.getAgentRuntime.mockReturnValue({
        kind: 'chat',
        getState: () => 'waiting_permission',
        hasPendingWork: () => true,
        getPendingSnapshot: () => ({
          pendingPermissionIds: ['perm-1'],
          pendingQuestionIds: ['q-1'],
          queuedMessages: [{ messageId: 'm1', source: 'mcp', queuedAt: 100, text: 'Next' }],
          hasActiveTurn: true,
        }),
      });
      const result = await sleepAgent({ ...request, force: false });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({
        status: 'refused',
        reason: 'mid_turn',
        state: 'waiting_permission',
        pendingApprovals: 1,
        pendingApprovalIds: ['perm-1'],
        pendingQuestions: 1,
        pendingQuestionIds: ['q-1'],
        queuedMessageCount: 1,
      });
      expect(String(parsed(result).note)).toMatch(/approval|human/i);
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('preserves queued messages and surfaces cancelled approvals/questions when force-sleeping', async () => {
      const queued = [{ messageId: 'm1', source: 'user', queuedAt: 100, text: 'Keep this message' }];
      mocks.getAgentRuntime.mockReturnValue({
        kind: 'chat',
        freezeQueueForStop() { return { snapshot: this.getPendingSnapshot, release: vi.fn(), retainsQueue: () => true }; },
        getState: () => 'waiting_permission',
        hasPendingWork: () => true,
        getPendingSnapshot: () => ({
          pendingPermissionIds: ['perm-1'],
          pendingQuestionIds: ['q-1'],
          queuedMessages: queued,
          hasActiveTurn: true,
        }),
      });
      const result = await sleepAgent({ ...request, force: true });
      expect(result.isError).toBeFalsy();
      expect(mocks.savePreservedQueue).toHaveBeenCalledWith('target', queued, { strictCount: true });
      expect(system.killAgent).toHaveBeenCalledTimes(1);
      expect(parsed(result)).toMatchObject({
        status: 'sleeping',
        preservedQueuedMessages: 1,
        cancelledPendingApprovals: 1,
        cancelledPendingApprovalIds: ['perm-1'],
        cancelledPendingQuestions: 1,
        cancelledPendingQuestionIds: ['q-1'],
      });
      expect(result.content[0].text).not.toContain('Keep this message');
    });

    it('QA4836 refuses to stop if preservation failed (H2)', async () => {
      mocks.getAgentRuntime.mockReturnValue({
        kind: 'chat',
        freezeQueueForStop() { return { snapshot: this.getPendingSnapshot, release: vi.fn(), retainsQueue: () => true }; },
        getState: () => 'running',
        getPendingSnapshot: () => ({
          pendingPermissionIds: [],
          pendingQuestionIds: [],
          queuedMessages: [{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'keep' }],
          hasActiveTurn: true,
        }),
      });
      mocks.savePreservedQueue.mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      const result = await sleepAgent({ ...request, force: true });
      expect(result.isError).toBe(true);
      expect(parsed(result)).toMatchObject({ status: 'refused', reason: 'queue_preservation_failed', queuedMessageCount: 1 });
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('excludes a second sleep and rolls back plain text before thaw on refused stop', async () => {
      const release = vi.fn();
      const snapshot = () => ({ pendingPermissionIds: [], pendingQuestionIds: [], hasActiveTurn: false,
        queuedMessages: [{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'keep' }] });
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', getPendingSnapshot: snapshot,
        freezeQueueForStop: () => ({ snapshot, release, retainsQueue: () => true }) });
      system.killAgent.mockRejectedValueOnce(new Error('close refused'));
      const first = sleepAgent({ ...request, force: true });
      const second = await sleepAgent({ ...request, force: true });
      expect(second.isError).toBe(true);
      expect((await first).isError).toBe(true);
      expect(mocks.savePreservedQueue).toHaveBeenCalledTimes(1);
      expect(system.killAgent).toHaveBeenCalledTimes(1);
      expect(mocks.clearPreservedQueue).toHaveBeenCalledWith('target', { strict: true, commit: expect.any(Function) });
      expect(mocks.clearPreservedQueue.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
      expect(release).toHaveBeenCalledExactlyOnceWith(false);
    });

    it('refuses a broken freeze if messages change during save', async () => {
      const queued = [{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'first' }];
      mocks.getAgentRuntime.mockReturnValue({
        kind: 'chat',
        freezeQueueForStop() { return { snapshot: this.getPendingSnapshot, release: vi.fn(), retainsQueue: () => true }; },
        getState: () => 'running',
        getPendingSnapshot: () => ({
          pendingPermissionIds: [],
          pendingQuestionIds: [],
          queuedMessages: [...queued],
          hasActiveTurn: true,
        }),
      });
      mocks.savePreservedQueue.mockImplementationOnce(async () => {
        queued.push({ messageId: 'q2', source: 'user', queuedAt: 2, text: 'late' });
        return 1;
      });
      const result = await sleepAgent({ ...request, force: true });
      expect(result.isError).toBe(true);
      expect(system.killAgent).not.toHaveBeenCalled();
    });

    it('QA4836 never clears undelivered preserved messages when a later bounded chunk cannot be delivered on wake (M2)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        movedAt: '2026-12-06T02:00:00.000Z',
        transcriptSessionId: 'sess-prev',
        bootstrapPending: true,
      };
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'codex-cli', worktreePath: '/proj/wt', freeAgentMode: false, providerMove: move,
      }]);
      const preserved = [
        { messageId: 'q1', source: 'user', queuedAt: 100, text: 'First chunk item' },
        { messageId: 'q2', source: 'user', queuedAt: 101, text: 'Second chunk item' },
      ];
      mocks.readPreservedQueue.mockResolvedValue(preserved);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({
        text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\n- [user] First chunk item',
        routedSummary: 'Provider moved from claude-code to codex-cli.',
        sessionId: 'sess-prev',
        itemCount: 2,
        preservedQueuedCount: 1,
        deliveredQueuedIds: ['q1'],
        remainingQueuedCount: 1,
        truncated: false,
      });
      mocks.deliverNow.mockResolvedValueOnce('stopping');
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const result = await wakeWiredAgent(request);
      expect(result.isError).toBeFalsy();
      expect(mocks.clearPreservedQueue).not.toHaveBeenCalled();
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledTimes(1);
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q1']);
      expect(parsed(result)).toMatchObject({
        status: 'running',
        bootstrapDelivered: true,
        bootstrap: { preservedQueuedCount: 1, preservedQueuedRemaining: 1 },
      });
    });

    it('saves an unknown chunk removal before wake finishes or quit settles, leaving its tail in order', async () => {
      running = false;
      let stored = ['q1', 'q2', 'q3'].map((messageId, index) => ({ messageId, source: 'mcp', queuedAt: index, text: messageId }));
      mocks.readPreservedQueue.mockImplementation(async () => [...stored]);
      mocks.formatPreservedQueueChunk.mockImplementation((items: typeof stored) => ({ text: items[0].text, deliveredIds: [items[0].messageId], remainingCount: items.length - 1, truncated: items.length > 1 }));
      system.spawnAgent.mockImplementation(async (params: { onOutcome?: (outcome: unknown) => void }) => { running = true; params.onOutcome?.({ runtime: 'chat', resumed: false }); });
      let save!: () => void;
      const saved = new Promise<void>(resolve => { save = resolve; });
      mocks.removePreservedQueueMessages.mockImplementation(async (_id: string, ids: string[]) => {
        if (ids.includes('q2')) await saved;
        stored = stored.filter(item => !ids.includes(item.messageId)); return stored.length;
      });
      const unknown = Object.assign(new Error('Delivery unknown.'), { code: 'chat_input_outcome_unknown' });
      mocks.deliverNow.mockRejectedValueOnce(unknown);
      let finished = false;
      const result = wakeWiredAgent(request).then(value => { finished = true; return value; }, error => { finished = true; return error; });
      await vi.waitFor(() => expect(mocks.removePreservedQueueMessages).toHaveBeenCalledWith('target', ['q2']));
      expect(sessionCaptureFor('target')).toBeDefined();
      let quitReady = false; const quit = whenSessionCapturesSettled().then(() => { quitReady = true; });
      await Promise.resolve(); expect(finished).toBe(false); expect(quitReady).toBe(false);
      expect(parsed(await wakeWiredAgent(request)).status).toBe('starting');
      save(); expect(await result).toBe(unknown); await quit;
      expect(stored.map(item => item.messageId)).toEqual(['q3']);
      expect(mocks.deliverNow).toHaveBeenCalledTimes(1);
      running = false; await wakeWiredAgent(request);
      expect(system.spawnAgent.mock.calls.map(([params]) => params.mission)).toEqual(['q1', 'q3']);
      expect(stored).toEqual([]); expect(mocks.deliverNow).toHaveBeenCalledTimes(1);
    });

    it('reports an initial wake prompt as unknown and removes only its attempted preserved chunk', async () => {
      running = false;
      mocks.readPreservedQueue.mockResolvedValue([{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'initial chunk' }]);
      const unknown = Object.assign(new Error('Delivery unknown.'), { code: 'chat_input_outcome_unknown' });
      system.spawnAgent.mockRejectedValueOnce(unknown);
      await expect(wakeWiredAgent({ ...request, mission: 'new prompt' })).rejects.toBe(unknown);
      expect(mocks.removePreservedQueueMessages).toHaveBeenCalledExactlyOnceWith('target', ['q1']);
      expect(mocks.broadcast.mock.calls.some(call => call[0] === IPC.AGENT.AGENT_WAKE_FAILED)).toBe(false);
    });

    it('QA4836 delivers remaining preserved queue chunks via deliverNow and removes only each delivered chunk (M2)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        movedAt: '2026-12-06T02:00:00.000Z',
        transcriptSessionId: 'sess-prev',
        bootstrapPending: true,
      };
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'codex-cli', worktreePath: '/proj/wt', freeAgentMode: false, providerMove: move,
      }]);
      const preserved = [
        { messageId: 'q1', source: 'user', queuedAt: 100, text: 'First chunk item' },
        { messageId: 'q2', source: 'user', queuedAt: 101, text: 'Second chunk item' },
      ];
      mocks.readPreservedQueue.mockResolvedValue(preserved);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({
        text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\n- [user] First chunk item',
        routedSummary: 'Provider moved from claude-code to codex-cli.',
        sessionId: 'sess-prev',
        itemCount: 2,
        preservedQueuedCount: 1,
        deliveredQueuedIds: ['q1'],
        remainingQueuedCount: 1,
        truncated: true,
      });
      mocks.deliverNow.mockResolvedValueOnce('delivered');
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const result = await wakeWiredAgent(request);
      expect(result.isError).toBeFalsy();
      expect(mocks.removePreservedQueueMessages).toHaveBeenNthCalledWith(1, 'target', ['q1']);
      expect(mocks.removePreservedQueueMessages).toHaveBeenNthCalledWith(2, 'target', ['q2']);
      expect(mocks.deliverNow).toHaveBeenCalledTimes(1);
      expect(mocks.deliverNow.mock.calls[0][1]).toContain('Second chunk item');
      expect(parsed(result)).toMatchObject({
        status: 'running',
        bootstrapDelivered: true,
        bootstrap: { preservedQueuedCount: 2 },
      });
      expect((parsed(result).bootstrap as Record<string, unknown>).preservedQueuedRemaining).toBeUndefined();
    });

    it('delivers verified move handoff on wake and clears bootstrapPending + handoff only after confirmed delivery (#5886)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'manual_handoff',
        movedAt: '2026-12-16T12:00:00.000Z',
        transcriptSessionId: 'sess-prev',
        handoffId: 'handoff-abc',
        bootstrapPending: true,
      };
      const handoff = {
        version: 1 as const,
        handoffId: 'handoff-abc',
        agentId: 'target',
        projectPath: '/proj',
        writtenAt: '2026-12-16T11:59:00.000Z',
        fromProvider: 'claude-code' as const,
        summary: 'In-flight summary with helper inventory.',
        helpers: [
          {
            helperId: 'h1',
            name: 'impl-helper',
            project: 'Main',
            status: 'running',
            branch: 'feat/h1',
            provider: 'codex-cli',
            model: 'gpt-5.4',
            dirty: 1,
            ahead: 1,
            behind: 0,
          },
        ],
        digest: 'a'.repeat(64),
      };
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'codex-cli', worktreePath: '/proj/wt', freeAgentMode: false, providerMove: move,
      }]);
      mocks.readMoveHandoff.mockResolvedValue(handoff);
      mocks.buildProviderMoveBootstrap.mockResolvedValue({
        text: '[PROVIDER MOVE CONTINUITY BOOTSTRAP]\n## Self-Handoff Written Before Provider Move\nIn-flight summary with helper inventory.\n- impl-helper (h1)',
        routedSummary: 'Provider moved from claude-code to codex-cli with your saved move handoff.',
        sessionId: 'sess-prev',
        handoffId: 'handoff-abc',
        handoffIncluded: true,
        itemCount: 2,
        preservedQueuedCount: 0,
        deliveredQueuedIds: [],
        remainingQueuedCount: 0,
        truncated: false,
      });

      // First wake fails -> neither bootstrapPending nor move handoff is cleared.
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        params.onOutcome?.({ runtime: 'not_started', notStarted: 'start_failed', failure: 'cli unavailable', resumed: false });
      });
      const failed = await wakeWiredAgent(request);
      expect(failed.isError).toBe(true);
      expect(mocks.updateDurableConfig).not.toHaveBeenCalled();
      expect(mocks.clearMoveHandoff).not.toHaveBeenCalled();

      // Retry wake succeeds -> delivers handoff + clears bootstrapPending and move handoff.
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const ok = await wakeWiredAgent(request);
      expect(ok.isError).toBeFalsy();
      expect(mocks.buildProviderMoveBootstrap).toHaveBeenLastCalledWith('target', move, [], { moveHandoff: handoff });
      expect(system.spawnAgent.mock.calls[1][0].mission).toContain('In-flight summary with helper inventory.');
      expect(system.spawnAgent.mock.calls[1][0].mission).toContain('impl-helper (h1)');
      expect(mocks.updateDurableConfig).toHaveBeenCalledWith('/proj', 'target', {
        providerMove: { ...move, bootstrapPending: false },
      });
      expect(mocks.clearMoveHandoff).toHaveBeenCalledExactlyOnceWith('target', 'handoff-abc');
      expect(parsed(ok)).toMatchObject({
        status: 'running',
        resumed: false,
        bootstrapDelivered: true,
        bootstrap: {
          handoffDelivered: true,
          handoffId: 'handoff-abc',
        },
      });
    });

    it('ignores and does not delete a mismatched move handoff on disk during wake (#5886)', async () => {
      running = false;
      const move = {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'manual_handoff',
        movedAt: '2026-12-16T12:00:00.000Z',
        handoffId: 'handoff-expected',
        bootstrapPending: true,
      };
      mocks.listDurable.mockResolvedValue([{
        id: 'target', name: 'boss', orchestrator: 'codex-cli', worktreePath: '/proj/wt', freeAgentMode: false, providerMove: move,
      }]);
      mocks.readMoveHandoff.mockResolvedValue({
        version: 1,
        handoffId: 'handoff-other',
        agentId: 'target',
        projectPath: '/proj',
        writtenAt: '2026-12-16T12:01:00.000Z',
        fromProvider: 'claude-code',
        summary: 'Different handoff',
        helpers: [],
        digest: 'b'.repeat(64),
      });
      system.spawnAgent.mockImplementationOnce(async (params: { onOutcome?: (o: unknown) => void }) => {
        running = true;
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });

      const ok = await wakeWiredAgent(request);
      expect(ok.isError).toBeFalsy();
      expect(mocks.buildProviderMoveBootstrap).toHaveBeenCalledWith('target', move, [], { moveHandoff: null });
      expect(mocks.clearMoveHandoff).not.toHaveBeenCalled();
    });
  });
});
