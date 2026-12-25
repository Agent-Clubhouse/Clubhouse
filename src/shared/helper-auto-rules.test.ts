import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HELPER_AUTO_RULE_PRIORITY, HELPER_AUTO_RULE_PRIORITY_MAX, HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PROVIDERS, activeHelperAutoRule, activeHelperAutoRules,
  compareHelperAutoRulePrecedence, helperAutoRulePriority, helperAutoRuleStatus, isHelperAutoRule, isHelperAutoRuleChange, type HelperAutoRule,
} from './helper-auto-rules';

const rule: HelperAutoRule = { id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 500, zone: 'UTC' };
describe('Auto rule contract', () => {
  it('derives allowed providers from preset descriptors, including antigravity-cli', () => {
    expect(HELPER_AUTO_RULE_PROVIDERS).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    for (const provider of HELPER_AUTO_RULE_PROVIDERS) {
      expect(isHelperAutoRule({ ...rule, provider })).toBe(true);
    }
  });
  it('validates instants, provider, identity and display zone', () => {
    expect(isHelperAutoRule(rule)).toBe(true);
    expect(isHelperAutoRule({ ...rule, id: 'a'.repeat(128) })).toBe(true);
    expect(isHelperAutoRule({ ...rule, startMs: -8.64e15, endMs: 8.64e15, createdAtMs: 8.64e15 })).toBe(true);
    const fnWithRuleProps = Object.assign((): void => undefined, rule);
    for (const nonObject of [null, undefined, 'rule', 42, true, fnWithRuleProps]) {
      expect(isHelperAutoRule(nonObject), String(nonObject)).toBe(false);
    }
    for (const change of [
      { startMs: 2000 }, { startMs: -8.64e15 - 1 }, { endMs: 8.64e15 + 1 }, { createdAtMs: 8.64e15 + 1 },
      { endMs: Infinity }, { createdAtMs: NaN }, { provider: 'auto' }, { provider: 'gemini-cli' },
      { id: '' }, { id: 123 }, { id: 'bad id' }, { id: 'a'.repeat(129) },
      { zone: 'invalid/zone' }, { zone: undefined }, { zone: 123 },
    ]) {
      expect(isHelperAutoRule({ ...rule, ...change }), JSON.stringify(change)).toBe(false);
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

  // Non-objects, arrays/functions (even with attached properties), unknown operations, and invalid update/delete IDs fail closed.
  const arrayWithDeleteProps = Object.assign([], { operation: 'delete', id: 'r1' });
  const fnWithDeleteProps = Object.assign((): void => undefined, { operation: 'delete', id: 'r1' });
  for (const bad of [
    null, undefined, 'delete', 42, [], arrayWithDeleteProps, fnWithDeleteProps, {},
    { operation: 'bogus', id: 'r1' },
    { operation: 'delete' },
    { operation: 'delete', id: '' },
    { operation: 'delete', id: 123 },
    { operation: 'delete', id: 'bad id!' },
    { operation: 'update', id: '', provider: rule.provider, startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone },
    { operation: 'update', id: 123, provider: rule.provider, startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone },
    { operation: 'update', id: 'bad/id', provider: rule.provider, startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone },
  ]) {
    expect(isHelperAutoRuleChange(bad), String(bad)).toBe(false);
  }
});

describe('rule priority', () => {
  const invalid = [1.5, NaN, Infinity, -Infinity, null, '1', true, HELPER_AUTO_RULE_PRIORITY_MIN - 1, HELPER_AUTO_RULE_PRIORITY_MAX + 1];

  it('is optional, defaults to 0, and is a whole number from -100 to 100', () => {
    expect([HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PRIORITY_MAX, DEFAULT_HELPER_AUTO_RULE_PRIORITY]).toEqual([-100, 100, 0]);
    expect(isHelperAutoRule(rule)).toBe(true);
    expect(helperAutoRulePriority(rule)).toBe(0);
    expect(helperAutoRulePriority({ priority: -7 })).toBe(-7);
    for (const priority of [-100, -1, 0, 1, 100]) expect(isHelperAutoRule({ ...rule, priority })).toBe(true);
    for (const priority of invalid) expect(isHelperAutoRule({ ...rule, priority }), String(priority)).toBe(false);
  });

  it('is accepted on create and update, and refused on delete or when invalid', () => {
    const fields = { provider: rule.provider, startMs: rule.startMs, endMs: rule.endMs, zone: rule.zone };
    for (const priority of [-100, 0, 100]) {
      expect(isHelperAutoRuleChange({ operation: 'create', ...fields, priority })).toBe(true);
      expect(isHelperAutoRuleChange({ operation: 'update', id: 'r1', ...fields, priority })).toBe(true);
    }
    for (const priority of invalid) {
      expect(isHelperAutoRuleChange({ operation: 'create', ...fields, priority }), String(priority)).toBe(false);
      expect(isHelperAutoRuleChange({ operation: 'update', id: 'r1', ...fields, priority }), String(priority)).toBe(false);
    }
    expect(isHelperAutoRuleChange({ operation: 'delete', id: 'r1', priority: 1 })).toBe(false);
  });
});

describe('precedence among active rules', () => {
  const HOUR = 3_600_000;
  const now = 100 * HOUR;
  const active = (change: Partial<HelperAutoRule>): HelperAutoRule => ({ ...rule, startMs: now - HOUR, endMs: now + HOUR, createdAtMs: 0, ...change });
  /** The winner must not depend on the order the rules are stored in. */
  const winner = (rules: HelperAutoRule[], at = now) => {
    const forward = activeHelperAutoRule(rules, at), backward = activeHelperAutoRule([...rules].reverse(), at);
    expect(backward).toBe(forward);
    return forward?.id;
  };

  it('higher priority wins over a shorter window, a newer rule and a greater ID', () => {
    const high = active({ id: 'a', priority: 1, endMs: now + 50 * HOUR, createdAtMs: 1 });
    const low = active({ id: 'z', createdAtMs: 9 });
    expect(winner([high, low])).toBe('a');
    expect(winner([active({ id: 'a', priority: -1 }), active({ id: 'b', priority: -2, createdAtMs: 9 })])).toBe('a');
    // An absent priority is 0: it loses to 1 and beats -1.
    expect(winner([active({ id: 'unset', createdAtMs: 9 }), active({ id: 'neg', priority: -1 })])).toBe('unset');
    expect(winner([active({ id: 'unset' }), active({ id: 'zero', priority: 0 })])).toBe('zero');
  });

  it('at equal priority the shorter window wins over a newer rule and a greater ID', () => {
    const short = active({ id: 'a', createdAtMs: 1 });
    const long = active({ id: 'z', endMs: now + 30 * HOUR, createdAtMs: 9 });
    expect(winner([short, long])).toBe('a');
    expect(winner([{ ...short, priority: 5 }, { ...long, priority: 5 }])).toBe('a');
  });

  it('at equal priority and length the newest rule wins, then the greatest ID', () => {
    expect(winner([active({ id: 'z', createdAtMs: 1 }), active({ id: 'a', createdAtMs: 2 })])).toBe('a');
    expect(winner([active({ id: 'a' }), active({ id: 'b' })])).toBe('b');
    // Same length, different instants: still decided by creation time.
    expect(winner([active({ id: 'z', createdAtMs: 1 }), active({ id: 'a', createdAtMs: 2, startMs: now - 2 * HOUR, endMs: now })])).toBe('z');
    expect(winner([active({ id: 'z', createdAtMs: 1 }), active({ id: 'a', createdAtMs: 2, startMs: now - 2 * HOUR, endMs: now + 1 })])).toBe('z');
  });

  it('a 4-hour override beats a 36-hour rule created later, and the broad rule wins once the override ends', () => {
    const broad = active({ id: 'broad', provider: 'antigravity-cli', startMs: now - 10 * HOUR, endMs: now + 26 * HOUR, createdAtMs: 500 });
    const burn = active({ id: 'burn', provider: 'claude-code', startMs: now - HOUR, endMs: now + 3 * HOUR, createdAtMs: 100 });
    expect(winner([broad, burn], burn.startMs - 1)).toBe('broad');
    expect(winner([broad, burn], burn.startMs)).toBe('burn');
    expect(winner([broad, burn], burn.endMs - 1)).toBe('burn');
    expect(winner([broad, burn], burn.endMs)).toBe('broad');
    expect(winner([broad, burn], broad.endMs)).toBeUndefined();
    // Priority reverses it without touching either window.
    expect(winner([{ ...broad, priority: 1 }, burn])).toBe('broad');
  });

  it('never counts a scheduled, expired or malformed rule, whatever its priority', () => {
    const live = active({ id: 'live', priority: -100 });
    const rules = [live, active({ id: 'later', priority: 100, startMs: now + 1, endMs: now + 2 }), active({ id: 'over', priority: 100, startMs: now - 2, endMs: now }),
      { ...active({ id: 'bad' }), priority: 101 }, { ...active({ id: 'float' }), priority: 99.5 }];
    expect(winner(rules)).toBe('live');
  });

  it('compares as a total order usable by sort', () => {
    const a = active({ id: 'a' }), b = active({ id: 'b', priority: 3 });
    expect(compareHelperAutoRulePrecedence(b, a)).toBeLessThan(0);
    expect(compareHelperAutoRulePrecedence(a, b)).toBeGreaterThan(0);
    expect(compareHelperAutoRulePrecedence(a, { ...a })).toBe(0);

    // ID tie-breaker must be strictly antisymmetric at equal priority, window length, and createdAtMs.
    const sameA = active({ id: 'a' }), sameB = active({ id: 'b' });
    expect(compareHelperAutoRulePrecedence(sameA, sameB)).toBeGreaterThan(0);
    expect(compareHelperAutoRulePrecedence(sameB, sameA)).toBeLessThan(0);
    expect(activeHelperAutoRules([sameA, b, sameB], now).map((r) => r.id)).toEqual(['b', 'b', 'a']);
  });
});
