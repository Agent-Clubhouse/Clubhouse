import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type QuotaView } from '../../shared/helper-routing';
import { autoCandidateProviders, probeAutoAvailability, autoCandidateRefusal, autoQuotaRefusal, collectAutoRoutingCandidate, type AutoCandidateEligibility, type AutoRoutingRefusal } from './auto-routing-candidates';
import { planHelperStart, decideAutoPlan } from './helper-routing';
import { resolveDurableAgentWakeProvider } from './durable-agent-auto-routing';
import type { DurableAgentConfig } from '../../shared/types';

describe('shared Auto candidate collection', () => {
  it('always includes stable providers and gates experimental providers on registration', () => {
    const unregistered = vi.fn(() => undefined);
    expect(autoCandidateProviders(unregistered)).toEqual(['claude-code', 'codex-cli', 'copilot-cli']);
    expect(unregistered.mock.calls).toEqual([['antigravity-cli']]);

    const registered = vi.fn(() => ({ id: 'antigravity-cli' }));
    expect(autoCandidateProviders(registered)).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    expect(registered.mock.calls).toEqual([['antigravity-cli']]);
  });

  it.each([true, false])('makes exactly one availability probe for available=%s', async (available) => {
    const checkAvailability = vi.fn(async () => ({ available }));
    const lookup = vi.fn(() => ({ checkAvailability }));
    expect(await probeAutoAvailability(lookup)).toBe(available);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(checkAvailability).toHaveBeenCalledTimes(1);
  });

  it('does not probe missing providers and reports probe exceptions only to the supplied observer', async () => {
    const onError = vi.fn();
    expect(await probeAutoAvailability(() => undefined, onError)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    const error = new Error('unavailable');
    const checkAvailability = vi.fn(async (): Promise<{ available: boolean }> => { throw error; });
    expect(await probeAutoAvailability(() => ({ checkAvailability }), onError)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
    expect(checkAvailability).toHaveBeenCalledTimes(1);
    expect(await probeAutoAvailability(() => { throw error; })).toBe(false);
  });
});


describe('typed candidate eligibility and lazy quota attachment', () => {
  const base: AutoCandidateEligibility = { enabled: true, available: true };
  const exclusions: Array<[Partial<AutoCandidateEligibility>, AutoRoutingRefusal]> = [
    [{ enabled: false, policySkip: 'auto_disabled', available: false }, 'cli_disabled'],
    [{ policySkip: 'auto_not_supported', available: false }, 'auto_not_supported'],
    [{ policySkip: 'auto_disabled', available: false }, 'auto_disabled'],
    [{ available: false, compatibleAccess: false }, 'cli_unavailable'],
    [{ compatibleAccess: false, compatibleRuntime: false }, 'incompatible_access'],
    [{ compatibleRuntime: false, coolingDown: true }, 'incompatible_runtime'],
    [{ coolingDown: true }, 'cooling_down'],
  ];
  it.each(exclusions)('preserves exclusion precedence for %o', async (overrides, expected) => {
    const eligibility = { ...base, ...overrides };
    const availability = vi.fn(async () => eligibility.available);
    const resolve = vi.fn(async () => ({ model: 'mapped' }));
    const readQuota = vi.fn(async () => ({ quota: unknownQuota(), value: 'unused', refusalReason: null }));
    const candidate = await collectAutoRoutingCandidate({
      provider: 'claude-code', enabled: eligibility.enabled, policySkip: eligibility.policySkip,
      availability, inspect: () => eligibility, eligibility: (context) => context, resolve, readQuota,
    });
    expect(autoCandidateRefusal(eligibility)).toBe(expected);
    expect(candidate.refusalReason).toBe(expected);
    expect(candidate.quota).toBeNull();
    expect(availability).toHaveBeenCalledTimes(eligibility.enabled && !eligibility.policySkip ? 1 : 0);
    expect(resolve).not.toHaveBeenCalled();
    expect(readQuota).not.toHaveBeenCalled();
  });

  it.each(['exhausted', 'near_limit', 'unknown'] as const)('attaches the exact quota view and refusal for %s', async (state) => {
    const quota: QuotaView = { ...unknownQuota(), state };
    const readQuota = vi.fn(async () => ({ quota, value: { model: 'mapped' }, refusalReason: autoQuotaRefusal(quota) }));
    const resolve = vi.fn(async () => ({ model: 'mapped' }));
    const candidate = await collectAutoRoutingCandidate({
      provider: 'codex-cli', enabled: true, availability: async () => true,
      inspect: () => ({}), eligibility: () => ({}), resolve, readQuota,
    });
    expect(candidate.quota).toBe(quota);
    expect(candidate.available).toBe(true);
    expect(candidate.refusalReason).toBe(state === 'exhausted' ? 'quota_exhausted' : state === 'near_limit' ? 'quota_near_limit' : null);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(readQuota).toHaveBeenCalledTimes(1);
  });

  it('passes available=false and preserves policySkip without overwriting when disabled or policy-skipped', async () => {
    const availability = vi.fn(async () => true);
    const inspect = vi.fn((available: boolean) => ({ seenAvailable: available }));
    const resolve = vi.fn(async () => ({ model: 'mapped' }));
    const readQuota = vi.fn(async () => ({ quota: unknownQuota(), value: null, refusalReason: null }));

    const skipped = await collectAutoRoutingCandidate({
      provider: 'copilot-cli', enabled: true, policySkip: 'auto_disabled',
      availability, inspect, eligibility: () => ({}), resolve, readQuota,
    });
    expect(availability).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledWith(false);
    expect(skipped.available).toBe(false);
    expect(skipped.policySkip).toBe('auto_disabled');
    expect(skipped.refusalReason).toBe('auto_disabled');

    const disabled = await collectAutoRoutingCandidate({
      provider: 'claude-code', enabled: false,
      availability, inspect, eligibility: () => ({}), resolve, readQuota,
    });
    expect(disabled.available).toBe(false);
    expect('policySkip' in disabled).toBe(false);
    expect(disabled.refusalReason).toBe('cli_disabled');
    expect(resolve).not.toHaveBeenCalled();
    expect(readQuota).not.toHaveBeenCalled();
  });

  it('refuses a stale/missing mapping without a quota probe', async () => {
    const readQuota = vi.fn(async () => ({ quota: unknownQuota(), value: null, refusalReason: null }));
    const candidate = await collectAutoRoutingCandidate({
      provider: 'claude-code', enabled: true, availability: async () => true,
      inspect: () => ({}), eligibility: () => ({}), resolve: async () => null, readQuota,
    });
    expect(candidate.refusalReason).toBe('no_valid_mapping');
    expect(readQuota).not.toHaveBeenCalled();
  });

  it.each(['quota_incomplete', 'mapping_changed', 'auto_reserve', 'auto_budget_invalid'] as const)('retains router-specific refusal %s verbatim', async (refusalReason) => {
    const quota = unknownQuota();
    const candidate = await collectAutoRoutingCandidate({
      provider: 'antigravity-cli', enabled: true, availability: async () => true,
      inspect: () => ({}), eligibility: () => ({}), resolve: async () => ({ model: 'default' }),
      readQuota: async () => ({ quota, value: [], refusalReason }),
    });
    expect(candidate.refusalReason).toBe(refusalReason);
    expect(candidate.quota).toBe(quota);
  });
});

function unknownQuota(): QuotaView {
  return { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null };
}

const R = vi.hoisted(() => ({
  enabled: ['claude-code'] as string[],
  available: true,
  throws: false,
  coolingDown: false,
  mapping: true,
  /** The CLI has a chat driver, so its default Chat preference can run. */
  runtime: true,
  permissions: true,
  headless: true,
  quotaState: 'unknown' as QuotaView['state'],
  probes: [] as string[],
  models: [] as string[],
  quotas: [] as string[],
}));
vi.mock('../orchestrators', () => ({
  getAllProviders: () => [{ id: 'claude-code' }, { id: 'codex-cli' }, { id: 'copilot-cli' }],
  getProvider: (provider: string) => provider !== 'claude-code' ? undefined : {
    getCapabilities: () => ({ headless: R.headless, permissions: R.permissions }),
    checkAvailability: async () => {
      R.probes.push(provider);
      if (R.throws) throw new Error('binary check failed');
      return { available: R.available };
    },
  },
}));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: R.enabled }) }));
vi.mock('./orchestration-settings', () => ({
  getPresets: () => ({ 'claude-code': { medium: { model: 'mapped', effort: null } } }),
  getPresetsRevision: () => 0,
  getCopilotAuto: () => false,
  getAutoBudgetRules: () => undefined,
  getHelperAutoRules: () => [],
}));
vi.mock('./model-check', () => ({
  checkHelperModel: async (provider: string) => {
    R.models.push(provider);
    return R.mapping ? { ok: true } : { ok: false, message: 'missing model' };
  },
  checkHelperEffort: async () => ({ ok: true }),
  modelListFor: async () => null,
}));
vi.mock('./provider-quota', () => ({
  readProviderQuota: async (provider: string) => {
    R.quotas.push(provider);
    return { state: R.quotaState, unknownReason: 'not_read', source: 'none', asOf: null };
  },
  peekProviderQuota: () => ({ state: R.quotaState, unknownReason: 'not_read', source: 'none', asOf: null }),
  peekQuotaCalibrationPlan: () => undefined,
  isProviderCoolingDown: async () => R.coolingDown,
  isProviderCoolingDownNow: () => R.coolingDown,
  recheckProviderQuotaCooldown: async () => ({ coolingDown: R.coolingDown }),
}));
vi.mock('./helper-routing-changes', () => ({ setRoutingPolicyListener: () => undefined }));
vi.mock('./settings-audit', () => ({ appendSettingsAudit: async () => true }));
vi.mock('../telemetry/feature-events', () => ({ helperPresetsChanged: () => undefined }));
vi.mock('./log-service', () => ({ appLog: () => undefined }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: async () => ({}) }));
vi.mock('./free-agent-settings', () => ({ agentAccess: () => 'auto' }));
vi.mock('./chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: (): object | undefined => (R.runtime ? {} : undefined) }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => '/project' }));
vi.mock('./quota-history', () => ({ quotaHistoryV2: () => ({}) }));
vi.mock('./quota-burn-forecast', () => ({ triggerSharedPeerForecastRefresh: () => undefined }));
vi.mock('./helper-model-catalog', () => ({
  peekHelperRoutingModel: () => ({}),
}));
vi.mock('./helper-quota-pacing', () => ({
  _resetQuotaPacingForTesting: () => undefined,
  hasUnusableAntigravityFiveHourBucket: () => false,
  primaryPacingModelGroup: () => 'default',
}));
vi.mock('./helper-auto-state', () => ({
  _resetHelperAutoStateForTesting: () => undefined,
  rotationCursors: () => ({}),
  reserveAutoDecision: () => undefined,
}));


describe('fixed-input router characterization (pre-extraction decisions)', () => {
  beforeEach(() => {
    R.enabled = ['claude-code'];
    R.available = true;
    R.throws = false;
    R.coolingDown = false;
    R.mapping = true;
    R.runtime = true;
    R.permissions = true;
    R.headless = true;
    R.quotaState = 'unknown';
    R.probes = [];
    R.models = [];
    R.quotas = [];
  });
  const config: DurableAgentConfig = {
    id: 'agent', name: 'Agent', color: 'blue', createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'claude-code', autoRouting: { enabled: true, providerOrder: ['claude-code'], level: 'medium' },
  };
  async function helper() {
    const result = await planHelperStart({
      cli: 'auto', difficulty: 'medium', projectPath: '/project',
      auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
    });
    if (!result.ok || !result.plan) return result;
    return decideAutoPlan(result.plan, {}, 1234);
  }
  async function durable() {
    return resolveDurableAgentWakeProvider({ agentId: 'agent', projectPath: '/project', config, currentProvider: null, now: 1234 });
  }
  function counts(probes: number, models: number, quotas: number) {
    expect(R.probes).toEqual(Array<string>(probes).fill('claude-code'));
    expect(R.models).toEqual(Array<string>(models).fill('claude-code'));
    expect(R.quotas).toEqual(Array<string>(quotas).fill('claude-code'));
    R.probes = []; R.models = []; R.quotas = [];
  }
  it('preserves each router’s chosen model, reason and metadata with one probe/model check/quota read', async () => {
    const h = await helper();
    expect(h).toMatchObject({ ok: true, plan: {
      provider: 'claude-code', model: 'mapped', routing: {
        reason: 'only_candidate', resolved: { provider: 'claude-code', model: 'mapped', effort: null, difficulty: 'medium' },
        source: { provider: 'auto', model: 'custom_mapping', effort: 'cli_default' },
      },
    } });
    counts(1, 1, 1);
    expect(await durable()).toMatchObject({ action: 'switch', provider: 'claude-code', model: 'mapped', effort: null,
      reason: 'initial_selection', level: 'medium', presetSource: 'custom_mapping', verified: true });
    counts(1, 1, 1);
  });

  const cases: Array<[string, () => void, string, number, number, number]> = [
    ['disabled', () => { R.enabled = ['codex-cli']; }, 'cli_disabled', 0, 0, 0],
    ['unavailable', () => { R.available = false; }, 'cli_unavailable', 1, 0, 0],
    ['throwing', () => { R.throws = true; }, 'cli_unavailable', 1, 0, 0],
    ['cooldown', () => { R.coolingDown = true; }, 'cooling_down', 1, 0, 0],
    ['mapping missing', () => { R.mapping = false; }, 'no_valid_mapping', 1, 2, 0],
    ['quota exhausted', () => { R.quotaState = 'exhausted'; }, 'quota_exhausted', 1, 1, 1],
    ['quota near limit', () => { R.quotaState = 'near_limit'; }, 'quota_near_limit', 1, 1, 1],
  ];
  it.each(cases)('preserves both routers’ %s refusal and original probe counts', async (_name, arrange, reason, probes, models, quotas) => {
    arrange();
    const h = await helper();
    expect(h).toMatchObject({ ok: false, code: 'no_candidate', decision: {
      candidates: expect.arrayContaining([expect.objectContaining({ provider: 'claude-code', eligible: false, excluded: reason })]),
    } });
    counts(probes, models, quotas);
    const d = await durable();
    expect(d).toMatchObject({ action: 'stay', reason: 'no_eligible_candidate', evaluations: [
      expect.objectContaining({ provider: 'claude-code', eligible: false, excluded: reason }),
    ] });
    counts(probes, models, quotas);
  });
  it('retains durable-only runtime refusal without model/quota reads', async () => {
    R.runtime = false;
    expect(await durable()).toMatchObject({ evaluations: [expect.objectContaining({ excluded: 'incompatible_runtime' })] });
    counts(1, 0, 0);
  });
  it('retains helper-only headless refusal without model/quota reads', async () => {
    R.headless = false;
    expect(await planHelperStart({ cli: 'auto', difficulty: 'medium', projectPath: '/project', requireHeadless: true,
      auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
    })).toMatchObject({ ok: false, decision: { candidates: expect.arrayContaining([expect.objectContaining({ provider: 'claude-code', excluded: 'cli_unavailable' })]) } });
    counts(1, 0, 0);
  });
});

// Durable access policy is inspected before model/quota reads, independently of runtime.
it('retains durable access refusal with one binary probe and zero model/quota requests', async () => {
  R.enabled = ['claude-code']; R.available = true; R.throws = false;
  R.permissions = false; R.runtime = true; R.coolingDown = false;
  R.probes = []; R.models = []; R.quotas = [];
  const config: DurableAgentConfig = {
    id: 'access', name: 'Access', color: 'blue', createdAt: '2026-01-01T00:00:00.000Z',
    autoRouting: { enabled: true, providerOrder: ['claude-code'] },
  };
  expect(await resolveDurableAgentWakeProvider({ agentId: 'access', projectPath: '/project', config, currentProvider: null, now: 1234 }))
    .toMatchObject({ evaluations: [expect.objectContaining({ excluded: 'incompatible_access' })] });
  expect(R.probes).toEqual(['claude-code']);
  expect(R.models).toEqual([]);
  expect(R.quotas).toEqual([]);
});
