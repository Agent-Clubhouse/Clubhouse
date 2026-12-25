import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAutoBudgetPolicy, type AutoBudgetPolicy, type AutoBudgetSetting } from '../../shared/helper-auto-budget';
import type { HelperAutoRule } from '../../shared/helper-auto-rules';
import { BUILTIN_PRESETS, type HelperRoutingSettings, type HelperRoutingUpdate, type SavedPresets } from '../../shared/helper-routing';

const W = vi.hoisted(() => ({
  saved: {} as SavedPresets,
  revision: 0,
  appAuto: false,
  copilotAuto: true,
  budget: undefined as AutoBudgetSetting | undefined,
  rules: [] as HelperAutoRule[],
  projects: new Map<string, Record<string, unknown>>(),
  audit: [] as Array<Record<string, unknown>>,
  telemetry: [] as unknown[][],
  cellChecks: new Map<string, { state: 'valid' | 'unverified' | 'stale'; staleReason?: 'model_unavailable' | 'effort_unavailable'; message?: string }>(),
}));

const mocks = vi.hoisted(() => ({
  emitChanged: vi.fn(),
  readHelperRouting: vi.fn(),
  stageAutoBudgetRestriction: vi.fn(),
  saveAutoBudgetPolicy: vi.fn(),
  savePresets: vi.fn(),
  saveAutoHelpers: vi.fn(),
  saveCopilotAuto: vi.fn(),
  saveHelperAutoRules: vi.fn(),
  bumpPresetsRevision: vi.fn(),
  appLog: vi.fn(),
}));

vi.mock('./log-service', () => ({ appLog: mocks.appLog }));

vi.mock('../telemetry/feature-events', () => ({
  helperPresetsChanged: (...args: unknown[]) => { W.telemetry.push(args); },
}));

vi.mock('./settings-audit', () => ({
  appendSettingsAudit: vi.fn(async (row: Record<string, unknown>) => {
    W.audit.push(row);
    return true;
  }),
}));

vi.mock('./helper-routing-cells', async (importOriginal) => {
  const original = await importOriginal<typeof import('./helper-routing-cells')>();
  return {
    ...original,
    checkCell: vi.fn(async (provider: string, cell: { model: string; effort: string | null }) => {
      const key = `${provider}:${cell.model}:${cell.effort ?? 'null'}`;
      return W.cellChecks.get(key) ?? { state: 'valid' as const };
    }),
  };
});

vi.mock('./helper-routing-settings', async (importOriginal) => {
  const original = await importOriginal<typeof import('./helper-routing-settings')>();
  return {
    ...original,
    emitChanged: mocks.emitChanged,
    readHelperRouting: mocks.readHelperRouting,
  };
});

vi.mock('./orchestration-settings', () => ({
  getPresets: () => W.saved,
  getPresetsRevision: () => W.revision,
  savePresets: mocks.savePresets,
  getAutoHelpers: () => W.appAuto,
  saveAutoHelpers: mocks.saveAutoHelpers,
  getCopilotAuto: () => W.copilotAuto,
  saveCopilotAuto: mocks.saveCopilotAuto,
  getAutoBudgetSetting: () => W.budget,
  saveAutoBudgetPolicy: mocks.saveAutoBudgetPolicy,
  stageAutoBudgetRestriction: mocks.stageAutoBudgetRestriction,
  getHelperAutoRules: () => W.rules.map((r) => ({ ...r })),
  saveHelperAutoRules: mocks.saveHelperAutoRules,
  bumpPresetsRevision: mocks.bumpPresetsRevision,
}));

vi.mock('./agent-settings-service', () => ({
  updateProjectAgentDefaults: vi.fn(async (projectPath: string, update: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
    const prev = W.projects.get(projectPath) ?? {};
    const next = update(prev);
    if (next) {
      const changed = prev.helperAuto !== next.helperAuto;
      W.projects.set(projectPath, next);
      if (changed) noteRoutingPolicyChanged();
    }
    return next;
  }),
}));

import { noteRoutingPolicyChanged } from './helper-routing-changes';
import {
  HelperRoutingError,
  _settleHelperRoutingForTesting,
  resetHelperRoutingWritesForTesting,
  updateHelperPresets,
} from './helper-routing-writes';

const PROJECT = '/workspace/project-a';
const rev = () => `r${W.revision}.0`;

function fakeRoutingSnapshot(scope?: { projectPath?: string }): HelperRoutingSettings {
  return {
    revision: rev(),
    serverTime: '2026-12-25T00:00:00.000Z',
    labels: {} as HelperRoutingSettings['labels'],
    providers: {},
    auto: { effective: W.appAuto, source: W.appAuto ? 'app' : 'default', scopes: { app: { value: W.appAuto, editable: true } } },
    copilotAuto: W.copilotAuto,
    autoRules: { rules: W.rules, editable: !scope?.projectPath },
    autoBudget: { policy: W.budget && W.budget !== 'invalid' ? W.budget : null, invalid: W.budget === 'invalid', editable: !scope?.projectPath },
  };
}

async function expectRoutingError(promise: Promise<unknown>): Promise<HelperRoutingError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HelperRoutingError);
    return err as HelperRoutingError;
  }
  throw new Error('Expected HelperRoutingError to be thrown');
}

function makeBudget(overrides: Partial<AutoBudgetPolicy> = {}): AutoBudgetPolicy {
  return {
    ...defaultAutoBudgetPolicy(),
    ...overrides,
    reserves: {
      ...defaultAutoBudgetPolicy().reserves,
      ...overrides.reserves,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHelperRoutingWritesForTesting();
  W.saved = {};
  W.revision = 0;
  W.appAuto = false;
  W.copilotAuto = true;
  W.budget = undefined;
  W.rules = [];
  W.projects.clear();
  W.audit = [];
  W.telemetry = [];
  W.cellChecks.clear();

  mocks.stageAutoBudgetRestriction.mockImplementation(() => vi.fn());
  mocks.savePresets.mockImplementation(async (presets: SavedPresets) => {
    W.saved = structuredClone(presets);
    W.revision++;
  });
  mocks.saveAutoHelpers.mockImplementation(async (on: boolean) => {
    W.appAuto = on;
    W.revision++;
  });
  mocks.saveCopilotAuto.mockImplementation(async (on: boolean) => {
    W.copilotAuto = on;
    W.revision++;
  });
  mocks.saveAutoBudgetPolicy.mockImplementation(async (policy: AutoBudgetPolicy) => {
    W.budget = structuredClone(policy);
    W.revision++;
  });
  mocks.saveHelperAutoRules.mockImplementation(async (rules: HelperAutoRule[]) => {
    W.rules = structuredClone(rules);
    W.revision++;
  });
  mocks.bumpPresetsRevision.mockImplementation(async () => {
    W.revision++;
  });
  mocks.readHelperRouting.mockImplementation(async (opts?: { projectPath?: string }) => fakeRoutingSnapshot(opts));
});

afterEach(async () => {
  await _settleHelperRoutingForTesting();
});

describe('updateHelperPresets: validation & fail-closed rejections', () => {
  const validCell = { provider: 'codex-cli' as const, difficulty: 'easy' as const, model: 'gpt-6.1-terra', effort: 'low' as const };
  const validRuleCreate = {
    operation: 'create' as const,
    provider: 'codex-cli' as const,
    startMs: 1_000,
    endMs: 2_000,
    zone: 'UTC',
  };

  it.each([
    ['missing revision', { cells: [validCell] }],
    ['malformed revision', { revision: 'bad', cells: [validCell] }],
    ['empty update', { revision: 'r0.0' }],
    ['non-boolean copilotAuto', { revision: 'r0.0', copilotAuto: 'yes' }],
    ['invalid autoBudgetPolicy', { revision: 'r0.0', autoBudgetPolicy: { version: 2, enabled: true, reserves: {} } }],
    ['invalid autoRule', { revision: 'r0.0', autoRule: { operation: 'create', provider: 'codex-cli', startMs: 2000, endMs: 1000, zone: 'UTC' } }],
    ['cell with unknown provider', { revision: 'r0.0', cells: [{ ...validCell, provider: 'unknown-cli' }] }],
    ['cell with invalid difficulty', { revision: 'r0.0', cells: [{ ...validCell, difficulty: 'extreme' }] }],
    ['cell with invalid model id', { revision: 'r0.0', cells: [{ ...validCell, model: '-bad-flag' }] }],
    ['cell leaving model to CLI (default)', { revision: 'r0.0', cells: [{ ...validCell, model: 'default', effort: null }] }],
    ['cell leaving model to CLI (copilot auto)', { revision: 'r0.0', cells: [{ provider: 'copilot-cli', difficulty: 'easy', model: 'auto', effort: null }] }],
    ['cell with invalid effort', { revision: 'r0.0', cells: [{ ...validCell, effort: 'bad effort' }] }],
    ['reset with unknown provider', { revision: 'r0.0', reset: { provider: 'unknown-cli' } }],
    ['reset with invalid difficulty', { revision: 'r0.0', reset: { provider: 'codex-cli', difficulty: 'extreme' } }],
    ['reset with difficulty but no provider', { revision: 'r0.0', reset: { difficulty: 'easy' } }],
    ['app-wide auto set to non-boolean', { revision: 'r0.0', auto: 'off' }],
  ])('refuses %s with audit and failed telemetry without persisting', async (_label, payload) => {
    const err = await expectRoutingError(updateHelperPresets(payload as HelperRoutingUpdate, { surface: 'ui' }));
    expect(err.code).toBe('invalid_helper_routing');
    expect(W.revision).toBe(0);
    expect(W.audit).toEqual([{ surface: 'ui', scope: 'app', key: 'helper_presets', outcome: 'refused', code: 'invalid_helper_routing' }]);
    expect(W.telemetry).toHaveLength(1);
    expect(W.telemetry[0][1]).toBe('ui');
    expect(W.telemetry[0][2]).toBe(false);
    expect(mocks.emitChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['cells alongside auto: off', { auto: 'off', cells: [validCell] }],
    ['reset alongside auto: off', { auto: 'off', reset: {} }],
    ['copilotAuto alongside auto: off', { auto: 'off', copilotAuto: false }],
    ['autoBudgetPolicy alongside auto: off', { auto: 'off', autoBudgetPolicy: makeBudget() }],
    ['autoRule alongside auto: off', { auto: 'off', autoRule: validRuleCreate }],
    ['project auto set to boolean true', { auto: true }],
    ['project auto set to boolean false', { auto: false }],
  ])('refuses project-scoped %s', async (_label, fields) => {
    const err = await expectRoutingError(
      updateHelperPresets({ revision: rev(), ...fields } as HelperRoutingUpdate, { surface: 'mobile', projectPath: PROJECT }),
    );
    expect(err.code).toBe('invalid_helper_routing');
    expect(W.projects.size).toBe(0);
    expect(W.revision).toBe(0);
    expect(W.audit).toEqual([{ surface: 'mobile', scope: 'app', key: 'helper_presets', outcome: 'refused', code: 'invalid_helper_routing' }]);
  });

  it('rethrows unexpected non-HelperRoutingError exceptions from shape validation without recording a refusal audit', async () => {
    let autoReads = 0;
    const throwingUpdate = {
      revision: rev(),
      get auto(): boolean {
        if (++autoReads >= 2) throw new TypeError('unexpected getter crash');
        return true;
      },
    } as unknown as HelperRoutingUpdate;
    await expect(updateHelperPresets(throwingUpdate, { surface: 'ui' })).rejects.toThrow('unexpected getter crash');
    expect(W.audit).toEqual([]);
    expect(W.telemetry).toEqual([]);
  });

  it('refuses stale cells against live CLI checks and falls back to default message when check omits one', async () => {
    W.cellChecks.set('codex-cli:gone:low', { state: 'stale', staleReason: 'model_unavailable' });
    const err = await expectRoutingError(
      updateHelperPresets({ revision: rev(), cells: [{ ...validCell, model: 'gone' }] }, { surface: 'mcp' }),
    );
    expect(err.code).toBe('model_unavailable');
    expect(err.message).toBe('That choice isn\'t offered.');
    expect(W.saved).toEqual({});
    expect(W.audit).toEqual([{ surface: 'mcp', scope: 'app', key: 'helper_presets', outcome: 'refused', code: 'model_unavailable' }]);
    expect(W.telemetry).toEqual([['set', 'mcp', false]]);
  });
});

describe('updateHelperPresets: revision concurrency & budget restriction staging', () => {
  it('refuses stale revisions with fresh scoped settings', async () => {
    W.revision = 3;
    const appErr = await expectRoutingError(
      updateHelperPresets({ revision: 'r2.0', auto: true }, { surface: 'ui' }),
    );
    expect(appErr.code).toBe('helper_routing_stale');
    expect(appErr.settings?.revision).toBe('r3.0');
    expect(mocks.readHelperRouting).toHaveBeenCalledWith({});

    mocks.readHelperRouting.mockClear();
    const projectErr = await expectRoutingError(
      updateHelperPresets({ revision: 'r2.0', auto: 'off' }, { surface: 'mobile', projectPath: PROJECT }),
    );
    expect(projectErr.code).toBe('helper_routing_stale');
    expect(mocks.readHelperRouting).toHaveBeenCalledWith({ projectPath: PROJECT });
  });

  it('serializes concurrent writes so a second write from the same revision is refused as stale', async () => {
    const startRev = rev();
    const [first, second] = await Promise.allSettled([
      updateHelperPresets({ revision: startRev, auto: true }, { surface: 'ui' }),
      updateHelperPresets({ revision: startRev, copilotAuto: false }, { surface: 'ui' }),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'helper_routing_stale' } });
    expect(W.appAuto).toBe(true);
    expect(W.copilotAuto).toBe(true);
  });

  it('stages autoBudgetPolicy restriction before queue entry only for matching app-wide valid policies, and releases in finally', async () => {
    const release = vi.fn();
    mocks.stageAutoBudgetRestriction.mockReturnValue(release);
    const policy = makeBudget({ reserves: { 'claude-code': 25, 'codex-cli': 15 } });

    // Staged and released on success
    await updateHelperPresets({ revision: rev(), autoBudgetPolicy: policy }, { surface: 'ui' });
    expect(mocks.stageAutoBudgetRestriction).toHaveBeenCalledTimes(1);
    expect(mocks.stageAutoBudgetRestriction).toHaveBeenCalledWith(policy);
    expect(release).toHaveBeenCalledTimes(1);

    // Staged and released even when persistence throws
    mocks.stageAutoBudgetRestriction.mockClear();
    release.mockClear();
    mocks.saveAutoBudgetPolicy.mockRejectedValueOnce(new Error('disk full'));
    await expect(updateHelperPresets({ revision: rev(), autoBudgetPolicy: policy }, { surface: 'ui' })).rejects.toThrow('disk full');
    expect(mocks.stageAutoBudgetRestriction).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);

    // Not staged for project scope, invalid policy, missing policy, or stale revision
    mocks.stageAutoBudgetRestriction.mockClear();
    await expectRoutingError(updateHelperPresets({ revision: rev(), autoBudgetPolicy: policy }, { surface: 'ui', projectPath: PROJECT }));
    await expectRoutingError(updateHelperPresets({ revision: rev(), autoBudgetPolicy: { version: 99 } as never }, { surface: 'ui' }));
    await updateHelperPresets({ revision: rev(), auto: true }, { surface: 'ui' });
    await expectRoutingError(updateHelperPresets({ revision: 'r0.0', autoBudgetPolicy: policy }, { surface: 'ui' }));
    expect(mocks.stageAutoBudgetRestriction).not.toHaveBeenCalled();
  });
});

describe('updateHelperPresets: toggles, project scope, budget audits, and rules', () => {
  it('writes project-scoped auto off and null with project audit rows, preserving unrelated defaults and suppressing extra revision bump', async () => {
    W.projects.set(PROJECT, { keepMe: 'yes' });
    await updateHelperPresets({ revision: rev(), auto: 'off' }, { surface: 'ui', projectPath: PROJECT });
    expect(W.projects.get(PROJECT)).toEqual({ keepMe: 'yes', helperAuto: 'off' });
    expect(W.revision).toBe(1);
    expect(W.audit).toEqual([{ surface: 'ui', scope: 'project', key: 'helper_auto', before: null, after: 'off', outcome: 'ok' }]);
    expect(W.telemetry).toEqual([['toggle', 'ui', true]]);
    expect(mocks.readHelperRouting).toHaveBeenCalledWith({ projectPath: PROJECT });
    expect(mocks.emitChanged).toHaveBeenCalledTimes(1);

    W.audit = [];
    await updateHelperPresets({ revision: rev(), auto: null }, { surface: 'mobile', projectPath: PROJECT });
    expect(W.projects.get(PROJECT)).toEqual({ keepMe: 'yes' });
    expect(W.revision).toBe(2);
    expect(W.audit).toEqual([{ surface: 'mobile', scope: 'project', key: 'helper_auto', before: 'off', after: null, outcome: 'ok' }]);
  });

  it('classifies toggle vs set telemetry actions and audits app-wide auto and copilotAuto transitions', async () => {
    await updateHelperPresets({ revision: rev(), copilotAuto: false }, { surface: 'ui' });
    expect(W.copilotAuto).toBe(false);
    expect(W.audit).toEqual([{ surface: 'ui', scope: 'app', key: 'helper_auto.copilot-cli', before: true, after: false, outcome: 'ok' }]);
    expect(W.telemetry.at(-1)).toEqual(['toggle', 'ui', true]);
    expect(mocks.readHelperRouting).toHaveBeenLastCalledWith({});

    W.audit = [];
    await updateHelperPresets({ revision: rev(), autoBudgetPolicy: makeBudget() }, { surface: 'ui' });
    expect(W.telemetry.at(-1)).toEqual(['toggle', 'ui', true]);

    W.audit = [];
    await updateHelperPresets({ revision: rev(), auto: true }, { surface: 'ui' });
    expect(W.appAuto).toBe(true);
    expect(W.audit).toEqual([{ surface: 'ui', scope: 'app', key: 'helper_auto', before: false, after: true, outcome: 'ok' }]);
    expect(W.telemetry.at(-1)).toEqual(['toggle', 'ui', true]);

    W.audit = [];
    await updateHelperPresets({
      revision: rev(),
      auto: false,
      cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'gpt-6.1-terra', effort: 'low' }],
    }, { surface: 'ui' });
    expect(W.appAuto).toBe(false);
    expect(W.saved).toEqual({ 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: 'low' } } });
    expect(W.audit).toContainEqual({ surface: 'ui', scope: 'app', key: 'helper_auto', before: true, after: false, outcome: 'ok' });
    expect(W.telemetry.at(-1)).toEqual(['set', 'ui', true]);

    await updateHelperPresets({ revision: rev(), copilotAuto: true, reset: {} }, { surface: 'ui' });
    expect(W.copilotAuto).toBe(true);
    expect(W.telemetry.at(-1)).toEqual(['reset_all', 'ui', true]);
  });

  it('audits autoBudgetPolicy transitions from absent, valid prior, and invalid prior states', async () => {
    const first = makeBudget({ enabled: true, reserves: { 'claude-code': 10, 'codex-cli': 15, 'antigravity-cli': 20 } });
    await updateHelperPresets({ revision: rev(), autoBudgetPolicy: first }, { surface: 'ui' });
    expect(W.audit).toEqual([
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.enabled', before: null, after: true, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.claude-code', before: null, after: 10, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.codex-cli', before: null, after: 15, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.antigravity-cli', before: null, after: 20, outcome: 'ok' },
    ]);

    W.audit = [];
    const second = makeBudget({ enabled: false, reserves: { 'claude-code': 30, 'codex-cli': 5, 'antigravity-cli': 0 } });
    await updateHelperPresets({ revision: rev(), autoBudgetPolicy: second }, { surface: 'mobile' });
    expect(W.audit).toEqual([
      { surface: 'mobile', scope: 'app', key: 'helper_auto.budget.enabled', before: true, after: false, outcome: 'ok' },
      { surface: 'mobile', scope: 'app', key: 'helper_auto.budget.claude-code', before: 10, after: 30, outcome: 'ok' },
      { surface: 'mobile', scope: 'app', key: 'helper_auto.budget.codex-cli', before: 15, after: 5, outcome: 'ok' },
      { surface: 'mobile', scope: 'app', key: 'helper_auto.budget.antigravity-cli', before: 20, after: 0, outcome: 'ok' },
    ]);

    W.audit = [];
    W.budget = 'invalid';
    await updateHelperPresets({ revision: rev(), autoBudgetPolicy: first }, { surface: 'ui' });
    expect(W.audit).toEqual([
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.enabled', before: null, after: true, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.claude-code', before: null, after: 10, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.codex-cli', before: null, after: 15, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_auto.budget.antigravity-cli', before: null, after: 20, outcome: 'ok' },
    ]);
  });

  it('creates, updates, deletes auto rules while omitting default priority 0 and refusing missing rule ids', async () => {
    await updateHelperPresets({
      revision: rev(),
      autoRule: { operation: 'create', provider: 'codex-cli', startMs: 1_000, endMs: 2_000, zone: 'UTC', priority: 0 },
    }, { surface: 'ui' });
    expect(W.rules).toHaveLength(1);
    const created = W.rules[0];
    expect(created).not.toHaveProperty('priority');
    expect(W.audit).toEqual([{
      surface: 'ui', scope: 'app', key: 'helper_auto.rules', before: '[]', after: JSON.stringify(W.rules), outcome: 'ok',
    }]);

    await updateHelperPresets({
      revision: rev(),
      autoRule: { operation: 'update', id: created.id, provider: 'claude-code', startMs: 1_500, endMs: 2_500, zone: 'America/Chicago', priority: 10 },
    }, { surface: 'ui' });
    expect(W.rules).toEqual([{
      id: created.id, createdAtMs: created.createdAtMs, provider: 'claude-code', startMs: 1_500, endMs: 2_500, zone: 'America/Chicago', priority: 10,
    }]);

    await expectRoutingError(updateHelperPresets({
      revision: rev(),
      autoRule: { operation: 'update', id: 'missing-id', provider: 'claude-code', startMs: 1_000, endMs: 2_000, zone: 'UTC' },
    }, { surface: 'ui' }));

    await expectRoutingError(updateHelperPresets({
      revision: rev(),
      autoRule: { operation: 'delete', id: 'missing-id' },
    }, { surface: 'ui' }));

    await updateHelperPresets({
      revision: rev(),
      autoRule: { operation: 'delete', id: created.id },
    }, { surface: 'ui' });
    expect(W.rules).toEqual([]);
  });
});

describe('updateHelperPresets: preset cell saves, built-in deduplication, and resets', () => {
  it('handles saving a built-in value when no custom presets exist for that provider without throwing', async () => {
    const builtin = BUILTIN_PRESETS['codex-cli'].easy;
    await updateHelperPresets({
      revision: rev(),
      cells: [{ provider: 'codex-cli', difficulty: 'easy', model: builtin.model, effort: builtin.effort }],
    }, { surface: 'ui' });
    expect(W.saved).toEqual({});
    expect(W.audit).toEqual([]);
    expect(W.telemetry).toEqual([['set', 'ui', true]]);
  });

  it('removes a custom difficulty override when reset to its built-in (pruning empty provider, preserving siblings) and keeps minimum/maximum overrides', async () => {
    const builtin = BUILTIN_PRESETS['codex-cli'].easy;
    // Only custom cell for codex-cli -> resetting to built-in removes the empty provider entry and emits changed.
    W.saved = { 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: null } } };
    await updateHelperPresets({
      revision: rev(),
      cells: [{ provider: 'codex-cli', difficulty: 'easy', model: builtin.model, effort: builtin.effort }],
    }, { surface: 'ui' });
    expect(W.saved).toEqual({});
    expect(mocks.emitChanged).toHaveBeenCalledTimes(1);

    // Sibling cell present -> resetting easy to built-in preserves sibling and keeps minimum override even if matching built-in.
    W.audit = [];
    W.saved = {
      'codex-cli': {
        easy: { model: 'gpt-6.1-terra', effort: null },
        hard: { model: 'gpt-6-luna', effort: 'low' },
      },
    };
    await updateHelperPresets({
      revision: rev(),
      cells: [
        { provider: 'codex-cli', difficulty: 'easy', model: builtin.model, effort: builtin.effort },
        { provider: 'codex-cli', difficulty: 'minimum', model: builtin.model, effort: builtin.effort },
      ],
    }, { surface: 'ui' });
    expect(W.saved).toEqual({
      'codex-cli': {
        hard: { model: 'gpt-6-luna', effort: 'low' },
        minimum: { model: builtin.model, effort: builtin.effort },
      },
    });
    expect(W.audit).toEqual([
      { surface: 'ui', scope: 'app', key: 'helper_presets.codex-cli.minimum', before: null, after: `${builtin.model}/${builtin.effort}`, outcome: 'ok' },
      { surface: 'ui', scope: 'app', key: 'helper_presets.codex-cli.easy', before: 'gpt-6.1-terra/none', after: null, outcome: 'ok' },
    ]);
  });

  it('resets a single cell (deleting empty provider or keeping sibling cells), a whole provider, or all providers with matching telemetry actions', async () => {
    W.saved = {
      'codex-cli': { easy: { model: 'a', effort: null } },
      'claude-code': { easy: { model: 'b', effort: 'low' }, hard: { model: 'c', effort: 'high' } },
    };

    // Single-cell reset when provider has a sibling cell keeps the remaining cell.
    await updateHelperPresets({ revision: rev(), reset: { provider: 'claude-code', difficulty: 'easy' } }, { surface: 'ui' });
    expect(W.saved).toEqual({
      'codex-cli': { easy: { model: 'a', effort: null } },
      'claude-code': { hard: { model: 'c', effort: 'high' } },
    });
    expect(W.telemetry.at(-1)).toEqual(['reset_cell', 'ui', true]);

    // Single-cell reset of a provider's last cell drops the empty provider key.
    await updateHelperPresets({ revision: rev(), reset: { provider: 'codex-cli', difficulty: 'easy' } }, { surface: 'ui' });
    expect(W.saved).toEqual({ 'claude-code': { hard: { model: 'c', effort: 'high' } } });
    expect(W.telemetry.at(-1)).toEqual(['reset_cell', 'ui', true]);

    await updateHelperPresets({ revision: rev(), reset: { provider: 'claude-code' } }, { surface: 'ui' });
    expect(W.saved).toEqual({});
    expect(W.telemetry.at(-1)).toEqual(['reset_provider', 'ui', true]);

    W.saved = { 'codex-cli': { hard: { model: 'd', effort: null } } };
    await updateHelperPresets({ revision: rev(), reset: {} }, { surface: 'ui' });
    expect(W.saved).toEqual({});
    expect(W.telemetry.at(-1)).toEqual(['reset_all', 'ui', true]);
  });
});

describe('routing policy change listener', () => {
  it('bumps revision and emits changed when external routing policy changes, and logs failures cleanly', async () => {
    noteRoutingPolicyChanged();
    await _settleHelperRoutingForTesting();
    expect(W.revision).toBe(1);
    expect(mocks.emitChanged).toHaveBeenCalledTimes(1);

    mocks.bumpPresetsRevision.mockRejectedValueOnce(new Error('disk offline'));
    noteRoutingPolicyChanged();
    await _settleHelperRoutingForTesting();
    expect(mocks.appLog).toHaveBeenCalledWith(
      'core:orchestration',
      'warn',
      'Could not move the helper routing revision',
      { meta: { error: 'Error' } },
    );
  });
});
