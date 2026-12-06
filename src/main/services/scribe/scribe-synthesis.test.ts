import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { ScribeCollectedEvent } from './event-collector';
import { ScribeStore } from './scribe-store';
import {
  BLINDING_LIMITATION_NOTE,
  ScribeBlindingSession,
  buildObservationalCalibrationReport,
  buildRotatedProviderOrder,
  extractRecurringProposalCandidates,
  formatSynthesisSpend,
  getScribeCalibrationSummary,
  modelFamilyOf,
  validateSynthesisProposals,
} from './scribe-synthesis';
import type { ScribeEpisode, ScribeFinding } from './scribe-types';

function makeTurnEvent(
  seq: number,
  ts: number,
  opts: {
    agentId: string;
    projectId: string;
    provider: string;
    model: string;
    canonicalModelId?: string;
    effort?: string | null;
    contextWindow?: string | null;
    outcome?: 'completed' | 'failed';
    inputTokens?: number | null;
    outputTokens?: number | null;
  },
): ScribeCollectedEvent {
  return {
    seq,
    ts,
    type: 'turn.ended',
    agentId: opts.agentId,
    parentAgentId: null,
    projectId: opts.projectId,
    machineId: 'local-host',
    via: 'chat',
    outcome: opts.outcome ?? 'completed',
    metadata: {
      provider: opts.provider,
      model: opts.model,
      canonicalModelId: opts.canonicalModelId ?? opts.model,
      effort: opts.effort !== undefined ? opts.effort : 'medium',
      contextWindow: {
        choice: opts.contextWindow !== undefined ? opts.contextWindow : '200k',
        usableTokens: 200_000,
        compactAtTokens: 160_000,
        usedTokens: 40_000,
      },
      routingMode: 'auto',
      routingReason: null,
    },
    matchedRegistrationIds: ['s1'],
    usage: {
      input: opts.inputTokens !== undefined ? opts.inputTokens : 1200,
      cachedInput: null,
      cacheWrite: null,
      output: opts.outputTokens !== undefined ? opts.outputTokens : 300,
      reasoning: null,
      source: 'provider_turn',
      dedup: 'none',
      scope: 'main',
      completeness: opts.inputTokens === null ? 'none' : 'partial',
      durationMs: 2500,
    },
  };
}

describe('Scribe Tier 2 zero-token synthesis & blinding (#4758 PR A)', () => {
  it('formats absent spend metrics strictly as unknown, never 0', () => {
    const empty = formatSynthesisSpend({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 2,
      durationMs: null,
    });
    expect(empty.inputTokens).toBe('unknown');
    expect(empty.outputTokens).toBe('unknown');
    expect(empty.totalKnownTokens).toBe('unknown');
    expect(empty.durationMs).toBe('unknown');
    expect(empty.turns).toBe(2);

    const partial = formatSynthesisSpend({
      inputTokens: 1000,
      outputTokens: null,
      turns: 1,
      durationMs: 500,
    });
    expect(partial.inputTokens).toBe(1000);
    expect(partial.outputTokens).toBe('unknown');
    expect(partial.totalKnownTokens).toBe(1000);
    expect(partial.durationMs).toBe(500);
  });

  it('rotates judge providers across enabled model families and rejects disabled preferredProvider', () => {
    const providers = ['claude-code', 'codex-cli', 'github-copilot'];
    expect(modelFamilyOf('claude-code')).toBe('anthropic');
    expect(modelFamilyOf('codex-cli')).toBe('openai');
    expect(modelFamilyOf('github-copilot')).toBe('copilot');

    expect(buildRotatedProviderOrder(providers, null)[0]).toBe('claude-code');
    expect(buildRotatedProviderOrder(providers, 'claude-code')[0]).toBe('codex-cli');
    expect(buildRotatedProviderOrder(providers, 'codex-cli')[0]).toBe('github-copilot');
    expect(buildRotatedProviderOrder(providers, 'github-copilot')[0]).toBe('claude-code');

    expect(buildRotatedProviderOrder(providers, null, 'codex-cli')[0]).toBe('codex-cli');
    expect(() => buildRotatedProviderOrder(providers, null, 'disabled-provider')).toThrow(/not among enabled eligible providers/i);
  });

  it('strips provider, model, agentId, effort, and contextWindow across refs, buckets, episodes, findings, and prose, restoring them only on the host', () => {
    expect(BLINDING_LIMITATION_NOTE).toContain('Candidate A/B');

    const session = new ScribeBlindingSession();
    const labelA = session.aliasFor({ provider: 'codex-cli', model: 'gpt-5.4', canonicalModelId: 'gpt-5.4' });
    const labelB = session.aliasFor({ provider: 'claude-code', model: 'claude-sonnet-4-6', canonicalModelId: 'claude-sonnet-4-6' });
    expect(labelA).toBe('Candidate A');
    expect(labelB).toBe('Candidate B');

    // blindEvidenceRef strips model, effort, contextWindow and aliases provider + agentId.
    const refBlinded = session.blindEvidenceRef({
      eventSeq: 5,
      agentId: 'mbp-worker-codex',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      effort: 'xhigh',
      contextWindow: '272k',
      excerpt: 'mbp-worker-codex on codex-cli/gpt-5.4 finished cleanly',
    });
    expect(refBlinded.provider).toBe('Candidate A');
    expect(refBlinded.model).toBeNull();
    expect(refBlinded.effort).toBeNull();
    expect(refBlinded.contextWindow).toBeNull();
    expect(refBlinded.agentId).toBe('Agent 1');
    expect(refBlinded.excerpt).not.toContain('codex-cli');
    expect(refBlinded.excerpt).not.toContain('gpt-5.4');
    expect(refBlinded.excerpt).not.toContain('mbp-worker-codex');

    // Host-side unblinding restores real identities and original ref metadata.
    const refUnblinded = session.unblindEvidenceRefs([refBlinded])[0];
    expect(refUnblinded.provider).toBe('codex-cli');
    expect(refUnblinded.model).toBe('gpt-5.4');
    expect(refUnblinded.agentId).toBe('mbp-worker-codex');
    expect(refUnblinded.effort).toBe('xhigh');
    expect(refUnblinded.contextWindow).toBe('272k');
    expect(refUnblinded.excerpt).toContain('mbp-worker-codex');
    expect(refUnblinded.excerpt).toContain('codex-cli/gpt-5.4');

    // blindCalibrationBucket strips provider, model, effort, and contextWindow.
    const blindedBucket = session.blindCalibrationBucket({
      key: 'codex-cli|gpt-5.4|xhigh|272k|auto',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      canonicalModelId: 'gpt-5.4',
      effort: 'xhigh',
      contextWindow: '272k',
      routingMode: 'auto',
      sampleSize: 4,
      totalTurns: 4,
      completedTurns: 4,
      failedTurns: 0,
      failureRate: 0,
      waitingEvents: 0,
      errorEvents: 0,
      helperSnapshots: 1,
      findingsByCategory: {},
      spend: formatSynthesisSpend({ inputTokens: 1000, outputTokens: 200, turns: 4, durationMs: 5000 }),
    });
    expect(blindedBucket.candidateLabel).toBe('Candidate A');
    expect(blindedBucket.effort).toBeNull();
    expect(blindedBucket.contextWindow).toBeNull();
    expect(JSON.stringify(blindedBucket)).not.toMatch(/codex|gpt-5\.4|xhigh|272k/i);

    // blindEpisode & blindFinding strip identifying fields across prose, refs, and authorId.
    const episode: ScribeEpisode = {
      id: 'ep-1',
      schemaVersion: 1,
      scribeId: 's1',
      pass: 1,
      ts: 1000,
      cursorFrom: 0,
      cursorTo: 5,
      summary: 'mbp-worker-codex using codex-cli and claude-sonnet-4-6 stalled.',
      observedCounts: { events: 5, turns: 2 },
      openThreads: ['Watch claude-code retry on mbp-worker-codex'],
      evidenceRefs: [
        {
          eventSeq: 5,
          agentId: 'mbp-worker-codex',
          provider: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          contextWindow: '1m',
        },
      ],
      findingIds: ['f-1'],
      spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 1 },
    };
    const blindedEp = session.blindEpisode(episode);
    const epJson = JSON.stringify(blindedEp);
    expect(epJson).not.toMatch(/codex-cli|claude-code|claude-sonnet-4-6|mbp-worker-codex|1m|high/i);
    expect(blindedEp.evidenceRefs[0]).toMatchObject({ provider: 'Candidate B', model: null, effort: null, contextWindow: null, agentId: 'Agent 1' });

    const finding: ScribeFinding = {
      id: 'f-1',
      schemaVersion: 1,
      scribeId: 's1',
      status: 'open',
      severity: 'warning',
      category: 'friction',
      confidence: 'confirmed',
      sampleSize: 2,
      recurrenceCount: 2,
      suppressedCount: 0,
      title: 'claude-code stall on mbp-worker-codex',
      summary: 'gpt-5.4 finished while claude-sonnet-4-6 retried.',
      evidenceRefs: [
        { eventSeq: 5, agentId: 'mbp-worker-codex', provider: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high', contextWindow: '1m' },
      ],
      proposedChange: { target: 'skill', summary: 'Update skill for claude-code', rationale: 'Seen on mbp-worker-codex' },
      relatedFindingIds: [],
      corrections: [{ ts: 2000, note: 'Confirmed by mbp-worker-codex on gemini-2.5-pro', authorId: 'mbp-worker-codex' }],
      createdAt: 1000,
      updatedAt: 2000,
    };
    const blindedFinding = session.blindFinding(finding);
    const findingJson = JSON.stringify(blindedFinding);
    expect(findingJson).not.toMatch(/claude-code|claude-sonnet-4-6|gpt-5\.4|mbp-worker-codex|gemini-2\.5-pro|1m/i);
    expect(blindedFinding.corrections[0].authorAlias).toBe('Agent 1');
    expect(blindedFinding.corrections[0].note).toContain('[blinded-model]');

    // Unblind text restores both Candidate X and Agent N on the host.
    const unblindedText = session.unblindText('Candidate A outperformed Candidate B on Agent 1.');
    expect(unblindedText).toContain('codex-cli/gpt-5.4');
    expect(unblindedText).toContain('claude-code/claude-sonnet-4-6');
    expect(unblindedText).toContain('mbp-worker-codex');
  });

  it('validates proposals with 2+ recurrence rule, host-side unblinding, and strict proposal_only enforcement', () => {
    const session = new ScribeBlindingSession();
    session.aliasFor({ provider: 'codex-cli', model: 'gpt-5.4' });
    session.agentAliasFor('worker-alpha');

    const validated = validateSynthesisProposals(
      [
        {
          target: 'skill',
          summary: 'Clarify gate retry for Candidate A on Agent 1',
          rationale: 'Observed twice on Candidate A',
          confidence: 'confirmed',
          sampleSize: 2,
          evidenceRefs: [{ eventSeq: 2, provider: 'Candidate A', agentId: 'Agent 1' }],
        },
        {
          target: 'instruction',
          summary: 'Single instance guess',
          confidence: 'hypothesis',
          sampleSize: 1,
          evidenceRefs: [{ eventSeq: 1 }],
        },
        {
          target: 'preset',
          summary: 'No evidence attached',
          confidence: 'hypothesis',
          sampleSize: 3,
          evidenceRefs: [],
        },
      ],
      session,
    );

    expect(validated.accepted).toHaveLength(1);
    expect(validated.accepted[0]).toMatchObject({
      target: 'skill',
      sampleSize: 2,
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });
    expect(validated.accepted[0].summary).toContain('codex-cli/gpt-5.4');
    expect(validated.accepted[0].summary).toContain('worker-alpha');
    expect(validated.accepted[0].evidenceRefs[0]).toMatchObject({
      provider: 'codex-cli',
      model: 'gpt-5.4',
      agentId: 'worker-alpha',
    });
    expect(validated.rejectedReasons).toHaveLength(2);
  });

  it('aliases agent display names, bare model-family words, scribeId, projectId, eventId, and denominator maps (#4758 PR B blinding fixes)', () => {
    const session = new ScribeBlindingSession();
    session.registerAgentDisplayName('durable_abc_1', 'mbp-frontend-pilot');
    session.registerAgentDisplayName('durable_abc_2', 'Codex Reviewer');

    // Bare family words & display names are scrubbed/aliased in prose.
    const blindedProse = session.blindText(
      'mbp-frontend-pilot tried sonnet and opus, while Codex Reviewer switched from gemini to gpt, claude, copilot, o3, and haiku.',
    );
    expect(blindedProse).toContain('Agent 1');
    expect(blindedProse).toContain('Agent 2');
    expect(blindedProse).not.toMatch(/mbp-frontend-pilot|Codex Reviewer|\bsonnet\b|\bopus\b|\bhaiku\b|\bcodex\b|\bgemini\b|\bgpt\b|\bclaude\b|\bcopilot\b|\bo3\b/i);
    expect(blindedProse).toContain('[blinded-model]');

    // scribeId, projectId, eventId are aliased in evidence refs, episodes, findings, and denominators.
    const refBlinded = session.blindEvidenceRef({
      eventSeq: 12,
      eventId: 'evt-secret-codex-99',
      agentId: 'durable_abc_1',
      projectId: 'proj-clubhouse-secret',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      effort: 'xhigh',
      contextWindow: '272k',
      excerpt: 'mbp-frontend-pilot failed in proj-clubhouse-secret on sonnet.',
    });
    expect(refBlinded.eventId).toBe('Event 1');
    expect(refBlinded.projectId).toBe('Project 1');
    expect(refBlinded.agentId).toBe('Agent 1');
    expect(JSON.stringify(refBlinded)).not.toMatch(/evt-secret-codex-99|proj-clubhouse-secret|durable_abc_1|mbp-frontend-pilot|sonnet/i);

    const epBlinded = session.blindEpisode({
      id: 'ep-2',
      schemaVersion: 1,
      scribeId: 'scribe-codex-watch',
      pass: 2,
      ts: 5000,
      cursorFrom: 0,
      cursorTo: 12,
      summary: 'scribe-codex-watch saw mbp-frontend-pilot stall in proj-clubhouse-secret using opus.',
      observedCounts: { events: 12, turns: 3 },
      openThreads: ['Compare sonnet vs codex on evt-secret-codex-99'],
      evidenceRefs: [{ eventSeq: 12, eventId: 'evt-secret-codex-99', projectId: 'proj-clubhouse-secret', agentId: 'durable_abc_1' }],
      findingIds: [],
      spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 1 },
    });
    expect(epBlinded.scribeId).toBe('Scribe 1');
    const epJson = JSON.stringify(epBlinded);
    expect(epJson).not.toMatch(/scribe-codex-watch|proj-clubhouse-secret|evt-secret-codex-99|mbp-frontend-pilot|\bopus\b|\bsonnet\b|\bcodex\b/i);

    const denominators = session.blindDenominators({
      totalScribes: 1,
      totalPasses: 2,
      totalRawEvents: 12,
      totalTurns: 3,
      completedTurns: 2,
      failedTurns: 1,
      waitingEvents: 0,
      errorEvents: 1,
      stallEvents: 0,
      helperSnapshots: 0,
      totalFindings: 1,
      openFindings: 1,
      confirmedFindings: 1,
      hypothesisFindings: 0,
      byProject: { 'proj-clubhouse-secret': { turns: 3, failures: 1, errors: 1, waiting: 0 } },
      byAgent: { durable_abc_1: { turns: 3, failures: 1, errors: 1, waiting: 0 } },
    });
    expect(denominators.byProject['Project 1']).toEqual({ turns: 3, failures: 1, errors: 1, waiting: 0 });
    expect(denominators.byAgent['Agent 1']).toEqual({ turns: 3, failures: 1, errors: 1, waiting: 0 });
    expect(JSON.stringify(denominators)).not.toMatch(/proj-clubhouse-secret|durable_abc_1/i);

    // Host-side unblinding restores scribeId, projectId, eventId, and agentId.
    const unblindedRef = session.unblindEvidenceRefs([refBlinded])[0];
    expect(unblindedRef.eventId).toBe('evt-secret-codex-99');
    expect(unblindedRef.projectId).toBe('proj-clubhouse-secret');
    expect(unblindedRef.agentId).toBe('durable_abc_1');
    const unblindedText = session.unblindText('Scribe 1 flagged Agent 1 in Project 1 at Event 1.');
    expect(unblindedText).toBe('scribe-codex-watch flagged durable_abc_1 in proj-clubhouse-secret at evt-secret-codex-99.');
  });

  it('uses a generic placeholder for a provider shared by two candidates and matches bucket keys with shadow registration (#4897 review #6 & #7)', () => {
    expect(BLINDING_LIMITATION_NOTE).toMatch(/does not hide host files on disk/i);

    const session = new ScribeBlindingSession();
    const aliasA = session.aliasFor({ provider: 'codex-cli', model: 'gpt-5.4', canonicalModelId: 'gpt-5.4' });
    const aliasB = session.aliasFor({ provider: 'codex-cli', model: 'gpt-5-mini', canonicalModelId: 'gpt-5-mini' });
    expect(aliasA).toBe('Candidate A');
    expect(aliasB).toBe('Candidate B');

    // Bucket with canonicalModelId matches the shadow candidate registration key (no duplicate Candidate C).
    const bucketA = session.blindCalibrationBucket({
      key: 'codex-cli|gpt-5.4|medium|200k|auto',
      provider: 'codex-cli',
      model: 'gpt-5.4-2026-01',
      canonicalModelId: 'gpt-5.4',
      effort: 'medium',
      contextWindow: '200k',
      routingMode: 'auto',
      sampleSize: 2,
      totalTurns: 2,
      completedTurns: 2,
      failedTurns: 0,
      failureRate: 0,
      waitingEvents: 0,
      errorEvents: 0,
      helperSnapshots: 0,
      findingsByCategory: {},
      spend: formatSynthesisSpend({ inputTokens: 1000, outputTokens: 200, turns: 2, durationMs: 2000 }),
    });
    expect(bucketA.candidateLabel).toBe('Candidate A');

    // Compound tokens map to exact candidates, while bare shared provider maps to [blinded-provider] (NEVER Candidate A).
    const blinded = session.blindText(
      'Compare codex-cli/gpt-5.4 against codex-cli/gpt-5-mini; both run on codex-cli.',
    );
    expect(blinded).toBe('Compare Candidate A against Candidate B; both run on [blinded-provider].');
  });
});

describe('getScribeCalibrationSummary (#4758 PR A — zero-token cross-scribe aggregation)', () => {
  let tmpBase: string;
  let store: ScribeStore;
  const nowMs = Date.parse('2026-12-06T08:00:00.000Z');

  beforeEach(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scribe-cal-'));
    store = new ScribeStore({ baseDir: tmpBase, now: () => nowMs });

    await store.registerScribe({ id: 'scribe-wave-1', title: 'Wave 1', status: 'active' });
    await store.registerScribe({ id: 'scribe-wave-2', title: 'Wave 2', status: 'stopped' });

    await store.appendRawEvent('scribe-wave-1', makeTurnEvent(1, nowMs - 10_000, {
      agentId: 'worker-a', projectId: 'proj-alpha', provider: 'codex-cli', model: 'gpt-5.4', outcome: 'completed', inputTokens: 1500, outputTokens: 400,
    }));
    await store.appendRawEvent('scribe-wave-1', makeTurnEvent(2, nowMs - 8_000, {
      agentId: 'worker-a', projectId: 'proj-alpha', provider: 'codex-cli', model: 'gpt-5.4', outcome: 'completed', inputTokens: null, outputTokens: null,
    }));
    await store.appendRawEvent('scribe-wave-2', makeTurnEvent(3, nowMs - 6_000, {
      agentId: 'worker-b', projectId: 'proj-beta', provider: 'claude-code', model: 'claude-sonnet-4-6', outcome: 'failed', inputTokens: 2000, outputTokens: 250,
    }));
    await store.appendRawEvent('scribe-wave-2', makeTurnEvent(4, nowMs - 4_000, {
      agentId: 'worker-b', projectId: 'proj-beta', provider: 'claude-code', model: 'claude-sonnet-4-6', outcome: 'failed', inputTokens: null, outputTokens: null,
    }));
    await store.appendRawEvent('scribe-wave-2', makeTurnEvent(5, nowMs - 2_000, {
      agentId: 'worker-b', projectId: 'proj-beta', provider: 'claude-code', model: 'claude-sonnet-4-6', outcome: 'completed', inputTokens: null, outputTokens: null,
    }));

    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-wave-1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 2,
      summary: 'Agent claimed in prose to be model-fake-999, but host-stamped metadata records codex-cli/gpt-5.4.',
      observedCounts: { events: 2, turns: 2, failures: 0 },
      openThreads: [],
      evidenceRefs: [{ eventSeq: 1, agentId: 'worker-a', provider: 'codex-cli', model: 'gpt-5.4' }],
      findingIds: [],
    });

    await store.emitFinding({
      scribeId: 'scribe-wave-1',
      signatureKey: 'missing-gate-skill',
      severity: 'warning',
      category: 'friction',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Repeated test gate confusion',
      summary: 'Agent hit test gate exit 75 without scheduling retry.',
      evidenceRefs: [{ eventSeq: 1, agentId: 'worker-a', provider: 'codex-cli', model: 'gpt-5.4' }],
      proposedChange: { target: 'skill', summary: 'Add explicit exit-75 retry rule to test-gate skill' },
    });
    await store.emitFinding({
      scribeId: 'scribe-wave-2',
      signatureKey: 'missing-gate-skill',
      severity: 'warning',
      category: 'friction',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Repeated test gate confusion',
      summary: 'Second agent hit test gate exit 75.',
      evidenceRefs: [{ eventSeq: 3, agentId: 'worker-b', provider: 'claude-code', model: 'claude-sonnet-4-6' }],
      proposedChange: { target: 'skill', summary: 'Add explicit exit-75 retry rule to test-gate skill' },
    });
  });

  afterEach(async () => {
    await store.flush().catch((): void => undefined);
    removeTestTempDirSync(tmpBase);
  });

  it('computes host-stamped denominators, unknown absent spend, observational calibration, and 2+ recurrence proposals without touching memory', async () => {
    const summary = await getScribeCalibrationSummary({}, { store, now: () => nowMs });
    expect(summary.memoryMutated).toBe(false);
    expect(summary.autoApplied).toBe(false);
    expect(summary.applyMode).toBe('proposal_only');
    expect(fs.existsSync(path.join(tmpBase, 'dispatcher', 'memory'))).toBe(false);

    // Complete denominators across both scribes.
    expect(summary.denominators.totalScribes).toBe(2);
    expect(summary.denominators.totalTurns).toBe(5);
    expect(summary.denominators.completedTurns).toBe(3);
    expect(summary.denominators.failedTurns).toBe(2);
    expect(summary.denominators.byProject['proj-alpha']).toMatchObject({ turns: 2, failures: 0 });
    expect(summary.denominators.byProject['proj-beta']).toMatchObject({ turns: 3, failures: 2 });

    // Host-stamped model buckets only — ignores self-reported 'model-fake-999' from prose!
    expect(summary.calibration.buckets.some((b) => b.model === 'model-fake-999')).toBe(false);
    const claudeBucket = summary.calibration.buckets.find((b) => b.provider === 'claude-code');
    expect(claudeBucket).toBeDefined();
    expect(claudeBucket!.totalTurns).toBe(3);
    expect(claudeBucket!.failedTurns).toBe(2);
    expect(claudeBucket!.failureRate).toBeCloseTo(0.667, 2);
    expect(claudeBucket!.spend.reasoningTokens).toBe('unknown');

    // High-failure-rate bucket produces an observational calibration proposal complementing #2886.
    expect(summary.calibration.observations.length).toBeGreaterThanOrEqual(1);
    expect(summary.calibration.observations[0]).toMatchObject({
      provider: 'claude-code',
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
      complementsAutoBurnForecast: true,
    });

    // 2+ recurrence rule extracts cross-scribe recurring skill proposal.
    expect(summary.recurringProposals).toHaveLength(1);
    expect(summary.recurringProposals[0]).toMatchObject({
      target: 'skill',
      sampleSize: 2,
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });

    // Single-instance finding alone is excluded.
    expect(extractRecurringProposalCandidates([
      {
        id: 'f-single',
        schemaVersion: 1,
        scribeId: 's1',
        status: 'open',
        severity: 'info',
        category: 'friction',
        confidence: 'hypothesis',
        sampleSize: 1,
        recurrenceCount: 1,
        suppressedCount: 0,
        title: 'One-off',
        summary: 'Single instance',
        evidenceRefs: [{ eventSeq: 1 }],
        relatedFindingIds: [],
        corrections: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      },
    ])).toEqual([]);

    // Pure report builder with absent usage stays 'unknown', never 0.
    const rawOnly = buildObservationalCalibrationReport([], [
      {
        kind: 'event',
        scribeId: 's1',
        ingestedAt: nowMs,
        event: makeTurnEvent(1, nowMs, {
          agentId: 'a1',
          projectId: 'p1',
          provider: 'github-copilot',
          model: 'gpt-5',
          effort: null,
          outcome: 'completed',
          inputTokens: null,
          outputTokens: null,
        }),
      },
    ], [], [], nowMs);
    expect(rawOnly.buckets[0].spend.inputTokens).toBe('unknown');
    expect(rawOnly.buckets[0].spend.outputTokens).toBe('unknown');
    expect(rawOnly.buckets[0].spend.totalKnownTokens).toBe('unknown');
  });
});
