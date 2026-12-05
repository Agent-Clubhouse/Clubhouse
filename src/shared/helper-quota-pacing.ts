/**
 * Shared types and constants for Auto quota pacing (#4770, docs/auto-quota-pacing.md).
 * Pure types/constants only: no Node/Electron imports so main, shared and renderer agree.
 */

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
