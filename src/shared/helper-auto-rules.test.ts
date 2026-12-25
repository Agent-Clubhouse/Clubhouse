import { describe, expect, it } from 'vitest';
import { HELPER_AUTO_RULE_PROVIDERS, activeHelperAutoRule, helperAutoRuleStatus, isHelperAutoRule, isHelperAutoRuleChange } from './helper-auto-rules';

const rule = { id: 'r1', provider: 'codex-cli' as const, startMs: 1000, endMs: 2000, createdAtMs: 500, zone: 'UTC' };
describe('Auto rule contract', () => {
  it('derives allowed providers from preset descriptors, including antigravity-cli', () => {
    expect(HELPER_AUTO_RULE_PROVIDERS).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    for (const provider of HELPER_AUTO_RULE_PROVIDERS) {
      expect(isHelperAutoRule({ ...rule, provider })).toBe(true);
    }
  });
  it('validates instants, provider, identity and display zone', () => {
    expect(isHelperAutoRule(rule)).toBe(true);
    for (const change of [{ startMs: 2000 }, { endMs: Infinity }, { createdAtMs: NaN }, { provider: 'auto' }, { provider: 'gemini-cli' }, { id: '' }, { zone: 'invalid/zone' }]) {
      expect(isHelperAutoRule({ ...rule, ...change })).toBe(false);
    }
  });
  it('reports status using only UTC bounds', () => {
    expect(helperAutoRuleStatus(rule, 999)).toBe('Scheduled');
    expect(helperAutoRuleStatus(rule, 1000)).toBe('Active');
    expect(helperAutoRuleStatus(rule, 2000)).toBe('Expired');
    expect(activeHelperAutoRule([rule], 2000)).toBeUndefined();
  });
});

it('rejects model overrides, caller-supplied creation metadata and unknown mutation fields', () => {
  const change = { operation: 'create', provider: rule.provider, startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone };
  expect(isHelperAutoRuleChange(change)).toBe(true);
  expect(isHelperAutoRuleChange({ ...change, provider: 'antigravity-cli' })).toBe(true);
  expect(isHelperAutoRuleChange({ operation: 'update', id: 'r1', provider: 'antigravity-cli', startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone })).toBe(true);
  expect(isHelperAutoRuleChange({ ...change, provider: 'auto' })).toBe(false);
  expect(isHelperAutoRuleChange({ ...change, provider: 'gemini-cli' })).toBe(false);
  for (const extra of [{ model: 'model' }, { createdAtMs: 0 }, { id: 'chosen' }, { unknown: true }]) expect(isHelperAutoRuleChange({ ...change, ...extra })).toBe(false);
  expect(isHelperAutoRuleChange({ ...change, startMs: 1000.5 })).toBe(false);
  expect(isHelperAutoRuleChange({ operation: 'delete', id: 'r1' })).toBe(true);
  expect(isHelperAutoRuleChange({ operation: 'delete', id: 'r1', provider: rule.provider })).toBe(false);
});
