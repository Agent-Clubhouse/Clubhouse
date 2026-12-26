import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PRESETS,
  HELPER_ROUTING_LABELS,
  type PresetCell,
  type QuotaView,
  type SavedPresets,
} from '../../shared/helper-routing';
import type { AutoBudgetPolicy, AutoBudgetSetting } from '../../shared/helper-auto-budget';
import type { HelperAutoRule } from '../../shared/helper-auto-rules';
import type { ResolvedOrchestrationPolicy } from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import type { ModelList, OrchestratorId, OrchestratorProvider } from '../orchestrators';

const mocks = vi.hoisted(() => ({
  getAllProviders: vi.fn<() => OrchestratorProvider[]>(),
  getProvider: vi.fn<(id: OrchestratorId) => OrchestratorProvider | undefined>(),
  readProjectAgentDefaults: vi.fn<(projectPath: string) => Promise<{ helperAuto?: 'off' | null }>>(),
  checkCell: vi.fn<(provider: string, cell: PresetCell) => Promise<{ state: 'valid' | 'unverified' | 'stale'; staleReason?: 'model_unavailable' | 'effort_unavailable'; message?: string }>>(),
  resolveCell: vi.fn<(provider: string, level: string) => Promise<{ resolved: { cell: PresetCell; source: 'custom_mapping' | 'builtin_mapping'; fallback: 'none' | 'builtin_preset' | 'model_unverified' } | null; problems: string[] }>>(),
  appLog: vi.fn<(ns: string, level: string, msg: string, opts?: Record<string, unknown>) => void>(),
  modelListFor: vi.fn<(provider: OrchestratorProvider, refresh?: boolean) => Promise<ModelList | null>>(),
  getAutoHelpers: vi.fn<() => boolean>(),
  getPresets: vi.fn<() => SavedPresets>(),
  getPresetsRevision: vi.fn<() => number>(),
  getAutoBudgetSetting: vi.fn<() => AutoBudgetSetting | undefined>(),
  getHelperAutoRules: vi.fn<() => HelperAutoRule[]>(),
  getCopilotAuto: vi.fn<() => boolean>(),
  getOrchestratorSettings: vi.fn<() => { enabled?: string[] }>(),
  providerAvailabilityForDisplay: vi.fn<(provider: OrchestratorProvider, opts?: { refresh?: boolean; revision?: string }) => Promise<{ available: boolean }>>(),
  readProviderQuota: vi.fn<(provider: string) => Promise<QuotaView>>(),
  forceProviderQuota: vi.fn<(provider: string) => Promise<{ quota: QuotaView; outcome: string }>>(),
}));

vi.mock('../orchestrators', () => ({
  getAllProviders: mocks.getAllProviders,
  getProvider: mocks.getProvider,
}));

vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: mocks.readProjectAgentDefaults,
}));

vi.mock('./helper-routing-cells', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./helper-routing-cells')>();
  return {
    ...actual,
    checkCell: mocks.checkCell,
    resolveCell: mocks.resolveCell,
  };
});

vi.mock('./log-service', () => ({
  appLog: mocks.appLog,
}));

vi.mock('./model-check', () => ({
  modelListFor: mocks.modelListFor,
}));

vi.mock('./orchestration-settings', () => ({
  getAutoHelpers: mocks.getAutoHelpers,
  getPresets: mocks.getPresets,
  getPresetsRevision: mocks.getPresetsRevision,
  getAutoBudgetSetting: mocks.getAutoBudgetSetting,
  getHelperAutoRules: mocks.getHelperAutoRules,
  getCopilotAuto: mocks.getCopilotAuto,
}));

vi.mock('./orchestrator-settings', () => ({
  getSettings: mocks.getOrchestratorSettings,
}));

vi.mock('./provider-availability-display', () => ({
  providerAvailabilityForDisplay: mocks.providerAvailabilityForDisplay,
}));

vi.mock('./provider-quota', () => ({
  readProviderQuota: mocks.readProviderQuota,
  forceProviderQuota: mocks.forceProviderQuota,
}));

import {
  emitChanged,
  helperRoutingRevision,
  onHelperRoutingChanged,
  readHelperAuto,
  readHelperRouting,
  resetHelperRoutingRevisionForTesting,
  savedPartOf,
} from './helper-routing-settings';

function makeProvider(id: string): OrchestratorProvider {
  return { id, displayName: id, shortName: id } as unknown as OrchestratorProvider;
}

const KNOWN_QUOTA: QuotaView = {
  state: 'known',
  source: 'cli_query',
  asOf: '2026-12-25T12:00:00.000Z',
  weekly: { usedPercent: 20, resetsAt: '2026-12-30T00:00:00.000Z' },
};

beforeEach(() => {
  resetHelperRoutingRevisionForTesting();
  mocks.getAutoHelpers.mockReturnValue(true);
  mocks.getPresets.mockReturnValue({});
  mocks.getPresetsRevision.mockReturnValue(3);
  mocks.getAutoBudgetSetting.mockReturnValue(undefined);
  mocks.getHelperAutoRules.mockReturnValue([]);
  mocks.getCopilotAuto.mockReturnValue(true);
  mocks.getOrchestratorSettings.mockReturnValue({ enabled: [] });
  mocks.readProjectAgentDefaults.mockResolvedValue({});

  const claude = makeProvider('claude-code');
  const codex = makeProvider('codex-cli');
  const copilot = makeProvider('copilot-cli');
  const map: Record<string, OrchestratorProvider> = {
    'claude-code': claude,
    'codex-cli': codex,
    'copilot-cli': copilot,
  };
  mocks.getProvider.mockImplementation((id) => map[id]);
  mocks.getAllProviders.mockReturnValue([claude, codex, copilot]);
  mocks.providerAvailabilityForDisplay.mockResolvedValue({ available: true });
  mocks.readProviderQuota.mockResolvedValue(KNOWN_QUOTA);
  mocks.forceProviderQuota.mockResolvedValue({ quota: KNOWN_QUOTA, outcome: 'updated' });
  mocks.modelListFor.mockResolvedValue({
    source: 'live',
    via: 'handshake',
    fetchedAt: Date.parse('2026-12-25T11:00:00.000Z'),
    models: [
      { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], resolvedId: 'claude-sonnet-5' },
      { id: 'hidden-model', label: 'Hidden', hidden: true },
      { id: 'default', label: 'Default' },
    ],
  });
  mocks.checkCell.mockResolvedValue({ state: 'valid' });
  mocks.resolveCell.mockImplementation(async (provider, level) => ({
    resolved: {
      cell: BUILTIN_PRESETS[provider as keyof typeof BUILTIN_PRESETS][level as 'easy' | 'medium' | 'hard'],
      source: 'builtin_mapping',
      fallback: 'none',
    },
    problems: [],
  }));
});

afterEach(() => {
  resetHelperRoutingRevisionForTesting();
});

describe('revision helpers and change listeners', () => {
  it('formats revisions and parses savedPartOf strictly', () => {
    expect(helperRoutingRevision()).toBe('r3.0');
    expect(savedPartOf('r0.0')).toBe(0);
    expect(savedPartOf('r42.7')).toBe(42);
    expect(savedPartOf('r3')).toBeNull();
    expect(savedPartOf('3.0')).toBeNull();
    expect(savedPartOf('r3.0.1')).toBeNull();
    expect(savedPartOf('xr3.0')).toBeNull();
    expect(savedPartOf('r3.0x')).toBeNull();
    expect(savedPartOf('')).toBeNull();
  });

  it('deduplicates emissions by revision, isolates throwing listeners, and supports unsubscribe', () => {
    const seen: string[] = [];
    const unsubA = onHelperRoutingChanged(() => {
      throw new TypeError('listener boom');
    });
    const unsubB = onHelperRoutingChanged((rev) => {
      seen.push(rev);
    });

    emitChanged();
    emitChanged();
    expect(seen).toEqual(['r3.0']);
    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'warn', 'A helper routing listener failed', {
      meta: { error: 'TypeError' },
    });

    mocks.getPresetsRevision.mockReturnValue(4);
    emitChanged();
    expect(seen).toEqual(['r3.0', 'r4.0']);

    unsubA();
    unsubB();
    mocks.getPresetsRevision.mockReturnValue(5);
    emitChanged();
    expect(seen).toEqual(['r3.0', 'r4.0']);
  });
});

describe('readHelperAuto', () => {
  it('locks Dispatcher chat without reading project defaults, but allows dispatcherController', async () => {
    const locked = await readHelperAuto({ dispatcher: true, projectPath: '/proj' });
    expect(locked).toEqual({
      effective: false,
      source: 'dispatcher_locked',
      reason: 'dispatcher_locked',
      scopes: { app: { value: true, editable: false }, agent: { value: null, editable: false } },
    });
    expect(mocks.readProjectAgentDefaults).not.toHaveBeenCalled();

    mocks.readProjectAgentDefaults.mockResolvedValue({ helperAuto: 'off' });
    const controllerOff = await readHelperAuto({ dispatcher: true, dispatcherController: true, projectPath: '/proj' });
    expect(controllerOff).toEqual({
      effective: false,
      source: 'project',
      reason: 'project_off',
      scopes: {
        app: { value: true, editable: true },
        project: { value: 'off', choices: ['off', null], editable: true },
        agent: { value: null, editable: false },
      },
    });

    mocks.readProjectAgentDefaults.mockResolvedValue({});
    const controllerOn = await readHelperAuto({ dispatcherController: true, projectPath: '/proj' });
    expect(controllerOn.effective).toBe(true);
    expect(controllerOn.source).toBe('app');
    expect(controllerOn.scopes.project).toEqual({ value: null, choices: ['off', null], editable: true });
    expect(controllerOn.scopes.agent).toEqual({ value: null, editable: false });
  });

  it('combines app, project, and agent orchestration scopes', async () => {
    const appOnly = await readHelperAuto();
    expect(appOnly).toEqual({
      effective: true,
      source: 'app',
      scopes: { app: { value: true, editable: true } },
    });
    expect(mocks.readProjectAgentDefaults).not.toHaveBeenCalled();

    // App-wide Auto turned off propagates to both readHelperAuto and controller scopes.
    mocks.getAutoHelpers.mockReturnValue(false);
    const appOff = await readHelperAuto();
    expect(appOff).toEqual({
      effective: false,
      source: 'default',
      reason: 'not_enabled',
      scopes: { app: { value: false, editable: true } },
    });
    const controllerAppOff = await readHelperAuto({ dispatcherController: true });
    expect(controllerAppOff).toEqual({
      effective: false,
      source: 'default',
      reason: 'not_enabled',
      scopes: { app: { value: false, editable: true }, agent: { value: null, editable: false } },
    });
    mocks.getAutoHelpers.mockReturnValue(true);

    const policy: ResolvedOrchestrationPolicy = {
      orchestrate: true,
      access: 'same',
      control: 'hands-off',
      maxHelpers: 5,
      crossProjectHelpers: false,
      connectToDispatcher: true,
      autoHelpers: false,
      sources: {
        orchestrate: 'agent',
        access: 'default',
        control: 'default',
        maxHelpers: 'default',
        crossProjectHelpers: 'default',
        connectToDispatcher: 'default',
        autoHelpers: 'agent',
      },
    };
    const config = { id: 'a1', orchestration: { autoHelpers: false } } as DurableAgentConfig;
    const withAgent = await readHelperAuto({ projectPath: '/proj', agent: { config, policy } });
    expect(withAgent).toEqual({
      effective: false,
      source: 'agent',
      reason: 'not_enabled',
      scopes: {
        app: { value: true, editable: true },
        project: { value: null, choices: ['off', null], editable: true },
        persona: { value: null, editable: false },
        agent: { value: false, editable: true },
      },
    });

    // Project Auto off overrides an agent whose own autoHelpers is explicitly enabled.
    mocks.readProjectAgentDefaults.mockResolvedValue({ helperAuto: 'off' });
    const agentOnPolicy: ResolvedOrchestrationPolicy = {
      ...policy,
      autoHelpers: true,
      sources: { ...policy.sources, autoHelpers: 'agent' },
    };
    const agentOnConfig = { id: 'a1-on', orchestration: { autoHelpers: true } } as DurableAgentConfig;
    const projectOverridesAgent = await readHelperAuto({ projectPath: '/proj', agent: { config: agentOnConfig, policy: agentOnPolicy } });
    expect(projectOverridesAgent).toEqual({
      effective: false,
      source: 'project',
      reason: 'project_off',
      scopes: {
        app: { value: true, editable: true },
        project: { value: 'off', choices: ['off', null], editable: true },
        persona: { value: null, editable: false },
        agent: { value: true, editable: true },
      },
    });
    mocks.readProjectAgentDefaults.mockResolvedValue({});

    // Agent with unset orchestration.autoHelpers reports null (never undefined).
    const unsetConfig = { id: 'a2' } as DurableAgentConfig;
    const unsetPolicy: ResolvedOrchestrationPolicy = {
      ...policy,
      autoHelpers: false,
      sources: { ...policy.sources, autoHelpers: 'default' },
    };
    const unsetAgent = await readHelperAuto({ agent: { config: unsetConfig, policy: unsetPolicy } });
    expect(unsetAgent.scopes.agent).toEqual({ value: null, editable: true });
  });
});

describe('readHelperRouting', () => {
  it('orders preset providers stably, handles missing instances, and includes non-preset providers', async () => {
    const claude = makeProvider('claude-code');
    const copilot = makeProvider('copilot-cli');
    const customProvider = makeProvider('custom-cli');
    const providerMap: Record<string, OrchestratorProvider> = {
      'claude-code': claude,
      'copilot-cli': copilot,
    };
    mocks.getProvider.mockImplementation((id) => providerMap[id]);
    mocks.getAllProviders.mockReturnValue([claude, copilot, customProvider]);
    mocks.getOrchestratorSettings.mockReturnValue({ enabled: ['claude-code'] });
    mocks.modelListFor.mockResolvedValue({
      source: 'live',
      via: 'handshake',
      fetchedAt: Date.parse('2026-12-25T11:00:00.000Z'),
      models: [
        { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], resolvedId: 'claude-sonnet-5' },
        { id: 'haiku', label: 'Haiku' },
        { id: 'hidden-model', label: 'Hidden', hidden: true },
        { id: 'default', label: 'Default' },
      ],
    });

    const budgetPolicy: AutoBudgetPolicy = {
      version: 1,
      enabled: true,
      reserves: { 'claude-code': 10, 'codex-cli': 15 },
    };
    mocks.getAutoBudgetSetting.mockReturnValue(budgetPolicy);
    const rules: HelperAutoRule[] = [{
      id: 'rule-1',
      provider: 'claude-code',
      startMs: 1000,
      endMs: 2000,
      createdAtMs: 500,
      zone: 'UTC',
    }];
    mocks.getHelperAutoRules.mockReturnValue(rules);

    const settings = await readHelperRouting();
    expect(Object.keys(settings.providers)).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'custom-cli']);
    expect(mocks.forceProviderQuota).not.toHaveBeenCalled();
    expect(mocks.readProjectAgentDefaults).not.toHaveBeenCalled();
    expect(settings.auto.scopes.project).toBeUndefined();
    expect(settings.labels).toBe(HELPER_ROUTING_LABELS);
    expect(settings.revision).toBe('r3.0');
    expect(settings.copilotAuto).toBe(true);
    expect(settings.autoRules).toEqual({ rules, editable: true });
    expect(settings.autoBudget).toEqual({ policy: budgetPolicy, invalid: false, editable: true });

    const claudeView = settings.providers['claude-code'];
    expect(claudeView.autoEligible).toBe(true);
    if (claudeView.autoEligible) {
      expect(claudeView.enabled).toBe(true);
      expect(claudeView.available).toBe(true);
      expect(claudeView.quota).toEqual(KNOWN_QUOTA);
      expect('pools' in claudeView).toBe(false);
      expect(claudeView.choices).toEqual({
        source: 'live',
        asOf: '2026-12-25T11:00:00.000Z',
        models: [
          { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], resolvedId: 'claude-sonnet-5' },
          { id: 'haiku', label: 'Haiku', efforts: [] },
        ],
      });
      expect(claudeView.cells.medium.custom).toBeNull();
    }

    // Unregistered non-experimental preset provider stays visible, unavailable, without invoking probes.
    const codexView = settings.providers['codex-cli'];
    expect(codexView.autoEligible).toBe(true);
    if (codexView.autoEligible) {
      expect(codexView.enabled).toBe(false);
      expect(codexView.available).toBe(false);
      expect(codexView.choices).toEqual({ source: 'fallback', asOf: null, models: [] });
    }
    expect(mocks.providerAvailabilityForDisplay).not.toHaveBeenCalledWith(undefined, expect.anything());
    expect(mocks.modelListFor).not.toHaveBeenCalledWith(undefined, expect.anything());

    expect(settings.providers['custom-cli']).toEqual({
      autoEligible: false,
      reason: 'auto_not_supported',
      quota: KNOWN_QUOTA,
      cells: null,
    });
  });

  it('includes registered experimental providers with mixed-pool quota summaries and pools', async () => {
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const asOf = new Date(now - 10_000).toISOString();
    const resetsAt = new Date(now + 3_600_000).toISOString();
    const mixedQuota: QuotaView = {
      state: 'exhausted',
      source: 'cli_query',
      asOf,
      limitingWindow: 'weekly',
      resetsAt,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Claude', bucket: 'week', window: 'weekly', usedPercent: 100, resetsAt, limitReached: true },
        { group: 'Gemini', bucket: 'week', window: 'weekly', usedPercent: 20, resetsAt },
      ],
    };

    const claude = makeProvider('claude-code');
    const codex = makeProvider('codex-cli');
    const copilot = makeProvider('copilot-cli');
    const agy = makeProvider('antigravity-cli');
    const custom = makeProvider('custom-cli');
    const map: Record<string, OrchestratorProvider> = {
      'claude-code': claude,
      'codex-cli': codex,
      'copilot-cli': copilot,
      'antigravity-cli': agy,
    };
    mocks.getProvider.mockImplementation((id) => map[id]);
    mocks.getAllProviders.mockReturnValue([claude, codex, copilot, agy, custom]);
    mocks.getOrchestratorSettings.mockReturnValue({});
    mocks.readProviderQuota.mockImplementation(async (id) => (id === 'antigravity-cli' || id === 'custom-cli' ? mixedQuota : KNOWN_QUOTA));

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now);
      const settings = await readHelperRouting();
      expect(settings.autoBudget).toEqual({ policy: null, invalid: false, editable: true });
      expect(Object.keys(settings.providers)).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli', 'custom-cli']);

      const agyView = settings.providers['antigravity-cli'];
      expect(agyView.autoEligible).toBe(true);
      if (agyView.autoEligible) {
        expect(agyView.enabled).toBe(true);
        expect(agyView.pools).toHaveLength(2);
        expect(agyView.quota.state).toBe('known');
      }

      const customView = settings.providers['custom-cli'];
      expect(customView.autoEligible).toBe(false);
      expect(customView.quota.state).toBe('known');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders custom, stale, unverified, unresolved, and bound (minimum/maximum) cells accurately', async () => {
    const customEasy: PresetCell = { model: 'haiku-custom', effort: 'low' };
    const customMedium: PresetCell = { model: 'sonnet-stale', effort: 'medium' };
    const customHard: PresetCell = { model: 'opus-dead', effort: 'high' };
    const customMin: PresetCell = { model: 'mini-stale', effort: null };
    const customMax: PresetCell = { model: 'opus-max', effort: 'high' };
    mocks.getPresets.mockReturnValue({
      'claude-code': {
        easy: customEasy,
        medium: customMedium,
        hard: customHard,
        minimum: customMin,
        maximum: customMax,
      },
    });
    mocks.checkCell.mockImplementation(async (_provider, cell) => {
      if (cell.model === 'mini-stale' || cell.model === 'sonnet-stale' || cell.model === 'opus-dead') {
        return { state: 'stale', staleReason: 'model_unavailable' };
      }
      if (cell.model === 'opus-max') return { state: 'unverified' };
      return { state: 'valid' };
    });
    mocks.resolveCell.mockImplementation(async (provider, level) => {
      if (provider === 'claude-code' && level === 'easy') {
        return { resolved: { cell: customEasy, source: 'custom_mapping', fallback: 'none' }, problems: [] };
      }
      if (provider === 'claude-code' && level === 'medium') {
        return {
          resolved: { cell: BUILTIN_PRESETS['claude-code'].medium, source: 'builtin_mapping', fallback: 'builtin_preset' },
          problems: [],
        };
      }
      if (provider === 'claude-code' && level === 'hard') {
        return { resolved: null, problems: ['none left'] };
      }
      if (provider === 'codex-cli' && level === 'hard') {
        return { resolved: null, problems: ['builtin unavailable'] };
      }
      return {
        resolved: {
          cell: BUILTIN_PRESETS[provider as keyof typeof BUILTIN_PRESETS][level as 'easy' | 'medium' | 'hard'],
          source: 'builtin_mapping',
          fallback: 'none',
        },
        problems: [],
      };
    });

    const settings = await readHelperRouting();
    const claude = settings.providers['claude-code'];
    expect(claude.autoEligible).toBe(true);
    if (!claude.autoEligible) return;

    expect(claude.cells.easy).toMatchObject({
      effective: customEasy,
      source: 'custom',
      state: 'valid',
      custom: customEasy,
      editable: true,
    });
    expect('fallback' in claude.cells.easy).toBe(false);

    // Stale custom medium falls back to builtin: source is 'builtin', state reflects custom ('stale').
    expect(claude.cells.medium).toEqual({
      effective: BUILTIN_PRESETS['claude-code'].medium,
      source: 'builtin',
      state: 'stale',
      staleReason: 'model_unavailable',
      fallback: 'builtin_preset',
      custom: customMedium,
      builtin: BUILTIN_PRESETS['claude-code'].medium,
      editable: true,
    });

    // Unresolved custom hard keeps source 'custom', effective null, and omits fallback.
    expect(claude.cells.hard).toEqual({
      effective: null,
      source: 'custom',
      state: 'stale',
      staleReason: 'model_unavailable',
      custom: customHard,
      builtin: BUILTIN_PRESETS['claude-code'].hard,
      editable: true,
    });
    expect('fallback' in claude.cells.hard).toBe(false);

    // Stale custom minimum falls back to followed difficulty's effective cell.
    expect(claude.cells.minimum).toEqual({
      effective: customEasy,
      source: 'custom',
      state: 'stale',
      staleReason: 'model_unavailable',
      fallback: 'builtin_preset',
      custom: customMin,
      builtin: BUILTIN_PRESETS['claude-code'].easy,
      editable: true,
      follows: 'easy',
    });

    // Unverified custom maximum keeps its custom cell with model_unverified fallback.
    expect(claude.cells.maximum).toEqual({
      effective: customMax,
      source: 'custom',
      state: 'unverified',
      fallback: 'model_unverified',
      custom: customMax,
      builtin: BUILTIN_PRESETS['claude-code'].hard,
      editable: true,
    });

    // Unset minimum on codex-cli follows easy; unresolved builtin hard has source 'builtin' and effective null.
    const codex = settings.providers['codex-cli'];
    if (codex.autoEligible) {
      expect(codex.cells.minimum.follows).toBe('easy');
      expect(codex.cells.minimum.custom).toBeNull();
      expect(codex.cells.hard.effective).toBeNull();
      expect(codex.cells.hard.source).toBe('builtin');
      expect(codex.cells.maximum.follows).toBe('hard');
    }
  });

  it('tracks cell state changes on app-wide reads, passes autoContext/projectPath, and ignores project-scoped reads for revision', async () => {
    const revisions: string[] = [];
    onHelperRoutingChanged((rev) => revisions.push(rev));

    const first = await readHelperRouting();
    expect(first.revision).toBe('r3.0');
    expect(revisions).toEqual([]);

    // Flip ONLY a single non-easy cell (codex-cli hard) to unverified; project-scoped read must not bump stateEpoch.
    const codexHardModel = BUILTIN_PRESETS['codex-cli'].hard.model;
    mocks.checkCell.mockImplementation(async (provider, cell) => (
      provider === 'codex-cli' && cell.model === codexHardModel ? { state: 'unverified' } : { state: 'valid' }
    ));
    mocks.getAutoBudgetSetting.mockReturnValue('invalid');
    mocks.readProjectAgentDefaults.mockResolvedValue({ helperAuto: 'off' });
    const projectRead = await readHelperRouting({ projectPath: '/proj' });
    expect(projectRead.revision).toBe('r3.0');
    expect(projectRead.auto).toMatchObject({ effective: false, source: 'project', reason: 'project_off' });
    expect(projectRead.auto.scopes.project?.value).toBe('off');
    expect(projectRead.autoRules?.editable).toBe(false);
    expect(projectRead.autoBudget).toEqual({ policy: null, invalid: true, editable: false });
    expect(revisions).toEqual([]);

    // Explicit autoContext takes precedence over projectPath for auto evaluation.
    const overrideRead = await readHelperRouting({ projectPath: '/proj', autoContext: { dispatcher: true } });
    expect(overrideRead.auto.source).toBe('dispatcher_locked');

    // App-wide read notices the single non-easy cell state change and increments stateEpoch.
    const second = await readHelperRouting();
    expect(second.revision).toBe('r3.1');
    expect(revisions).toEqual(['r3.1']);

    // Identical state does not bump again.
    const third = await readHelperRouting();
    expect(third.revision).toBe('r3.1');
    expect(revisions).toEqual(['r3.1']);
  });

  it('handles refresh mode, model/availability errors, and quota failure outcomes cleanly', async () => {
    mocks.modelListFor.mockImplementation(async (p) => {
      if (p.id === 'claude-code' || p.id === 'copilot-cli') throw new Error('handshake failed');
      return null;
    });
    mocks.providerAvailabilityForDisplay.mockImplementation(async (p) => {
      if (p.id === 'codex-cli') throw new RangeError('probe failed');
      return { available: true };
    });
    mocks.forceProviderQuota.mockImplementation(async (provider) => {
      if (provider === 'claude-code') return { quota: KNOWN_QUOTA, outcome: 'timed_out' };
      if (provider === 'codex-cli') return { quota: KNOWN_QUOTA, outcome: 'failed' };
      return { quota: KNOWN_QUOTA, outcome: 'updated' };
    });

    const settings = await readHelperRouting({ refresh: true });
    expect(mocks.forceProviderQuota).toHaveBeenCalledTimes(3);
    expect(mocks.readProviderQuota).not.toHaveBeenCalled();

    const claude = settings.providers['claude-code'];
    const codex = settings.providers['codex-cli'];
    expect(claude.autoEligible && claude.choices).toEqual({ source: 'fallback', asOf: null, models: [] });
    expect(codex.autoEligible && codex.available).toBe(false);

    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper presets: asked a CLI again', {
      meta: { provider: 'claude-code', source: 'none', models: 0, outcome: 'list_failed+quota_timed_out' },
    });
    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper presets: asked a CLI again', {
      meta: { provider: 'codex-cli', source: 'none', models: 0, outcome: 'quota_failed' },
    });
    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper presets: asked a CLI again', {
      meta: { provider: 'copilot-cli', source: 'none', models: 0, outcome: 'list_failed' },
    });

    // Clean refresh with neither list failure nor quota failure logs outcome: 'ok'.
    mocks.modelListFor.mockResolvedValue(null);
    mocks.forceProviderQuota.mockResolvedValue({ quota: KNOWN_QUOTA, outcome: 'updated' });
    await readHelperRouting({ refresh: true });
    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'info', 'Helper presets: asked a CLI again', {
      meta: { provider: 'copilot-cli', source: 'none', models: 0, outcome: 'ok' },
    });
  });
});
