import { providerDescriptor, providerIdsWhere, type BudgetReserveProviderId } from './providers/descriptors';

/**
 * App-wide policy for the provider's shared local subscription, never a router-local quota bucket.
 * Descriptors with `helperRouting.budgetReserve`; the key set is persisted, so changing it is a schema change.
 */
export const AUTO_RESERVE_PROVIDERS: readonly BudgetReserveProviderId[] = providerIdsWhere<BudgetReserveProviderId>((d) => d.helperRouting.budgetReserve);
export type AutoReserveProvider = BudgetReserveProviderId;
export type AutoReserves = Record<Exclude<AutoReserveProvider, 'antigravity-cli'>, number> & { 'antigravity-cli'?: number };

/** Older saved policies stay byte-for-byte unchanged; the new provider uses the shipped reserve. */
export function autoReserve(reserves: AutoReserves, provider: AutoReserveProvider): number {
  return reserves[provider] ?? (providerDescriptor(provider)?.helperRouting.optionalBudgetReserve ? 10 : NaN);
}

export interface AutoBudgetPolicy {
  version: 1;
  enabled: boolean;
  /** Whole percentage points retained in every applicable reported window. */
  reserves: AutoReserves;
}

/** A present unreadable schema is fail-closed, never silently migrated to legacy. */
export type AutoBudgetSetting = AutoBudgetPolicy | 'invalid';
export type AutoBudgetRules = { mode: 'invalid' } | { mode: 'reset_aware' | 'reserve_only'; reserves: AutoReserves };

export function isAutoReserveProvider(value: string): value is AutoReserveProvider {
  return (AUTO_RESERVE_PROVIDERS as readonly string[]).includes(value);
}

export function defaultAutoBudgetPolicy(): AutoBudgetPolicy {
  return { version: 1, enabled: true, reserves: Object.fromEntries(AUTO_RESERVE_PROVIDERS.map((id) => [id, 10])) as AutoReserves };
}

export function isRetainedPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** Closed schema: this version has no relaxation, expressions or extra provider keys. */
export function isAutoBudgetPolicy(value: unknown): value is AutoBudgetPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  if (p.version !== 1 || typeof p.enabled !== 'boolean' || Object.keys(p).some((k) => !['version', 'enabled', 'reserves'].includes(k))) return false;
  if (!p.reserves || typeof p.reserves !== 'object' || Array.isArray(p.reserves)) return false;
  const reserves = p.reserves as Record<string, unknown>;
  return Object.keys(reserves).every((id) => AUTO_RESERVE_PROVIDERS.includes(id as AutoReserveProvider))
    && AUTO_RESERVE_PROVIDERS.every((id) => providerDescriptor(id)?.helperRouting.optionalBudgetReserve && reserves[id] === undefined || isRetainedPercent(reserves[id]));
}

export function readAutoBudgetSetting(value: unknown): AutoBudgetSetting | undefined {
  if (value === undefined) return undefined;
  if (!isAutoBudgetPolicy(value)) return 'invalid';
  return { version: 1, enabled: value.enabled, reserves: { ...value.reserves } };
}

export interface AutoBudgetQuota {
  asOfMs?: number;
  complete: boolean;
  windows: Array<{
    name: 'weekly' | 'fiveHour' | 'model' | 'other';
    usedBp?: number;
    resetsAtMs?: number;
    limitReached?: boolean;
  }>;
}

/** Immutable decision-time explanation; no rate is fabricated when history is absent. */
export interface AutoBudgetReceipt {
  mode: AutoBudgetRules['mode'];
  retainedPercent?: number;
  ceilingBp?: number;
  usableBp?: number;
  resetsAtMs?: number;
  urgency: 'none' | 'within_48h' | 'within_24h';
  /** Always `unavailable` now: phones and older desktops still get the field. Older saved receipts can say `qualified`. */
  forecast: 'unavailable' | 'qualified';
  /** `predicted_reserve` is only on older saved receipts. */
  block?: 'invalid_policy' | 'incomplete_quota' | 'observed_reserve' | 'predicted_reserve';
  /** Which quota window tripped `observed_reserve` or `predicted_reserve`. */
  blockingWindow?: 'weekly' | 'fiveHour' | 'model' | 'other';
}
