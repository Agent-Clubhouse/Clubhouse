import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { LogRedactor } from '../../shared/log-redaction';
import { StructuredTreeCleanupError, WindowsTreeCleanupError } from '../orchestrators/adapters/structured-spawn';
import type { IOState } from './headless-output';
import { type HeadlessSession, sessions } from './headless-session';
import { HeadlessUsageAccumulator } from './headless-usage';

const mocks = vi.hoisted(() => ({
  killStructuredChild: vi.fn(),
  broadcastToAllWindows: vi.fn(),
  broadcastAgentExit: vi.fn(),
  logHeadlessRunUsage: vi.fn(),
  emitHookEvent: vi.fn(),
  finishHeadlessTurn: vi.fn(),
  appendTranscriptEvent: vi.fn(),
  endTranscript: vi.fn(),
  appLog: vi.fn(),
}));

vi.mock('../orchestrators/adapters/structured-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orchestrators/adapters/structured-spawn')>();
  return {
    ...actual,
    killStructuredChild: mocks.killStructuredChild,
  };
});
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: mocks.broadcastToAllWindows }));
vi.mock('./agent-exit-broadcast', () => ({ broadcastAgentExit: mocks.broadcastAgentExit }));
vi.mock('./agent-runtime/usage-attribution-log', () => ({ logHeadlessRunUsage: mocks.logHeadlessRunUsage }));
vi.mock('./annex-event-bus', () => ({ emitHookEvent: mocks.emitHookEvent }));
vi.mock('./app-event-bus', () => ({ finishHeadlessTurn: mocks.finishHeadlessTurn }));
vi.mock('./headless-transcript', () => ({
  appendTranscriptEvent: mocks.appendTranscriptEvent,
  endTranscript: mocks.endTranscript,
}));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));

import { resolveExitCode, setupExitHandlers } from './headless-exit';

const ORIGINAL_PLATFORM = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function makeProc(): ChildProcess {
  const proc = new EventEmitter() as ChildProcess;
  Object.defineProperty(proc, 'pid', { value: 4242, writable: true, configurable: true });
  return proc;
}

function makeIO(overrides: Partial<IOState> = {}): IOState {
  return {
    stdoutBytes: 128,
    stderrChunks: [],
    stderrChunkSizes: [],
    stderrBytes: 0,
    ...overrides,
  };
}

function makeSession(proc: ChildProcess, overrides: Partial<HeadlessSession> = {}): HeadlessSession {
  const agentId = overrides.agentId ?? 'headless-1';
  return {
    process: proc,
    agentId,
    outputKind: 'stream-json',
    parser: { flush: vi.fn() } as unknown as HeadlessSession['parser'],
    normalizeEvent: null,
    transcript: [],
    transcriptLines: [],
    transcriptEventSizes: [],
    transcriptBytes: 0,
    transcriptEvicted: false,
    totalTranscriptEvents: 0,
    totalTranscriptBytesWritten: 0,
    transcriptPath: `/tmp/${agentId}.jsonl`,
    startedAt: 1000,
    turn: { agentId, ended: false },
    rawEventTypes: new Map(),
    nextLiveReportMs: 60_000,
    usage: new HeadlessUsageAccumulator(),
    ...overrides,
  };
}

describe('headless-exit', () => {
  const logStream = {} as fs.WriteStream;

  beforeEach(() => {
    sessions.clear();
    mocks.killStructuredChild.mockResolvedValue(undefined);
  });

  afterEach(() => {
    setPlatform(ORIGINAL_PLATFORM);
    vi.useRealTimers();
    sessions.clear();
  });

  describe('resolveExitCode', () => {
    it('returns explicit numeric codes including zero even when a signal is present', () => {
      expect(resolveExitCode(0, null)).toBe(0);
      expect(resolveExitCode(42, 'SIGTERM')).toBe(42);
    });

    it('returns 0 when both code and signal are null', () => {
      expect(resolveExitCode(null, null)).toBe(0);
    });

    it('maps known POSIX signals to 128 + signum and unknown signals to 1', () => {
      expect(resolveExitCode(null, 'SIGTERM')).toBe(128 + os.constants.signals.SIGTERM);
      expect(resolveExitCode(null, 'SIGKILL')).toBe(128 + os.constants.signals.SIGKILL);
      expect(resolveExitCode(null, 'SIG_NONEXISTENT' as NodeJS.Signals)).toBe(1);
    });
  });

  describe('setupExitHandlers lifecycle, ordering & idempotency', () => {
    it('runs teardown in order, keeps first exitedAt, detaches exit listener, memoizes finalization, and normalizes missing signal to null', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(5000);
      const proc = makeProc();
      const order: string[] = [];
      const redactor = new LogRedactor(['top-secret-token']);
      const endRunSpy = vi.spyOn(redactor, 'endRun');
      const onExitCallback = vi.fn(() => { order.push('onExitCallback'); });
      const parserFlush = vi.fn(() => { order.push('parserFlush'); });
      const finishStdout = vi.fn(() => { order.push('finishStdout'); });
      const finishStderr = vi.fn(() => { order.push('finishStderr'); });
      const detachParser = vi.fn(() => { order.push('detachParser'); });
      mocks.endTranscript.mockImplementation(() => { order.push('endTranscript'); });

      const session = makeSession(proc, {
        startedAt: 2000,
        logRedactor: redactor,
        parser: { flush: parserFlush } as unknown as HeadlessSession['parser'],
        onExitCallback,
        runSettings: { provider: 'codex-cli', model: 'gpt-5', effort: 'high' },
      });
      session.killTimer = setTimeout(() => { throw new Error('killTimer should have been cleared'); }, 5000);
      sessions.set(session.agentId, session);

      const io = makeIO({ stderrChunks: ['minor warning'], stderrForLog: `${'A'.repeat(200)}${'B'.repeat(500)}` });
      setupExitHandlers(proc, session, logStream, session.agentId, 'stream-json', io, finishStdout, finishStderr, detachParser);

      // First exit timestamp must be preserved even if a second exit event fires later
      vi.setSystemTime(3500);
      proc.emit('exit', 0, null);
      vi.setSystemTime(4500);
      proc.emit('exit', 0, null);
      vi.setSystemTime(5000);
      // Emit close without signal arg (undefined) so signal ?? null normalization is verified
      proc.emit('close', 0);
      const firstFinalization = session.finalization;
      await firstFinalization;

      // Exit listener must be detached; late close/error events keep the exact same finalization promise
      expect(proc.listenerCount('exit')).toBe(0);
      proc.emit('close', 1, null);
      proc.emit('error', new Error('late error'));
      expect(session.finalization).toBe(firstFinalization);
      await firstFinalization;

      expect(order).toEqual(['finishStdout', 'finishStderr', 'parserFlush', 'detachParser', 'endTranscript', 'onExitCallback']);
      expect(endRunSpy).toHaveBeenCalled();
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledTimes(1);
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(session.turn, 'completed', 'provider_error');
      expect(mocks.logHeadlessRunUsage).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'headless-1',
        startedAt: 2000,
        provider: 'codex-cli',
        model: 'gpt-5',
        effort: 'high',
        outcome: 'completed',
        durationMs: 1500,
      }));
      expect(mocks.appLog).toHaveBeenCalledWith(
        'core:headless',
        'info',
        'Process exited',
        expect.objectContaining({
          meta: expect.objectContaining({ exitCode: 0, signal: null, stderr: 'B'.repeat(500) }),
        }),
      );
      expect(mocks.broadcastAgentExit).toHaveBeenCalledWith('headless-1', 0, 'minor warning', undefined);
      expect(sessions.has('headless-1')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('synthesizes text-mode result and stop hook only when outputKind is text and textBuffer is non-empty, falling back to Date.now() for duration', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(4000);
      const proc = makeProc();
      const longText = `  ${'a'.repeat(550)}  `;
      const session = makeSession(proc, {
        outputKind: 'text',
        parser: null,
        startedAt: 1000,
        textBuffer: longText,
        quickRun: {
          agentId: 'headless-1',
          name: 'Quick',
          projectPath: '/proj',
          owner: { kind: 'user' },
          startedAt: 1000,
          chain: [],
          display: { cwd: '/proj', orchestrator: 'claude-code', model: 'sonnet', effort: 'medium' },
        },
      });
      sessions.set(session.agentId, session);

      setupExitHandlers(proc, session, logStream, session.agentId, 'text', makeIO(), vi.fn(), vi.fn(), vi.fn());
      proc.emit('close', 0, null);
      await session.finalization;

      expect(mocks.appendTranscriptEvent).toHaveBeenCalledWith(
        session,
        expect.objectContaining({
          type: 'result',
          is_error: false,
          result: 'a'.repeat(550),
          duration_ms: 3000,
          cost_usd: 0,
        }),
        logStream,
      );
      const expectedStop = {
        kind: 'stop',
        outcome: 'completed',
        message: 'a'.repeat(500),
        timestamp: 4000,
      };
      expect(mocks.broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.HOOK_EVENT, 'headless-1', expectedStop);
      expect(mocks.emitHookEvent).toHaveBeenCalledWith('headless-1', expectedStop);
      expect(mocks.logHeadlessRunUsage).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        durationMs: 3000,
      }));

      // Empty textBuffer in text mode and non-empty textBuffer in stream-json mode must NOT synthesize text result
      mocks.appendTranscriptEvent.mockClear();
      mocks.broadcastToAllWindows.mockClear();
      const pEmpty = makeProc();
      const sEmpty = makeSession(pEmpty, { agentId: 't-empty', outputKind: 'text', textBuffer: '' });
      sessions.set('t-empty', sEmpty);
      setupExitHandlers(pEmpty, sEmpty, logStream, 't-empty', 'text', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pEmpty.emit('close', 0, null);
      await sEmpty.finalization;

      const pJson = makeProc();
      const sJson = makeSession(pJson, { agentId: 's-json', outputKind: 'stream-json', textBuffer: 'ignored' });
      sessions.set('s-json', sJson);
      setupExitHandlers(pJson, sJson, logStream, 's-json', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pJson.emit('close', 0, null);
      await sJson.finalization;

      expect(mocks.appendTranscriptEvent).not.toHaveBeenCalled();
      expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
    });

    it('appends missing terminal result error only when requireSuccessfulResult is set and no terminal result arrived', async () => {
      const proc = makeProc();
      const session = makeSession(proc, { requireSuccessfulResult: true });
      sessions.set(session.agentId, session);

      setupExitHandlers(proc, session, logStream, session.agentId, 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      proc.emit('close', 0, null);
      await session.finalization;

      expect(session.resultOutcome).toBe('failed');
      expect(mocks.appendTranscriptEvent).toHaveBeenCalledWith(
        session,
        expect.objectContaining({
          type: 'result',
          subtype: 'error',
          is_error: true,
          result: 'The CLI exited without a terminal result.',
        }),
        logStream,
      );
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(session.turn, 'failed', 'provider_error');

      // When requireSuccessfulResult is set and a completed result already arrived, do NOT mark failed or emit missing-result error
      mocks.appendTranscriptEvent.mockClear();
      mocks.finishHeadlessTurn.mockClear();
      const procOk = makeProc();
      const sessionOk = makeSession(procOk, { agentId: 'req-ok', requireSuccessfulResult: true, resultOutcome: 'completed' });
      sessions.set('req-ok', sessionOk);
      setupExitHandlers(procOk, sessionOk, logStream, 'req-ok', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      procOk.emit('close', 0, null);
      await sessionOk.finalization;

      expect(sessionOk.resultOutcome).toBe('completed');
      expect(mocks.appendTranscriptEvent).not.toHaveBeenCalled();
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(sessionOk.turn, 'completed', 'provider_error');
    });

    it('classifies stopRequested, resultOutcome, turn outcome, non-zero exit, and process error outcomes accurately', async () => {
      // stopRequested -> interrupted (even if requireSuccessfulResult is true)
      const p1 = makeProc();
      const s1 = makeSession(p1, { agentId: 'a1', stopRequested: true, requireSuccessfulResult: true });
      sessions.set('a1', s1);
      setupExitHandlers(p1, s1, logStream, 'a1', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p1.emit('close', 1, null);
      await s1.finalization;
      expect(mocks.appendTranscriptEvent).not.toHaveBeenCalled();
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(s1.turn, 'interrupted', 'process_exit');

      // resultOutcome === 'interrupted' -> interrupted for both zero and non-zero exit codes
      const p2 = makeProc();
      const s2 = makeSession(p2, { agentId: 'a2', resultOutcome: 'interrupted' });
      sessions.set('a2', s2);
      setupExitHandlers(p2, s2, logStream, 'a2', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p2.emit('close', 0, null);
      await s2.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(s2.turn, 'interrupted', 'provider_error');

      const p2NonZero = makeProc();
      const s2NonZero = makeSession(p2NonZero, { agentId: 'a2-nz', resultOutcome: 'interrupted' });
      sessions.set('a2-nz', s2NonZero);
      setupExitHandlers(p2NonZero, s2NonZero, logStream, 'a2-nz', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p2NonZero.emit('close', 2, null);
      await s2NonZero.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenLastCalledWith(s2NonZero.turn, 'interrupted', 'process_exit');

      // turn.outcome === 'failed' alone -> failed; turn.outcome === 'interrupted' alone -> interrupted
      const pTurnFail = makeProc();
      const sTurnFail = makeSession(pTurnFail, { agentId: 'a-tf', turn: { agentId: 'a-tf', ended: false, outcome: 'failed' } });
      sessions.set('a-tf', sTurnFail);
      setupExitHandlers(pTurnFail, sTurnFail, logStream, 'a-tf', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pTurnFail.emit('close', 0, null);
      await sTurnFail.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(sTurnFail.turn, 'failed', 'provider_error');

      const pTurnInt = makeProc();
      const sTurnInt = makeSession(pTurnInt, { agentId: 'a-ti', turn: { agentId: 'a-ti', ended: false, outcome: 'interrupted' } });
      sessions.set('a-ti', sTurnInt);
      setupExitHandlers(pTurnInt, sTurnInt, logStream, 'a-ti', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pTurnInt.emit('close', 0, null);
      await sTurnInt.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(sTurnInt.turn, 'interrupted', 'provider_error');

      // plain non-zero exit (no error, not stopped) -> failed + process_exit
      const pNonZero = makeProc();
      const sNonZero = makeSession(pNonZero, { agentId: 'a-nz' });
      sessions.set('a-nz', sNonZero);
      setupExitHandlers(pNonZero, sNonZero, logStream, 'a-nz', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pNonZero.emit('close', 2, null);
      await sNonZero.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(sNonZero.turn, 'failed', 'process_exit');

      // process error -> failed + process_error + non-empty redacted log + error message on exit broadcast
      const p3 = makeProc();
      const redactor = new LogRedactor(['super-secret-key']);
      const s3 = makeSession(p3, { agentId: 'a3', logRedactor: redactor });
      sessions.set('a3', s3);
      setupExitHandlers(p3, s3, logStream, 'a3', 'stream-json', makeIO({ stderrChunks: ['stderr fallback'] }), vi.fn(), vi.fn(), vi.fn());
      p3.emit('error', new Error('spawn failed with super-secret-key'));
      await s3.finalization;
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(s3.turn, 'failed', 'process_error');
      const processErrCall = mocks.appLog.mock.calls.find(
        (call) => call[2] === 'Process error' && (call[3] as { meta?: { agentId?: string } })?.meta?.agentId === 'a3',
      );
      expect(processErrCall).toBeDefined();
      const loggedError = (processErrCall![3] as { meta: { error: string } }).meta.error;
      expect(loggedError).toContain('spawn failed with');
      expect(loggedError).not.toContain('super-secret-key');
      expect(mocks.broadcastAgentExit).toHaveBeenCalledWith('a3', 1, 'spawn failed with super-secret-key', undefined);

      // process error without logRedactor logs exact non-empty error message
      const p4 = makeProc();
      const s4 = makeSession(p4, { agentId: 'a4' });
      sessions.set('a4', s4);
      setupExitHandlers(p4, s4, logStream, 'a4', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p4.emit('error', new Error('plain spawn error'));
      await s4.finalization;
      expect(mocks.appLog).toHaveBeenCalledWith(
        'core:headless',
        'error',
        'Process error',
        expect.objectContaining({
          meta: expect.objectContaining({ agentId: 'a4', error: 'plain spawn error' }),
        }),
      );
    });

    it('handles Windows tree-kill exit code normalization only when all conditions hold and runs processGroup cleanup only on win32', async () => {
      // Non-win32 with processGroup and stopRequested + code 1 must NOT normalize or call killStructuredChild
      setPlatform('linux');
      const pLinux = makeProc();
      const sLinux = makeSession(pLinux, { agentId: 'lin-1', processGroup: true, stopRequested: true });
      sessions.set('lin-1', sLinux);
      setupExitHandlers(pLinux, sLinux, logStream, 'lin-1', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      pLinux.emit('close', 1, null);
      await sLinux.finalization;
      expect(mocks.killStructuredChild).not.toHaveBeenCalled();
      expect(mocks.broadcastAgentExit).toHaveBeenCalledWith('lin-1', 1, undefined, undefined);

      setPlatform('win32');

      // Stopped Windows run exiting with code 1 and no signal maps to 128 + SIGTERM; without processGroup does not call killStructuredChild
      const p1 = makeProc();
      const s1 = makeSession(p1, { agentId: 'win-1', stopRequested: true });
      sessions.set('win-1', s1);
      setupExitHandlers(p1, s1, logStream, 'win-1', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p1.emit('close', 1, null);
      await s1.finalization;
      expect(mocks.killStructuredChild).not.toHaveBeenCalled();
      expect(mocks.broadcastAgentExit).toHaveBeenCalledWith('win-1', 128 + os.constants.signals.SIGTERM, undefined, undefined);

      // Windows falsifying conditions for treeKilled: signal present, code !== 1, stopRequested false
      for (const [id, stopRequested, code, signal, expected] of [
        ['win-sig', true, 1, 'SIGKILL' as NodeJS.Signals, 1],
        ['win-code2', true, 2, null, 2],
        ['win-unstopped', false, 1, null, 1],
      ] as const) {
        const p = makeProc();
        const s = makeSession(p, { agentId: id, stopRequested });
        sessions.set(id, s);
        setupExitHandlers(p, s, logStream, id, 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
        p.emit('close', code, signal);
        await s.finalization;
        expect(mocks.broadcastAgentExit).toHaveBeenCalledWith(id, expected, undefined, undefined);
      }

      // Windows processGroup cleanup throws -> StructuredTreeCleanupError appended & classified failed
      const winErr = new WindowsTreeCleanupError('taskkill', 'timeout', undefined, { elapsedMs: 5000, attempt: 1 });
      mocks.killStructuredChild.mockRejectedValueOnce(winErr);
      const p2 = makeProc();
      const s2 = makeSession(p2, { agentId: 'win-2', processGroup: true });
      sessions.set('win-2', s2);
      setupExitHandlers(p2, s2, logStream, 'win-2', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());
      p2.emit('close', 0, null);
      await s2.finalization;

      expect(mocks.killStructuredChild).toHaveBeenCalledWith(p2, { endStdin: false, processGroup: true, force: true });
      expect(s2.resultOutcome).toBe('failed');
      expect(mocks.appendTranscriptEvent).toHaveBeenCalledWith(
        s2,
        expect.objectContaining({ type: 'result', subtype: 'error_cleanup', is_error: true }),
        logStream,
      );
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(s2.turn, 'failed', 'process_error');
      expect(mocks.broadcastAgentExit).toHaveBeenCalledWith('win-2', 1, 'Process tree cleanup is incomplete.', undefined);
    });

    it('logs tree cleanup failure once on proc error event with WindowsTreeCleanupError', async () => {
      const proc = makeProc();
      const session = makeSession(proc, { agentId: 'tree-err' });
      sessions.set('tree-err', session);
      setupExitHandlers(proc, session, logStream, 'tree-err', 'stream-json', makeIO(), vi.fn(), vi.fn(), vi.fn());

      const err = new StructuredTreeCleanupError(
        'Process tree cleanup is incomplete.',
        new WindowsTreeCleanupError('discovery', 'timeout', undefined, { elapsedMs: 10_000, attempt: 2 }),
      );
      proc.emit('error', err);
      await session.finalization;
      proc.emit('error', err);

      const treeLogs = mocks.appLog.mock.calls.filter((call) => call[2] === 'Process tree cleanup failed');
      expect(treeLogs).toHaveLength(1);
      expect(treeLogs[0][3]).toEqual({
        meta: expect.objectContaining({ agentId: 'tree-err', cleanupStep: 'discovery', cleanupOutcome: 'timeout' }),
      });
    });

    it('protects replacement session from old process close handler while still ending old redactor and killTimer (CQ-2 race)', async () => {
      vi.useFakeTimers();
      const oldProc = makeProc();
      const newProc = makeProc();
      const oldOnExit = vi.fn();
      const oldRunCleanup = vi.fn();
      const oldRedactor = new LogRedactor(['old-secret']);
      const oldEndRun = vi.spyOn(oldRedactor, 'endRun');
      const oldSession = makeSession(oldProc, {
        agentId: 'race-1',
        outputKind: 'text',
        textBuffer: 'old text',
        logRedactor: oldRedactor,
        onExitCallback: oldOnExit,
      });
      oldSession.killTimer = setTimeout(() => { throw new Error('old killTimer leaked'); }, 5000);
      const newSession = makeSession(newProc, { agentId: 'race-1' });
      sessions.set('race-1', newSession);

      setupExitHandlers(oldProc, oldSession, logStream, 'race-1', 'text', makeIO(), vi.fn(), vi.fn(), vi.fn(), oldRunCleanup);
      oldProc.emit('close', 0, null);
      await oldSession.finalization;

      expect(sessions.get('race-1')).toBe(newSession);
      expect(oldEndRun).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(oldOnExit).not.toHaveBeenCalled();
      expect(oldRunCleanup).toHaveBeenCalledOnce();
      expect(mocks.broadcastAgentExit).not.toHaveBeenCalled();
      expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
      expect(mocks.emitHookEvent).not.toHaveBeenCalled();
      expect(mocks.appendTranscriptEvent).toHaveBeenCalled();
      expect(mocks.endTranscript).toHaveBeenCalledWith(logStream, 'race-1');
      expect(mocks.finishHeadlessTurn).toHaveBeenCalledWith(oldSession.turn, 'interrupted', 'provider_error');
    });
  });
});
