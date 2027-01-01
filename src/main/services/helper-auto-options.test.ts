import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoBudgetRules } from '../../shared/helper-auto-budget';
import type { PresetCell, QuotaView, SavedPresets } from '../../shared/helper-routing';
import type { ModelList, OrchestratorProvider } from '../orchestrators/types';
import type { ResolvedCell } from './helper-routing-cells';
import type { StartPlanResult, StartRefusal } from './helper-start-request';

const mocks = vi.hoisted(() => ({
  getAllProviders: vi.fn<() => OrchestratorProvider[]>(),
  getProvider: vi.fn<(id: string) => OrchestratorProvider | undefined>(),
  peekHelperRoutingModel: vi.fn<(provider: string, model: string, now: number) => { model?: string; reason: string }>(),
  resolveCell: vi.fn<(provider: string, level: string) => Promise<{ resolved: ResolvedCell | null; problems: string[] }>>(),
  appLog: vi.fn(),
  modelListFor: vi.fn<(provider: OrchestratorProvider) => Promise<ModelList | null>>(),
  getCopilotAuto: vi.fn<() => boolean>(),
  getPresets: vi.fn<() => SavedPresets>(),
  getAutoBudgetRules: vi.fn<() => AutoBudgetRules | undefined>(),
  getOrchestratorSettings: vi.fn<() => { enabled?: string[] }>(),
  isProviderCoolingDown: vi.fn<(provider: string, opts?: { pool?: string; model?: string }) => Promise<boolean>>(),
  readProviderQuota: vi.fn<(provider: string, opts?: { model?: string }) => Promise<QuotaView>>(),
  recheckProviderQuotaCooldown: vi.fn<(provider: string, opts?: { pool?: string; model?: string }) => Promise<{ coolingDown: boolean; clearedReason?: 'below_ceiling' | 'later_reset' | 'lower_usage' }>>(),
  triggerSharedPeerForecastRefresh: vi.fn(),
}));

vi.mock('../orchestrators', () => ({
  getAllProviders: mocks.getAllProviders,
  getProvider: mocks.getProvider,
}));

vi.mock('./helper-model-catalog', () => ({
  peekHelperRoutingModel: mocks.peekHelperRoutingModel,
}));

vi.mock('./helper-routing-cells', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./helper-routing-cells')>();
  return {
    ...actual,
    resolveCell: mocks.resolveCell,
  };
});

vi.mock('./helper-routing-settings', () => ({
  helperRoutingRevision: () => 'rev-test',
}));

vi.mock('./log-service', () => ({
  appLog: mocks.appLog,
}));

vi.mock('./model-check', () => ({
  modelListFor: mocks.modelListFor,
}));

vi.mock('./orchestration-settings', () => ({
  getCopilotAuto: mocks.getCopilotAuto,
  getPresets: mocks.getPresets,
  getAutoBudgetRules: mocks.getAutoBudgetRules,
}));

vi.mock('./orchestrator-settings', () => ({
  getSettings: mocks.getOrchestratorSettings,
}));

vi.mock('./provider-quota', () => ({
  isProviderCoolingDown: mocks.isProviderCoolingDown,
  readProviderQuota: mocks.readProviderQuota,
  recheckProviderQuotaCooldown: mocks.recheckProviderQuotaCooldown,
}));

vi.mock('./quota-burn-forecast', () => ({
  triggerSharedPeerForecastRefresh: mocks.triggerSharedPeerForecastRefresh,
}));

import {
  antigravityRoutingModel,
  autoAllowed,
  candidateKey,
  decisionQuota,
  prepareAuto,
} from './helper-auto-options';

const NOW_ISO = '2026-12-25T18:00:00.000Z';
const FUTURE_ISO = '2026-12-26T18:00:00.000Z';

function makeProvider(
  id: string,
  opts: { available?: boolean; availabilityError?: unknown; headless?: boolean } = {},
): OrchestratorProvider {
  const available = opts.available ?? true;
  const headless = opts.headless ?? true;
  return {
    id,
    displayName: id,
    shortName: id,
    checkAvailability: vi.fn(async () => {
      if ('availabilityError' in opts) throw opts.availabilityError;
      return { available };
    }),
    getCapabilities: vi.fn(() => ({
      headless,
      structuredOutput: false,
      hooks: false,
      sessionResume: false,
      permissions: false,
      structuredMode: false,
    })),
  } as unknown as OrchestratorProvider;
}

function knownQuota(extra: Partial<QuotaView> = {}): QuotaView {
  return {
    state: 'known',
    source: 'cli_query',
    asOf: NOW_ISO,
    weekly: { usedPercent: 20, resetsAt: FUTURE_ISO },
    fiveHour: { usedPercent: 10, resetsAt: FUTURE_ISO },
    ...extra,
  };
}

function resolvedCell(model: string, effort: string | null = 'medium', source: ResolvedCell['source'] = 'builtin_mapping'): ResolvedCell {
  return { cell: { model, effort }, source, fallback: 'none' };
}

function expectRefusal(res: StartPlanResult): StartRefusal {
  expect(res.ok).toBe(false);
  if (res.ok === true) throw new Error('expected refusal');
  return res as StartRefusal;
}

function registerProviders(providers: OrchestratorProvider[]): void {
  const map = new Map(providers.map((p) => [p.id, p]));
  mocks.getAllProviders.mockReturnValue(providers);
  mocks.getProvider.mockImplementation((id) => map.get(id));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW_ISO));

  mocks.getAllProviders.mockReturnValue([]);
  mocks.getProvider.mockReturnValue(undefined);
  mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
  mocks.resolveCell.mockImplementation(async (provider) => {
    if (provider === 'claude-code') return { resolved: resolvedCell('sonnet', 'medium'), problems: [] };
    if (provider === 'codex-cli') return { resolved: resolvedCell('gpt-6.1-terra', 'medium'), problems: [] };
    if (provider === 'copilot-cli') return { resolved: resolvedCell('claude-sonnet-5.5', 'medium'), problems: [] };
    if (provider === 'antigravity-cli') return { resolved: resolvedCell('default', null), problems: [] };
    return { resolved: null, problems: ['unsupported'] };
  });
  mocks.modelListFor.mockResolvedValue(null);
  mocks.getCopilotAuto.mockReturnValue(true);
  mocks.getPresets.mockReturnValue({});
  mocks.getAutoBudgetRules.mockReturnValue(undefined);
  mocks.getOrchestratorSettings.mockReturnValue({ enabled: [] });
  mocks.isProviderCoolingDown.mockResolvedValue(false);
  mocks.readProviderQuota.mockResolvedValue(knownQuota());
  mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('helper-auto-options helpers', () => {
  it('decisionQuota keeps state/asOf and includes optional unknownReason/limitingWindow only when set', () => {
    const plain = decisionQuota({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      weekly: { usedPercent: 10, resetsAt: FUTURE_ISO },
    });
    expect(plain).toEqual({ state: 'known', asOf: NOW_ISO });
    expect('unknownReason' in plain).toBe(false);
    expect('limitingWindow' in plain).toBe(false);

    const rich = decisionQuota({
      state: 'unknown',
      source: 'none',
      asOf: null,
      unknownReason: 'stale',
      limitingWindow: 'weekly',
    });
    expect(rich).toEqual({
      state: 'unknown',
      asOf: null,
      unknownReason: 'stale',
      limitingWindow: 'weekly',
    });
  });

  it('candidateKey appends :default suffix', () => {
    expect(candidateKey('claude-code')).toBe('claude-code:default');
    expect(candidateKey('antigravity-cli')).toBe('antigravity-cli:default');
  });

  it('autoAllowed reads getCopilotAuto only for copilot-cli', () => {
    mocks.getCopilotAuto.mockReturnValue(false);
    expect(autoAllowed('copilot-cli')).toBe(false);
    mocks.getCopilotAuto.mockReturnValue(true);
    expect(autoAllowed('copilot-cli')).toBe(true);

    expect(autoAllowed('claude-code')).toBeUndefined();
    expect(autoAllowed('codex-cli')).toBeUndefined();
    expect(autoAllowed('antigravity-cli')).toBeUndefined();
    expect(autoAllowed('unknown-cli')).toBeUndefined();
  });

  it('antigravityRoutingModel returns explicit model or peeks catalog for default only when provider allows default preset', () => {
    const now = Date.parse(NOW_ISO);
    expect(antigravityRoutingModel('claude-code', 'sonnet', now)).toBeUndefined();
    expect(antigravityRoutingModel('claude-code', 'default', now)).toBeUndefined();
    expect(antigravityRoutingModel('unknown-cli', 'default', now)).toBeUndefined();

    expect(antigravityRoutingModel('antigravity-cli', 'gemini-3-pro', now)).toBe('gemini-3-pro');
    expect(mocks.peekHelperRoutingModel).not.toHaveBeenCalled();

    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-flash', reason: 'cached_catalog' });
    expect(antigravityRoutingModel('antigravity-cli', 'default', now)).toBe('gemini-3-flash');
    expect(mocks.peekHelperRoutingModel).toHaveBeenCalledWith('antigravity-cli', 'default', now);
  });
});

describe('prepareAuto candidate assembly and filtering', () => {
  it('triggers peer forecast refresh, marks unsupported enabled providers, sorts options by key, and omits empty optional fields', async () => {
    registerProviders([
      makeProvider('codex-cli'),
      makeProvider('claude-code'),
      makeProvider('copilot-cli'),
      makeProvider('custom-unsupported'),
      makeProvider('disabled-unsupported'),
    ]);
    mocks.getOrchestratorSettings.mockReturnValue({
      enabled: ['codex-cli', 'claude-code', 'custom-unsupported'],
    });
    const customCell: PresetCell = { model: 'sonnet-custom', effort: 'high' };
    mocks.getPresets.mockReturnValue({ 'claude-code': { medium: customCell } });
    mocks.resolveCell.mockImplementation(async (provider) => {
      if (provider === 'claude-code') return { resolved: resolvedCell('sonnet-custom', 'high', 'custom_mapping'), problems: [] };
      return { resolved: resolvedCell('gpt-6.1-terra', 'medium'), problems: [] };
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj', taskProfile: 'implementation' });

    expect(mocks.triggerSharedPeerForecastRefresh).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    const pending = result.plan.pendingAuto;
    expect(pending.options.map((o) => o.key)).toEqual(['claude-code:default', 'codex-cli:default']);
    expect(pending.options[0].configuredCell).toEqual(customCell);
    expect(pending.options[0].configuredCell).not.toBe(customCell);
    expect(pending.skipped).toEqual({
      'custom-unsupported': 'auto_not_supported',
      'copilot-cli': 'cli_disabled',
    });
    expect(mocks.getCopilotAuto).not.toHaveBeenCalled();
    expect('disabled-unsupported' in pending.skipped).toBe(false);
    expect('poolSkips' in pending).toBe(false);
    expect('cooldownCleared' in pending).toBe(false);
    expect('orchestratorCli' in pending).toBe(false);
    expect(pending.difficulty).toBe('medium');
    expect(pending.taskProfile).toBe('implementation');
  });

  it('marks unsupported providers when enabled list is empty or omitted and preserves orchestratorCli when passed', async () => {
    registerProviders([makeProvider('claude-code'), makeProvider('other-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({});

    const result = await prepareAuto({ difficulty: 'easy', projectPath: '/proj', orchestratorCli: 'claude-code' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.skipped['other-cli']).toBe('auto_not_supported');
    expect(result.plan.pendingAuto.orchestratorCli).toBe('claude-code');
  });

  it('skips copilot-cli with auto_disabled without probing availability when getCopilotAuto is false', async () => {
    const claude = makeProvider('claude-code');
    const copilot = makeProvider('copilot-cli');
    registerProviders([claude, copilot]);
    mocks.getCopilotAuto.mockReturnValue(false);

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.skipped['copilot-cli']).toBe('auto_disabled');
    expect(copilot.checkAvailability).not.toHaveBeenCalled();
  });

  it('marks unavailable, throwing-availability, non-headless, unmapped, and cooling-down providers appropriately', async () => {
    const claude = makeProvider('claude-code', { available: true, headless: true });
    const codex = makeProvider('codex-cli', { availabilityError: new TypeError('boom') });
    const copilot = makeProvider('copilot-cli', { available: true, headless: false });
    registerProviders([claude, codex, copilot]);

    const result = await prepareAuto({ difficulty: 'hard', projectPath: '/proj', requireHeadless: true });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code']);
    expect(result.plan.pendingAuto.skipped['codex-cli']).toBe('cli_unavailable');
    expect(result.plan.pendingAuto.skipped['copilot-cli']).toBe('cli_unavailable');
    expect(mocks.isProviderCoolingDown).not.toHaveBeenCalledWith('codex-cli');
    expect(mocks.appLog).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Auto: could not check a provider',
      expect.objectContaining({ meta: { provider: 'codex-cli', error: 'TypeError' } }),
    );
  });

  it('records unknown error name when availability throws a non-Error value and marks no_valid_mapping when resolveCell returns null', async () => {
    registerProviders([
      makeProvider('claude-code'),
      makeProvider('codex-cli', { availabilityError: 'raw string failure' }),
      makeProvider('copilot-cli'),
    ]);
    mocks.resolveCell.mockImplementation(async (provider) => {
      if (provider === 'copilot-cli') return { resolved: null, problems: ['stale'] };
      return { resolved: resolvedCell('sonnet', 'medium'), problems: [] };
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.skipped['codex-cli']).toBe('cli_unavailable');
    expect(result.plan.pendingAuto.skipped['copilot-cli']).toBe('no_valid_mapping');
    expect(mocks.appLog).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Auto: could not check a provider',
      expect.objectContaining({ meta: { provider: 'codex-cli', error: 'unknown' } }),
    );
  });

  it('rechecks cooling-down providers: keeps cooling_down when still active and records cooldownCleared when cleared', async () => {
    registerProviders([makeProvider('claude-code'), makeProvider('codex-cli'), makeProvider('copilot-cli')]);
    mocks.isProviderCoolingDown.mockImplementation(async (p) => p === 'claude-code' || p === 'codex-cli');
    mocks.recheckProviderQuotaCooldown.mockImplementation(async (p) => {
      if (p === 'claude-code') return { coolingDown: false, clearedReason: 'below_ceiling' };
      return { coolingDown: true };
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code', 'copilot-cli']);
    expect(result.plan.pendingAuto.skipped['codex-cli']).toBe('cooling_down');
    expect(result.plan.pendingAuto.cooldownCleared).toEqual({ 'claude-code': 'below_ceiling' });
    // Cooling-down provider (codex-cli) must short-circuit before cell resolution and quota reads
    expect([...mocks.resolveCell.mock.calls].sort((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ['claude-code', 'medium'],
      ['copilot-cli', 'medium'],
    ]);
    expect([...mocks.readProviderQuota.mock.calls].sort((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ['claude-code', { model: 'sonnet' }],
      ['copilot-cli', { model: 'claude-sonnet-5.5' }],
    ]);
  });

  it('omits cooldownCleared when cooldown recheck clears without a clearedReason', async () => {
    registerProviders([makeProvider('claude-code')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code'] });
    mocks.isProviderCoolingDown.mockResolvedValue(true);
    mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: false });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code']);
    expect('cooldownCleared' in result.plan.pendingAuto).toBe(false);
  });

  it('propagates cooldownCleared into noCandidate decision when all remaining options are exhausted', async () => {
    registerProviders([makeProvider('claude-code')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code'] });
    mocks.isProviderCoolingDown.mockResolvedValue(true);
    mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: false, clearedReason: 'below_ceiling' });
    mocks.readProviderQuota.mockResolvedValue(knownQuota({ state: 'exhausted', limitingWindow: 'weekly' }));

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    const claudeCandidate = refused.decision?.candidates.find((c) => c.provider === 'claude-code');
    expect(claudeCandidate?.cooldownClearedReason).toBe('below_ceiling');
  });

  it('returns noCandidate when all options are exhausted or near_limit and no budget rules exist, but keeps ok:true when budget rules exist', async () => {
    registerProviders([makeProvider('claude-code'), makeProvider('codex-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code', 'codex-cli'] });
    mocks.readProviderQuota.mockImplementation(async (provider) => {
      if (provider === 'claude-code') return knownQuota({ state: 'exhausted', limitingWindow: 'weekly' });
      return knownQuota({ state: 'near_limit', limitingWindow: 'fiveHour' });
    });

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj', orchestratorCli: 'claude-code' }));
    expect(refused.code).toBe('no_candidate');

    mocks.getAutoBudgetRules.mockReturnValue({
      mode: 'reset_aware',
      reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': 10 },
    });
    const allowedWithBudget = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(allowedWithBudget.ok).toBe(true);
    if (!allowedWithBudget.ok || !allowedWithBudget.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(allowedWithBudget.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code', 'codex-cli']);
    expect(allowedWithBudget.plan.pendingAuto.skipped).toEqual({ 'copilot-cli': 'cli_disabled' });
  });

  it('skips antigravity-cli with quota_incomplete when single-pool weekly quota is absent or unreadable, without fetching pool model lists', async () => {
    registerProviders([makeProvider('claude-code'), makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code', 'antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'opaque-unmatched-id', reason: 'cached_catalog' });

    // Case 1: known 5h bucket only -> state is 'known', weekly is null (!quota.weekly branch)
    mocks.readProviderQuota.mockImplementation(async (provider) => {
      if (provider === 'antigravity-cli') {
        return {
          state: 'known',
          source: 'cli_query',
          asOf: NOW_ISO,
          buckets: [{ group: 'Gemini', bucket: 'g-5h', window: '5h', usedPercent: 10, resetsAt: FUTURE_ISO }],
        };
      }
      return knownQuota();
    });

    const res1 = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(res1.ok).toBe(true);
    if (!res1.ok || !res1.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(res1.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code']);
    expect(res1.plan.pendingAuto.skipped['antigravity-cli']).toBe('quota_incomplete');
    expect(mocks.modelListFor).not.toHaveBeenCalled();

    // Case 2: unreadable weekly bucket -> weekly object is non-null, state is 'unknown' (quota.state === 'unknown' branch)
    mocks.readProviderQuota.mockImplementation(async (provider) => {
      if (provider === 'antigravity-cli') {
        return {
          state: 'known',
          source: 'cli_query',
          asOf: NOW_ISO,
          buckets: [{ group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: null, resetsAt: FUTURE_ISO }],
        };
      }
      return knownQuota();
    });
    const res2 = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(res2.ok).toBe(true);
    if (!res2.ok || !res2.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(res2.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code']);
    expect(res2.plan.pendingAuto.skipped['antigravity-cli']).toBe('quota_incomplete');
    expect(mocks.modelListFor).not.toHaveBeenCalled();
  });
});

describe('prepareAuto multi-pool quota assembly', () => {
  const MULTI_POOL_QUOTA: QuotaView = {
    state: 'known',
    source: 'cli_query',
    asOf: NOW_ISO,
    buckets: [
      { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 30, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
      { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 15, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4'] },
      { group: 'Untried', bucket: 'u-week', window: 'weekly', usedPercent: 0, resetsAt: null, models: ['codename-x'] },
    ],
  };

  it('expands multi-pool provider into home option (candidateKey) and secondary pool options (poolKey), including untried pools and skipping invalid/hidden/default models', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockResolvedValue(MULTI_POOL_QUOTA);
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'default', label: 'Claude Default' },
        { id: 'claude-hidden', label: 'Claude Hidden', hidden: true },
        { id: 'bad model id', label: 'Claude Invalid' },
        { id: 'opaque-id-1', label: 'Claude Sonnet 4' },
        { id: 'codename-x', label: 'Opaque Unmapped Label' },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    const opts = result.plan.pendingAuto.options;
    expect(opts.map((o) => o.key)).toEqual([
      'antigravity-cli:default',
      'antigravity-cli:pool:Claude',
      'antigravity-cli:pool:Untried',
    ]);
    // Home pool keeps preset cell, candidateKey, and its own scoped pool quota (30% weekly)
    expect(opts[0]).toMatchObject({
      provider: 'antigravity-cli',
      pool: 'Gemini',
      key: 'antigravity-cli:default',
      cell: { cell: { model: 'default', effort: null }, source: 'builtin_mapping', fallback: 'none' },
      quota: { state: 'known', weekly: { usedPercent: 30, resetsAt: FUTURE_ISO } },
    });
    expect('untried' in opts[0]).toBe(false);
    // Non-home pool matched by label gets source: 'auto', effort: null, and its own scoped pool quota (15% weekly)
    expect(opts[1]).toMatchObject({
      provider: 'antigravity-cli',
      pool: 'Claude',
      key: 'antigravity-cli:pool:Claude',
      cell: { cell: { model: 'opaque-id-1', effort: null }, source: 'auto', fallback: 'none' },
      quota: { state: 'known', weekly: { usedPercent: 15, resetsAt: FUTURE_ISO } },
    });
    // Untried pool is kept with untried: true and unknown/not_read scoped quota (never raw aggregate)
    expect(opts[2]).toMatchObject({
      provider: 'antigravity-cli',
      pool: 'Untried',
      key: 'antigravity-cli:pool:Untried',
      untried: true,
      cell: { cell: { model: 'codename-x', effort: null }, source: 'auto', fallback: 'none' },
      quota: { state: 'unknown', unknownReason: 'not_read' },
    });
  });

  it('resolves home pool via live model label when homeModel id alone does not map, reusing the fetched model list once', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'opaque-home-id', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 25, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 40, resetsAt: FUTURE_ISO },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'opaque-home-id', label: 'Gemini Pro' },
        { id: 'claude-sonnet-4', label: 'Claude Sonnet' },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(mocks.modelListFor).toHaveBeenCalledTimes(1);
    expect(result.plan.pendingAuto.options.map((o) => ({ key: o.key, pool: o.pool }))).toEqual([
      { key: 'antigravity-cli:default', pool: 'Gemini' },
      { key: 'antigravity-cli:pool:Claude', pool: 'Claude' },
    ]);
  });

  it('records poolSkips for unmapped pools and incomplete-quota pools, and rejects fallback/errored model lists', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        { group: 'Claude', bucket: 'c-5h', window: '5h', usedPercent: 10, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4'] },
        { group: 'UnreadablePool', bucket: 'u-week', window: 'weekly', usedPercent: null, resetsAt: FUTURE_ISO, models: ['unreadable-model'] },
        { group: 'OtherPool', bucket: 'o-week', window: 'weekly', usedPercent: 10, resetsAt: FUTURE_ISO, models: ['unlisted-model'] },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'claude-sonnet-4', label: 'Claude Sonnet' },
        { id: 'unreadable-model', label: 'Unreadable Model' },
      ],
    });

    const res = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(res.ok).toBe(true);
    if (!res.ok || !res.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(res.plan.pendingAuto.options.map((o) => o.pool)).toEqual(['Gemini']);
    expect(res.plan.pendingAuto.poolSkips).toEqual([
      { provider: 'antigravity-cli', pool: 'Claude', code: 'quota_incomplete' },
      { provider: 'antigravity-cli', pool: 'UnreadablePool', code: 'quota_incomplete' },
      { provider: 'antigravity-cli', pool: 'OtherPool', code: 'no_valid_mapping' },
    ]);

    // Fallback or liveError list returns null from livePoolModelList -> incomplete pools still report quota_incomplete ahead of no_valid_mapping
    mocks.modelListFor.mockResolvedValue({
      source: 'fallback',
      via: 'static',
      fetchedAt: Date.parse(NOW_ISO),
      models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet' }],
    });
    const resFallback = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(resFallback.ok).toBe(true);
    if (!resFallback.ok || !resFallback.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(resFallback.plan.pendingAuto.poolSkips).toEqual([
      { provider: 'antigravity-cli', pool: 'Claude', code: 'quota_incomplete' },
      { provider: 'antigravity-cli', pool: 'UnreadablePool', code: 'quota_incomplete' },
      { provider: 'antigravity-cli', pool: 'OtherPool', code: 'no_valid_mapping' },
    ]);

    // Throwing modelListFor logs warning and treats live list as null
    mocks.modelListFor.mockRejectedValue(new RangeError('cli failed'));
    const resErr = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(resErr.ok).toBe(true);
    expect(mocks.appLog).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Auto: could not list models for a quota pool',
      expect.objectContaining({ meta: { provider: 'antigravity-cli', error: 'RangeError' } }),
    );
  });

  it('records first matching provider poolSkip code in skipped when every pool is skipped, even alongside another healthy provider', async () => {
    registerProviders([makeProvider('claude-code'), makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code', 'antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockImplementation(async (provider) => {
      if (provider === 'claude-code') return knownQuota();
      return {
        state: 'known',
        source: 'cli_query',
        asOf: NOW_ISO,
        buckets: [
          // Non-home pool listed first and unmapped -> first poolSkip for antigravity-cli is no_valid_mapping
          { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 10, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4'] },
          // Home pool has only 5h bucket -> no weekly -> quota_incomplete
          { group: 'Gemini', bucket: 'g-5h', window: '5h', usedPercent: 20, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        ],
      };
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      liveError: 'timeout',
      fetchedAt: Date.parse(NOW_ISO),
      models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet' }],
    });

    const withFallback = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(withFallback.ok).toBe(true);
    if (!withFallback.ok || !withFallback.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(withFallback.plan.pendingAuto.options.map((o) => o.provider)).toEqual(['claude-code']);
    expect(withFallback.plan.pendingAuto.skipped['antigravity-cli']).toBe('no_valid_mapping');

    // When antigravity-cli is the sole enabled provider, noCandidate surfaces both pools
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.message).toContain('Gemini');
    expect(refused.message).toContain('Claude');
  });

  it('skips modelListFor when provider disappears before livePoolModelList runs', async () => {
    const agy = makeProvider('antigravity-cli');
    let agyLookups = 0;
    mocks.getAllProviders.mockReturnValue([agy]);
    mocks.getProvider.mockImplementation((id) => {
      if (id !== 'antigravity-cli') return undefined;
      agyLookups++;
      // Return provider for autoCandidateProviders + providerUsable, then undefined for livePoolModelList
      return agyLookups <= 2 ? agy : undefined;
    });
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 15, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4'] },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(mocks.modelListFor).not.toHaveBeenCalled();
    expect(result.plan.pendingAuto.options.map((o) => o.pool)).toEqual(['Gemini']);
    expect(result.plan.pendingAuto.poolSkips).toEqual([
      { provider: 'antigravity-cli', pool: 'Claude', code: 'no_valid_mapping' },
    ]);
  });

  it('keeps multi-pool candidates independent when home pool cannot be determined instead of collapsing to worst-pool aggregate', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'exhausted',
      source: 'cli_query',
      asOf: NOW_ISO,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 1, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4-6'] },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'default', label: 'Default' },
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options).toEqual([
      expect.objectContaining({
        provider: 'antigravity-cli',
        pool: 'Claude and GPT models',
        key: 'antigravity-cli:pool:Claude and GPT models',
        cell: { cell: { model: 'claude-sonnet-4-6', effort: null }, source: 'auto', fallback: 'none' },
        quota: expect.objectContaining({ state: 'exhausted' }),
      }),
      expect.objectContaining({
        provider: 'antigravity-cli',
        pool: 'Gemini Models',
        key: 'antigravity-cli:pool:Gemini Models',
        cell: { cell: { model: 'gemini-3-pro', effort: null }, source: 'auto', fallback: 'none' },
        quota: expect.objectContaining({ state: 'known', weekly: { usedPercent: 1, resetsAt: FUTURE_ISO } }),
      }),
    ]);
  });

  it('falls back to the single-candidate path on healthy multi-pool Antigravity when catalog is cold and no live model list is available', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options).toEqual([
      expect.objectContaining({
        provider: 'antigravity-cli',
        key: 'antigravity-cli:default',
        cell: { cell: { model: 'default', effort: null }, source: 'builtin_mapping', fallback: 'none' },
        quota: expect.objectContaining({ state: 'known', weekly: { usedPercent: 20, resetsAt: FUTURE_ISO } }),
      }),
    ]);
    expect(result.plan.pendingAuto.poolSkips).toBeUndefined();
  });

  it('falls back to single-candidate default when live model list has zero models matching any pool and no pool is cooling down or incomplete', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 25, resetsAt: FUTURE_ISO },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'default', label: 'Default' },
        { id: 'opaque-xyz', label: 'Unmatched Label' },
      ],
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options).toHaveLength(1);
    expect(result.plan.pendingAuto.options[0]).toMatchObject({
      provider: 'antigravity-cli',
      key: 'antigravity-cli:default',
      cell: { cell: { model: 'default', effort: null } },
    });
    expect(result.plan.pendingAuto.poolSkips).toBeUndefined();
  });

  it('refuses cleanly rather than bypassing a pool cooldown when live model list has no matching models and a pool is cooling down', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 25, resetsAt: FUTURE_ISO },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [{ id: 'opaque-xyz', label: 'Unmatched Label' }],
    });
    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Claude');
    mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: true });

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.decision?.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Claude', excluded: 'cooling_down' }),
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Gemini', excluded: 'no_valid_mapping' }),
    ]));
  });

  it('refuses cleanly when catalog is cold, no live model list is available, and one pool is cooling down', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.modelListFor.mockResolvedValue(null);
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
      ],
    });
    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Claude');
    mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: true });

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.decision?.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Claude', excluded: 'cooling_down' }),
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Gemini', excluded: 'no_valid_mapping' }),
    ]));
  });

  it('refuses with quota_incomplete when catalog is cold, live model list has zero matching models, and one pool is missing its weekly bucket', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [{ id: 'opaque-xyz', label: 'Unmatched Label' }],
    });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-5h', window: '5h', usedPercent: 10, resetsAt: FUTURE_ISO },
      ],
    });

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.decision?.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Claude', excluded: 'quota_incomplete' }),
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Gemini', excluded: 'no_valid_mapping' }),
    ]));
  });

  it('refuses with quota_incomplete when catalog is cold, no live model list is available, and one pool is missing its weekly bucket', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ reason: 'missing_catalog' });
    mocks.modelListFor.mockResolvedValue(null);
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Claude', bucket: 'c-5h', window: '5h', usedPercent: 10, resetsAt: FUTURE_ISO },
      ],
    });

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.decision?.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Claude', excluded: 'quota_incomplete' }),
      expect.objectContaining({ provider: 'antigravity-cli', pool: 'Gemini', excluded: 'no_valid_mapping' }),
    ]));
  });

  it('preserves an explicit unmapped custom preset model on the single-candidate path both with and without a live model list', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    const customPreset: PresetCell = { model: 'my-custom-codename', effort: null };
    mocks.getPresets.mockReturnValue({ 'antigravity-cli': { medium: customPreset } });
    mocks.resolveCell.mockResolvedValue({
      resolved: resolvedCell('my-custom-codename', null, 'custom_mapping'),
      problems: [],
    });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: 30, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4-6'] },
      ],
    });

    // With live model list that maps other models to pools, custom preset must NOT be silently replaced.
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'my-custom-codename', label: 'My Custom Model' },
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    });
    const withList = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(withList.ok).toBe(true);
    if (!withList.ok || !withList.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(withList.plan.pendingAuto.options).toHaveLength(1);
    expect(withList.plan.pendingAuto.options[0]).toMatchObject({
      provider: 'antigravity-cli',
      key: 'antigravity-cli:default',
      cell: { cell: { model: 'my-custom-codename', effort: null }, source: 'custom_mapping' },
    });
    expect(withList.plan.pendingAuto.options[0].pool).toBeUndefined();

    // Without a live model list, custom preset is also preserved instead of returning no_candidate.
    mocks.modelListFor.mockResolvedValue(null);
    const withoutList = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(withoutList.ok).toBe(true);
    if (!withoutList.ok || !withoutList.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(withoutList.plan.pendingAuto.options).toHaveLength(1);
    expect(withoutList.plan.pendingAuto.options[0]).toMatchObject({
      provider: 'antigravity-cli',
      key: 'antigravity-cli:default',
      cell: { cell: { model: 'my-custom-codename', effort: null }, source: 'custom_mapping' },
    });
  });

  it('skips only the cooling-down pool while keeping healthy sibling pools eligible in prepareAuto', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.readProviderQuota.mockResolvedValue({
      state: 'known',
      source: 'cli_query',
      asOf: NOW_ISO,
      buckets: [
        { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 5, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4-6'] },
      ],
    });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    });
    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Claude and GPT models');
    mocks.recheckProviderQuotaCooldown.mockResolvedValue({ coolingDown: true });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options.map((o) => o.pool)).toEqual(['Gemini Models']);
    expect(result.plan.pendingAuto.poolSkips).toEqual([
      { provider: 'antigravity-cli', pool: 'Claude and GPT models', code: 'cooling_down' },
    ]);
  });

  it('uses fresh Date.now() after async pool cooldown recovery and cold live quota reads so newer asOf readings are not dropped as quota_incomplete', async () => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.peekHelperRoutingModel.mockReturnValue({ model: 'gemini-3-pro', reason: 'cached_catalog' });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse(NOW_ISO),
      models: [
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    });

    // Case 1: Cold live read takes +50ms, returning asOf = NOW + 50ms, then pool cooldown recheck
    // takes another +50ms, clearing the cooldown and returning a fresh reading with asOf = NOW + 100ms.
    let readCall = 0;
    mocks.readProviderQuota.mockImplementation(async () => {
      readCall++;
      if (readCall === 1) {
        vi.setSystemTime(Date.parse(NOW_ISO) + 50);
        return {
          state: 'known',
          source: 'cli_query',
          asOf: new Date(Date.now()).toISOString(),
          buckets: [
            { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 5, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
            { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: 100, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4-6'] },
          ],
        };
      }
      vi.setSystemTime(Date.parse(NOW_ISO) + 100);
      return {
        state: 'known',
        source: 'cli_query',
        asOf: new Date(Date.now()).toISOString(),
        buckets: [
          { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 5, resetsAt: FUTURE_ISO, models: ['gemini-3-pro'] },
          { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: 15, resetsAt: FUTURE_ISO, models: ['claude-sonnet-4-6'] },
        ],
      };
    });
    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Claude and GPT models');
    mocks.recheckProviderQuotaCooldown.mockImplementation(async (_provider, opts) => {
      if (opts?.pool === 'Claude and GPT models') {
        return { coolingDown: false, clearedReason: 'below_ceiling' };
      }
      return { coolingDown: true };
    });

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options).toEqual([
      expect.objectContaining({
        provider: 'antigravity-cli',
        pool: 'Gemini Models',
        quota: expect.objectContaining({ state: 'known', weekly: { usedPercent: 5, resetsAt: FUTURE_ISO } }),
      }),
      expect.objectContaining({
        provider: 'antigravity-cli',
        pool: 'Claude and GPT models',
        quota: expect.objectContaining({ state: 'known', weekly: { usedPercent: 15, resetsAt: FUTURE_ISO } }),
      }),
    ]);
    expect(result.plan.pendingAuto.poolSkips).toBeUndefined();
    expect(result.plan.pendingAuto.cooldownCleared).toEqual({ 'antigravity-cli': 'below_ceiling' });
  });
});

describe('explicit preset models on a multi-pool provider', () => {
  const pools = (partner: { weekly: number; fiveHour: number; limitReached?: true }): QuotaView => ({
    state: partner.limitReached ? 'exhausted' : 'known',
    source: 'cli_query',
    asOf: NOW_ISO,
    unscopedLimitReached: false,
    buckets: [
      { group: 'Gemini Models', bucket: 'g-week', window: 'weekly', usedPercent: 83, resetsAt: FUTURE_ISO },
      { group: 'Gemini Models', bucket: 'g-5h', window: '5h', usedPercent: 12, resetsAt: FUTURE_ISO },
      { group: 'Claude and GPT models', bucket: 'c-week', window: 'weekly', usedPercent: partner.weekly, resetsAt: FUTURE_ISO },
      { group: 'Claude and GPT models', bucket: 'c-5h', window: '5h', usedPercent: partner.fiveHour, resetsAt: FUTURE_ISO, ...(partner.limitReached && { limitReached: true }) },
    ],
  });
  const preset = (model: string) => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
    mocks.resolveCell.mockResolvedValue({ resolved: resolvedCell(model, null, 'custom_mapping'), problems: [] });
    mocks.modelListFor.mockResolvedValue({
      source: 'live', via: 'handshake', fetchedAt: Date.parse(NOW_ISO),
      models: [{ id: 'claude-opus-5-5-low', label: 'Claude Opus' }, { id: 'opaque-id', label: 'Gemini Helium (High)' }, { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' }],
    });
  };
  const prepare = async () => {
    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    return result.plan.pendingAuto;
  };

  it.each([
    { weekly: 20, fiveHour: 5 },
    { weekly: 50, fiveHour: 99 },
    { weekly: 50, fiveHour: 100, limitReached: true as const },
  ])('offers only the configured model\'s pool, without listing models (partner $weekly% weekly, $fiveHour% 5-hour)', async (partner) => {
    for (const model of ['gemini-helium-medium', 'gemini-4-neon-high']) {
      preset(model);
      mocks.readProviderQuota.mockResolvedValue(pools(partner));
      const pending = await prepare();
      expect(pending.options).toEqual([expect.objectContaining({
        key: 'antigravity-cli:default',
        pool: 'Gemini Models',
        cell: { cell: { model, effort: null }, source: 'custom_mapping', fallback: 'none' },
        quota: expect.objectContaining({ state: 'low', weekly: { usedPercent: 83, resetsAt: FUTURE_ISO } }),
      })]);
      expect(pending.poolSkips).toBeUndefined();
    }
    expect(mocks.modelListFor).not.toHaveBeenCalled();
  });

  it('maps an opaque configured model by its label and still offers only that pool', async () => {
    preset('opaque-id');
    mocks.readProviderQuota.mockResolvedValue(pools({ weekly: 20, fiveHour: 5 }));
    expect((await prepare()).options.map((o) => [o.pool, o.cell.cell.model])).toEqual([['Gemini Models', 'opaque-id']]);
    expect(mocks.modelListFor).toHaveBeenCalledTimes(1);
  });

  it('refuses rather than crossing pools while the configured model\'s pool cools down, and ignores the sibling\'s cooldown', async () => {
    preset('gemini-helium-medium');
    mocks.readProviderQuota.mockResolvedValue(pools({ weekly: 20, fiveHour: 5 }));
    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Gemini Models');
    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
    expect(refused.decision?.candidates).toEqual([expect.objectContaining({ pool: 'Gemini Models', excluded: 'cooling_down' })]);

    mocks.isProviderCoolingDown.mockImplementation(async (_provider, opts) => opts?.pool === 'Claude and GPT models');
    const pending = await prepare();
    expect(pending.options.map((o) => o.pool)).toEqual(['Gemini Models']);
    expect(pending.poolSkips).toBeUndefined();
  });
});

describe('prepareAuto quota read timing', () => {
  const readTakesAWhile = (stampOffsetMs: number) => async (): Promise<QuotaView> => {
    vi.setSystemTime(Date.now() + 1_500);
    const asOf = new Date(Date.now() + stampOffsetMs).toISOString();
    return knownQuota({
      asOf,
      buckets: [
        { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt: FUTURE_ISO },
        { group: 'Gemini', bucket: 'g-5h', window: '5h', usedPercent: 10, resetsAt: FUTURE_ISO },
      ],
    });
  };

  beforeEach(() => {
    registerProviders([makeProvider('antigravity-cli')]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['antigravity-cli'] });
  });

  it('accepts a reading stamped while the quota read was in flight', async () => {
    mocks.readProviderQuota.mockImplementation(readTakesAWhile(0));

    const result = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(result.plan.pendingAuto.options.map((o) => o.key)).toEqual(['antigravity-cli:default']);
    expect(result.plan.pendingAuto.options[0].quota.state).toBe('known');
  });

  it('still rejects a reading dated after the read finished', async () => {
    mocks.readProviderQuota.mockImplementation(readTakesAWhile(60 * 60_000));

    const refused = expectRefusal(await prepareAuto({ difficulty: 'medium', projectPath: '/proj' }));
    expect(refused.code).toBe('no_candidate');
  });
});
