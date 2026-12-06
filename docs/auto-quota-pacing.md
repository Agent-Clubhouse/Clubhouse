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
  treated as proof that the 5-hour window is absent; pacing skips promotion for
  that candidate instead.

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
- For weekly-only plans, urgency is `'high'` within 24 h and `'medium'` within
  48 h when `usableWeeklyBp` exceeds the remaining fraction of the 7-day cycle.
- In default routing mode, when pacing narrows the eligible candidate pool to
  an urgent earlier-resetting CLI, `routing.reason` is `'pacing_end_of_week'`.
  In opt-in `reset_aware` budget mode, pacing urgency combines with calendar
  urgency under `'reset_urgency'` while `reserve_only` keeps urgency off.
  Active scheduled provider rules (`scheduled_provider`) continue to win over
  pacing urgency within reserves.
- `HelperRouting.pacing` (and `DecisionCandidate.pacing`) exposes `mode`,
  `windowsPerWeek`, `ratioSource`, `observedFiveHourBp`, `plan`, `modelGroup`,
  `usableWeeklyBp`, `atRiskWeeklyBp`, `remainingFiveHourWindows`,
  `neededFiveHourWindows`, `urgency`, and `promoted`.

### 4. Simulation & replay coverage

- `helper-quota-pacing.test.ts` covers ratio defaults, the 50-point learning
  gate, quantized zero-weekly-delta pairs, cross-reset rejection, cohort
  isolation across CLIs/plans/model groups, weekly-only degradation, and
  unreadable-5h fail-closed behavior.
- `helper-auto-replay.test.ts` replays 5-hour + weekly multi-CLI timelines and
  weekly-only timelines with fake clocks and zero paid runs or CLI calls,
  confirming lower unused allowance at weekly reset, 5-hour hold-back and
  post-reset resumption, and zero exhaustion.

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
