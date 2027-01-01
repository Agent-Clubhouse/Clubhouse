import { defaultAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import { AUTO_TIERS } from './helper-auto-policy';
import { classifyQuota, describeRouting, QUOTA_STALE_MS } from '../../shared/helper-routing';
import { HELPER_ROUTING_CATALOG_MAX_AGE_MS } from './helper-model-catalog';
import { AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from '../../shared/__fixtures__/antigravity-group-quota';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateProviderAvailabilityDisplay } from './provider-availability-display';
import type { ModelInfo, ModelList } from '../orchestrators';

const W = vi.hoisted(() => ({
  /** A write the defaults queue runs just before the next update (#3262). */
  aheadInQueue: null as null | (() => void),
  lists: new Map<string, unknown>(),
  /** What a provider's own cache holds. Only a forced read goes past it. */
  listCache: new Map<string, unknown>(),
  availabilityCalls: [] as string[],
  listCalls: [] as Array<{ provider: string; refresh: boolean }>,
  forcedQuota: [] as string[],
  forcedOutcome: 'ok' as string,
  saved: {} as Record<string, Record<string, { model: string; effort: string | null }>>,
  revision: 0,
  audit: [] as Array<Record<string, unknown>>,
  telemetry: [] as unknown[][],
  appAuto: false,
  copilotAuto: true,
  rules: [] as import('../../shared/helper-auto-rules').HelperAutoRule[],
  budget: undefined as import('../../shared/helper-auto-budget').AutoBudgetSetting | undefined,
  enabled: [] as string[],
  projects: new Map<string, Record<string, unknown>>(),
  quota: new Map<string, unknown>(),
  cooling: new Set<string>(),
  recheckClears: new Map<string, import('../../shared/helper-routing').QuotaCooldownClearReason>(),
  unavailable: new Set<string>(),
  noHeadless: new Set<string>(),
  /** A provider with no Auto mapping at all, for the page's excluded branch. */
  extraProvider: false,
  registryAgy: true,
  /** Milliseconds a provider's list read takes, to finish reads out of order. */
  listDelay: new Map<string, number>(),
}));

vi.mock('../orchestrators', () => {
  const provider = (id: string) => ({
    id,
    checkAvailability: async () => { W.availabilityCalls.push(id); return { available: !W.unavailable.has(id) }; },
    getCapabilities: () => ({ headless: !W.noHeadless.has(id) }),
    listModels: async (opts: { refresh?: boolean } = {}) => {
      W.listCalls.push({ provider: id, refresh: opts.refresh === true });
      const delay = W.listDelay.get(id);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!opts.refresh && W.listCache.has(id)) return W.listCache.get(id);
      const list = W.lists.get(id);
      if (list instanceof Error) throw list;
      if (W.listCache.has(id)) W.listCache.set(id, list);
      return list ?? null;
    },
    acceptsModel: (m: string, l: { models: Array<{ id: string; resolvedId?: string }> }) => m === 'default' || l.models.some((e) => e.id === m || e.resolvedId === m),
  });
  const all = ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'].map(provider);
  const other = provider('other-cli');
  const listed = () => (W.extraProvider ? [...all, other] : all).filter((p) => p.id !== 'antigravity-cli' || W.registryAgy);
  return { getProvider: (id: string) => listed().find((p) => p.id === id), getAllProviders: listed };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', () => ({
  createSettingsStore: <T>(_file: string, defaults: T) => {
    let value = JSON.parse(JSON.stringify(defaults)) as T;
    return { get: () => value, save: async (next: T) => { value = next; }, update: async (fn: (v: T) => T) => (value = fn(value)) };
  },
}));
vi.mock('./orchestration-settings', () => ({
  getPresets: () => W.saved,
  getPresetsRevision: () => W.revision,
  savePresets: async (presets: typeof W.saved) => { W.saved = presets; W.revision++; },
  getAutoBudgetSetting: () => W.budget,
  getHelperAutoRules: () => W.rules,
  saveHelperAutoRules: async (rules: typeof W.rules) => { W.rules = rules; W.revision++; },
  getAutoBudgetRules: () => W.budget === 'invalid' ? { mode: 'invalid' } : W.budget?.enabled ? { mode: 'reset_aware', reserves: W.budget.reserves } : undefined,
  stageAutoBudgetRestriction: () => () => undefined,
  saveAutoBudgetPolicy: async (policy: NonNullable<typeof W.budget>) => { W.budget = policy; W.revision++; },
  getAutoHelpers: () => W.appAuto,
  saveAutoHelpers: async (on: boolean) => { W.appAuto = on; W.revision++; },
  getCopilotAuto: () => W.copilotAuto,
  saveCopilotAuto: async (on: boolean) => { W.copilotAuto = on; W.revision++; },
  bumpPresetsRevision: async () => { W.revision++; },
}));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: W.enabled }) }));
vi.mock('./agent-settings-service', () => {
  // As the real one does, for a change that decides Auto.
  const write = (path: string, defaults: Record<string, unknown>) => {
    const changed = W.projects.get(path)?.helperAuto !== defaults.helperAuto;
    W.projects.set(path, defaults);
    if (changed) noteRoutingPolicyChanged();
  };
  return {
    readProjectAgentDefaults: async (path: string) => W.projects.get(path) ?? {},
    writeProjectAgentDefaults: async (path: string, defaults: Record<string, unknown>) => {
      const ahead = W.aheadInQueue;
      W.aheadInQueue = null;
      ahead?.();
      write(path, defaults);
    },
    // Read and write with nothing in between, as the real queue does (#3262).
    updateProjectAgentDefaults: async (path: string, update: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
      const ahead = W.aheadInQueue;
      W.aheadInQueue = null;
      ahead?.();
      const next = update(W.projects.get(path) ?? {});
      if (next) write(path, next);
      return next;
    },
  };
});
vi.mock('./provider-quota', () => ({
  peekQuotaCalibrationPlan: () => ({ plan: 'pro' }),
  readProviderQuota: async (provider: string) => W.quota.get(provider) ?? { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
  peekProviderQuota: (provider: string) => W.quota.get(provider) ?? { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
  forceProviderQuota: async (provider: string) => {
    W.forcedQuota.push(provider);
    return { quota: W.quota.get(provider) ?? { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }, outcome: W.forcedOutcome };
  },
  isProviderCoolingDown: async (provider: string) => W.cooling.has(provider),
  isProviderCoolingDownNow: (provider: string) => W.cooling.has(provider),
  recheckProviderQuotaCooldown: async (provider: string) => {
    const clearedReason = W.recheckClears.get(provider);
    if (clearedReason && W.cooling.has(provider)) {
      W.cooling.delete(provider);
      return { coolingDown: false, clearedReason };
    }
    return { coolingDown: W.cooling.has(provider) };
  },
}));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: () => () => undefined }));
vi.mock('./settings-audit', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-audit')>(),
  appendSettingsAudit: async (row: Record<string, unknown>) => { W.audit.push(row); return true; },
}));
vi.mock('../telemetry/feature-events', () => ({ helperAutoRefused: () => undefined, helperPresetsChanged: (...args: unknown[]) => { W.telemetry.push(args); } }));

import { getProvider } from '../orchestrators';
import { appLog } from './log-service';
import {
  HelperRoutingError,
  _resetHelperRoutingForTesting,
  _settleHelperRoutingForTesting,
  antigravityAutoQuota,
  decideAutoPlan,
  evaluateAutoHelperWake,
  helperRoutingRevision,
  onHelperRoutingChanged,
  planHelperStart,
  readHelperAuto,
  readHelperRouting,
  resolveAutoLevel,
  startDecisionRecord,
  updateHelperPresets,
} from './helper-routing';
import { commitAutoDecision, reservedLoad, rotationCursors, settleAutoDecision } from './helper-auto-state';
import { noteRoutingPolicyChanged } from './helper-routing-changes';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';

const m = (id: string, efforts: string[] = ['low', 'medium', 'high'], extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, label: id, efforts, ...extra });
const live = (models: ModelInfo[]): ModelList => ({ models, source: 'live', via: 'handshake', fetchedAt: 1000 });
const fallback = (models: ModelInfo[]): ModelList => ({ models, source: 'fallback', via: 'static', fetchedAt: 1000 });
const CLAUDE = [m('default', ['low', 'medium'], { isDefault: true }), m('opus'), m('sonnet'), m('haiku')];
const CODEX = [m('gpt-6.1-sol'), m('gpt-6.1-terra'), m('gpt-6-luna')];
/** As Copilot's live list gave it on 2026-11-08 (#3085), trimmed: Haiku 4.5 reports no levels. */
const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];
const COPILOT = [m('auto', []), m('claude-haiku-5.5', FIVE), m('claude-sonnet-5.5', FIVE), m('claude-opus-5.5', FIVE), m('claude-haiku-4.5', []), m('gpt-6.1-sol', FIVE)];
const base = { orchestratorCli: 'claude-code', projectPath: '/p' };

async function plan(request: Partial<Parameters<typeof planHelperStart>[0]>) {
  const result = await planHelperStart({ ...base, ...request });
  if (result.ok === false) throw new Error(`refused: ${result.message}`);
  return result.plan;
}

beforeEach(() => {
  invalidateProviderAvailabilityDisplay();
  W.availabilityCalls = [];
  W.lists = new Map<string, unknown>([['claude-code', live(CLAUDE)], ['codex-cli', live(CODEX)], ['copilot-cli', live(COPILOT)], ['antigravity-cli', live([m('default', [])])]]);
  W.listCache = new Map();
  W.aheadInQueue = null;
  W.listCalls = [];
  W.forcedQuota = [];
  W.forcedOutcome = 'ok';
  vi.mocked(appLog).mockClear();
  W.rules = [];
  W.saved = {};
  W.revision = 0;
  W.audit = [];
  W.telemetry = [];
  W.appAuto = false;
  W.copilotAuto = true;
  W.budget = undefined;
  W.enabled = [];
  W.projects = new Map();
  W.quota = new Map();
  W.cooling = new Set();
  W.recheckClears = new Map();
  W.unavailable = new Set();
  W.noHeadless = new Set();
  W.extraProvider = false;
  W.registryAgy = true;
  _resetHelperRoutingForTesting();
});

afterEach(() => { vi.restoreAllMocks(); });

describe('planHelperStart: precedence', () => {
  it('a start that asks for nothing has no plan: today\'s path, and it records nothing', async () => {
    expect(await plan({})).toBeNull();
  });

  it('a difficulty alone stays on the orchestrator\'s CLI and uses the built-in', async () => {
    const result = await plan({ difficulty: 'hard', orchestratorCli: 'codex-cli' });
    expect(result).toMatchObject({ provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing).toMatchObject({
      mode: 'preset', balanced: false, policyVersion: 5, reason: 'preset_on_cli', fallback: 'none',
      requested: { provider: null, model: null, effort: null, difficulty: 'hard' },
      resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
      source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' },
    });
  });

  it('a difficulty with a named CLI uses that CLI\'s preset, and never moves away from it', async () => {
    const result = await plan({ difficulty: 'easy', cli: 'codex-cli' });
    expect(result).toMatchObject({ provider: 'codex-cli', model: 'gpt-6-luna', effort: 'low' });
    expect(result!.routing.source.provider).toBe('request');
  });

  it('a saved preset wins over the built-in', async () => {
    W.saved = { 'claude-code': { easy: { model: 'sonnet', effort: 'low' } } };
    const result = await plan({ difficulty: 'easy' });
    expect(result).toMatchObject({ model: 'sonnet', effort: 'low' });
    expect(result!.routing.source.model).toBe('custom_mapping');
  });

  it('an explicit model stays authoritative, and a preset\'s effort isn\'t applied to it', async () => {
    const result = await plan({ difficulty: 'hard', model: 'sonnet', cli: 'claude-code' });
    expect(result).toMatchObject({ model: 'sonnet' });
    expect(result!.effort).toBeUndefined();
    expect(result!.routing).toMatchObject({ reason: 'explicit_request', source: { model: 'request', effort: 'cli_default' } });
  });

  it('an explicit effort wins over the preset\'s, on the preset\'s model', async () => {
    const result = await plan({ difficulty: 'hard', effort: 'low' });
    expect(result).toMatchObject({ model: 'opus', effort: 'low' });
    expect(result!.routing).toMatchObject({ reason: 'preset_on_cli', source: { model: 'builtin_mapping', effort: 'request' } });
  });

  it('explicit Sol is what runs, whatever the presets say, and is recorded as asked', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'gpt-6-luna', effort: 'low' } } };
    const result = await plan({ cli: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' });
    expect(result).toMatchObject({ provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing).toMatchObject({
      mode: 'explicit', balanced: false, reason: 'explicit_request',
      requested: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: null },
      source: { provider: 'request', model: 'request', effort: 'request' },
    });
  });

  it('refuses a difficulty on a CLI with no presets, with a reason', async () => {
    const result = await planHelperStart({ ...base, cli: 'other-cli', difficulty: 'easy' });
    expect(result).toMatchObject({ ok: false, code: 'auto_not_supported' });
  });
});

describe('planHelperStart: stale and unverified presets', () => {
  it('uses the built-in for a stale saved model, and says so', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'gone', effort: 'high' } } };
    const result = await plan({ difficulty: 'hard', cli: 'codex-cli' });
    expect(result).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing).toMatchObject({ fallback: 'builtin_preset', source: { model: 'builtin_mapping' } });
    expect(W.saved['codex-cli'].hard.model).toBe('gone');
  });

  it('validates effort too: a good model with a bad effort is stale, never run at a default', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'gpt-6-luna', effort: 'ultra' } } };
    const result = await plan({ difficulty: 'hard', cli: 'codex-cli' });
    expect(result).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing.fallback).toBe('builtin_preset');
  });

  it('refuses with no_valid_mapping when nothing valid is left, naming why, and never picks the CLI default', async () => {
    W.lists.set('codex-cli', live([m('gpt-6-luna')]));
    W.saved = { 'codex-cli': { hard: { model: 'gone', effort: 'high' } } };
    const result = await planHelperStart({ ...base, difficulty: 'hard', cli: 'codex-cli' });
    expect(result).toMatchObject({ ok: false, code: 'no_valid_mapping' });
    if (result.ok === false) {
      expect(result.message).toContain('your saved choice');
      expect(result.message).toContain('the default');
      expect(result.message).toContain('gone');
    }
  });

  it('a list that may be stale doesn\'t refuse: usable, and it says so', async () => {
    W.lists.set('codex-cli', fallback([m('gpt-5')]));
    const result = await plan({ difficulty: 'hard', cli: 'codex-cli' });
    expect(result).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing.fallback).toBe('model_unverified');
    expect(result!.warning).toContain('fallback model list');
  });

  it('a list that can\'t be read doesn\'t refuse either', async () => {
    W.lists.set('codex-cli', new Error('handshake timed out'));
    const result = await plan({ difficulty: 'hard', cli: 'codex-cli' });
    expect(result!.routing.fallback).toBe('model_unverified');
    expect(result!.warning).toContain('handshake timed out');
  });

  it('a saved "default" is stale, so a hard start never runs on an unknown default', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'default', effort: null } } };
    const result = await plan({ difficulty: 'hard', cli: 'codex-cli' });
    expect(result).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(result!.routing).toMatchObject({ fallback: 'builtin_preset', source: { model: 'builtin_mapping' } });
  });

  it('a cell can leave the level to the CLI', async () => {
    W.saved = { 'claude-code': { hard: { model: 'opus', effort: null } } };
    const result = await plan({ difficulty: 'hard' });
    expect(result!.model).toBe('opus');
    expect(result!.effort).toBeUndefined();
    expect(result!.routing.source.effort).toBe('cli_default');
  });
});

describe('readHelperRouting', () => {
  it('starts availability before a cold model catalog finishes', async () => {
    const provider = getProvider('codex-cli')!;
    let release!: (list: ModelList) => void;
    const catalog = new Promise<ModelList>(resolve => { release = resolve; });
    vi.spyOn(provider, 'listModels').mockReturnValueOnce(catalog);
    const read = readHelperRouting();
    // No timing threshold or sleep: the probe must start while the catalog is blocked.
    await Promise.resolve();
    expect(W.availabilityCalls).toContain('codex-cli');
    release(live(CODEX));
    await read;
  });

  it('reuses availability probes on warm reads while reading changed catalogs and presets', async () => {
    await readHelperRouting();
    expect(W.availabilityCalls).toHaveLength(4);
    await readHelperRouting();
    expect(W.availabilityCalls).toHaveLength(4);
    // The display cache holds no model or preset data. Replace the provider's
    // already-refreshed catalog and saved mapping while availability stays warm.
    const list = { source: 'live', via: 'handshake', fetchedAt: 2000,
      models: [{ id: 'new-model', label: 'New model', efforts: ['high'] }] };
    W.lists.set('codex-cli', list);
    W.listCache.set('codex-cli', list);
    W.saved = { 'codex-cli': { hard: { model: 'new-model', effort: 'high' } } };
    W.revision++;
    const updated = await readHelperRouting();
    expect(updated.providers['codex-cli']).toMatchObject({
      choices: { models: [{ id: 'new-model', label: 'New model', efforts: ['high'] }] },
      cells: { hard: { effective: { model: 'new-model', effort: 'high' }, source: 'custom', state: 'valid' } },
    });
    expect(W.availabilityCalls).toHaveLength(8);
  });

  it('refreshes availability with an explicit refresh even while the observation is warm', async () => {
    await readHelperRouting();
    W.unavailable.add('codex-cli');
    expect((await readHelperRouting({ refresh: true })).providers['codex-cli']).toMatchObject({ available: false });
    expect(W.availabilityCalls).toHaveLength(8);
    expect(W.forcedQuota).toHaveLength(4);
  });

  it('exposes budget capability and committed values, preserves old partial updates, and refuses project/stale/relaxation edits', async () => {
    expect((await readHelperRouting()).autoBudget).toEqual({ policy: null, invalid: false, editable: true });
    W.copilotAuto = false;
    const policy = defaultAutoBudgetPolicy();
    const revision = helperRoutingRevision();
    await updateHelperPresets({ revision, autoBudgetPolicy: policy }, { surface: 'ui' });
    expect(W.budget).toEqual(policy);
    expect(W.appAuto).toBe(false);
    expect(W.copilotAuto).toBe(false);
    expect(W.saved).toEqual({});
    await expect(updateHelperPresets({ revision, autoBudgetPolicy: { ...policy, enabled: false } }, { surface: 'ui' }))
      .rejects.toMatchObject({ code: 'helper_routing_stale' });
    await updateHelperPresets({ revision: helperRoutingRevision(), reset: {} }, { surface: 'mcp' });
    expect(W.budget).toEqual(policy);
    expect((await readHelperRouting({ projectPath: '/p' })).autoBudget?.editable).toBe(false);
    await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoBudgetPolicy: policy }, { surface: 'mobile', projectPath: '/p' }))
      .rejects.toMatchObject({ code: 'invalid_helper_routing' });
    await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoBudgetPolicy: { ...policy, relaxation: 5 } } as never, { surface: 'ui' }))
      .rejects.toMatchObject({ code: 'invalid_helper_routing' });
    expect(W.audit).toContainEqual(expect.objectContaining({ key: 'helper_auto.budget.claude-code', after: 10 }));
    W.budget = 'invalid';
    expect((await readHelperRouting()).autoBudget).toEqual({ policy: null, invalid: true, editable: true });
  });

  it('returns every provider, with one that has no mapping excluded and a reason', async () => {
    W.extraProvider = true;
    const settings = await readHelperRouting();
    expect(Object.keys(settings.providers).sort()).toEqual(['antigravity-cli', 'claude-code', 'codex-cli', 'copilot-cli', 'other-cli']);
    expect(settings.providers['other-cli']).toEqual({
      autoEligible: false, reason: 'auto_not_supported', cells: null, quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
    });
    expect(settings.serverTime).toEqual(expect.any(String));
    expect(settings.providers['codex-cli']).toMatchObject({
      autoEligible: true,
      autoCandidate: true,
      choices: { source: 'live', asOf: new Date(1000).toISOString() },
      cells: { easy: { state: 'valid', source: 'builtin', custom: null, editable: true, effective: { model: 'gpt-6-luna', effort: 'low' } } },
    });
    expect(Object.keys(settings.labels)).toEqual(['reason', 'fallback', 'skipped', 'quota', 'unknown', 'window', 'autoSource', 'autoOff', 'cell', 'generic']);
  });

  it('reports each provider as enabled and available, and routing is the same with or without the read (#3605)', async () => {
    const auto = { effective: true, source: 'app' as const, scopes: { app: { value: true, editable: true } } };
    const choose = () => planHelperStart({ ...base, cli: 'auto', difficulty: 'medium', auto });
    W.enabled = ['codex-cli', 'copilot-cli'];
    W.unavailable = new Set(['codex-cli']);
    const before = await choose();
    const settings = await readHelperRouting();
    const state = (id: string) => { const v = settings.providers[id]; return v.autoEligible ? { enabled: v.enabled, available: v.available } : null; };
    expect(state('claude-code')).toEqual({ enabled: false, available: true });
    expect(state('codex-cli')).toEqual({ enabled: true, available: false });
    expect(state('copilot-cli')).toEqual({ enabled: true, available: true });
    // The read changed nothing Auto uses: same enabled list, same outcome, same skips.
    expect(W.enabled).toEqual(['codex-cli', 'copilot-cli']);
    const after = await choose();
    expect(after).toEqual(before);
    expect(after).toMatchObject({ ok: true, plan: { pendingAuto: {
      skipped: { 'claude-code': 'cli_disabled', 'codex-cli': 'cli_unavailable' },
      options: [expect.objectContaining({ provider: 'copilot-cli' })],
    } } });
  });

  it('lists the preset providers in a fixed order, not the order their reads finish (#3186)', async () => {
    W.listDelay.set('claude-code', 20);
    W.listDelay.set('codex-cli', 10);
    try {
      expect(Object.keys((await readHelperRouting()).providers)).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    } finally {
      W.listDelay.clear();
    }
  });

  it('shows a stale saved choice with what is used instead, and nothing when nothing is left', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'gone', effort: 'high' } } };
    let view = (await readHelperRouting()).providers['codex-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.hard).toMatchObject({ state: 'stale', staleReason: 'model_unavailable', fallback: 'builtin_preset', source: 'builtin', custom: { model: 'gone' }, effective: { model: 'gpt-6.1-sol' } });
    W.lists.set('codex-cli', live([m('gpt-6-luna')]));
    view = (await readHelperRouting()).providers['codex-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.hard).toMatchObject({ state: 'stale', effective: null, source: 'custom' });
  });

  it('shows a saved "default" as stale, and doesn\'t offer default as a choice', async () => {
    W.lists.set('claude-code', live([m('default', ['low'], { isDefault: true }), ...CLAUDE.slice(1)]));
    W.saved = { 'claude-code': { hard: { model: 'default', effort: null } } };
    const view = (await readHelperRouting()).providers['claude-code'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.choices.models.map((c) => c.id)).not.toContain('default');
    expect(view.cells.hard).toMatchObject({ state: 'stale', staleReason: 'model_unavailable', fallback: 'builtin_preset', effective: { model: 'opus' } });
  });

  it('moves the revision when a cell\'s state changes, once, and tells listeners, with no write', async () => {
    const changed: string[] = [];
    onHelperRoutingChanged((revision) => changed.push(revision));
    const first = (await readHelperRouting()).revision;
    expect((await readHelperRouting()).revision).toBe(first);
    W.lists.set('codex-cli', live([m('gpt-6-luna')]));
    const second = (await readHelperRouting()).revision;
    expect(second).not.toBe(first);
    expect(changed).toEqual([second]);
    expect(W.revision).toBe(0);
  });

  it('a read for a project doesn\'t move it', async () => {
    const first = (await readHelperRouting()).revision;
    W.lists.set('codex-cli', live([m('gpt-6-luna')]));
    expect((await readHelperRouting({ projectPath: '/p' })).revision).toBe(first);
  });
});

describe('readHelperRouting with refresh (#2786)', () => {
  const forcedLines = () => vi.mocked(appLog).mock.calls.filter(([, , message]) => message === 'Helper presets: asked a CLI again');
  const SONNET_SAVED = { 'claude-code': { hard: { model: 'sonnet', effort: 'high' } } };

  it('forces each preset CLI\'s list once, and its quota, Copilot included (#3085), and leaves a provider with no mapping alone', async () => {
    W.extraProvider = true;
    await readHelperRouting({ refresh: true });
    expect(W.listCalls.filter((c) => c.refresh).map((c) => c.provider).sort()).toEqual(['antigravity-cli', 'claude-code', 'codex-cli', 'copilot-cli']);
    expect([...W.forcedQuota].sort()).toEqual(['antigravity-cli', 'claude-code', 'codex-cli', 'copilot-cli']);
  });

  it('without it, nothing is forced and the cached list is what cells use', async () => {
    W.listCache.set('claude-code', live([m('opus')]));
    W.saved = SONNET_SAVED;
    const settings = await readHelperRouting();
    expect(W.listCalls.some((c) => c.refresh)).toBe(false);
    expect(W.forcedQuota).toEqual([]);
    expect(forcedLines()).toEqual([]);
    const claude = settings.providers['claude-code'];
    expect(claude.autoEligible && claude.cells.hard.state).toBe('stale');
  });

  it('a cell stale from an old live list is valid after a refresh, and the revision moves', async () => {
    // The state modelled: `stale` with `model_unavailable`, which the page words as
    // "No longer offered". What the #2786 report really showed isn't identified, so
    // this pins what a refresh does for this state, not that it was the report's.
    W.listCache.set('claude-code', live([m('opus'), m('haiku')]));
    W.saved = SONNET_SAVED;
    const before = await readHelperRouting();
    const old = before.providers['claude-code'];
    expect(old.autoEligible && old.cells.hard).toMatchObject({ state: 'stale', staleReason: 'model_unavailable', fallback: 'builtin_preset', custom: { model: 'sonnet' } });
    expect(old.autoEligible && old.choices.models.map((c) => c.id)).toEqual(['opus', 'haiku']);

    const changed: string[] = [];
    onHelperRoutingChanged((revision) => changed.push(revision));
    const after = await readHelperRouting({ refresh: true });
    const fresh = after.providers['claude-code'];
    expect(fresh.autoEligible && fresh.cells.hard).toMatchObject({ state: 'valid', source: 'custom', effective: { model: 'sonnet', effort: 'high' } });
    expect(fresh.autoEligible && fresh.choices.models.map((c) => c.id)).toContain('sonnet');
    expect(after.revision).not.toBe(before.revision);
    expect(changed).toEqual([after.revision]);
  });

  it('changes no saved value and audits nothing', async () => {
    W.saved = SONNET_SAVED;
    await readHelperRouting({ refresh: true });
    expect(W.saved).toEqual(SONNET_SAVED);
    expect(W.revision).toBe(0);
    expect(W.audit).toEqual([]);
    expect(W.telemetry).toEqual([]);
  });

  it('a list that can\'t be read doesn\'t fail the page, and the other CLI still answers', async () => {
    W.lists.set('codex-cli', new Error('private-account /private/local/project secret-token'));
    const settings = await readHelperRouting({ refresh: true });
    expect(settings.providers['codex-cli']).toMatchObject({ autoEligible: true, choices: { source: 'fallback', models: [] } });
    expect(settings.providers['claude-code']).toMatchObject({ autoEligible: true, choices: { source: 'live' } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/private-account|\/private\/local\/project|secret-token/);
  });

  it('logs one line per provider, with its source, a count and the outcome, and no model names', async () => {
    W.lists.set('codex-cli', new Error('probe blew up'));
    W.forcedOutcome = 'failed';
    await readHelperRouting({ refresh: true });
    const metas = forcedLines().map(([namespace, level, , options]) => ({ namespace, level, ...options?.meta }));
    expect(metas).toHaveLength(4);
    expect(metas).toEqual(expect.arrayContaining([
      { namespace: 'core:mcp', level: 'info', provider: 'claude-code', source: 'live', models: CLAUDE.length, outcome: 'quota_failed' },
      { namespace: 'core:mcp', level: 'info', provider: 'codex-cli', source: 'none', models: 0, outcome: 'list_failed+quota_failed' },
      { namespace: 'core:mcp', level: 'info', provider: 'copilot-cli', source: 'live', models: COPILOT.length, outcome: 'quota_failed' },
    ]));
    W.lists.set('codex-cli', live(CODEX));
    W.forcedOutcome = 'not_supported';
    vi.mocked(appLog).mockClear();
    await readHelperRouting({ refresh: true });
    expect(forcedLines().map(([, , , options]) => options?.meta?.outcome)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });
});

describe('updateHelperPresets', () => {
  const cell = (fields: Record<string, unknown> = {}) => ({ provider: 'codex-cli', difficulty: 'easy', model: 'gpt-6.1-terra', effort: 'low', ...fields });
  const update = (fields: Record<string, unknown>) => updateHelperPresets({ revision: helperRoutingRevision(), ...fields } as never, { surface: 'mobile' });
  const refusal = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('not refused'); }, (err: HelperRoutingError) => err);

  it('saves a change, moves the revision, audits and tells listeners', async () => {
    const changed: string[] = [];
    onHelperRoutingChanged((revision) => changed.push(revision));
    const settings = await update({ cells: [cell()] });
    expect(W.saved).toEqual({ 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: 'low' } } });
    expect(W.revision).toBe(1);
    expect(settings.revision).toBe(helperRoutingRevision());
    expect(changed).toEqual([settings.revision]);
    expect(W.audit).toEqual([{ surface: 'mobile', scope: 'app', key: 'helper_presets.codex-cli.easy', before: null, after: 'gpt-6.1-terra/low', outcome: 'ok' }]);
    expect(W.telemetry).toEqual([['set', 'mobile', true]]);
  });

  it('doesn\'t keep a value equal to the built-in', async () => {
    W.saved = { 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: 'low' } } };
    await update({ cells: [cell({ model: 'gpt-6-luna', effort: 'low' })] });
    expect(W.saved).toEqual({});
  });

  it('refuses a stale write, changes nothing, and returns fresh values', async () => {
    const old = helperRoutingRevision();
    await update({ cells: [cell()] });
    const saved = JSON.stringify(W.saved);
    const err = await refusal(updateHelperPresets({ revision: old, cells: [cell({ model: 'gpt-6-luna' })] } as never, { surface: 'ui' }));
    expect(err).toBeInstanceOf(HelperRoutingError);
    expect((err as HelperRoutingError).code).toBe('helper_routing_stale');
    expect((err as HelperRoutingError).settings?.revision).toBe(helperRoutingRevision());
    expect(JSON.stringify(W.saved)).toBe(saved);
    expect(W.audit.at(-1)).toMatchObject({ outcome: 'refused', code: 'helper_routing_stale' });
    expect(W.telemetry.at(-1)).toEqual(['set', 'ui', false]);
  });

  it('a list changing state doesn\'t make an open page\'s write stale', async () => {
    await readHelperRouting();
    const open = helperRoutingRevision();
    W.lists.set('claude-code', live([m('sonnet')]));
    await readHelperRouting();
    expect(helperRoutingRevision()).not.toBe(open);
    await updateHelperPresets({ revision: open, cells: [cell()] } as never, { surface: 'ui' });
    expect(W.revision).toBe(1);
  });

  it('runs writes one at a time, so a second from the same revision is stale', async () => {
    const revision = helperRoutingRevision();
    const [a, b] = await Promise.allSettled([
      updateHelperPresets({ revision, cells: [cell()] } as never, { surface: 'ui' }),
      updateHelperPresets({ revision, cells: [cell({ model: 'gpt-6.1-sol' })] } as never, { surface: 'ui' }),
    ]);
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'helper_routing_stale' } });
  });

  it.each([
    [{ model: 'gone' }, 'model_unavailable'],
    [{ effort: 'ultra' }, 'effort_unavailable'],
  ])('refuses %j against a live list', async (fields, code) => {
    expect(await refusal(update({ cells: [cell(fields)] }))).toMatchObject({ code });
    expect(W.saved).toEqual({});
  });

  it('accepts a value a fallback list lacks, shown as unverified', async () => {
    W.lists.set('codex-cli', fallback([m('old')]));
    const view = (await update({ cells: [cell({ model: 'new-model' })] })).providers['codex-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.easy).toMatchObject({ state: 'unverified', fallback: 'model_unverified', effective: { model: 'new-model' } });
  });

  it.each([
    ['a provider with no mapping', { cells: [cell({ provider: 'other-cli' })] }],
    ['a bad difficulty', { cells: [cell({ difficulty: 'extreme' })] }],
    ['a model that could be an argument', { cells: [cell({ model: '-c' })] }],
    ['the CLI\'s default, which a preset can\'t be', { cells: [cell({ model: 'default', effort: null })] }],
    ['a bad effort', { cells: [cell({ effort: 'a b' })] }],
    ['nothing to do', {}],
    ['a difficulty reset with no provider', { reset: { difficulty: 'easy' } }],
    ['a reset of an unknown provider', { reset: { provider: 'other-cli' } }],
  ])('refuses %s', async (_name, fields) => {
    expect(await refusal(update(fields))).toMatchObject({ code: 'invalid_helper_routing' });
    expect(W.revision).toBe(0);
  });

  it('refuses a missing or malformed revision', async () => {
    expect(await refusal(updateHelperPresets({ revision: 'nope', cells: [cell()] } as never, { surface: 'ui' }))).toMatchObject({ code: 'invalid_helper_routing' });
  });

  it('resets one cell, one provider or all', async () => {
    W.saved = {
      'codex-cli': { easy: { model: 'a', effort: null }, hard: { model: 'b', effort: null } },
      'claude-code': { easy: { model: 'c', effort: null } },
    };
    await update({ reset: { provider: 'codex-cli', difficulty: 'easy' } });
    expect(W.saved).toEqual({ 'codex-cli': { hard: { model: 'b', effort: null } }, 'claude-code': { easy: { model: 'c', effort: null } } });
    expect(W.telemetry.at(-1)).toEqual(['reset_cell', 'mobile', true]);
    await update({ reset: { provider: 'codex-cli' } });
    expect(W.saved).toEqual({ 'claude-code': { easy: { model: 'c', effort: null } } });
    expect(W.telemetry.at(-1)).toEqual(['reset_provider', 'mobile', true]);
    await update({ reset: {} });
    expect(W.saved).toEqual({});
    expect(W.telemetry.at(-1)).toEqual(['reset_all', 'mobile', true]);
    expect(W.audit.filter((r) => r.after === null).map((r) => r.key)).toEqual([
      'helper_presets.codex-cli.easy', 'helper_presets.codex-cli.hard', 'helper_presets.claude-code.easy',
    ]);
  });
});

describe('Auto minimum and maximum (#3044)', () => {
  it('an unset minimum uses Easy and an unset maximum uses Hard, as built in', async () => {
    expect(await resolveAutoLevel('claude-code', 'minimum')).toEqual({
      ok: true, provider: 'claude-code', level: 'minimum', model: 'haiku', effort: 'low', source: 'builtin_mapping', fallback: 'none', follows: 'easy',
    });
    expect(await resolveAutoLevel('codex-cli', 'maximum')).toEqual({
      ok: true, provider: 'codex-cli', level: 'maximum', model: 'gpt-6.1-sol', effort: 'high', source: 'builtin_mapping', fallback: 'none', follows: 'hard',
    });
  });

  it('an unset minimum follows the person\'s own Easy choice', async () => {
    W.saved = { 'claude-code': { easy: { model: 'sonnet', effort: 'medium' } } };
    expect(await resolveAutoLevel('claude-code', 'minimum')).toMatchObject({ ok: true, model: 'sonnet', effort: 'medium', source: 'custom_mapping', follows: 'easy' });
  });

  it('a saved minimum or maximum is used as chosen', async () => {
    W.saved = { 'codex-cli': { minimum: { model: 'gpt-6-luna', effort: 'medium' }, maximum: { model: 'gpt-6.1-sol', effort: null } } };
    const min = await resolveAutoLevel('codex-cli', 'minimum');
    expect(min).toEqual({ ok: true, provider: 'codex-cli', level: 'minimum', model: 'gpt-6-luna', effort: 'medium', source: 'custom_mapping', fallback: 'none' });
    expect(await resolveAutoLevel('codex-cli', 'maximum')).toMatchObject({ ok: true, model: 'gpt-6.1-sol', effort: null, source: 'custom_mapping' });
  });

  it('a saved minimum no longer offered falls back to Easy, and says so', async () => {
    W.saved = { 'codex-cli': { minimum: { model: 'gone', effort: null } } };
    expect(await resolveAutoLevel('codex-cli', 'minimum')).toMatchObject({ ok: true, model: 'gpt-6-luna', effort: 'low', fallback: 'builtin_preset', follows: 'easy' });
  });

  it('a minimum a fallback list can\'t check is used, with a warning', async () => {
    W.lists.set('codex-cli', fallback([m('old')]));
    W.saved = { 'codex-cli': { minimum: { model: 'new-model', effort: null } } };
    expect(await resolveAutoLevel('codex-cli', 'minimum')).toMatchObject({ ok: true, model: 'new-model', fallback: 'model_unverified', warning: expect.any(String) });
  });

  it('refuses when nothing valid is left, naming why, and never picks the CLI default', async () => {
    W.lists.set('codex-cli', live([m('gpt-6.1-terra')]));
    W.saved = { 'codex-cli': { minimum: { model: 'gone', effort: null } } };
    const result = await resolveAutoLevel('codex-cli', 'minimum');
    expect(result).toMatchObject({ ok: false, code: 'no_valid_mapping' });
    if (result.ok) throw new Error('refused');
    expect(result.message).toMatch(/saved minimum/);
    expect(result.message).toMatch(/easy: the default/);
  });

  it('a provider without presets, or an unknown one, is auto_not_supported, so the caller picks its own fallback', async () => {
    expect(await resolveAutoLevel('other-cli', 'minimum')).toMatchObject({ ok: false, code: 'auto_not_supported' });
    expect(await resolveAutoLevel('nope', 'maximum')).toMatchObject({ ok: false, code: 'auto_not_supported' });
    expect(await resolveAutoLevel('claude-code', 'extreme' as never)).toMatchObject({ ok: false, code: 'no_valid_mapping' });
  });

  it('every level resolves, the difficulties as a helper start would', async () => {
    for (const [level, model] of [['easy', 'haiku'], ['medium', 'sonnet'], ['hard', 'opus']] as const) {
      const result = await resolveAutoLevel('claude-code', level);
      expect(result).toMatchObject({ ok: true, model, source: 'builtin_mapping' });
      expect(result).not.toHaveProperty('follows');
    }
  });

  it('a minimum isn\'t a start_helper difficulty, so it never picks a preset there', async () => {
    const result = await planHelperStart({ ...base, difficulty: 'minimum' });
    expect(result).toMatchObject({ ok: true, plan: { routing: { mode: 'explicit', resolved: { difficulty: null, model: null } } } });
  });

  it('cli "auto" refuses a minimum or maximum, and reads nothing', async () => {
    const on = { effective: true, source: 'app' as const, scopes: { app: { value: true, editable: true } } };
    for (const difficulty of ['minimum', 'maximum', undefined]) {
      expect(await planHelperStart({ ...base, cli: 'auto', difficulty, auto: on })).toMatchObject({ ok: false, code: 'no_valid_mapping' });
    }
    expect(W.listCalls).toEqual([]);
  });

  it('the page shows every level, with an unset minimum and maximum following Easy and Hard', async () => {
    W.saved = { 'claude-code': { easy: { model: 'sonnet', effort: 'low' } } };
    const view = (await readHelperRouting()).providers['claude-code'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(Object.keys(view.cells)).toEqual(['minimum', 'easy', 'medium', 'hard', 'maximum']);
    expect(view.cells.minimum).toEqual({ ...view.cells.easy, custom: null, follows: 'easy' });
    expect(view.cells.minimum).toMatchObject({ effective: { model: 'sonnet', effort: 'low' }, source: 'custom' });
    expect(view.cells.maximum).toMatchObject({ effective: { model: 'opus', effort: 'high' }, source: 'builtin', custom: null, follows: 'hard', state: 'valid' });
  });

  it('the page shows a saved minimum as its own, and a stale one with what is used instead', async () => {
    W.saved = { 'codex-cli': { minimum: { model: 'gpt-6.1-terra', effort: 'low' }, maximum: { model: 'gone', effort: 'high' } } };
    const view = (await readHelperRouting()).providers['codex-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.minimum).toEqual({
      effective: { model: 'gpt-6.1-terra', effort: 'low' }, source: 'custom', state: 'valid', custom: { model: 'gpt-6.1-terra', effort: 'low' },
      builtin: { model: 'gpt-6-luna', effort: 'low' }, editable: true,
    });
    expect(view.cells.maximum).toMatchObject({
      state: 'stale', staleReason: 'model_unavailable', fallback: 'builtin_preset', custom: { model: 'gone' }, effective: { model: 'gpt-6.1-sol' }, follows: 'hard',
    });
  });

  it('saves a minimum even when it matches Easy\'s built-in, audits it, and a reset makes it follow again', async () => {
    const write = (fields: Record<string, unknown>) => updateHelperPresets({ revision: helperRoutingRevision(), ...fields } as never, { surface: 'ui' });
    const view = (await write({ cells: [{ provider: 'claude-code', difficulty: 'minimum', model: 'haiku', effort: 'low' }] })).providers['claude-code'];
    expect(W.saved).toEqual({ 'claude-code': { minimum: { model: 'haiku', effort: 'low' } } });
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.minimum).not.toHaveProperty('follows');
    expect(W.audit).toEqual([{ surface: 'ui', scope: 'app', key: 'helper_presets.claude-code.minimum', before: null, after: 'haiku/low', outcome: 'ok' }]);
    await write({ cells: [{ provider: 'claude-code', difficulty: 'maximum', model: 'gone', effort: null }] }).catch((err: HelperRoutingError) => {
      expect(err.code).toBe('model_unavailable');
    });
    expect(W.saved).toEqual({ 'claude-code': { minimum: { model: 'haiku', effort: 'low' } } });
    const reset = (await write({ reset: { provider: 'claude-code', difficulty: 'minimum' } })).providers['claude-code'];
    expect(W.saved).toEqual({});
    if (!reset.autoEligible) throw new Error('eligible');
    expect(reset.cells.minimum).toMatchObject({ custom: null, follows: 'easy' });
  });

  it('moves the revision when a minimum\'s state changes with no write', async () => {
    W.saved = { 'codex-cli': { minimum: { model: 'gpt-6.1-terra', effort: null } } };
    const first = (await readHelperRouting()).revision;
    W.lists.set('codex-cli', live([m('gpt-6-luna'), m('gpt-6.1-sol')]));
    expect((await readHelperRouting()).revision).not.toBe(first);
  });
});

describe('Copilot (#3085)', () => {
  const write = (fields: Record<string, unknown>) => updateHelperPresets({ revision: helperRoutingRevision(), ...fields } as never, { surface: 'ui' });

  it('resolves every level from its built-ins, with an unset minimum and maximum following Easy and Hard', async () => {
    const expected = {
      minimum: { model: 'claude-haiku-5.5', effort: 'low', follows: 'easy' },
      easy: { model: 'claude-haiku-5.5', effort: 'low' },
      medium: { model: 'claude-sonnet-5.5', effort: 'medium' },
      hard: { model: 'claude-opus-5.5', effort: 'high' },
      maximum: { model: 'claude-opus-5.5', effort: 'high', follows: 'hard' },
    } as const;
    for (const [level, cell] of Object.entries(expected)) {
      expect(await resolveAutoLevel('copilot-cli', level as keyof typeof expected)).toEqual({
        ok: true, provider: 'copilot-cli', level, source: 'builtin_mapping', fallback: 'none', ...cell,
      });
    }
    expect(await resolveAutoLevel('copilot-cli', 'minimum')).toMatchObject({ ok: true, model: 'claude-haiku-5.5', follows: 'easy' });
    expect(await resolveAutoLevel('copilot-cli', 'maximum')).toMatchObject({ ok: true, model: 'claude-opus-5.5', follows: 'hard' });
  });

  it('an unset minimum and maximum follow the person\'s own Easy and Hard', async () => {
    W.saved = { 'copilot-cli': { easy: { model: 'claude-haiku-4.5', effort: null }, hard: { model: 'gpt-6.1-sol', effort: 'xhigh' } } };
    expect(await resolveAutoLevel('copilot-cli', 'minimum')).toEqual({
      ok: true, provider: 'copilot-cli', level: 'minimum', model: 'claude-haiku-4.5', effort: null, source: 'custom_mapping', fallback: 'none', follows: 'easy',
    });
    expect(await resolveAutoLevel('copilot-cli', 'maximum')).toMatchObject({ ok: true, model: 'gpt-6.1-sol', effort: 'xhigh', source: 'custom_mapping', follows: 'hard' });
  });

  it('a saved minimum and maximum are used as chosen, and a stale one falls back to its difficulty', async () => {
    W.saved = { 'copilot-cli': { minimum: { model: 'claude-haiku-4.5', effort: null }, maximum: { model: 'gone', effort: 'high' } } };
    expect(await resolveAutoLevel('copilot-cli', 'minimum')).toEqual({
      ok: true, provider: 'copilot-cli', level: 'minimum', model: 'claude-haiku-4.5', effort: null, source: 'custom_mapping', fallback: 'none',
    });
    expect(await resolveAutoLevel('copilot-cli', 'maximum')).toMatchObject({ ok: true, model: 'claude-opus-5.5', effort: 'high', fallback: 'builtin_preset', follows: 'hard' });
  });

  it('a cell with no effort is valid for a model the list gives no levels, and a level on it is refused', async () => {
    const view = (await write({ cells: [{ provider: 'copilot-cli', difficulty: 'easy', model: 'claude-haiku-4.5', effort: null }] })).providers['copilot-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.easy).toMatchObject({ state: 'valid', source: 'custom', effective: { model: 'claude-haiku-4.5', effort: null } });
    expect(view.cells.minimum).toMatchObject({ state: 'valid', follows: 'easy', effective: { model: 'claude-haiku-4.5', effort: null } });
    expect(view.choices.models.find((c) => c.id === 'claude-haiku-4.5')).toEqual({ id: 'claude-haiku-4.5', label: 'claude-haiku-4.5', efforts: [] });
    await expect(write({ cells: [{ provider: 'copilot-cli', difficulty: 'hard', model: 'claude-haiku-4.5', effort: 'low' }] })).rejects.toMatchObject({ code: 'effort_unavailable' });
    expect(W.saved).toEqual({ 'copilot-cli': { easy: { model: 'claude-haiku-4.5', effort: null } } });
  });

  it('a list with no levels at all (the fallback) doesn\'t refuse: the built-ins are used, unverified', async () => {
    W.lists.set('copilot-cli', fallback([m('claude-sonnet-4.5', []), m('claude-haiku-4.5', [])]));
    const min = await resolveAutoLevel('copilot-cli', 'minimum');
    expect(min).toMatchObject({ ok: true, model: 'claude-haiku-5.5', effort: 'low', fallback: 'model_unverified', follows: 'easy', warning: expect.any(String) });
    const view = (await readHelperRouting()).providers['copilot-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.choices).toMatchObject({ source: 'fallback' });
    expect(view.cells.hard).toMatchObject({ state: 'unverified', effective: { model: 'claude-opus-5.5', effort: 'high' } });
  });

  it('refuses when nothing valid is left, and never picks the CLI default', async () => {
    W.lists.set('copilot-cli', live([m('claude-sonnet-5.5', FIVE)]));
    expect(await resolveAutoLevel('copilot-cli', 'maximum')).toMatchObject({ ok: false, code: 'no_valid_mapping' });
    expect(await resolveAutoLevel('copilot-cli', 'medium')).toMatchObject({ ok: true, model: 'claude-sonnet-5.5' });
  });

  it('the page shows all five levels and Copilot as an allowed Auto candidate', async () => {
    const settings = await readHelperRouting();
    const view = settings.providers['copilot-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.autoCandidate).toBe(true);
    expect(settings.copilotAuto).toBe(true);
    expect(settings.providers['claude-code']).toMatchObject({ autoEligible: true, autoCandidate: true });
    expect(Object.keys(view.cells)).toEqual(['minimum', 'easy', 'medium', 'hard', 'maximum']);
    expect(view.cells.easy).toMatchObject({ state: 'valid', source: 'builtin', builtin: { model: 'claude-haiku-5.5', effort: 'low' } });
    expect(view.cells.maximum).toMatchObject({ state: 'valid', follows: 'hard', custom: null, effective: { model: 'claude-opus-5.5', effort: 'high' } });
    // Copilot's own `auto` leaves the model to Copilot, so it isn't offered, like `default`.
    expect(view.choices.models.map((c) => c.id)).toEqual(['claude-haiku-5.5', 'claude-sonnet-5.5', 'claude-opus-5.5', 'claude-haiku-4.5', 'gpt-6.1-sol']);
  });

  it('refuses Copilot\'s `auto` as a preset, and a saved one is stale, so a level never runs on whatever Copilot picks', async () => {
    await expect(write({ cells: [{ provider: 'copilot-cli', difficulty: 'hard', model: 'auto', effort: null }] })).rejects.toMatchObject({ code: 'invalid_helper_routing' });
    W.saved = { 'copilot-cli': { hard: { model: 'auto', effort: null } } };
    expect(await resolveAutoLevel('copilot-cli', 'hard')).toMatchObject({ ok: true, model: 'claude-opus-5.5', fallback: 'builtin_preset' });
    const view = (await readHelperRouting()).providers['copilot-cli'];
    if (!view.autoEligible) throw new Error('eligible');
    expect(view.cells.hard).toMatchObject({ state: 'stale', staleReason: 'model_unavailable', custom: { model: 'auto' } });
  });

  it('writes, audits and resets Copilot cells like the others', async () => {
    await write({ cells: [{ provider: 'copilot-cli', difficulty: 'maximum', model: 'gpt-6.1-sol', effort: 'max' }] });
    expect(W.saved).toEqual({ 'copilot-cli': { maximum: { model: 'gpt-6.1-sol', effort: 'max' } } });
    expect(W.audit.at(-1)).toMatchObject({ key: 'helper_presets.copilot-cli.maximum', before: null, after: 'gpt-6.1-sol/max' });
    // A difficulty set back to its built-in keeps nothing.
    await write({ cells: [{ provider: 'copilot-cli', difficulty: 'easy', model: 'claude-haiku-5.5', effort: 'low' }] });
    expect(W.saved).toEqual({ 'copilot-cli': { maximum: { model: 'gpt-6.1-sol', effort: 'max' } } });
    await write({ reset: { provider: 'copilot-cli' } });
    expect(W.saved).toEqual({});
  });

  it('a helper on Copilot can name a difficulty, which picks its preset', async () => {
    const result = await plan({ cli: 'copilot-cli', difficulty: 'hard' });
    expect(result).toMatchObject({ provider: 'copilot-cli', model: 'claude-opus-5.5', effort: 'high' });
    expect(result!.routing).toMatchObject({ mode: 'preset', reason: 'preset_on_cli', source: { model: 'builtin_mapping', effort: 'builtin_mapping' } });
  });

  it('a preset with no effort passes none, so its CLI picks', async () => {
    W.saved = { 'copilot-cli': { easy: { model: 'claude-haiku-4.5', effort: null } } };
    const result = await plan({ cli: 'copilot-cli', difficulty: 'easy' });
    expect(result).toMatchObject({ provider: 'copilot-cli', model: 'claude-haiku-4.5' });
    expect(result!.effort).toBeUndefined();
    expect(result!.routing.source.effort).toBe('cli_default');
  });

  it('cli "auto" chooses Copilot with unknown quota when it is the only provider left', async () => {
    const on = { effective: true, source: 'app' as const, scopes: { app: { value: true, editable: true } } };
    W.unavailable = new Set(['claude-code', 'codex-cli']);
    const result = await planHelperStart({ ...base, cli: 'auto', difficulty: 'easy', auto: on });
    if (result.ok === false) throw new Error(result.message);
    const chosen = decideAutoPlan(result.plan!, {});
    expect(chosen).toMatchObject({
      ok: true,
      plan: {
        provider: 'copilot-cli', model: 'claude-haiku-5.5', effort: 'low',
        routing: { reason: 'last_resort_unmeasured', quotaBasis: 'unknown_fallback', quota: { 'copilot-cli': { state: 'unknown', unknownReason: 'not_supported' } } },
        decision: { reason: 'last_resort_unmeasured', policyVersion: 5, candidates: expect.arrayContaining([
          expect.objectContaining({ provider: 'copilot-cli', chosen: true, eligible: true, tier: 3, mapped: expect.objectContaining({ verified: true }), score: { basis: 'unmeasured', rank: 0 } }),
        ]) },
      },
    });
    expect(W.listCalls.some((c) => c.provider === 'copilot-cli')).toBe(true);
  });

  it.each([
    ['cli_disabled', () => { W.enabled = ['claude-code']; }],
    ['auto_disabled', () => { W.copilotAuto = false; }],
    ['cli_unavailable', () => { W.unavailable.add('copilot-cli'); }],
    ['cooling_down', () => { W.cooling.add('copilot-cli'); }],
    ['no_valid_mapping', () => { W.lists.set('copilot-cli', live(COPILOT.filter((model) => model.id !== 'claude-sonnet-5.5'))); }],
  ])('Copilot passes the same checks and reports %s rather than unsupported', async (code, setup) => {
    W.unavailable = new Set(['claude-code', 'codex-cli']);
    setup();
    const result = await planHelperStart({
      ...base, cli: 'auto', difficulty: 'medium',
      auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
    });
    expect(result).toMatchObject({ ok: false, code: 'no_candidate', decision: { candidates: expect.arrayContaining([
      expect.objectContaining({ provider: 'copilot-cli', eligible: false, excluded: code }),
    ]) } });
  });

  it('saves and audits the Auto opt-out, invalidates stale writes, and leaves explicit Copilot starts available', async () => {
    const revision = helperRoutingRevision();
    const settings = await write({ copilotAuto: false });
    expect(settings.copilotAuto).toBe(false);
    expect(settings.revision).not.toBe(revision);
    expect(W.audit.at(-1)).toMatchObject({ key: 'helper_auto.copilot-cli', before: true, after: false, outcome: 'ok' });
    expect((await plan({ cli: 'copilot-cli', difficulty: 'hard' }))!.provider).toBe('copilot-cli');
    await expect(updateHelperPresets({ revision, copilotAuto: true }, { surface: 'ui' })).rejects.toMatchObject({ code: 'helper_routing_stale' });
    expect(W.copilotAuto).toBe(false);
    expect((await write({ copilotAuto: true })).copilotAuto).toBe(true);
  });

  it.each([false, true])('honors a Copilot opt-out after candidates were read (another candidate: %s)', async (hasAlternative) => {
    W.unavailable.add('claude-code');
    if (!hasAlternative) W.unavailable.add('codex-cli');
    W.quota.set('codex-cli', { state: 'low', source: 'cli_query', asOf: null, weekly: { usedPercent: 94, resetsAt: null } });
    const prepared = await plan({
      cli: 'auto', difficulty: 'medium',
      auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
    });
    await write({ copilotAuto: false });

    const result = decideAutoPlan(prepared!, {});
    expect(result).toMatchObject(hasAlternative
      ? { ok: true, plan: { provider: 'codex-cli', routing: { skipped: { 'copilot-cli': 'auto_disabled' } } } }
      : { ok: false, code: 'no_candidate' });
    const record = result.ok ? result.plan?.decision : result.decision;
    expect(record?.candidates).toContainEqual(expect.objectContaining({ provider: 'copilot-cli', eligible: false, excluded: 'auto_disabled' }));
    expect(reservedLoad()).not.toHaveProperty('copilot-cli');
  });

  it('refuses non-boolean or project-scoped Copilot Auto settings without changing them', async () => {
    await expect(write({ copilotAuto: 'false' })).rejects.toMatchObject({ code: 'invalid_helper_routing' });
    await expect(updateHelperPresets({ revision: helperRoutingRevision(), copilotAuto: false }, { surface: 'mobile', projectPath: '/p' }))
      .rejects.toMatchObject({ code: 'invalid_helper_routing' });
    expect(W.copilotAuto).toBe(true);
  });
});

describe('Auto (#2671)', () => {
  const on = { effective: true, source: 'app' as const, scopes: { app: { value: true, editable: true } } };
  const off = { effective: false, source: 'project' as const, reason: 'project_off' as const, scopes: { app: { value: true, editable: true } } };
  const auto = (extra: Record<string, unknown> = {}) => planHelperStart({
    ...base, cli: 'auto', difficulty: 'hard', auto: on, orchestratorCli: 'claude-code', ...extra,
  });
  const known = {
    state: 'known', source: 'cli_query', asOf: '2027-01-15T08:00:00.000Z', limitingWindow: 'weekly',
    weekly: { usedPercent: 20, resetsAt: '2027-01-20T08:00:00.000Z' },
  };
  const asLoad = (live: Record<string, number>) => Object.fromEntries(Object.entries(live).map(([p, n]) => [p, { live: n, reserved: 0 }]));
  const decided = async (load: Record<string, number> = {}, extra: Record<string, unknown> = {}) => {
    const prepared = await auto(extra);
    if (prepared.ok === false) throw new Error(prepared.message);
    const result = decideAutoPlan(prepared.plan!, asLoad(load));
    if (result.ok === false) throw new Error(result.message);
    return result.plan!;
  };

  beforeEach(() => {
    W.quota.set('claude-code', known);
    W.quota.set('codex-cli', known);
  });

  it('keeps the experimental-off provider out of settings and Auto', async () => {
    W.registryAgy = false;
    expect((await readHelperRouting()).providers).not.toHaveProperty('antigravity-cli');
    expect((await decided()).decision?.candidates.some((c) => c.provider === 'antigravity-cli')).toBe(false);
  });

  it.each(['readable', 'unknown', 'disabled', 'signed-out', 'headless', 'unsupported-headless'])('admits Antigravity only with enabled, signed-in readable weekly usage: %s', async (mode) => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = mode === 'disabled' ? ['claude-code'] : ['antigravity-cli'];
    W.lists.set('antigravity-cli', live([m('default', [], { isDefault: true })]));
    if (mode === 'signed-out') W.unavailable.add('antigravity-cli');
    if (mode === 'unsupported-headless') W.noHeadless.add('antigravity-cli');
    if (mode !== 'unknown') W.quota.set('antigravity-cli', { ...known, buckets: [
      { group: 'Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 20, resetsAt: known.weekly.resetsAt },
    ] });
    const prepared = await auto({ requireHeadless: mode === 'headless' || mode === 'unsupported-headless' });
    if (prepared.ok === false) { expect(['readable', 'headless']).not.toContain(mode); return; }
    const result = decideAutoPlan(prepared.plan!, {});
    if (mode === 'readable' || mode === 'headless') {
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.plan).toMatchObject({ provider: 'antigravity-cli', routing: { resolved: { model: 'default' } } });
      if (result.ok) expect(result.plan).not.toHaveProperty('model');
      // Recheck under the start lock: a now-unknown login cannot inherit headroom.
      W.quota.delete('antigravity-cli');
      expect(decideAutoPlan(prepared.plan!, {}).ok).toBe(false);
    } else if (result.ok) expect(result.plan?.provider).not.toBe('antigravity-cli');
    expect(W.saved).toEqual({});
  });

  it('uses the weekly reserve and real reset window for Antigravity, keeping saved mappings intact', async () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.budget = defaultAutoBudgetPolicy();
    W.lists.set('antigravity-cli', live([m('default', [], { isDefault: true })]));
    W.saved = { 'claude-code': { hard: { model: 'opus', effort: 'high' } } };
    const saved = JSON.stringify(W.saved);
    W.quota.set('antigravity-cli', { ...known, buckets: [
      { group: 'Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 82, resetsAt: new Date(now + 24 * 3600_000).toISOString() },
      { group: 'Models', bucket: 'Daily limit', window: 'daily', usedPercent: 100, resetsAt: new Date(now + 3600_000).toISOString() },
    ] });
    // At 82% Antigravity is ahead of its 77.14% target. Claude is behind its 25.71% target.
    const first = await decided();
    expect(first.provider).toBe('claude-code');
    expect(first.decision?.candidates.find(c => c.provider === 'antigravity-cli')?.score)
      .toMatchObject({ basis: 'reset_schedule', pressureBp: 486 });
    const quota = W.quota.get('antigravity-cli') as { buckets: Array<{ usedPercent: number }> };
    quota.buckets[0].usedPercent = 65;
    expect((await decided()).provider).toBe('antigravity-cli');
    quota.buckets[0].usedPercent = 95;
    expect((await decided()).provider).toBe('claude-code');
    expect(JSON.stringify(W.saved)).toBe(saved);
    W.rules = [{ id: 'saved', provider: 'claude-code', startMs: now - 1000, endMs: now + 86400_000, createdAtMs: now - 1000, zone: 'UTC' }];
    quota.buckets[0].usedPercent = 1;
    const rules = JSON.stringify(W.rules);
    expect((await decided()).provider).toBe('claude-code');
    expect(JSON.stringify(W.rules)).toBe(rules);
  });

  it('counts Antigravity 5-hour buckets for provider choice, budget, and reports the blocking window (#4769)', async () => {
    // Keep afterReset (+2h) earlier than 08:00:00Z so monotonic newestLiveAt doesn't mark subsequent 08:00:00Z tests stale.
    const now = Date.parse('2027-01-15T05:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const fiveHourReset = new Date(now + 2 * 3600_000).toISOString();
    const weeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
    const agyBuckets = (weeklyUsed: number, fiveHourUsed: number, extra: Array<{ group: string; bucket: string; window: string; usedPercent: number; resetsAt: string }> = []) => ({
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: weeklyUsed, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: fiveHourUsed, resetsAt: fiveHourReset },
        ...extra,
      ],
    });

    // Direct antigravityAutoQuota: tighter 5-hour window wins over low weekly usage.
    const fiveTight = antigravityAutoQuota('antigravity-cli', agyBuckets(11, 96) as never, now);
    expect(fiveTight).toMatchObject({
      state: 'near_limit',
      limitingWindow: 'fiveHour',
      resetsAt: fiveHourReset,
      weekly: { usedPercent: 11, resetsAt: weeklyReset },
      fiveHour: { usedPercent: 96, resetsAt: fiveHourReset },
    });
    // Tighter weekly window wins when weekly exceeds 5h.
    const weekTight = antigravityAutoQuota('antigravity-cli', agyBuckets(97, 95) as never, now);
    expect(weekTight).toMatchObject({
      state: 'near_limit',
      limitingWindow: 'weekly',
      resetsAt: weeklyReset,
    });
    // Multiple groups: scoping to the routed model ignores unrelated groups; unmapped models fall back to all groups.
    const multiGroupQuota = agyBuckets(11, 42, [
      { group: 'Partner Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, resetsAt: weeklyReset },
      { group: 'Partner Models', bucket: '5-hour limit', window: '5h', usedPercent: 96, resetsAt: fiveHourReset },
    ]);
    const scopedGemini = antigravityAutoQuota('antigravity-cli', multiGroupQuota as never, now, { model: 'gemini-3-pro' });
    expect(scopedGemini).toMatchObject({ state: 'known', limitingWindow: 'fiveHour', weekly: { usedPercent: 11 }, fiveHour: { usedPercent: 42 } });
    const scopedFallback = antigravityAutoQuota('antigravity-cli', multiGroupQuota as never, now);
    expect(scopedFallback).toMatchObject({ state: 'near_limit', limitingWindow: 'fiveHour', fiveHour: { usedPercent: 96 } });

    // Legacy Auto: 5h near limit holds Antigravity back while Claude stays eligible, exposing fiveHour as the blocking window.
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.lists.set('antigravity-cli', live([m('default', [], { isDefault: true })]));
    W.quota.set('claude-code', { ...known, asOf: new Date(now).toISOString(), weekly: { usedPercent: 40, resetsAt: weeklyReset } });
    W.quota.set('antigravity-cli', agyBuckets(11, 96));
    const heldBack = await decided();
    expect(heldBack.provider).toBe('claude-code');
    expect(heldBack.routing).toMatchObject({
      skipped: { 'antigravity-cli': 'quota_near_limit' },
      skippedWindow: { 'antigravity-cli': 'fiveHour' },
      quota: { 'antigravity-cli': { state: 'near_limit', limitingWindow: 'fiveHour' } },
    });

    // When 5h is in the low band (85%) while weekly is 11%, Antigravity ranks behind headroom Claude.
    W.quota.set('antigravity-cli', agyBuckets(11, 85));
    const lowTier = await decided();
    expect(lowTier.provider).toBe('claude-code');
    expect(lowTier.routing.reason).toBe('better_quota_tier');
    expect(lowTier.routing.quota?.['antigravity-cli']).toMatchObject({ state: 'low', limitingWindow: 'fiveHour' });

    // When only Antigravity is enabled and its 5h window is near limit, refusal names the 5-hour limit.
    W.enabled = ['antigravity-cli'];
    W.quota.set('antigravity-cli', agyBuckets(11, 96));
    const refused = await auto();
    expect(refused.ok).toBe(false);
    if (refused.ok === false) {
      expect(refused.message).toContain('5-hour limit');
      expect(refused.decision?.candidates.find((c) => c.provider === 'antigravity-cli')).toMatchObject({
        excluded: 'quota_near_limit',
        excludedWindow: 'fiveHour',
      });
    }

    // After the 5-hour window resets, Antigravity is eligible again and its record carries both windows.
    const afterReset = now + 2 * 3600_000 + 1000;
    vi.spyOn(Date, 'now').mockReturnValue(afterReset);
    W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' })]), fetchedAt: afterReset });
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(afterReset).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 11, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 0, resetsAt: new Date(afterReset + 5 * 3600_000).toISOString() },
      ],
    });
    const preparedAfter = await auto();
    expect(preparedAfter.ok).toBe(true);
    if (preparedAfter.ok) {
      const resumed = decideAutoPlan(preparedAfter.plan!, {}, afterReset);
      expect(resumed.ok).toBe(true);
      if (resumed.ok) {
        expect(resumed.plan?.provider).toBe('antigravity-cli');
        const agy = resumed.plan?.decision?.candidates.find((c) => c.provider === 'antigravity-cli');
        expect(agy?.quota?.windows?.map((w) => w.name)).toEqual(expect.arrayContaining(['fiveHour', 'weekly']));
      }
    }

    // Budget mode: 5h reserve blocks Antigravity even when weekly is urgent (<24h), leaving saved reserves untouched.
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.budget = defaultAutoBudgetPolicy();
    const savedReserves = JSON.stringify(W.budget);
    W.quota.set('claude-code', { ...known, asOf: new Date(now).toISOString(), weekly: { usedPercent: 40, resetsAt: weeklyReset } });
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 82, resetsAt: new Date(now + 12 * 3600_000).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 91, resetsAt: fiveHourReset },
      ],
    });
    const budgetHeld = await decided();
    expect(budgetHeld.provider).toBe('claude-code');
    expect(budgetHeld.routing).toMatchObject({
      skipped: { 'antigravity-cli': 'auto_reserve' },
      skippedWindow: { 'antigravity-cli': 'fiveHour' },
    });
    expect(budgetHeld.decision?.candidates.find((c) => c.provider === 'antigravity-cli')).toMatchObject({
      excluded: 'auto_reserve',
      excludedWindow: 'fiveHour',
      autoBudget: { block: 'observed_reserve', blockingWindow: 'fiveHour' },
    });
    expect(JSON.stringify(W.budget)).toBe(savedReserves);
  });

  it('scopes Antigravity 5h buckets to the routed model group and ignores unrelated groups', async () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const fiveHourReset = new Date(now + 2 * 3600_000).toISOString();
    const weeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.budget = defaultAutoBudgetPolicy();
    W.lists.set('antigravity-cli', {
      ...live([
        m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' }),
        m('gemini-3-pro'),
      ]),
      fetchedAt: now,
    });
    W.quota.set('claude-code', { ...known, asOf: new Date(now).toISOString(), weekly: { usedPercent: 50, resetsAt: weeklyReset } });
    // Partner Models 5h is exhausted/null/expired, while Gemini Models is healthy (weekly 11%, 5h 20%).
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 11, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 20, resetsAt: fiveHourReset },
        { group: 'Partner Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, resetsAt: weeklyReset },
        { group: 'Partner Models', bucket: '5-hour limit', window: '5h', usedPercent: 98, resetsAt: fiveHourReset },
        { group: 'Other Models', bucket: '5-hour limit', window: '5h', usedPercent: null, resetsAt: new Date(now - 1000).toISOString() },
      ],
    });
    const chosen = await decided();
    expect(chosen.provider).toBe('antigravity-cli');
    expect(chosen.routing.quota?.['antigravity-cli']).toMatchObject({ state: 'known', limitingWindow: 'fiveHour' });

    // Once Gemini Models itself hits its 5h reserve, Antigravity is held back.
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 11, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 96, resetsAt: fiveHourReset },
        { group: 'Partner Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, resetsAt: weeklyReset },
        { group: 'Partner Models', bucket: '5-hour limit', window: '5h', usedPercent: 5, resetsAt: fiveHourReset },
      ],
    });
    const blocked = await decided();
    expect(blocked.provider).toBe('claude-code');
    expect(blocked.routing.skipped?.['antigravity-cli']).toBe('auto_reserve');
    expect(blocked.routing.skippedWindow?.['antigravity-cli']).toBe('fiveHour');
  });

  it.each([
    ['null usedPercent', { usedPercent: null, resetsAt: '2027-01-15T10:00:00.000Z' }],
    ['non-finite usedPercent', { usedPercent: Number.NaN, resetsAt: '2027-01-15T10:00:00.000Z' }],
    ['missing resetsAt', { usedPercent: 30, resetsAt: null }],
    ['malformed resetsAt', { usedPercent: 30, resetsAt: 'not-a-date' }],
    ['expired resetsAt', { usedPercent: 99, resetsAt: '2027-01-15T07:59:59.000Z' }],
    ['boundary now resetsAt', { usedPercent: 99, resetsAt: '2027-01-15T08:00:00.000Z' }],
  ])('falls back cleanly to weekly-only in budget mode when the 5h bucket has %s', async (_label, badFiveHour) => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const weeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
    const rawQuota = {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 15, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', ...badFiveHour },
      ],
    };
    const projected = antigravityAutoQuota('antigravity-cli', rawQuota as never, now, { model: 'gemini-3-pro' });
    expect(projected).toMatchObject({ state: 'known', limitingWindow: 'weekly', weekly: { usedPercent: 15, resetsAt: weeklyReset }, fiveHour: null });
    expect(projected.incompleteWindows).toBeUndefined();
    expect(projected.unreadableWindows).toBeUndefined();

    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.budget = defaultAutoBudgetPolicy();
    W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' })]), fetchedAt: now });
    W.quota.set('claude-code', { ...known, asOf: new Date(now).toISOString(), weekly: { usedPercent: 60, resetsAt: weeklyReset } });
    W.quota.set('antigravity-cli', rawQuota);
    const chosen = await decided();
    expect(chosen.provider).toBe('antigravity-cli');
    expect(chosen.routing.skipped?.['antigravity-cli']).toBeUndefined();
  });

  it('keeps an exhausted 5h bucket even when usedPercent is null if limitReached and resetsAt are valid', () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    const weeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
    const fiveHourReset = new Date(now + 2 * 3600_000).toISOString();
    const projected = antigravityAutoQuota('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 15, resetsAt: weeklyReset },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: null, limitReached: true, resetsAt: fiveHourReset },
      ],
    } as never, now, { model: 'gemini-3-pro' });
    expect(projected).toMatchObject({ state: 'exhausted', limitingWindow: 'fiveHour', resetsAt: fiveHourReset });
  });

  it('prefers a CLI near the end of its weekly window when leftover allowance would be stranded, while honoring reserves and rules (#4770)', async () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const fiveHourReset = new Date(now + 3 * 3600_000).toISOString();
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' })]), fetchedAt: now });
    // Claude has lower weekly usage (20%) with 5 days left; Antigravity has 35% weekly with only 10h left and 5h at 10%.
    // Even with cautious default ratio 3, Antigravity needs (60*3)/95 = 1.89 windows in 2.29 remaining -> high end-of-week pacing urgency!
    W.quota.set('claude-code', {
      ...known,
      asOf: new Date(now).toISOString(),
      weekly: { usedPercent: 20, resetsAt: new Date(now + 5 * 24 * 3600_000).toISOString() },
      fiveHour: null,
    });
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: new Date(now + 10 * 3600_000).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 10, resetsAt: fiveHourReset },
      ],
    });
    const paced = await decided();
    expect(paced.provider).toBe('antigravity-cli');
    expect(paced.routing).toMatchObject({
      reason: 'pacing_end_of_week',
      pacing: {
        mode: 'five_hour_ratio',
        windowsPerWeek: 3,
        ratioSource: 'default',
        urgency: 'high',
        promoted: true,
      },
    });
    settleAutoDecision(paced.routing.decisionId!, 'creation_refused');

    // Once Antigravity's 5-hour window is nearly spent (95%), it is held back even near end of week, and Claude takes over.
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: new Date(now + 10 * 3600_000).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 95, resetsAt: fiveHourReset },
      ],
    });
    const held = await decided();
    expect(held.provider).toBe('claude-code');
    expect(held.routing).toMatchObject({
      skipped: { 'antigravity-cli': 'quota_near_limit' },
      skippedWindow: { 'antigravity-cli': 'fiveHour' },
    });
    settleAutoDecision(held.routing.decisionId!, 'creation_refused');

    // User's active scheduled provider rule still wins over pacing urgency.
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: new Date(now + 10 * 3600_000).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 10, resetsAt: fiveHourReset },
      ],
    });
    W.rules = [{ id: 'prefer-claude', provider: 'claude-code', startMs: now - 1000, endMs: now + 3600_000, createdAtMs: now - 1000, zone: 'UTC' }];
    const ruled = await decided();
    expect(ruled.provider).toBe('claude-code');
    expect(ruled.routing.reason).toBe('scheduled_provider');
    W.rules = [];

    // A null/expired 5-hour bucket is NOT proof that the 5-hour window is absent: do not promote as weekly-only.
    W.quota.set('antigravity-cli', {
      ...known,
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: new Date(now + 10 * 3600_000).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: null, resetsAt: fiveHourReset },
      ],
    });
    const unreadable5h = await decided();
    expect(unreadable5h.provider).toBe('claude-code');
    expect(unreadable5h.routing.reason).not.toBe('pacing_end_of_week');
  });

  it('QA does not promote an expired Antigravity 5h bucket lost by the real classifier', async () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = ['claude-code', 'antigravity-cli'];
    W.copilotAuto = false;
    W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' })]), fetchedAt: now });
    W.quota.set('claude-code', { ...known, asOf: new Date(now).toISOString(), weekly: { usedPercent: 20, resetsAt: new Date(now + 5 * 86_400_000).toISOString() }, fiveHour: null });
    const raw = classifyQuota([
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: now + 10 * 3_600_000, asOf: now },
      { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 95, resetsAt: now - 1, asOf: now },
    ], now);
    expect(raw.buckets).toHaveLength(1);
    W.quota.set('antigravity-cli', { ...raw, source: 'cli_query' });
    const result = await decided();
    expect(result.routing.reason).not.toBe('pacing_end_of_week');
    expect(result.provider).toBe('claude-code');
  });

  it('uses calendar urgency on the real fresh start path while rechecking quota and saved Copilot opt-out under lock', async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.budget = defaultAutoBudgetPolicy();
    W.copilotAuto = false;
    const quota = (used: number, hours: number) => ({ state: used >= 80 ? 'low' : 'known', source: 'cli_query', asOf: new Date(now).toISOString(),
      weekly: { usedPercent: used, resetsAt: new Date(now + hours * 3600_000).toISOString() } });
    W.quota.set('claude-code', quota(82, 24));
    W.quota.set('codex-cli', quota(20, 144));
    const first = await decided();
    expect(first).toMatchObject({ provider: 'claude-code', routing: { reason: 'reset_urgency',
      autoBudget: { retainedPercent: 10, forecast: 'unavailable', urgency: 'within_24h' },
      skipped: { 'copilot-cli': 'auto_disabled' } } });
    settleAutoDecision(first.routing!.decisionId!, 'creation_refused');
    const prepared = await auto();
    if (!prepared.ok) throw new Error(prepared.message);
    W.quota.set('claude-code', quota(90, 24));
    const rechecked = decideAutoPlan(prepared.plan!, {}, now);
    expect(rechecked).toMatchObject({ ok: true, plan: { provider: 'codex-cli', routing: { skipped: { 'claude-code': 'auto_reserve' } } } });
    if (rechecked.ok) settleAutoDecision(rechecked.plan!.routing!.decisionId!, 'creation_refused');
    W.quota.set('codex-cli', quota(90, 144));
    expect(await auto()).toMatchObject({ ok: true }); // admission is decided only under the start lock.
    W.copilotAuto = true;
    const lastResort = await auto();
    if (!lastResort.ok) throw new Error(lastResort.message);
    expect(decideAutoPlan(lastResort.plan!, {}, now)).toMatchObject({ ok: true, plan: { provider: 'copilot-cli',
      routing: { reason: 'last_resort_unmeasured' } } });
    W.copilotAuto = false;
    const refused = decideAutoPlan(lastResort.plan!, {}, now);
    expect(refused).toMatchObject({ ok: false, decision: { candidates: expect.arrayContaining([
      expect.objectContaining({ provider: 'copilot-cli', excluded: 'auto_disabled' }),
      expect.objectContaining({ provider: 'claude-code', excluded: 'auto_reserve' }),
    ]) } });
  });

  it('invalidates expired reset evidence even with a fresh short window, and admits only a newly observed epoch', async () => {
    const now = 1_800_000_000_000, later = now + 2 * 3600_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = ['claude-code']; W.copilotAuto = false; W.budget = defaultAutoBudgetPolicy();
    W.quota.set('claude-code', { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString(),
      weekly: { usedPercent: 40, resetsAt: new Date(now + 3600_000).toISOString() } });
    const prepared = await auto();
    if (!prepared.ok) throw new Error(prepared.message);
    const windows = [
      { name: 'week', usedPercent: 40, resetsAt: now + 3600_000, asOf: now },
      { name: '5h', usedPercent: 20, resetsAt: now + 5 * 3600_000, asOf: later },
    ];
    W.quota.set('claude-code', { ...classifyQuota(windows, later), source: 'cli_query' });
    expect(decideAutoPlan(prepared.plan!, {}, later)).toMatchObject({ ok: false, decision: { candidates: expect.arrayContaining([
      expect.objectContaining({ provider: 'claude-code', excluded: 'quota_incomplete' }),
    ]) } });
    windows[0] = { name: 'week', usedPercent: 2, resetsAt: later + 7 * 24 * 3600_000, asOf: later };
    W.quota.set('claude-code', { ...classifyQuota(windows, later), source: 'cli_query' });
    const fresh = decideAutoPlan(prepared.plan!, {}, later);
    expect(fresh).toMatchObject({ ok: true, plan: { provider: 'claude-code', routing: {
      autoBudget: { forecast: 'unavailable', usableBp: 8800 },
    } } });
  });

  it('does not apply reset policy to explicit/preset starts or an already resolved helper plan', async () => {
    W.budget = 'invalid';
    const explicit = await plan({ cli: 'claude-code', model: 'opus' });
    const preset = await plan({ cli: 'claude-code', difficulty: 'hard' });
    expect(explicit!.routing.mode).toBe('explicit');
    expect(preset!.routing.mode).toBe('preset');
    expect(preset!.routing).not.toHaveProperty('autoBudget');
    const resolved = decideAutoPlan(preset!, { 'claude-code': { live: 5, reserved: 5 } });
    expect(resolved.ok && resolved.plan).toBe(preset);
    expect(resolved).not.toHaveProperty('decision');
  });

  it.each([
    { resetAware: false, claude: 40, codex: 42, chosen: 'claude-code' },
    { resetAware: true, claude: 82, codex: 20, chosen: 'codex-cli' },
  ])('ranks a fresh Auto start on the plan use it can read (reset-aware=$resetAware)', async ({ resetAware, claude, codex, chosen }) => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    W.enabled = ['claude-code', 'codex-cli'];
    if (resetAware) W.budget = defaultAutoBudgetPolicy();
    for (const [provider, used] of [['claude-code', claude], ['codex-cli', codex]] as const) {
      W.saved[provider] = { hard: { model: 'model-v1', effort: 'high' } };
      W.lists.set(provider, { ...live([m('model-v1')]), fetchedAt: now });
      W.quota.set(provider, { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString(),
        weekly: { usedPercent: used, resetsAt: new Date(now + 86_400_000).toISOString() } });
    }
    const chosenPlan = await decided({}, { taskProfile: 'review' });
    const target = resetAware ? 7714 : 0; // 6/7 of the 90% ceiling
    expect(chosenPlan).toMatchObject({ provider: chosen, decision: {
      taskProfile: 'review',
      candidates: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude-code', score: expect.objectContaining({ pressureBp: claude * 100 - target }) }),
        expect.objectContaining({ provider: 'codex-cli', score: expect.objectContaining({ pressureBp: codex * 100 - target }) }),
      ]),
    } });
    for (const retired of ['pressure', 'calibration', 'calibrationIdentityReason']) expect(chosenPlan.decision).not.toHaveProperty(retired);
    expect(W.listCalls).toHaveLength(4); // mapping and effort checks only; the decision never calls a provider.
  });

  it('refuses when Auto is off, saying why, and reads nothing', async () => {
    const result = await planHelperStart({ ...base, cli: 'auto', difficulty: 'hard', auto: off });
    expect(result).toMatchObject({ ok: false, code: 'auto_off' });
    if (result.ok === false) expect(result.message).toContain('This project turned it off');
  });

  it('decides under the lock: nothing is chosen until then', async () => {
    const prepared = await auto();
    if (prepared.ok === false) throw new Error('refused');
    expect(prepared.plan!.pendingAuto).toBeDefined();
    expect(prepared.plan!.provider).toBeUndefined();
  });

  it('honors Copilot-only settings changed while waiting for the lock, retaining the OpenAI mapping and unknown quota', async () => {
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'xhigh' } } };
    const prepared = await auto();
    if (!prepared.ok) throw new Error(prepared.message);
    W.enabled = ['copilot-cli'];
    const result = decideAutoPlan(prepared.plan!, {});
    expect(result).toMatchObject({
      ok: true, plan: {
        provider: 'copilot-cli', model: 'gpt-6.1-sol', effort: 'xhigh',
        routing: { reason: 'last_resort_unmeasured', quotaBasis: 'unknown_fallback', skipped: { 'claude-code': 'cli_disabled', 'codex-cli': 'cli_disabled' } },
        decision: { candidates: expect.arrayContaining([
          expect.objectContaining({ provider: 'copilot-cli', chosen: true, quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', quality: 'unknown' } }),
        ]) },
      },
    });
    expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({ 'copilot-cli': 1 });
    if (result.ok) {
      const copilot = result.plan!.decision!.candidates.find((c) => c.provider === 'copilot-cli')!;
      expect(copilot.score).not.toHaveProperty('pressureBp');
      expect(copilot.quota).not.toHaveProperty('windows');
    }
  });

  it.each(['cooldown', 'quota'] as const)('uses current %s evidence, not the pre-lock snapshot', async (change) => {
    W.enabled = ['claude-code', 'codex-cli'];
    W.quota.set('claude-code', { ...known, weekly: { ...known.weekly, usedPercent: 1 } });
    const prepared = await auto();
    if (!prepared.ok) throw new Error(prepared.message);
    if (change === 'cooldown') W.cooling.add('claude-code');
    else W.quota.set('claude-code', { ...known, state: 'exhausted' });
    const result = decideAutoPlan(prepared.plan!, {});
    expect(result).toMatchObject({
      ok: true, plan: { provider: 'codex-cli', routing: { skipped: { 'claude-code': change === 'cooldown' ? 'cooling_down' : 'quota_exhausted' } } },
    });
  });

  it('runs the prepared mapping after it was changed and changed back while the start waited', async () => {
    W.enabled = ['copilot-cli'];
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'high' } } };
    const prepared = await auto();
    if (prepared.ok === false) throw new Error(prepared.message);
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'xhigh' } } };
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'high' } } };
    W.revision += 2;
    expect(decideAutoPlan(prepared.plan!, {})).toMatchObject({ ok: true, plan: {
      provider: 'copilot-cli', model: 'gpt-6.1-sol', effort: 'high', decision: { mappingRevision: helperRoutingRevision() },
    } });
  });

  it('refuses a changed prepared mapping without reserving or launching the old cell under the new revision', async () => {
    W.enabled = ['copilot-cli'];
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'high' } } };
    const prepared = await auto();
    if (!prepared.ok) throw new Error(prepared.message);
    W.saved = { 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'xhigh' } } };
    W.revision++;
    const decidedAtMs = Date.now() + 1000;
    const result = decideAutoPlan(prepared.plan!, {}, decidedAtMs);
    expect(result).toMatchObject({
      ok: false, code: 'no_candidate', decision: {
        decidedAtMs, outcome: 'refused', resolved: { provider: null, model: null, effort: null },
        candidates: expect.arrayContaining([expect.objectContaining({ provider: 'copilot-cli', eligible: false, excluded: 'mapping_changed' })]),
      },
    });
    expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({});
    if (!result.ok) expect(result.message).toContain('fresh Auto request');
    const fresh = await decided();
    expect(fresh).toMatchObject({
      provider: 'copilot-cli', model: 'gpt-6.1-sol', effort: 'xhigh',
      decision: { mappingRevision: helperRoutingRevision(), resolved: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    });
  });

  it('records the whole decision', async () => {
    const plan = await decided({ 'claude-code': 2 });
    expect(plan).toMatchObject({ provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' });
    expect(plan.routing).toMatchObject({
      mode: 'auto', balanced: true, policyVersion: 5, reason: 'lower_load', fallback: 'candidate_skipped', quotaBasis: 'known',
      decisionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
      resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
      source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
      load: { 'claude-code': 2, 'codex-cli': 0 },
      quota: { 'codex-cli': { state: 'known', asOf: known.asOf, limitingWindow: 'weekly' }, 'claude-code': { state: 'known' } },
    });
  });

  it('its record has every provider, the readings in basis points, the scores and the tie', async () => {
    const plan = await decided({ 'claude-code': 2 });
    const record = plan.decision!;
    expect(record).toMatchObject({
      decisionId: plan.routing.decisionId, policyVersion: 5, mode: 'auto', outcome: 'chosen', orchestratorProvider: 'claude-code',
      requested: { provider: 'auto', difficulty: 'hard' }, resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol' },
      reason: 'lower_load', mappingKind: 'builtin', mappingRevision: helperRoutingRevision(),
      tie: { setSize: 2, bandBp: 0, reason: 'lower_load', byLoad: true },
    });
    expect(record.mappingFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(record.candidates.map((c) => c.provider)).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    expect(record.candidates[1]).toMatchObject({
      eligible: true, chosen: true, accountKnown: false, load: { live: 0, reserved: 0 },
      mapped: { model: 'gpt-6.1-sol', effort: 'high', source: 'builtin_mapping', verified: true },
      quota: { state: 'known', source: 'cli_query', asOfMs: Date.parse(known.asOf), quality: 'fresh', windows: [{ name: 'weekly', usedBp: 2000, resetsAtMs: Date.parse(known.weekly.resetsAt) }] },
      score: { basis: 'weekly_used', weeklyUsedBp: 2000, pressureBp: 2000 },
    });
    expect(record.candidates[0]).toMatchObject({ load: { live: 2, reserved: 0 } });
    expect(record.candidates[0].chosen).toBeUndefined();
    expect(record.candidates[2]).toMatchObject({
      provider: 'copilot-cli', eligible: true, tier: 3, load: { live: 0, reserved: 0 },
      quota: { state: 'unknown', unknownReason: 'not_supported' }, score: { basis: 'unmeasured', rank: 2 },
    });
  });

  it('unknown quota waits behind measured headroom and is never scored', async () => {
    W.quota.set('claude-code', { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null });
    const plan = await decided();
    expect(plan.provider).toBe('codex-cli');
    expect(plan.decision!.candidates[0]).toMatchObject({ quota: { state: 'unknown', unknownReason: 'read_failed', quality: 'unknown' }, score: { basis: 'unmeasured' } });
    expect(plan.decision!.candidates[0].quota!.asOfMs).toBeUndefined();
    expect(plan.decision!.candidates[0].score!.pressureBp).toBeUndefined();
  });

  it('records other and applicable model constraints, never an unrelated model limit as candidate exhaustion', async () => {
    W.quota.set('claude-code', {
      ...known, state: 'low', limitingWindow: 'other',
      otherWindows: [{ usedPercent: 85, resetsAt: known.weekly.resetsAt }],
      modelWindows: [
        { name: 'OPUS', usedPercent: null, resetsAt: null },
        { name: 'sonnet', usedPercent: 20, resetsAt: null, limitReached: true },
      ],
    });
    const result = await decided();
    expect(result.decision!.candidates[0].quota!.windows).toEqual([
      { name: 'weekly', usedBp: 2000, resetsAtMs: Date.parse(known.weekly.resetsAt) },
      { name: 'other', usedBp: 8500, resetsAtMs: Date.parse(known.weekly.resetsAt) },
      { name: 'model' },
    ]);
  });

  it('unknown quota is used once the measured ones are past the low mark, and says so', async () => {
    W.quota.set('claude-code', { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null });
    W.quota.set('codex-cli', { ...known, state: 'low', weekly: { usedPercent: 85, resetsAt: known.weekly.resetsAt } });
    const plan = await decided();
    expect(plan.provider).toBe('claude-code');
    expect(plan.routing).toMatchObject({ reason: 'unknown_fallback', quotaBasis: 'unknown_fallback', quota: { 'claude-code': { state: 'unknown', unknownReason: 'read_failed', asOf: null } } });
  });

  it.each([
    ['cli_disabled', () => { W.enabled = ['claude-code']; }],
    ['cli_unavailable', () => { W.unavailable.add('codex-cli'); }],
    ['cooling_down', () => { W.cooling.add('codex-cli'); }],
    ['no_valid_mapping', () => { W.lists.set('codex-cli', live([m('other')])); }],
    ['quota_exhausted', () => { W.quota.set('codex-cli', { ...known, state: 'exhausted' }); }],
    ['quota_near_limit', () => { W.quota.set('codex-cli', { ...known, state: 'near_limit' }); }],
  ])('skips a provider for %s, and says so', async (code, setup) => {
    setup();
    const plan = await decided({ 'claude-code': 9 });
    expect(plan.provider).toBe('claude-code');
    expect(plan.routing.skipped).toMatchObject({ 'codex-cli': code });
    expect(plan.routing).toMatchObject({ fallback: 'candidate_skipped', balanced: true });
  });

  it('keeps Copilot behind a low measured provider', async () => {
    W.cooling.add('claude-code');
    W.quota.set('codex-cli', { ...known, state: 'low', weekly: { usedPercent: 94, resetsAt: known.weekly.resetsAt } });
    const plan = await decided();
    expect(plan.provider).toBe('codex-cli');
    expect(plan.routing.skipped).toEqual({ 'claude-code': 'cooling_down', 'antigravity-cli': 'quota_incomplete' });
  });

  it('includes a provider whose quota cooldown clears during recheck and records the clear reason', async () => {
    W.cooling.add('claude-code');
    W.recheckClears.set('claude-code', 'later_reset');
    W.quota.set('claude-code', { ...known, weekly: { usedPercent: 0, resetsAt: known.weekly.resetsAt } });
    W.quota.set('codex-cli', { ...known, weekly: { usedPercent: 50, resetsAt: known.weekly.resetsAt } });
    const plan = await decided();
    expect(plan.provider).toBe('claude-code');
    expect(plan.routing.skipped?.['claude-code']).toBeUndefined();
    expect(plan.routing.cooldownCleared).toEqual({ 'claude-code': 'later_reset' });
    expect(plan.decision?.candidates.find((c) => c.provider === 'claude-code')).toMatchObject({
      eligible: true,
      chosen: true,
      cooldownClearedReason: 'later_reset',
    });
  });

  it.each(['read_failed', 'stale'])('keeps a temporarily unmeasured provider (%s) ahead of Copilot', async (unknownReason) => {
    W.cooling.add('claude-code');
    W.quota.set('codex-cli', { state: 'unknown', unknownReason, source: 'none', asOf: null });
    const plan = await decided({ 'codex-cli': 100 });
    expect(plan.provider).toBe('codex-cli');
  });

  it('uses Copilot after the measured providers reach the exclusion threshold', async () => {
    W.quota.set('claude-code', { ...known, state: 'near_limit' });
    W.quota.set('codex-cli', { ...known, state: 'exhausted' });
    const plan = await decided();
    expect(plan.provider).toBe('copilot-cli');
    expect(plan.routing.reason).toBe('last_resort_unmeasured');
    expect(plan.routing.skipped).toEqual({ 'claude-code': 'quota_near_limit', 'codex-cli': 'quota_exhausted', 'antigravity-cli': 'quota_incomplete' });
  });

  it('with nothing left, refuses at once, naming each provider, and queues nothing', async () => {
    W.cooling.add('claude-code');
    W.copilotAuto = false;
    W.quota.set('codex-cli', { ...known, state: 'near_limit' });
    const result = await auto();
    expect(result).toMatchObject({ ok: false, code: 'no_candidate' });
    if (result.ok === false) {
      expect(result.message).toContain('claude-code: It failed to start recently');
      expect(result.message).toContain('codex-cli: Close to its limit');
      expect(result.message).toContain('Don\'t retry in a loop');
      expect(result.userReason).not.toContain('retry');
    }
  });

  it('a saved preset that went stale falls back to the built-in, and says that over skips', async () => {
    W.saved = { 'codex-cli': { hard: { model: 'gone', effort: 'high' } } };
    const plan = await decided({ 'claude-code': 2 });
    expect(plan.routing).toMatchObject({ fallback: 'builtin_preset', resolved: { model: 'gpt-6.1-sol' } });
  });

  it('a start Auto didn\'t decide gets a record of what it resolved, and compares nothing', async () => {
    const preset = await plan({ difficulty: 'hard' });
    expect(startDecisionRecord(preset!.routing, {}, 1_000)).toMatchObject({
      decidedAtMs: 1_000, mode: 'preset', outcome: 'chosen', reason: 'preset_on_cli', candidates: [],
      resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
    });
    const bare = startDecisionRecord(undefined, { provider: 'codex-cli' });
    expect(bare).toMatchObject({ mode: 'explicit', source: { provider: 'orchestrator' }, resolved: { provider: 'codex-cli', model: null, effort: null, difficulty: null }, candidates: [] });
    expect(bare.reason).toBeUndefined();
  });

  describe('no anchor', () => {
    it('which CLI asks changes nothing', async () => {
      const a = await decided({}, { orchestratorCli: 'codex-cli' });
      _resetHelperRoutingForTesting();
      const b = await decided({}, { orchestratorCli: 'claude-code' });
      expect(a.provider).toBe(b.provider);
    });

    it('equal readings take turns across starts, once each decision commits', async () => {
      const picks: string[] = [];
      while (picks.length < 4) {
        const plan = await decided();
        commitAutoDecision(plan.routing.decisionId!, `h-${picks.length}`);
        settleAutoDecision(plan.routing.decisionId!, 'spawn_failed');
        picks.push(plan.provider!);
      }
      expect(picks).toEqual(['claude-code', 'codex-cli', 'claude-code', 'codex-cli']);
      expect(Object.values(rotationCursors())).toEqual(['codex-cli:default']);
    });

    it('a decision that never commits doesn\'t take a turn', async () => {
      const first = await decided();
      settleAutoDecision(first.routing.decisionId!, 'creation_refused');
      expect((await decided()).provider).toBe(first.provider);
    });
  });

  describe('reservations', () => {
    it('a decision holds its provider until it settles', async () => {
      const plan = await decided();
      expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({ [plan.provider!]: 1 });
      settleAutoDecision(plan.routing.decisionId!, 'creation_refused');
      expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({});
    });

    it('a refusal holds nothing, and has a record', async () => {
      W.cooling.add('claude-code');
      W.copilotAuto = false;
      W.quota.set('codex-cli', { ...known, state: 'near_limit' });
      const result = await auto();
      expect(result).toMatchObject({ ok: false, decision: { outcome: 'refused', refusalCode: 'no_candidate', fallback: 'candidate_skipped' } });
      if (result.ok === false) {
        expect(result.decision!.reason).toBeUndefined();
        expect(result.decision!.candidates.find((c) => c.provider === 'codex-cli')).toMatchObject({ eligible: false, excluded: 'quota_near_limit' });
      }
      expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({});
    });
  });

  describe('readHelperAuto', () => {
    const config = (autoHelpers?: boolean) => ({ id: 'a', orchestration: autoHelpers === undefined ? {} : { autoHelpers } }) as never;
    const policy = (agent: object = { orchestrate: true }) => resolveOrchestrationPolicy(agent);
    const read = (autoHelpers: boolean | undefined, p = policy(), projectPath?: string) => readHelperAuto({ agent: { config: config(autoHelpers), policy: p }, ...(projectPath && { projectPath }) });

    it('is off by default, and follows the app', async () => {
      expect(await readHelperAuto()).toMatchObject({ effective: false, source: 'default', reason: 'not_enabled', scopes: { app: { value: false, editable: true } } });
      W.appAuto = true;
      expect(await readHelperAuto()).toMatchObject({ effective: true, source: 'app' });
    });

    it('the orchestrator\'s own choice wins over the app, either way', async () => {
      W.appAuto = true;
      expect(await read(false, policy({ orchestrate: true, autoHelpers: false }))).toMatchObject({ effective: false, source: 'agent', reason: 'not_enabled' });
      W.appAuto = false;
      expect(await read(true, policy({ orchestrate: true, autoHelpers: true }))).toMatchObject({ effective: true, source: 'agent', scopes: { agent: { value: true, editable: true } } });
    });

    it('a project can turn it off over everything, and never on', async () => {
      W.appAuto = true;
      W.projects.set('/p', { helperAuto: 'off' });
      expect(await read(true, policy({ orchestrate: true, autoHelpers: true }), '/p')).toMatchObject({ effective: false, source: 'project', reason: 'project_off', scopes: { project: { value: 'off', editable: true } } });
      // Nothing a project file can say turns it on.
      W.appAuto = false;
      W.projects.set('/p', { helperAuto: 'on' });
      expect(await readHelperAuto({ projectPath: '/p' })).toMatchObject({ effective: false, source: 'default' });
    });

    it('keeps the retired persona scope, always null (#2901)', async () => {
      W.appAuto = true;
      expect(await read(undefined, policy({ orchestrate: true }))).toMatchObject({ effective: true, source: 'app', scopes: { persona: { value: null, editable: false } } });
    });

    it('an agent that doesn\'t orchestrate can\'t use it', async () => {
      W.appAuto = true;
      expect(await read(undefined, policy({ orchestrate: false }))).toMatchObject({ effective: false, reason: 'orchestration_off' });
    });

    it('the Dispatcher is locked', async () => {
      W.appAuto = true;
      expect(await readHelperAuto({ dispatcher: true })).toMatchObject({ effective: false, source: 'dispatcher_locked', reason: 'dispatcher_locked', scopes: { app: { editable: false }, agent: { value: null, editable: false } } });
    });
  });

  describe('writing it', () => {
    const write = (fields: Record<string, unknown>, origin: Record<string, unknown> = {}) => updateHelperPresets({ revision: helperRoutingRevision(), ...fields } as never, { surface: 'mobile', ...origin });
    const refused = (promise: Promise<unknown>) => promise.then(() => { throw new Error('not refused'); }, (err: HelperRoutingError) => err);

    it('app-wide takes a boolean, moves the revision, audits and returns fresh values', async () => {
      const settings = await write({ auto: true });
      expect(W.appAuto).toBe(true);
      expect(W.revision).toBe(1);
      expect(settings.auto).toMatchObject({ effective: true, source: 'app' });
      expect(W.audit).toEqual([{ surface: 'mobile', scope: 'app', key: 'helper_auto', before: false, after: true, outcome: 'ok' }]);
      expect(W.telemetry).toEqual([['toggle', 'mobile', true]]);
    });

    it('a project takes only off or null, keeps its other defaults, and moves the revision', async () => {
      W.projects.set('/p', { persona: 'qa' });
      let settings = await write({ auto: 'off' }, { projectPath: '/p' });
      expect(W.projects.get('/p')).toEqual({ persona: 'qa', helperAuto: 'off' });
      expect(settings.auto).toMatchObject({ effective: false, source: 'project', reason: 'project_off' });
      await _settleHelperRoutingForTesting();
      expect(W.revision).toBe(1);
      settings = await write({ auto: null }, { projectPath: '/p' });
      await _settleHelperRoutingForTesting();
      expect(W.projects.get('/p')).toEqual({ persona: 'qa' });
      expect(settings.auto.scopes.project?.value).toBeNull();
      expect(await refused(write({ auto: true }, { projectPath: '/p' }))).toMatchObject({ code: 'invalid_helper_routing' });
      expect(await refused(write({ reset: {} }, { projectPath: '/p' }))).toMatchObject({ code: 'invalid_helper_routing' });
    });

    it('keeps a user save that lands just before its write (#3262)', async () => {
      W.projects.set('/p', { persona: 'qa' });
      // The Default agent settings page saves a build command first in the queue.
      W.aheadInQueue = () => W.projects.set('/p', { ...W.projects.get('/p'), buildCommand: 'make' });
      await write({ auto: 'off' }, { projectPath: '/p' });
      expect(W.projects.get('/p')).toEqual({ persona: 'qa', buildCommand: 'make', helperAuto: 'off' });
    });

    it('a change made elsewhere moves the revision, tells open pages once, and makes an older write stale with fresh values', async () => {
      const changed: string[] = [];
      onHelperRoutingChanged((revision) => changed.push(revision));
      const old = helperRoutingRevision();
      // What the desktop's project defaults save does.
      W.projects.set('/p', { helperAuto: 'off' });
      noteRoutingPolicyChanged();
      await _settleHelperRoutingForTesting();
      expect(helperRoutingRevision()).not.toBe(old);
      expect(changed).toEqual([helperRoutingRevision()]);
      const err = await refused(updateHelperPresets({ revision: old, auto: true } as never, { surface: 'mobile' }));
      expect(err).toMatchObject({ code: 'helper_routing_stale', settings: { revision: helperRoutingRevision() } });
      expect(W.appAuto).toBe(false);
    });

    it('a project write through here moves the revision once and tells pages once', async () => {
      const changed: string[] = [];
      onHelperRoutingChanged((revision) => changed.push(revision));
      await write({ auto: 'off' }, { projectPath: '/p' });
      await _settleHelperRoutingForTesting();
      expect(W.revision).toBe(1);
      expect(changed).toHaveLength(1);
    });

    it('a stale write at a project\'s scope gets that project\'s fresh values, not the app\'s', async () => {
      const old = helperRoutingRevision();
      W.projects.set('/p', { helperAuto: 'off' });
      noteRoutingPolicyChanged();
      await _settleHelperRoutingForTesting();
      // The phone read null and the desktop set off: this null must not clear it.
      const err = await refused(updateHelperPresets({ revision: old, auto: null } as never, { surface: 'mobile', projectPath: '/p' }));
      expect(err).toMatchObject({ code: 'helper_routing_stale', settings: { auto: { source: 'project', reason: 'project_off', scopes: { project: { value: 'off' } } } } });
      expect(W.projects.get('/p')).toEqual({ helperAuto: 'off' });
    });

    it('a project\'s null removes its override, and never enables: the app still decides', async () => {
      W.projects.set('/p', { helperAuto: 'off' });
      const settings = await write({ auto: null }, { projectPath: '/p' });
      expect(settings.auto).toMatchObject({ effective: false, source: 'default', reason: 'not_enabled', scopes: { project: { value: null } } });
    });

    it('app-wide refuses a project\'s values', async () => {
      expect(await refused(write({ auto: 'off' }))).toMatchObject({ code: 'invalid_helper_routing' });
    });

    it('a stale write changes nothing here too', async () => {
      const old = helperRoutingRevision();
      await write({ auto: true });
      expect(await refused(updateHelperPresets({ revision: old, auto: false } as never, { surface: 'ui' }))).toMatchObject({ code: 'helper_routing_stale' });
      expect(W.appAuto).toBe(true);
    });
  });
  describe('quota pools inside one CLI (#5689)', () => {
    const now = Date.parse('2027-01-15T08:00:00.000Z');
    // Five days out, so no end-of-week urgency narrows the choice.
    const weeklyReset = new Date(now + 5 * 24 * 3600_000).toISOString();
    const fiveReset = new Date(now + 3 * 3600_000).toISOString();
    const PARTNER = 'Claude and GPT models';
    // Catalog order decides a pool's model: `mystery-model` maps to no pool, so it's never picked.
    const AGY = [m('default', [], { isDefault: true, resolvedId: 'gemini-3-pro' }), m('gemini-3-pro', []), m('mystery-model', []), m('claude-sonnet-4-6', []), m('gpt-oss-120b', [])];
    const pool = (group: string, weekly: number | 'untried', fiveHour = 10) => (weekly === 'untried'
      ? [
        { group, bucket: 'Weekly limit', window: 'weekly', usedPercent: 0, resetsAt: null },
        { group, bucket: '5-hour limit', window: '5h', usedPercent: 0, resetsAt: null },
      ]
      : [
        { group, bucket: 'Weekly limit', window: 'weekly', usedPercent: weekly, resetsAt: weeklyReset },
        { group, bucket: '5-hour limit', window: '5h', usedPercent: fiveHour, resetsAt: fiveReset },
      ]);
    const agy = (...buckets: Array<ReturnType<typeof pool>>) => ({ ...known, asOf: new Date(now).toISOString(), buckets: buckets.flat() });
    // Keep the real reply's reset intervals on this suite's clock: an older catalog
    // is deliberately rejected after earlier tests have observed a newer live one.
    const mixedGroupQuota = (at = now) => ({
      ...classifyQuota(AGY_GROUP_QUOTA_WINDOWS.map((w) => ({
        ...w,
        asOf: at,
        ...(w.resetsAt !== undefined && { resetsAt: w.resetsAt + at - AGY_QUOTA_AS_OF }),
      })), at),
      source: 'cli_query' as const,
    });
    const claudeAt = (weekly: number) => ({
      ...known, state: weekly >= 80 ? 'low' : 'known', asOf: new Date(now).toISOString(), weekly: { usedPercent: weekly, resetsAt: weeklyReset },
    });
    const agyCandidates = (p: Awaited<ReturnType<typeof decided>>) => p.decision!.candidates
      .filter((c) => c.provider === 'antigravity-cli')
      .map((c) => ({ pool: c.pool, eligible: c.eligible, excluded: c.excluded, chosen: c.chosen }));

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(now);
      W.enabled = ['claude-code', 'antigravity-cli'];
      W.copilotAuto = false;
      W.lists.set('antigravity-cli', { ...live(AGY), fetchedAt: now });
      W.quota.set('claude-code', claudeAt(60));
    });

    it('reports partial availability without a provider-wide reset or any change to Auto evidence', async () => {
      const raw = mixedGroupQuota();
      W.quota.set('antigravity-cli', raw);
      const view = (await readHelperRouting()).providers['antigravity-cli'];
      expect(view.quota.state).toBe('known');
      expect(view.quota.resetsAt).toBeUndefined();
      expect(view.quota.limitingWindow).toBeUndefined();
      expect(view).toMatchObject({ pools: [
        { id: 'Gemini Models', quota: { state: 'known', weekly: { usedPercent: 0 } } },
        { id: PARTNER, quota: { state: 'exhausted', resetsAt: raw.resetsAt } },
      ] });
      expect(raw.state).toBe('exhausted');
    });

    it('still reports exhaustion when every pool is out or the failure is unscoped', async () => {
      const raw = mixedGroupQuota();
      for (const quota of [
        { ...raw, buckets: raw.buckets!.map((b) => ({ ...b, limitReached: true, usedPercent: 100 })) },
        { ...raw, unscopedLimitReached: true },
        { ...raw, unscopedLimitReached: undefined },
      ]) {
        W.quota.set('antigravity-cli', quota);
        expect((await readHelperRouting()).providers['antigravity-cli'].quota.state).toBe('exhausted');
      }
    });

    it.each([false, true])('picks healthy Gemini while the partner pool is exhausted (budget: %s, #5760)', async (budget) => {
      W.enabled = ['antigravity-cli'];
      if (budget) W.budget = defaultAutoBudgetPolicy();
      W.quota.set('antigravity-cli', mixedGroupQuota());
      const chosen = await decided();
      expect(chosen).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models', quota: { 'antigravity-cli': { state: 'known' } } } });
      expect(agyCandidates(chosen)).toEqual([
        { pool: 'Gemini Models', eligible: true, excluded: undefined, chosen: true },
        { pool: PARTNER, eligible: false, excluded: 'quota_exhausted', chosen: undefined },
      ]);
    });

    it('does not skip Antigravity default preset after a backward clock jump while preserving stale and future-cache protection (#5763)', async () => {
      W.enabled = ['antigravity-cli'];
      let wall = now;
      let mono = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => wall);
      vi.spyOn(performance, 'now').mockImplementation(() => mono);

      // Observe live catalog before clock rollback.
      W.quota.set('antigravity-cli', mixedGroupQuota(wall));
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models', resolved: { model: 'default' } } });

      // Move host wall clock backward by 2 hours; cached catalog still carries pre-rollback fetchedAt.
      wall = now - 2 * 3600_000;
      mono += 5_000;
      W.quota.set('antigravity-cli', mixedGroupQuota(wall));
      const cachedAfterRollback = await decided();
      expect(cachedAfterRollback).toMatchObject({
        provider: 'antigravity-cli',
        routing: { pool: 'Gemini Models', resolved: { model: 'default' }, quota: { 'antigravity-cli': { state: 'known' } } },
      });
      expect(agyCandidates(cachedAfterRollback)).toEqual([
        { pool: 'Gemini Models', eligible: true, excluded: undefined, chosen: true },
        { pool: PARTNER, eligible: false, excluded: 'quota_exhausted', chosen: undefined },
      ]);

      // A freshly fetched live catalog at the earlier wall-clock time is also accepted.
      W.lists.set('antigravity-cli', { ...live(AGY), fetchedAt: wall });
      const freshAfterRollback = await decided();
      expect(freshAfterRollback).toMatchObject({
        provider: 'antigravity-cli',
        routing: { pool: 'Gemini Models', resolved: { model: 'default' }, quota: { 'antigravity-cli': { state: 'known' } } },
      });

      // A never-observed future-dated catalog is rejected for `default`, so Auto does not launch `default`
      // as Gemini — it falls back to explicit pool splitting (or refuses if only `default` is listed).
      W.lists.set('antigravity-cli', { ...live(AGY), fetchedAt: wall + 60_000 });
      expect(await decided()).toMatchObject({
        provider: 'antigravity-cli',
        model: 'gemini-3-pro',
        routing: { pool: 'Gemini Models', resolved: { model: 'gemini-3-pro' }, source: { model: 'auto' } },
      });
      W.lists.set('antigravity-cli', { ...live([AGY[0]]), fetchedAt: wall + 60_000 });
      expect(await auto()).toMatchObject({ ok: false, code: 'no_candidate' });

      // Monotonic stale-cache expiry still holds for `default` while the wall clock stays rolled back.
      W.lists.set('antigravity-cli', { ...live(AGY), fetchedAt: wall });
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models', resolved: { model: 'default' } } });
      mono += HELPER_ROUTING_CATALOG_MAX_AGE_MS + 1;
      expect(await decided()).toMatchObject({
        provider: 'antigravity-cli',
        model: 'gemini-3-pro',
        routing: { pool: 'Gemini Models', resolved: { model: 'gemini-3-pro' }, source: { model: 'auto' } },
      });
    });

    it.each([false, true].flatMap((budget) => [true, undefined].map((unscopedLimitReached) => ({ budget, unscopedLimitReached }))))(
      'keeps unscoped and legacy exhaustion conservative (budget: $budget, unscoped: $unscopedLimitReached, #5760)',
      async ({ budget, unscopedLimitReached }) => {
        W.enabled = ['antigravity-cli'];
        if (budget) W.budget = defaultAutoBudgetPolicy();
        const quota = mixedGroupQuota();
        if (unscopedLimitReached === undefined) delete quota.unscopedLimitReached;
        else quota.unscopedLimitReached = unscopedLimitReached;
        W.quota.set('antigravity-cli', quota);
        const prepared = await auto();
        expect(prepared.ok).toBe(budget);
        const result = prepared.ok ? decideAutoPlan(prepared.plan!, {}) : prepared;
        expect(result).toMatchObject({ ok: false, code: 'no_candidate' });
        if (result.ok === false) expect(result.message).toContain('The provider reports its limit reached');
      },
    );

    it('spends another pool when the preset model\'s pool is out, with the first model the CLI lists for it', async () => {
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 100), pool(PARTNER, 30)));
      const chosen = await decided();
      expect(chosen).toMatchObject({ provider: 'antigravity-cli', model: 'claude-sonnet-4-6' });
      expect(chosen.effort).toBeUndefined();
      expect(chosen.routing).toMatchObject({
        pool: PARTNER,
        resolved: { provider: 'antigravity-cli', model: 'claude-sonnet-4-6', effort: null },
        source: { provider: 'auto', model: 'auto', effort: 'cli_default' },
        quota: { 'antigravity-cli': { state: 'known' } },
      });
      // The pool left out doesn't mark the provider skipped: it's the one that runs.
      expect(chosen.routing.skipped?.['antigravity-cli']).toBeUndefined();
      expect(describeRouting(chosen.routing)).toContain(`claude-sonnet-4-6 (${PARTNER}).`);
      expect(agyCandidates(chosen)).toEqual([
        { pool: 'Gemini Models', eligible: false, excluded: 'quota_near_limit', chosen: undefined },
        { pool: PARTNER, eligible: true, excluded: undefined, chosen: true },
      ]);
      // A provider with one pool is recorded as before: no pool, one candidate.
      expect(chosen.decision!.candidates.filter((c) => c.provider === 'claude-code')).toEqual([expect.not.objectContaining({ pool: expect.anything() })]);
    });

    it('picks a non-home pool model by its public catalog label', async () => {
      W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'claude-sonnet-4-6' }), m('future-model', [], { label: 'Gemini Helium (High)' })]), fetchedAt: now });
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 10), pool(PARTNER, 100)));
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', model: 'future-model', routing: { pool: 'Gemini Models' } });
    });

    it('resolves the home preset pool by its public catalog label', async () => {
      W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true, resolvedId: 'future-model' }), m('future-model', [], { label: 'Gemini Helium (High)' })]), fetchedAt: now });
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 10), pool(PARTNER, 100)));
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models' } });
    });

    it('balances the pools like any two candidates: the one with more room left wins', async () => {
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 20), pool(PARTNER, 50)));
      const home = await decided();
      expect(home).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models', resolved: { model: 'default' } } });
      expect(home.model).toBeUndefined();
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 50), pool(PARTNER, 20)));
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', model: 'claude-sonnet-4-6', routing: { pool: PARTNER } });
    });

    it('ranks a pool not used yet behind every pool known to have room', async () => {
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 40), pool(PARTNER, 'untried')));
      const chosen = await decided();
      expect(chosen.routing).toMatchObject({ pool: 'Gemini Models', quotaBasis: 'known' });
      const untried = chosen.decision!.candidates.find((c) => c.pool === PARTNER)!;
      expect(untried).toMatchObject({ eligible: true, tier: AUTO_TIERS.indexOf('unmeasured'), quota: { state: 'unknown', unknownReason: 'not_read' } });
    });

    it.each([false, true])('tries a pool not used yet once, ahead of pools that are low (budget %s)', async (budget) => {
      if (budget) W.budget = defaultAutoBudgetPolicy();
      W.quota.set('claude-code', claudeAt(85));
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 85), pool(PARTNER, 'untried')));
      const trial = await decided();
      expect(trial).toMatchObject({ provider: 'antigravity-cli', model: 'claude-sonnet-4-6', routing: { pool: PARTNER, quotaBasis: 'unknown_fallback' } });
      // Its 0% is never read as room: the next start, before a new reading, doesn't get it again.
      const next = await decided();
      expect(next.routing.pool).not.toBe(PARTNER);
      expect(next.decision!.candidates.find((c) => c.pool === PARTNER)).toMatchObject({ eligible: false, excluded: 'quota_incomplete' });
    });

    it('tries a pool not used yet again once the stale window has passed with no new reading', async () => {
      W.quota.set('claude-code', claudeAt(85));
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 85), pool(PARTNER, 'untried')));
      expect((await decided()).routing.pool).toBe(PARTNER);
      // The clock and the readings move on together, so only the trial window differs between the two starts.
      // The model list keeps its fetch time: the catalog remembers the newest list it saw across tests, so a
      // later one here would make every following test's list read as stale.
      const at = (later: number) => {
        vi.spyOn(Date, 'now').mockReturnValue(later);
        const asOf = new Date(later).toISOString();
        W.quota.set('claude-code', { ...claudeAt(85), asOf });
        W.quota.set('antigravity-cli', { ...agy(pool('Gemini Models', 85), pool(PARTNER, 'untried')), asOf });
      };
      at(now + QUOTA_STALE_MS - 1000);
      const inside = await decided();
      expect(inside.routing.pool).not.toBe(PARTNER);
      expect(inside.decision!.candidates.find((c) => c.pool === PARTNER)).toMatchObject({ eligible: false, excluded: 'quota_incomplete' });
      at(now + QUOTA_STALE_MS + 1000);
      expect(await decided()).toMatchObject({ provider: 'antigravity-cli', model: 'claude-sonnet-4-6', routing: { pool: PARTNER } });
    });

    it('keeps every pool out while the CLI is cooling down, even one with room', async () => {
      W.cooling.add('antigravity-cli');
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 10), pool(PARTNER, 5)));
      const chosen = await decided();
      expect(chosen.provider).toBe('claude-code');
      expect(chosen.routing.skipped?.['antigravity-cli']).toBe('cooling_down');
      expect(agyCandidates(chosen)).toEqual([{ pool: undefined, eligible: false, excluded: 'cooling_down', chosen: undefined }]);
    });

    it('keeps every pool out when the cooldown starts after the reads', async () => {
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 10), pool(PARTNER, 5)));
      const prepared = await auto();
      if (prepared.ok === false) throw new Error(prepared.message);
      expect(prepared.plan!.pendingAuto!.options.filter((o) => o.provider === 'antigravity-cli')).toHaveLength(2);
      W.cooling.add('antigravity-cli');
      const result = decideAutoPlan(prepared.plan!, {});
      if (result.ok === false) throw new Error(result.message);
      expect(result.plan!.provider).toBe('claude-code');
      expect(result.plan!.routing.skipped?.['antigravity-cli']).toBe('cooling_down');
      expect(agyCandidates(result.plan!)).toEqual([
        { pool: 'Gemini Models', eligible: false, excluded: 'cooling_down', chosen: undefined },
        { pool: PARTNER, eligible: false, excluded: 'cooling_down', chosen: undefined },
      ]);
    });

    it('never picks a model whose pool can\'t be told, and records the pool it couldn\'t offer', async () => {
      W.lists.set('antigravity-cli', { ...live([AGY[0], m('mystery-model', [])]), fetchedAt: now });
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 100), pool(PARTNER, 10)));
      const chosen = await decided();
      expect(chosen.provider).toBe('claude-code');
      expect(agyCandidates(chosen)).toEqual([
        { pool: 'Gemini Models', eligible: false, excluded: 'quota_near_limit', chosen: undefined },
        { pool: PARTNER, eligible: false, excluded: 'no_valid_mapping', chosen: undefined },
      ]);
    });

    it('keeps pools independent even when the preset model\'s pool can\'t be told', async () => {
      W.lists.set('antigravity-cli', { ...live([m('default', [], { isDefault: true }), m('claude-sonnet-4-6', [])]), fetchedAt: now });
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 20), pool(PARTNER, 10)));
      const chosen = await decided();
      expect(chosen).toMatchObject({ provider: 'antigravity-cli', model: 'claude-sonnet-4-6', routing: { pool: PARTNER, source: { model: 'auto' } } });
      expect(agyCandidates(chosen)).toEqual([
        { pool: PARTNER, eligible: true, excluded: undefined, chosen: true },
        { pool: 'Gemini Models', eligible: false, excluded: 'no_valid_mapping', chosen: undefined },
      ]);
    });

    it('names each pool in a refusal', async () => {
      W.enabled = ['antigravity-cli'];
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 100), pool(PARTNER, 97)));
      const refused = await auto();
      expect(refused.ok).toBe(false);
      if (refused.ok === false) {
        expect(refused.message).toContain('antigravity-cli (Gemini Models): ');
        expect(refused.message).toContain(`antigravity-cli (${PARTNER}): `);
      }
    });

    it('honors an active antigravity-cli rule across multiple pools, skips excluded pools and falls back when all are excluded', async () => {
      const agyRule = { id: 'prefer-agy', provider: 'antigravity-cli' as const, startMs: now - 1000, endMs: now + 3600_000, createdAtMs: now - 1000, zone: 'UTC' };
      W.rules = [agyRule];
      W.quota.set('claude-code', claudeAt(10));

      // Both Antigravity pools eligible: rule picks Antigravity's lower-pressure pool over Claude's 10%.
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 65), pool(PARTNER, 40)));
      const betterPool = await decided();
      expect(betterPool).toMatchObject({
        provider: 'antigravity-cli',
        routing: { reason: 'scheduled_provider', pool: PARTNER, appliedRule: agyRule },
      });
      settleAutoDecision(betterPool.routing.decisionId!, 'creation_refused');

      // Reserve-blocked Gemini pool (92% with 10% reserve) is skipped while Partner pool (55%) runs.
      W.budget = defaultAutoBudgetPolicy();
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 92), pool(PARTNER, 55)));
      const reservePartial = await decided();
      expect(reservePartial).toMatchObject({
        provider: 'antigravity-cli',
        routing: { reason: 'scheduled_provider', pool: PARTNER, appliedRule: agyRule },
      });
      expect(agyCandidates(reservePartial)).toEqual([
        { pool: 'Gemini Models', eligible: false, excluded: 'auto_reserve', chosen: undefined },
        { pool: PARTNER, eligible: true, excluded: undefined, chosen: true },
      ]);
      settleAutoDecision(reservePartial.routing.decisionId!, 'creation_refused');

      // Near-limit Gemini pool (96% in legacy mode) is skipped while Partner pool (55%) runs.
      W.budget = undefined;
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 96), pool(PARTNER, 55)));
      const nearLimitPartial = await decided();
      expect(nearLimitPartial).toMatchObject({
        provider: 'antigravity-cli',
        routing: { reason: 'scheduled_provider', pool: PARTNER, appliedRule: agyRule },
      });
      settleAutoDecision(nearLimitPartial.routing.decisionId!, 'creation_refused');

      // All Antigravity pools excluded: falls back to ordinary winner (claude-code) without appliedRule.
      W.quota.set('antigravity-cli', agy(pool('Gemini Models', 96), pool(PARTNER, 97)));
      const fallback = await decided();
      expect(fallback.provider).toBe('claude-code');
      expect(fallback.routing.appliedRule).toBeUndefined();
      expect(fallback.routing.reason).not.toBe('scheduled_provider');
    });

    describe('a pool about to hit its 5-hour limit', () => {
      const agyRule = { id: 'prefer-agy', provider: 'antigravity-cli' as const, startMs: now - 1000, endMs: now + 3600_000, createdAtMs: now - 1000, zone: 'UTC' };
      const noReserve = { version: 1 as const, enabled: true, reserves: { 'claude-code': 0, 'codex-cli': 0, 'antigravity-cli': 0 } };
      const reached = () => {
        const [weekly, five] = pool(PARTNER, 50, 100);
        return [weekly, { ...five, limitReached: true }];
      };
      const exhausted = () => ({ ...agy(pool('Gemini Models', 83, 12), reached()), state: 'exhausted', unscopedLimitReached: false });

      beforeEach(() => {
        W.enabled = ['antigravity-cli'];
        W.budget = noReserve;
      });

      it.each([false, true].flatMap((scheduled) => ['gemini-helium-medium', 'gemini-4-neon-high'].map((model) => ({ scheduled, model }))))(
        'runs the configured $model and never a model nobody configured (scheduled rule: $scheduled)',
        async ({ scheduled, model }) => {
          W.rules = scheduled ? [agyRule] : [];
          W.lists.set('antigravity-cli', { ...live([...AGY, m('claude-opus-5-5-low', []), m('gemini-helium-medium', []), m('gemini-4-neon-high', [])]), fetchedAt: now });
          W.saved = { 'antigravity-cli': { medium: { model, effort: null } } };
          for (const quota of [
            agy(pool('Gemini Models', 83, 12), pool(PARTNER, 20, 5)),
            agy(pool('Gemini Models', 83, 12), pool(PARTNER, 50, 99)),
            exhausted(),
          ]) {
            W.quota.set('antigravity-cli', quota);
            const chosen = await decided({}, { difficulty: 'medium' });
            expect(chosen).toMatchObject({ provider: 'antigravity-cli', model, routing: { pool: 'Gemini Models', source: { model: 'custom_mapping' } } });
            expect(agyCandidates(chosen)).toEqual([{ pool: 'Gemini Models', eligible: true, excluded: undefined, chosen: true }]);
            settleAutoDecision(chosen.routing.decisionId!, 'creation_refused');
          }
        },
      );

      it.each([false, true].flatMap((scheduled) => [[12, 99], [12, 85], [85, 99]].map(([gemini, partner]) => ({ scheduled, gemini, partner }))))(
        'picks Gemini at 83% weekly and $gemini% of 5 hours over a partner at 50% and $partner% (scheduled rule: $scheduled)',
        async ({ scheduled, gemini, partner }) => {
          W.rules = scheduled ? [agyRule] : [];
          W.quota.set('antigravity-cli', agy(pool('Gemini Models', 83, gemini), pool(PARTNER, 50, partner)));
          const chosen = await decided();
          expect(chosen).toMatchObject({ provider: 'antigravity-cli', routing: { pool: 'Gemini Models', ...(scheduled && { reason: 'scheduled_provider', appliedRule: agyRule }) } });
          expect(agyCandidates(chosen)).toContainEqual({ pool: PARTNER, eligible: true, excluded: undefined, chosen: undefined });
        },
      );

      it('excludes a partner whose 5-hour limit is reached', async () => {
        W.rules = [agyRule];
        W.quota.set('antigravity-cli', exhausted());
        const chosen = await decided();
        expect(chosen.routing).toMatchObject({ pool: 'Gemini Models', reason: 'scheduled_provider' });
        expect(agyCandidates(chosen)).toContainEqual({ pool: PARTNER, eligible: false, excluded: 'quota_exhausted', chosen: undefined });
      });
    });
  });
});

it('scheduled preferences never override an explicit provider or model', async () => {
  W.rules = [{ id: 'active', provider: 'codex-cli', startMs: 0, endMs: 8e15, createdAtMs: 0, zone: 'UTC' }];
  const provider = await plan({ cli: 'claude-code', difficulty: 'easy' });
  expect(provider).toMatchObject({ provider: 'claude-code' });
  expect(provider!.routing.appliedRule).toBeUndefined();
  const model = await plan({ cli: 'claude-code', model: 'sonnet', difficulty: 'hard' });
  expect(model).toMatchObject({ provider: 'claude-code', model: 'sonnet' });
  expect(model!.routing.appliedRule).toBeUndefined();
});

describe('provider rule edits through the settings writer', () => {
  const fields = { provider: 'codex-cli' as const, startMs: 1000, endMs: 2000, zone: 'UTC' };
  it('creates, reads, edits and deletes with stable server identity and creation order', async () => {
    const created = await updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'create', ...fields } }, { surface: 'ui' });
    const rule = created.autoRules!.rules[0];
    expect(rule).toMatchObject(fields);
    expect(rule.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(rule.createdAtMs).toBeTypeOf('number');
    const edited = await updateHelperPresets({ revision: created.revision, autoRule: { operation: 'update', id: rule.id, ...fields, provider: 'antigravity-cli' } }, { surface: 'mcp' });
    expect(edited.autoRules!.rules).toEqual([{ ...rule, provider: 'antigravity-cli' }]);
    await expect(updateHelperPresets({ revision: created.revision, autoRule: { operation: 'delete', id: rule.id } }, { surface: 'mcp' })).rejects.toMatchObject({ code: 'helper_routing_stale' });
    expect(W.rules).toHaveLength(1);
    const removed = await updateHelperPresets({ revision: edited.revision, autoRule: { operation: 'delete', id: rule.id } }, { surface: 'ui' });
    expect(removed.autoRules!.rules).toEqual([]);
    const agyCreated = await updateHelperPresets({ revision: removed.revision, autoRule: { operation: 'create', ...fields, provider: 'antigravity-cli' } }, { surface: 'mcp' });
    expect(agyCreated.autoRules!.rules[0]).toMatchObject({ ...fields, provider: 'antigravity-cli' });
    expect(W.audit.filter((r) => r.key === 'helper_auto.rules')).toHaveLength(4);
    expect(W.telemetry.length).toBeGreaterThan(0);
  });
  it('refuses project writes, nonexistent edits, model overrides and caller-owned creation time', async () => {
    const change = { operation: 'create', ...fields };
    for (const autoRule of [{ ...change, model: 'sonnet' }, { ...change, createdAtMs: 0 }, { operation: 'delete', id: 'missing' }, { ...change, endMs: 1000 }]) {
      await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoRule } as never, { surface: 'mcp' })).rejects.toMatchObject({ code: 'invalid_helper_routing' });
    }
    await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoRule: change } as never, { surface: 'mobile', projectPath: '/p' })).rejects.toMatchObject({ code: 'invalid_helper_routing' });
    expect(W.rules).toEqual([]);
  });
  it('saves a priority, changes it and clears it without moving the rule\'s identity or creation time', async () => {
    const plain = await updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'create', ...fields } }, { surface: 'ui' });
    expect(plain.autoRules!.rules[0]).not.toHaveProperty('priority');
    const zero = await updateHelperPresets({ revision: plain.revision, autoRule: { operation: 'create', ...fields, provider: 'claude-code', priority: 0 } }, { surface: 'mcp' });
    expect(zero.autoRules!.rules[1]).not.toHaveProperty('priority');
    const created = await updateHelperPresets({ revision: zero.revision, autoRule: { operation: 'create', ...fields, provider: 'antigravity-cli', priority: -100 } }, { surface: 'mcp' });
    const [first, second, rule] = created.autoRules!.rules;
    expect(rule).toMatchObject({ ...fields, provider: 'antigravity-cli', priority: -100 });

    const raised = await updateHelperPresets({ revision: created.revision, autoRule: { operation: 'update', id: rule.id, ...fields, provider: 'antigravity-cli', priority: 100 } }, { surface: 'ui' });
    expect(raised.autoRules!.rules).toEqual([first, second, { ...rule, priority: 100 }]);
    for (const cleared of [{ priority: 0 }, {}]) {
      const again = await updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'update', id: rule.id, ...fields, provider: 'antigravity-cli', priority: 7 } }, { surface: 'ui' });
      expect(again.autoRules!.rules[2]).toEqual({ ...rule, priority: 7 });
      const reset = await updateHelperPresets({ revision: again.revision, autoRule: { operation: 'update', id: rule.id, ...fields, provider: 'antigravity-cli', ...cleared } }, { surface: 'ui' });
      expect(reset.autoRules!.rules[2]).not.toHaveProperty('priority');
      expect(reset.autoRules!.rules[2]).toEqual({ id: rule.id, createdAtMs: rule.createdAtMs, ...fields, provider: 'antigravity-cli' });
      // The rules beside it are the same objects' worth of data throughout.
      expect(reset.autoRules!.rules.slice(0, 2)).toEqual([first, second]);
    }
    // A rule that already carries a priority keeps it when another rule is deleted.
    const kept = await updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'update', id: first.id, ...fields, priority: 3 } }, { surface: 'ui' });
    const removed = await updateHelperPresets({ revision: kept.revision, autoRule: { operation: 'delete', id: second.id } }, { surface: 'ui' });
    expect(removed.autoRules!.rules).toEqual([{ id: rule.id, createdAtMs: rule.createdAtMs, ...fields, provider: 'antigravity-cli' }, { ...first, priority: 3 }]);
  });
  it('refuses a priority that is not a whole number from -100 to 100, and any priority on delete', async () => {
    const created = await updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'create', ...fields, priority: 4 } }, { surface: 'ui' });
    const [rule] = created.autoRules!.rules;
    for (const priority of [1.5, 101, -101, NaN, Infinity, null, '5', true]) {
      for (const autoRule of [{ operation: 'create', ...fields, priority }, { operation: 'update', id: rule.id, ...fields, priority }]) {
        await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoRule } as never, { surface: 'mcp' })).rejects.toMatchObject({ code: 'invalid_helper_routing', message: expect.stringContaining('-100 to 100') });
      }
    }
    await expect(updateHelperPresets({ revision: helperRoutingRevision(), autoRule: { operation: 'delete', id: rule.id, priority: 1 } } as never, { surface: 'mcp' })).rejects.toMatchObject({ code: 'invalid_helper_routing' });
    expect(W.rules).toEqual([rule]);
  });
});

describe('evaluateAutoHelperWake', () => {
  const autoOn = { effective: true, source: 'app' as const, scopes: { app: { value: true, editable: true } } };
  const autoOff = { effective: false, source: 'project' as const, reason: 'project_off' as const, scopes: { app: { value: true, editable: true } } };
  const healthyQuota = {
    state: 'known' as const,
    source: 'cli_query' as const,
    asOf: new Date(Date.now() - 1000).toISOString(),
    limitingWindow: 'weekly' as const,
    weekly: { usedPercent: 20, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
  };
  const baseHelper = (overrides: Partial<import('../../shared/types').DurableAgentConfig> = {}): import('../../shared/types').DurableAgentConfig => ({
    id: 'helper_1',
    name: 'Helper',
    color: 'indigo',
    createdAt: '2026-12-06T00:00:00.000Z',
    parentAgentId: 'orch',
    orchestrator: 'codex-cli',
    model: 'gpt-6.1-sol',
    effort: 'high',
    routing: {
      mode: 'auto',
      balanced: true,
      decidedAt: '2026-12-06T00:00:00.000Z',
      policyVersion: 4,
      taskProfile: 'implementation',
      requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
      resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
      source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
      reason: 'lower_pressure',
      fallback: 'none',
      context: { status: 'none' },
    },
    ...overrides,
  });

  beforeEach(() => {
    W.enabled = ['claude-code', 'codex-cli', 'copilot-cli'];
    W.quota.set('claude-code', healthyQuota);
    W.quota.set('codex-cli', healthyQuota);
    W.quota.set('copilot-cli', { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null });
  });

  it('reroutes an Auto helper when its current CLI is cooling down and preserves difficulty + taskProfile', async () => {
    W.cooling.add('codex-cli');
    const committed: unknown[] = [];
    const result = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
      orchestratorCli: 'claude-code',
      beforeCommit: async (next) => {
        committed.push(next);
        return { ok: true };
      },
    });
    expect(result).toMatchObject({
      action: 'rerouted',
      provider: 'claude-code',
      model: 'opus',
      effort: 'high',
      cliChanged: true,
      routing: {
        mode: 'auto',
        reason: 'rerouted_on_wake',
        taskProfile: 'implementation',
        requested: { provider: 'auto', difficulty: 'hard' },
        resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
        skipped: { 'codex-cli': 'cooling_down' },
      },
      decision: {
        reason: 'rerouted_on_wake',
        taskProfile: 'implementation',
      },
    });
    expect(committed).toHaveLength(1);
    if (result.action === 'rerouted' && result.decision) {
      settleAutoDecision(result.decision.decisionId, 'started');
    }
  });

  it('reroutes an Auto helper when its current CLI exceeds reset-aware budget reserve', async () => {
    W.budget = { version: 1, enabled: true, reserves: { 'claude-code': 10, 'codex-cli': 20 } };
    W.quota.set('codex-cli', {
      ...healthyQuota,
      weekly: { usedPercent: 85, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    W.quota.set('claude-code', {
      ...healthyQuota,
      weekly: { usedPercent: 25, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    const result = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(result).toMatchObject({
      action: 'rerouted',
      provider: 'claude-code',
      cliChanged: true,
      routing: {
        reason: 'rerouted_on_wake',
        skipped: { 'codex-cli': 'auto_reserve' },
      },
    });
  });

  it('never reroutes non-auto helpers (explicit, preset, or unrouted) and performs zero probes', async () => {
    const readAuto = vi.fn(async () => autoOn);
    const getLoad = vi.fn(async () => ({}));
    W.cooling.add('codex-cli');
    for (const helper of [
      baseHelper({ routing: undefined }),
      baseHelper({ routing: { ...baseHelper().routing!, mode: 'explicit', reason: 'explicit_request' } }),
      baseHelper({ routing: { ...baseHelper().routing!, mode: 'preset', reason: 'preset_on_cli' } }),
    ]) {
      const result = await evaluateAutoHelperWake({
        helper,
        projectPath: '/p',
        readAuto,
        getLoad,
        withLock: (fn) => fn(),
      });
      expect(result).toEqual({ action: 'skip' });
    }
    expect(readAuto).not.toHaveBeenCalled();
    expect(getLoad).not.toHaveBeenCalled();
  });

  it('stays without leaking a reservation when policy keeps the same CLI, model, and effort', async () => {
    W.quota.set('codex-cli', { ...healthyQuota, weekly: { usedPercent: 10, resetsAt: healthyQuota.weekly.resetsAt } });
    W.quota.set('claude-code', { ...healthyQuota, weekly: { usedPercent: 60, resetsAt: healthyQuota.weekly.resetsAt } });
    const beforeCommit = vi.fn(async () => ({ ok: true as const }));
    const result = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
      beforeCommit,
    });
    expect(result).toEqual({ action: 'stay' });
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({});
  });

  it('falls back cleanly without throwing or leaking reservations on routing refusal, off, or error', async () => {
    // 1. Auto turned off
    const offRes = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOff,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(offRes).toMatchObject({ action: 'fallback', reason: 'auto_off' });

    // 2. All providers cooling down -> no_candidate
    W.cooling.add('claude-code');
    W.cooling.add('codex-cli');
    W.cooling.add('copilot-cli');
    const noneRes = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(noneRes).toMatchObject({ action: 'fallback', reason: 'no_candidate' });

    // 3. beforeCommit refusal releases reservation
    W.cooling.delete('claude-code');
    const commitFail = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
      beforeCommit: async () => ({ ok: false, reason: 'execution_policy_incompatible', detail: 'Codex sandbox' }),
    });
    expect(commitFail).toMatchObject({ action: 'fallback', reason: 'execution_policy_incompatible' });
    expect(reservedLoad({ live: new Set(), notRunning: new Set() })).toEqual({});

    // 4. Unexpected error in readAuto
    const errRes = await evaluateAutoHelperWake({
      helper: baseHelper(),
      projectPath: '/p',
      readAuto: async () => { throw new Error('settings exploded'); },
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(errRes).toMatchObject({ action: 'fallback', reason: 'routing_error', detail: 'settings exploded' });
  });

  it('handles legacy or partial Auto routing objects without throwing before fallback', async () => {
    // Missing both requested and resolved -> falls back cleanly with missing_difficulty.
    const partialNoFields = await evaluateAutoHelperWake({
      helper: baseHelper({ routing: { mode: 'auto' } as never }),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(partialNoFields).toMatchObject({ action: 'fallback', reason: 'missing_difficulty' });

    // Missing resolved (only requested.difficulty present) and no orchestrator -> still succeeds without throwing.
    W.cooling.add('codex-cli');
    const partialNoResolved = await evaluateAutoHelperWake({
      helper: baseHelper({
        orchestrator: undefined,
        routing: { mode: 'auto', requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' } } as never,
      }),
      projectPath: '/p',
      readAuto: async () => autoOn,
      getLoad: async () => ({}),
      withLock: (fn) => fn(),
    });
    expect(partialNoResolved).toMatchObject({
      action: 'rerouted',
      provider: 'claude-code',
      cliChanged: true,
      routing: { reason: 'rerouted_on_wake' },
    });
    if (partialNoResolved.action === 'rerouted' && partialNoResolved.decision) {
      settleAutoDecision(partialNoResolved.decision.decisionId, 'started');
    }
  });
});
