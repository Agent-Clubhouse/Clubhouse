import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { antigravityAutoQuota, classifyQuota, type QuotaView, type QuotaWindow } from '../helper-routing';
import { isProjectionCurrent, projectQuota, PROJECTION_LOOKBACKS, quotaBars } from '../quota-pace';

interface Fixture<Input, Expected> {
  scenario: string;
  inputs: Input;
  expected: Expected;
}

interface BucketBar {
  group: string;
  usedPercent: number;
  resetsAt: string;
  limitReached: boolean;
}

const fixtures = JSON.parse(readFileSync('specs/fixtures/smart-routing-and-quota-pacing.json', 'utf8')) as {
  schemaVersion: number;
  selection: { scenario: string }[];
  budgetSelection: { scenario: string }[];
  pacing: { scenario: string }[];
  quotaReadings: Fixture<
    { nowMs: number; windows: QuotaWindow[] },
    Omit<QuotaView, 'source' | 'refreshAfterSeconds'>
  >[];
  buckets: Fixture<
    { nowMs: number; provider: string; model: string; windows: QuotaWindow[] },
    { state: string; scopedUsedPercent: number; bars: BucketBar[] }
  >[];
  projections: Fixture<
    { nowMs: number; resetsAtMs: number; staleAtMs: number; lookback: string;
      samples: { atMs: number; usedPercent: number; resetsAtMs: number }[] },
    { outcome: string; newestAt: number; leftPercent: number; current: boolean; currentAfterAging: boolean }
  >[];
};

function expectScenarioTitles(file: string, cases: { scenario: string }[]) {
  const titles = Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
  expect([...new Set(cases.map(({ scenario }) => scenario))].sort()).toEqual(titles.sort());
}

it('binds the named fixtures to the smart routing and quota pacing scenarios', () => {
  expect(fixtures.schemaVersion).toBe(1);
  expectScenarioTitles('specs/smart-routing-selection.feature', [...fixtures.selection, ...fixtures.buckets]);
  expectScenarioTitles('specs/quota-pacing-and-reserves.feature', [...fixtures.budgetSelection, ...fixtures.pacing, ...fixtures.quotaReadings, ...fixtures.projections]);
});

it.each(fixtures.quotaReadings)('$scenario', ({ inputs, expected }) => {
  expect(classifyQuota(inputs.windows, inputs.nowMs)).toEqual(expected);
});

it.each(fixtures.buckets)('$scenario', ({ inputs, expected }) => {
  const quota = { ...classifyQuota(inputs.windows, inputs.nowMs), source: 'cli_query' } as const;
  const bars = quotaBars(quota);
  expect(new Set(bars.map(bar => bar.key)).size).toBe(expected.bars.length);
  expect(bars.map(({ group, usedPercent, resetsAt, limitReached = false }) => ({ group, usedPercent, resetsAt, limitReached })))
    .toEqual(expected.bars);
  const scoped = antigravityAutoQuota(inputs.provider, quota, inputs.nowMs, { model: inputs.model });
  expect(scoped).toMatchObject({ state: expected.state, weekly: { usedPercent: expected.scopedUsedPercent } });
});

it.each(fixtures.projections)('$scenario', ({ inputs, expected }) => {
  const lookback = PROJECTION_LOOKBACKS.find(entry => entry.id === inputs.lookback);
  if (!lookback) throw new Error(`Unknown lookback: ${inputs.lookback}`);
  const projection = projectQuota(
    inputs.samples.map(({ atMs, usedPercent, resetsAtMs }) => [atMs, usedPercent, resetsAtMs]),
    inputs.resetsAtMs,
    inputs.nowMs,
    lookback,
  );
  const { current, currentAfterAging, ...result } = expected;
  expect(projection).toEqual({ ...result, lookback: inputs.lookback });
  expect(isProjectionCurrent(projection!, inputs.nowMs)).toBe(current);
  expect(isProjectionCurrent(projection!, inputs.staleAtMs)).toBe(currentAfterAging);
});
