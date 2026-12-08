import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';

const state = vi.hoisted(() => ({
  listeners: new Set<(event: ChatEvent) => void>(),
  grantMode: 'allow' as 'allow' | 'ask' | 'off',
  capOk: true,
  reply: 'Summary from the helper.' as string | null,
  spawnFails: false,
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
vi.mock('../orchestration-policy', () => ({
  checkControllerHelperLimitFor: vi.fn(async () => (state.capOk ? { ok: true, helperCount: 0, maxHelpers: 4 } : { ok: false, message: 'cap' })),
}));
vi.mock('../clubhouse-mcp/tools/helper-tools', () => ({ currentHelperLoad: vi.fn(async () => ({})) }));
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
  beginDurableCreation: vi.fn(async () => ({ done: Promise.resolve({ id: 'durable_summary_1' }) })),
  disposeHelper: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async () => undefined),
  spawnAgent: vi.fn(async (params: { agentId: string }) => {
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
import { decideAutoPlan, planControllerHelperStart } from '../helper-routing';
import { runCallSummaryHelper } from './dispatcher-call-summary-helper';

const routing = { mode: 'auto' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  state.listeners.clear();
  state.grantMode = 'allow';
  state.capOk = true;
  state.reply = 'Summary from the helper.';
  state.spawnFails = false;
  vi.mocked(planControllerHelperStart).mockResolvedValue({
    ok: true,
    plan: { pendingAuto: { options: [], skipped: {}, difficulty: 'easy' }, routing },
  });
  vi.mocked(decideAutoPlan).mockReturnValue({
    ok: true,
    plan: { provider: 'codex-cli', model: 'small-model', effort: 'low', routing, decision: { decisionId: 'decision_1' } as never },
  });
});

describe('the voice call summary helper', () => {
  it('starts a controller helper through Smart routing at the minimum level and returns its reply', async () => {
    const out = await runCallSummaryHelper({ callId: 'voice_session_1', prompt: 'Summarize this.' });
    expect(out).toEqual({ ok: true, text: 'Summary from the helper.' });
    expect(planControllerHelperStart).toHaveBeenCalledWith(expect.objectContaining({ cli: 'auto', autoLevel: 'minimum', orchestratorId: 'controller_1' }));
    expect(decideAutoPlan).toHaveBeenCalled();
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', expect.objectContaining({
      orchestrator: 'codex-cli',
      model: 'small-model',
      access: 'plan',
      controllerHelper: true,
      disposable: true,
      parentAgentId: 'controller_1',
    }), { connectToDispatcher: false });
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'durable_summary_1', access: 'plan', freeAgentMode: false, mission: 'Summarize this.',
    }));
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', 'durable_summary_1', { force: true });
  });

  it.each([
    ['the controller may not create helpers', () => { state.grantMode = 'ask'; }, 'not_allowed'],
    ['the controller-helper cap is reached', () => { state.capOk = false; }, 'controller_helper_cap'],
    ['Smart routing refuses', () => {
      vi.mocked(planControllerHelperStart).mockResolvedValue({ ok: false, code: 'auto_off', message: 'off', userReason: 'off' });
    }, 'auto_off'],
    ['Auto has no candidate now', () => {
      vi.mocked(decideAutoPlan).mockReturnValue({ ok: false, code: 'no_candidate', message: 'none', userReason: 'none' });
    }, 'no_candidate'],
  ])('starts nothing when %s', async (_name, arrange, reason) => {
    arrange();
    const out = await runCallSummaryHelper({ callId: 'c', prompt: 'p' });
    expect(out).toEqual({ ok: false, reason });
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
  });

  it('reports a failed spawn and still disposes of the helper', async () => {
    state.spawnFails = true;
    const out = await runCallSummaryHelper({ callId: 'c', prompt: 'p' });
    expect(out.ok).toBe(false);
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/tmp/ch-test/dispatcher-helpers', 'durable_summary_1', { force: true });
  });
});
