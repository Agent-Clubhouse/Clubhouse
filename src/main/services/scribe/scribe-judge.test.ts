import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { agentRegistry } from '../agent-registry';
import type { ScribeCollectedEvent } from './event-collector';
import { isTrackedScribePassHelper } from './scribe-helper-tracker';
import {
  DEFAULT_SHADOW_BUDGET,
  DEFAULT_SYNTHESIS_BUDGET,
  JudgeMessageCollector,
  MAX_SYNTHESIS_BUDGET,
  ScribeActiveJudgeHelperStore,
  ScribeJudgeEngine,
  ScribeSynthesisBudgetError,
  ScribeSynthesisDisabledError,
  ScribeSynthesisInvalidInputError,
  ScribeSynthesisNotAllowedError,
  VERIFIED_READ_ONLY_SANDBOX_PROVIDERS,
  buildJudgeSynthesisPrompt,
  buildShadowRunPrompt,
  defaultCheckJudgeExecutionPolicy,
  defaultCleanupJudgeWorkDir,
  defaultEnsureJudgeWorkDir,
  normalizeRunBudget,
  outputEndMarker,
  outputStartMarker,
  parseJudgeStructuredOutput,
  tokenTotalFromUsage,
  type ActiveJudgeHelperEntry,
  type ActiveJudgeHelperStore,
  type ScribeJudgeDeps,
  type ScribeJudgeLaunchRequest,
  type ScribeJudgeLaunchResult,
} from './scribe-judge';
import { publishChatEvent } from '../agent-runtime/chat-event-bus';
import { subscribeRunUsage } from '../agent-runtime/run-usage-meter';
import { getScribeRootPath, isPathContainedIn } from './scribe-paths';
import { ScribeStore } from './scribe-store';

function makeTurnEvent(
  seq: number,
  ts: number,
  opts: {
    agentId: string;
    projectId: string;
    provider: string;
    model: string;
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
      canonicalModelId: opts.model,
      effort: 'xhigh',
      contextWindow: {
        choice: '272k',
        usableTokens: 272_000,
        compactAtTokens: 217_600,
        usedTokens: 50_000,
      },
      routingMode: 'auto',
      routingReason: null,
    },
    matchedRegistrationIds: ['scribe-codex-1'],
    usage: {
      input: opts.inputTokens !== undefined ? opts.inputTokens : 1000,
      cachedInput: null,
      cacheWrite: null,
      output: opts.outputTokens !== undefined ? opts.outputTokens : 250,
      reasoning: null,
      source: 'provider_turn',
      dedup: 'none',
      scope: 'main',
      completeness: opts.inputTokens === null ? 'none' : 'partial',
      durationMs: 2000,
    },
  };
}

class MemoryActiveHelperStore implements ActiveJudgeHelperStore {
  entries: ActiveJudgeHelperEntry[] = [];
  async list(): Promise<ActiveJudgeHelperEntry[]> {
    return this.entries.map((e) => ({ ...e }));
  }
  async add(entry: ActiveJudgeHelperEntry): Promise<void> {
    this.entries = this.entries.filter((e) => e.helperAgentId !== entry.helperAgentId);
    this.entries.push({ ...entry });
  }
  async remove(helperAgentId: string): Promise<void> {
    this.entries = this.entries.filter((e) => e.helperAgentId !== helperAgentId);
  }
}

describe('Scribe Tier 2 structured return channel, prompt template rejection & budget helpers (#4758 PR B)', () => {
  it('collects streamed chunks, replaces on agent_message, ignores subagent messages, and parses last nonce block', () => {
    const nonce = 'nonce123456';
    const collector = new JudgeMessageCollector();

    collector.onEvent({
      v: 2,
      seq: 1,
      type: 'agent_message_chunk',
      agentId: 'j1',
      sessionId: 's1',
      ts: 1,
      data: { messageId: 'm1', text: `Echoing example: ${outputStartMarker(nonce)} {"bad":true} ${outputEndMarker(nonce)}\n` },
    });
    collector.onEvent({
      v: 2,
      seq: 2,
      type: 'agent_message_chunk',
      agentId: 'j1',
      sessionId: 's1',
      ts: 2,
      data: { messageId: 'sub1', text: 'SUBAGENT NOISE', subagentId: 'child-1' },
    });
    const validPayload = JSON.stringify({
      headline: 'Candidate A outperformed Candidate B',
      summary: 'Agent 1 had zero failures.',
      playbookSteps: ['Run gated checks first'],
      droppedApproaches: ['Unblinded retries'],
      proposals: [
        {
          target: 'skill',
          summary: 'Update retry workflow for Candidate A',
          confidence: 'confirmed',
          sampleSize: 2,
          evidenceRefs: [{ eventSeq: 1, agentId: 'Agent 1', provider: 'Candidate A' }],
        },
      ],
    });
    collector.onEvent({
      v: 2,
      seq: 3,
      type: 'agent_message_chunk',
      agentId: 'j1',
      sessionId: 's1',
      ts: 3,
      data: { messageId: 'm2', text: `partial ${outputStartMarker(nonce)}` },
    });
    collector.onEvent({
      v: 2,
      seq: 4,
      type: 'agent_message',
      agentId: 'j1',
      sessionId: 's1',
      ts: 4,
      data: {
        messageId: 'm2',
        text: `${outputStartMarker(nonce)}\n${validPayload}\n${outputEndMarker(nonce)}`,
      },
    });

    const collected = collector.text();
    expect(collected).not.toContain('SUBAGENT NOISE');

    const parsed = parseJudgeStructuredOutput(collected, nonce, 'synthesis');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.headline).toBe('Candidate A outperformed Candidate B');
      expect(parsed.value.playbookSteps).toEqual(['Run gated checks first']);
      expect(parsed.value.proposals).toHaveLength(1);
    }

    // Missing delimiter or malformed JSON fails cleanly (never fabricates fallback).
    expect(parseJudgeStructuredOutput('plain prose without markers', nonce, 'synthesis')).toEqual({
      ok: false,
      reason: 'judge_output_missing_end_delimiter',
    });
    expect(
      parseJudgeStructuredOutput(`${outputStartMarker(nonce)}{not json${outputEndMarker(nonce)}`, nonce, 'synthesis'),
    ).toEqual({
      ok: false,
      reason: 'judge_output_invalid_json',
    });
    expect(
      parseJudgeStructuredOutput(`${outputStartMarker(nonce)}{"winner":"bad"}${outputEndMarker(nonce)}`, nonce, 'shadow'),
    ).toEqual({
      ok: false,
      reason: 'judge_shadow_output_invalid_winner',
    });
  });

  it('rejects echoed synthesis and shadow prompt templates (#4897 review #10)', () => {
    const emptyDenom = {
      totalScribes: 0,
      totalPasses: 0,
      totalRawEvents: 0,
      totalTurns: 0,
      completedTurns: 0,
      failedTurns: 0,
      waitingEvents: 0,
      errorEvents: 0,
      stallEvents: 0,
      helperSnapshots: 0,
      totalFindings: 0,
      openFindings: 0,
      confirmedFindings: 0,
      hypothesisFindings: 0,
      byProject: {},
      byAgent: {},
    };
    const synthPrompt = buildJudgeSynthesisPrompt({
      dataNonce: 'data-1',
      outputNonce: 'out-synth',
      denominators: emptyDenom,
      buckets: [],
      episodes: [],
      findings: [],
      budget: DEFAULT_SYNTHESIS_BUDGET,
    });
    expect(parseJudgeStructuredOutput(synthPrompt, 'out-synth', 'synthesis')).toEqual({
      ok: false,
      reason: 'judge_output_placeholder_template',
    });

    const shadowPrompt = buildShadowRunPrompt({
      dataNonce: 'data-2',
      outputNonce: 'out-shadow',
      blindedHypothesis: 'Compare Candidate A and Candidate B',
      candidateAAlias: 'Candidate A',
      candidateBAlias: 'Candidate B',
      denominators: emptyDenom,
      buckets: [],
      findings: [],
      budget: DEFAULT_SHADOW_BUDGET,
    });
    expect(parseJudgeStructuredOutput(shadowPrompt, 'out-shadow', 'shadow')).toEqual({
      ok: false,
      reason: 'judge_shadow_output_invalid_winner',
    });
  });

  it('normalizes budgets with caps and no no-op maxTurns, and computes live token totals safely', () => {
    const clamped = normalizeRunBudget(
      { maxDurationMs: 999_999_999, maxTokens: 999_999_999 },
      DEFAULT_SYNTHESIS_BUDGET,
      MAX_SYNTHESIS_BUDGET,
    );
    expect(clamped).toEqual(MAX_SYNTHESIS_BUDGET);
    expect('maxTurns' in clamped).toBe(false);

    expect(() =>
      normalizeRunBudget({ maxTokens: 10 }, DEFAULT_SHADOW_BUDGET, MAX_SYNTHESIS_BUDGET),
    ).toThrow(ScribeSynthesisBudgetError);
    expect(() =>
      normalizeRunBudget({ maxDurationMs: 100 }, DEFAULT_SHADOW_BUDGET, MAX_SYNTHESIS_BUDGET),
    ).toThrow(ScribeSynthesisBudgetError);

    expect(tokenTotalFromUsage(undefined)).toBeNull();
    expect(tokenTotalFromUsage({})).toBeNull();
    expect(tokenTotalFromUsage({ input: 500, cachedInput: 200, output: 100, reasoning: 40 })).toBe(600);
    expect(tokenTotalFromUsage({ total: 1234, input: 500, output: 100 })).toBe(1234);
  });

  it('checks helperExecutionPolicy against approvalPolicy never and fails closed for callers below auto or with on-request (#4897 review #8)', () => {
    const testIds = ['disp-ask', 'disp-plan', 'disp-onreq', 'disp-auto', 'disp-full'];
    try {
      agentRegistry.register('disp-ask', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-ask', { freeAgentMode: false, permissionMode: 'auto', access: 'ask' });
      const askCheck = defaultCheckJudgeExecutionPolicy('disp-ask');
      expect(askCheck.ok).toBe(false);

      agentRegistry.register('disp-plan', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-plan', { freeAgentMode: false, permissionMode: 'auto', access: 'plan' });
      const planCheck = defaultCheckJudgeExecutionPolicy('disp-plan');
      expect(planCheck.ok).toBe(false);

      agentRegistry.register('disp-onreq', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-onreq', {
        freeAgentMode: true,
        permissionMode: 'auto',
        access: 'full_access',
        approvalPolicy: 'on-request',
      });
      const onReqCheck = defaultCheckJudgeExecutionPolicy('disp-onreq');
      expect(onReqCheck.ok).toBe(false);

      agentRegistry.register('disp-auto', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-auto', { freeAgentMode: false, permissionMode: 'auto', access: 'auto' });
      expect(defaultCheckJudgeExecutionPolicy('disp-auto')).toEqual({ ok: true });

      agentRegistry.register('disp-full', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-full', {
        freeAgentMode: true,
        permissionMode: 'auto',
        access: 'full_access',
        approvalPolicy: 'never',
      });
      expect(defaultCheckJudgeExecutionPolicy('disp-full')).toEqual({ ok: true });
    } finally {
      for (const id of testIds) agentRegistry.untrack(id);
    }
  });
});

describe('ScribeJudgeEngine (#4758 PR B — zero-token synthetic tests)', () => {
  let tmpBase: string;
  let store: ScribeStore;
  let activeHelperStore: MemoryActiveHelperStore;
  let clockNow: number;
  let pendingTimers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }>;
  let nextTimerId: number;

  const emitChat = (event: ChatEvent) => publishChatEvent(event);
  /** The meter measures a session only from its start, as the chat runtime publishes it. */
  const startChatSession = (agentId: string, sessionId: string) => emitChat({
    v: 2,
    seq: 0,
    type: 'session_started',
    agentId,
    sessionId,
    ts: clockNow,
    data: { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/judge', resumed: false, capabilities: {} },
  } as ChatEvent);

  function makeDeps(overrides: Partial<ScribeJudgeDeps> = {}): ScribeJudgeDeps {
    return {
      clock: {
        now: () => clockNow,
        setTimeout: (fn, ms) => {
          const entry = { id: nextTimerId++, fn, ms, cleared: false };
          pendingTimers.push(entry);
          return entry;
        },
        clearTimeout: (handle) => {
          const entry = handle as { cleared: boolean } | undefined;
          if (entry) entry.cleared = true;
        },
      },
      store,
      activeHelperStore,
      subscribeRunUsage,
      isScribeEnabled: () => true,
      isSynthesisEnabled: () => true,
      isShadowRunsEnabled: () => true,
      enabledProviders: () => ['codex-cli', 'claude-code'],
      supportsReadOnlySandbox: (p) => VERIFIED_READ_ONLY_SANDBOX_PROVIDERS.has(p),
      resolveJudgeModel: async (provider) => ({ ok: true, provider, model: 'gpt-5.4-mini', effort: 'medium' }),
      checkHelperCreationAllowed: async () => ({ ok: true }),
      checkExecutionPolicyAllowed: () => ({ ok: true }),
      verifyScribeHelper: async () => 'scribe_judge',
      launchJudgeHelper: async (req) => {
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: req.kind === 'synthesis'
            ? {
                headline: 'Candidate A leads on Agent 1',
                summary: 'Scribe 1 observed clean passes in Project 1.',
                playbookSteps: ['Use bounded gates'],
                droppedApproaches: ['Unbounded retries'],
                proposals: [
                  {
                    target: 'skill',
                    summary: 'Add retry hint for Candidate A on Agent 1',
                    rationale: 'Recurring twice in Project 1',
                    confidence: 'confirmed',
                    sampleSize: 2,
                    evidenceRefs: [{ eventSeq: 1, agentId: 'Agent 1', projectId: 'Project 1', provider: 'Candidate A' }],
                  },
                ],
              }
            : {
                winner: 'candidate_a',
                confidence: 'confirmed',
                summary: 'Candidate A beat Candidate B on stability.',
                rationale: 'Lower failure rate across Scribe 1.',
                proposals: [],
              },
        };
      },
      disposeJudgeHelper: vi.fn(async () => {}),
      ensureWorkDir: defaultEnsureJudgeWorkDir,
      cleanupWorkDir: defaultCleanupJudgeWorkDir,
      agentDisplayName: (id) => (id === 'durable_worker_1' ? 'mbp-frontend-pilot' : undefined),
      allAgentDisplayNames: () => [
        { agentId: 'durable_worker_1', displayName: 'mbp-frontend-pilot' },
        { agentId: 'durable_worker_2', displayName: 'Codex Reviewer' },
      ],
      ...overrides,
    };
  }

  beforeEach(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scribe-judge-test-'));
    clockNow = Date.parse('2026-12-06T09:00:00.000Z');
    pendingTimers = [];
    nextTimerId = 1;
    activeHelperStore = new MemoryActiveHelperStore();
    store = new ScribeStore({ baseDir: tmpBase, now: () => clockNow });

    await store.registerScribe({ id: 'scribe-codex-1', title: 'Codex Watch', status: 'active' });
    await store.appendRawEvent('scribe-codex-1', makeTurnEvent(1, clockNow - 5000, {
      agentId: 'durable_worker_1',
      projectId: 'proj-secret-alpha',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      outcome: 'completed',
    }));
    await store.appendRawEvent('scribe-codex-1', makeTurnEvent(2, clockNow - 3000, {
      agentId: 'durable_worker_1',
      projectId: 'proj-secret-alpha',
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      outcome: 'failed',
    }));
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-codex-1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 2,
      summary: 'mbp-frontend-pilot tried sonnet and opus in proj-secret-alpha while Codex Reviewer ran codex.',
      observedCounts: { events: 2, turns: 2, failures: 1 },
      openThreads: ['Compare gpt vs claude on mbp-frontend-pilot'],
      evidenceRefs: [
        {
          eventSeq: 1,
          eventId: 'evt-secret-1',
          agentId: 'durable_worker_1',
          projectId: 'proj-secret-alpha',
          provider: 'codex-cli',
          model: 'gpt-5.4',
          effort: 'xhigh',
          contextWindow: '272k',
        },
      ],
      findingIds: [],
    });
    await store.emitFinding({
      scribeId: 'scribe-codex-1',
      signatureKey: 'gate-retry',
      severity: 'warning',
      category: 'friction',
      confidence: 'confirmed',
      sampleSize: 2,
      title: 'sonnet stalled on mbp-frontend-pilot',
      summary: 'Codex Reviewer and mbp-frontend-pilot retried gemini and claude-sonnet-4-6 in proj-secret-alpha.',
      evidenceRefs: [
        {
          eventSeq: 2,
          eventId: 'evt-secret-2',
          agentId: 'durable_worker_1',
          projectId: 'proj-secret-alpha',
          provider: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          contextWindow: '1m',
        },
      ],
    });
  });

  afterEach(() => {
    removeTestTempDirSync(tmpBase);
  });

  it('requires config toggles to be ON regardless of initiator (off by default, zero tokens spent)', async () => {
    const launchSpy = vi.fn();
    const engine = new ScribeJudgeEngine(makeDeps({
      isSynthesisEnabled: () => false,
      isShadowRunsEnabled: () => false,
      launchJudgeHelper: launchSpy,
    }));

    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisDisabledError', code: 'synthesis_disabled' });
    await expect(engine.runSynthesis({ initiator: 'host_user_ui', callerAgentId: 'dispatcher' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisDisabledError', code: 'synthesis_disabled' });

    await expect(
      engine.runShadowComparison({
        initiator: 'mcp_agent',
        callerAgentId: 'dispatcher',
        hypothesis: 'Check candidate performance',
        candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
        candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
      }),
    ).rejects.toMatchObject({ name: 'ScribeSynthesisDisabledError', code: 'shadow_runs_disabled' });

    expect(launchSpy).not.toHaveBeenCalled();

    const masterOffEngine = new ScribeJudgeEngine(makeDeps({
      isScribeEnabled: () => false,
      launchJudgeHelper: launchSpy,
    }));
    await expect(masterOffEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toBeInstanceOf(ScribeSynthesisDisabledError);
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('enforces concurrency cap atomically across 5 parallel calls and passes reserved spawns to controller-helper cap (#4897 review #2)', async () => {
    const resolvers: Array<() => void> = [];
    const seenPendingCounts: number[] = [];
    const launchSpy = vi.fn(async (req: ScribeJudgeLaunchRequest): Promise<ScribeJudgeLaunchResult> => {
      req.onHelperSpawned?.(`judge-${req.runId}`);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      return {
        helperAgentId: `judge-${req.runId}`,
        completed: true,
        output: { headline: 'Parallel done', summary: 'Completed cleanly', proposals: [] },
      };
    });

    const engine = new ScribeJudgeEngine(makeDeps({
      checkHelperCreationAllowed: async (_callerId, pendingReserved = 0) => {
        seenPendingCounts.push(pendingReserved);
        return { ok: true };
      },
      launchJudgeHelper: launchSpy,
    }));

    // Fire 5 parallel calls simultaneously before any await settles.
    const calls = Array.from({ length: 5 }, () =>
      engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }),
    );
    const settled = await Promise.allSettled(
      calls.map((p, idx) => (idx >= 2 ? p : Promise.resolve('in_flight'))),
    );

    // Calls 3, 4, 5 MUST reject immediately with concurrency_cap.
    for (const idx of [2, 3, 4]) {
      const s = settled[idx];
      expect(s.status).toBe('rejected');
      if (s.status === 'rejected') {
        expect(s.reason).toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'concurrency_cap' });
      }
    }

    // Wait deterministically for the 2 admitted calls to reach launchJudgeHelper.
    await vi.waitFor(() => {
      expect(launchSpy).toHaveBeenCalledTimes(2);
    });
    // Second parallel call saw pendingReservedSpawns === 1 so controller-helper cap cannot be bypassed!
    expect(seenPendingCounts).toEqual([0, 1]);

    // Release both in-flight calls and verify slot release allows a subsequent call.
    for (const resolve of resolvers) resolve();
    const firstTwo = await Promise.all([calls[0], calls[1]]);
    expect(firstTwo.every((r) => r.status === 'completed')).toBe(true);
  });

  it('performs full cleanup on a late spawn arriving after abort (#4897 review #3)', async () => {
    const disposed: string[] = [];
    let fireLateSpawn: ((id: string) => void) | null = null;
    let capturedSignal: AbortSignal | null = null;

    const engine = new ScribeJudgeEngine(makeDeps({
      disposeJudgeHelper: async (id) => {
        disposed.push(id);
      },
      launchJudgeHelper: async (req) => {
        capturedSignal = req.signal;
        fireLateSpawn = req.onHelperSpawned ?? null;
        return new Promise<ScribeJudgeLaunchResult>(() => {});
      },
    }));

    const runPromise = engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    await vi.waitFor(() => {
      expect(capturedSignal).not.toBeNull();
      expect(fireLateSpawn).not.toBeNull();
    });

    // Abort the run BEFORE onHelperSpawned has fired.
    engine.stop();
    const res = await runPromise;
    expect(res.status).toBe('failed');
    expect(res.error).toBe('judge_engine_stopped');
    expect(capturedSignal?.aborted).toBe(true);

    // Now simulate a late durable creation finishing after finally ran.
    fireLateSpawn?.('late-judge-helper-77');
    await vi.waitFor(async () => {
      expect(disposed).toEqual(['late-judge-helper-77']);
      expect(await activeHelperStore.list()).toEqual([]);
      expect(isTrackedScribePassHelper('late-judge-helper-77')).toBe(false);
    });
  });

  it('fails closed on missing callerAgentId, execution policy refusal, unsandboxed/disabled providers, and places workDir outside Scribe root and deletes it after run (#4897 review #5, #6, #8)', async () => {
    const capturedRequests: ScribeJudgeLaunchRequest[] = [];
    const engine = new ScribeJudgeEngine(makeDeps({
      enabledProviders: () => ['codex-cli', 'claude-code'],
      launchJudgeHelper: async (req) => {
        capturedRequests.push(req);
        // Verify ephemeral workDir exists during run and is OUTSIDE <baseDir>/scribe/.
        expect(fs.existsSync(req.workDir)).toBe(true);
        expect(isPathContainedIn(getScribeRootPath(tmpBase), req.workDir)).toBe(false);
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: { headline: 'OK', summary: 'All good', proposals: [] },
        };
      },
    }));

    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: '' }))
      .rejects.toBeInstanceOf(ScribeSynthesisNotAllowedError);
    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: '' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'not_allowed' });

    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher', preferredProvider: 'unknown-cli' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'invalid_provider' });

    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher', preferredProvider: 'claude-code' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'sandbox_required' });

    const policyRefusedEngine = new ScribeJudgeEngine(makeDeps({
      checkExecutionPolicyAllowed: () => ({ ok: false, message: 'Caller policy on-request refuses approvalPolicy never.' }),
    }));
    await expect(policyRefusedEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'execution_policy_refused' });

    const noSandboxEngine = new ScribeJudgeEngine(makeDeps({
      enabledProviders: () => ['claude-code', 'copilot-cli'],
    }));
    await expect(noSandboxEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'sandbox_required' });

    const res = await engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    expect(res.status).toBe('completed');
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]).toMatchObject({
      provider: 'codex-cli',
      access: 'plan',
      freeAgentMode: false,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      scribe: true,
      scribeJudge: true,
      scribeTargets: [],
      freshContext: true,
    });
    // Ephemeral workDir MUST be deleted after the run completes.
    expect(fs.existsSync(capturedRequests[0].workDir)).toBe(false);
  });

  it('blinds display names, bare family words, scribeId, projectId, eventId, and denominators before judge sees prompt, and unblinds strictly on host', async () => {
    let seenPrompt = '';
    const engine = new ScribeJudgeEngine(makeDeps({
      launchJudgeHelper: async (req) => {
        seenPrompt = req.prompt;
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: {
            headline: 'Candidate A outperformed Candidate B on Agent 1',
            summary: 'Scribe 1 observed zero errors in Project 1.',
            playbookSteps: ['Check Agent 1 in Project 1'],
            droppedApproaches: ['Retrying Candidate B'],
            proposals: [
              {
                target: 'skill',
                summary: 'Prefer Candidate A workflow for Agent 1',
                rationale: 'Backed by Scribe 1 in Project 1',
                confidence: 'confirmed',
                sampleSize: 2,
                evidenceRefs: [{ eventSeq: 1, eventId: 'Event 1', agentId: 'Agent 1', projectId: 'Project 1', provider: 'Candidate A' }],
              },
            ],
          },
        };
      },
    }));

    const result = await engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    expect(result.status).toBe('completed');

    expect(seenPrompt).not.toMatch(
      /codex-cli|claude-code|claude-sonnet-4-6|gpt-5\.4|durable_worker_1|mbp-frontend-pilot|Codex Reviewer|scribe-codex-1|proj-secret-alpha|evt-secret-1|evt-secret-2|\bsonnet\b|\bopus\b|\bcodex\b|\bgemini\b|\bgpt\b|\bclaude\b|\bxhigh\b|\b272k\b/i,
    );
    expect(seenPrompt).toContain('Candidate A');
    expect(seenPrompt).toContain('Agent 1');
    expect(seenPrompt).toContain('Project 1');
    expect(seenPrompt).toContain('Scribe 1');

    expect(result.headline).toContain('codex-cli/gpt-5.4');
    expect(result.headline).toContain('durable_worker_1');
    expect(result.summary).toContain('scribe-codex-1');
    expect(result.summary).toContain('proj-secret-alpha');
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });
    expect(result.applyMode).toBe('proposal_only');
    expect(result.autoApplied).toBe(false);
    expect(result.memoryMutated).toBe(false);
    // No usage chat events emitted -> absent token counts remain 'unknown' and tokenCapEnforced is false.
    expect(result.tokenCapEnforced).toBe(false);
    expect(result.spend.inputTokens).toBe('unknown');
    expect(result.spend.totalKnownTokens).toBe('unknown');
  });

  it('surfaces honest failed status when judge output is missing or unparseable (no silent fallback)', async () => {
    const engine = new ScribeJudgeEngine(makeDeps({
      launchJudgeHelper: async (req) => {
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: false,
          error: 'judge_output_missing_end_delimiter',
        };
      },
    }));

    const result = await engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    expect(result.status).toBe('failed');
    expect(result.error).toBe('judge_output_missing_end_delimiter');
    expect(result.headline).toBeNull();
    expect(result.summary).toBeNull();
    expect(result.proposals).toEqual([]);
  });

  it('enforces maxTokens LIVE across multiple threads before turn_ended, reports max(samples, live), and aborts on missing usage timeout (#4897 review #4)', async () => {
    const disposeSpy = vi.fn(async () => {});

    // 1. Multi-thread live usage exceeding budget mid-turn before turn_ended.
    const multiThreadEngine = new ScribeJudgeEngine(makeDeps({
      disposeJudgeHelper: disposeSpy,
      launchJudgeHelper: async (req) => {
        const helperId = `judge-live-${req.runId}`;
        req.onHelperSpawned?.(helperId);
        queueMicrotask(() => {
          startChatSession(helperId, 's-live');
          emitChat({
            v: 2,
            seq: 1,
            type: 'usage',
            agentId: helperId,
            sessionId: 's-live',
            ts: clockNow + 100,
            data: { scope: 'session', threadId: 'main', tokens: { input: 700, output: 100 } },
          });
          emitChat({
            v: 2,
            seq: 2,
            type: 'usage',
            agentId: helperId,
            sessionId: 's-live',
            ts: clockNow + 200,
            data: { scope: 'session', threadId: 'child', tokens: { input: 1200, output: 300 } },
          });
        });
        return new Promise<ScribeJudgeLaunchResult>(() => {});
      },
    }));

    const multiRes = await multiThreadEngine.runSynthesis({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      budget: { maxTokens: 2000, maxDurationMs: 60_000 },
    });

    expect(multiRes.status).toBe('budget_exceeded');
    expect(multiRes.tokenCapEnforced).toBe(true);
    expect(multiRes.error).toMatch(/token_budget_exceeded/i);
    // Sum across BOTH threads (700+100 + 1200+300 = 2300), never under-reporting just one thread!
    expect(multiRes.spend.inputTokens).toBe(1900);
    expect(multiRes.spend.outputTokens).toBe(400);
    expect(multiRes.spend.totalKnownTokens).toBe(2300);
    expect(disposeSpy).toHaveBeenCalled();

    // 2. No usage figure ever arrives -> bounded usage timeout aborts with tokenCapEnforced:false and spend:'unknown'.
    pendingTimers = [];
    const silentUsageEngine = new ScribeJudgeEngine(makeDeps({
      usageTimeoutMs: 5_000,
      launchJudgeHelper: async (req) => {
        req.onHelperSpawned?.(`judge-silent-${req.runId}`);
        return new Promise<ScribeJudgeLaunchResult>(() => {});
      },
    }));

    const silentPromise = silentUsageEngine.runSynthesis({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      budget: { maxTokens: 5_000, maxDurationMs: 60_000 },
    });
    await vi.waitFor(() => {
      expect(pendingTimers.find((t) => !t.cleared && t.ms === 5_000)).toBeDefined();
    });
    const usageTimeoutTimer = pendingTimers.find((t) => !t.cleared && t.ms === 5_000)!;
    usageTimeoutTimer.fn();

    const silentRes = await silentPromise;
    expect(silentRes.status).toBe('budget_exceeded');
    expect(silentRes.error).toBe('usage_unreported_timeout');
    expect(silentRes.tokenCapEnforced).toBe(false);
    expect(silentRes.spend.totalKnownTokens).toBe('unknown');

    // 3. Usage timer MUST NOT start before helper spawns, and re-arms on first turn_started after boot.
    pendingTimers = [];
    let fireSpawn!: (id: string) => void;
    const bootDelayEngine = new ScribeJudgeEngine(makeDeps({
      usageTimeoutMs: 5_000,
      launchJudgeHelper: async (req) => {
        fireSpawn = req.onHelperSpawned!;
        return new Promise<ScribeJudgeLaunchResult>(() => {});
      },
    }));

    const bootPromise = bootDelayEngine.runSynthesis({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      budget: { maxTokens: 5_000, maxDurationMs: 60_000 },
    });
    await vi.waitFor(() => {
      expect(fireSpawn).toBeDefined();
    });
    // Before onHelperSpawned: only the 60s duration timer exists — NO 5s usage timer yet!
    expect(pendingTimers.filter((t) => !t.cleared && t.ms === 5_000)).toHaveLength(0);

    // Helper spawns -> first 5s usage timer arms.
    fireSpawn('judge-boot-1');
    const spawnTimer = pendingTimers.find((t) => !t.cleared && t.ms === 5_000);
    expect(spawnTimer).toBeDefined();

    // First turn_started arrives after boot -> clears spawn timer and arms a fresh 5s usage timer.
    startChatSession('judge-boot-1', 's-boot');
    emitChat({
      v: 2,
      seq: 1,
      type: 'turn_started',
      agentId: 'judge-boot-1',
      sessionId: 's-boot',
      turnId: 't-1',
      ts: clockNow + 500,
      data: { trigger: 'system' },
    });
    expect(spawnTimer!.cleared).toBe(true);
    const turnTimer = pendingTimers.find((t) => !t.cleared && t.ms === 5_000);
    expect(turnTimer).toBeDefined();
    expect(turnTimer).not.toBe(spawnTimer);

    // Firing the re-armed turn timer aborts cleanly.
    turnTimer!.fn();
    const bootRes = await bootPromise;
    expect(bootRes.status).toBe('budget_exceeded');
    expect(bootRes.error).toBe('usage_unreported_timeout');
  });

  it('counts a repeated turn once and takes the larger of turn sum and session total through the shared meter (#5471)', async () => {
    const engine = new ScribeJudgeEngine(makeDeps({
      launchJudgeHelper: async (req) => {
        const helperId = `judge-meter-${req.runId}`;
        req.onHelperSpawned?.(helperId);
        startChatSession(helperId, 's-meter');
        const event = { v: 2 as const, agentId: helperId, sessionId: 's-meter', ts: clockNow };
        const turn = (turnId: string, input: number, output: number) => {
          emitChat({ ...event, seq: 1, turnId, type: 'turn_started', data: { trigger: 'system' } });
          emitChat({ ...event, seq: 2, turnId, type: 'usage', data: { scope: 'turn', tokens: { input, output } } });
          const ended: ChatEvent = { ...event, seq: 3, turnId, type: 'turn_ended', data: { stopReason: 'end_turn', usage: { input, output } } };
          emitChat(ended);
          emitChat(ended);
        };
        turn('t-1', 900, 150);
        turn('t-2', 300, 50);
        // Cumulative for the same two turns: never added to their sum.
        emitChat({ ...event, seq: 4, type: 'usage', data: { scope: 'session', threadId: 'main', tokens: { input: 1_000, output: 200 } } });
        return { helperAgentId: helperId, completed: true, output: { headline: 'Done', summary: 'Measured.', proposals: [] } };
      },
    }));

    const res = await engine.runSynthesis({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      budget: { maxTokens: 5_000, maxDurationMs: 60_000 },
    });

    expect(res.status).toBe('completed');
    expect(res.tokenCapEnforced).toBe(true);
    expect(res.spend.inputTokens).toBe(1_200);
    expect(res.spend.outputTokens).toBe(200);
    expect(res.spend.totalKnownTokens).toBe(1_400);
  });

  it('validates shadow inputs with ScribeSynthesisInvalidInputError and blinds shadow hypothesis text before reaching judge (#4897 review #12)', async () => {
    let seenPrompt = '';
    const engine = new ScribeJudgeEngine(makeDeps({
      launchJudgeHelper: async (req) => {
        seenPrompt = req.prompt;
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: {
            winner: 'candidate_a',
            confidence: 'confirmed',
            summary: 'Candidate A was steadier than Candidate B for Agent 1.',
            rationale: 'Fewer failed turns in Project 1.',
            proposals: [],
          },
        };
      },
    }));

    await expect(
      engine.runShadowComparison({
        initiator: 'mcp_agent',
        callerAgentId: 'dispatcher',
        hypothesis: '   ',
        candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
        candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
      }),
    ).rejects.toBeInstanceOf(ScribeSynthesisInvalidInputError);

    const res = await engine.runShadowComparison({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      hypothesis: 'Does codex-cli/gpt-5.4 outperform claude-code/claude-sonnet-4-6 (sonnet) for mbp-frontend-pilot on proj-secret-alpha?',
      candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
      candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
    });

    expect(res.status).toBe('completed');
    expect(seenPrompt).not.toMatch(/codex-cli|gpt-5\.4|claude-code|claude-sonnet-4-6|\bsonnet\b|mbp-frontend-pilot|proj-secret-alpha/i);
    expect(seenPrompt).toContain('Candidate A');
    expect(seenPrompt).toContain('Candidate B');

    expect(res.winner).toBe('candidate_a');
    expect(res.winnerResolved).toEqual({ provider: 'codex-cli', model: 'gpt-5.4' });
    expect(res.summary).toContain('codex-cli/gpt-5.4');
    expect(res.summary).toContain('claude-code/claude-sonnet-4-6');
    expect(res.summary).toContain('durable_worker_1');
    expect(res.applyMode).toBe('proposal_only');
    expect(res.autoApplied).toBe(false);
    expect(res.memoryMutated).toBe(false);
  });

  it('persists active judge helpers on disk, reaps orphans with 3-state judge verification, and disposes in-flight helpers on stop()', async () => {
    const scribeRoot = path.join(tmpBase, 'scribe');
    const diskStore = new ScribeActiveJudgeHelperStore(scribeRoot);
    await diskStore.add({ helperAgentId: 'orphan-judge', kind: 'synthesis', startedAt: clockNow - 10_000 });
    await diskStore.add({ helperAgentId: 'orphan-regular-scribe', kind: 'shadow', startedAt: clockNow - 9_000 });
    await diskStore.add({ helperAgentId: 'orphan-unknown', kind: 'synthesis', startedAt: clockNow - 8_000 });
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual([
      'orphan-judge',
      'orphan-regular-scribe',
      'orphan-unknown',
    ]);

    const disposed: string[] = [];
    const reapEngine = new ScribeJudgeEngine(makeDeps({
      activeHelperStore: diskStore,
      verifyScribeHelper: async (id) => {
        if (id === 'orphan-judge') return 'scribe_judge';
        if (id === 'orphan-regular-scribe') return 'not_scribe_judge';
        throw new Error('EIO transient read error');
      },
      disposeJudgeHelper: async (id) => {
        disposed.push(id);
      },
    }));

    await reapEngine.reapOrphanedHelpers();
    expect(disposed).toEqual(['orphan-judge']);
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual(['orphan-unknown']);

    const stopDisposed: string[] = [];
    const stopEngine = new ScribeJudgeEngine(makeDeps({
      activeHelperStore: diskStore,
      disposeJudgeHelper: async (id) => {
        stopDisposed.push(id);
      },
      launchJudgeHelper: async (req) => {
        req.onHelperSpawned?.('in-flight-judge-1');
        return new Promise<ScribeJudgeLaunchResult>(() => {});
      },
    }));

    const runPromise = stopEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    await vi.waitFor(async () => {
      const entries = await diskStore.list();
      expect(entries.some((e) => e.helperAgentId === 'in-flight-judge-1')).toBe(true);
    });
    stopEngine.stop();
    const res = await runPromise;

    expect(res.status).toBe('failed');
    expect(res.error).toBe('judge_engine_stopped');
    expect(stopDisposed).toContain('in-flight-judge-1');
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual(['orphan-unknown']);
  });

  it('releases concurrency slots after a never-settling spawn is aborted and preserves persisted entries when dispose throws (#4897 final #1 & #2)', async () => {
    const scribeRoot = path.join(tmpBase, 'scribe');
    const diskStore = new ScribeActiveJudgeHelperStore(scribeRoot);
    // Await the writes themselves: both are real, flushed disk writes, which a
    // slow runner can take longer over than a polling deadline allows.
    const add = diskStore.add.bind(diskStore);
    let added = 0;
    let markBothPersisted!: () => void;
    const bothPersisted = new Promise<void>((resolve) => { markBothPersisted = resolve; });
    vi.spyOn(diskStore, 'add').mockImplementation(async (entry) => {
      await add(entry);
      if (++added === 2) markBothPersisted();
    });

    // 1. Never-settling spawn + abort with failing dispose: run MUST return, slot MUST release,
    //    AND persisted entry MUST remain on disk because dispose threw!
    let shouldFailDispose = true;
    let shouldStallLaunch = true;
    const engine = new ScribeJudgeEngine(makeDeps({
      activeHelperStore: diskStore,
      verifyScribeHelper: async () => 'scribe_judge',
      disposeJudgeHelper: async () => {
        if (shouldFailDispose) throw new Error('Failed to dispose Scribe judge helper: EBUSY');
      },
      launchJudgeHelper: async (req) => {
        req.onHelperSpawned?.(`judge-${req.runId}`);
        if (shouldStallLaunch) {
          return new Promise<ScribeJudgeLaunchResult>(() => {});
        }
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: { headline: 'Recovered', summary: 'Slot was released cleanly.', proposals: [] },
        };
      },
    }));

    const stalledRun1 = engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    const stalledRun2 = engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    await bothPersisted;
    expect(await diskStore.list()).toHaveLength(2);

    // Abort both stalled runs while both concurrency slots are occupied.
    engine.stop();
    const [r1, r2] = await Promise.all([stalledRun1, stalledRun2]);
    expect(r1.status).toBe('failed');
    expect(r2.status).toBe('failed');

    // Because dispose threw, BOTH helpers MUST stay persisted for startup reaping!
    const persistedAfterFailedDispose = (await diskStore.list()).map((e) => e.helperAgentId);
    expect(persistedAfterFailedDispose).toHaveLength(2);

    // Reaping while dispose still throws MUST keep both persisted entries intact.
    await engine.reapOrphanedHelpers();
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toHaveLength(2);

    // Once dispose succeeds, reaping clears both entries cleanly.
    shouldFailDispose = false;
    await engine.reapOrphanedHelpers();
    expect(await diskStore.list()).toEqual([]);

    // Concurrency slots were released by the aborted stalled runs -> a new run succeeds immediately!
    shouldStallLaunch = false;
    const r3 = await engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' });
    expect(r3.status).toBe('completed');
    expect(r3.headline).toBe('Recovered');
  });
});
