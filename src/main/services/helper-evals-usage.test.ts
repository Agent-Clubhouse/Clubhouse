import { describe, expect, it } from 'vitest';
import type { HelperEvalTokenTotals, HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import { applyHelperUsage, type HelperUsageReading } from './helper-evals-usage';

const NOTHING: HelperEvalTokenTotals = {
  input: null,
  cachedInput: null,
  cacheWrite: null,
  output: null,
  reasoning: null,
};

const BASE_TIME = Date.parse('2026-12-10T10:00:00.000Z');

function makeRecord(overrides: Partial<HelperLifecycleEvalRecord['execution']> = {}): HelperLifecycleEvalRecord {
  return {
    schemaVersion: 1,
    evalId: '00000000-0000-4000-8000-000000000001',
    helperId: 'helper-1',
    parentAgentId: 'parent-1',
    projectId: 'project-1',
    crossProject: false,
    mission: { summary: 'Test', taskProfile: 'unspecified', difficulty: 'medium' },
    routing: [],
    transferredCount: 0,
    execution: {
      createdAtMs: BASE_TIME,
      firstStartedAtMs: BASE_TIME,
      disposedAtMs: BASE_TIME + 10 * 60_000,
      wallDurationMs: 10 * 60_000,
      activeRunDurationMs: 10 * 60_000,
      runCount: 1,
      wakeCount: 0,
      spawnResult: 'started',
      turns: null,
      turnsWithoutUsage: null,
      tokens: { ...NOTHING },
      tokenCoverage: 'none',
      ...overrides,
    },
    outcome: { runOutcome: 'unknown', artifacts: [] },
  };
}

function makeTurn(index: number, metaOverrides: Record<string, unknown> = {}, tsOffsetMs?: number): Record<string, unknown> {
  const ts = new Date(BASE_TIME + (tsOffsetMs ?? index * 60_000)).toISOString();
  return {
    ts,
    ns: 'core:usage',
    msg: 'Usage turn',
    meta: {
      recordId: `rec-${index}`,
      agentId: 'helper-1',
      sessionId: 'sess-1',
      turnId: `turn-${index}`,
      kind: 'turn',
      driver: 'copilot_sdk',
      provider: 'copilot-cli',
      model: 'model-a',
      source: 'summed_calls',
      scope: 'inclusive',
      completeness: 'complete',
      stopReason: 'end_turn',
      input: 100,
      cachedInput: 40,
      output: 10,
      ...metaOverrides,
    },
  };
}

function readingOf(records: readonly unknown[] | undefined, overrides: Partial<HelperUsageReading> = {}): HelperUsageReading {
  return {
    startedAtMs: BASE_TIME + 11 * 60_000,
    finishedAtMs: BASE_TIME + 11 * 60_000 + 500,
    records,
    ...overrides,
  };
}

describe('applyHelperUsage', () => {
  describe('record filtering and turn classification', () => {
    it('ignores malformed records, other agents, final totals, and cumulative lines', () => {
      const rec = makeRecord();
      const valid = makeTurn(1);
      const badRecords: unknown[] = [
        null,
        'not-an-object',
        { ts: 'not-a-date', ns: 'core:usage', msg: 'Usage turn', meta: { agentId: 'helper-1', input: 50, output: 5 } },
        { ts: new Date(BASE_TIME + 60_000).toISOString(), ns: 'other:ns', msg: 'Usage turn', meta: { agentId: 'helper-1', input: 50, output: 5 } },
        { ts: new Date(BASE_TIME + 60_000).toISOString(), ns: 'core:usage', msg: 'Usage session total', meta: { agentId: 'helper-1', input: 50, output: 5 } },
        makeTurn(2, { agentId: 'helper-2' }),
        makeTurn(3, { kind: 'final', input: 9_000, output: 900 }),
        makeTurn(4, { source: 'provider_session_cumulative', input: 9_000, output: 900 }),
        valid,
      ];
      applyHelperUsage(rec, readingOf(badRecords));
      expect(rec.execution).toMatchObject({
        turns: 1,
        turnsWithoutUsage: 0,
        tokens: { input: 100, cachedInput: 40, cacheWrite: null, output: 10, reasoning: null },
        tokenCoverage: 'complete',
        usage: { lines: 1, gaps: [] },
      });
    });

    it.each([
      ['turn end_turn', { kind: 'turn', stopReason: 'end_turn' }, true],
      ['run completed', { kind: 'run', stopReason: 'completed' }, true],
      ['run exited', { kind: 'run', stopReason: 'exited' }, true],
      ['turn error', { kind: 'turn', stopReason: 'error' }, false],
      ['turn cancelled', { kind: 'turn', stopReason: 'cancelled' }, false],
      ['turn timeout', { kind: 'turn', stopReason: 'timeout' }, false],
      ['turn max_tokens', { kind: 'turn', stopReason: 'max_tokens' }, false],
      ['turn max_turns', { kind: 'turn', stopReason: 'max_turns' }, false],
      ['turn refusal', { kind: 'turn', stopReason: 'refusal' }, false],
      ['turn completed (wrong kind)', { kind: 'turn', stopReason: 'completed' }, false],
      ['turn exited (wrong kind)', { kind: 'turn', stopReason: 'exited' }, false],
      ['run end_turn (wrong kind)', { kind: 'run', stopReason: 'end_turn' }, false],
      ['run failed', { kind: 'run', stopReason: 'failed' }, false],
      ['run interrupted', { kind: 'run', stopReason: 'interrupted' }, false],
      ['run exited_with_error', { kind: 'run', stopReason: 'exited_with_error' }, false],
    ])('classifies stopReason for %s as normal=%s', (_label, meta, normal) => {
      const rec = makeRecord();
      applyHelperUsage(rec, readingOf([makeTurn(1, meta)]));
      if (normal) {
        expect(rec.execution.tokenCoverage).toBe('complete');
        expect(rec.execution.usage?.gaps).toEqual([]);
      } else {
        expect(rec.execution.tokenCoverage).toBe('partial');
        expect(rec.execution.usage?.gaps).toEqual(['turn_incomplete']);
      }
    });

    it('marks missing stopReason as turn_outcome_unknown', () => {
      const rec = makeRecord();
      applyHelperUsage(rec, readingOf([makeTurn(1, { stopReason: undefined })]));
      expect(rec.execution.tokenCoverage).toBe('partial');
      expect(rec.execution.usage?.gaps).toEqual(['turn_outcome_unknown']);
    });
  });

  describe('lineGaps and figure completeness checks', () => {
    it('flags each figures_incomplete condition independently', () => {
      const cases: Array<[string, Record<string, unknown>]> = [
        ['completeness not complete', { completeness: 'partial', partial: false, input: 10, output: 5 }],
        ['partial === true', { completeness: 'complete', partial: true, input: 10, output: 5 }],
        ['missing input', { completeness: 'complete', partial: false, input: undefined, output: 5 }],
        ['missing output', { completeness: 'complete', partial: false, input: 10, output: undefined }],
      ];
      for (const [_name, meta] of cases) {
        const rec = makeRecord();
        applyHelperUsage(rec, readingOf([makeTurn(1, meta)]));
        expect(rec.execution.tokenCoverage).toBe('partial');
        expect(rec.execution.usage?.gaps).toEqual(['figures_incomplete']);
      }
    });

    it('does not add figures_incomplete or subagents_unknown for a turn with zero numeric figures', () => {
      const rec = makeRecord();
      applyHelperUsage(
        rec,
        readingOf([
          makeTurn(1, {
            input: '100',
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
        ]),
      );
      expect(rec.execution).toMatchObject({
        turns: 1,
        turnsWithoutUsage: 1,
        tokens: NOTHING,
        tokenCoverage: 'none',
      });
      expect(rec.execution.usage?.gaps).toEqual(['turns_without_usage']);
    });

    it('records repeats_unknown and omits lineDigests when a turn has neither recordId nor turnId', () => {
      const rec = makeRecord();
      applyHelperUsage(rec, readingOf([makeTurn(1, { recordId: '', turnId: '' })]));
      expect(rec.execution.tokenCoverage).toBe('partial');
      expect(rec.execution.usage?.gaps).toEqual(['repeats_unknown']);
      expect(rec.execution.usage?.lineDigests).toBeUndefined();
    });

    it('distinguishes not_supported from none when unsupported and supported lines mix', () => {
      const onlyUnsupported = makeRecord();
      applyHelperUsage(
        onlyUnsupported,
        readingOf([
          makeTurn(1, {
            driver: 'antigravity_acp',
            input: undefined,
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
        ]),
      );
      expect(onlyUnsupported.execution.tokenCoverage).toBe('not_supported');

      const mixed = makeRecord();
      applyHelperUsage(
        mixed,
        readingOf([
          makeTurn(1, {
            driver: 'antigravity_acp',
            input: undefined,
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
          makeTurn(2, {
            driver: 'terminal',
            coverage: 'no_session',
            input: undefined,
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
        ]),
      );
      expect(mixed.execution.tokenCoverage).toBe('none');
    });
  });

  describe('model breakdown cap (MAX_MODELS = 16)', () => {
    it('omits byModel when no turn has token figures', () => {
      const rec = makeRecord();
      applyHelperUsage(
        rec,
        readingOf([makeTurn(1, { input: undefined, cachedInput: undefined, output: undefined, completeness: 'none' })]),
      );
      expect(rec.execution.usage?.byModel).toBeUndefined();
    });

    it('keeps byModel at exactly 16 distinct models and omits it at 17', () => {
      const atCap = makeRecord();
      const sixteen = Array.from({ length: 16 }, (_, i) => makeTurn(i + 1, { model: `model-${i + 1}` }));
      applyHelperUsage(atCap, readingOf(sixteen));
      expect(atCap.execution.usage?.byModel).toHaveLength(16);

      const overCap = makeRecord();
      const seventeen = Array.from({ length: 17 }, (_, i) => makeTurn(i + 1, { model: `model-${i + 1}` }));
      applyHelperUsage(overCap, readingOf(seventeen));
      expect(overCap.execution.usage?.byModel).toBeUndefined();
      expect(overCap.execution.tokens.input).toBe(1_700);
    });
  });

  describe('turnDigest and MAX_TRACKED_LINES (1,024) boundary', () => {
    it('deduplicates repeated recordIds in lineDigests and keys recordId independently of turnId/ts', () => {
      const rec = makeRecord();
      const first = makeTurn(1, { recordId: 'same-id', turnId: 't-a' }, 60_000);
      const duplicate = makeTurn(1, { recordId: 'same-id', turnId: 't-b' }, 120_000);
      applyHelperUsage(rec, readingOf([first, duplicate]));
      expect(rec.execution.usage?.lines).toBe(1);
      expect(rec.execution.usage?.lineDigests).toHaveLength(1);

      // Re-reading with the same recordId (even with different turnId/ts) does not falsely report history_lost.
      const rec2 = makeRecord();
      applyHelperUsage(rec2, readingOf([first], { startedAtMs: BASE_TIME + 11 * 60_000, finishedAtMs: BASE_TIME + 11 * 60_000 }));
      applyHelperUsage(rec2, readingOf([duplicate], { startedAtMs: BASE_TIME + 12 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(rec2.execution.usage?.gaps).toEqual([]);
      expect(rec2.execution.usage?.lines).toBe(1);
    });

    it('falls back to turnId + meta.at (or r.ts) when recordId is absent or non-string', () => {
      const t1At = new Date(BASE_TIME + 60_000).toISOString();
      const t1AltAt = new Date(BASE_TIME + 65_000).toISOString();
      const turnWithMetaAt = makeTurn(1, { recordId: 123, turnId: 'legacy-1', at: t1At }, 120_000);
      const turnWithDifferentMetaAt = makeTurn(1, { recordId: '', turnId: 'legacy-1', at: t1AltAt }, 120_000);

      // Distinct valid ISO meta.at values produce distinct digests, so losing the first is detected.
      const rec = makeRecord();
      applyHelperUsage(rec, readingOf([turnWithMetaAt], { startedAtMs: BASE_TIME + 11 * 60_000, finishedAtMs: BASE_TIME + 11 * 60_000 }));
      expect(rec.execution.usage?.lineDigests).toHaveLength(1);
      applyHelperUsage(rec, readingOf([turnWithDifferentMetaAt], { startedAtMs: BASE_TIME + 12 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(rec.execution.usage?.gaps).toContain('history_lost');
      expect(rec.execution.turns).toBe(2);

      // Non-ISO or non-string meta.at falls back to r.ts, so matching r.ts produces the same digest.
      const nonIsoMetaAt = makeTurn(1, { recordId: undefined, turnId: 'legacy-2', at: 'not-iso' }, 60_000);
      const nonStringMetaAt = makeTurn(1, { recordId: undefined, turnId: 'legacy-2', at: 42 }, 60_000);
      const recFallback = makeRecord();
      applyHelperUsage(recFallback, readingOf([nonIsoMetaAt], { startedAtMs: BASE_TIME + 11 * 60_000, finishedAtMs: BASE_TIME + 11 * 60_000 }));
      const firstDigest = recFallback.execution.usage?.lineDigests?.[0];
      applyHelperUsage(recFallback, readingOf([nonStringMetaAt], { startedAtMs: BASE_TIME + 12 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(recFallback.execution.usage?.lineDigests).toEqual([firstDigest]);
      expect(recFallback.execution.usage?.gaps).toEqual([]);

      // Non-string turnId with no recordId is treated as having no id (and must not create a digest during loss).
      const noValidId = makeRecord();
      applyHelperUsage(noValidId, readingOf([makeTurn(1, { recordId: undefined, turnId: 999 })]));
      expect(noValidId.execution.usage?.lineDigests).toBeUndefined();
      expect(noValidId.execution.usage?.gaps).toContain('repeats_unknown');

      // When an earlier digest-tracked turn is lost, a turn with numeric turnId (not a valid id) at <= earlier.capturedAtMs
      // must have undefined digest and be excluded by the timestamp cutoff (not treated as a distinct new digest).
      const recNonString = makeRecord();
      const earlierFinished = BASE_TIME + 11 * 60_000;
      applyHelperUsage(recNonString, readingOf([makeTurn(1, {}, 5 * 60_000)], { startedAtMs: earlierFinished - 1_000, finishedAtMs: earlierFinished }));
      applyHelperUsage(
        recNonString,
        readingOf([makeTurn(2, { recordId: undefined, turnId: 999, input: 500, output: 50 }, 11 * 60_000)], {
          startedAtMs: earlierFinished + 1_000,
          finishedAtMs: earlierFinished + 2_000,
        }),
      );
      expect(recNonString.execution.turns).toBe(1);
      expect(recNonString.execution.tokens.input).toBe(100);
    });

    it('keeps lineDigests up to 1,024 turns and omits them at 1,025 turns', () => {
      const atCap = makeRecord();
      const turns1024 = Array.from({ length: 1_024 }, (_, i) => makeTurn(i + 1, {}, (i + 1) * 100));
      applyHelperUsage(atCap, readingOf(turns1024, { startedAtMs: BASE_TIME + 20 * 60_000, finishedAtMs: BASE_TIME + 20 * 60_000 }));
      expect(atCap.execution.usage?.lineDigests).toHaveLength(1_024);

      const overCap = makeRecord();
      const turns1025 = Array.from({ length: 1_025 }, (_, i) => makeTurn(i + 1, {}, (i + 1) * 100));
      applyHelperUsage(overCap, readingOf(turns1025, { startedAtMs: BASE_TIME + 20 * 60_000, finishedAtMs: BASE_TIME + 20 * 60_000 }));
      expect(overCap.execution.usage?.lineDigests).toBeUndefined();
      expect(overCap.execution.turns).toBe(1_025);
    });
  });

  describe('reading ordering, failed readings, and clock skew', () => {
    it('handles failed readings with and without an earlier capture without downgrading none or not_supported', () => {
      // First reading fails (no earlier usage): creates read_failed usage, keeps coverage 'none'.
      const fresh = makeRecord();
      applyHelperUsage(fresh, readingOf(undefined));
      expect(fresh.execution.tokenCoverage).toBe('none');
      expect(fresh.execution.usage).toEqual({
        capturedAtMs: BASE_TIME + 11 * 60_000 + 500,
        lines: 0,
        gaps: ['read_failed'],
      });

      // Earlier reading was not_supported: a failed reading keeps not_supported (not partial).
      const unsupportedRec = makeRecord();
      applyHelperUsage(
        unsupportedRec,
        readingOf([
          makeTurn(1, {
            driver: 'antigravity_acp',
            input: undefined,
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
        ]),
      );
      expect(unsupportedRec.execution.tokenCoverage).toBe('not_supported');
      applyHelperUsage(unsupportedRec, readingOf(undefined, { startedAtMs: BASE_TIME + 12 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(unsupportedRec.execution.tokenCoverage).toBe('not_supported');
      expect(unsupportedRec.execution.usage?.gaps).toContain('read_failed');
    });

    it('accepts a reading with the exact same startedAtMs and uses capturedAtMs when earlier.startedAtMs is absent', () => {
      const sameStart = makeRecord();
      const startedAtMs = BASE_TIME + 11 * 60_000;
      applyHelperUsage(sameStart, readingOf([makeTurn(1, { input: 100, output: 10 })], { startedAtMs, finishedAtMs: startedAtMs + 100 }));
      // Same startedAtMs with equal turn count (not strictly older) must still apply.
      applyHelperUsage(sameStart, readingOf([makeTurn(1, { input: 150, output: 15 })], { startedAtMs, finishedAtMs: startedAtMs + 200 }));
      expect(sameStart.execution.tokens.input).toBe(150);
      // Same startedAtMs with failed reading must also record read_failed (not be dropped as older).
      applyHelperUsage(sameStart, readingOf(undefined, { startedAtMs, finishedAtMs: startedAtMs + 300 }));
      expect(sameStart.execution.usage?.gaps).toContain('read_failed');

      // Legacy earlier usage with no startedAtMs falls back to capturedAtMs for older-reading guard.
      const legacy = makeRecord({
        turns: 1,
        turnsWithoutUsage: 0,
        tokens: { ...NOTHING, input: 100, output: 10 },
        tokenCoverage: 'complete',
        usage: { capturedAtMs: BASE_TIME + 11 * 60_000, lines: 1, gaps: [] },
      });
      // Older reading with equal line count (<= earlier.lines) is ignored.
      applyHelperUsage(legacy, readingOf([makeTurn(1, { input: 50, output: 5 })], { startedAtMs: BASE_TIME + 10 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(legacy.execution.tokens.input).toBe(100);

      // Older reading that saw MORE turns (> earlier.lines) is accepted.
      applyHelperUsage(legacy, readingOf([makeTurn(1), makeTurn(2)], { startedAtMs: BASE_TIME + 10 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(legacy.execution.turns).toBe(2);
      expect(legacy.execution.tokens.input).toBe(200);
    });

    it('never sets capturedAtMs earlier than a counted turn when the clock was set back', () => {
      const rec = makeRecord();
      const turnTimeMs = BASE_TIME + 15 * 60_000;
      applyHelperUsage(
        rec,
        readingOf([makeTurn(1, {}, 15 * 60_000)], {
          startedAtMs: BASE_TIME + 11 * 60_000,
          finishedAtMs: BASE_TIME + 11 * 60_000 + 500,
        }),
      );
      expect(rec.execution.usage?.capturedAtMs).toBe(turnTimeMs);
    });
  });

  describe('history loss carry-over and fallback paths', () => {
    it('falls back to timestamp/count loss detection when earlier.lineDigests is absent and respects exact boundaries', () => {
      const earlierCapturedAtMs = BASE_TIME + 11 * 60_000;
      const rec = makeRecord({
        turns: 2,
        turnsWithoutUsage: 0,
        tokens: { ...NOTHING, input: 200, cachedInput: 80, output: 20 },
        tokenCoverage: 'complete',
        usage: {
          capturedAtMs: earlierCapturedAtMs,
          startedAtMs: earlierCapturedAtMs - 1_000,
          lines: 2,
          gaps: [],
          // No lineDigests, no byModel (exercises carriedLines fallback to [{ tokens }])
        },
      });

      // Exact boundary: both turns at or before earlierCapturedAtMs (one at exact equality) -> NOT lost.
      const atExactBoundary = makeTurn(2, {}, 11 * 60_000);
      applyHelperUsage(
        rec,
        readingOf([makeTurn(1, {}, 5 * 60_000), atExactBoundary], {
          startedAtMs: earlierCapturedAtMs + 1_000,
          finishedAtMs: earlierCapturedAtMs + 2_000,
        }),
      );
      expect(rec.execution.usage?.gaps).toEqual([]);
      expect(rec.execution.turns).toBe(2);

      // Now remove lineDigests again and lose turn 1: turn at exact earlierCapturedAtMs is NOT double-counted,
      // while a strictly newer turn IS added to the carried totals (without byModel).
      rec.execution.usage = {
        capturedAtMs: earlierCapturedAtMs,
        startedAtMs: earlierCapturedAtMs - 1_000,
        lines: 2,
        gaps: [],
      };
      const strictlyNewer = makeTurn(3, { input: 50, cachedInput: 0, output: 5 }, 11 * 60_000 + 1);
      applyHelperUsage(
        rec,
        readingOf([atExactBoundary, strictlyNewer], {
          startedAtMs: earlierCapturedAtMs + 5_000,
          finishedAtMs: earlierCapturedAtMs + 6_000,
        }),
      );
      expect(rec.execution.usage?.gaps).toEqual(['history_lost']);
      expect(rec.execution.usage?.lineDigests).toBeUndefined();
      expect(rec.execution.turns).toBe(3);
      expect(rec.execution.tokens).toMatchObject({ input: 250, cachedInput: 80, output: 25 });
    });

    it('uses timestamp cutoff for unidentifiable turns during digest-based history loss', () => {
      const rec = makeRecord();
      const earlierFinished = BASE_TIME + 11 * 60_000;
      applyHelperUsage(
        rec,
        readingOf([makeTurn(1, {}, 5 * 60_000)], {
          startedAtMs: earlierFinished - 1_000,
          finishedAtMs: earlierFinished,
        }),
      );
      expect(rec.execution.usage?.lineDigests).toHaveLength(1);

      // Turn 1 is lost; remaining turns have no id: one at exact earlierFinished (excluded), one strictly newer (included).
      const idlessAtBoundary = makeTurn(2, { recordId: undefined, turnId: undefined, input: 999, output: 99 }, 11 * 60_000);
      const idlessAfter = makeTurn(3, { recordId: undefined, turnId: undefined, input: 25, cachedInput: 0, output: 5 }, 11 * 60_000 + 1);
      applyHelperUsage(
        rec,
        readingOf([idlessAtBoundary, idlessAfter], {
          startedAtMs: earlierFinished + 2_000,
          finishedAtMs: earlierFinished + 3_000,
        }),
      );
      expect(rec.execution.turns).toBe(2);
      expect(rec.execution.tokens).toMatchObject({ input: 125, cachedInput: 40, output: 15 });
      expect(rec.execution.usage?.gaps).toContain('history_lost');
      expect(rec.execution.usage?.gaps).toContain('repeats_unknown');
      expect(rec.execution.usage?.lineDigests).toBeUndefined();
    });

    it('carries forward persistent earlier gaps, turnsWithoutUsage, and non-not_supported coverage across history loss', () => {
      const rec = makeRecord();
      // First reading: one turn without usage, plus persistent and transient gaps.
      applyHelperUsage(
        rec,
        readingOf(
          [
            makeTurn(1, {
              driver: 'terminal',
              coverage: 'no_session',
              input: undefined,
              cachedInput: undefined,
              output: undefined,
              completeness: 'none',
              scope: 'unscoped',
            }),
          ],
          {
            startedAtMs: BASE_TIME + 11 * 60_000,
            finishedAtMs: BASE_TIME + 11 * 60_000,
            gaps: ['damaged_day', 'read_failed'],
          },
        ),
      );
      expect(rec.execution).toMatchObject({ turns: 1, turnsWithoutUsage: 1, tokenCoverage: 'none' });

      // Second reading loses turn 1 and adds an antigravity_acp turn (also without usage).
      // Persistent 'damaged_day' is carried over, transient 'read_failed' is dropped,
      // turnsWithoutUsage sums 1 + 1 = 2, and coverage stays 'none' (not upgraded to 'not_supported').
      applyHelperUsage(
        rec,
        readingOf(
          [
            makeTurn(2, {
              driver: 'antigravity_acp',
              input: undefined,
              cachedInput: undefined,
              output: undefined,
              completeness: 'none',
              scope: 'unscoped',
            }, 12 * 60_000),
          ],
          {
            startedAtMs: BASE_TIME + 13 * 60_000,
            finishedAtMs: BASE_TIME + 13 * 60_000,
          },
        ),
      );
      expect(rec.execution).toMatchObject({
        turns: 2,
        turnsWithoutUsage: 2,
        tokenCoverage: 'none',
      });
      expect(rec.execution.usage?.gaps).toContain('history_lost');
      expect(rec.execution.usage?.gaps).toContain('damaged_day');
      expect(rec.execution.usage?.gaps).not.toContain('read_failed');

      // Non-loss re-read of a turn without usage must NOT double-count turnsWithoutUsage.
      const repeatedWithoutUsage = makeRecord();
      const emptyTurn = makeTurn(1, {
        driver: 'terminal',
        coverage: 'no_session',
        input: undefined,
        cachedInput: undefined,
        output: undefined,
        completeness: 'none',
        scope: 'unscoped',
      });
      applyHelperUsage(repeatedWithoutUsage, readingOf([emptyTurn], { startedAtMs: BASE_TIME + 11 * 60_000, finishedAtMs: BASE_TIME + 11 * 60_000 }));
      applyHelperUsage(repeatedWithoutUsage, readingOf([emptyTurn], { startedAtMs: BASE_TIME + 12 * 60_000, finishedAtMs: BASE_TIME + 12 * 60_000 }));
      expect(repeatedWithoutUsage.execution.turnsWithoutUsage).toBe(1);

      // Digest-based history loss preserves and merges earlierDigests with newly seen turn digests.
      const mergedDigestsRec = makeRecord();
      applyHelperUsage(mergedDigestsRec, readingOf([makeTurn(1, {}, 5 * 60_000)], { startedAtMs: BASE_TIME + 11 * 60_000, finishedAtMs: BASE_TIME + 11 * 60_000 }));
      const initialDigest = mergedDigestsRec.execution.usage?.lineDigests?.[0];
      expect(initialDigest).toBeDefined();
      applyHelperUsage(mergedDigestsRec, readingOf([makeTurn(2, {}, 12 * 60_000)], { startedAtMs: BASE_TIME + 13 * 60_000, finishedAtMs: BASE_TIME + 13 * 60_000 }));
      expect(mergedDigestsRec.execution.usage?.lineDigests).toHaveLength(2);
      expect(mergedDigestsRec.execution.usage?.lineDigests?.[0]).toBe(initialDigest);

      // When earlier record had turnsWithoutUsage: null alongside numeric turns (legacy shape), carry-over defaults null to 0.
      const legacyNull = makeRecord({
        turns: 1,
        turnsWithoutUsage: null,
        tokens: { ...NOTHING, input: 10, output: 2 },
        tokenCoverage: 'partial',
        usage: {
          capturedAtMs: BASE_TIME + 11 * 60_000,
          startedAtMs: BASE_TIME + 11 * 60_000,
          lines: 1,
          lineDigests: ['missing-digest'],
          gaps: [],
        },
      });
      applyHelperUsage(
        legacyNull,
        readingOf([makeTurn(2, {}, 12 * 60_000)], {
          startedAtMs: BASE_TIME + 13 * 60_000,
          finishedAtMs: BASE_TIME + 13 * 60_000,
        }),
      );
      expect(legacyNull.execution.turnsWithoutUsage).toBe(0);

      // When earlier WAS not_supported and new turn after loss is also not_supported, coverage remains not_supported.
      const stillUnsupported = makeRecord();
      applyHelperUsage(
        stillUnsupported,
        readingOf([
          makeTurn(1, {
            driver: 'antigravity_acp',
            input: undefined,
            cachedInput: undefined,
            output: undefined,
            completeness: 'none',
            scope: 'unscoped',
          }),
        ]),
      );
      expect(stillUnsupported.execution.tokenCoverage).toBe('not_supported');
      applyHelperUsage(
        stillUnsupported,
        readingOf(
          [
            makeTurn(2, {
              driver: 'antigravity_acp',
              input: undefined,
              cachedInput: undefined,
              output: undefined,
              completeness: 'none',
              scope: 'unscoped',
            }, 12 * 60_000),
          ],
          { startedAtMs: BASE_TIME + 13 * 60_000, finishedAtMs: BASE_TIME + 13 * 60_000 },
        ),
      );
      expect(stillUnsupported.execution.tokenCoverage).toBe('not_supported');
    });
  });
});
