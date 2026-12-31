# Auto quota pacing (#4770)

Design note for the pacing work implemented for #4770, building on the ratio
research in [auto-quota-window-ratios.md](auto-quota-window-ratios.md) (#4775)
and the 5-hour window fix in #4769.

## Goals and invariants

- **Keep work flowing without wasting expiring weekly allowance.** When a CLI
  approaches its weekly reset with usable weekly allowance that would otherwise
  be stranded by its 5-hour cap (or remaining time in the week), Auto prefers
  that CLI more strongly.
- **Hold back when a 5-hour window is nearly spent.** A provider whose 5-hour
  window reaches the active reserve or near-limit threshold is held back until
  that 5-hour window resets (`skippedWindow[provider] = 'fiveHour'`), while
  other CLIs stay eligible. Pacing also never promotes a CLI whose 5-hour
  window is already in the `low` band (`>= 80%`).
- **Stay within existing reserves, rules and presets.** Pacing introduces no
  new user setting and never relaxes the user's configured reserves
  (`autoBudget.reserves`, or the legacy 95% near-limit ceiling), active
  scheduled provider rules (`HelperAutoRule`), or model/effort presets.
- **Zero extra probes or paid runs.** Learning consumes only the token-free
  quota samples Clubhouse already reads (`provider-quota` and
  `recordQuotaSample`).

## Implemented

### 1. Per-CLI, per-plan, per-model-group ratio learning (`helper-quota-pacing.ts`)

- **Default ratio:** `3` full 5-hour windows per weekly allowance
  (`DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK`), adopted from
  [auto-quota-window-ratios.md](auto-quota-window-ratios.md) as the cautious
  starting value.
- **Learning rule:** Observes consecutive readings within the same weekly and
  5-hour reset windows (reset timestamps within 60 s, non-decreasing usage),
  and computes the recency-weighted ratio `sum(Δ5h) / sum(Δweekly)` (14-day
  half-life, 30-day retention, bounded ring buffer of 128 pairs per cohort,
  32 cohorts max). Summing deltas avoids divide-by-zero and quantization skew
  when small steps move the 5-hour percentage without moving the rounded weekly
  percentage.
- **Activation threshold:** Stays on the conservative default (`3`) until at
  least `50` percentage points (`5,000` bp) of same-window 5-hour movement have
  been observed for that exact `(provider, plan, modelGroup)` cohort.
- **Isolation:** Antigravity buckets are paired strictly within each
  `bucket.group` (for example, `Gemini Models` never shares a ratio with a
  partner model group). Claude and Codex use `modelGroup = 'default'` keyed by
  their local `calibrationPlan` (or `'unknown'` when unreported).
- **Idempotent capture:** Observed from both `provider-quota.ts` (`startRead`)
  and `recordQuotaSample`, deduplicated by `asOf` timestamp.

### 2. Clean weekly-only degradation

- Plans that report no 5-hour window (for example Claude Ultra verified, Codex
  Pro / Business Premium, and Antigravity Free / AI Plus) apply **no** 5-hour
  ratio (`mode: 'weekly_only'`, `ratioSource: 'none'`).
- A failed, stale, or incomplete 5-hour reading (`unreadableWindows` or
  `incompleteWindows` naming `'fiveHour'`, or `state: 'unknown'`) is never
  treated as proof that the 5-hour window is absent. If the reader still
  admits a scoped pool with a dropped short window, its calendar credit is
  capped at the smallest target in the comparison. It can win on lower
  observed use without getting an advantage from an earlier reset.
  When forecasts are cold, an unreadable short window also prevents a
  low pool from using weekly slack to move ahead of an untried sibling.

### 3. End-of-week spend-down and routing explanation

- For plans with a 5-hour window, `computePacingAssessment` computes:
  - `usableWeeklyBp = max(0, ceilingBp - weeklyUsedBp)`
  - `remainingFiveHourWindows = (current5hUsableBp / ceilingBp) + (futureMs / 5h)`
  - `neededFiveHourWindows = (usableWeeklyBp * ratio) / ceilingBp`
  - `atRiskWeeklyBp`: usable weekly allowance that cannot be spent before the
    weekly reset even if every remaining 5-hour window runs up to `ceilingBp`.
- Urgency is `'high'` when `atRiskWeeklyBp > 0` or (within 24 h of reset)
  `needed / remaining >= 0.75`, and `'medium'` within 48 h when
  `needed / remaining >= 0.50`, provided the 5-hour window is under `80%`.
- In `reset_aware` mode, weekly-only `atRiskWeeklyBp` is the positive part
  of the reserve-adjusted linear gap throughout the week. With a positive gap,
  urgency is `'high'` within 24 hours and `'medium'` within 48 hours.
  Earlier in the week urgency is `'none'` even when there is slack.
- With budgeting off, legacy weekly-only pacing reports zero risk until
  the last 48 hours. It then subtracts `round(10000 × hoursLeft / 168)`
  from the usable weekly allowance under the legacy 95% ceiling and
  reports any positive remainder. Legacy pacing prefers the earliest
  reset in the highest urgency band.
- In `reset_aware` mode the calendar bands describe the decision.
  They never eliminate another candidate. A cold forecast can still yield
  `reset_urgency` near reset. A pool that wins on slack despite higher usage
  can yield `pacing_end_of_week`. The `reserve_only` setting keeps urgency off.
  Scheduled provider rules still take precedence within reserves.
- `HelperRouting.pacing` (and `DecisionCandidate.pacing`) exposes `mode`,
  `windowsPerWeek`, `ratioSource`, `observedFiveHourBp`, `plan`, `modelGroup`,
  `usableWeeklyBp`, `atRiskWeeklyBp`, `remainingFiveHourWindows`,
  `neededFiveHourWindows`, `urgency`, and `promoted`.

### 4. Continuous weekly schedule in reset-aware mode

After checking every observed window against its reserve, Auto computes a
target for each measured pool with a reset in the next seven days. It uses
the larger of local and matched peer usage. One basis point is 0.01% of a
plan window.

```
ceilingBp = 10000 - retainedPercent * 100
cyclePhaseBp = round(10000 * (168 - hoursLeft) / 168)
targetBp = round(ceilingBp * (168 - hoursLeft) / 168)
gapBp = targetBp - effectiveWeeklyUsedBp
```

A positive gap means the pool is behind pace. For example, a weekly-only
pool at 60% with a 10% reserve has 375, 429 and 482 bp of slack at 49, 48
and 47 hours left. An unknown or implausible reset earns no calendar credit.

A 100% reserve blocks even the first trial of an untried pool. Among
admitted measured pools, verified model mappings rank ahead of unverified
mappings whether forecasts qualify or are cold. Within each group, Auto
prefers normal pools, then pools held by the five-hour window, then pools
with no steerable headroom. A verified held pool can therefore win over
an unverified normal pool without receiving spend-down credit.

Within a tier, lower pressure wins. For a pool ahead of pace the pressure is the amount
ahead. For a pool behind pace it is the negative of the slack Auto can use.
If the five-hour ratio predicts even more stranded allowance, only the
excess above the gap adds credit, bounded by the gap itself. This prevents
double counting and keeps the credit continuous at zero. A five-hour
reading of 80% or more, including a peer reading, holds the pool in a
lower tier with no spend-down credit. Held pools can still serve as a
fallback below the reserve.

When all measured forecasts qualify, Auto caps the credit at
`steerableHeadroomBp = usableWeeklyBp - projectedFixedToResetBp`. Fixed
work consumes the remaining scheduled allowance first. Its projection
uses active fixed sessions, duty cycle, near-term evidence and the observed
weekly rate for the longer tail. A pool with zero steerable headroom is
demoted even if a competing forecast is cold. Otherwise, with incomplete
forecasts Auto compares the same weekly schedules without a fixed-work cap.
Ties within `tieBandBp` go to the lighter load, then to the rotation cursor.
Qualified comparisons include matched peers in the load.

The burn receipt keeps the total-rate scenario for diagnosis.
`projectedUsedAtResetBp` adds the combined hourly rate times the remaining
hours to current usage, bounded by the ledger maximum of 10,000,000 bp.
`projectedSurplusBp` and `projectedOvershootBp` compare that scenario with
the reserve ceiling. The ranking field `coastScoreBp` excludes this
extrapolation because Auto can redirect future helpers.

With a 10% reserve, Claude at 61% with 34 hours left is 1,079 bp behind.
An active fixed rate of 76 bp/hour at full duty projects 2,279 bp after
the longer tail is limited by observed weekly use. That leaves 621 bp
steerable. Even with a total burst rate of 307 bp/hour, its score is −621.
Gemini at 51% with 68 hours left scores −257, and idle Codex at 16% with
144 hours left scores +314. Claude wins until held, then Gemini wins.

### 5. Simulation & replay coverage

- `helper-quota-pacing.test.ts` covers ratio defaults, the 50-point learning
  gate, quantized zero-weekly-delta pairs, cross-reset rejection, cohort
  isolation across CLIs/plans/model groups, weekly-only degradation, and
  unreadable-5h fail-closed behavior.
- `helper-auto-replay.test.ts` replays 5-hour + weekly multi-CLI timelines and
  weekly-only timelines with fake clocks and zero paid runs or CLI calls,
  confirming lower unused allowance at weekly reset, 5-hour hold-back and
  post-reset resumption, and zero exhaustion. The three-pool replay checks
  the same handoff with qualified forecasts and without burn history.

## Deferred

- **Cross-restart persistence of learned pacing ratios:** Currently the
  `QuotaPacingTracker` runs in memory per app session (falling back to the
  cautious default `3` after a restart until 50 points of 5-hour movement are
  observed again). Persisting bounded ratio history to userData (similar to
  `helper-auto-rotation.json`) is deferred so we can first observe real sample
  quality across restarts.
- **User-configurable pacing settings or reserve changes:** Any setting to tune
  pacing aggressiveness, customize thresholds, or relax reserves near reset is
  a user-facing product decision and is deliberately omitted.
- **Unmapped Antigravity models:** Routed Antigravity models map to their
  corresponding bucket group via `antigravityGroupForModel` (matching the
  scoping in #4769). Only when Antigravity runs on an unmapped model or on a
  `'default'` sentinel without a live `resolvedId` does pacing fall back across
  groups to the tightest 5-hour bucket.
- **Unreadable or expired 5-hour buckets:** When a scoped Antigravity bucket
  group carries a 5-hour bucket whose reading was dropped as null, malformed,
  or expired, pacing treats the 5-hour window as unreadable rather than
  promoting under weekly-only rules.
- **Live telemetry calibration of urgency cutoffs:** The `0.75` / `0.50`
  window-utilization thresholds and 14-day half-life are tunable starting
  proposals, not measured live optima.
