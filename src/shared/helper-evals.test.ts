import { describe, expect, it } from 'vitest';
import {
  HELPER_ARTIFACT_KINDS,
  HELPER_CLOSEOUT_MAX_ARTIFACTS,
  HELPER_CLOSEOUT_MAX_BYTES,
  HELPER_CLOSEOUT_MAX_ITEM_CHARS,
  HELPER_CLOSEOUT_MAX_LIST_ITEMS,
  HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS,
  HELPER_CLOSEOUT_MAX_SUMMARY_CHARS,
  HELPER_EVAL_SCHEMA_VERSION,
  HELPER_USAGE_GAPS,
  HELPER_VERDICTS,
  type HelperCloseoutInput,
  type HelperCloseoutWriteResult,
  type HelperEvalIndexEntry,
  type HelperEvalTokenTotals,
  type HelperLifecycleEvalRecord,
  type HelperRoutingSnapshot,
  type HelperUsageCapture,
} from './helper-evals';

describe('helper-evals schema constants and bounds', () => {
  it('pins schema version and closeout ceilings to exact contract values', () => {
    expect(HELPER_EVAL_SCHEMA_VERSION).toBe(1);
    expect(HELPER_CLOSEOUT_MAX_BYTES).toBe(16 * 1024);
    expect(HELPER_CLOSEOUT_MAX_SUMMARY_CHARS).toBe(2_000);
    expect(HELPER_CLOSEOUT_MAX_ARTIFACTS).toBe(20);
    expect(HELPER_CLOSEOUT_MAX_LIST_ITEMS).toBe(10);
    expect(HELPER_CLOSEOUT_MAX_ITEM_CHARS).toBe(400);
    expect(HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS).toBe(1_000);
  });

  it('keeps closeout UTF-8 byte ceiling strictly larger than maximum bounded ASCII summary and list content', () => {
    const encoder = new TextEncoder();
    const asciiSummary = 'a'.repeat(HELPER_CLOSEOUT_MAX_SUMMARY_CHARS);
    const asciiListItems = Array.from(
      { length: 2 * HELPER_CLOSEOUT_MAX_LIST_ITEMS },
      () => 'b'.repeat(HELPER_CLOSEOUT_MAX_ITEM_CHARS),
    ).join('\n');
    const encodedBytes = encoder.encode(`${asciiSummary}\n${asciiListItems}`).byteLength;
    expect(HELPER_CLOSEOUT_MAX_BYTES).toBeGreaterThan(encodedBytes);
  });

  it('exposes exact closed allowlists with unique entries', () => {
    expect(HELPER_ARTIFACT_KINDS).toEqual(['pr', 'commit', 'branch', 'issue', 'artifact']);
    expect(new Set(HELPER_ARTIFACT_KINDS).size).toBe(HELPER_ARTIFACT_KINDS.length);

    expect(HELPER_VERDICTS).toEqual(['accepted', 'accepted_with_changes', 'rejected']);
    expect(new Set(HELPER_VERDICTS).size).toBe(HELPER_VERDICTS.length);

    expect(HELPER_USAGE_GAPS).toEqual([
      'no_store',
      'not_recorded',
      'damaged_day',
      'read_failed',
      'history_lost',
      'not_disposed',
      'run_missing',
      'no_turns',
      'turns_without_usage',
      'figures_incomplete',
      'subagents_excluded',
      'subagents_unknown',
      'repeats_unknown',
      'turn_cut_off',
      'turn_incomplete',
      'turn_outcome_unknown',
    ]);
    expect(new Set(HELPER_USAGE_GAPS).size).toBe(HELPER_USAGE_GAPS.length);
  });

  it('supports well-typed lifecycle eval records, closeout payloads and index entries', () => {
    const tokens = {
      input: 1200,
      cachedInput: 300,
      cacheWrite: null,
      output: 450,
      reasoning: 100,
    } satisfies HelperEvalTokenTotals;

    const usage = {
      capturedAtMs: 1_700_000_000_000,
      startedAtMs: 1_699_999_999_000,
      lines: 4,
      lineDigests: ['d1'],
      gaps: ['subagents_excluded'],
      byModel: [{ provider: 'claude-code', model: 'sonnet', tokens }],
    } satisfies HelperUsageCapture;

    const routing = {
      decisionId: 'dec-1',
      atMs: 1_700_000_000_000,
      event: 'start',
      mode: 'auto',
      policyVersion: 5,
      requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium', taskProfile: 'implementation' },
      resolved: { provider: 'claude-code', model: 'sonnet', effort: 'medium', difficulty: 'medium' },
      pacingUrgency: 'none',
    } satisfies HelperRoutingSnapshot;

    const record = {
      schemaVersion: HELPER_EVAL_SCHEMA_VERSION,
      evalId: 'eval-1',
      helperId: 'helper-1',
      parentAgentId: 'parent-1',
      projectId: 'proj-1',
      crossProject: false,
      mission: { summary: 'Add tests', taskProfile: 'implementation', difficulty: 'medium' },
      routing: [routing],
      transferredCount: 0,
      execution: {
        createdAtMs: 1_700_000_000_000,
        firstStartedAtMs: 1_700_000_001_000,
        disposedAtMs: 1_700_000_010_000,
        wallDurationMs: 10_000,
        activeRunDurationMs: 8_000,
        runCount: 1,
        wakeCount: 0,
        spawnResult: 'started',
        turns: 3,
        turnsWithoutUsage: 0,
        tokens,
        tokenCoverage: 'complete',
        usage,
      },
      outcome: {
        runOutcome: 'completed',
        artifacts: [{ kind: 'commit', ref: 'deadbeef' }],
        verdict: 'accepted',
        verdictWakeCount: 0,
        reviewRounds: 1,
        reviewRoundsFromParent: true,
        reviewRoundsWakeCount: 0,
      },
    } satisfies HelperLifecycleEvalRecord;

    const closeoutInput = {
      summary: 'Completed task',
      artifacts: [{ kind: 'branch', ref: 'helper/standby' }],
      learnings: ['Keep assertions sharp'],
      gotchas: ['Watch platform differences'],
      reviewFeedback: { rounds: 1, notes: ['Looks good'] },
    } satisfies HelperCloseoutInput;

    const closeoutResult = {
      evalId: record.evalId,
      helperId: record.helperId,
      file: `${record.evalId}.md`,
      writtenAtMs: 1_700_000_009_000,
      bytes: 256,
      redactionCount: 0,
      artifactCount: 1,
      reviewRounds: 1,
    } satisfies HelperCloseoutWriteResult;

    const indexEntry = {
      evalId: record.evalId,
      segment: '2026-12',
      status: 'completed',
    } satisfies HelperEvalIndexEntry;

    expect(record.schemaVersion).toBe(1);
    expect(closeoutInput.artifacts).toHaveLength(1);
    expect(closeoutResult.file).toBe('eval-1.md');
    expect(indexEntry.status).toBe('completed');
  });
});
