/**
 * Shared types and constants for Auto quota pacing (#4770, docs/auto-quota-pacing.md).
 * Pure DTOs, constants and bounded normalization; no Node/Electron imports.
 */

import { QUOTA_CALIBRATION_PLANS } from './helper-burn-pressure';

export const PACING_COHORT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PACING_MAX_PAIRS = 128;
export const PACING_MAX_COHORTS = 32;

export const AUTO_FIVE_HOUR_MS = 5 * 60 * 60_000;
/**
 * Cautious default full 5-hour windows per weekly allowance when nothing has been
 * learned yet (docs/auto-quota-window-ratios.md, #4775).
 */
export const DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK = 3;
/** Minimum cumulative same-window 5-hour movement (basis points = 50 percentage points) before replacing the default. */
export const MIN_LEARNED_FIVE_HOUR_DELTA_BP = 5_000;
export const PACING_END_OF_WEEK_MS = 48 * 60 * 60_000;
export const PACING_URGENT_END_OF_WEEK_MS = 24 * 60 * 60_000;

export type AutoPacingUrgency = 'none' | 'medium' | 'high';
export type AutoPacingRatioSource = 'learned' | 'default' | 'none';

export interface QuotaPacingRatioEstimate {
  /** Estimated full 5-hour windows per weekly allowance. */
  ratio: number;
  source: 'learned' | 'default';
  /** Cumulative same-window 5-hour movement in basis points. */
  observedFiveHourBp: number;
  /** Number of valid same-window observation pairs in the retention window. */
  pairs: number;
  plan: string;
  modelGroup: string;
}

/** Decision-time pacing explanation recorded on `HelperRouting` and `DecisionCandidate`. */
export interface AutoPacingReceipt {
  /** Whether 5-hour ratio pacing or weekly-only pacing was applied. */
  mode: 'five_hour_ratio' | 'weekly_only';
  /** Full 5-hour windows per weekly allowance; absent on weekly-only plans. */
  windowsPerWeek?: number;
  ratioSource: AutoPacingRatioSource;
  /** Cumulative same-window 5-hour movement (basis points) backing a 5-hour ratio. */
  observedFiveHourBp?: number;
  plan?: string;
  modelGroup?: string;
  /** Usable weekly allowance remaining inside the active reserve ceiling (basis points). */
  usableWeeklyBp: number;
  /** Usable weekly allowance at risk of expiring unused before weekly reset (basis points). */
  atRiskWeeklyBp: number;
  /** Effective remaining 5-hour windows before weekly reset (rounded to 2 decimals); absent for weekly-only. */
  remainingFiveHourWindows?: number;
  /** Full 5-hour windows needed to spend `usableWeeklyBp` (rounded to 2 decimals); absent for weekly-only. */
  neededFiveHourWindows?: number;
  urgency: AutoPacingUrgency;
  /** True when pacing actively narrowed the candidate set for this decision. */
  promoted?: boolean;
}

/** Learned public plan/pool deltas only; no account identifiers or last-reading snapshots. */
export interface PersistedPacingCohort {
  provider: string;
  plan: string;
  modelGroup: string;
  pairs: Array<{ atMs: number; delta5hBp: number; deltaWeeklyBp: number }>;
  touchedAtMs: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const bp = (v: unknown): v is number => finite(v) && Number.isInteger(v) && v >= 0 && v <= 10_000;
function publicKey(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200
    || ['__proto__', 'constructor', 'prototype'].includes(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || v[i] === '@' || v[i] === '/' || v[i] === '\\') return false;
  }
  return true;
}

/** The same bounded allowlist protects disk loads and tracker imports. */
export function normalizePacingCohorts(raw: unknown, now: number): PersistedPacingCohort[] {
  if (!Array.isArray(raw)) return [];
  const cohorts = new Map<string, PersistedPacingCohort>();
  for (const row of raw) {
    if (!isObj(row) || !publicKey(row.provider) || !publicKey(row.modelGroup)
      || typeof row.plan !== 'string' || (row.plan !== 'unknown' && !QUOTA_CALIBRATION_PLANS.some((p) => p === row.plan))
      || !finite(row.touchedAtMs) || row.touchedAtMs < now - PACING_COHORT_RETENTION_MS || row.touchedAtMs > now || !Array.isArray(row.pairs)) continue;
    const pairs = row.pairs.filter((p): p is PersistedPacingCohort['pairs'][number] => isObj(p)
      && finite(p.atMs) && p.atMs <= now && p.atMs >= now - PACING_COHORT_RETENTION_MS && bp(p.delta5hBp) && bp(p.deltaWeeklyBp)
      && (p.delta5hBp > 0 || p.deltaWeeklyBp > 0))
      .map((p) => ({ atMs: p.atMs, delta5hBp: p.delta5hBp, deltaWeeklyBp: p.deltaWeeklyBp }))
      .sort((a, b) => a.atMs - b.atMs).slice(-PACING_MAX_PAIRS);
    const key = JSON.stringify([row.provider, row.plan, row.modelGroup]);
    const previous = cohorts.get(key);
    const merged = [...new Map([...(previous?.pairs ?? []), ...pairs].map((p) => [p.atMs, p])).values()]
      .sort((a, b) => a.atMs - b.atMs).slice(-PACING_MAX_PAIRS);
    if (merged.length) cohorts.set(key, {
      provider: row.provider, plan: row.plan, modelGroup: row.modelGroup, pairs: merged,
      touchedAtMs: Math.max(previous?.touchedAtMs ?? 0, row.touchedAtMs),
    });
  }
  return [...cohorts.values()].sort((a, b) => a.touchedAtMs - b.touchedAtMs).slice(-PACING_MAX_COHORTS);
}
