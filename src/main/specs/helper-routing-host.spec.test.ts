import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { HelperAutoRule } from '../../shared/helper-auto-rules';
import type { AutoLevel, PresetCell, PresetProvider } from '../../shared/helper-routing';
import { decideAutoProvider, type AutoPolicyInput } from '../services/helper-auto-policy';
import { computePacingAssessment, type PacingAssessmentInput } from '../services/helper-quota-pacing';
import { planHelperStart } from '../services/helper-start-plan';
import type { StartPlanRequest } from '../services/helper-start-request';
import { checkHelperEffort, checkHelperModel } from '../services/model-check';
import { getPresets } from '../services/orchestration-settings';

vi.mock('../services/dispatcher/dispatcher-paths', () => ({}));
vi.mock('../services/helper-auto-options', () => ({}));
vi.mock('../services/helper-decision-record', () => ({}));
vi.mock('../services/helper-routing-settings', () => ({}));
vi.mock('../services/model-check', () => ({ checkHelperEffort: vi.fn(), checkHelperModel: vi.fn() }));
vi.mock('../services/orchestration-settings', () => ({ getPresets: vi.fn() }));

interface Fixture<Input, Expected> {
  scenario: string;
  inputs: Input;
  expected: Expected;
}

interface CatalogModel {
  model: string;
  efforts: string[];
}

interface RequestInput {
  request: Omit<StartPlanRequest, 'projectPath'>;
  saved: (PresetCell & { provider: PresetProvider; level: AutoLevel }) | null;
  catalog: CatalogModel[];
  priorCatalog: CatalogModel[] | null;
}

interface DecisionExpected {
  provider: string | null;
  key?: string | null;
  reason: string | null;
  ruleId?: string | null;
  unmeasuredKeys?: string[];
  excluded?: Record<string, string>;
  blockingWindow?: string;
  ceilingBp?: number;
  demotedNoSteerableHeadroom?: boolean;
}

interface RuleDeletionInput {
  nowMs: number;
  initialRevision: number;
  requestRevision: string;
  deleteId: string;
  singleLine: boolean;
  rules: HelperAutoRule[];
}

interface RuleDeletionExpected {
  ok: boolean;
  errorCode: string | null;
  revision: string;
  revisionNumber: number;
  remainingIds: string[];
  remainingStatuses: string[];
  diskChanged: boolean;
  requiresReapproval: boolean;
}

const presets = JSON.parse(readFileSync('specs/fixtures/helper-presets-and-auto-rules.json', 'utf8')) as {
  requests: Fixture<RequestInput, { code: string } | {
    provider: string; model: string | null; effort: string | null;
    mode: string; modelSource: string; reason: string; fallback: string;
  }>[];
  scheduledSelection: Fixture<AutoPolicyInput, DecisionExpected>[];
  ruleDeletion: Fixture<RuleDeletionInput, RuleDeletionExpected>[];
};
const quota = JSON.parse(readFileSync('specs/fixtures/smart-routing-and-quota-pacing.json', 'utf8')) as {
  selection: Fixture<AutoPolicyInput, DecisionExpected>[];
  budgetSelection: Fixture<AutoPolicyInput, DecisionExpected>[];
  pacing: Fixture<PacingAssessmentInput, Partial<NonNullable<ReturnType<typeof computePacingAssessment>>> | null>[];
};

function expectNamedScenarios(file: string, cases: { scenario: string }[]) {
  const titles = new Set(Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title));
  for (const { scenario } of cases) expect(titles.has(scenario), scenario).toBe(true);
}

it('binds the host’s named fixtures to the four behavior specs', () => {
  expectNamedScenarios('specs/helper-presets-and-requests.feature', presets.requests);
  expectNamedScenarios('specs/helper-auto-rules.feature', [...presets.scheduledSelection, ...presets.ruleDeletion]);
  expectNamedScenarios('specs/smart-routing-selection.feature', quota.selection);
  expectNamedScenarios('specs/quota-pacing-and-reserves.feature', [...quota.budgetSelection, ...quota.pacing]);
});

function useCatalog(catalog: CatalogModel[]) {
  vi.mocked(checkHelperModel).mockImplementation(async (_provider, model) =>
    catalog.some(entry => entry.model === model) ? { ok: true } : { ok: false, message: `${model} is unavailable` });
  vi.mocked(checkHelperEffort).mockImplementation(async (_provider, model, effort) =>
    catalog.some(entry => entry.model === model && entry.efforts.includes(effort))
      ? { ok: true } : { ok: false, message: `${effort} is unavailable for ${model}` });
}

it.each(presets.requests)('$scenario', async ({ inputs, expected }) => {
  const { request, priorCatalog, saved, catalog } = inputs;
  const configured = saved ? { [saved.provider]: { [saved.level]: { model: saved.model, effort: saved.effort } } } : {};
  const savedBeforePlanning = structuredClone(configured);
  vi.mocked(getPresets).mockReturnValue(configured);
  const start = { ...request, projectPath: '/fixture-project' };

  // The approval path plans again using the original request and current catalog.
  if (priorCatalog) {
    useCatalog(priorCatalog);
    expect(await planHelperStart(start)).toMatchObject({
      ok: true, plan: { model: saved?.model, effort: saved?.effort },
    });
  }
  useCatalog(catalog);
  const result = await planHelperStart(start);
  if ('code' in expected) {
    expect(result).toMatchObject({ ok: false, code: expected.code, userReason: expect.stringContaining('no hard preset') });
  } else {
    const { mode, modelSource, reason, fallback, ...resolved } = expected;
    expect(result).toMatchObject({
      ok: true, plan: { routing: { mode, source: { model: modelSource }, reason, fallback, resolved } },
    });
  }
  expect(configured).toEqual(savedBeforePlanning);
});

it.each([...presets.scheduledSelection, ...quota.selection, ...quota.budgetSelection])('$scenario (%#)', ({ inputs, expected }) => {
  const result = decideAutoProvider(inputs);
  expect(result.ok ? result.provider : null).toBe(expected.provider);
  if (expected.key !== undefined) expect(result.ok ? result.key : null).toBe(expected.key);
  expect(result.ok ? result.reason : null).toBe(expected.reason);
  if (expected.ruleId !== undefined) expect(result.ok ? result.appliedRule?.id ?? null : null).toBe(expected.ruleId);
  if (expected.unmeasuredKeys) {
    expect(result.evaluations.filter(entry => !entry.excluded && entry.score.basis === 'unmeasured').map(entry => entry.key))
      .toEqual(expected.unmeasuredKeys);
  }
  if (expected.excluded) {
    expect(Object.fromEntries(result.evaluations.flatMap(entry => entry.excluded ? [[entry.key, entry.excluded]] : [])))
      .toEqual(expected.excluded);
  }
  if (expected.blockingWindow) expect(result.evaluations[0].blockingWindow).toBe(expected.blockingWindow);
  if (expected.ceilingBp) {
    expect(result.evaluations.find(entry => entry.provider === (expected.provider ?? inputs.candidates[0].provider))?.budget?.ceilingBp)
      .toBe(expected.ceilingBp);
  }
  if (expected.demotedNoSteerableHeadroom !== undefined) {
    const targetEval = result.evaluations.find(entry => entry.key === (expected.key ?? inputs.candidates[0].key));
    expect(Boolean(targetEval?.burnPacing?.demotedNoSteerableHeadroom)).toBe(expected.demotedNoSteerableHeadroom);
    if (!expected.demotedNoSteerableHeadroom) {
      expect(targetEval?.burnPacing?.steerableHeadroomBp).toBeGreaterThan(0);
    }
  }
});

it.each(quota.pacing)('$scenario (%#)', ({ inputs, expected }) => {
  const assessment = computePacingAssessment(inputs);
  if (expected === null) expect(assessment).toBeUndefined();
  else expect(assessment).toMatchObject(expected);
});

describe('helper Auto rule deletion after approval', () => {
  const mcpEnv = { userData: '' };
  type ToolResult = { isError?: boolean; content: Array<{ text?: string }> };
  type ListedRule = { id: string; status?: string };
  let harness: {
    agentRegistry: typeof import('../services/agent-registry').agentRegistry;
    listGrantRequests: typeof import('../services/grant-requests').listGrantRequests;
    takeGrantRequest: typeof import('../services/grant-requests').takeGrantRequest;
    resetGrantRequests: typeof import('../services/grant-requests')._resetGrantRequestsForTesting;
    resetHelperRouting: typeof import('../services/helper-routing')._resetHelperRoutingForTesting;
    settleHelperRouting: typeof import('../services/helper-routing')._settleHelperRoutingForTesting;
    invalidateProviderAvailabilityDisplay: typeof import('../services/provider-availability-display').invalidateProviderAvailabilityDisplay;
    resetAllSettingsStoresForTests: typeof import('../services/settings-store').resetAllSettingsStoresForTests;
    setDispatcherAgent: typeof import('../services/clubhouse-mcp/dispatcher-gate').setDispatcherAgent;
    resetDispatcherGate: typeof import('../services/clubhouse-mcp/dispatcher-gate')._resetDispatcherGateForTesting;
    callTool: typeof import('../services/clubhouse-mcp/tool-registry').callTool;
    resetToolRegistry: typeof import('../services/clubhouse-mcp/tool-registry')._resetForTesting;
    registerHelperPresetTools: typeof import('../services/clubhouse-mcp/tools/helper-preset-tools').registerHelperPresetTools;
  };

  const parseBody = (result: ToolResult) => JSON.parse(result.content[0].text ?? '{}') as {
    ok?: boolean;
    code?: string;
    revision?: string;
    rules?: ListedRule[];
  };
  const settingsFile = () => join(mcpEnv.userData, 'orchestration-settings.json');

  beforeAll(async () => {
    vi.resetModules();
    vi.doUnmock('../services/dispatcher/dispatcher-paths');
    vi.doUnmock('../services/helper-auto-options');
    vi.doUnmock('../services/helper-decision-record');
    vi.doUnmock('../services/helper-routing-settings');
    vi.doUnmock('../services/model-check');
    vi.doUnmock('../services/orchestration-settings');

    vi.doMock('electron', async () => {
      const actual = await vi.importActual<typeof import('../../__mocks__/electron')>('../../__mocks__/electron');
      return { ...actual, app: { ...actual.app, getPath: () => mcpEnv.userData } };
    });
    vi.doMock('../services/clubhouse-mcp/mcp-call-gate', async (original) => ({
      ...await original<typeof import('../services/clubhouse-mcp/mcp-call-gate')>(),
      mcpCallAccess: () => 'open',
    }));
    vi.doMock('../services/dispatcher/dispatcher-settings', async (original) => ({
      ...await original<typeof import('../services/dispatcher/dispatcher-settings')>(),
      isDispatcherEnabled: () => true,
    }));
    vi.doMock('../services/agent-config', () => ({
      getDurableConfig: vi.fn(async () => ({ name: 'Dispatcher' })),
    }));
    vi.doMock('../services/log-service', () => ({ appLog: vi.fn() }));
    vi.doMock('../telemetry/feature-events', () => ({ helperPresetsChanged: vi.fn() }));
    vi.doMock('../services/grant-telemetry', async (original) => ({
      ...await original<typeof import('../services/grant-telemetry')>(),
      recordGrantDecision: vi.fn(),
      recordGrantRequest: vi.fn(),
    }));
    vi.doMock('../services/helper-model-catalog', async (original) => ({
      ...await original<typeof import('../services/helper-model-catalog')>(),
      observeHelperModelCatalog: vi.fn(async () => undefined),
    }));
    vi.doMock('../services/provider-quota', () => ({
      peekQuotaCalibrationPlan: () => ({ plan: 'pro' }),
      readProviderQuota: async () => ({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }),
      peekProviderQuota: () => ({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }),
      forceProviderQuota: async () => ({
        quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
        outcome: 'ok',
      }),
    }));
    vi.doMock('../orchestrators', () => {
      const lists: Record<string, { source: 'live'; fetchedAt: number; models: Array<{ id: string; label: string; efforts?: string[] }> }> = {
        'claude-code': { source: 'live', fetchedAt: 1_700_000_000_000, models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'] }] },
        'codex-cli': { source: 'live', fetchedAt: 1_700_000_000_000, models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'] }] },
        'antigravity-cli': { source: 'live', fetchedAt: 1_700_000_000_000, models: [{ id: 'default', label: 'Default', efforts: ['low', 'medium', 'high'] }] },
      };
      const providers = Object.entries(lists).map(([id, list]) => ({
        id,
        checkAvailability: async () => ({ available: true }),
        getCapabilities: () => ({ headless: true }),
        listModels: async () => list,
        acceptsModel: (model: string, modelList: { models: Array<{ id: string }> }) =>
          model === 'default' || modelList.models.some((entry) => entry.id === model),
      }));
      return {
        getProvider: (id: string) => providers.find((provider) => provider.id === id),
        getAllProviders: () => providers,
      };
    });

    const [
      agentRegistryMod,
      grantRequestsMod,
      helperRoutingMod,
      availabilityMod,
      settingsStoreMod,
      dispatcherGateMod,
      toolRegistryMod,
      helperPresetToolsMod,
    ] = await Promise.all([
      import('../services/agent-registry'),
      import('../services/grant-requests'),
      import('../services/helper-routing'),
      import('../services/provider-availability-display'),
      import('../services/settings-store'),
      import('../services/clubhouse-mcp/dispatcher-gate'),
      import('../services/clubhouse-mcp/tool-registry'),
      import('../services/clubhouse-mcp/tools/helper-preset-tools'),
    ]);

    harness = {
      agentRegistry: agentRegistryMod.agentRegistry,
      listGrantRequests: grantRequestsMod.listGrantRequests,
      takeGrantRequest: grantRequestsMod.takeGrantRequest,
      resetGrantRequests: grantRequestsMod._resetGrantRequestsForTesting,
      resetHelperRouting: helperRoutingMod._resetHelperRoutingForTesting,
      settleHelperRouting: helperRoutingMod._settleHelperRoutingForTesting,
      invalidateProviderAvailabilityDisplay: availabilityMod.invalidateProviderAvailabilityDisplay,
      resetAllSettingsStoresForTests: settingsStoreMod.resetAllSettingsStoresForTests,
      setDispatcherAgent: dispatcherGateMod.setDispatcherAgent,
      resetDispatcherGate: dispatcherGateMod._resetDispatcherGateForTesting,
      callTool: toolRegistryMod.callTool,
      resetToolRegistry: toolRegistryMod._resetForTesting,
      registerHelperPresetTools: helperPresetToolsMod.registerHelperPresetTools,
    };
  });

  beforeEach(() => {
    mcpEnv.userData = mkdtempSync(join(tmpdir(), 'clubhouse-helper-routing-spec-'));
    harness.resetAllSettingsStoresForTests();
    harness.resetHelperRouting();
    harness.invalidateProviderAvailabilityDisplay();
    harness.resetToolRegistry();
    harness.resetDispatcherGate();
    harness.resetGrantRequests();
    for (const id of [...harness.agentRegistry.getAllRegistrations().keys()]) harness.agentRegistry.untrack(id);
    harness.agentRegistry.register('dispatcher', { projectPath: '/workspace/dispatcher', orchestrator: 'claude-code', runtime: 'chat' });
    harness.agentRegistry.register('plain', { projectPath: '/workspace/plain', orchestrator: 'claude-code', runtime: 'chat' });
    harness.setDispatcherAgent('dispatcher', true);
    harness.registerHelperPresetTools();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.settleHelperRouting();
    harness.resetAllSettingsStoresForTests();
    harness.resetHelperRouting();
    harness.resetGrantRequests();
    harness.resetDispatcherGate();
    harness.resetToolRegistry();
    for (const id of [...harness.agentRegistry.getAllRegistrations().keys()]) harness.agentRegistry.untrack(id);
    if (mcpEnv.userData) {
      removeTestTempDirSync(mcpEnv.userData);
      mcpEnv.userData = '';
    }
  });

  afterAll(() => {
    vi.doUnmock('electron');
    vi.doUnmock('../services/clubhouse-mcp/mcp-call-gate');
    vi.doUnmock('../services/dispatcher/dispatcher-settings');
    vi.doUnmock('../services/agent-config');
    vi.doUnmock('../services/log-service');
    vi.doUnmock('../telemetry/feature-events');
    vi.doUnmock('../services/grant-telemetry');
    vi.doUnmock('../services/helper-model-catalog');
    vi.doUnmock('../services/provider-quota');
    vi.doUnmock('../orchestrators');
  });

  it.each(presets.ruleDeletion)('$scenario', async ({ inputs, expected }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(inputs.nowMs);

    const rawRules = inputs.rules.map((rule) => JSON.stringify(rule));
    const serializedRules = inputs.singleLine
      ? `[${rawRules.join(', ')}]`
      : `[\n    ${rawRules.join(',\n    ')}\n  ]`;
    const initial = [
      '{',
      '  "globalHelperCap": 20,',
      `  "helperAutoRules": ${serializedRules},`,
      `  "helperPresetsRevision": ${inputs.initialRevision}`,
      '}',
      '',
    ].join('\n');
    writeFileSync(settingsFile(), initial, 'utf8');
    harness.resetAllSettingsStoresForTests();

    const deleteArgs = {
      revision: inputs.requestRevision,
      autoRule: { operation: 'delete', id: inputs.deleteId },
    };
    const asked = await harness.callTool('dispatcher', 'set_helper_presets', deleteArgs);
    expect(asked.isError).toBe(true);
    expect(asked.content[0].text).toContain('needs the user\'s approval');
    expect(existsSync(settingsFile())).toBe(true);
    expect(readFileSync(settingsFile(), 'utf8')).toBe(initial);

    const pending = harness.listGrantRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      kind: 'call',
      agentId: 'dispatcher',
      toolName: 'set_helper_presets',
      actions: ['settings.app.write'],
      where: 'the app',
    });
    harness.takeGrantRequest(pending[0].requestId, true);

    const result = await harness.callTool('dispatcher', 'set_helper_presets', deleteArgs);
    const body = parseBody(result);
    if (expected.ok) {
      expect(result.isError).toBeFalsy();
      expect(body).toMatchObject({ ok: true, revision: expected.revision });
    } else {
      expect(result.isError).toBe(true);
      expect(body).toMatchObject({ ok: false, code: expected.errorCode, revision: expected.revision });
    }
    expect(body.rules?.map((rule) => rule.id)).toEqual(expected.remainingIds);

    const afterDisk = readFileSync(settingsFile(), 'utf8');
    const parsedDisk = JSON.parse(afterDisk) as {
      helperPresetsRevision: number;
      helperAutoRules: HelperAutoRule[];
    };
    expect(parsedDisk.helperPresetsRevision).toBe(expected.revisionNumber);
    expect(parsedDisk.helperAutoRules.map((rule) => rule.id)).toEqual(expected.remainingIds);
    if (expected.diskChanged) {
      expect(afterDisk).not.toBe(initial);
      expect(afterDisk).not.toContain(inputs.deleteId);
      const keptRaw = inputs.rules
        .filter((rule) => expected.remainingIds.includes(rule.id))
        .map((rule) => JSON.stringify(rule))
        .join(', ');
      expect(afterDisk).toContain(`"helperAutoRules": [${keptRaw}]`);
    } else {
      expect(afterDisk).toBe(initial);
    }

    // Cold reload verifies the file on disk parses cleanly across restart.
    harness.resetAllSettingsStoresForTests();
    const coldRead = parseBody(await harness.callTool('plain', 'read_helper_auto_rules', {}));
    expect(coldRead.revision).toBe(expected.revision);
    expect(coldRead.rules?.map((rule) => rule.id)).toEqual(expected.remainingIds);
    expect(coldRead.rules?.map((rule) => rule.status)).toEqual(expected.remainingStatuses);

    if (expected.requiresReapproval) {
      const replay = await harness.callTool('dispatcher', 'set_helper_presets', deleteArgs);
      expect(replay.isError).toBe(true);
      expect(replay.content[0].text).toContain('needs the user\'s approval');
    }
  });
});
