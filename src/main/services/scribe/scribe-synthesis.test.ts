import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { AccessLevel } from '../../../shared/agent-access';
import type { ChatEvent } from '../../../shared/chat';
import type { ScribeCollectedEvent } from './event-collector';
import { ScribeStore } from './scribe-store';
import {
  BLINDING_LIMITATION_NOTE,
  ScribeBlindingSession,
  ScribeSynthesisBudgetError,
  ScribeSynthesisDisabledError,
  ScribeSynthesisEngine,
  ScribeSynthesisNotAllowedError,
  buildObservationalCalibrationReport,
  buildRotatedProviderOrder,
  extractRecurringProposalCandidates,
  formatSynthesisSpend,
  normalizeBudget,
  DEFAULT_SHADOW_BUDGET,
  MAX_SHADOW_BUDGET,
  type JudgeHelperLaunchRequest,
  type JudgeHelperLaunchResult,
  type ScribeSynthesisDeps,
} from './scribe-synthesis';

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
      effort: opts.effort ?? 'medium',
      contextWindow: { choice: '200k', usableTokens: 200_000, compactAtTokens: 160_000, usedTokens: 40_000 },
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

describe('Scribe Tier 2 Synthesis pure helpers (#4758)', () => {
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

  it('rotates judge providers across enabled model families', () => {
    const providers = ['claude-code', 'codex-cli', 'github-copilot'];
    expect(buildRotatedProviderOrder(providers, null)[0]).toBe('claude-code');
    expect(buildRotatedProviderOrder(providers, 'claude-code')[0]).toBe('codex-cli');
    expect(buildRotatedProviderOrder(providers, 'codex-cli')[0]).toBe('github-copilot');
    expect(buildRotatedProviderOrder(providers, 'github-copilot')[0]).toBe('claude-code');
  });

  it('blinds provider/model identities into Candidate A/B and unblinds strictly on the host', () => {
    const session = new ScribeBlindingSession();
    const labelA = session.aliasFor({ provider: 'codex-cli', model: 'gpt-5.4', canonicalModelId: 'gpt-5.4' });
    const labelB = session.aliasFor({ provider: 'claude-code', model: 'claude-sonnet-4-6', canonicalModelId: 'claude-sonnet-4-6' });
    expect(labelA).toBe('Candidate A');
    expect(labelB).toBe('Candidate B');

    const blinded = session.blindText('codex-cli running gpt-5.4 stalled less than claude-code with claude-sonnet-4-6.');
    expect(blinded).toContain('Candidate A');
    expect(blinded).toContain('Candidate B');
    expect(blinded).not.toContain('codex-cli');
    expect(blinded).not.toContain('gpt-5.4');
    expect(blinded).not.toContain('claude-code');
    expect(blinded).not.toContain('claude-sonnet-4-6');

    const unblinded = session.unblindText('Candidate A had fewer retries than Candidate B.');
    expect(unblinded).toContain('codex-cli/gpt-5.4');
    expect(unblinded).toContain('claude-code/claude-sonnet-4-6');

    const refBlinded = session.blindEvidenceRef({
      eventSeq: 5,
      provider: 'codex-cli',
      model: 'gpt-5.4',
      excerpt: 'gpt-5.4 finished cleanly',
    });
    expect(refBlinded.provider).toBe('Candidate A');
    expect(refBlinded.model).toBeNull();
    expect(refBlinded.excerpt).not.toContain('gpt-5.4');

    const refUnblinded = session.unblindEvidenceRefs([refBlinded])[0];
    expect(refUnblinded.provider).toBe('codex-cli');
    expect(refUnblinded.model).toBe('gpt-5.4');
    expect(refUnblinded.excerpt).toContain('codex-cli/gpt-5.4');
  });

  it('enforces bounded shadow/synthesis budgets', () => {
    expect(() => normalizeBudget({ maxTokens: 500 }, DEFAULT_SHADOW_BUDGET, MAX_SHADOW_BUDGET)).toThrow(ScribeSynthesisBudgetError);
    expect(() => normalizeBudget({ maxTokens: MAX_SHADOW_BUDGET.maxTokens + 1 }, DEFAULT_SHADOW_BUDGET, MAX_SHADOW_BUDGET)).toThrow(ScribeSynthesisBudgetError);
    expect(() => normalizeBudget({ maxTurns: 0 }, DEFAULT_SHADOW_BUDGET, MAX_SHADOW_BUDGET)).toThrow(ScribeSynthesisBudgetError);
  });
});

describe('ScribeSynthesisEngine (#4758 — zero-token deterministic suite)', () => {
  let tmpBase: string;
  let store: ScribeStore;
  let nowMs: number;
  let scribeEnabled: boolean;
  let synthesisEnabled: boolean;
  let shadowRunsEnabled: boolean;
  let callerAccess: AccessLevel;
  let helperAllowed: { ok: true } | { ok: false; code: 'not_allowed' | 'controller_helper_cap'; message: string };
  let enabledProviders: string[];
  let launchedRequests: JudgeHelperLaunchRequest[];
  let disposedHelpers: string[];
  let chatListeners: Set<(event: ChatEvent) => void>;
  let launchHandler: (req: JudgeHelperLaunchRequest) => Promise<JudgeHelperLaunchResult>;
  let engine: ScribeSynthesisEngine;

  beforeEach(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scribe-synth-'));
    nowMs = Date.parse('2026-12-06T08:00:00.000Z');
    store = new ScribeStore({ baseDir: tmpBase, now: () => nowMs });
    scribeEnabled = true;
    synthesisEnabled = false; // OFF by default
    shadowRunsEnabled = false; // OFF by default
    callerAccess = 'full_access';
    helperAllowed = { ok: true };
    enabledProviders = ['claude-code', 'codex-cli', 'github-copilot'];
    launchedRequests = [];
    disposedHelpers = [];
    chatListeners = new Set();

    let helperSeq = 0;
    launchHandler = async (req) => {
      const helperAgentId = `judge_helper_${++helperSeq}`;
      req.onHelperSpawned?.(helperAgentId);
      return {
        helperAgentId,
        completed: true,
        output: {
          headline: 'Cross-scribe synthesis complete',
          summary: 'Candidate A completed 2/2 turns cleanly while Candidate B failed 2/3 turns.',
          playbookSteps: [
            { step: 'Run targeted vitest via desktop-test-gate before pushing', verified: true, evidenceRefs: [{ eventSeq: 1, provider: 'Candidate A' }] },
          ],
          droppedApproaches: ['Polling status in a tight loop'],
          proposals: [
            {
              target: 'skill',
              summary: 'Document Candidate B retry trap in release skill',
              rationale: 'Observed repeated failures on Candidate B',
              confidence: 'confirmed',
              sampleSize: 2,
              evidenceRefs: [{ eventSeq: 2, provider: 'Candidate B' }],
            },
            {
              // Single-instance proposal MUST be rejected by the 2+ recurrence rule.
              target: 'instruction',
              summary: 'One-off speculation',
              confidence: 'hypothesis',
              sampleSize: 1,
              evidenceRefs: [{ eventSeq: 1, provider: 'Candidate A' }],
            },
          ],
        },
      };
    };

    const deps: ScribeSynthesisDeps = {
      now: () => nowMs,
      store,
      isScribeEnabled: () => scribeEnabled,
      isSynthesisEnabled: () => synthesisEnabled,
      isShadowRunsEnabled: () => shadowRunsEnabled,
      dispatcherAgentId: () => 'dispatcher_ctrl',
      callerRunningAccess: () => callerAccess,
      checkHelperCreationAllowed: async () => helperAllowed,
      enabledProviders: () => enabledProviders,
      resolveJudgeLevel: async (provider, level) => ({
        ok: true,
        provider,
        model: `${provider}-${level}-model`,
        effort: level === 'maximum' ? 'high' : 'medium',
      }),
      onChatEvent: (listener) => {
        chatListeners.add(listener);
        return () => {
          chatListeners.delete(listener);
        };
      },
      launchJudgeHelper: async (req) => {
        launchedRequests.push(req);
        return launchHandler(req);
      },
      disposeJudgeHelper: async (id) => {
        disposedHelpers.push(id);
      },
    };
    engine = new ScribeSynthesisEngine(deps);

    // Seed two scribes with host-stamped events, episodes, and recurring findings.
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

  it('keeps judge synthesis and shadow runs OFF by default for Dispatcher-initiated runs, and allows explicit user requests', async () => {
    // Autonomous Dispatcher-initiated judge run is refused by default.
    await expect(
      engine.runSynthesis({ mode: 'retrospective', initiatedBy: 'dispatcher' }),
    ).rejects.toThrow(ScribeSynthesisDisabledError);
    expect(launchedRequests).toHaveLength(0);

    // Autonomous Dispatcher-initiated shadow run is refused by default.
    await expect(
      engine.runShadowComparison({
        hypothesis: 'Check Codex vs Claude on CI cleanup',
        initiatedBy: 'dispatcher',
        candidates: [{ provider: 'codex-cli' }, { provider: 'claude-code' }],
      }),
    ).rejects.toThrow(ScribeSynthesisDisabledError);
    expect(launchedRequests).toHaveLength(0);

    // Explicit user request IS allowed without changing Settings.
    const userRun = await engine.runSynthesis({ mode: 'playbook', initiatedBy: 'user' });
    expect(userRun.status).toBe('completed');
    expect(userRun.initiatedBy).toBe('user');
    expect(userRun.applyMode).toBe('proposal_only');
    expect(userRun.autoApplied).toBe(false);
    expect(userRun.memoryMutated).toBe(false);
    // Dispatcher memory directory was never created or mutated.
    expect(fs.existsSync(path.join(tmpBase, 'dispatcher', 'memory'))).toBe(false);

    // Turning Scribe itself off blocks even user-initiated synthesis and shadow runs.
    scribeEnabled = false;
    await expect(
      engine.runSynthesis({ mode: 'playbook', initiatedBy: 'user' }),
    ).rejects.toThrow(ScribeSynthesisDisabledError);
  });

  it('computes zero-token host-stamped observational calibration with complete denominators and 2+ recurrence proposals', async () => {
    const summary = await engine.getCalibrationSummary();
    expect(launchedRequests).toHaveLength(0);
    expect(summary.memoryMutated).toBe(false);
    expect(summary.autoApplied).toBe(false);
    expect(summary.applyMode).toBe('proposal_only');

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

    // Single-instance finding alone is excluded by extractRecurringProposalCandidates.
    const single = extractRecurringProposalCandidates([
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
    ]);
    expect(single).toEqual([]);

    // Sanity-check pure report builder directly with zero-usage raw record -> 'unknown', never 0.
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

  it('rotates judge model families, blinds calibration inputs, unblinds outputs on host, and enforces 2+ recurrence proposals', async () => {
    synthesisEnabled = true;

    // Pass 1 (calibration mode -> blinded by default): picks claude-code (anthropic family).
    const pass1 = await engine.runSynthesis({ mode: 'calibration', initiatedBy: 'dispatcher', level: 'maximum' });
    expect(pass1.judge.provider).toBe('claude-code');
    expect(pass1.judge.family).toBe('anthropic');
    expect(pass1.judge.level).toBe('maximum');
    expect(pass1.blinded).toBe(true);
    expect(pass1.blindingNote).toBe(BLINDING_LIMITATION_NOTE);

    // Judge prompt MUST NOT leak real provider/model identities inside fenced payload!
    const sentPrompt = launchedRequests[0].prompt;
    expect(sentPrompt).toContain('Candidate A');
    expect(sentPrompt).toContain('Candidate B');
    expect(sentPrompt).not.toContain('gpt-5.4');
    expect(sentPrompt).not.toContain('claude-sonnet-4-6');
    expect(sentPrompt).not.toContain('codex-cli');
    expect(sentPrompt).not.toContain('claude-code');

    // Host-side unblinding restores real identities in returned summary, playbook, and proposals!
    expect(pass1.summary).toContain('claude-code/claude-sonnet-4-6');
    expect(pass1.summary).toContain('codex-cli/gpt-5.4');
    expect(pass1.proposals).toHaveLength(1); // sampleSize: 1 proposal rejected!
    expect(pass1.proposals[0]).toMatchObject({
      target: 'skill',
      sampleSize: 2,
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });
    expect(pass1.proposals[0].summary).toContain('codex-cli/gpt-5.4');
    expect(pass1.rejectedProposalReasons).toHaveLength(1);
    expect(pass1.rejectedProposalReasons[0]).toContain('sampleSize >= 2');

    // Absent chat usage events -> spend figures stay 'unknown', never 0!
    expect(pass1.spend.inputTokens).toBe('unknown');
    expect(pass1.spend.outputTokens).toBe('unknown');
    expect(pass1.spend.totalKnownTokens).toBe('unknown');
    expect(disposedHelpers).toHaveLength(1);

    // Pass 2 rotates to a different model family (codex-cli / openai).
    const pass2 = await engine.runSynthesis({ mode: 'retrospective', initiatedBy: 'dispatcher' });
    expect(pass2.judge.provider).toBe('codex-cli');
    expect(pass2.judge.family).toBe('openai');
    expect(pass2.judge.rotatedFromFamily).toBe('anthropic');
    expect(launchedRequests[1].sandbox).toBe('read-only');
    expect(launchedRequests[1].approvalPolicy).toBe('never');

    // Pass 3 rotates to github-copilot (copilot family).
    const pass3 = await engine.runSynthesis({ mode: 'playbook', initiatedBy: 'dispatcher' });
    expect(pass3.judge.provider).toBe('github-copilot');
    expect(pass3.judge.family).toBe('copilot');
  });

  it('enforces live token budget caps via onChatEvent and respects grants/cap/access ceiling', async () => {
    // Grant refusal blocks synthesis cleanly.
    helperAllowed = { ok: false, code: 'not_allowed', message: 'agent.create on my_helpers is Ask first' };
    await expect(
      engine.runSynthesis({ mode: 'playbook', initiatedBy: 'user' }),
    ).rejects.toThrow(ScribeSynthesisNotAllowedError);

    // Fixed Rule 2 access ceiling blocks requesting above caller's running Access.
    helperAllowed = { ok: true };
    callerAccess = 'auto_edit';
    await expect(
      engine.runSynthesis({ mode: 'playbook', initiatedBy: 'user', requestedAccess: 'full_access' }),
    ).rejects.toThrow(ScribeSynthesisNotAllowedError);

    // Token budget overflow aborts/disposes the helper and marks budget_exceeded.
    callerAccess = 'full_access';
    launchHandler = async (req) => {
      const helperAgentId = 'judge_over_budget';
      req.onHelperSpawned?.(helperAgentId);
      const emit = (ev: ChatEvent) => {
        for (const l of chatListeners) l(ev);
      };
      emit({ v: 2, seq: 1, type: 'turn_started', agentId: helperAgentId, sessionId: 's1', turnId: 't1', ts: nowMs + 10, data: { trigger: 'system' } });
      emit({
        v: 2,
        seq: 2,
        type: 'usage',
        agentId: helperAgentId,
        sessionId: 's1',
        turnId: 't1',
        ts: nowMs + 20,
        data: { scope: 'turn', tokens: { input: 5000, output: 1500 } },
      });
      emit({
        v: 2,
        seq: 3,
        type: 'turn_ended',
        agentId: helperAgentId,
        sessionId: 's1',
        turnId: 't1',
        ts: nowMs + 30,
        data: { stopReason: 'end_turn' },
      });
      return { helperAgentId, completed: true };
    };

    const over = await engine.runSynthesis({
      mode: 'retrospective',
      initiatedBy: 'user',
      budget: { maxTokens: 2000, maxTurns: 2, maxDurationMs: 30_000 },
    });
    expect(over.status).toBe('budget_exceeded');
    expect(over.budgetExceeded).toBe(true);
    expect(over.spend.inputTokens).toBe(5000);
    expect(over.spend.outputTokens).toBe(1500);
    expect(over.spend.totalKnownTokens).toBe(6500);
    expect(disposedHelpers).toContain('judge_over_budget');
  });

  it('runs opt-in budget-capped shadow comparison with host-side blinding and unknown absent spend', async () => {
    const res = await engine.runShadowComparison({
      hypothesis: 'Compare codex-cli vs claude-code on CI flake triage',
      initiatedBy: 'user',
      candidates: [
        { provider: 'codex-cli', model: 'gpt-5.4' },
        { provider: 'claude-code', model: 'claude-sonnet-4-6' },
      ],
      budget: { maxTurns: 2, maxDurationMs: 60_000, maxTokens: 20_000 },
    });

    expect(res.status).toBe('completed');
    expect(res.blinded).toBe(true);
    expect(res.candidates).toHaveLength(2);
    expect(res.candidates[0].candidateLabel).toBe('Candidate A');
    expect(res.candidates[1].candidateLabel).toBe('Candidate B');
    expect(res.candidates[0].spend.inputTokens).toBe('unknown');
    expect(res.totalSpend.totalKnownTokens).toBe('unknown');
    expect(res.applyMode).toBe('proposal_only');
    expect(res.autoApplied).toBe(false);
    expect(res.memoryMutated).toBe(false);
    expect(res.complementsAutoBurnForecast).toBe(true);
    expect(disposedHelpers).toHaveLength(2);
  });
});
