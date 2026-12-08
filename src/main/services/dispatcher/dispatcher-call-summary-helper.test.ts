import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';

const state = vi.hoisted(() => ({
  listeners: new Set<(event: ChatEvent) => void>(),
  grantMode: 'allow' as 'allow' | 'ask' | 'off',
  policyOk: true,
  cap: 4,
  existing: 0,
  created: 0,
  reply: 'Summary from the helper.' as string | null,
  spawnFails: false,
  /** When set, spawnAgent waits for this before resolving and emits nothing. */
  spawnGate: null as Promise<void> | null,
  order: [] as string[],
  chain: Promise.resolve() as Promise<unknown>,
}));

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-paths', () => ({
  getDispatcherPath: () => '/tmp/ch-test/dispatcher',
  getDispatcherHelpersPath: () => '/tmp/ch-test/dispatcher-helpers',
  getControllerHelperDir: (id: string) => `/tmp/ch-test/dispatcher-helpers/${id}`,
}));
vi.mock('fs/promises', () => ({ mkdir: vi.fn(async () => undefined) }));
vi.mock('./dispatcher-service', () => ({ getDispatcherAgentId: () => 'controller_1' }));
vi.mock('../clubhouse-mcp/grant-check', () => ({
  callerGrants: () => [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: state.grantMode }],
}));
vi.mock('../scribe/scribe-judge', () => ({
  VERIFIED_READ_ONLY_SANDBOX_PROVIDERS: new Set(['codex-cli']),
  defaultCheckJudgeExecutionPolicy: vi.fn(() => (state.policyOk ? { ok: true } : { ok: false, message: 'ceiling' })),
}));
vi.mock('../orchestration-policy', () => ({
  checkControllerHelperLimitFor: vi.fn(async () => {
    const helperCount = state.existing + state.created;
    return helperCount < state.cap ? { ok: true, helperCount, maxHelpers: state.cap } : { ok: false, message: 'cap', helperCount, maxHelpers: state.cap };
  }),
}));
vi.mock('../clubhouse-mcp/tools/helper-tools', () => ({
  currentHelperLoad: vi.fn(async () => ({})),
  // The real start lock serializes; so does this one.
  withStartLock: <T>(fn: () => Promise<T>): Promise<T> => {
    const run = state.chain.catch((): undefined => undefined).then(fn);
    state.chain = run.catch((): undefined => undefined);
    return run;
  },
}));
vi.mock('../helper-auto-state', () => ({ commitAutoDecision: vi.fn(), settleAutoDecision: vi.fn() }));
vi.mock('../../telemetry/helper-usage', () => ({ recordHelperDecision: vi.fn(), recordHelperSpawnResult: vi.fn() }));
vi.mock('../helper-routing', () => ({
  AUTO_CLI: 'auto',
  planControllerHelperStart: vi.fn(),
  decideAutoPlan: vi.fn(),
  startDecisionRecord: vi.fn(() => ({ decisionId: 'decision_1' })),
}));
vi.mock('../agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock('../agent-config', () => ({
  beginDurableCreation: vi.fn(async () => {
    // Creation takes a moment, as it does for real: a start that isn't locked would pass the cap twice.
    await new Promise((resolve) => setImmediate(resolve));
    state.created++;
    return { done: Promise.resolve({ id: `durable_summary_${state.created}` }) };
  }),
  disposeHelper: vi.fn(async () => { state.order.push('dispose'); return { ok: true }; }),
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async () => { state.order.push('kill'); }),
  spawnAgent: vi.fn(async (params: { agentId: string }) => {
    if (state.spawnGate) {
      await state.spawnGate;
      state.order.push('spawned');
      return;
    }
    if (state.spawnFails) throw new Error('spawn failed');
    queueMicrotask(() => {
      const emit = (event: Record<string, unknown>) => { for (const l of [...state.listeners]) l(event as unknown as ChatEvent); };
      if (state.reply !== null) emit({ agentId: params.agentId, type: 'agent_message', data: { messageId: 'm1', text: state.reply } });
      emit({ agentId: params.agentId, type: 'turn_ended', data: { stopReason: 'end_turn' } });
    });
  }),
}));

import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import { settleAutoDecision } from '../helper-auto-state';
import { decideAutoPlan, planControllerHelperStart } from '../helper-routing';
import { CALL_SUMMARY_TIMEOUT_MS, runCallSummaryHelper } from './dispatcher-call-summary-helper';

const routing = { mode: 'auto' } as never;
const option = (provider: string) => ({ provider }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  state.listeners.clear();
  state.grantMode = 'allow';
  state.policyOk = true;
  state.cap = 4;
  state.existing = 0;
  state.created = 0;
  state.reply = 'Summary from the helper.';
  state.spawnFails = false;
  state.spawnGate = null;
  state.order = [];
  state.chain = Promise.resolve();
  vi.mocked(planControllerHelperStart).mockResolvedValue({
    ok: true,
    plan: { pendingAuto: { options: [option('claude-code'), option('codex-cli')], skipped: {}, difficulty: 'easy' }, routing },
  });
  vi.mocked(decideAutoPlan).mockImplementation((plan) => ({
    ok: true,
    plan: { provider: (plan.pendingAuto!.options[0] as unknown as { provider: string }).provider, model: 'small-model', effort: 'low', routing, decision: { decisionId: 'decision_1' } as never },
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the voice call summary helper', () => {
  it('starts a read-only controller helper through Smart routing at the minimum level and returns its reply', async () => {
    const out = await runCallSummaryHelper({ callId: 'voice_session_1', prompt: 'Summarize this.' });
    expect(out).toEqual({ ok: true, text: 'Summary from the helper.' });
    expect(planControllerHelperStart).toHaveBeenCalledWith(expect.objectContaining({ cli: 'auto', autoLevel: 'minimum', orchestratorId: 'controller_1' }));
    // Auto chose only among CLIs that enforce a read-only sandbox.
    const offered = vi.mocked(decideAutoPlan).mock.calls[0][0].pendingAuto!.options.map((o) => (o as unknown as { provider: string }).provider);
    expect(offered).toEqual(['codex-cli']);
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', expect.objectContaining({
      orchestrator: 'codex-cli',
      model: 'small-model',
      access: 'plan',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      controllerHelper: true,
      disposable: true,
      parentAgentId: 'controller_1',
    }), { connectToDispatcher: false });
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'durable_summary_1', access: 'plan', freeAgentMode: false, sandbox: 'read-only', approvalPolicy: 'never', mission: 'Summarize this.',
    }));
    expect(settleAutoDecision).toHaveBeenCalledWith('decision_1', 'started');
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', 'durable_summary_1', { force: true });
  });

  it.each([
    ['Auto offers only CLIs without a verified read-only sandbox', () => {
      vi.mocked(planControllerHelperStart).mockResolvedValue({
        ok: true, plan: { pendingAuto: { options: [option('claude-code'), option('github-copilot')], skipped: {}, difficulty: 'easy' }, routing },
      });
    }, 'sandbox_required'],
    ['the plan names a non-Codex CLI directly', () => {
      vi.mocked(planControllerHelperStart).mockResolvedValue({ ok: true, plan: { provider: 'claude-code', routing } });
    }, 'sandbox_required'],
    ['the controller may not create helpers', () => { state.grantMode = 'ask'; }, 'not_allowed'],
    ['the controller’s Access ceiling or launch cap refuses read-only, never-asking helpers', () => { state.policyOk = false; }, 'execution_policy'],
    ['the controller-helper cap is reached', () => { state.existing = state.cap; }, 'controller_helper_cap'],
    ['Smart routing refuses', () => {
      vi.mocked(planControllerHelperStart).mockResolvedValue({ ok: false, code: 'auto_off', message: 'off', userReason: 'off' });
    }, 'auto_off'],
    ['Auto has no candidate now', () => {
      vi.mocked(decideAutoPlan).mockReturnValue({ ok: false, code: 'no_candidate', message: 'none', userReason: 'none' });
    }, 'no_candidate'],
  ])('creates nothing when %s, and it is not counted as a try', async (_name, arrange, reason) => {
    arrange();
    const out = await runCallSummaryHelper({ callId: 'c', prompt: 'p' });
    expect(out).toEqual({ ok: false, reason, ran: false });
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
  });

  it('lets only one of two concurrent starts through at one below the cap', async () => {
    state.existing = state.cap - 1;
    const [a, b] = await Promise.all([
      runCallSummaryHelper({ callId: 'a', prompt: 'p' }),
      runCallSummaryHelper({ callId: 'b', prompt: 'p' }),
    ]);
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledTimes(1);
    expect([a, b].filter((o) => o.ok)).toHaveLength(1);
    expect([a, b].filter((o) => !o.ok)).toEqual([{ ok: false, reason: 'controller_helper_cap', ran: false }]);
  });

  it('reports a failed spawn and still disposes of the helper', async () => {
    state.spawnFails = true;
    const out = await runCallSummaryHelper({ callId: 'c', prompt: 'p' });
    expect(out).toMatchObject({ ok: false, ran: false });
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', 'durable_summary_1', { force: true });
  });

  it('on a timeout, waits for a late spawn, stops it, and only then disposes; the late start is not counted as started', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    let done = false;
    const run = runCallSummaryHelper({ callId: 'c', prompt: 'p' }).then((out) => { done = true; return out; });
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(CALL_SUMMARY_TIMEOUT_MS + 1);
    // Timed out, but the spawn is still in flight: nothing is disposed under it.
    expect(done).toBe(false);
    expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    release();
    const out = await run;
    expect(out).toEqual({ ok: false, reason: 'timeout', ran: true });
    expect(state.order).toEqual(['spawned', 'kill', 'dispose']);
    expect(settleAutoDecision).not.toHaveBeenCalledWith('decision_1', 'started');
    expect(settleAutoDecision).toHaveBeenCalledWith('decision_1', 'cancelled');
  });
});
