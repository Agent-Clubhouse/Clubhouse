import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { activeHelperAutoRules, helperAutoRuleStatus, type HelperAutoRule } from '../helper-auto-rules';
import { routingLabel } from '../helper-routing';
import { decideHelperAuto } from '../orchestration-policy';

interface Fixture<Input, Expected> {
  scenario: string;
  inputs: Input;
  expected: Expected;
}

const fixtures = JSON.parse(readFileSync('specs/fixtures/helper-presets-and-auto-rules.json', 'utf8')) as {
  schemaVersion: number;
  requests: { scenario: string }[];
  wakeWarnings: { scenario: string }[];
  scheduledSelection: { scenario: string }[];
  ruleDeletion: { scenario: string }[];
  ruleTimeline: Fixture<{ rule: HelperAutoRule; timesMs: number[] }, { statuses: string[] }>[];
  autoStatus: Fixture<Parameters<typeof decideHelperAuto>[0], { effective: boolean; source: string; reason: string; label: string }>[];
};

function scenarioTitles(file: string): string[] {
  return Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
}

it('binds the named fixtures to the helper preset and Auto rule scenarios', () => {
  expect(fixtures.schemaVersion).toBe(1);
  expect([...fixtures.requests, ...fixtures.wakeWarnings].map(({ scenario }) => scenario).sort())
    .toEqual(scenarioTitles('specs/helper-presets-and-requests.feature').sort());
  expect([...fixtures.ruleTimeline, ...fixtures.autoStatus, ...fixtures.scheduledSelection, ...fixtures.ruleDeletion].map(({ scenario }) => scenario).sort())
    .toEqual(scenarioTitles('specs/helper-auto-rules.feature').sort());
});

it.each(fixtures.ruleTimeline)('$scenario', ({ inputs, expected }) => {
  expect(inputs.timesMs.map(now => helperAutoRuleStatus(inputs.rule, now))).toEqual(expected.statuses);
  expect(inputs.timesMs.map(now => activeHelperAutoRules([inputs.rule], now).map(rule => rule.id)))
    .toEqual(expected.statuses.map(status => status === 'Active' ? [inputs.rule.id] : []));
});

it.each(fixtures.autoStatus)('$scenario', ({ inputs, expected: { label, ...expected } }) => {
  const status = decideHelperAuto(inputs);
  expect(status).toEqual(expected);
  expect(routingLabel('autoOff', status.reason!)).toBe(label);
  expect(decideHelperAuto({ ...inputs, projectOff: false }).effective).toBe(inputs.app);
});
