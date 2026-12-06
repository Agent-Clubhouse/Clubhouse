import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { ScribeCollectedEvent } from './event-collector';
import {
  DEFAULT_SHADOW_BUDGET,
  DEFAULT_SYNTHESIS_BUDGET,
  JudgeMessageCollector,
  MAX_SYNTHESIS_BUDGET,
  ScribeActiveJudgeHelperStore,
  ScribeJudgeEngine,
  ScribeSynthesisBudgetError,
  ScribeSynthesisDisabledError,
  ScribeSynthesisNotAllowedError,
  VERIFIED_READ_ONLY_SANDBOX_PROVIDERS,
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

describe('Scribe Tier 2 structured return channel & budget helpers (#4758 PR B)', () => {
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
});

describe('ScribeJudgeEngine (#4758 PR B — zero-token synthetic tests)', () => {
  let tmpBase: string;
  let store: ScribeStore;
  let activeHelperStore: MemoryActiveHelperStore;
  let chatListeners: Set<(event: ChatEvent) => void>;
  let clockNow: number;
  let pendingTimers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }>;
  let nextTimerId: number;

  const emitChat = (event: ChatEvent) => {
    for (const fn of [...chatListeners]) fn(event);
  };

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
      onChatEvent: (listener) => {
        chatListeners.add(listener);
        return () => chatListeners.delete(listener);
      },
      isScribeEnabled: () => true,
      isSynthesisEnabled: () => true,
      isShadowRunsEnabled: () => true,
      enabledProviders: () => ['codex-cli', 'claude-code'],
      supportsReadOnlySandbox: (p) => VERIFIED_READ_ONLY_SANDBOX_PROVIDERS.has(p),
      resolveJudgeModel: async (provider) => ({ ok: true, provider, model: 'gpt-5.4-mini', effort: 'medium' }),
      checkHelperCreationAllowed: async () => ({ ok: true }),
      verifyScribeHelper: async () => 'scribe',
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
      ensureWorkDir: async (runId) => path.join(tmpBase, 'scribe', 'work', 'judge', runId),
      agentDisplayName: (id) => (id === 'durable_worker_1' ? 'mbp-frontend-pilot' : undefined),
      allAgentDisplayNames: () => [
        { agentId: 'durable_worker_1', displayName: 'mbp-frontend-pilot' },
        { agentId: 'durable_worker_2', displayName: 'Codex Reviewer' },
      ],
      ...overrides,
    };
  }

  beforeEach(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scribe-judge-'));
    clockNow = Date.parse('2026-12-06T09:00:00.000Z');
    chatListeners = new Set();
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

  it('requires Settings toggles to be ON regardless of initiator (off by default, zero tokens spent)', async () => {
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

    // Master Scribe off also blocks both.
    const masterOffEngine = new ScribeJudgeEngine(makeDeps({
      isScribeEnabled: () => false,
      launchJudgeHelper: launchSpy,
    }));
    await expect(masterOffEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toBeInstanceOf(ScribeSynthesisDisabledError);
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('fails closed on missing callerAgentId, rejects unsandboxed or disabled providers, and always forces read-only plan access', async () => {
    const capturedRequests: ScribeJudgeLaunchRequest[] = [];
    const engine = new ScribeJudgeEngine(makeDeps({
      enabledProviders: () => ['codex-cli', 'claude-code'],
      launchJudgeHelper: async (req) => {
        capturedRequests.push(req);
        req.onHelperSpawned?.(`judge-${req.runId}`);
        return {
          helperAgentId: `judge-${req.runId}`,
          completed: true,
          output: { headline: 'OK', summary: 'All good', proposals: [] },
        };
      },
    }));

    // Missing/empty callerAgentId MUST refuse, never default to full_access.
    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: '' }))
      .rejects.toBeInstanceOf(ScribeSynthesisNotAllowedError);
    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: '' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'not_allowed' });

    // Disabled/unknown preferredProvider MUST be refused.
    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher', preferredProvider: 'unknown-cli' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'invalid_provider' });

    // Enabled provider without verified read-only sandbox (claude-code) MUST be refused.
    await expect(engine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher', preferredProvider: 'claude-code' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'sandbox_required' });

    // If NO enabled provider supports verified read-only sandbox, refuse cleanly.
    const noSandboxEngine = new ScribeJudgeEngine(makeDeps({
      enabledProviders: () => ['claude-code', 'github-copilot'],
    }));
    await expect(noSandboxEngine.runSynthesis({ initiator: 'mcp_agent', callerAgentId: 'dispatcher' }))
      .rejects.toMatchObject({ name: 'ScribeSynthesisNotAllowedError', code: 'sandbox_required' });

    // Valid sandboxed run forces access='plan', freeAgentMode=false, sandbox='read-only', approvalPolicy='never'.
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
      freshContext: true,
    });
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

    // Prompt MUST NOT leak provider, model, bare family words, agent IDs/display names, scribeId, projectId, eventId, effort, or contextWindow.
    expect(seenPrompt).not.toMatch(
      /codex-cli|claude-code|claude-sonnet-4-6|gpt-5\.4|durable_worker_1|mbp-frontend-pilot|Codex Reviewer|scribe-codex-1|proj-secret-alpha|evt-secret-1|evt-secret-2|\bsonnet\b|\bopus\b|\bcodex\b|\bgemini\b|\bgpt\b|\bclaude\b|\bxhigh\b|\b272k\b/i,
    );
    expect(seenPrompt).toContain('Candidate A');
    expect(seenPrompt).toContain('Agent 1');
    expect(seenPrompt).toContain('Project 1');
    expect(seenPrompt).toContain('Scribe 1');

    // Host unblinds output cleanly and enforces proposal-only + absent spend as 'unknown'.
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
    // No usage chat events emitted -> absent token counts MUST remain 'unknown', never 0.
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

  it('enforces maxTokens LIVE on usage events BEFORE turn_ended and disposes immediately', async () => {
    const disposeSpy = vi.fn(async () => {});
    let launchResolved = false;

    const engine = new ScribeJudgeEngine(makeDeps({
      disposeJudgeHelper: disposeSpy,
      launchJudgeHelper: async (req) => {
        const helperId = `judge-live-${req.runId}`;
        req.onHelperSpawned?.(helperId);
        // Never emits turn_ended — emits a live usage event exceeding budget.maxTokens (2000)!
        queueMicrotask(() => {
          emitChat({
            v: 2,
            seq: 1,
            type: 'turn_started',
            agentId: helperId,
            sessionId: 's-live',
            turnId: 't-1',
            ts: clockNow + 100,
            data: { trigger: 'system' },
          });
          emitChat({
            v: 2,
            seq: 2,
            type: 'usage',
            agentId: helperId,
            sessionId: 's-live',
            turnId: 't-1',
            ts: clockNow + 200,
            data: {
              scope: 'session',
              tokens: { input: 2100, output: 400 },
            },
          });
        });
        return new Promise<ScribeJudgeLaunchResult>(() => {
          // Intentionally never settles on its own — proves live abort does not wait for turn_ended!
          launchResolved = false;
        });
      },
    }));

    const result = await engine.runSynthesis({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      budget: { maxTokens: 2000, maxDurationMs: 60_000 },
    });

    expect(launchResolved).toBe(false);
    expect(result.status).toBe('budget_exceeded');
    expect(result.error).toMatch(/token_budget_exceeded/i);
    expect(result.spend.inputTokens).toBe(2100);
    expect(result.spend.outputTokens).toBe(400);
    expect(result.spend.totalKnownTokens).toBe(2500);
    expect(disposeSpy).toHaveBeenCalled();
    expect(activeHelperStore.entries).toEqual([]);
  });

  it('blinds shadow run hypothesis text before sending it to the judge and resolves winner strictly on host', async () => {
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

    const res = await engine.runShadowComparison({
      initiator: 'mcp_agent',
      callerAgentId: 'dispatcher',
      hypothesis: 'Does codex-cli/gpt-5.4 outperform claude-code/claude-sonnet-4-6 (sonnet) for mbp-frontend-pilot on proj-secret-alpha?',
      candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
      candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
    });

    expect(res.status).toBe('completed');
    // Shadow prompt MUST NOT contain raw provider/model/family/display name/projectId from hypothesis!
    expect(seenPrompt).not.toMatch(/codex-cli|gpt-5\.4|claude-code|claude-sonnet-4-6|\bsonnet\b|mbp-frontend-pilot|proj-secret-alpha/i);
    expect(seenPrompt).toContain('Candidate A');
    expect(seenPrompt).toContain('Candidate B');

    // Host resolves winner and unblinds summary cleanly.
    expect(res.winner).toBe('candidate_a');
    expect(res.winnerResolved).toEqual({ provider: 'codex-cli', model: 'gpt-5.4' });
    expect(res.summary).toContain('codex-cli/gpt-5.4');
    expect(res.summary).toContain('claude-code/claude-sonnet-4-6');
    expect(res.summary).toContain('durable_worker_1');
    expect(res.applyMode).toBe('proposal_only');
    expect(res.autoApplied).toBe(false);
    expect(res.memoryMutated).toBe(false);
  });

  it('persists active judge helpers on disk, reaps orphans with 3-state verification, and disposes in-flight helpers on stop()', async () => {
    // 1. Verify disk persistence store atomicity & round-trip.
    const scribeRoot = path.join(tmpBase, 'scribe');
    const diskStore = new ScribeActiveJudgeHelperStore(scribeRoot);
    await diskStore.add({ helperAgentId: 'orphan-scribe', kind: 'synthesis', startedAt: clockNow - 10_000 });
    await diskStore.add({ helperAgentId: 'orphan-non-scribe', kind: 'shadow', startedAt: clockNow - 9_000 });
    await diskStore.add({ helperAgentId: 'orphan-unknown', kind: 'synthesis', startedAt: clockNow - 8_000 });
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual([
      'orphan-scribe',
      'orphan-non-scribe',
      'orphan-unknown',
    ]);

    // 2. Startup reaping honors 3 states:
    // - 'scribe': disposed & removed
    // - 'not_scribe': NOT disposed, removed as stale
    // - 'unknown' (or thrown error): NOT disposed, PRESERVED on disk for retry!
    const disposed: string[] = [];
    const reapEngine = new ScribeJudgeEngine(makeDeps({
      activeHelperStore: diskStore,
      verifyScribeHelper: async (id) => {
        if (id === 'orphan-scribe') return 'scribe';
        if (id === 'orphan-non-scribe') return 'not_scribe';
        throw new Error('EIO transient read error');
      },
      disposeJudgeHelper: async (id) => {
        disposed.push(id);
      },
    }));

    await reapEngine.reapOrphanedHelpers();
    expect(disposed).toEqual(['orphan-scribe']);
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual(['orphan-unknown']);

    // 3. stop() aborts and disposes in-flight helpers cleanly.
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
    // Yield a microtask so onHelperSpawned runs.
    await new Promise((r) => setTimeout(r, 10));
    stopEngine.stop();
    const res = await runPromise;

    expect(res.status).toBe('failed');
    expect(res.error).toBe('judge_engine_stopped');
    expect(stopDisposed).toContain('in-flight-judge-1');
    expect((await diskStore.list()).map((e) => e.helperAgentId)).toEqual(['orphan-unknown']);
  });
});
