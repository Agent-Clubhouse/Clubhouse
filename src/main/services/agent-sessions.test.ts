import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorProvider, SessionCapable } from '../orchestrators';
import type { SpawnAgentParams } from './agent-spawn-request';
import { clearHookSessionIds, noteHookSessionId } from './hook-session-ids';
import {
  clearSessionCaptures,
  hasSessionCaptureFailure,
  sessionCaptureOutcome,
} from './session-capture-barrier';

const mocks = vi.hoisted(() => ({
  addSessionEntry: vi.fn<(projectPath: string, agentId: string, entry: Record<string, unknown>) => Promise<void>>(),
  getDurableConfig: vi.fn<(projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>>(),
  getSessionHistory: vi.fn<(projectPath: string, agentId: string) => Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string; orchestrator?: string }>>>(),
  resolveOrchestrator: vi.fn<(projectPath: string, orchestratorId?: string) => Promise<OrchestratorProvider>>(),
  clearStaleResume: vi.fn<(projectPath: string, agentId: string, sessionId: string, reason: 'not_found' | 'exited_early') => Promise<boolean>>(),
  recordSessionCapture: vi.fn<(opts: Record<string, unknown>) => void>(),
  recordStaleSessionCleared: vi.fn<(orchestrator: string, agentId: string, reason: string) => void>(),
  recordResumeOutcome: vi.fn<(orchestrator: string, agentId: string, result: string, runtime: string) => void>(),
  removedProfileStateDirs: vi.fn<(providerId: string) => Promise<string[]>>(),
  recordTerminalRunUsage: vi.fn<(opts: Record<string, unknown>) => Promise<void>>(),
  appLog: vi.fn<(ns: string, level: string, msg: string, opts?: Record<string, unknown>) => void>(),
  logFailure: vi.fn<(ns: string, msg: string, err: unknown, meta?: Record<string, unknown>) => void>(),
}));

vi.mock('./agent-config', () => ({
  addSessionEntry: mocks.addSessionEntry,
  getDurableConfig: mocks.getDurableConfig,
  getSessionHistory: mocks.getSessionHistory,
}));

vi.mock('./agent-registry', () => ({
  resolveOrchestrator: mocks.resolveOrchestrator,
}));

vi.mock('./agent-runtime/stale-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-runtime/stale-session')>();
  return {
    ...actual,
    clearStaleResume: mocks.clearStaleResume,
  };
});

vi.mock('../telemetry/session-telemetry', () => ({
  recordSessionCapture: mocks.recordSessionCapture,
  recordStaleSessionCleared: mocks.recordStaleSessionCleared,
  recordResumeOutcome: mocks.recordResumeOutcome,
}));

vi.mock('./provider-profiles-removed', () => ({
  removedProfileStateDirs: mocks.removedProfileStateDirs,
}));

vi.mock('./terminal-usage', () => ({
  recordTerminalRunUsage: mocks.recordTerminalRunUsage,
}));

vi.mock('./log-service', () => ({
  appLog: mocks.appLog,
}));

vi.mock('./log-failure', () => ({
  logFailure: mocks.logFailure,
}));

import {
  captureSession,
  clearResume,
  inRemovedProfileStore,
  inSessionStore,
  listSessions,
} from './agent-sessions';

function makeSessionProvider(overrides: Partial<OrchestratorProvider & SessionCapable> = {}): OrchestratorProvider & SessionCapable {
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    shortName: 'Claude',
    getCapabilities: () => ({
      headless: true,
      structuredOutput: true,
      hooks: true,
      sessionResume: true,
      permissions: true,
    }),
    listSessions: vi.fn().mockResolvedValue([]),
    readSessionTranscript: vi.fn().mockResolvedValue(null),
    extractSessionId: vi.fn().mockReturnValue(null),
    ...overrides,
  } as unknown as OrchestratorProvider & SessionCapable;
}

function makeNonSessionProvider(id = 'basic-cli'): OrchestratorProvider {
  return {
    id,
    displayName: 'Basic CLI',
    shortName: 'Basic',
    getCapabilities: () => ({
      headless: false,
      structuredOutput: false,
      hooks: false,
      sessionResume: false,
      permissions: false,
    }),
  } as unknown as OrchestratorProvider;
}

const baseParams: SpawnAgentParams = {
  agentId: 'agent-1',
  projectPath: '/repo',
  cwd: '/repo/wt',
  kind: 'durable',
};

beforeEach(() => {
  clearHookSessionIds();
  clearSessionCaptures();
  mocks.addSessionEntry.mockResolvedValue(undefined);
  mocks.clearStaleResume.mockResolvedValue(true);
  mocks.removedProfileStateDirs.mockResolvedValue([]);
  mocks.recordTerminalRunUsage.mockResolvedValue(undefined);
  mocks.getDurableConfig.mockResolvedValue(null);
  mocks.getSessionHistory.mockResolvedValue([]);
});

afterEach(() => {
  clearHookSessionIds();
  clearSessionCaptures();
});

describe('inSessionStore and inRemovedProfileStore', () => {
  it('checks provider session store and degrades cleanly on missing methods or rejections', async () => {
    expect(await inSessionStore(makeNonSessionProvider(), 's1')).toBeUndefined();
    expect(await inSessionStore(makeSessionProvider(), 's1')).toBeUndefined();

    const pTrue = makeSessionProvider({ hasSession: vi.fn().mockResolvedValue(true) });
    expect(await inSessionStore(pTrue, 's1')).toBe(true);

    const pFalse = makeSessionProvider({ hasSession: vi.fn().mockResolvedValue(false) });
    expect(await inSessionStore(pFalse, 's1')).toBe(false);

    const pThrow = makeSessionProvider({ hasSession: vi.fn().mockRejectedValue(new Error('io')) });
    expect(await inSessionStore(pThrow, 's1')).toBeUndefined();
  });

  it('checks removed profile stores conservatively (true, undefined, or rejection all count as present)', async () => {
    expect(await inRemovedProfileStore(makeNonSessionProvider(), 's1')).toBe(false);
    expect(await inRemovedProfileStore(makeSessionProvider(), 's1')).toBe(false);
    expect(mocks.removedProfileStateDirs).not.toHaveBeenCalled();

    const hasSessionInStore = vi.fn();
    const provider = makeSessionProvider({ hasSessionInStore });

    mocks.removedProfileStateDirs.mockResolvedValue(['/old1', '/old2']);
    hasSessionInStore.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    expect(await inRemovedProfileStore(provider, 's1')).toBe(false);

    hasSessionInStore.mockReset();
    hasSessionInStore.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await inRemovedProfileStore(provider, 's1')).toBe(true);

    hasSessionInStore.mockReset();
    hasSessionInStore.mockResolvedValueOnce(undefined);
    expect(await inRemovedProfileStore(provider, 's1')).toBe(true);
    expect(hasSessionInStore).toHaveBeenCalledTimes(1);

    hasSessionInStore.mockReset();
    hasSessionInStore.mockRejectedValueOnce(new Error('perm'));
    expect(await inRemovedProfileStore(provider, 's1')).toBe(true);
  });
});

describe('clearResume', () => {
  it('maps exit_early to exited_early and other reasons to not_found, recording telemetry only when cleared', async () => {
    mocks.clearStaleResume.mockResolvedValueOnce(true);
    await clearResume('/repo', 'claude-code', 'agent-1', 's1', 'exit_early');
    expect(mocks.clearStaleResume).toHaveBeenCalledWith('/repo', 'agent-1', 's1', 'exited_early');
    expect(mocks.recordStaleSessionCleared).toHaveBeenCalledWith('claude-code', 'agent-1', 'exit_early');

    mocks.clearStaleResume.mockResolvedValueOnce(false);
    await clearResume('/repo', 'claude-code', 'agent-1', 's2', 'exit_not_found');
    expect(mocks.clearStaleResume).toHaveBeenLastCalledWith('/repo', 'agent-1', 's2', 'not_found');
    expect(mocks.recordStaleSessionCleared).toHaveBeenCalledTimes(1);

    mocks.clearStaleResume.mockRejectedValueOnce(new Error('fs'));
    await expect(clearResume('/repo', 'claude-code', 'agent-1', 's3', 'exit_not_found')).resolves.toBeUndefined();
    expect(mocks.logFailure).toHaveBeenCalledWith('core:agent', 'Failed to clear stale resume id', expect.any(Error), {
      agentId: 'agent-1',
      sessionId: 's3',
    });
  });
});

describe('captureSession', () => {
  // The clock is held still, so a run's start is its spawn time, EXIT_AT minus the run's length.
  const EXIT_AT = 1_800_000_000_000;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(EXIT_AT);
  });
  afterEach(() => vi.useRealTimers());

  it('clears stale resume when a failed resume prints session-not-found in the tail buffer', async () => {
    const provider = makeSessionProvider();
    await captureSession(
      { ...baseParams, resume: true, sessionId: 'dead-sess' },
      provider,
      'agent-1',
      { exitCode: 1, buffer: 'No conversation found with session ID: dead-sess', killed: false, spawnedAt: EXIT_AT - 15_000 },
    );

    expect(mocks.clearStaleResume).toHaveBeenCalledWith('/repo', 'agent-1', 'dead-sess', 'not_found');
    expect(mocks.recordSessionCapture).toHaveBeenCalledWith({
      orchestrator: 'claude-code',
      agentId: 'agent-1',
      runtime: 'pty',
      result: 'resume_failed_no_session',
      source: 'none',
      exitCode: 1,
    });
    expect(mocks.recordResumeOutcome).toHaveBeenCalledWith('claude-code', 'agent-1', 'failed_not_found', 'pty');
    expect(mocks.recordTerminalRunUsage).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1',
      nativeSessionId: undefined,
      captureSource: 'none',
      exitCode: 1,
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: null });
  });

  it('ignores session-not-found text that appears only before the last 2000 characters', async () => {
    const provider = makeSessionProvider();
    const oldNotFound = `No conversation found with session ID: dead-sess\n${'x'.repeat(2_050)}`;
    await captureSession(
      { ...baseParams, resume: true, sessionId: 'live-sess' },
      provider,
      'agent-1',
      { exitCode: 1, buffer: oldNotFound, killed: false, spawnedAt: EXIT_AT - 20_000 },
    );

    expect(mocks.clearStaleResume).not.toHaveBeenCalled();
    expect(mocks.recordSessionCapture).toHaveBeenCalledWith(expect.objectContaining({ result: 'kept_previous' }));
    expect(mocks.recordResumeOutcome).toHaveBeenCalledWith('claude-code', 'agent-1', 'resumed', 'pty');
  });

  it('follows capture priority: assignedId > output_scrape > provider_reported > run_store > resumed_id', async () => {
    const hasSession = vi.fn().mockResolvedValue(true);
    const provider = makeSessionProvider({
      hasSession,
      extractSessionId: vi.fn().mockReturnValue('scraped-id'),
      findRunSession: vi.fn().mockResolvedValue('store-id'),
    });

    // 1. assignedId wins when in store, and still consumes any hook session id.
    noteHookSessionId('agent-1', 'claude-code', 'hook-id', Date.now());
    await captureSession(baseParams, provider, 'agent-1', {
      exitCode: 0,
      buffer: 'output',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
      assignedId: 'assigned-id',
    });
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'assigned-id',
      orchestrator: 'claude-code',
    }));
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'assigned',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'assigned-id' });
    expect(mocks.recordResumeOutcome).not.toHaveBeenCalled();

    // 2. output_scrape wins over hook when assignedId is absent, vetted via hasSessionForCwd.
    const hasSessionForCwd = vi.fn().mockResolvedValue(true);
    const providerWithCwd = makeSessionProvider({
      hasSession,
      hasSessionForCwd,
      extractSessionId: vi.fn().mockReturnValue('scraped-id'),
      findRunSession: vi.fn().mockResolvedValue('store-id'),
    });
    noteHookSessionId('agent-1', 'claude-code', 'hook-id', Date.now());
    await captureSession(baseParams, providerWithCwd, 'agent-1', {
      exitCode: 0,
      buffer: 'printed session',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(hasSessionForCwd).toHaveBeenCalledWith('scraped-id', '/repo/wt');
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'scraped-id',
      orchestrator: 'claude-code',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'scraped-id' });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'output_scrape',
    }));

    // 3. provider_reported (hook) wins when output scrape yields nothing.
    const providerNoScrape = makeSessionProvider({
      hasSession,
      extractSessionId: vi.fn().mockReturnValue(null),
      findRunSession: vi.fn().mockResolvedValue('store-id'),
    });
    noteHookSessionId('agent-1', 'claude-code', 'hook-id', Date.now());
    await captureSession(baseParams, providerNoScrape, 'agent-1', {
      exitCode: 0,
      buffer: 'no id',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'hook-id',
      orchestrator: 'claude-code',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'hook-id' });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'provider_reported',
    }));

    // 4. run_store wins when neither output nor hook reported an id, with startedAt = the run's spawn time.
    const findRunSession = vi.fn().mockResolvedValue('store-id');
    const providerRunStore = makeSessionProvider({
      hasSession,
      extractSessionId: vi.fn().mockReturnValue(null),
      findRunSession,
    });
    await captureSession(baseParams, providerRunStore, 'agent-1', {
      exitCode: 1,
      buffer: 'no id',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    const runQuery = findRunSession.mock.calls[0][0] as { cwd: string; startedAt: number; endedAt: number };
    expect(runQuery.cwd).toBe('/repo/wt');
    expect(runQuery.endedAt - runQuery.startedAt).toBe(5_000);
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'store-id',
      orchestrator: 'claude-code',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'store-id' });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'run_store',
    }));
    const usageCall = mocks.recordTerminalRunUsage.mock.calls.at(-1)?.[0] as { startedAt: number; endedAt: number };
    expect(usageCall.endedAt - usageCall.startedAt).toBe(5_000);

    // 4b. Clean resume still queries findRunSession and persists a newer session id instead of the old resumed id.
    const findCleanResumeSession = vi.fn().mockResolvedValue('newer-store-id');
    const providerCleanResume = makeSessionProvider({
      hasSession,
      extractSessionId: vi.fn().mockReturnValue(null),
      findRunSession: findCleanResumeSession,
    });
    await captureSession({ ...baseParams, resume: true, sessionId: 'old-resumed-id' }, providerCleanResume, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(findCleanResumeSession).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo/wt',
      resumedId: 'old-resumed-id',
    }));
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'newer-store-id',
      orchestrator: 'claude-code',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'newer-store-id' });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'run_store',
    }));

    // 5. resumed_id fallback on clean exit (exitCode === 0) when findRunSession returns null.
    const providerResumed = makeSessionProvider({
      hasSession,
      extractSessionId: vi.fn().mockReturnValue(null),
      findRunSession: vi.fn().mockResolvedValue(null),
    });
    await captureSession({ ...baseParams, resume: true, sessionId: 'resumed-1' }, providerResumed, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.addSessionEntry).toHaveBeenLastCalledWith('/repo', 'agent-1', expect.objectContaining({
      sessionId: 'resumed-1',
      orchestrator: 'claude-code',
    }));
    expect(sessionCaptureOutcome('agent-1')).toEqual({ sessionId: 'resumed-1' });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'captured',
      source: 'resumed_id',
    }));
    expect(mocks.recordResumeOutcome).toHaveBeenLastCalledWith('claude-code', 'agent-1', 'resumed', 'pty');

    // Non-resume run with stale params.sessionId does not treat it as resumedId.
    mocks.recordResumeOutcome.mockClear();
    await captureSession({ ...baseParams, resume: false, sessionId: 'ignored-stale' }, providerResumed, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'kept_previous',
      source: 'none',
    }));
    expect(mocks.recordResumeOutcome).not.toHaveBeenCalled();
  });

  it('rejects foreign scraped ids, missing store ids across hook/resumed sources, and avoids hasSessionForCwd on null scrape', async () => {
    const hasSessionForCwd = vi.fn().mockResolvedValue(false);
    const providerForeign = makeSessionProvider({
      hasSessionForCwd,
      extractSessionId: vi.fn().mockReturnValue('other-agent-id'),
    });
    await captureSession(baseParams, providerForeign, 'agent-1', {
      exitCode: 0,
      buffer: 'mentions other-agent-id',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.addSessionEntry).not.toHaveBeenCalled();
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'ignored_foreign',
      source: 'none',
    }));

    // When extractSessionId returns null, hasSessionForCwd must not be queried.
    hasSessionForCwd.mockClear();
    const providerNullScrape = makeSessionProvider({
      hasSessionForCwd,
      extractSessionId: vi.fn().mockReturnValue(null),
    });
    await captureSession(baseParams, providerNullScrape, 'agent-1', {
      exitCode: 0,
      buffer: 'nothing here',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(hasSessionForCwd).not.toHaveBeenCalled();

    const providerNotInStore = makeSessionProvider({
      hasSession: vi.fn().mockResolvedValue(false),
      extractSessionId: vi.fn().mockReturnValue('made-up-id'),
    });
    await captureSession(baseParams, providerNotInStore, 'agent-1', {
      exitCode: 0,
      buffer: 'made-up-id',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'ignored_not_in_store',
      source: 'none',
    }));

    // Hooked id rejected by store leaves source as 'none'.
    const providerHookRejected = makeSessionProvider({
      hasSession: vi.fn().mockResolvedValue(false),
      extractSessionId: vi.fn().mockReturnValue(null),
      findRunSession: vi.fn().mockResolvedValue(null),
    });
    noteHookSessionId('agent-1', 'claude-code', 'ghost-hook', Date.now());
    await captureSession(baseParams, providerHookRejected, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'ignored_not_in_store',
      source: 'none',
    }));

    // Resumed id rejected by store on clean exit leaves source as 'none'.
    await captureSession({ ...baseParams, resume: true, sessionId: 'ghost-resumed' }, providerHookRejected, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
    });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'ignored_not_in_store',
      source: 'none',
    }));

    // Missing assignedId does not count as a made-up rejection.
    const providerAssignedMissing = makeSessionProvider({
      hasSession: vi.fn().mockResolvedValue(false),
      extractSessionId: vi.fn().mockReturnValue(null),
    });
    await captureSession(baseParams, providerAssignedMissing, 'agent-1', {
      exitCode: 0,
      buffer: '',
      killed: false,
      spawnedAt: EXIT_AT - 5_000,
      assignedId: 'uncreated-assigned',
    });
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'kept_previous',
      source: 'none',
    }));
  });

  it('clears resume on failed early exit (<10s) and skips findRunSession on failed resume', async () => {
    const findRunSession = vi.fn().mockResolvedValue('should-not-run');
    const provider = makeSessionProvider({ findRunSession });

    await captureSession({ ...baseParams, resume: true, sessionId: 'flaky-id' }, provider, 'agent-1', {
      exitCode: 1,
      buffer: 'boom',
      killed: false,
      spawnedAt: EXIT_AT - 9_999,
    });
    expect(findRunSession).not.toHaveBeenCalled();
    expect(mocks.clearStaleResume).toHaveBeenCalledWith('/repo', 'agent-1', 'flaky-id', 'exited_early');
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'resume_failed_early_exit',
    }));
    expect(mocks.recordResumeOutcome).toHaveBeenLastCalledWith('claude-code', 'agent-1', 'failed_early_exit', 'pty');

    // Exactly 10_000ms does NOT clear resume.
    mocks.clearStaleResume.mockClear();
    await captureSession({ ...baseParams, resume: true, sessionId: 'slow-fail' }, provider, 'agent-1', {
      exitCode: 1,
      buffer: 'boom',
      killed: false,
      spawnedAt: EXIT_AT - 10_000,
    });
    expect(mocks.clearStaleResume).not.toHaveBeenCalled();
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'kept_previous',
    }));

    // A resume terminated by Clubhouse (killed: true) is not treated as a failed resume even on quick non-zero exit with not-found text.
    const findOnKilled = vi.fn().mockResolvedValue(null);
    const killedProvider = makeSessionProvider({ findRunSession: findOnKilled });
    mocks.clearStaleResume.mockClear();
    await captureSession({ ...baseParams, resume: true, sessionId: 'killed-id' }, killedProvider, 'agent-1', {
      exitCode: 1,
      buffer: 'No conversation found with session ID: killed-id',
      killed: true,
      spawnedAt: EXIT_AT - 500,
    });
    expect(findOnKilled).toHaveBeenCalledTimes(1);
    expect(mocks.clearStaleResume).not.toHaveBeenCalled();
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'kept_previous',
      source: 'none',
    }));
    expect(mocks.recordResumeOutcome).toHaveBeenLastCalledWith('claude-code', 'agent-1', 'resumed', 'pty');
  });

  it('records persist_failed and capture_failed without throwing', async () => {
    const provider = makeSessionProvider({
      extractSessionId: vi.fn().mockReturnValue('good-id'),
    });
    mocks.addSessionEntry.mockRejectedValueOnce(new Error('disk full'));
    await captureSession(baseParams, provider, 'agent-1', {
      exitCode: 0,
      buffer: 'good-id',
      killed: false,
      spawnedAt: EXIT_AT - 2_000,
    });
    expect(hasSessionCaptureFailure('agent-1')).toBe(true);
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'persist_failed',
      source: 'output_scrape',
    }));

    clearSessionCaptures();
    const throwingProvider = makeSessionProvider({
      extractSessionId: vi.fn().mockImplementation(() => {
        throw new Error('regex boom');
      }),
    });
    await captureSession(baseParams, throwingProvider, 'agent-2', {
      exitCode: 0,
      buffer: 'anything',
      killed: false,
      spawnedAt: EXIT_AT - 2_000,
    });
    expect(hasSessionCaptureFailure('agent-2')).toBe(true);
    expect(mocks.recordSessionCapture).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'capture_failed',
    }));
  });
});

describe('listSessions', () => {
  it('returns empty array when durable config is missing', async () => {
    mocks.getDurableConfig.mockResolvedValue(null);
    expect(await listSessions('/repo', 'missing-agent')).toEqual([]);
    expect(mocks.resolveOrchestrator).not.toHaveBeenCalled();
  });

  it('merges provider and Clubhouse sessions, filters foreign/missing sessions, marks quarantined, and sorts newest first', async () => {
    mocks.getDurableConfig.mockResolvedValue({
      id: 'agent-1',
      name: 'Alpha',
      orchestrator: 'claude-code',
      worktreePath: '/repo/.wt/agent-1',
      quarantinedSessionIds: ['s-quarantined'],
    } as DurableAgentConfig);

    const provider = makeSessionProvider({
      listSessions: vi.fn().mockResolvedValue([
        { sessionId: 's-shared', startedAt: '2026-12-20T00:00:00Z', lastActiveAt: '2026-12-25T10:00:00Z' },
        { sessionId: 's-quarantined', startedAt: '2026-12-21T00:00:00Z', lastActiveAt: '2026-12-25T08:00:00Z' },
      ]),
      hasSession: vi.fn().mockImplementation(async (id: string) => id !== 's-deleted'),
    });
    mocks.resolveOrchestrator.mockResolvedValue(provider);

    mocks.getSessionHistory.mockResolvedValue([
      { sessionId: 's-shared', startedAt: '2026-12-20T00:00:00Z', lastActiveAt: '2026-12-20T01:00:00Z', friendlyName: 'Shared Run', orchestrator: 'claude-code' },
      { sessionId: 's-clubhouse-only', startedAt: '2026-12-24T00:00:00Z', lastActiveAt: '2026-12-25T12:00:00Z', friendlyName: 'Newest', orchestrator: 'claude-code' },
      { sessionId: 's-other-cli', startedAt: '2026-12-24T00:00:00Z', lastActiveAt: '2026-12-25T11:00:00Z', orchestrator: 'codex-cli' },
      { sessionId: 's-deleted', startedAt: '2026-12-24T00:00:00Z', lastActiveAt: '2026-12-25T09:00:00Z', orchestrator: 'claude-code' },
      { sessionId: 's-legacy-no-orch', startedAt: '2026-12-19T00:00:00Z', lastActiveAt: '2026-12-25T07:00:00Z' },
    ]);

    const result = await listSessions('/repo', 'agent-1');
    expect(mocks.resolveOrchestrator).toHaveBeenCalledWith('/repo', 'claude-code');
    expect(provider.listSessions).toHaveBeenCalledWith('/repo/.wt/agent-1');
    expect(result).toEqual([
      { sessionId: 's-clubhouse-only', startedAt: '2026-12-24T00:00:00Z', lastActiveAt: '2026-12-25T12:00:00Z', friendlyName: 'Newest', orchestrator: 'claude-code' },
      { sessionId: 's-shared', startedAt: '2026-12-20T00:00:00Z', lastActiveAt: '2026-12-25T10:00:00Z', friendlyName: 'Shared Run' },
      { sessionId: 's-quarantined', startedAt: '2026-12-21T00:00:00Z', lastActiveAt: '2026-12-25T08:00:00Z', friendlyName: undefined, blocked: true },
      { sessionId: 's-legacy-no-orch', startedAt: '2026-12-19T00:00:00Z', lastActiveAt: '2026-12-25T07:00:00Z' },
    ]);
  });

  it('uses explicit orchestratorId, falls back to projectPath when worktreePath is absent, and survives provider.listSessions failure', async () => {
    mocks.getDurableConfig.mockResolvedValue({
      id: 'agent-2',
      name: 'Beta',
      orchestrator: 'claude-code',
    } as DurableAgentConfig);

    const provider = makeSessionProvider({
      id: 'codex-cli',
      listSessions: vi.fn().mockRejectedValue(new Error('cli crashed')),
    });
    mocks.resolveOrchestrator.mockResolvedValue(provider);
    mocks.getSessionHistory.mockResolvedValue([
      { sessionId: 'c1', startedAt: '2026-12-25T00:00:00Z', lastActiveAt: '2026-12-25T01:00:00Z', orchestrator: 'codex-cli' },
    ]);

    const result = await listSessions('/repo', 'agent-2', 'codex-cli');
    expect(mocks.resolveOrchestrator).toHaveBeenCalledWith('/repo', 'codex-cli');
    expect(provider.listSessions).toHaveBeenCalledWith('/repo');
    expect(mocks.logFailure).toHaveBeenCalledWith('core:agent', 'Failed to list provider sessions', expect.any(Error), {
      agentId: 'agent-2',
    });
    expect(result).toHaveLength(1);
    expect(result[0].sessionId).toBe('c1');
  });

  it('skips provider.listSessions cleanly for non-session-capable providers', async () => {
    mocks.getDurableConfig.mockResolvedValue({
      id: 'agent-3',
      name: 'Gamma',
      orchestrator: 'basic-cli',
    } as DurableAgentConfig);
    mocks.resolveOrchestrator.mockResolvedValue(makeNonSessionProvider('basic-cli'));
    mocks.getSessionHistory.mockResolvedValue([
      { sessionId: 'b1', startedAt: '2026-12-25T00:00:00Z', lastActiveAt: '2026-12-25T02:00:00Z', orchestrator: 'basic-cli' },
    ]);

    const result = await listSessions('/repo', 'agent-3');
    expect(result).toHaveLength(1);
    expect(result[0].sessionId).toBe('b1');
    expect(mocks.logFailure).not.toHaveBeenCalled();
  });
});
