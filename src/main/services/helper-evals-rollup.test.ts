import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperEvalTokenTotals, HelperLaterFixes, HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';
import {
  blindHelperEvalRollup,
  buildBlindedHelperEvalPacket,
  buildHelperEvalRollup,
  getHelperEvalRollup,
} from './helper-evals-rollup';
import { HelperEvalsStore } from './helper-evals-store';
import { getScribeCalibrationSummary, ScribeBlindingSession } from './scribe/scribe-synthesis';
import type { ScribeStore } from './scribe/scribe-store';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

function makeRecord(overrides: Partial<HelperLifecycleEvalRecord> & {
  helperId: string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  mappingRevision?: string;
}): HelperLifecycleEvalRecord {
  const provider = overrides.provider !== undefined ? overrides.provider : 'codex-cli';
  const model = overrides.model !== undefined ? overrides.model : 'gpt-5.4';
  const effort = overrides.effort !== undefined ? overrides.effort : 'high';
  const mappingRevision = overrides.mappingRevision ?? 'map-2';
  return {
    schemaVersion: 1,
    evalId: overrides.evalId ?? '11111111-1111-4111-8111-111111111111',
    helperId: overrides.helperId,
    parentAgentId: overrides.parentAgentId ?? 'orch-1',
    projectId: overrides.projectId !== undefined ? overrides.projectId : 'proj-1',
    crossProject: overrides.crossProject ?? false,
    mission: overrides.mission ?? {
      summary: 'Implement feature safely',
      taskProfile: 'implementation',
      difficulty: 'medium',
    },
    routing: overrides.routing ?? [{
      decisionId: `dec-${overrides.helperId}`,
      atMs: NOW,
      event: 'start',
      mode: 'auto',
      policyVersion: 9,
      mappingRevision,
      requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium', taskProfile: 'implementation' },
      resolved: { provider, model, effort, difficulty: 'medium' },
    }],
    transferredCount: overrides.transferredCount ?? 0,
    execution: overrides.execution ?? {
      createdAtMs: NOW,
      firstStartedAtMs: NOW + 1_000,
      disposedAtMs: NOW + 60_000,
      wallDurationMs: 60_000,
      activeRunDurationMs: 40_000,
      runCount: 1,
      wakeCount: 0,
      spawnResult: 'started',
      turns: 4,
      turnsWithoutUsage: 0,
      tokens: { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null },
      tokenCoverage: 'none',
    },
    outcome: overrides.outcome ?? {
      runOutcome: 'completed',
      handoff: { how: 'pushed', atMs: NOW + 55_000, note: 'Pushed PR' },
      dispose: {
        status: 'disposed',
        atMs: NOW + 60_000,
        forced: false,
        checks: { dirty: 0, unpushed: 0, unmerged: 0, hadCheckError: false },
      },
      artifacts: [],
    },
  };
}

function makeDecision(provider: string, model: string, effort: string): HelperDecisionRecord {
  return {
    decisionId: `dec-${provider}-${model}`,
    decidedAtMs: NOW,
    policyVersion: 9,
    mode: 'auto',
    outcome: 'chosen',
    taskProfile: 'implementation',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider, model, effort, difficulty: 'medium' },
    mappingRevision: 'map-4',
    settings: { autoEnabled: true, enabledProviders: 2 },
    candidates: [{ provider, eligible: true, chosen: true, load: { live: 0, reserved: 0 } }],
  };
}

describe('deterministic zero-token helper eval rollup (#5937 Phase 3)', () => {
  it('groups by (taskProfile, difficulty, provider, model, effort, mappingRevision) and preserves honest null/not_supported token coverage', () => {
    const records: HelperLifecycleEvalRecord[] = [
      // Group 1: codex-cli / gpt-5.4 / high / map-2 (2 records: 1 clean landing, 1 forced disposal; partial/none tokens)
      makeRecord({
        helperId: 'h1',
        execution: {
          createdAtMs: NOW,
          firstStartedAtMs: NOW,
          disposedAtMs: NOW + 30_000,
          wallDurationMs: 30_000,
          activeRunDurationMs: 20_000,
          runCount: 1,
          wakeCount: 0,
          spawnResult: 'started',
          turns: 4,
          turnsWithoutUsage: 0,
          tokens: { input: 1_000, cachedInput: null, cacheWrite: null, output: 500, reasoning: null },
          tokenCoverage: 'complete',
          quotaBurnBp: { weekly: 120, fiveHour: 40, attribution: 'interval_isolated' },
        },
        outcome: {
          runOutcome: 'completed',
          handoff: { how: 'pushed', atMs: NOW + 28_000, note: 'PR ready' },
          dispose: { status: 'disposed', atMs: NOW + 30_000, forced: false, checks: { dirty: 0, unpushed: 0, unmerged: 0, hadCheckError: false } },
          artifacts: [],
          reviewRounds: 1,
          closeout: { present: true, writtenAtMs: NOW + 25_000, bytes: 420, redactionCount: 0, file: '11111111-1111-4111-8111-111111111111.md' },
        },
      }),
      makeRecord({
        helperId: 'h2',
        execution: {
          createdAtMs: NOW + 1_000,
          firstStartedAtMs: NOW + 1_000,
          disposedAtMs: NOW + 91_000,
          wallDurationMs: 90_000,
          activeRunDurationMs: 60_000,
          runCount: 2,
          wakeCount: 1,
          spawnResult: 'started',
          turns: 8,
          turnsWithoutUsage: 8,
          tokens: { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null },
          tokenCoverage: 'none',
          quotaBurnBp: { weekly: 200, fiveHour: 80, attribution: 'interval_isolated' },
        },
        outcome: {
          runOutcome: 'disposed',
          dispose: { status: 'forced', atMs: NOW + 91_000, forced: true, checks: { dirty: 2, unpushed: 1, unmerged: null, hadCheckError: false } },
          artifacts: [],
          reviewRounds: 3,
        },
      }),
      // Group 2: claude-code / claude-sonnet-4-6 / medium / map-2 (all tokens not_supported -> MUST stay null, NEVER 0!)
      makeRecord({
        helperId: 'h3',
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        mission: { summary: 'Review diff', taskProfile: 'review', difficulty: 'hard' },
        execution: {
          createdAtMs: NOW + 2_000,
          firstStartedAtMs: NOW + 2_000,
          disposedAtMs: NOW + 52_000,
          wallDurationMs: 50_000,
          activeRunDurationMs: null,
          runCount: 1,
          wakeCount: 0,
          spawnResult: 'started',
          turns: 0,
          turnsWithoutUsage: 0,
          tokens: { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null },
          tokenCoverage: 'not_supported',
        },
      }),
    ];

    const rollup = buildHelperEvalRollup(records, { now: NOW });
    expect(rollup.totalRecords).toBe(3);
    expect(rollup.applyMode).toBe('proposal_only');
    expect(rollup.requiresUserApproval).toBe(true);
    expect(rollup.autoApplied).toBe(false);
    expect(rollup.memoryMutated).toBe(false);
    expect(rollup.buckets).toHaveLength(2);

    const codexBucket = rollup.buckets.find((b) => b.provider === 'codex-cli')!;
    expect(codexBucket).toMatchObject({
      taskProfile: 'implementation',
      difficulty: 'medium',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      effort: 'high',
      mappingRevision: 'map-2',
      sampleCount: 2,
      completedCount: 1,
      cleanLandingCount: 1,
      cleanLandingRate: 0.5,
      forcedDisposalCount: 1,
      forcedDisposalRate: 0.5,
      closeoutCount: 1,
      medianActiveDurationMs: 40_000,
      p90ActiveDurationMs: 60_000,
      medianTurns: 6,
      p90Turns: 8,
      medianReviewRounds: 2,
      medianQuotaBurnWeeklyBp: 160,
      medianQuotaBurnFiveHourBp: 60,
      tokenCoverage: 'partial',
      tokenCoverageCounts: { complete: 1, partial: 0, none: 1, not_supported: 0 },
    });
    // Absent fields stay null even when other token fields were reported.
    expect(codexBucket.tokens).toEqual({
      input: 1_000,
      cachedInput: null,
      cacheWrite: null,
      output: 500,
      reasoning: null,
    });

    const claudeBucket = rollup.buckets.find((b) => b.provider === 'claude-code')!;
    expect(claudeBucket.tokenCoverage).toBe('not_supported');
    expect(claudeBucket.tokens).toEqual({
      input: null,
      cachedInput: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
    });
    expect(claudeBucket.medianActiveDurationMs).toBeNull();
    expect(claudeBucket.medianTurns).toBeNull();
  });
});

describe('usage gaps, verdicts and mixed models', () => {
  const tokens: HelperEvalTokenTotals = { input: 10, cachedInput: null, cacheWrite: null, output: 1, reasoning: null };
  const mixed = () => {
    const record = makeRecord({ helperId: 'mixed' });
    Object.assign(record.execution, {
      turns: null, tokens, tokenCoverage: 'partial',
      usage: { capturedAtMs: NOW, lines: 2, gaps: ['subagents_excluded'], byModel: [
        { provider: 'codex-cli', model: 'model-one', tokens }, { provider: 'claude-code', model: 'model-two', tokens },
      ] },
    });
    record.outcome.verdict = 'accepted';
    return record;
  };

  it('counts them per bucket, and leaves earlier records out of each', () => {
    const [bucket] = buildHelperEvalRollup([mixed(), makeRecord({ helperId: 'earlier' })], { now: NOW }).buckets;
    expect(bucket).toMatchObject({
      sampleCount: 2, multiModelRecordCount: 1, usageGapCounts: { subagents_excluded: 1 },
      verdictCounts: { accepted: 1, accepted_with_changes: 0, rejected: 0 }, medianTurns: 4,
    });
  });

  it('keeps gaps, verdicts and models out of the blinded buckets', () => {
    const rollup = buildHelperEvalRollup([mixed()], { now: NOW });
    const [bucket] = blindHelperEvalRollup(rollup, new ScribeBlindingSession());
    expect(bucket.multiModelRecordCount).toBe(1);
    for (const hidden of ['subagents_excluded', 'usageGapCounts', 'verdict', 'model-one', 'model-two']) expect(JSON.stringify(bucket)).not.toContain(hidden);
  });
});

describe('later fix candidates', () => {
  const candidate = { commit: 'c'.repeat(40), pullRequest: 12, mergedAtMs: NOW, follows: 'a'.repeat(40), reasons: ['same_files_and_fix_title' as const], titleWord: 'fix', sharedFiles: 1 };
  const found = (over: Partial<HelperLaterFixes>): HelperLaterFixes => ({ status: 'checked', changes: [], candidates: [], candidatesOmitted: 0, candidateCount: 0, revertCount: 0, busyFiles: 0, ...over });
  const laterFixes = new Map<string, HelperLaterFixes>([
    ['clear', found({})],
    ['candidate', found({ candidates: [candidate], candidateCount: 1, busyFiles: 2 })],
    ['reverted', found({ candidates: [{ ...candidate, reasons: ['reverts_it'] }], candidateCount: 1, revertCount: 1 })],
    ['own', found({ candidates: [{ ...candidate, sameHelper: true }] })],
    ['pending', found({ status: 'pending', candidates: [candidate], candidateCount: 1 })],
    ['unknown', found({ status: 'unknown', unknownReason: 'merge_not_found' })],
    ['review', found({ status: 'not_applicable' })],
  ]);
  const records = [...laterFixes.keys()].map((evalId) => makeRecord({ helperId: evalId, evalId }));

  it('counts them by status and never touches the clean landing rate', () => {
    const plain = buildHelperEvalRollup(records, { now: NOW });
    const rollup = buildHelperEvalRollup(records, { now: NOW, laterFixes });
    const { laterFixCandidates, ...bucket } = rollup.buckets[0];
    expect(laterFixCandidates).toEqual({ checked: 4, checkedWithCandidates: 2, checkedWithReverts: 1, checkedWithBusyFiles: 1, pending: 1, unknown: 1, notApplicable: 1 });
    expect(bucket).toEqual(plain.buckets[0]);
    expect(bucket.cleanLandingRate).toBe(1);
    expect(rollup.laterFixes?.note).toMatch(/not confirmed defects.*4 to 5 in 10/);
    expect(rollup.laterFixes).toMatchObject({ windowDays: 7, unknownReasons: { merge_not_found: 1 }, recordsOmitted: 0 });
    expect(rollup.laterFixes?.records.map((record) => record.evalId)).toEqual(['candidate', 'reverted', 'own', 'pending']);
  });

  it('says nothing when they were not looked for', () => {
    const rollup = buildHelperEvalRollup(records, { now: NOW });
    expect(rollup).not.toHaveProperty('laterFixes');
    expect(rollup.buckets[0]).not.toHaveProperty('laterFixCandidates');
  });

  it('keeps them out of the blinded buckets', () => {
    const blinded = blindHelperEvalRollup(buildHelperEvalRollup(records, { now: NOW, laterFixes }), new ScribeBlindingSession());
    expect(JSON.stringify(blinded)).not.toMatch(/laterFix|pullRequest|cccccc/);
  });
});

describe('blinded token figures', () => {
  const NONE: HelperEvalTokenTotals = { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null };
  const shapeOf = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(shapeOf);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shapeOf(inner)]));
    return value === null ? 'null' : typeof value;
  };
  const packetFor = async (provider: string, tokens: HelperEvalTokenTotals, tokenCoverage: HelperLifecycleEvalRecord['execution']['tokenCoverage'], turns: number | null = 4) => {
    const record = makeRecord({ helperId: 'h', provider });
    Object.assign(record.execution, { tokens, tokenCoverage, turns });
    const store = { listAll: async () => [record] } as unknown as HelperEvalsStore;
    return buildBlindedHelperEvalPacket(new ScribeBlindingSession(), { store, now: () => NOW });
  };

  it('have one shape for every CLI that reports, whatever else it reports', async () => {
    const packets = await Promise.all([
      packetFor('copilot-cli', { ...NONE, input: 10, cachedInput: 4, output: 2 }, 'complete'),
      packetFor('claude-code', { ...NONE, input: 10, cachedInput: 4, cacheWrite: 3, output: 2 }, 'partial'),
      packetFor('codex-cli', { ...NONE, input: 10, cachedInput: 4, output: 2, reasoning: 1 }, 'partial'),
    ]);
    expect(packets[1]).toEqual(packets[0]);
    expect(packets[2]).toEqual(packets[0]);
    expect(packets[0].records[0]).toMatchObject({ tokens: { input: 10, output: 2 }, tokenCoverage: 'known', turns: 4 });
    expect(packets[0].buckets[0]).toMatchObject({ tokenCoverage: 'known', tokenCoverageCounts: { known: 1, unknown: 0 } });
    for (const hidden of ['cachedInput', 'cacheWrite', 'reasoning', 'complete"', 'partial']) expect(JSON.stringify(packets[1])).not.toContain(hidden);
  });

  it('do not tell a CLI that never reports from one whose figures are missing', async () => {
    const packets = await Promise.all([
      packetFor('antigravity-cli', NONE, 'not_supported'), packetFor('codex-cli', NONE, 'none'),
      packetFor('claude-code', { ...NONE, output: 5 }, 'partial'),
    ]);
    expect(packets[1]).toEqual(packets[0]);
    expect(packets[2]).toEqual(packets[0]);
    expect(packets[0].records[0]).toMatchObject({ tokens: { input: null, output: null }, tokenCoverage: 'unknown' });
    // A chat whose CLI reports nothing has turns; a terminal run has none. Neither shows.
    expect(await packetFor('copilot-cli', NONE, 'not_supported', null)).toEqual(packets[0]);
    expect(packets[0].records[0].turns).toBeNull();
    expect(packets[0].buckets[0]).toMatchObject({ medianTurns: null, p90Turns: null });
    const reporting = await packetFor('codex-cli', { ...NONE, input: 1, output: 1 }, 'partial');
    expect(Object.keys(shapeOf(reporting.records[0]) as object)).toEqual(Object.keys(packets[0].records[0]));
  });
});

describe('ScribeBlindingSession adapter, calibration bridge & zero-auto-burn invariant', () => {
  let baseDir: string;
  let store: HelperEvalsStore;

  beforeEach(async () => {
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'helper-evals-rollup-test-'));
    store = new HelperEvalsStore({ baseDir, now: () => NOW });
  });

  afterEach(async () => {
    await store.flush();
    await fsp.rm(baseDir, { recursive: true, force: true });
  });

  it('blinds provider/model/effort/agent/project identities and closeout excerpts into proposal-only packets with zero LLM calls', async () => {
    await store.start({
      helperId: 'helper-codex-1',
      parentAgentId: 'orch-alpha',
      projectId: 'proj-secret-name',
      crossProject: false,
      task: 'Implement cache with codex-cli and gpt-5.4',
      decision: makeDecision('codex-cli', 'gpt-5.4', 'high'),
    });
    await store.writeCloseout('helper-codex-1', {
      summary: 'Finished codex-cli work on gpt-5.4 for orch-alpha.',
      learnings: ['Check tokenCoverage before aggregating.'],
    });
    await store.handoff('helper-codex-1', { how: 'pushed', at: new Date(NOW).toISOString(), note: 'Pushed PR' });
    await store.dispose('helper-codex-1', false, { dirty: 0, unpushed: 0, unmerged: 0 });

    const blinding = new ScribeBlindingSession();
    const packet = await buildBlindedHelperEvalPacket(blinding, {
      store,
      includeCloseoutExcerpts: true,
      now: () => NOW,
    });

    expect(packet.applyMode).toBe('proposal_only');
    expect(packet.requiresUserApproval).toBe(true);
    expect(packet.autoApplied).toBe(false);
    expect(packet.memoryMutated).toBe(false);
    expect(packet.totalRecords).toBe(1);
    expect(packet.buckets).toHaveLength(1);
    expect(packet.buckets[0].candidateLabel).toMatch(/^Candidate [A-Z]+$/);
    expect(packet.buckets[0].effort).toBeNull();
    expect(packet.records[0].helperAlias).toMatch(/^Agent \d+$/);
    expect(packet.records[0].parentAlias).toMatch(/^Agent \d+$/);
    expect(packet.records[0].projectAlias).toMatch(/^Project \d+$/);
    expect(packet.records[0].closeoutPresent).toBe(true);
    expect(packet.records[0].closeoutExcerpt).toBeDefined();

    const serialized = JSON.stringify(packet);
    for (const rawIdentity of ['codex-cli', 'gpt-5.4', 'helper-codex-1', 'orch-alpha', 'proj-secret-name']) {
      expect(serialized).not.toContain(rawIdentity);
    }

    // Also verify blindHelperEvalRollup directly
    const rawRollup = await getHelperEvalRollup({}, { store, now: () => NOW });
    const blindedBuckets = blindHelperEvalRollup(rawRollup, new ScribeBlindingSession());
    expect(blindedBuckets[0].effort).toBeNull();
    expect(JSON.stringify(blindedBuckets)).not.toContain('codex-cli');
  });

  it('attaches zero-token helperEvals to getScribeCalibrationSummary only when includeHelperEvals is true', async () => {
    await store.start({
      helperId: 'helper-1',
      parentAgentId: 'orch-1',
      projectId: 'proj-1',
      crossProject: false,
      task: 'Run deterministic calibration check',
      decision: makeDecision('claude-code', 'claude-sonnet-4-6', 'medium'),
    });

    const emptyScribeStore = {
      listScribes: vi.fn(async () => []),
      readRaw: vi.fn(async () => ({ items: [], total: 0 })),
      readEpisodes: vi.fn(async () => ({ items: [], total: 0 })),
      listFindings: vi.fn(async () => ({ items: [], total: 0 })),
    } as unknown as ScribeStore;

    // Default (includeHelperEvals omitted): preserves existing shape without helperEvals
    const withoutBridge = await getScribeCalibrationSummary({}, { store: emptyScribeStore, helperEvalsStore: store, now: () => NOW });
    expect(withoutBridge.helperEvals).toBeUndefined();
    expect(withoutBridge.applyMode).toBe('proposal_only');
    expect(withoutBridge.autoApplied).toBe(false);
    expect(withoutBridge.memoryMutated).toBe(false);

    // Opt-in bridge: includes zero-token helperEvals rollup
    const withBridge = await getScribeCalibrationSummary(
      { includeHelperEvals: true },
      { store: emptyScribeStore, helperEvalsStore: store, now: () => NOW },
    );
    expect(withBridge.helperEvals).toBeDefined();
    expect(withBridge.helperEvals?.totalRecords).toBe(1);
    expect(withBridge.helperEvals?.applyMode).toBe('proposal_only');
    expect(withBridge.helperEvals?.autoApplied).toBe(false);
    expect(withBridge.helperEvals?.memoryMutated).toBe(false);
    expect(withBridge.helperEvals?.buckets[0].provider).toBe('claude-code');
    expect(withBridge.helperEvals?.buckets[0].laterFixCandidates).toMatchObject({ checked: 0, unknown: 1 });
    expect(withBridge.helperEvals?.laterFixes?.unknownReasons).toEqual({ no_pull_request: 1 });
  });
});
