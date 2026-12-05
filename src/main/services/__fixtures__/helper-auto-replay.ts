/**
 * A fake-clock replay of Auto's policy (#2887), for tests: subscriptions with
 * their own plan sizes and reset times, helpers that use some of a plan while
 * they run, and quota readings that lag behind. Nothing here is a policy input.
 * `capacity` and `work` are the simulated provider's own truth, used only to
 * turn work into the percent a reading would show; the policy sees only that
 * percent, as it would from a CLI.
 */

import { QUOTA_LOW_PERCENT, QUOTA_NEAR_LIMIT_PERCENT, type QuotaState, type QuotaUnknownReason, type QuotaView, type QuotaWindowName } from '../../../shared/helper-routing';
import type { DecisionQuota } from '../../../shared/telemetry/helper-usage-contract';
import { AUTO_WEEK_MS, decideAutoProvider, type AutoCandidate, type AutoDecision, type AutoPolicyInput, type AutoPolicyOptions } from '../helper-auto-policy';
import { AUTO_FIVE_HOUR_MS, QuotaPacingTracker } from '../helper-quota-pacing';
import { observeHelperBurn, predictHelperBurn, summarizeHelperBurn, type BurnCalibration, type ForecastEntry } from '../helper-auto-forecast';

export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;

export interface SimSubscription {
  key: string;
  provider: string;
  /** Work a week's plan allows, in the simulator's own units. */
  capacity: number;
  /** The first reset. Later ones follow a week apart. */
  resetsAt: number;
  /** Already used at the start, in work units. */
  used?: number;
  /** Optional 5-hour window capacity in the same work units (absent for weekly-only plans). */
  fiveHourCapacity?: number;
  /** First 5-hour reset timestamp; later ones follow 5 hours apart. */
  fiveHourResetsAt?: number;
  /** Already used in the current 5-hour window, in work units. */
  fiveHourUsed?: number;
  /** Optional plan class for ratio cohorting. */
  plan?: string;
  /** Its readings can't be had: the policy sees `unknown`. */
  unreadable?: boolean;
  unknownReason?: QuotaUnknownReason;
  /** Use from outside Clubhouse, in work units per hour. */
  outsidePerHour?: number;
  /** When it can be chosen: a provider removed, then back. Default always. */
  available?: (t: number) => boolean;
  expectedBurnBp?: number;
}

export interface SimConfig {
  subscriptions: SimSubscription[];
  start: number;
  end: number;
  tickMs: number;
  /** Helpers asking to start in the tick beginning at `t`. */
  arrivals: (t: number) => number;
  /** What one helper uses over its run. */
  work: number;
  runMs: number;
  /** How old a reading may be. 0: every decision sees the true value. */
  sampleEveryMs: number;
  options?: AutoPolicyOptions;
  /** The rotation's saved state, as a restart would find it. */
  cursors?: Record<string, string>;
  /** Isolated policy comparisons only. The production selector is the default. */
  select?: (input: AutoPolicyInput) => AutoDecision;
}

export interface SimResult {
  picks: Record<string, number>;
  /** In order, for checking rotation. */
  sequence: string[];
  refused: number;
  reasons: Record<string, number>;
  /** Largest gap in true weekly percent used between any two subscriptions, sampled each tick, basis points. */
  maxSpreadBp: number;
  /** Mean of that gap over the run, basis points. */
  meanSpreadBp: number;
  /** Percent of each plan left unused at each of its resets. */
  unusedAtReset: Record<string, number[]>;
  /** The least headroom any subscription had, in percent of its own plan. */
  minHeadroomPercent: number;
  /** When each subscription first reached its limit. */
  exhaustedAt: Record<string, number>;
  /** Decisions that chose an unmeasured subscription. */
  unknownChosen: number;
  decisions: AutoDecision[];
  /** The rotation at the end, as a clean shutdown would have saved it. */
  cursors: Record<string, string>;
}

interface Running { key: string; from: number; until: number; rate: number }

function stateFor(percent: number, limitReached: boolean): QuotaState {
  if (limitReached) return 'exhausted';
  if (percent >= QUOTA_NEAR_LIMIT_PERCENT) return 'near_limit';
  return percent >= QUOTA_LOW_PERCENT ? 'low' : 'known';
}

export function runReplay(config: SimConfig): SimResult {
  const subs = config.subscriptions.map((s) => ({
    ...s,
    used: s.used ?? 0,
    resetsAt: s.resetsAt,
    fiveHourUsed: s.fiveHourUsed ?? 0,
    fiveHourResetsAt: s.fiveHourResetsAt ?? (s.fiveHourCapacity !== undefined ? config.start + AUTO_FIVE_HOUR_MS : undefined),
  }));
  const seen = new Map<string, { percent: number; resetsAt: number; fivePercent?: number; fiveResetsAt?: number; at: number }>();
  const pacingTracker = new QuotaPacingTracker();
  const running: Running[] = [];
  const cursors: Record<string, string> = { ...(config.cursors ?? {}) };
  const result: SimResult = {
    picks: Object.fromEntries(subs.map((s) => [s.key, 0])), sequence: [], refused: 0, reasons: {},
    maxSpreadBp: 0, meanSpreadBp: 0, unusedAtReset: Object.fromEntries(subs.map((s): [string, number[]] => [s.key, []])),
    minHeadroomPercent: 100, exhaustedAt: {}, unknownChosen: 0, decisions: [], cursors,
  };
  let spreadSum = 0;
  let ticks = 0;
  const truePercent = (s: (typeof subs)[number]) => (100 * s.used) / s.capacity;
  const trueFivePercent = (s: (typeof subs)[number]) => (s.fiveHourCapacity ? (100 * s.fiveHourUsed) / s.fiveHourCapacity : undefined);

  for (let t = config.start; t < config.end; t += config.tickMs) {
    for (const s of subs) {
      while (t >= s.resetsAt) {
        result.unusedAtReset[s.key].push(Math.max(0, 100 - truePercent(s)));
        s.used = 0;
        s.resetsAt += AUTO_WEEK_MS;
        seen.delete(s.key);
      }
      if (s.fiveHourCapacity !== undefined && s.fiveHourResetsAt !== undefined) {
        while (t >= s.fiveHourResetsAt) {
          s.fiveHourUsed = 0;
          s.fiveHourResetsAt += AUTO_FIVE_HOUR_MS;
          seen.delete(s.key);
        }
      }
    }
    for (const s of subs) {
      if (s.used >= s.capacity && result.exhaustedAt[s.key] === undefined) result.exhaustedAt[s.key] = t;
      const last = seen.get(s.key);
      if (!last || config.sampleEveryMs === 0 || t - last.at >= config.sampleEveryMs) {
        const fivePercent = s.fiveHourCapacity !== undefined ? Math.round(trueFivePercent(s)!) : undefined;
        const sample = {
          percent: Math.round(truePercent(s)),
          resetsAt: s.resetsAt,
          ...(fivePercent !== undefined && s.fiveHourResetsAt !== undefined && { fivePercent, fiveResetsAt: s.fiveHourResetsAt }),
          at: t,
        };
        seen.set(s.key, sample);
        if (!s.unreadable && fivePercent !== undefined && s.fiveHourResetsAt !== undefined) {
          const sampleView: QuotaView = {
            state: stateFor(Math.max(sample.percent, fivePercent), s.used >= s.capacity || s.fiveHourUsed >= s.fiveHourCapacity!),
            source: 'cli_query',
            asOf: new Date(t).toISOString(),
            weekly: { usedPercent: sample.percent, resetsAt: new Date(sample.resetsAt).toISOString() },
            fiveHour: { usedPercent: fivePercent, resetsAt: new Date(s.fiveHourResetsAt).toISOString() },
          };
          pacingTracker.observe(s.provider, sampleView, s.plan, t);
        }
      }
    }

    for (let n = config.arrivals(t); n > 0; n--) {
      const candidates: AutoCandidate[] = subs.filter((s) => s.available?.(t) ?? true).map((s) => {
        const load = running.filter((r) => r.key === s.key).length;
        const forecast = s.expectedBurnBp !== undefined ? { expectedBurnBp: s.expectedBurnBp } : {};
        if (s.unreadable) return { key: s.key, provider: s.provider, quotaState: 'unknown', quotaUnknownReason: s.unknownReason ?? 'read_failed', verified: true, load, ...forecast };
        const reading = seen.get(s.key)!;
        const fiveHit = s.fiveHourCapacity !== undefined && s.fiveHourUsed >= s.fiveHourCapacity;
        const weekHit = s.used >= s.capacity;
        const hasFive = reading.fivePercent !== undefined && reading.fiveResetsAt !== undefined;
        const limitingWindow: QuotaWindowName = fiveHit
          ? 'fiveHour'
          : weekHit
            ? 'weekly'
            : hasFive && reading.fivePercent! > reading.percent
              ? 'fiveHour'
              : 'weekly';
        const worstPercent = hasFive ? Math.max(reading.percent, reading.fivePercent!) : reading.percent;
        const pacingRatio = hasFive ? pacingTracker.ratioFor(s.provider, s.plan, 'default', t) : undefined;
        return {
          key: s.key, provider: s.provider, verified: true, load, ...forecast,
          quotaState: stateFor(worstPercent, weekHit || fiveHit),
          quotaLimitingWindow: limitingWindow,
          weekly: { usedPercent: reading.percent, resetsAtMs: reading.resetsAt },
          ...(hasFive && { fiveHour: { usedPercent: reading.fivePercent!, resetsAtMs: reading.fiveResetsAt! } }),
          ...(pacingRatio && { pacingRatio }),
        };
      });
      const decision = (config.select ?? decideAutoProvider)({ now: t, candidates, cursors, ...(config.options && { options: config.options }) });
      result.decisions.push(decision);
      if (!decision.ok) { result.refused++; continue; }
      if (decision.tie.cursorKey && decision.tie.cursorAfter) cursors[decision.tie.cursorKey] = decision.tie.cursorAfter;
      result.picks[decision.key]++;
      result.sequence.push(decision.key);
      result.reasons[decision.reason] = (result.reasons[decision.reason] ?? 0) + 1;
      if (decision.tier === 'unmeasured' || decision.tier === 'last_resort') result.unknownChosen++;
      running.push({ key: decision.key, from: t, until: t + config.runMs, rate: config.work / config.runMs });
    }

    // Use over [t, t + tick): running helpers, then outside use, never past the plan.
    const next = t + config.tickMs;
    for (const r of running) {
      const s = subs.find((x) => x.key === r.key)!;
      const delta = r.rate * Math.max(0, Math.min(next, r.until) - Math.max(t, r.from));
      s.used = Math.min(s.capacity, s.used + delta);
      if (s.fiveHourCapacity !== undefined) s.fiveHourUsed = Math.min(s.fiveHourCapacity, s.fiveHourUsed + delta);
    }
    for (const s of subs) {
      if (!s.outsidePerHour) continue;
      const delta = (s.outsidePerHour * config.tickMs) / HOUR;
      s.used = Math.min(s.capacity, s.used + delta);
      if (s.fiveHourCapacity !== undefined) s.fiveHourUsed = Math.min(s.fiveHourCapacity, s.fiveHourUsed + delta);
    }
    for (let i = running.length - 1; i >= 0; i--) if (running[i].until <= next) running.splice(i, 1);

    const measured = subs.filter((s) => !s.unreadable);
    if (measured.length > 1) {
      const percents = measured.map(truePercent);
      const spread = Math.round(100 * (Math.max(...percents) - Math.min(...percents)));
      result.maxSpreadBp = Math.max(result.maxSpreadBp, spread);
      spreadSum += spread;
    }
    for (const s of measured) result.minHeadroomPercent = Math.min(result.minHeadroomPercent, 100 - truePercent(s));
    ticks++;
  }
  result.meanSpreadBp = ticks > 0 ? Math.round(spreadSum / ticks) : 0;
  return result;
}

export type ForecastReplayEvent =
  | { atMs: number; type: 'decision'; entry: ForecastEntry; baseline?: DecisionQuota }
  | { atMs: number; type: 'quota'; provider: string; quota: QuotaView };

export type ForecastCalibration = BurnCalibration;

/** Availability time, not quota timestamp, orders events: a delayed read cannot train an earlier decision. */
export function runForecastReplay(events: readonly ForecastReplayEvent[]): {
  entries: ForecastEntry[];
  calibration: Record<string, ForecastCalibration>;
} {
  const entries: ForecastEntry[] = [];
  for (const event of [...events].sort((a, b) => a.atMs - b.atMs)) {
    if (event.type === 'decision') {
      const e = structuredClone(event.entry);
      e.forecast = predictHelperBurn(e, entries, event.atMs, event.baseline);
      entries.push(e);
    } else {
      for (const e of entries) {
        if (e.provider !== event.provider) continue;
        const observation = observeHelperBurn(e, entries, event.quota, event.atMs);
        if (observation) e.burnObservation = observation;
      }
    }
  }
  const calibration: Record<string, ForecastCalibration> = {};
  const now = Math.max(...events.map((event) => event.atMs));
  for (const e of entries) {
    for (const window of ['weekly', 'fiveHour'] as const) {
      const key = `${e.forecast!.key ?? 'unknown_identity'}:${window}`;
      calibration[key] ??= summarizeHelperBurn(entries, e.forecast!.key, window, now);
    }
  }
  return { entries, calibration };
}

/** Simulated quota intervals, not a claim about live per-helper burn. No providers or paid prompts. */
export function forecastReplayFixture(start: number, burns: readonly number[], identity: Partial<ForecastEntry> = {}): ForecastReplayEvent[] {
  const events: ForecastReplayEvent[] = [];
  const resetsAtMs = start + 7 * DAY;
  let usedBp = 0;
  burns.forEach((burn, i) => {
    const atMs = start + i * HOUR;
    const fiveResetsAtMs = start + (Math.floor(i / 5) + 1) * 5 * HOUR;
    const e: ForecastEntry = {
      decisionId: `forecast-${identity.provider ?? 'claude-code'}-${atMs}`, decidedAtMs: atMs,
      provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard', mappingRevision: 'r1.0',
      calibration: { revision: '11111111-1111-4111-8111-111111111111', model: 'claude-opus-5-5' },
      spawn: 'started', ...identity,
      forecastRun: { startedMs: atMs, endedMs: atMs + HOUR / 2, usageSamples: 1, usable: true },
    };
    events.push({ type: 'decision', atMs, entry: e, baseline: {
      state: 'known', source: 'cli_query', quality: 'fresh', asOfMs: atMs - 1000,
      windows: [{ name: 'weekly', usedBp, resetsAtMs }, { name: 'fiveHour', usedBp, resetsAtMs: fiveResetsAtMs }],
    } });
    usedBp += burn;
    events.push({ type: 'quota', atMs: atMs + HOUR / 2, provider: e.provider!, quota: {
      state: 'known', source: 'cli_query', asOf: new Date(atMs + HOUR / 2).toISOString(),
      weekly: { usedPercent: usedBp / 100, resetsAt: new Date(resetsAtMs).toISOString() },
      fiveHour: { usedPercent: usedBp / 100, resetsAt: new Date(fiveResetsAtMs).toISOString() },
    } });
  });
  return events;
}
