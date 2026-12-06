import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../shared/types';
const s = vi.hoisted(() => ({ running: false, mode: 'terminal', token: undefined as string | undefined, authorized: true, cacheLoaded: true,
  config: {} as Record<string, unknown>, blocked: false, member: true, native: true, nativeId: 'selected',
  onList: undefined as (() => void) | undefined, beforeWrite: undefined as (() => void) | undefined,
  beforeSpawn: undefined as (() => void) | undefined, stopSettled: true }));
const chat = vi.hoisted(() => ({ kind: 'chat', isRunning: () => s.running, getNativeSessionId: () => s.nativeId }));
const provider = vi.hoisted(() => ({ id: 'claude-code', listSessions: vi.fn(async () => s.native ? [{ sessionId: 'selected' }] : []) }));
vi.mock('../orchestrators', () => ({ isSessionCapable: () => true }));
vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async () => structuredClone(s.config)),
  peekCachedDurableConfig: vi.fn(() => s.cacheLoaded ? structuredClone(s.config) : null),
  initializeDurableProject: vi.fn(async () => { s.cacheLoaded = true; }),
  addSessionEntry: vi.fn(async (_p, _a, entry, before) => { s.beforeWrite?.(); before?.(); s.config.sessionHistory = [entry]; s.config.lastSessionId = entry.sessionId; }),
  flushAgentConfig: vi.fn(async () => {}),
}));
vi.mock('./agent-registry', () => ({ resolveOrchestrator: vi.fn(async () => provider), agentRegistry: { get: () => s.running ? { orchestrator: provider.id } : undefined } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => s.mode === 'chat' ? chat : undefined }));
vi.mock('./pty-manager', () => ({ processIdentity: () => s.token }));
vi.mock('./agent-system', () => ({
  isAgentRunning: () => s.running,
  waitForAgentStopped: vi.fn(async () => s.stopSettled),
  listSessions: vi.fn(async () => { s.onList?.(); return s.member ? [{ sessionId: 'selected', startedAt: 'start', lastActiveAt: 'last', friendlyName: 'Chosen work', blocked: s.blocked }] : []; }),
  spawnAgent: vi.fn(async (params) => {
    s.beforeSpawn?.(); if (!params.strictResume) delete s.config.lastSleep;
    if (s.mode === 'chat') params.beforeCreate(chat); else params.beforeCreate();
    s.running = true; if (s.mode !== 'chat') { s.token = 'created'; params.onRuntimeCreated(s.token); }
  }),
}));
import * as config from './agent-config';
import * as system from './agent-system';
import { AgentResumeError, withAgentTransition } from './agent-transition';
import { clearSessionCaptures, noteSessionCaptureFailure, trackSessionCapture } from './session-capture-barrier';
import { listAgentResumeSessions, resumeSelectedAgentSession } from './agent-session-resume';
const project: Project = { id: 'p', name: 'Host project', path: '/host/project' };
const authorized = () => { if (!s.authorized) throw new Error('Host access revoked'); };
beforeEach(() => {
  vi.clearAllMocks(); clearSessionCaptures(); s.running = false; s.mode = 'terminal'; s.token = undefined; s.authorized = true; s.cacheLoaded = true;
  s.config = { id: 'a', name: 'Named agent', color: 'blue', createdAt: 'created', orchestrator: 'claude-code', lastSleep: { reason: 'user' } };
  s.blocked = false; s.member = true; s.native = true; s.nativeId = 'selected'; s.onList = undefined; s.beforeWrite = undefined; s.beforeSpawn = undefined; s.stopSettled = true;
});
describe('selected session host admission', () => {
  it.each(['terminal', 'chat'])('verifies provenance and the actual %s start before reporting success', async (mode) => {
    s.mode = mode;
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', 'Continue the work', authorized)).resolves.toEqual({ version: 1, agentId: 'a', sessionId: 'selected', resumed: true, started: true });
    expect(provider.listSessions).toHaveBeenCalledWith(project.path, { fresh: true });
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'selected', strictResume: true, resume: true, mission: 'Continue the work' }));
    expect(s.config.sessionHistory).toEqual([expect.objectContaining({ friendlyName: 'Chosen work', orchestrator: 'claude-code' })]);
  });
  it('reports blocked Start fresh truthfully and allows its lastSleep cleanup', async () => {
    s.blocked = true; noteSessionCaptureFailure('a');
    await expect(resumeSelectedAgentSession(project, 'a', 'selected')).resolves.toMatchObject({ resumed: false, sessionId: null, started: true });
    expect(config.addSessionEntry).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ strictResume: false, resume: false, sessionId: undefined }));
  });
  it('keeps canonical names and blocked rows while rejecting a caller-selected CLI', async () => {
    s.blocked = true;
    await expect(listAgentResumeSessions(project, 'a', authorized, 'claude-code')).resolves.toEqual([expect.objectContaining({ friendlyName: 'Chosen work', blocked: true })]);
    await expect(listAgentResumeSessions(project, 'a', authorized, 'codex-cli')).rejects.toMatchObject({ code: 'provider_changed' });
  });
  it.each(['before', 'during'] as const)('lists verified saved sessions when the mutable cache is unloaded %s the read', async when => {
    const peek = vi.mocked(config.peekCachedDurableConfig), original = peek.getMockImplementation()!;
    const unload = () => { peek.mockReturnValue(null); };
    if (when === 'before') unload(); else s.onList = unload;
    try {
      await expect(listAgentResumeSessions(project, 'a', authorized, 'claude-code'))
        .resolves.toEqual([expect.objectContaining({ sessionId: 'selected' })]);
    } finally { peek.mockImplementation(original); }
  });
  it('refuses a saved-settings change while canonical session rows are read', async () => {
    s.onList = () => { s.config.model = 'changed'; };
    await expect(listAgentResumeSessions(project, 'a', authorized, 'claude-code')).rejects.toMatchObject({ code: 'stale_state' });
    expect(config.addSessionEntry).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('rechecks authority after verifying the saved session-list settings', async () => {
    const read = vi.mocked(config.getDurableConfig), original = read.getMockImplementation()!;
    let reads = 0;
    read.mockImplementation(async (...args) => {
      const value = await original(...args);
      if (++reads === 2) s.authorized = false;
      return value;
    });
    try {
      await expect(listAgentResumeSessions(project, 'a', authorized, 'claude-code')).rejects.toThrow('Host access revoked');
    } finally { read.mockImplementation(original); }
    expect(system.listSessions).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it.each(['missing', 'unverified', 'cross-provider', 'running', 'capture-failed', 'stopping', 'policy'] as const)('refuses %s before writing or starting', async (mode) => {
    if (mode === 'missing') s.member = false;
    if (mode === 'unverified') s.native = false;
    if (mode === 'cross-provider') s.config.sessionHistory = [{ sessionId: 'selected', orchestrator: 'codex-cli' }];
    if (mode === 'running') s.running = true;
    if (mode === 'capture-failed') noteSessionCaptureFailure('a');
    if (mode === 'stopping') s.stopSettled = false;
    if (mode === 'policy') vi.mocked(config.getDurableConfig).mockRejectedValueOnce(new Error('Cannot read saved policy'));
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized)).rejects.toThrow();
    expect(config.addSessionEntry).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it.each(['', '../other', 'path/row', 'row\\path'])('rejects an arbitrary session path %j before admission', async (sessionId) => {
    await expect(resumeSelectedAgentSession(project, 'a', sessionId)).rejects.toMatchObject({ code: 'invalid_session' });
    expect(config.getDurableConfig).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('refuses settings changed while canonical rows are read', async () => {
    s.onList = () => { s.config.orchestrator = 'codex-cli'; };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected')).rejects.toMatchObject({ code: 'stale_state' });
    expect(config.addSessionEntry).not.toHaveBeenCalled(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('awaits pending exit capture before reading the saved configuration', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    trackSessionCapture('a', pending);
    const result = resumeSelectedAgentSession(project, 'a', 'selected');
    await Promise.resolve(); await Promise.resolve();
    expect(config.getDurableConfig).not.toHaveBeenCalled(); release();
    await expect(result).resolves.toMatchObject({ resumed: true });
  });
  it.each(['access', 'settings', 'replacement'])('rechecks %s at the history commit fence', async (mode) => {
    s.beforeWrite = () => { if (mode === 'access') s.authorized = false; if (mode === 'settings') s.config.model = 'changed'; if (mode === 'replacement') s.token = 'replacement'; };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized)).rejects.toThrow();
    expect(s.config.lastSessionId).toBeUndefined(); expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('does not silently substitute fresh when strict resume fails', async () => {
    vi.mocked(system.spawnAgent).mockRejectedValueOnce(new AgentResumeError('resume_failed'));
    await expect(resumeSelectedAgentSession(project, 'a', 'selected')).rejects.toMatchObject({ code: 'resume_failed' });
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });
  it('rejects a changed Chat native session after start instead of claiming the selected resume', async () => {
    s.mode = 'chat'; s.nativeId = 'different';
    await expect(resumeSelectedAgentSession(project, 'a', 'selected')).rejects.toMatchObject({ code: 'session_not_started' });
  });
  it('requires a running exact created process and rechecks authorization after start', async () => {
    s.beforeSpawn = () => { s.authorized = false; };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized)).rejects.toThrow('Host access revoked');
    expect(s.running).toBe(false);
  });
  it('serializes against competing transitions', async () => {
    await withAgentTransition('a', async () => {
      await expect(resumeSelectedAgentSession(project, 'a', 'selected')).rejects.toMatchObject({ code: 'agent_transition_busy' });
    });
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });
  it('resumes a selected session when the settings cache was dropped before or during preparation (#4781)', async () => {
    s.cacheLoaded = false;
    s.onList = () => { s.cacheLoaded = false; };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', 'Continue', authorized))
      .resolves.toEqual({ version: 1, agentId: 'a', sessionId: 'selected', resumed: true, started: true });
    expect(config.initializeDurableProject).toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });
  it('reloads and resumes when the settings cache drops right before history write (#4781)', async () => {
    let droppedWrite = false;
    s.beforeWrite = () => { if (!droppedWrite) { droppedWrite = true; s.cacheLoaded = false; } };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized))
      .resolves.toEqual({ version: 1, agentId: 'a', sessionId: 'selected', resumed: true, started: true });
    expect(config.addSessionEntry).toHaveBeenCalledTimes(2);
    expect(s.running).toBe(true);
  });
  it('refuses once without retrying spawnAgent when the settings cache drops inside beforeCreate (#4781)', async () => {
    s.beforeSpawn = () => { s.cacheLoaded = false; };
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized))
      .rejects.toMatchObject({ code: 'stale_state', message: expect.stringMatching(/Nothing was started/i) });
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
    expect(s.running).toBe(false);
  });
  it('refuses with a specific reason and starts nothing when a dropped cache cannot be reloaded (#4781)', async () => {
    s.cacheLoaded = false;
    vi.mocked(config.initializeDurableProject).mockImplementationOnce(async () => {});
    await expect(resumeSelectedAgentSession(project, 'a', 'selected', undefined, authorized))
      .rejects.toMatchObject({ code: 'stale_state', message: expect.stringMatching(/could not be loaded.*Nothing was started/i) });
    expect(config.addSessionEntry).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(s.running).toBe(false);
  });
});
