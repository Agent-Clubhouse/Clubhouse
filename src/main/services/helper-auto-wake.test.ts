import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperAutoView, HelperRouting } from '../../shared/helper-routing';
import { decideAutoPlan } from './helper-auto-decision';
import { commitAutoDecision, settleAutoDecision } from './helper-auto-state';
import { evaluateAutoHelperWake, type AutoHelperWakeRequest } from './helper-auto-wake';
import { planHelperStart } from './helper-start-plan';
import { refusal, type StartPlan } from './helper-start-request';

vi.mock('./helper-start-plan', () => ({ planHelperStart: vi.fn() }));
vi.mock('./helper-auto-decision', () => ({ decideAutoPlan: vi.fn() }));
vi.mock('./helper-auto-state', () => ({ commitAutoDecision: vi.fn(), settleAutoDecision: vi.fn() }));
vi.mock('./model-check', () => ({}));
vi.mock('./orchestration-settings', () => ({}));

const enabled: HelperAutoView = { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } };
const load = { codex: { live: 2, reserved: 1 } };
const saved: HelperRouting = {
  mode: 'auto', balanced: true, decidedAt: new Date(0).toISOString(), policyVersion: 1,
  requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
  resolved: { provider: 'codex', model: 'original', effort: 'high', difficulty: 'hard' },
  source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
  taskProfile: 'review', reason: 'scheduled_provider', fallback: 'none', context: { status: 'none' },
};
const pending: StartPlan = {
  routing: saved, pendingAuto: { difficulty: 'hard', options: [], skipped: { copilot: 'cooling_down' } },
};
const selected: HelperRouting = {
  ...saved, decisionId: 'reservation', resolved: { ...saved.resolved, provider: 'claude-code', model: 'next', effort: 'low' },
  skipped: { copilot: 'cooling_down', codex: 'auto_reserve' }, quotaBasis: 'known',
};
const decision = {
  decisionId: 'reservation', decidedAtMs: 123, policyVersion: 1, mode: 'auto', outcome: 'chosen',
  requested: selected.requested, resolved: selected.resolved, reason: selected.reason, candidates: [],
} satisfies NonNullable<StartPlan['decision']>;
const chosen: StartPlan = { provider: 'claude-code', model: 'next', effort: 'low', routing: selected, decision };
const request = (): AutoHelperWakeRequest => ({
  helper: {
    id: 'sleeping', name: 'helper', color: 'blue', createdAt: saved.decidedAt, routing: saved,
    orchestrator: 'codex', model: 'original', effort: 'high',
  },
  projectPath: 'target', orchestratorCli: 'copilot', now: 123,
  readAuto: vi.fn().mockResolvedValue(enabled), getLoad: vi.fn().mockResolvedValue(load),
  withLock: async (run) => run(),
});

beforeEach(() => {
  vi.mocked(planHelperStart).mockResolvedValue({ ok: true, plan: pending });
  vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: chosen });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('evaluateAutoHelperWake', () => {
  it.each(['explicit', 'preset', undefined] as const)('skips %s without reading policy', async (mode) => {
    const req = request();
    req.helper.routing = mode && { ...saved, mode };
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'skip' });
    expect(req.readAuto).not.toHaveBeenCalled();
    expect(planHelperStart).not.toHaveBeenCalled();
  });

  it('falls back before planning if neither saved difficulty is usable', async () => {
    const req = request();
    req.helper.routing = {
      ...saved, requested: { ...saved.requested, difficulty: null }, resolved: { ...saved.resolved, difficulty: null },
    };
    expect(await evaluateAutoHelperWake(req)).toMatchObject({ action: 'fallback', reason: 'missing_difficulty' });
    expect(req.readAuto).not.toHaveBeenCalled();
  });

  it.each([['easy', 'easy'], [null, 'hard']] as const)('prefers requested difficulty %s with resolved as backup', async (difficulty, expected) => {
    const req = request();
    req.helper.routing = { ...saved, requested: { ...saved.requested, difficulty } };
    vi.mocked(planHelperStart).mockResolvedValue({ ok: true, plan: { routing: saved } });
    expect(await evaluateAutoHelperWake(req)).toMatchObject({ action: 'fallback', reason: 'no_pending_auto' });
    expect(planHelperStart).toHaveBeenCalledWith(expect.objectContaining({ difficulty: expected }));
    expect(req.getLoad).not.toHaveBeenCalled();
  });

  it('plans outside the lock, refreshes policy and load inside it, then checks and commits the new choice', async () => {
    const req = request();
    const order: string[] = [];
    req.readAuto = async () => { order.push('policy'); return enabled; };
    req.withLock = async (run) => {
      order.push('lock');
      try { return await run(); } finally { order.push('unlock'); }
    };
    req.getLoad = async () => { order.push('load'); return load; };
    vi.mocked(planHelperStart).mockImplementation(async () => {
      order.push('plan');
      return { ok: true, plan: pending };
    });
    vi.mocked(decideAutoPlan).mockImplementation(() => {
      order.push('choose');
      return { ok: true, plan: chosen };
    });
    vi.mocked(commitAutoDecision).mockImplementation(() => { order.push('commit'); });
    const next = {
      provider: 'claude-code', model: 'next', effort: 'low', cliChanged: true,
      routing: { ...selected, reason: 'rerouted_on_wake' },
    };
    req.beforeCommit = vi.fn(async () => {
      await Promise.resolve();
      order.push('check');
      return { ok: true as const };
    });
    const result = await evaluateAutoHelperWake(req);
    expect(order).toEqual(['policy', 'plan', 'lock', 'policy', 'load', 'choose', 'check', 'commit', 'unlock']);
    expect(planHelperStart).toHaveBeenCalledWith({
      cli: 'auto', difficulty: 'hard', taskProfile: 'review', projectPath: 'target', orchestratorCli: 'copilot', auto: enabled,
    });
    expect(decideAutoPlan).toHaveBeenCalledWith(pending, load, 123);
    expect(req.beforeCommit).toHaveBeenCalledWith(next);
    expect(commitAutoDecision).toHaveBeenCalledWith('reservation', 'sleeping', 123);
    expect(result).toStrictEqual({ action: 'rerouted', ...next, decision: { ...decision, reason: 'rerouted_on_wake' } });
    expect(settleAutoDecision).not.toHaveBeenCalled();
  });

  it('returns a planning refusal before acquiring the lock', async () => {
    const req = request();
    req.withLock = vi.fn();
    vi.mocked(planHelperStart).mockResolvedValue(refusal('no_valid_mapping', 'mapping removed', 'unavailable'));
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'fallback', reason: 'no_valid_mapping', detail: 'mapping removed' });
    expect(req.withLock).not.toHaveBeenCalled();
  });

  it('stops if the project disables Auto while waiting for the lock', async () => {
    const req = request();
    vi.mocked(req.readAuto).mockResolvedValueOnce(enabled)
      .mockResolvedValueOnce({ ...enabled, source: 'project', effective: false, reason: 'project_off' });
    expect(await evaluateAutoHelperWake(req)).toMatchObject({
      action: 'fallback', reason: 'auto_off', detail: expect.stringContaining('project turned it off'),
    });
    expect(req.getLoad).not.toHaveBeenCalled();
    expect(decideAutoPlan).not.toHaveBeenCalled();
  });

  it('propagates a fresh policy refusal without trying to save or reserve a provider', async () => {
    const req = request();
    req.beforeCommit = vi.fn();
    vi.mocked(decideAutoPlan).mockReturnValue(refusal('no_candidate', 'quota exhausted', 'no capacity'));
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'fallback', reason: 'no_candidate', detail: 'quota exhausted' });
    expect(req.beforeCommit).not.toHaveBeenCalled();
    expect(commitAutoDecision).not.toHaveBeenCalled();
    expect(settleAutoDecision).not.toHaveBeenCalled();
  });

  it('refuses a decision missing its provider before running the save hook', async () => {
    const req = request();
    req.beforeCommit = vi.fn();
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: { routing: selected } });
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'fallback', reason: 'no_candidate', detail: 'Auto chose no provider.' });
    expect(req.beforeCommit).not.toHaveBeenCalled();
    expect(commitAutoDecision).not.toHaveBeenCalled();
  });

  it.each([[0, 0], [undefined, 456]] as const)('uses one decision timestamp for selection and commit with now=%s', async (now, expected) => {
    vi.spyOn(Date, 'now').mockReturnValue(456);
    expect(await evaluateAutoHelperWake({ ...request(), now })).toMatchObject({ action: 'rerouted' });
    expect(decideAutoPlan).toHaveBeenCalledWith(pending, load, expected);
    expect(commitAutoDecision).toHaveBeenCalledWith('reservation', 'sleeping', expected);
  });

  it('cancels the unused reservation when the saved model denotes the CLI default', async () => {
    const req = request();
    req.helper.model = 'default';
    req.beforeCommit = vi.fn();
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: { ...chosen, provider: 'codex', model: undefined, effort: 'high' } });
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'stay' });
    expect(settleAutoDecision).toHaveBeenCalledWith('reservation', 'cancelled');
    expect(req.beforeCommit).not.toHaveBeenCalled();
    expect(commitAutoDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['claude-code', 'original', 'high', true],
    ['codex', 'new-model', 'high', false],
    ['codex', 'original', 'low', false],
  ] as const)('reroutes a single changed field to %s / %s / %s', async (provider, model, effort, cliChanged) => {
    const req = request();
    const resolved = { ...saved.resolved, provider, model, effort };
    const routing = { ...selected, resolved };
    vi.mocked(decideAutoPlan).mockReturnValue({
      ok: true, plan: { provider, model, effort, routing, decision: { ...decision, resolved } },
    });
    expect(await evaluateAutoHelperWake(req)).toMatchObject({ action: 'rerouted', provider, model, effort, cliChanged });
    expect(commitAutoDecision).toHaveBeenCalledOnce();
  });

  it('uses the resolved provider in the absence of an orchestrator and leaves an unreserved stay alone', async () => {
    const req = request();
    delete req.helper.orchestrator;
    vi.mocked(decideAutoPlan).mockReturnValue({
      ok: true, plan: { routing: saved, provider: 'codex', model: 'original', effort: 'high' },
    });
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'stay' });
    expect(settleAutoDecision).not.toHaveBeenCalled();
  });

  it('uses the current orchestrator over stale routing, omits CLI defaults and never commits a routing id alone', async () => {
    const req = request();
    req.helper.orchestrator = 'claude-code';
    const routing = { ...selected, resolved: { ...selected.resolved, model: 'default', effort: null } };
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: { routing, provider: 'claude-code', model: 'default' } });
    expect(await evaluateAutoHelperWake(req)).toStrictEqual({
      action: 'rerouted', provider: 'claude-code', cliChanged: false, routing: { ...routing, reason: 'rerouted_on_wake' },
    });
    expect(commitAutoDecision).not.toHaveBeenCalled();
  });

  it('returns a refusal without settling anything when there is no reservation', async () => {
    const req = request();
    req.beforeCommit = async () => ({ ok: false, reason: 'stale' });
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: { ...chosen, decision: undefined } });
    expect(await evaluateAutoHelperWake(req)).toMatchObject({ action: 'fallback', reason: 'stale' });
    expect(settleAutoDecision).not.toHaveBeenCalled();
    expect(commitAutoDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['revoked', 'authority changed'],
    ['commit_failed', 'save failed'],
  ] as const)('releases the reservation on precondition failure %s', async (reason, detail) => {
    const req = request();
    req.beforeCommit = async () => {
      if (reason === 'commit_failed') throw new Error(detail);
      return { ok: false, reason, detail };
    };
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'fallback', reason, detail });
    expect(settleAutoDecision).toHaveBeenCalledWith('reservation', 'creation_refused');
    expect(commitAutoDecision).not.toHaveBeenCalled();
  });

  it('contains asynchronous failures inside the lock', async () => {
    const req = request();
    vi.mocked(req.getLoad).mockRejectedValue(new Error('offline'));
    expect(await evaluateAutoHelperWake(req)).toEqual({ action: 'fallback', reason: 'routing_error', detail: 'offline' });
    expect(decideAutoPlan).not.toHaveBeenCalled();
  });
});
