import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../../shared/agent-access';
import type { ChatEvent } from '../../../shared/chat';
import type { StartDurableCreationParams } from '../../../shared/types';

const state = vi.hoisted(() => ({
  listeners: new Set<(event: ChatEvent) => void>(),
  grants: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }] as Array<{
    action: string; target: { kind: string }; mode: 'allow' | 'ask' | 'refuse';
  }>,
  fallback: 'allow' as 'allow' | 'ask' | 'refuse',
  ceiling: 'full_access' as AccessLevel,
  cap: 10,
  existing: 0,
  nextId: 0,
  configs: new Map<string, StartDurableCreationParams>(),
  chain: Promise.resolve() as Promise<unknown>,
  order: [] as string[],
  createGate: null as Promise<void> | null,
  spawnGate: null as Promise<void> | null,
  script: null as ((id: string) => void) | null,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const mkdir = vi.fn(async () => undefined);
  return { ...actual, mkdir, default: { ...actual, mkdir } };
});
// Transitive imports and barrel re-exports need each service's complete surface;
// override only the behavior controlled by this lifecycle characterization.
vi.mock('../log-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../log-service')>(), appLog: vi.fn(),
}));
vi.mock('./dispatcher-paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher-paths')>(),
  getDispatcherPath: () => '/dispatcher',
  getDispatcherHelpersPath: () => '/dispatcher-helpers',
  getControllerHelperDir: (id: string) => `/dispatcher-helpers/${id}`,
}));
vi.mock('./dispatcher-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher-service')>(), getDispatcherAgentId: () => 'controller',
}));
vi.mock('../clubhouse-mcp/dispatcher-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'controller',
}));
vi.mock('../clubhouse-mcp/access-ceiling', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/access-ceiling')>(), callerRunningAccess: () => state.ceiling, accessAbove: vi.fn(),
}));
vi.mock('../clubhouse-mcp/grant-check', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/grant-check')>(),
  callerGrants: vi.fn(() => state.grants),
  decideGrant: vi.fn(() => ({ outcome: state.fallback })),
}));
vi.mock('../clubhouse-mcp/tools/helper-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/tools/helper-tools')>(),
  currentHelperLoad: vi.fn(async () => ({})),
  withStartLock: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => {
    const run = state.chain.then(fn, fn);
    state.chain = run.then(() => undefined, () => undefined);
    return run;
  }),
}));
vi.mock('../orchestration-policy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../orchestration-policy')>(),
  checkControllerHelperLimitFor: vi.fn(async () => {
    const helperCount = state.existing + state.configs.size;
    return helperCount < state.cap
      ? { ok: true, helperCount, maxHelpers: state.cap }
      : { ok: false, helperCount, maxHelpers: state.cap, message: 'Controller cap is full.' };
  }),
}));
vi.mock('../agent-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-config')>(),
  beginDurableCreation: vi.fn(async (_path: string, params: StartDurableCreationParams) => {
    if (state.createGate) await state.createGate;
    const id = `helper-${++state.nextId}`;
    state.configs.set(id, params);
    return { done: Promise.resolve({ id }) };
  }),
  getDurableConfig: vi.fn(async (_path: string, id: string) => state.configs.get(id) ?? null),
  disposeHelper: vi.fn(async (_path: string, id: string) => {
    state.order.push('dispose');
    state.configs.delete(id);
    return { ok: true, message: 'Deleted' };
  }),
}));
vi.mock('../agent-system', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-system')>(),
  spawnAgent: vi.fn(async (params: { agentId: string }) => {
    if (state.spawnGate) await state.spawnGate;
    state.order.push('spawn');
    state.script?.(params.agentId);
  }),
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async () => { state.order.push('kill'); }),
}));
vi.mock('../agent-runtime/chat-event-bus', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-runtime/chat-event-bus')>(),
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    state.listeners.add(listener);
    return () => { state.listeners.delete(listener); };
  },
}));
vi.mock('../helper-routing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../helper-routing')>(),
  AUTO_CLI: 'auto',
  planControllerHelperStart: vi.fn(),
  decideAutoPlan: vi.fn(),
  startDecisionRecord: vi.fn(() => ({ decisionId: 'summary-decision' })),
  resolveAutoLevel: vi.fn(async (provider: string) => ({ ok: true, provider, model: 'judge-model', effort: 'medium' })),
}));
vi.mock('../helper-auto-state', async (importOriginal) => ({
  ...await importOriginal<typeof import('../helper-auto-state')>(), commitAutoDecision: vi.fn(), settleAutoDecision: vi.fn(),
}));
vi.mock('../../telemetry/helper-usage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../telemetry/helper-usage')>(), recordHelperDecision: vi.fn(), recordHelperSpawnResult: vi.fn(),
}));
vi.mock('../scribe/scribe-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../scribe/scribe-settings')>(),
  isScribeEnabled: () => true,
  isScribeSynthesisEnabled: () => true,
  isScribeShadowRunsEnabled: () => true,
}));
vi.mock('../orchestrator-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../orchestrator-settings')>(), getSettings: () => ({ enabled: ['codex-cli'] }),
}));

import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { withStartLock } from '../clubhouse-mcp/tools/helper-tools';
import { commitAutoDecision, settleAutoDecision } from '../helper-auto-state';
import { decideAutoPlan, planControllerHelperStart } from '../helper-routing';
import { appLog } from '../log-service';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import {
  createDefaultScribeJudgeDeps,
  defaultCheckJudgeHelperAllowed,
  defaultDisposeJudgeHelper,
  defaultLaunchJudgeHelper,
  outputEndMarker,
  outputStartMarker,
  ScribeJudgeEngine,
  type ActiveJudgeHelperEntry,
  type ScribeJudgeLaunchRequest,
} from '../scribe/scribe-judge';
import {
  createDefaultScribeRuntimeDeps,
  defaultDisposeScribeHelper,
  type ScribePassLaunchRequest,
} from '../scribe/scribe-runtime';
import { ScribeStore } from '../scribe/scribe-store';
import {
  CALL_SUMMARY_SPAWN_SETTLE_MS,
  CALL_SUMMARY_TIMEOUT_MS,
  runCallSummaryHelper,
} from './dispatcher-call-summary-helper';
import { decideControllerHelperCreateGrant, disposeOneShotControllerHelper } from './one-shot-controller-helper';

type Feature = 'summary' | 'judge' | 'pass';
const features: Feature[] = ['summary', 'judge', 'pass'];
const nonce = 'one-shot-nonce';
const denied = "You don't have the Clubhouse permission agent.create on your helpers. Only the user can grant it; ask them if you need it.";
const askJudge = 'Scribe judge helpers require agent.create on my_helpers to be Allow (currently Ask first).';
const askPass = "Scribe helpers require agent.create on my_helpers to be Allow (currently Ask first). Update the Dispatcher's permissions in Clubhouse to run autonomous Scribe passes.";

function emit(event: ChatEvent): void {
  for (const listener of [...state.listeners]) listener(event);
}

function message(id: string, text: string, options: { chunk?: boolean; subagentId?: string; messageId?: string } = {}): void {
  emit({
    v: 2, seq: 1, ts: 1, sessionId: 'session', agentId: id,
    type: options.chunk ? 'agent_message_chunk' : 'agent_message',
    data: { text, messageId: options.messageId ?? 'reply', ...(options.subagentId ? { subagentId: options.subagentId } : {}) },
  });
}

function end(id: string): void {
  emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'turn_ended', data: { stopReason: 'end_turn' } });
}

function judgeText(outputNonce = nonce): string {
  return `${outputStartMarker(outputNonce)}{"headline":"Observed","summary":"Evidence collected."}${outputEndMarker(outputNonce)}`;
}

function judgeRequest(signal = new AbortController().signal): ScribeJudgeLaunchRequest {
  return {
    runId: 'one-shot', kind: 'synthesis', callerAgentId: 'controller', workDir: '/judge-work',
    provider: 'codex-cli', model: 'judge-model', effort: 'medium', access: 'plan', freeAgentMode: false,
    sandbox: 'read-only', approvalPolicy: 'never', scribe: true, scribeJudge: true, scribeTargets: [],
    freshContext: true, outputNonce: nonce, budget: { maxDurationMs: 60_000, maxTokens: 2_000 },
    prompt: 'Judge the observations.', signal,
  };
}

function passRequest(): ScribePassLaunchRequest {
  return {
    scribeId: 'watch', passNumber: 1, cursor: 0, workDir: '/pass-work', provider: 'codex-cli',
    model: 'pass-model', effort: 'low', access: 'auto', sandbox: 'read-only', approvalPolicy: 'never',
    scribe: true, scribeTargets: [{ kind: 'connected' }], freshContext: true, prompt: 'Observe.',
  };
}

async function runFeature(feature: Feature) {
  if (feature === 'summary') return runCallSummaryHelper({ callId: 'one-shot', prompt: 'Summarize.' });
  const result = feature === 'judge'
    ? await defaultLaunchJudgeHelper(judgeRequest())
    : await createDefaultScribeRuntimeDeps().launchScribePass(passRequest());
  // Scribe's engines own persistence and invoke disposal after collecting the result.
  if (result.helperAgentId) {
    if (feature === 'judge') await defaultDisposeJudgeHelper(result.helperAgentId);
    else await defaultDisposeScribeHelper(result.helperAgentId);
  }
  return result;
}

beforeEach(() => {
  vi.resetAllMocks();
  state.listeners.clear();
  state.configs.clear();
  state.grants = [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }];
  state.fallback = 'allow';
  state.ceiling = 'full_access';
  state.cap = 10;
  state.existing = 0;
  state.nextId = 0;
  state.chain = Promise.resolve();
  state.order = [];
  state.createGate = null;
  state.spawnGate = null;
  state.script = (id) => {
    message(id, state.configs.get(id)?.scribeJudge ? judgeText() : 'Summary.');
    end(id);
  };
  vi.mocked(planControllerHelperStart).mockResolvedValue({
    ok: true,
    plan: { provider: 'codex-cli', model: 'summary-model', effort: 'low', routing: { mode: 'auto' } as never },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  // Also clear custody after tests which deliberately refuse verified disposal.
  for (const id of [...state.configs.keys()]) {
    await disposeOneShotControllerHelper(id, '/dispatcher-helpers', { spawnWaitMs: 0, ignoreDisposeErrors: true });
  }
  state.listeners.clear();
});

describe('one-shot controller helpers through all three production adapters', () => {
  it.each(features)('preserves %s CLI/model/access/policy and durable flags', async (feature) => {
    const result = await runFeature(feature);
    expect(result).toMatchObject(feature === 'summary' ? { ok: true, text: 'Summary.' } : { completed: true });
    const policy = { sandbox: 'read-only', approvalPolicy: 'never' };
    const fixed = {
      orchestrator: 'codex-cli', model: `${feature === 'summary' ? 'summary' : feature}-model`,
      access: feature === 'pass' ? 'auto' : 'plan', ...policy,
    };
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledWith('/dispatcher-helpers', expect.objectContaining({
      ...fixed, disposable: true, controllerHelper: true, parentAgentId: 'controller', parentProjectPath: '/dispatcher',
    }), { connectToDispatcher: false });
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ ...fixed, freeAgentMode: false, kind: 'durable' }));
    expect(grantCheck.callerGrants).toHaveBeenCalledWith('controller');
    expect(checkControllerHelperLimitFor).toHaveBeenCalledWith('controller', '/dispatcher');
    expect(withStartLock).toHaveBeenCalledTimes(1);
    if (feature === 'summary') {
      expect(planControllerHelperStart).toHaveBeenCalledWith({ cli: 'auto', autoLevel: 'minimum', orchestratorId: 'controller' });
      expect(commitAutoDecision).toHaveBeenCalledWith('summary-decision', 'helper-1');
      expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'started');
      expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/dispatcher-helpers', 'helper-1', { force: true });
    } else {
      expect(planControllerHelperStart).not.toHaveBeenCalled();
      expect(agentConfig.beginDurableCreation).toHaveBeenCalledWith('/dispatcher-helpers', expect.objectContaining({
        scribe: true, scribeTargets: feature === 'judge' ? [] : [{ kind: 'connected' }],
        ...(feature === 'judge' ? { scribeJudge: true } : {}),
      }), { connectToDispatcher: false });
      expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/dispatcher-helpers', 'helper-1');
    }
    expect(state.listeners.size).toBe(0);
  });

  it('keeps a non-Codex Scribe pass at its fixed provider, full access and inherited sandbox', async () => {
    const req = { ...passRequest(), provider: 'claude-code', access: 'full_access' as const, sandbox: undefined, approvalPolicy: undefined };
    const result = await createDefaultScribeRuntimeDeps().launchScribePass(req);
    await defaultDisposeScribeHelper(result.helperAgentId);
    const spawn = vi.mocked(agentSystem.spawnAgent).mock.calls[0][0];
    expect(spawn).toMatchObject({ orchestrator: 'claude-code', model: 'pass-model', access: 'full_access', freeAgentMode: true });
    expect(spawn).not.toHaveProperty('sandbox');
    expect(spawn).not.toHaveProperty('approvalPolicy');
    expect(planControllerHelperStart).not.toHaveBeenCalled();
  });

  for (const mode of ['ask', 'refuse'] as const) {
    it.each(features)(`preserves %s ${mode} grant refusal and makes no cap/create/spawn call`, async (feature) => {
      state.grants[0].mode = mode;
      const result = await runFeature(feature);
      expect(result).toEqual(feature === 'summary'
        ? { ok: false, reason: 'not_allowed', ran: false }
        : { helperAgentId: '', completed: false, error: mode === 'refuse' ? denied : feature === 'judge' ? askJudge : askPass });
      expect(checkControllerHelperLimitFor).not.toHaveBeenCalled();
      expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(grantCheck.decideGrant).not.toHaveBeenCalled();
    });
  }

  it.each(features)('fails closed for %s when the controller my_helpers grant is absent', async (feature) => {
    state.grants = [];
    await runFeature(feature);
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
    expect(grantCheck.decideGrant).not.toHaveBeenCalled();
  });

  it.each(['allow', 'ask', 'refuse'] as const)('retains non-controller fallback grant-check calls (%s)', (outcome) => {
    state.grants = [];
    state.fallback = outcome;
    expect(decideControllerHelperCreateGrant('worker', () => false)).toBe(outcome);
    expect(grantCheck.decideGrant).toHaveBeenCalledWith('worker', 'agent.create', { kind: 'agent', relations: ['my_helper'] });
  });

  it.each(features)('enforces the %s controller cap before creation', async (feature) => {
    state.existing = state.cap;
    expect(await runFeature(feature)).toEqual(feature === 'summary'
      ? { ok: false, reason: 'controller_helper_cap', ran: false }
      : { helperAgentId: '', completed: false, error: 'Controller cap is full.' });
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
  });

  it('retains the exact pending judge reservation cap and optional pass cap checks', async () => {
    state.existing = state.cap - 1;
    expect(await defaultCheckJudgeHelperAllowed('controller', 1)).toEqual({
      ok: false, code: 'controller_helper_cap', message: 'Controller helper cap reached (10/10 including pending judge launches).',
    });
    vi.mocked(checkControllerHelperLimitFor).mockClear();
    expect(await createDefaultScribeRuntimeDeps().checkHelperCreationAllowed('controller', { checkCap: false })).toEqual({ ok: true });
    expect(checkControllerHelperLimitFor).not.toHaveBeenCalled();
  });

  it('serializes mixed summary/judge/pass starts using the same helper lock', async () => {
    state.existing = state.cap - 1;
    state.script = null;
    let release!: () => void;
    state.createGate = new Promise<void>((resolve) => { release = resolve; });
    const runs = features.map(runFeature);
    await vi.waitFor(() => expect(agentConfig.beginDurableCreation).toHaveBeenCalledTimes(1));
    expect(checkControllerHelperLimitFor).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(checkControllerHelperLimitFor).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1));
    message('helper-1', judgeText());
    end('helper-1');
    const results = await Promise.all(runs);
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => ('ok' in r ? r.ok : r.completed))).toHaveLength(1);
  });

  it('keeps summary Smart candidates filtered to verified read-only CLIs', async () => {
    vi.mocked(planControllerHelperStart).mockResolvedValueOnce({ ok: true, plan: {
      routing: { mode: 'auto' } as never,
      pendingAuto: { options: [{ provider: 'claude-code' }, { provider: 'codex-cli' }] as never, skipped: {}, difficulty: 'easy' },
    } });
    vi.mocked(decideAutoPlan).mockReturnValueOnce({ ok: true, plan: {
      provider: 'codex-cli', model: 'summary-model', routing: { mode: 'auto' } as never,
    } });
    await runFeature('summary');
    expect(vi.mocked(decideAutoPlan).mock.calls[0][0].pendingAuto?.options).toEqual([{ provider: 'codex-cli' }]);
  });

  it('preserves summary execution-policy refusal and judge provider refusal', async () => {
    state.ceiling = 'plan';
    expect(await runFeature('summary')).toEqual({ ok: false, reason: 'execution_policy', ran: false });
    expect(await defaultLaunchJudgeHelper({ ...judgeRequest(), provider: 'claude-code' })).toEqual({
      helperAgentId: '', completed: false, error: 'sandbox_required',
    });
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
  });

  it('preserves summary last-message, replacement, subagent filtering and 8,000-character bound', async () => {
    state.script = (id) => {
      message('another-helper', 'Wrong helper');
      message(id, 'Thinking.', { messageId: 'thinking' });
      message(id, 'partial', { chunk: true });
      message(id, 'replacement');
      message(id, 'x'.repeat(9_000));
      message(id, 'subagent noise', { messageId: 'sub', subagentId: 'child' });
      end(id);
    };
    expect(await runFeature('summary')).toEqual({ ok: true, text: 'x'.repeat(8_000) });
  });

  it('retains streamed judge nonce validation and rejects a wrong nonce', async () => {
    state.script = (id) => {
      message(id, judgeText('wrong-nonce'));
      end(id);
    };
    expect(await runFeature('judge')).toMatchObject({ completed: false, error: 'judge_output_missing_end_delimiter' });
    state.script = (id) => {
      message(id, 'untrusted', { subagentId: 'child' });
      const text = judgeText();
      message(id, text.slice(0, 20), { chunk: true });
      message(id, text.slice(20), { chunk: true });
      end(id);
    };
    expect(await runFeature('judge')).toMatchObject({ completed: true, output: { headline: 'Observed', summary: 'Evidence collected.' } });
  });

  it.each(features)('preserves %s session-completion semantics without a turn-ended event', async (feature) => {
    state.script = (id) => {
      message(id, feature === 'judge' ? judgeText() : 'Final reply.');
      emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'session_ended', data: { reason: 'process_exit' } });
    };
    expect(await runFeature(feature)).toMatchObject(feature === 'summary' ? { ok: true, text: 'Final reply.' } : { completed: true });
  });

  it.each(features)('preserves %s incomplete-turn results', async (feature) => {
    state.script = (id) => {
      emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'turn_ended', data: { stopReason: 'error' } });
    };
    expect(await runFeature(feature)).toEqual(feature === 'summary'
      ? { ok: false, reason: 'turn_error', ran: true }
      : { helperAgentId: 'helper-1', completed: false, ...(feature === 'judge' ? { error: 'judge_turn_error' } : {}) });
  });

  it.each(features)('preserves %s durable-creation failures', async (feature) => {
    vi.mocked(agentConfig.beginDurableCreation).mockRejectedValueOnce(new RangeError('creation failed'));
    if (feature === 'summary') {
      expect(await runFeature(feature)).toEqual({ ok: false, reason: 'RangeError', ran: false });
      expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'creation_refused');
    } else {
      await expect(runFeature(feature)).rejects.toThrow('creation failed');
    }
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
  });

  it.each(features)('settles %s spawn before kill/dispose after timeout', async (feature) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    state.script = null;
    vi.mocked(agentSystem.isAgentRunning).mockImplementation(() => state.order[state.order.length - 1] === 'spawn');
    const run = runFeature(feature);
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    const timeout = feature === 'summary' ? CALL_SUMMARY_TIMEOUT_MS : feature === 'judge' ? 60_000 : 10 * 60_000;
    await vi.advanceTimersByTimeAsync(timeout + 1);
    expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    release();
    const result = await run;
    expect(result).toMatchObject(feature === 'summary'
      ? { ok: false, reason: 'timeout', ran: true }
      : { completed: false, error: feature === 'judge' ? 'judge_timeout' : 'scribe_pass_timeout' });
    expect(state.order).toEqual(['spawn', 'kill', 'dispose']);
  });

  it.each(features)('bounds %s stalled-spawn teardown and cleans a spawn arriving after disposal', async (feature) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    state.script = null;
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    const run = runFeature(feature);
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    const timeout = feature === 'summary' ? CALL_SUMMARY_TIMEOUT_MS : feature === 'judge' ? 60_000 : 10 * 60_000;
    const settle = feature === 'summary' ? CALL_SUMMARY_SPAWN_SETTLE_MS : 20_000;
    await vi.advanceTimersByTimeAsync(timeout + settle + 1);
    await run;
    expect(state.order).toEqual(['dispose']);
    release();
    await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(state.order).toEqual(feature === 'summary'
      ? ['dispose', 'spawn', 'kill'] : ['dispose', 'spawn', 'kill', 'dispose']));
    if (feature === 'summary') expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'cancelled');
  });

  it('aborts during judge spawn, then kills/disposes before verified teardown resumes', async () => {
    const controller = new AbortController();
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    state.script = null;
    const launch = defaultLaunchJudgeHelper(judgeRequest(controller.signal));
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    controller.abort();
    expect(await launch).toMatchObject({ completed: false, error: 'judge_aborted' });
    const dispose = defaultDisposeJudgeHelper('helper-1');
    expect(agentConfig.getDurableConfig).not.toHaveBeenCalled();
    release();
    await dispose;
    expect(state.order).toEqual(['spawn', 'kill', 'dispose']);
    // Late abort cleanup runs first and may already have removed the durable row.
    expect(agentConfig.getDurableConfig).toHaveBeenCalledWith('/dispatcher-helpers', 'helper-1');
  });

  it('skips judge spawn when creation completes after abort', async () => {
    const controller = new AbortController();
    let release!: () => void;
    state.createGate = new Promise<void>((resolve) => { release = resolve; });
    const launch = defaultLaunchJudgeHelper(judgeRequest(controller.signal));
    await vi.waitFor(() => expect(agentConfig.beginDurableCreation).toHaveBeenCalled());
    controller.abort();
    release();
    const result = await launch;
    expect(result).toMatchObject({ helperAgentId: 'helper-1', completed: false, error: 'judge_aborted' });
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    await defaultDisposeJudgeHelper(result.helperAgentId);
  });

  it('rechecks judge abort at the actual spawn boundary after subscribing', async () => {
    const controller = new AbortController();
    const result = await defaultLaunchJudgeHelper({ ...judgeRequest(controller.signal), onHelperSpawned: () => {
      queueMicrotask(() => { controller.abort(); });
    } });
    expect(result).toMatchObject({ completed: false, error: 'judge_aborted' });
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    await defaultDisposeJudgeHelper(result.helperAgentId);
  });

  it('lets pass stop from the creation callback prevent a subsequent spawn', async () => {
    let disposal: Promise<void> = Promise.resolve();
    const result = await createDefaultScribeRuntimeDeps().launchScribePass({ ...passRequest(), onHelperSpawned: (id) => {
      disposal = defaultDisposeScribeHelper(id);
    } });
    await disposal;
    expect(result).toMatchObject({ helperAgentId: 'helper-1', completed: false });
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
  });

  it.each(features)('returns %s spawn failure and still disposes', async (feature) => {
    vi.mocked(agentSystem.spawnAgent).mockRejectedValueOnce(new TypeError('failed to spawn'));
    expect(await runFeature(feature)).toMatchObject(feature === 'summary'
      ? { ok: false, reason: 'TypeError', ran: false } : { completed: false, error: 'failed to spawn' });
    expect(agentConfig.disposeHelper).toHaveBeenCalled();
  });

  it('retains judge marker verification, unknown refusal and failed-disposal error messages', async () => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ scribe: true, name: 'scribe-watch-p1' } as never);
    await defaultDisposeJudgeHelper('pass-helper');
    expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    vi.mocked(agentConfig.getDurableConfig).mockRejectedValueOnce(new Error('EIO'));
    await expect(defaultDisposeJudgeHelper('unknown')).rejects.toThrow('Cannot verify Scribe judge helper "unknown" before disposal.');
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ scribe: true, scribeJudge: true } as never);
    vi.mocked(agentConfig.disposeHelper).mockResolvedValueOnce({ ok: false, message: 'EBUSY' });
    await expect(defaultDisposeJudgeHelper('judge')).rejects.toThrow('Failed to dispose Scribe judge helper "judge": EBUSY');
    vi.mocked(agentConfig.disposeHelper).mockResolvedValueOnce({ ok: false, message: 'Already deleted' });
    await expect(defaultDisposeJudgeHelper('judge')).resolves.toBeUndefined();
  });

  it('keeps pass disposal fail-closed and the exact warning namespace/text', async () => {
    await defaultDisposeScribeHelper('foreign');
    expect(agentSystem.killAgent).not.toHaveBeenCalled();
    expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:scribe', 'warn', 'Refusing to dispose helper not confirmed as a Scribe helper in dispatcher-helpers', {
      meta: { helperAgentId: 'foreign', verdict: 'not_scribe' },
    });
    vi.mocked(agentConfig.getDurableConfig).mockRejectedValueOnce(new Error('EIO'));
    await defaultDisposeScribeHelper('unreadable');
    expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
  });

  it('keeps the judge live token hook, AbortSignal and persistence wired through the shared wait', async () => {
    const store = new ScribeStore();
    vi.spyOn(store, 'listScribes').mockResolvedValue([]);
    vi.spyOn(store, 'readRaw').mockResolvedValue({ items: [], nextCursor: null } as never);
    vi.spyOn(store, 'readEpisodes').mockResolvedValue({ items: [], nextCursor: null } as never);
    vi.spyOn(store, 'listFindings').mockResolvedValue({ items: [], nextCursor: null } as never);
    const entries = new Map<string, ActiveJudgeHelperEntry>();
    state.script = (id) => {
      emit({ v: 2, seq: 0, ts: 1, sessionId: 'session', agentId: id, type: 'session_started',
        data: { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/judge-work', resumed: false, capabilities: {} } } as ChatEvent);
      emit({ v: 2, seq: 1, ts: 1, sessionId: 'session', agentId: id, type: 'usage',
        data: { scope: 'session', threadId: 'main', tokens: { input: 1_500, output: 1_000 } } });
    };
    const engine = new ScribeJudgeEngine({
      ...createDefaultScribeJudgeDeps(), store,
      ensureWorkDir: async () => '/judge-work', cleanupWorkDir: async () => {},
      activeHelperStore: {
        list: async () => [...entries.values()],
        add: async (entry) => { entries.set(entry.helperAgentId, entry); },
        remove: async (id) => { entries.delete(id); },
      },
    });
    const result = await engine.runSynthesis({ initiator: 'host_user_ui', callerAgentId: 'controller', budget: { maxTokens: 2_000 } });
    expect(result).toMatchObject({ status: 'budget_exceeded', tokenCapEnforced: true, spend: { totalKnownTokens: 2_500 } });
    expect(result.error).toBe('token_budget_exceeded (2500 > 2000)');
    expect(agentSystem.killAgent).toHaveBeenCalled();
    expect(agentConfig.disposeHelper).toHaveBeenCalled();
    expect(entries.size).toBe(0);
    expect(state.listeners.size).toBe(0);
  });
});
