import { describe, expect, it } from 'vitest';
import type { HelperAutoRule } from '../../../shared/helper-auto-rules';
import { helperRuleChanges } from './helper-auto-step';

describe('helper Auto rule steps', () => {
  const rule: HelperAutoRule = { id: 'base', provider: 'codex-cli', startMs: 1, endMs: 20, zone: 'UTC', createdAtMs: 1 };
  const rules: HelperAutoRule[] = [
    { ...rule, id: 'active', priority: 50 },
    { ...rule, id: 'scheduled', startMs: 10 },
    { ...rule, id: 'expired', endMs: 10 },
    { ...rule, id: 'other', provider: 'claude-code' },
  ];

  it('expires active rules and removes scheduled rules only for the selected provider', () => {
    const step = { kind: 'helper_auto_rule', operation: 'expire_provider', provider: 'codex-cli' } as const;
    const result = helperRuleChanges(step, rules, 10);
    expect(result.after).toEqual([{ ...rules[0], endMs: 10 }, rules[2], rules[3]]);
    expect(result.changed).toEqual(['active', 'scheduled']);
    expect(helperRuleChanges(step, result.after, 10)).toEqual({ after: result.after, changed: [] });
    expect(rules[0].endMs).toBe(20);
  });

  it('omits priority zero, and applies changes only to the selected unexpired rule', () => {
    const result = helperRuleChanges({ kind: 'helper_auto_rule', operation: 'shift_priority', ruleId: 'active', priority: 0 }, rules, 10);
    expect(result.after[0]).not.toHaveProperty('priority');
    expect(result.changed).toEqual(['active']);
    expect(result.after.slice(1)).toEqual(rules.slice(1));
    expect(helperRuleChanges({ kind: 'helper_auto_rule', operation: 'expire_rule', ruleId: 'expired' }, rules, 10).changed).toEqual([]);
  });
});
