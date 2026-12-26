import type { ChildProcess } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogRedactor } from '../../shared/log-redaction';
import type { HeadlessTurn } from './app-event-bus';
import { HeadlessUsageAccumulator } from './headless-usage';
import { JsonlParser, type StreamJsonEvent } from './jsonl-parser';
import type { QuickAgentRun } from './quick-agent-events';

const mocks = vi.hoisted(() => ({
  appLog: vi.fn(),
  startHeadlessTurn: vi.fn(),
  knownQuickAgents: vi.fn(),
}));

vi.mock('./log-service', () => ({
  appLog: mocks.appLog,
}));
vi.mock('./app-event-bus', () => ({
  startHeadlessTurn: mocks.startHeadlessTurn,
}));
vi.mock('./quick-agent-events', () => ({
  knownQuickAgents: mocks.knownQuickAgents,
}));

import {
  canEmitSessionHooks,
  cleanupHeadlessSession,
  closingTranscriptByAgent,
  closingTranscripts,
  createSessionRecord,
  hasExited,
  hasPid,
  isHeadless,
  LIVE_REPORT_QUIET_MS,
  runFinalizationStep,
  sessions,
} from './headless-session';

function makeProc(
  overrides: { pid?: number; exitCode?: number | null; signalCode?: NodeJS.Signals | null | undefined } = {},
): ChildProcess {
  return {
    pid: 'pid' in overrides ? overrides.pid : 4321,
    exitCode: 'exitCode' in overrides ? overrides.exitCode : null,
    signalCode: 'signalCode' in overrides ? overrides.signalCode : null,
  } as unknown as ChildProcess;
}

function makeTurn(agentId: string): HeadlessTurn {
  return { agentId, ended: false };
}

describe('headless-session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessions.clear();
    closingTranscripts.clear();
    closingTranscriptByAgent.clear();
    mocks.startHeadlessTurn.mockImplementation((id: string) => makeTurn(id));
    mocks.knownQuickAgents.mockReturnValue(new Map<string, QuickAgentRun>());
  });

  afterEach(() => {
    sessions.clear();
    closingTranscripts.clear();
    closingTranscriptByAgent.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('exports LIVE_REPORT_QUIET_MS as 60_000 and module-level tracking collections', () => {
    expect(LIVE_REPORT_QUIET_MS).toBe(60_000);
    expect(sessions).toBeInstanceOf(Map);
    expect(closingTranscripts).toBeInstanceOf(Set);
    expect(closingTranscriptByAgent).toBeInstanceOf(Map);

    const pending = Promise.resolve();
    closingTranscripts.add(pending);
    closingTranscriptByAgent.set('agent-1', pending);
    expect(closingTranscripts.has(pending)).toBe(true);
    expect(closingTranscriptByAgent.get('agent-1')).toBe(pending);
  });

  describe('runFinalizationStep', () => {
    it('executes action synchronously without logging when it succeeds', () => {
      const action = vi.fn();
      runFinalizationStep('agent-1', 'flush-transcript', action);

      expect(action).toHaveBeenCalledTimes(1);
      expect(mocks.appLog).not.toHaveBeenCalled();
    });

    it('isolates Error throws and logs error message with agentId and step', () => {
      runFinalizationStep('agent-1', 'emit-exit', () => {
        throw new Error('disk full');
      });

      expect(mocks.appLog).toHaveBeenCalledWith('core:headless', 'error', 'Headless finalization step failed', {
        meta: { agentId: 'agent-1', step: 'emit-exit', error: 'disk full' },
      });
    });

    it('isolates non-Error throws and converts non-string values via String(error)', () => {
      runFinalizationStep('agent-2', 'notify', () => {
        throw 42;
      });

      expect(mocks.appLog).toHaveBeenCalledWith('core:headless', 'error', 'Headless finalization step failed', {
        meta: { agentId: 'agent-2', step: 'notify', error: '42' },
      });
    });
  });

  describe('canEmitSessionHooks', () => {
    it('returns true only for the exact registered session instance, even when a replacement shares the same pid', () => {
      const first = createSessionRecord('agent-1', makeProc({ pid: 4321 }), 'stream-json', '/tmp/a.jsonl');
      const replacement = createSessionRecord('agent-1', makeProc({ pid: 4321 }), 'stream-json', '/tmp/b.jsonl');

      expect(canEmitSessionHooks(first)).toBe(false);

      sessions.set('agent-1', first);
      expect(canEmitSessionHooks(first)).toBe(true);
      expect(canEmitSessionHooks(replacement)).toBe(false);

      sessions.set('agent-1', replacement);
      expect(canEmitSessionHooks(first)).toBe(false);
      expect(canEmitSessionHooks(replacement)).toBe(true);
    });
  });

  describe('cleanupHeadlessSession', () => {
    it('clears killTimer, ends logRedactor run, removes only target session, preserves closing transcript trackers, and is idempotent', () => {
      vi.useFakeTimers();
      const timerFired = vi.fn();
      const siblingTimerFired = vi.fn();
      const endRun = vi.fn();
      const session = createSessionRecord('agent-1', makeProc(), 'stream-json', '/tmp/t.jsonl');
      session.killTimer = setTimeout(timerFired, 5_000) as unknown as ReturnType<typeof setTimeout>;
      session.logRedactor = { endRun } as unknown as LogRedactor;
      sessions.set('agent-1', session);

      const sibling = createSessionRecord('agent-2', makeProc({ pid: 8888 }), 'text', '/tmp/s.log');
      sibling.killTimer = setTimeout(siblingTimerFired, 5_000) as unknown as ReturnType<typeof setTimeout>;
      sessions.set('agent-2', sibling);

      const targetPending = Promise.resolve();
      const siblingPending = Promise.resolve();
      closingTranscripts.add(targetPending);
      closingTranscripts.add(siblingPending);
      closingTranscriptByAgent.set('agent-1', targetPending);
      closingTranscriptByAgent.set('agent-2', siblingPending);

      cleanupHeadlessSession('agent-1');

      expect(sessions.has('agent-1')).toBe(false);
      expect(sessions.get('agent-2')).toBe(sibling);
      expect(closingTranscripts.has(targetPending)).toBe(true);
      expect(closingTranscripts.has(siblingPending)).toBe(true);
      expect(closingTranscriptByAgent.get('agent-1')).toBe(targetPending);
      expect(closingTranscriptByAgent.get('agent-2')).toBe(siblingPending);
      expect(endRun).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(10_000);
      expect(timerFired).not.toHaveBeenCalled();
      expect(siblingTimerFired).toHaveBeenCalledTimes(1);

      // Second call is a safe no-op
      cleanupHeadlessSession('agent-1');
      expect(endRun).toHaveBeenCalledTimes(1);
    });

    it('ends logRedactor even when killTimer is absent, and handles bare sessions and unknown agentIds', () => {
      const endRunNoTimer = vi.fn();
      const redactedNoTimer = createSessionRecord('agent-redacted', makeProc(), 'stream-json', '/tmp/r.jsonl');
      redactedNoTimer.logRedactor = { endRun: endRunNoTimer } as unknown as LogRedactor;
      sessions.set('agent-redacted', redactedNoTimer);

      cleanupHeadlessSession('agent-redacted');
      expect(endRunNoTimer).toHaveBeenCalledTimes(1);
      expect(sessions.has('agent-redacted')).toBe(false);

      const bare = createSessionRecord('agent-bare', makeProc(), 'text', '/tmp/bare.log');
      sessions.set('agent-bare', bare);

      expect(() => cleanupHeadlessSession('agent-bare')).not.toThrow();
      expect(sessions.has('agent-bare')).toBe(false);
      expect(() => cleanupHeadlessSession('nonexistent')).not.toThrow();
    });
  });

  describe('hasExited', () => {
    it('returns false when exitCode is null and signalCode is null or undefined', () => {
      expect(hasExited(makeProc({ exitCode: null, signalCode: null }))).toBe(false);
      expect(hasExited(makeProc({ exitCode: null, signalCode: undefined }))).toBe(false);
    });

    it('returns true for exitCode 0 and non-zero exit codes', () => {
      expect(hasExited(makeProc({ exitCode: 0, signalCode: null }))).toBe(true);
      expect(hasExited(makeProc({ exitCode: 1, signalCode: null }))).toBe(true);
    });

    it('returns true when signalCode is set', () => {
      expect(hasExited(makeProc({ exitCode: null, signalCode: 'SIGTERM' }))).toBe(true);
    });
  });

  describe('isHeadless and hasPid', () => {
    it('tracks presence in sessions and process pid availability including pid 0', () => {
      expect(isHeadless('agent-1')).toBe(false);
      expect(hasPid('agent-1')).toBe(false);

      const withPid = createSessionRecord('agent-1', makeProc({ pid: 777 }), 'text', '/tmp/a.log');
      sessions.set('agent-1', withPid);
      expect(isHeadless('agent-1')).toBe(true);
      expect(hasPid('agent-1')).toBe(true);

      const withZeroPid = createSessionRecord('agent-zero', makeProc({ pid: 0 }), 'text', '/tmp/z.log');
      sessions.set('agent-zero', withZeroPid);
      expect(hasPid('agent-zero')).toBe(true);

      const withoutPid = createSessionRecord('agent-2', makeProc({ pid: undefined }), 'text', '/tmp/b.log');
      sessions.set('agent-2', withoutPid);
      expect(isHeadless('agent-2')).toBe(true);
      expect(hasPid('agent-2')).toBe(false);
    });
  });

  describe('createSessionRecord', () => {
    it('initializes stream-json session with JsonlParser, normalizer, and default lookups without registering in sessions', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      const proc = makeProc({ pid: 1234 });
      const onExit = vi.fn();
      const normalizer = (raw: StreamJsonEvent) => [raw];
      const createNormalizer = vi.fn(() => normalizer);
      const quickRun: QuickAgentRun = {
        agentId: 'agent-1',
        name: 'quick-1',
        projectPath: '/proj',
        owner: { kind: 'user' },
        startedAt: 1000,
        chain: [],
      };
      mocks.knownQuickAgents.mockReturnValue(new Map([['agent-1', quickRun]]));

      const record = createSessionRecord('agent-1', proc, 'stream-json', '/tmp/t.jsonl', onExit, createNormalizer);

      expect(sessions.has('agent-1')).toBe(false);
      expect(mocks.startHeadlessTurn).toHaveBeenCalledWith('agent-1');
      expect(mocks.knownQuickAgents).toHaveBeenCalledTimes(1);
      expect(createNormalizer).toHaveBeenCalledTimes(1);
      expect(record.process).toBe(proc);
      expect(record.agentId).toBe('agent-1');
      expect(record.outputKind).toBe('stream-json');
      expect(record.parser).toBeInstanceOf(JsonlParser);
      expect(record.normalizeEvent).toBe(normalizer);
      expect(record.transcript).toEqual([]);
      expect(record.transcriptLines).toEqual([]);
      expect(record.transcriptEventSizes).toEqual([]);
      expect(record.transcriptBytes).toBe(0);
      expect(record.transcriptEvicted).toBe(false);
      expect(record.totalTranscriptEvents).toBe(0);
      expect(record.totalTranscriptBytesWritten).toBe(0);
      expect(record.transcriptPath).toBe('/tmp/t.jsonl');
      expect(record.startedAt).toBe(new Date('2026-06-01T12:00:00.000Z').getTime());
      expect(record.turn).toEqual({ agentId: 'agent-1', ended: false });
      expect(record.quickRun).toBe(quickRun);
      expect(record.onExitCallback).toBe(onExit);
      expect(record.rawEventTypes).toBeInstanceOf(Map);
      expect(record.rawEventTypes.size).toBe(0);
      expect(record.nextLiveReportMs).toBe(LIVE_REPORT_QUIET_MS);
      expect(record.usage).toBeInstanceOf(HeadlessUsageAccumulator);
    });

    it('sets parser and normalizeEvent to null for text output and respects explicit turn and quickRun', () => {
      const explicitTurn = makeTurn('agent-text');
      const explicitQuickRun: QuickAgentRun = {
        agentId: 'agent-text',
        name: 'explicit-quick',
        projectPath: '/proj',
        owner: { kind: 'user' },
        startedAt: 500,
        chain: [],
      };
      const record = createSessionRecord(
        'agent-text',
        makeProc(),
        'text',
        '/tmp/plain.log',
        undefined,
        undefined,
        explicitTurn,
        explicitQuickRun,
      );

      expect(record.parser).toBeNull();
      expect(record.normalizeEvent).toBeNull();
      expect(record.turn).toBe(explicitTurn);
      expect(record.quickRun).toBe(explicitQuickRun);
      expect(mocks.startHeadlessTurn).not.toHaveBeenCalled();
      expect(mocks.knownQuickAgents).not.toHaveBeenCalled();
    });
  });
});
