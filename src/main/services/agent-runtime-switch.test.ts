import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../shared/types';
import type { AgentRuntime, ChatRuntimeSettings, ProviderRuntimeSetting } from '../../shared/chat';
const s = vi.hoisted(() => ({ mode: 'terminal' as 'chat' | 'terminal', running: true, identity: 'original', enabled: true, driver: true,
  provider: 'claude-code', providerRuntime: {} as Record<string, unknown>,
  cacheLoaded: true,
  config: { id: 'a', name: 'Agent', color: 'blue', createdAt: 'created', orchestrator: 'claude-code', lastSessionId: 'old-session' } as Record<string, unknown>,
  phases: [] as string[], authorized: true, replacement: false, noSession: false, beforeFlush: undefined as (() => void) | undefined }));
const lookups = vi.hoisted(() => ({
  driver: vi.fn((_provider: string, _preferred?: string): object | undefined => s.driver ? {} : undefined),
  settings: vi.fn(() => s.providerRuntime as ChatRuntimeSettings),
}));
const chat = vi.hoisted(() => ({ kind: 'chat', isRunning: () => s.running, getSessionId: vi.fn(() => 'app-session' as string | null), getNativeSessionId: vi.fn(() => 'exit-captured-session' as string | undefined) }));
vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async () => { s.phases.push('read'); return structuredClone(s.config); }),
  peekCachedDurableConfig: vi.fn(() => s.cacheLoaded ? structuredClone(s.config) : null),
  initializeDurableProject: vi.fn(async () => { s.cacheLoaded = true; }),
  updateDurableConfig: vi.fn(async (_p, _a, patch, before) => { await before?.(); s.phases.push('write'); Object.assign(s.config, patch); if (patch.runtimeMode === null) delete s.config.runtimeMode; }),
  flushAgentConfig: vi.fn(async () => { s.phases.push('flush'); s.beforeFlush?.(); }),
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => s.running ? { orchestrator: s.provider } : undefined }, resolveOrchestrator: vi.fn(async () => ({ id: s.provider })) }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => s.mode === 'chat' ? chat : undefined, resolveChatDriver: lookups.driver }));
vi.mock('./pty-manager', () => ({ processIdentity: () => s.running && s.mode === 'terminal' ? s.identity : undefined }));
vi.mock('./chat-runtime-settings', () => ({ isChatEnabled: () => s.enabled, getSettings: lookups.settings }));
vi.mock('./agent-system', () => ({
  isAgentRunning: () => s.running,
  killAgent: vi.fn(async (_a, _p, _o, _t, options) => {
    options.beforeStop(); s.phases.push('kill'); s.running = false;
    if (s.noSession) delete s.config.lastSessionId; else s.config.lastSessionId = 'exit-captured-session';
    noteSessionCaptureOutcome('a', s.noSession ? null : 'exit-captured-session');
    if (s.replacement) { s.running = true; s.identity = 'replacement'; }
  }),
  spawnAgent: vi.fn(async (params) => {
    if (s.config.runtimeMode === 'chat') { s.mode = 'chat'; params.beforeCreate(chat); } else params.beforeCreate();
    s.phases.push('spawn'); s.mode = s.config.runtimeMode as typeof s.mode; s.running = true; s.identity = 'resumed';
    if (s.mode === 'terminal') params.onRuntimeCreated('resumed');
  }),
}));
import { withAgentTransition, AgentResumeError } from './agent-transition';
import * as config from './agent-config';
import * as system from './agent-system';
import { clearSessionCaptures, noteSessionCaptureFailure, noteSessionCaptureOutcome } from './session-capture-barrier';
import { readAgentRuntimeInfo, switchDurableAgentRuntime } from './agent-runtime-switch';
const project: Project = { id: 'p', name: 'Project', path: '/project' };
const authorized = () => { if (!s.authorized) throw new Error('Access revoked'); };

beforeEach(() => {
  vi.clearAllMocks(); chat.getSessionId.mockReturnValue('app-session'); chat.getNativeSessionId.mockReturnValue('exit-captured-session'); clearSessionCaptures(); s.mode = 'terminal'; s.running = true; s.identity = 'original'; s.enabled = true; s.driver = true; s.cacheLoaded = true;
  s.provider = 'claude-code'; s.providerRuntime = {};
  s.config = { id: 'a', name: 'Agent', color: 'blue', createdAt: 'created', orchestrator: 'claude-code', lastSessionId: 'old-session' };
  s.phases = []; s.authorized = true; s.replacement = false; s.noSession = false; s.beforeFlush = undefined;
});
describe('shared host runtime transition', () => {
  it.each(['chat', 'terminal'] as const)('waits exit capture then resumes the same native session in %s', async (mode) => {
    s.mode = mode === 'chat' ? 'terminal' : 'chat';
    const result = await switchDurableAgentRuntime(project, 'a', mode, authorized, s.mode);
    expect(result).toMatchObject({ version: 1, agentId: 'a', runtime: mode, resumed: true });
    expect(s.phases).toEqual(['read', 'write', 'flush', 'read', 'kill', 'flush', 'read', 'spawn']);
    expect(system.killAgent).toHaveBeenCalledWith('a', '/project', 'claude-code', 'user', expect.objectContaining({ waitForExit: true, throwOnFailure: true }));
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'exit-captured-session', resume: true, strictResume: true }));
  });
  it('honors the host flag and reports next wake without claiming a sleeping runtime is live', async () => {
    s.running = false; s.config.runtimeMode = 'chat'; s.enabled = false;
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ running: false, chatAvailable: false, switchAvailable: false, nextRuntime: 'terminal' });
    s.enabled = true;
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ running: false, nextRuntime: 'chat' });
  });
  it('refuses unavailable Chat before saving or stopping', async () => {
    s.enabled = false;
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'chat_unavailable' });
    expect(config.updateDurableConfig).not.toHaveBeenCalled(); expect(system.killAgent).not.toHaveBeenCalled();
  });
  it('allows leaving a live Chat after the host flag is off', async () => {
    s.mode = 'chat'; s.enabled = false;
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ chat: true, chatAvailable: false, switchAvailable: true });
    await expect(switchDurableAgentRuntime(project, 'a', 'terminal', authorized)).resolves.toMatchObject({ runtime: 'terminal' });
  });
  it('fails closed on a strict policy read error without mutating or stopping', async () => {
    vi.mocked(config.getDurableConfig).mockRejectedValueOnce(new Error('Cannot verify execution policy'));
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toThrow('Cannot verify');
    expect(system.killAgent).not.toHaveBeenCalled(); expect(config.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('rechecks authorization after save and before stop', async () => {
    s.beforeFlush = () => { s.authorized = false; };
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toThrow('Access revoked');
    expect(system.killAgent).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('does not stop a replacement process or a stale expected runtime', async () => {
    s.beforeFlush = () => { s.identity = 'replacement'; };
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'stale_state' });
    expect(system.killAgent).not.toHaveBeenCalled();
    s.beforeFlush = undefined;
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'chat')).rejects.toMatchObject({ code: 'stale_state' });
  });
  it('refuses a competing replacement after stop and never starts over it', async () => {
    s.replacement = true;
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'stale_state' });
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('refuses a sticky capture failure before saving or stopping the running agent', async () => {
    noteSessionCaptureFailure('a');
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ running: true, switchAvailable: false });
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'session_capture_failed' });
    expect(config.updateDurableConfig).not.toHaveBeenCalled();
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(s.running).toBe(true);
  });
  it('refuses a new Chat without a session before saving or stopping it', async () => {
    s.mode = 'chat'; delete s.config.lastSessionId; chat.getSessionId.mockReturnValue(null); chat.getNativeSessionId.mockReturnValue(undefined);
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ running: true, chat: true, switchAvailable: false });
    await expect(switchDurableAgentRuntime(project, 'a', 'terminal', authorized)).rejects.toMatchObject({ code: 'session_capture_missing' });
    expect(config.updateDurableConfig).not.toHaveBeenCalled();
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(s.running).toBe(true);
  });
  it.each([undefined, 'terminal'] as const)('restores the saved runtime preference %s when stopping fails', async (runtimeMode) => {
    if (runtimeMode) s.config.runtimeMode = runtimeMode;
    vi.mocked(system.killAgent).mockRejectedValueOnce(new Error('Stop refused'));
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toThrow('Stop refused');
    expect(s.config.runtimeMode).toBe(runtimeMode);
    expect(s.running).toBe(true);
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('never resumes a retained older pointer after a fresh terminal exit without capture', async () => {
    noteSessionCaptureOutcome('a', 'old-session');
    vi.mocked(system.killAgent).mockImplementationOnce(async () => { s.running = false; noteSessionCaptureOutcome('a', null); });
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'session_capture_missing' });
    expect(s.config.lastSessionId).toBe('old-session');
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('refuses a Chat with only an older saved pointer before stopping it', async () => {
    s.mode = 'chat'; chat.getNativeSessionId.mockReturnValue(undefined);
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ switchAvailable: false });
    await expect(switchDurableAgentRuntime(project, 'a', 'terminal', authorized)).rejects.toMatchObject({ code: 'session_capture_missing' });
    expect(system.killAgent).not.toHaveBeenCalled(); expect(s.running).toBe(true);
  });
  it('does not confuse the app session with the captured native Chat conversation', async () => {
    s.mode = 'chat'; chat.getNativeSessionId.mockReturnValue('new-native');
    vi.mocked(system.killAgent).mockImplementationOnce(async () => { s.running = false; });
    await expect(switchDurableAgentRuntime(project, 'a', 'terminal', authorized)).rejects.toMatchObject({ code: 'session_capture_missing' });
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('translates a competing transition without changing the running agent', async () => {
    await withAgentTransition('a', async () => {
      await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'agent_transition_busy', status: 409, message: expect.stringContaining('Nothing was changed') });
    });
    expect(system.killAgent).not.toHaveBeenCalled(); expect(s.running).toBe(true);
  });
  it.each(['resume_unverified', 'resume_failed'] as const)('translates %s after stop without claiming a restart', async (code) => {
    vi.mocked(system.spawnAgent).mockRejectedValueOnce(new AgentResumeError(code));
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code, status: 409, message: expect.stringContaining('Nothing was restarted') });
    expect(s.running).toBe(false);
  });
  it('refuses a failed exit capture even when an older saved session remains', async () => {
    vi.mocked(system.killAgent).mockImplementationOnce(async () => { s.running = false; noteSessionCaptureFailure('a'); });
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'session_capture_failed' });
    expect(s.config.lastSessionId).toBe('old-session');
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('refuses missing exit session capture instead of silently starting fresh', async () => {
    s.noSession = true;
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject({ code: 'session_capture_missing' });
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('does not confirm a replacement terminal as the runtime created by this switch', async () => {
    s.mode = 'chat';
    vi.mocked(system.spawnAgent).mockImplementationOnce(async (params) => {
      params.beforeCreate?.(); s.mode = 'terminal'; params.onRuntimeCreated?.('created');
      s.running = true; s.identity = 'replacement';
    });
    await expect(switchDurableAgentRuntime(project, 'a', 'terminal', authorized)).rejects.toMatchObject({ code: 'runtime_not_started' });
  });
  it('propagates stop/start failure and never reports a requested mode that did not start', async () => {
    vi.mocked(system.killAgent).mockRejectedValueOnce(new Error('Stop refused'));
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toThrow('Stop refused');
    vi.mocked(system.spawnAgent).mockRejectedValueOnce(new Error('Start refused'));
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toThrow('Start refused');
  });
  it('switches runtime when the settings cache was dropped before the switch (#4781)', async () => {
    s.cacheLoaded = false;
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'terminal'))
      .resolves.toMatchObject({ version: 1, agentId: 'a', runtime: 'chat', resumed: true });
    expect(config.initializeDurableProject).toHaveBeenCalled();
    expect(system.killAgent).toHaveBeenCalledTimes(1);
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });
  it('reloads and switches when the settings cache drops inside updateDurableConfig beforeCommit or before stop (#4781)', async () => {
    const defaultUpdate = vi.mocked(config.updateDurableConfig).getMockImplementation()!;
    const defaultKill = vi.mocked(system.killAgent).getMockImplementation()!;
    let droppedUpdate = false;
    vi.mocked(config.updateDurableConfig).mockImplementation(async (p, a, patch, before) => {
      if (!droppedUpdate) {
        droppedUpdate = true;
        s.cacheLoaded = false;
      }
      return defaultUpdate(p, a, patch, before);
    });
    vi.mocked(system.killAgent).mockImplementationOnce(async (_a, _p, _o, _t, options) => {
      s.cacheLoaded = false;
      options?.beforeStop?.();
      throw new Error('a refused fence must not reach the stop');
    });
    try {
      await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'terminal'))
        .resolves.toMatchObject({ version: 1, agentId: 'a', runtime: 'chat', resumed: true });
      expect(config.updateDurableConfig).toHaveBeenCalledTimes(2);
      expect(s.phases.filter((phase) => phase === 'kill')).toHaveLength(1);
      expect(s.phases.filter((phase) => phase === 'spawn')).toHaveLength(1);
    } finally {
      vi.mocked(config.updateDurableConfig).mockImplementation(defaultUpdate);
      vi.mocked(system.killAgent).mockImplementation(defaultKill);
    }
  });
  it('reloads a cache dropped after stop before spawn, and refuses once without retrying if it drops inside spawnAgent (#4781)', async () => {
    const defaultKill = vi.mocked(system.killAgent).getMockImplementation()!;
    const defaultSpawn = vi.mocked(system.spawnAgent).getMockImplementation()!;
    // Case 1: cache drops after killAgent before spawnAgent -> reloaded by sameLoadedConfig before spawnAgent.
    vi.mocked(system.killAgent).mockImplementationOnce(async (...args) => {
      await defaultKill(...args);
      s.cacheLoaded = false;
    });
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'terminal'))
      .resolves.toMatchObject({ version: 1, agentId: 'a', runtime: 'chat', resumed: true });
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);

    // Case 2: cache drops inside spawnAgent's beforeCreate -> refuses once with stale_state, never retries spawnAgent.
    vi.clearAllMocks();
    s.mode = 'terminal'; s.running = true; s.identity = 'original'; s.cacheLoaded = true;
    s.config = { id: 'a', name: 'Agent', color: 'blue', createdAt: 'created', orchestrator: 'claude-code', lastSessionId: 'old-session' };
    vi.mocked(system.spawnAgent).mockImplementationOnce(async (params) => {
      s.cacheLoaded = false;
      params.beforeCreate?.(chat as unknown as AgentRuntime);
      throw new Error('a refused fence must not reach the start');
    });
    try {
      await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'terminal'))
        .rejects.toMatchObject({ code: 'stale_state', message: expect.stringMatching(/Nothing was started/i) });
      expect(system.spawnAgent).toHaveBeenCalledTimes(1);
      expect(s.running).toBe(false);
    } finally {
      vi.mocked(system.killAgent).mockImplementation(defaultKill);
      vi.mocked(system.spawnAgent).mockImplementation(defaultSpawn);
    }
  });
  it('refuses with a specific reason and stops nothing when a dropped cache cannot be reloaded (#4781)', async () => {
    s.cacheLoaded = false;
    vi.mocked(config.initializeDurableProject).mockImplementationOnce(async () => {});
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized, 'terminal'))
      .rejects.toMatchObject({ code: 'stale_state', message: expect.stringMatching(/could not be loaded.*Nothing was stopped/i) });
    expect(config.updateDurableConfig).not.toHaveBeenCalled();
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(s.running).toBe(true);
  });
});

describe('runtime preference through resolveLaunchPlan (#5462)', () => {
  const PROVIDERS = ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'] as const;
  const SETTINGS: readonly (ProviderRuntimeSetting | undefined)[] = [undefined, { mode: 'terminal' }, { mode: 'chat', driver: 'claude_stream_json' }];
  const save = (provider: string, overrides: Record<string, unknown> = {}) => {
    s.provider = provider;
    s.config = { ...s.config, orchestrator: provider, ...overrides };
  };
  const expectNoWork = () => {
    expect(config.updateDurableConfig).not.toHaveBeenCalled();
    expect(config.flushAgentConfig).not.toHaveBeenCalled();
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
  };

  it.each(PROVIDERS)('keeps the whole runtime payload for every preference on %s', async (provider) => {
    s.running = false;
    for (const runtimeMode of [undefined, 'chat', 'terminal'] as const) {
      for (const setting of SETTINGS) {
        for (const enabled of [true, false]) {
          for (const driver of [true, false]) {
            vi.clearAllMocks();
            s.enabled = enabled; s.driver = driver;
            s.providerRuntime = setting ? { [provider]: setting } : {};
            save(provider, { runtimeMode });
            const chatAvailable = enabled && driver;
            const next = chatAvailable && (runtimeMode ?? setting?.mode ?? 'chat') === 'chat' ? 'chat' : 'terminal';
            expect(await readAgentRuntimeInfo(project, 'a', authorized)).toStrictEqual({ version: 1, agentId: 'a', running: false,
              chat: false, chatAvailable, switchAvailable: false, runtime: next, nextRuntime: next, sessionId: null });
            const preferred = provider === 'copilot-cli' ? 'copilot_sdk' : setting && 'driver' in setting ? setting.driver : undefined;
            expect(lookups.driver.mock.calls).toEqual(enabled ? [[provider, preferred]] : []);
            if (!enabled) expect(lookups.settings).not.toHaveBeenCalled();
            expectNoWork();
          }
        }
      }
    }
  });

  it.each(PROVIDERS)('reports the preference alone for a sleeping agent a start might refuse on %s', async (provider) => {
    s.running = false;
    save(provider, { runtimeMode: 'chat', providerTransition: { version: 2 }, sandbox: 'workspace-write',
      approvalPolicy: 'never', parentAgentId: 'parent', access: 'auto', freeAgentMode: true });
    const before = structuredClone(s.config);
    expect(await readAgentRuntimeInfo(project, 'a', authorized)).toMatchObject({ chatAvailable: true, runtime: 'chat', nextRuntime: 'chat' });
    expect(s.config).toStrictEqual(before);
    expectNoWork();
  });

  it.each(PROVIDERS)('refuses Chat with the flag off or no driver before any work on %s', async (provider) => {
    for (const [enabled, driver] of [[false, true], [true, false], [false, false]]) {
      s.enabled = enabled; s.driver = driver;
      save(provider, { runtimeMode: 'terminal' });
      await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).rejects.toMatchObject(
        { code: 'chat_unavailable', status: 409, message: 'Chat is not available for this CLI on the host.' });
      expectNoWork();
    }
  });

  it.each(PROVIDERS)('looks up the preferred driver before switching to Chat on %s', async (provider) => {
    s.providerRuntime = { [provider]: { mode: 'terminal', driver: 'claude_stream_json' } };
    save(provider, { runtimeMode: 'terminal' });
    await expect(switchDurableAgentRuntime(project, 'a', 'chat', authorized)).resolves.toMatchObject({ runtime: 'chat', resumed: true });
    expect(lookups.driver.mock.calls).toEqual([[provider, provider === 'copilot-cli' ? 'copilot_sdk' : 'claude_stream_json']]);
  });
});
