import { providerIdsWhere, type PresetProviderId } from './providers/descriptors';

export const HELPER_AUTO_RULE_PROVIDERS: readonly PresetProviderId[] = providerIdsWhere<PresetProviderId>((d) => d.helperRouting.presets !== undefined);
export type HelperAutoRuleProvider = PresetProviderId;

export const HELPER_AUTO_RULE_PRIORITY_MIN = -100;
export const HELPER_AUTO_RULE_PRIORITY_MAX = 100;
export const DEFAULT_HELPER_AUTO_RULE_PRIORITY = 0;

/** Provider preferences for helper Auto. All instants are UTC epoch milliseconds. */
export interface HelperAutoRule {
  id: string;
  provider: HelperAutoRuleProvider;
  startMs: number;
  endMs: number;
  createdAtMs: number;
  /** IANA zone used only to display the window. */
  zone: string;
  /** Whole number from -100 to 100; higher wins among active rules. Absent means 0. */
  priority?: number;
}

export function helperAutoRulePriority(rule: Pick<HelperAutoRule, 'priority'>): number {
  return rule.priority ?? DEFAULT_HELPER_AUTO_RULE_PRIORITY;
}

function isHelperAutoRulePriority(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value)
    && (value as number) >= HELPER_AUTO_RULE_PRIORITY_MIN && (value as number) <= HELPER_AUTO_RULE_PRIORITY_MAX);
}

export function isHelperAutoRule(value: unknown): value is HelperAutoRule {
  if (!value || typeof value !== 'object') return false;
  const r = value as HelperAutoRule;
  if (typeof r.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(r.id)
    || !(HELPER_AUTO_RULE_PROVIDERS as readonly unknown[]).includes(r.provider)
    || ![r.startMs, r.endMs, r.createdAtMs].every((n) => Number.isSafeInteger(n) && Math.abs(n) <= 8.64e15)
    || r.startMs >= r.endMs || typeof r.zone !== 'string' || !isHelperAutoRulePriority(r.priority)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: r.zone }); } catch { /* telemetry-exempt: an unknown time zone makes the guard return false. */ return false; }
  return true;
}

export function helperAutoRuleStatus(rule: HelperAutoRule, now: number): 'Scheduled' | 'Active' | 'Expired' {
  return now < rule.startMs ? 'Scheduled' : now < rule.endMs ? 'Active' : 'Expired';
}

/**
 * Sorts the rule to try first: higher priority, then the shorter window,
 * then the newer creation instant, then the lexicographically greater stable ID.
 */
export function compareHelperAutoRulePrecedence(a: HelperAutoRule, b: HelperAutoRule): number {
  return helperAutoRulePriority(b) - helperAutoRulePriority(a)
    || (a.endMs - a.startMs) - (b.endMs - b.startMs)
    || b.createdAtMs - a.createdAtMs
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * Every valid active rule, in the order Auto tries them: the first whose
 * provider is admitted applies, and the rules after it are its fallbacks.
 */
export function activeHelperAutoRules(rules: readonly HelperAutoRule[], now: number): HelperAutoRule[] {
  return rules.filter((r) => isHelperAutoRule(r) && helperAutoRuleStatus(r, now) === 'Active')
    .sort(compareHelperAutoRulePrecedence);
}

/** The active rule tried first. */
export function activeHelperAutoRule(rules: readonly HelperAutoRule[], now: number): HelperAutoRule | undefined {
  return activeHelperAutoRules(rules, now)[0];
}

export type HelperAutoRuleFields = Pick<HelperAutoRule, 'provider' | 'startMs' | 'endMs' | 'zone' | 'priority'>;
export type HelperAutoRuleChange =
  | ({ operation: 'create' } & HelperAutoRuleFields)
  | ({ operation: 'update'; id: string } & HelperAutoRuleFields)
  | { operation: 'delete'; id: string };

/** Reject hidden model overrides and caller-supplied creation identities. */
export function isHelperAutoRuleChange(value: unknown): value is HelperAutoRuleChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const allowed = r.operation === 'create' ? ['operation', 'provider', 'startMs', 'endMs', 'zone', 'priority']
    : r.operation === 'update' ? ['operation', 'id', 'provider', 'startMs', 'endMs', 'zone', 'priority']
      : r.operation === 'delete' ? ['operation', 'id'] : [];
  if (!allowed.length || Object.keys(r).some((key) => !allowed.includes(key))) return false;
  if (r.operation !== 'create' && (typeof r.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(r.id))) return false;
  return r.operation === 'delete' || isHelperAutoRule({ ...r, id: 'validation', createdAtMs: 0 });
}
