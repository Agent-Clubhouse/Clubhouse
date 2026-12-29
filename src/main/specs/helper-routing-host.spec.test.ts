import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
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

const presets = JSON.parse(readFileSync('specs/fixtures/helper-presets-and-auto-rules.json', 'utf8')) as {
  requests: Fixture<RequestInput, { code: string } | {
    provider: string; model: string | null; effort: string | null;
    mode: string; modelSource: string; reason: string; fallback: string;
  }>[];
  scheduledSelection: Fixture<AutoPolicyInput, DecisionExpected>[];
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
  expectNamedScenarios('specs/helper-auto-rules.feature', presets.scheduledSelection);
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
