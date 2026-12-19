# Helper Auto routing

An opt-in reset-aware policy with retained provider reserves is implemented for review on a task branch; see [behavior, persistence, limits and validation](https://github.com/Agent-Clubhouse/Clubhouse/blob/3d00d9edfef89e709eadb9aa3f1a0583b05fffa6/docs/helper-auto-reset-implementation.md). It is not a default migration or live activation. The legacy behavior described below continues when that preference is absent or off. The new version deliberately defers burn-rate measurement and offers no automatic reserve relaxation.

**Status: built (#2671):** an explicit `effort` on `start_helper`, presets by `difficulty`, read-only quota, `cli: "auto"`, and the settings audit. Clubhouse Go has locked the stage 2 phone wire in [Phone contract](#phone-contract), which is presets only. Later stages are not locked.

An orchestrator can ask for a helper by difficulty instead of naming a model, and can opt in to letting Clubhouse pick the provider from load and quota. The choice is deterministic, explained, and made once.

Every threshold, cooldown and built-in preset below is a **starting proposal, not a measured value**. They become named constants in one policy module, with comments saying so. Each decision records `policyVersion`, so telemetry can tune them from evidence.

## Precedence

Auto applies only where it is selected, and only to a new helper. It never writes to an existing agent, a saved preference or a current default.

**Is Auto allowed?** Asked only for `cli: "auto"`. The first of these that is set wins:

1. `dispatcher_locked`: always off. (`mcp_off` is kept as a code for older saved decisions and is never sent: the Clubhouse MCP always runs.) See [Where Auto is off](#where-auto-is-off).
2. Project `off`. It can only turn it off, so a cloned repository can't spend another provider's quota. (A persona's `off` did the same until personas were retired in #2901; `scopes.persona` is always null now.)
3. The orchestrator's `orchestration.autoHelpers`.
4. The app setting.
5. Built-in: off.

**Mode** comes from the request only:

| Request | Mode | Provider |
|---|---|---|
| No `difficulty` | `explicit` | Today's path |
| `difficulty`, with or without a named `cli` | `preset` | The named CLI or the orchestrator's own. Never changes. |
| `cli: "auto"` and `difficulty` | `auto` | Chosen across providers. `model` or `effort` alongside it is refused, since they belong to one CLI. |

`cli: "auto"` while Auto isn't allowed is refused, not ignored.

`start_helper` and `list_models` also take the CLI id as `provider` (#2776). `cli` is its older name and still works, `"auto"` included. A call that gives both with different values is refused. A held request still saves `cli`, and telemetry keeps `clubhouse.helper_routing.requested_cli`.

`preset` has no switch. It only changes anything when an orchestrator sends `difficulty`, it stays on one CLI, and an orchestrator can already name any model. This also means turning on a stage 2 setting can't quietly authorize cross-provider routing when stage 4 ships. The limitation: a project `off` stops Auto but doesn't stop presets.

A start that names no CLI, model, effort or difficulty is today's path. Nothing is decided and no `routing` is recorded.

**Each of CLI, model and effort**, highest first:

1. An explicit request argument. A saved Sol choice that Go sends lands here and is authoritative.
2. A mapping cell (`preset` or `auto` only): custom, then built-in.
3. `explicit` mode only: nothing passed, so the CLI's own default and the user's CLI config apply.

`preset` and `auto` have no step 3. With no valid cell they refuse with `no_valid_mapping`.

Personas were retired (#2901), and with them the persona front-matter pin that sat between steps 1 and 2: `start_helper` accepts and ignores `persona`, and says so in `personaNote`. A decision saved before then can still read `persona_pinned` with a `persona` source.

A cell's effort belongs to its model. So an explicit model takes no effort from a preset: it gets an explicit effort or the CLI's default. An explicit effort on a preset's model is checked against that model.


## Difficulty

A closed enum the orchestrator passes. Clubhouse never infers it from the task text and makes no model call to route.

- `easy`: mechanical, well specified, easy to check (a rename, a doc fix, one test).
- `medium`: normal feature or bug work in a known area with clear acceptance.
- `hard`: ambiguous, cross-cutting, concurrency, security or data-loss risk, or a mistake that is costly to catch.

## Mapping

Per provider, difficulty to model and effort, stored in `orchestration-settings` as sparse overrides on built-in presets.

| | easy | medium | hard |
|---|---|---|---|
| Claude | `haiku` / low | `sonnet` / medium | `opus` / high |
| Codex | `gpt-6-luna` / low | `gpt-6.1-terra` / medium | `gpt-6.1-sol` / high |

Cells are app-scope in v1. Reset removes overrides per cell, per provider or for all.

**Validation.** Both model and effort are checked at write and again at resolve, against the CLI's list for its one local login. The effort check is `checkHelperEffort`.

- Live list: a missing model, or an effort that model lacks, makes the cell `stale` (`model_unavailable`, `effort_unavailable`). A good model with a bad effort is still stale, and never runs at a default effort.
- Fallback or unreadable list: the cell is `unverified` and usable, with fallback code `model_unverified`. Verified candidates rank ahead within a tier.
- A cell can have `effort: null` for a model that takes no levels.
- A cell has to name a model. `default` is refused on write and treated as stale if it's saved, because a `hard` task on an unknown default is a silent substitute.

**Which list.** Each CLI has one login, from the environment Clubhouse starts in (provider profiles were removed in #2749), so there is one list per CLI. A write is checked against it, and `choices` are that same list, so a value picked from them is accepted. Cells read with `projectId` or `agentId` use it too.

**Check again.** Settings > Smart routing has a Check again action, for after signing in to a CLI, because nothing notices a login change. It forces each preset provider's app-wide model list once, before cells are built, and forces a quota read, then shows the result. A probe that fails doesn't fail the page. It writes nothing, so there's no audit row, and the revision moves only as for any app-wide read that finds a cell's state changed. It's desktop only. Each provider logs one `core:mcp` line with its list source, model count and outcome.

**Fallback.** Custom cell, then the built-in cell if valid (`builtin_preset`), then the next provider (Auto only, `candidate_skipped`), then a refusal with `no_valid_mapping` naming each cell and reason. Neither mode falls back to the CLI's default model, because a `hard` task on an unknown default is a silent substitute. Saved values are never rewritten. Settings and the phone show a stale cell with Reset.

**Catalog notices** (part of #2889). Existing model reads, including Check again and `list_models`, save successful live handshake catalogs in `helper-model-catalogs.json` under userData. The first snapshot is silent. New visible model ids or a previously offered mapped model disappearing produce one combined toast, with an action opening Settings > Smart routing. Saved and built-in mappings are never changed. Settings already marks a missing saved model as stale. Seen ids and notified missing mappings survive dismissal and restart, so label changes and returning known models are not discoveries. Failed, fallback, empty and older cached reads never replace a baseline. No background probes are added. Canonical resolved identities also deduplicate renamed aliases. The [stage-4 evaluation](https://github.com/Agent-Clubhouse/Clubhouse/blob/3d00d9edfef89e709eadb9aa3f1a0583b05fffa6/docs/helper-auto-stage4-evaluation.md) compares the three predictor families and rejects adaptive activation; stages 1/3 remain the bounded production fallback.

Only enabled providers show notices; reads for disabled providers update history silently. Snapshot and dedupe storage is capped at 1 MiB. An update exceeding that cap is skipped and logged without discarding history or notifying, so returning models cannot become new discoveries through eviction.

**Copilot** (#3085) has presets, so a helper on Copilot can name a difficulty (`preset` mode) and `resolveAutoLevel` covers it. Its built-ins are Copilot's ids for the Claude family: `claude-haiku-5.5` low, `claude-sonnet-5.5` medium and `claude-opus-5.5` high. Its live list (the SDK's models.list) reports each model's levels, though some models report none, and its fallback list reports none at all. A cell for a model with no levels has `effort: null` and is valid; a level on it is refused against a live list. Settings shows "No effort levels" in place of the effort picker for such a model.

Copilot is an Auto candidate of last resort (#3279). Its plan quota cannot be read (`unknown / not_supported`), so it ranks behind every other eligible provider, including a low measured provider or one whose reading failed or became stale. It passes the same enabled, availability, cooldown and valid-mapping checks as the others. `AUTO_CANDIDATE_PROVIDERS` lists the candidates, and the page's `autoCandidate` says the same per provider.

Settings > Smart routing has a separate "Allow Copilot as a last resort" switch, on by default. The app-wide `copilotAuto` setting controls only Auto's choice of Copilot, not explicit Copilot starts, presets, or whether Auto itself is allowed. Turning it off records `auto_disabled` for Copilot. The opt-out is checked again when Auto decides under the start lock, so it also applies to a start still reading candidates or waiting for the lock. It uses the same revision checks, audit and changed event as other Smart selection settings.

## Minimum and maximum (#3044)

Auto has two more levels, `minimum` and `maximum`, mapped per provider like the difficulties and edited in the same table. The order is `minimum`, `easy`, `medium`, `hard`, `maximum` (`AUTO_LEVELS`). Minimum is the cheapest choice, for Clubhouse's own small background steps. Maximum is the strongest.

They are mapping levels only. `start_helper`'s `difficulty` still takes `easy`, `medium` and `hard`, so the helper contract, decision records and telemetry are unchanged.

| | Saved choice | Unset |
|---|---|---|
| `minimum` | Used as chosen, checked like any cell | Uses `easy`, as it resolves now (the person's choice, else its built-in) |
| `maximum` | Used as chosen, checked like any cell | Uses `hard`, as it resolves now |

- **No built-ins of their own.** An app that never sets them behaves as before, and a change to Easy or Hard carries over. A saved minimum or maximum is kept as chosen, even when it matches a built-in, until it's reset.
- **Stale.** A saved one no longer offered falls back to its difficulty, with `builtin_preset`. If that has nothing valid either, it resolves to `no_valid_mapping`. Never the CLI's default.
- **Storage.** Sparse overrides in `orchestration-settings`, next to the difficulties. Files from before have none, so they read unchanged and nothing is migrated.
- **Page and phone.** `cells` has all five levels. An unset minimum or maximum shows its difficulty's cell with `follows: "easy"` or `"hard"` and `custom: null`; `follows` also marks a stale saved one that is using its difficulty. `builtin` is the followed difficulty's built-in. Writes and resets take the level names in `difficulty`; a reset makes it follow again. The phone capability adds `levels`, and `difficulties` stays the three.
- **Resolver.** `resolveAutoLevel(provider, level)` in `services/helper-routing.ts`, with `resolveProviderMinimum` and `resolveProviderMaximum`, returns the model, effort, source, fallback and `follows`, or `auto_not_supported` for a provider without presets and `no_valid_mapping`. Copilot is covered (#3085). It doesn't depend on the Auto provider switch, which only governs choosing between providers.

## Inputs

### Quota

Read token-free, with no prompt. Checked on one login on Claude Code 2.1.312 and codex 0.163.0; an account that is really rate limited and non-subscription logins are fixture-tested only.

- **Codex:** `account/rateLimits/read` on `app-server`, plus `account/rateLimits/updated` from running chat sessions. `primary` can be the weekly window, so windows are classified by duration. `accountId` and `planType` are dropped and never stored.
- **Claude:** the `get_usage` control request with `skip_behaviors`, plus `rate_limit_event` from running chat sessions. The SDK labels it experimental, so shape drift reads as `unknown` and never throws, and a fixture schema check guards the fields we read. Fields are picked by name, because the reply holds many unrelated keys.
- **No plan:** a login with no plan limits is `not_applicable`. Claude says so with `rate_limits_available: false`. Codex says so only as an error, `authentication required to read rate limits`, seen on 0.163.0 with no login and with an API key, so it is matched by its words and a new wording reads as `read_failed`.
- **Reads** run when Auto routes, Settings is open, or a live Codex limit report prompts a full reading, with no background polling. A non-null live `rateLimitReachedType` prompts a read rather than marking a plan window; null and missing fields say nothing. Report-triggered reads share in-flight work, respect failure backoff, run at most once per minute per provider, and skip an already exhausted provider. A recent routine read does not suppress one. Shared in flight, cached 5 minutes, 1 minute backoff after a failure, 3 second budget at route time, keyed by provider. Check again skips the cache and the backoff and waits up to 12 seconds, still sharing a read already in flight.
- **Model-scoped caps** apply only on an exact name match, and only to a choice of that model. A provider's own state leaves them out, since they apply to one model. So a model-scoped cap can be missed, and the UI says so.
- **Claude's other keys** aren't read: `locked_reason` isn't in the SDK's types, so a reported limit on Claude comes from `rate_limit_event` in a running chat session. A terminal session or an idle provider shows `near_limit` at most, never `exhausted`.

| State | Meaning | Routing |
|---|---|---|
| `known` | Under 80% used | Eligible |
| `low` | 80% up to 95% used | Used after headroom and temporarily unmeasured providers, before the last resort |
| `near_limit` | 95% or more used, and the provider hasn't said the limit is reached. Quota remains. | Skipped, our own reserve: `quota_near_limit` |
| `exhausted` | The provider reported the limit reached: a `rejected` status or `rateLimitReachedType` | Skipped: `quota_exhausted` |
| `unknown` | No current reading. `unknownReason`: `not_read`, `stale` (over 15 minutes old), `not_applicable` (for example an API key), `read_failed`, `not_supported` | Never scored. Temporarily unmeasured providers precede `low`; `not_supported` comes strictly last |

The UI and telemetry never say exhausted while quota remains. Used percent alone never produces `exhausted`, even at 100%.

**Which limit sets the state.** The most constrained of the provider's readable windows: weekly, five-hour, and any model-scoped window that matched. That means the highest used percent, with the later reset breaking a tie. `limitingWindow` and `resetsAt` both come from that one window. A reported limit on any window makes the state `exhausted`, with that window's reset. A window past its reset is discarded first. A plan with no such window (this login reports no five-hour window) isn't a missing reading. If a window exists but can't be read, the other one decides and `unreadableWindows` records it. If none can be read, the state is `unknown`.

Every state has `asOf`, and a stale reading keeps its.

`unknown` is never scored, never 0 and never healthy. A provider temporarily without a weekly reading waits while a measured one has headroom, and takes work once every measured one is `low` or out, labeled `unknown_fallback` in `reason` and `quotaBasis`. A provider with no quota reader (`not_supported`, currently Copilot) waits behind those providers and `low` too. Its reason is always `last_resort_unmeasured`, even if it is the only candidate; `quotaBasis` is `unknown_fallback`. Its receipt says plainly that its quota is unknown and no provider with readable plan usage was eligible. The risk is stated, not hidden: when it does get work it may already be spent, and a failed start puts it on the cooldown below. Policy 1 scored unknown as known and recorded `unknown_scored_as_healthy`; old records keep that value.

Percent used is only compared within a provider's own plan. There is no claim of equal cost across providers, and dollar fields aren't used.

### Load

A provider's helpers, across all orchestrators, that are creating, starting or have a live process, plus reservations not yet seen live, recorded as `live` and `reserved` apart. Sleeping, failed and disposed helpers don't count, nor do non-helper agents. Sleeping helpers still count toward the global helper cap. Load is helpers, not consumption: it breaks ties and never outweighs a measured difference in use.

## Selection

A pure function, one decision per start. Inputs that need a CLI are read before the global start lock, and the decision runs under it.

Under that lock, enabled CLIs, the Copilot opt-out and current cooldowns are checked again. Quota is reclassified from the latest cached windows at the decision timestamp, including session updates, stale readings and expired reset windows; this pass never probes or waits on a provider. A provider disabled while preparation was waiting cannot receive the start. Only already-prepared candidates can become eligible: enabling another provider takes effect on the next preparation.

A changed model/effort cell is skipped as `mapping_changed`, rather than launching its old value with the latest revision. Its persisted cell generation is checked too, so changing a cell away and back while a start waits cannot reuse the prepared cohort. If none remain, the refusal invites one fresh Auto request to read the current mappings. Unrelated setting edits do not invalidate an unchanged prepared cell.

All orchestration-settings writers are serialized, and mapping identities use committed snapshots, not models, generations or revisions temporarily visible in the store's attempted-write cache before rename. While an ordinary edit is pending, a start can still use the previous durable mapping; a failed write never becomes a routing identity. Pending Auto/Copilot opt-outs and lower global caps apply immediately, including while queued behind metadata or mapping writes; those writes cannot briefly re-enable or raise a pending restriction. Loosening waits for commit, and a failed restrictive write releases its own pending gate. Concurrent generation initialization waits for the same durable write outcome. A failed initialization, or generation metadata appearing or disappearing while an unchanged cell waits, leaves calibration cold without refusing that valid start. Different known generations still prove a changed prepared cell and are refused.

Policy 3 (#3279) preserves policy 2's plan-consumption balancing (#2887) and adds an unreadable-quota last resort. Nothing in it knows who asked, which provider was chosen last, or the order providers were registered in.

1. Candidates: enabled, available, Auto-eligible, a valid mapping cell, not cooling down. Each runs the user's mapped model and effort for the difficulty; Auto picks the provider only.
2. Drop `exhausted` and `near_limit`. That includes the five-hour window and the mapped model's own window: they are constraints, never added to the weekly figure.
3. **Tier:** `headroom` (a weekly reading, and every counted window under 80%), then `unmeasured` (temporarily no weekly reading), then `low` (some counted window at 80% to 95%), then `last_resort` (`unknown / not_supported`). A mapping that couldn't be checked ranks behind one that could, within a tier.
4. **Pressure:** the weekly percent used, in basis points. Lowest wins. The `unmeasured` and `last_resort` tiers have no pressure: each tier ties within itself.
5. **Ties:** pressures within the tie band, 0 by default, so only equal readings. Among them the lowest load wins, then the rotation.

**Rotation.** Keyed by the sorted set of tied candidates, each a provider (`<provider>:default`, the key used before profiles were removed). The next one after the key this same set chose last, in sorted order. Saved in `helper-auto-rotation.json`, so a restart doesn't hand the next tie to the first provider. It moves only when a decision commits, once the helper exists, so a refused start doesn't take a turn. Within a run it is exact, from memory: decisions the rotation alone settled for one set differ by at most one. Across restarts the saved file is best-effort history, since a failed or unflushed write, an evicted set or an unreadable file brings back an older cursor or none. Each run is still a round robin, so after R restarts the counts differ by at most R + 1, whatever was lost.

**Providers, not accounts.** A candidate's key is its provider, on the one login the local environment has. That's a proxy for a subscription, never more: Auto doesn't tell accounts apart, and never reads credentials, so the record says `accountKnown: false` and claims no per-account accounting. Starting Clubhouse under another login (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) changes the account for the whole app.

**Reset-relative scoring** (`reset_schedule`) is built but off. It subtracts the share of the week gone from the percent used, so a plan that resets sooner is used first. It needs every measured candidate to have a provider-declared seven-day window (Claude's `seven_day`, Codex's 10080 minutes) with a reset inside the coming week, and falls back to weekly use otherwise. The replay tests compare it with the default; it isn't on until that comparison is reviewed.

**Reservations.** Held from the decision, under the lock, by decision id. Bound to the helper once it exists. Counted until reconciled: the helper seen live in a count, after which its row counts it, or an outcome confirming it isn't running (refused, cancelled, failed, left asleep, seen not running), or a change that ends it as a helper (disposed, deleted, removed from the list or released to an ordinary agent, from any surface), released once agent-config accepts it into its config cache. That is not a finished disk write: the flush is scheduled, so a crash before it can bring the row back on launch, while the in-memory reservation is gone either way. A count that misses the helper's row keeps counting the reservation; a missing row is never taken to mean it ended. They never expire by age. The release when a start ends runs outside the lock, but a count reads statuses and reservations in one synchronous pass, so it lands wholly before or after and the helper is counted once either way. In memory only: a quit interrupts every creation and start, live helpers are counted again from their rows, and an interrupted creation is marked failed at launch, so a restart never counts a helper twice. A held approval doesn't reserve, because it decides when approved.

A burst on equal readings spreads by load; a burst on unequal readings goes to the lower one until a newer reading says otherwise, since running sessions report their limits as they go.

**No candidate:** an immediate refusal naming each provider's reason. Nothing is queued. Explicit starts are never blocked by quota or a cooldown, only warned: `start_helper` returns `quotaWarning`, from what is already known, without asking a CLI. A person sees the same words in Needs you, on the Helpers card and in the helper header, and a phone in `startWarning`, `warning` and `routing.warning`.

### Stage 3 groundwork: recorded, not used

Production stage 3 now uses separately qualified **aggregate remaining subscription pressure**, with stage-1 fallback, only for fresh Auto helpers. See [qualification gates, risk policy and simulated chronological results](https://github.com/Agent-Clubhouse/Clubhouse/blob/3d00d9edfef89e709eadb9aa3f1a0583b05fffa6/docs/helper-auto-stage3.md). The following per-helper interval proxy remains diagnostic only; its empirical bands are never admission inputs.

The local decision ledger records an immutable shadow prediction for each fresh Auto decision (part of #2888). `helper-auto-forecast.ts` uses an exact provider, mapped model id, canonical cached-catalog model id, effort, difficulty, **cell generation** and task-profile key. App-wide `mappingRevision` keeps its existing public meaning, but no longer invalidates unrelated calibration cohorts. Each provider/level has a random generation, persisted atomically with mapping edits in `orchestration-settings.json`. Changing a cell, including changing it back, starts cold; unchanged cells survive unrelated edits and restarts. Unset minimum/maximum follow the easy/hard cell's changes; explicit bounds remain independent. Missing or legacy calibration identities stay explicitly cold (`missing_calibration_identity`), never reinterpreted from an old global revision. Historical records remain queryable.

Canonical identity is **cached-catalog evidence, not proof of actual provider execution**. Calibration synchronously peeks only model lists already read by mapping validation: no extra CLI query or refresh. Live catalog evidence must be no more than 24 hours old, not from the future or superseded by a newer observed list. Aliases require a resolved canonical id. Missing, stale, fallback or unresolved identities remain unknown with a closed `calibrationIdentityReason`; unverified mappings and failed generation persistence cannot qualify a cohort. This conservative freshness default bounds alias drift without introducing a background probe or blocking a valid start.

The ledger and existing local-only events record per-window effective sample size and a closed missing-estimate reason (`missing_identity`, `missing_calibration_identity`, `insufficient_samples`, `insufficient_effective_samples`). An unusable baseline has its own reason: `missing`, `not_fresh`, `missing_timestamp`, `future_timestamp`, `stale` or `missing_windows`. Unknown estimates have no expected value, never a zero substitute. Effective size is a finite count (milli-samples in event attributes), not calibrated confidence.

Each window's estimate is a recency-weighted median of at most the latest 32 eligible observations from the preceding 30 days, with a seven-day weight half-life. These bounded defaults retain a recent week-scale signal without allowing old or unlimited samples to dominate. It requires five samples and an effective sample size of at least three. Otherwise the expected burn is unknown, not zero. Qualified estimates also carry weighted 10th/90th empirical quantiles, labeled `weighted_empirical` and nominal 80% (`8000` bp). This is an empirical band, **not calibrated prediction coverage or a confidence interval**. Weekly and five-hour windows are separate, in basis points of that provider's own plan. Tokens and dollars are never converted to quota.

**Measurement limit.** These estimates predict a **whole-login subscription interval proxy**, not measured per-helper consumption. They require a fresh, reset-qualified decision baseline, a successfully completed first run with complete scoped and deduplicated turn usage, an exact observed model/provider match, and a later successful quota timestamp after completion. Known overlapping helpers or pending starts, reuse, model changes, failed or cancelled runs, unfinished turns or turns stopped for anything other than normal completion, incomplete usage, reset crossings and decreasing readings are excluded. A restart invalidates unfinished measurement intervals, not recorded predictions or completed history. Outside and parent activity still cannot be separated, so every observation explicitly carries `attribution: whole_login_unknown`. An outside burst may increase proxy error; it is never assigned to the helper as measured burn.

Later demand-driven quota reads append one observation and signed error (observed minus predicted) to the same ledger entry. They do not update a prediction, start a probe, poll, spend tokens or affect eligibility, reserves, load, rotation or routing. Observations retain both the provider timestamp and local `availableAtMs`: training requires availability **strictly before** the next decision, so delayed or ambiguous equal-time observations cannot leak into its prediction.

The existing bounded local-only `clubhouse.helper.forecast` event includes a usable chronological report per exact cohort/window, over at most the latest 500 decisions within 30 days: unknown predictions, pending outcomes, excluded intervals, missing windows, evaluated point/band counts, held-out MAE, signed bias, empirical coverage, mean band width and mean interval score. Numeric error/coverage metrics are absent until an applicable qualified prediction has an observed outcome. Reports score immutable earlier predictions, never refit on their outcomes. Interval score is width plus ten times the distance outside a nominal 80% band (the standard interval-scoring penalty, not a burn coefficient). Every report says `qualification: shadow_proxy_only`. Counts and errors keep the same consent gate, event budget, local-only destinations and ledger retention. No prompt content is read or recorded; nothing new is exported or added to the phone contract.

Chat completion keeps its existing usage and outcome record; a later process-exit notification does not emit another outcome. A chat-to-terminal fallback remains a live ledger join until the terminal exits. Terminal wakes reopen unusable interval evidence, never reuse a previous chat run's completed measurement, and recording-off clears these live pins without writing.

The chronological replay harness exercises the production reporting and availability rules. Stationary simulated cohorts require zero held-out error after five cold starts; a simulated outside burst reports its full 600 bp proxy error and missed band. These are fixture tolerances, not live accuracy claims. **Legacy per-helper interval-proxy activation remains off**: there is no switch for those proxies, `AUTO_USE_BURN_FORECASTS` keeps their default off, and their replay checks byte-for-byte unchanged decisions. Production separately supplies qualified aggregate remaining-pressure inputs under the existing Auto setting; its coverage, admission/reserve policy and rollout/rollback gates are documented in [stage 3](https://github.com/Agent-Clubhouse/Clubhouse/blob/3d00d9edfef89e709eadb9aa3f1a0583b05fffa6/docs/helper-auto-stage3.md). No live qualification data or synthetic paid probes were collected. Do not enable the internal experiment on interval proxies.

**One decision.** Routing never runs again for that helper. A wake reuses its saved CLI, model and effort and resumes its session. A quota change, rate limit or failure after the task is delivered never moves it. If a saved model has gone, the wake fails or falls to the CLI default as any agent does, and is reported.

### Quota pools inside one CLI (#5689)

A CLI whose usage reading reports two or more groups of limits (Antigravity's "Gemini Models" and "Claude and GPT models") offers one candidate per group, called a pool. Pools come from the reading's groups, not from a list of CLIs, so any CLI that reports groups gets them. A CLI with no groups, or one, stays a single candidate with its old key and record.

- **Home pool.** The pool the preset model is in keeps the preset cell and the key `<provider>:default`. When that model's pool can't be determined, the CLI stays one candidate, as before.
- **Other pools.** Key `<provider>:pool:<group>`. Each runs the first model in the CLI's live list that is not hidden, not `default`, offered for presets, and certainly in that pool. A model whose pool can't be determined is never picked. A pool with no such model is not a candidate, and the decision record lists it with `excluded: "no_valid_mapping"`. With no live list there are no other pools. The record of a start on another pool has `routing.source` `{provider:"auto", model:"auto", effort:"cli_default"}` and `resolved.effort` null: the model is Auto's pick, and the CLI chooses the effort.
- **Ranking.** Pools and CLIs are candidates of the same policy, with the same tiers, pressure and ties. A pool's quota is its own group's windows.
- **Not used yet.** A pool whose every limit reads 0% with no reset time and no reached limit hasn't been used, so its room is unknown, not 100%. It reads `unknown` with `unknownReason: "not_read"`, ranks in the `unmeasured` tier behind every candidate known to have room, and gets at most one trial start per stale window (15 minutes). Until a new reading shows use, it is then skipped as `quota_incomplete`. It also doesn't count in the CLI's overall reading while another pool has been used.
- **Per CLI still.** Cooldowns, enablement and the Auto policy settings are the CLI's: a cooling CLI has no pool in the running. The quota stall notice is per CLI too.
- **Shown.** Settings > Smart routing has a line per pool under the CLI's quota line. The routing description names the pool after the model, and `routing.pool` holds its group name. Each pool is a separate entry in the local decision record's `candidates`, with `pool`. No telemetry attribute is added.

## Failures

Classified from existing signals: `auth_required`, `account_issue`, `rate_limited`, `isLoginRequiredError` and spawn failures.

| Class | Signal | Cooldown (Auto only, per provider) | Retry |
|---|---|---|---|
| `auth` | Login required, account issue | 10 minutes | Allowed before delivery |
| `quota` | `rate_limited` | Until `resetsAt`, else 30 minutes. The error alone does not mark the plan exhausted. A fresh reading with room can end the cooldown early. | Allowed before delivery |
| `availability` | Spawn failed, missing binary, model rejected | 5 minutes | Allowed before delivery |
| `task` | Anything else after delivery: tool failure, context overflow, exit | None | Never |

- A failed start can exclude a provider whose quota is unknown, but only for `auth`, `quota` or `availability`, and only for that cooldown. Unknown quota alone never excludes.
- A `quota` or `auth` error after delivery sets the cooldown for future starts. That helper isn't moved or retried.
- Cooldowns are fixed and in memory, and kept per class, so a later failure never shortens another class's cooldown.
- A successful read from Check again ends an `auth` cooldown older than that read, for the same provider. It takes a reading with windows, since Codex also answers `not_applicable` when logged out, so an API-key login waits out its cooldown. `quota` and `availability` cooldowns stay, and a failed read clears nothing.
- **No retry on another provider.** A worktree is set up for one CLI when it's created: its instructions file, skills and config follow that CLI's conventions. So a failed spawn isn't moved. It fails as any helper does, with its task saved for `wake_helper`, and the cooldown keeps the next start off that provider. `retried_after_spawn_failure` is not used.

## Context window

Auto adds no rule to #2660's context setting:

- A saved choice is per CLI and model. A model change keeps one the model offers and clears one it doesn't. A CLI change clears it.
- At launch, `contextWindowForLaunch` clears a refused choice and keeps, without passing, one it can't check. Both emit the `context_window_not_applied` notice.

v1 has no context column and `start_helper` has no context argument, so the only case was a persona supplying a choice against the model Auto picked, which can't happen since personas were retired (#2901). It is reported as `routing.context.status`: `none`, `applied`, `reset` or `not_applied`. A wake doesn't change the model, so it adds no case.

`status` is a code with no text of its own. The words come from #2660's existing `contextWindowNotice`, `contextWindowReset` and `context_window_not_applied` notice, so a client shows those and doesn't add a second warning.

Effort follows the same idea more simply: any change of model or CLI clears it, whatever happens to the context choice, and changing the context choice leaves effort alone. Both are passed at launch, and a launch that drops the context choice still passes the effort.

## Explanation

`start_helper` and `list_helpers` return `routing`, saved on the helper and shown on the Helpers card and helper header. It describes the decision, not live quota, and is absent on helpers started before this. `balanced` is false for anything but `auto`, so nothing claims Auto balanced a helper an explicit argument decided.

```json
"routing":{"mode":"auto","balanced":true,"decidedAt":"…","policyVersion":1,
 "requested":{"provider":"auto","model":null,"effort":null,"difficulty":"hard"},
 "resolved":{"provider":"codex-cli","model":"gpt-6.1-sol","effort":"high","difficulty":"hard"},
 "source":{"provider":"auto","model":"builtin_mapping","effort":"builtin_mapping"},
 "reason":"lower_load","fallback":"none","quotaBasis":"known","skipped":{},
 "load":{"claude-code":2,"codex-cli":0},
 "quota":{"codex-cli":{"state":"known","limitingWindow":"weekly","asOf":"…"},"claude-code":{"state":"unknown","unknownReason":"read_failed","asOf":null}},
 "context":{"status":"none"}}
```

Stable codes:

- `reason`: `explicit_request`, `persona_pinned`, `preset_on_cli`, `only_candidate`, `lower_pressure`, `lower_load`, `fair_rotation`, `better_quota_tier`, `unknown_fallback`, `last_resort_unmeasured`. Policy 1's `sticky` and `default_order` stay readable on old records.
- `decisionId`: for an Auto decision, its id, shared by its reservation and its #2747 decision record.
- `fallback`: `none`, `builtin_preset`, `candidate_skipped`, `model_unverified`, `retried_after_spawn_failure`.
- `source`: `request`, `persona`, `auto`, `orchestrator`, `custom_mapping`, `builtin_mapping`, `cli_default`.
- `skipped`, per provider: `cli_disabled`, `cli_unavailable`, `auto_disabled`, `auto_not_supported`, `no_valid_mapping`, `mapping_changed`, `cooling_down`, `quota_near_limit`, `quota_exhausted`.
- `auto.reason`, when Auto is off: `not_enabled`, `project_off`, `orchestration_off`, `dispatcher_locked`. `mcp_off` stays in `autoOffReasons` as a code only and is never sent.

MCP calls the provider `cli`, as `start_helper` does.

## Telemetry

Closed allowlists in `src/shared/telemetry/attributes.ts`, with no prompts, secrets or raw config.

Stage 2 lists only `explicit` and `preset`, its three reasons and its fallbacks. The rest come with their stages.

- `clubhouse.helper.routed`: reuses `orchestrator` (resolved), `modelFamily` and the schema 2 bounded canonical `clubhouse.model.exact` enum (unknown/custom ids become `other`, never raw config) and `outcome`. Adds requested CLI, difficulty, mode, effort, preset (`builtin`, `custom`, `none`), config source, reason, fallback, load bucket, quota state (the five above), limiting window, staleness bucket, `quotaBasis`, failure class and `policyVersion`.
- `clubhouse.helper_routing.changed`: action (`set`, `toggle`, `reset_cell`, `reset_provider`, `reset_all`), surface and outcome.
- Add `orchestration` to `SETTINGS_KEYS`. `SAVE_ORCHESTRATION_SETTINGS` emits nothing today.

### Decision, outcome and usage records (#2747)

Eight events, all `localOnly`: they go to the local recording (`~/.clubhouse/logs/telemetry-*.jsonl`) at the default level and are never handed to an export destination, whatever its level or preset. Exporting any of it later is a separate decision. `clubhouse.helper.routed` stays the one exportable summary. Nothing here reads a prompt, task text, path, account name or credential, changes routing, probes a provider or spends tokens.

| Event | Written when | Carries |
| --- | --- | --- |
| `clubhouse.helper.decision` | A routing decision, accepted or refused. A refusal has no helper | Decision id, mode, outcome, policy version, requested and resolved provider, model (hash plus family), effort, difficulty, task profile, mapping revision and fingerprint (hashes), mapping kind, counts of candidates and eligible ones, thresholds in force, cooldown counts, tie inputs |
| `clubhouse.helper.decision.candidate` | One per registered provider of a decision, at most 8 | Eligibility and exclusion code, mapped model and effort and whether verified, load split into `live` and `reserved`, quota state, source, reading time and freshness, unknown reason, weekly and 5-hour used basis points and reset times, policy score inputs, rank, chosen |
| `clubhouse.helper.spawn_result` | The decision became a helper or didn't | `started`, `left_asleep`, `spawn_failed` (with cooldown kind), `creation_refused`, `cancelled`; whether the provider and model that launched differ from the decision; decision age |
| `clubhouse.helper.reuse` | A wake or resume | The earlier decision's id and age. It is never a new decision; `decision_known=false` when the ledger has none |
| `clubhouse.helper.usage.sample` | After each finished turn of a helper run, and once or twice at its end | Token figures with source, scope, dedup rule and completeness |
| `clubhouse.helper.outcome` | The run ended, or the helper was disposed | Outcome, duration, turns, turns with no usage, auth, rate limit and exceeded-quota errors seen, samples dropped |
| `clubhouse.helper_quota.sample` | A token-free plan-limit read finished | See below |
| `clubhouse.helper.forecast` | A completed shadow prediction can be evaluated against a later quota read | Exact decision join, usage sample count, whole-login interval attribution, exclusion reason, observed interval delta and signed prediction error when available |

Conventions that hold for every field:

- Decision quota evidence includes other-duration windows and explicit provider-reported exhaustion flags. Only model-scoped windows matching the mapped model count; an unrelated model's exhausted cap is not reported as this candidate's exhaustion. Arbitrary other-window names, project paths and raw provider error messages are not logged.
- **Absent is unavailable. Zero is a reported zero.** A quota with no reading has no percent attribute, not `0`. A provider that reports no reasoning tokens has no `reasoning_tokens`.
- Percentages are basis points of the provider's own plan window (4200 is 42.00%), times are epoch milliseconds, ids are hashed by the facade with the install's secret salt. A model is `model_hash` (different mapped models stay distinguishable, the id is not recoverable) plus the closed `clubhouse.model.family`. The same applies to the mapping revision and fingerprint, so two decisions on the same mapping compare equal.
- Tokens are never turned into a subscription percentage, and neither are dollars. Used percent is only the provider's reading.
- The contract routing fills in is `src/shared/telemetry/helper-usage-contract.ts`. Anything policy-specific is optional, so a policy that has no score, tie band or reservation expiry leaves them out.

#### Local and export policy, per field

Today every field of these eight events is local-only: written when local recording is on at the standard level or above (the default), never exported, and not tied to any destination's level or preset. They follow the same consent gate as every other signal: local recording off, nothing is produced (and the ledger is not written). The `localOnly` option on `tel.event` is what enforces it; it is tested against both the live and the start-up-buffered export paths.

If a field is ever exported, it is a deliberate per-field change, not a default. Closed-enum fields (mode, outcome, reason, exclusion code, spawn result, outcome class, completeness, dedup rule, scope) are the only candidates. These stay local: used percentages and reset times, the model hash, mapping revision and fingerprint, token counts, ids and their hashes, anything with a time, and every number a quota reading carries.

#### Joining

The base folder (`~/.clubhouse`, or `~/.clubhouse-dev` in development) keeps `helper-decisions.json`, a small ledger that maps a helper id to the decision that started it. It holds ids, resolved mapping inputs and additive shadow predictions, run evidence and interval observations, never content. While the app runs, an entry whose helper has a run open, or whose start has no result yet, is never evicted. A start with no result is kept until routing reports one or a run begins (which proves it started); past 200 such starts the oldest are marked `orphaned`, which is an explicit unknown that still joins. Entries of helpers that are not running are kept 30 days, at most 500, oldest first. After a restart no run survives, so every entry is inactive and a start the previous run never resolved is `orphaned`. A helper missing from the ledger (evicted, started while telemetry was off, or the file lost) is an explicit unknown: its events say `helper_decision.known=false`. Writes are atomic, coalesced and serialized, and a failed write is reported once without affecting anything. Invalid core join fields drop a persisted entry; malformed additive calibration or forecast fields are omitted, keeping the historical join readable without inventing a usable cohort.

Join on the hashes:

- `clubhouse.helper_decision.id_hash`: decision, candidates, spawn result, reuse, usage samples and the outcome.
- `clubhouse.agent.id_hash`: the helper (its agent id), the same value other agent events carry.
- `clubhouse.helper_run.id_hash`: one actual run. A wake starts a new run on the same decision. It is not the provider's session id, which a resume can reuse. `native_resumed` only says whether the provider continued an earlier session.

Disposal waits for the session to end before the run is closed, so the last turn's usage is still joined, and the ledger entry is kept after disposal.

#### Usage samples

One sample per finished turn, deduplicated by the turn id, and a closing sample from the provider's running total. **Use one kind, not both: turn samples and the closing sample are separate readings of the same run.** A run is capped at 200 turn samples; anything past that is counted in `usage_samples_dropped`.

| Field | Meaning |
| --- | --- |
| `source` | Who did the arithmetic: `provider_turn` (the provider's own figure for one turn), `summed_calls` (our sum of per-call figures, the Copilot SDK), `cumulative_delta` (our difference of two running totals, Codex), `provider_session_cumulative` (the provider's running total as last reported), `unknown` (a driver that declared no `usageSource` and has no known method; see [usage-attribution.md](usage-attribution.md)) |
| `scope` | `main` is the helper alone, `inclusive` also counts its subagents, `unscoped` means the driver did not say. Never add samples of different scope |
| `dedup` | `turn_id`, `thread_cumulative`, or `none` when repeats could not be told apart. Without a turn id a turn is one start and its end: two turns with equal figures are two turns, and only a second end for a turn already closed is dropped |
| `baseline` | Closing samples only. `run`: the total is this run's own. `lifetime`: the run resumed a native session, whose total carries earlier use, so the run's share is unknown from this sample (the turn samples are the run's measured use). `after_reset`: the total went down mid-run (/clear, compaction), so it covers only what came after |
| `completeness` | `complete` (input and output reported), `partial`, `none` |
| `reset` | A running total went down (a reset or compaction). No delta is claimed |

What each provider gives, as of this source:

| Provider | Turn | Running total | Notes |
| --- | --- | --- | --- |
| Claude Agent SDK | Main loop of the turn (`main`) | Per-model totals of every query-pipeline call: main loop, subagents, sidechains, compaction (`inclusive`) | Scope is the SDK declaration of the result message in the pinned `@anthropic-ai/claude-agent-sdk` 0.3.336; it leaves out helper calls outside the query pipeline (token-count probes) and counts auto mode's permission classifier only where it is billed, the totals are estimates, a resume carries earlier totals (`lifetime`) and /clear resets them. `input` includes cache reads and writes. No reasoning figure, so it is absent |
| Claude stream-json | Same figures | Same figures | No such declaration for this transport, so scope is `unscoped` |
| Codex | Difference of the thread's running totals (`cumulative_delta`) | One total per thread, with the thread id; a thread a subagent tool call named is flagged `subagent`. No scope is claimed: the pinned protocol types don't say whether a thread's total excludes the threads it spawned, so the closing sample is `unscoped` (and `subagent_excluded`) and no inclusive sum is made | A total that goes down leaves that figure out of the turn instead of showing zero |
| Copilot SDK | Our sum of the turn's `assistant.usage` calls, subagents included (`summed_calls`, `inclusive`) | Our sum over the session (`summed_calls`, `inclusive`) | A figure no call reported is absent. No per-call id, so calls cannot be deduplicated |

Parent and helper are never added: a helper's usage is its own run. The session transcript reader (`getSessionSummary`) counts each message once even though Claude writes one record per content block, keeps the usage of tool-only and thinking-only messages, and marks `tokenUsage` as `partial` when a message has none or repeated records disagree. A conflicting message keeps the highest figure per field, which may match no actual record, so it is flagged and must not be used as a measured sample.

#### Plan-limit samples

`clubhouse.helper_quota.sample` is written when a token-free read has finished, on the provider's first reading, when its state changes, when a window moved by one point or its reset time changed (at least 5 minutes after the last sample), and otherwise at most every 15 minutes. At most 12 an hour per provider. There is no timer: only reads that demand already causes are sampled.

`weekly_delta_bp` and `five_hour_delta_bp` are the change since the previous sample, labelled `observed`: they appear only with positive evidence of one reset window, meaning both readings carry a reset time and the two are equal. If either reading lacks a reset time there is no delta and no `reset_between` either, since nothing is proven. `reset_between=true` marks a window whose reset time changed, with no delta claimed. They cover the whole login. Use outside Clubhouse is in them and cannot be told apart from helper use, so per-helper burn is attributable only from usage samples.

#### Limits

At most 2000 helper events an hour in total, so a burst of starts cannot crowd out other signals (the recorder allows 10,000 log records an hour in all). Past it they are dropped and counted in memory. Per decision: 1 event plus at most 8 candidates. Per provider: 12 quota samples an hour. Per run: 200 turn samples plus at most 3 closing ones.

#### Reading the logs

Fairness is measured against eligibility, load and quota; round robin is not assumed. Examples with `jq`, over `telemetry-*.jsonl`:

```sh
cd ~/.clubhouse/logs   # or ~/.clubhouse-dev/logs

# Choices by provider
jq -r 'select(.t=="event" and .name=="clubhouse.helper.decision" and .attrs["clubhouse.helper_decision.outcome"]=="chosen" and .attrs["clubhouse.helper_routing.mode"]=="auto") | .attrs["clubhouse.orchestrator"]' telemetry-*.jsonl | sort | uniq -c

# How often each limit excluded a provider
jq -r 'select(.name=="clubhouse.helper.decision.candidate" and .attrs["clubhouse.helper_candidate.excluded"]!="none") | .attrs["clubhouse.helper_candidate.excluded"]' telemetry-*.jsonl | sort | uniq -c

# Per decision: who was eligible, their load and quota, and who was chosen
jq -c 'select(.name=="clubhouse.helper.decision.candidate") | [.attrs["clubhouse.helper_decision.id_hash"], .attrs["clubhouse.orchestrator"], .attrs["clubhouse.helper_candidate.eligible"], .attrs["clubhouse.helper_candidate.load_live"], .attrs["clubhouse.helper_candidate.load_reserved"], .attrs["clubhouse.helper_quota.state"], .attrs["clubhouse.helper_quota.weekly_used_bp"], .attrs["clubhouse.helper_candidate.chosen"]]' telemetry-*.jsonl

# Chosen with an unknown quota
jq -r 'select(.name=="clubhouse.helper.decision.candidate" and .attrs["clubhouse.helper_candidate.chosen"]==true and .attrs["clubhouse.helper_quota.state"]=="unknown") | .attrs["clubhouse.orchestrator"]' telemetry-*.jsonl | sort | uniq -c

# Whether the anchor held (tie reason)
jq -r 'select(.name=="clubhouse.helper.decision") | .attrs["clubhouse.helper_routing.reason"]' telemetry-*.jsonl | sort | uniq -c

# Local chronological proxy reports (null is unavailable, not zero).
# The five-hour report uses the same keys with five_hour_ instead of weekly_.
jq -c 'select(.name=="clubhouse.helper.forecast") | .attrs as $a
  | {decision:$a["clubhouse.helper_decision.id_hash"], provider:$a["clubhouse.orchestrator"],
     generation:$a["clubhouse.helper_forecast.calibration_revision_hash"], canonicalModel:$a["clubhouse.helper_forecast.calibration_model_hash"],
     identity:$a["clubhouse.helper_forecast.identity_reason"], qualification:$a["clubhouse.helper_forecast.qualification"],
     weekly:{decisions:$a["clubhouse.helper_forecast.weekly_decisions"], unknown:$a["clubhouse.helper_forecast.weekly_unknown"],
       evaluated:$a["clubhouse.helper_forecast.weekly_evaluated"], pending:$a["clubhouse.helper_forecast.weekly_pending"],
       excluded:$a["clubhouse.helper_forecast.weekly_excluded"], missingWindow:$a["clubhouse.helper_forecast.weekly_missing_window"],
       maeBp:$a["clubhouse.helper_forecast.weekly_mae_bp"], biasBp:$a["clubhouse.helper_forecast.weekly_bias_bp"],
       bands:$a["clubhouse.helper_forecast.weekly_intervals"], empiricalCoverageBp:$a["clubhouse.helper_forecast.weekly_coverage_bp"],
       meanWidthBp:$a["clubhouse.helper_forecast.weekly_width_bp"], intervalScoreBp:$a["clubhouse.helper_forecast.weekly_interval_score_bp"]}}' telemetry-*.jsonl

# Failure rate by chosen provider and model: join spawn results to decisions
jq -s 'map(select(.t=="event")) as $e
  | ($e | map(select(.name=="clubhouse.helper.decision")) | map({key: .attrs["clubhouse.helper_decision.id_hash"], value: [.attrs["clubhouse.orchestrator"], .attrs["clubhouse.helper_decision.model_hash"]]}) | from_entries) as $d
  | $e | map(select(.name=="clubhouse.helper.spawn_result")) | group_by($d[.attrs["clubhouse.helper_decision.id_hash"]])
  | map({chosen: $d[.[0].attrs["clubhouse.helper_decision.id_hash"]], total: length, failed: map(select(.attrs["clubhouse.helper_spawn.result"]=="spawn_failed")) | length})' telemetry-*.jsonl
```

## Auditing settings changes

One `clubhouse.audit.setting` event per change or refusal, in the local telemetry record (#2920, `docs/telemetry-otel-spec.md` §6.13). Its key, and its old and new values where they may be kept, are in the event's local-only detail, which no export destination gets. Nothing in the app shows it. Until #2920 part three this was `settings-audit.jsonl`, which is no longer written.

**A row** has `surface`, `actorId` when an agent asked, `scope` (`app`, `project`, `agent`), `targetId`, `key`, `before` and `after` or `changed: true`, `outcome` and `code`. It uses agent and project ids. Where only a path is to hand, as with project defaults, `targetId` is a short hash of it, never the path.

**Values.** Only through a per-key format. `value` keeps a boolean, a whole number, or a short word or id. Anything longer or odder, even on a `value` key, is only `changed: true`. `changed` keys never keep a value: names, commands, env, MCP config, instructions, permissions. In a settings store, a boolean is kept, other keys need the store to name them, and the rest are `changed: true`.

**Who asked** comes from `withSettingsSurface` at each entry point: `ui` from `withValidatedArgs`, `mcp` with the agent's id from the tool registry, `mobile` (a phone) or `annex_desktop` (another computer controlling this one, #3205) from the command service, `cli` from the CLI endpoint, `persona` around applying one. An explicit `dispatcher` comes from its controls. Nothing set means `system`, which is Clubhouse itself. An IPC handler not using `withValidatedArgs` also reads `system`.

**What it covers,** hooked where settings are written, so a new way to reach a writer is covered:

| Scope | Writer | Keys |
|---|---|---|
| Agent | `updateDurableConfig` | Exhaustive by type. Bookkeeping (`lastSleep`, session ids) is left out |
| Agent | `updateDurable`, `saveAgentIcon`, so appearance too | Name, color, emoji, icon |
| Agent | `setOrchestrationPolicy`, `turnOffOrchestration`, the persona layer carried at a switch | Each policy field, refusals too |
| Agent | Instructions, permissions, MCP binding instructions and disabled tools | Changed only |
| Project | `projectStore.update`, so appearance too | Color, CLI, name, emoji, icon |
| Project | `writeProjectAgentDefaults` and `updateProjectAgentDefaults`, including reset | Exhaustive by type |
| Project | Reset | Changed only |
| App | Every `createSettingsStore` that holds a person's choices | Top-level keys |
| App | Helper presets and Auto | Each cell and switch, refusals too |
| App | The asset catalog (`asset-catalog/store.ts`): new assets, revisions, names, deletions | Changed only, by asset id, refusals too |

`settings-audit-inventory.test.ts` pins this: a new settings store has to report or be named as not settings, and the writers and entry points are checked. **Not settings:** `annex-ports.json`, `finished-quick-agents.json`, `project-state.json`, `usage-quota-history.json`.

**Not covered:** the renderer's own stores such as keyboard shortcuts, plugin storage, files edited by hand, and the Dispatcher's control calls, which have their own audit event (`clubhouse.audit.dispatcher_control`). Project pin and inactive state isn't treated as a setting. A store's save records a key's value as saved, which can include neighbours saved at their defaults, as `docs/settings-read-mcp.md` describes.

## Phone contract

Stage 2 is locked from the phone side. Auto UI waits for the stage 4 capability. On the phone the provider is named `provider`.

App-wide preset editing from the phone is in scope.

**Capability.** `helperRouting:{version:1,modes,scopes,quota,commands,difficulties,reasons,fallbacks,skipped,quotaStates,unknownReasons,cellStates}`. It advertises only what is implemented and usable, so a client keys on these fields and can't offer Auto early. Absent means an older desktop: hide the UI and expect no `routing` on helpers.

| Stage | `modes` | Writable `scopes` | `quota` | Also added |
|---|---|---|---|---|
| 1 | Capability absent | | | Nothing on the phone. `effort` is MCP only. |
| 2 | `explicit`, `preset` | `app`: cells and reset only | `false` | `helperRouting.update`, `GET helper-routing` without `auto`, helper `routing`, `helperRoutingRevision` |
| 3 | `explicit`, `preset` | `app` | `true` | Provider `quota`, `quotaStates`, `unknownReasons` |
| 4 | `explicit`, `preset`, `auto` | `app`, `project`, `agent` | `true` | `auto` block, `auto` in `helperRouting.update`, `orchestration.autoHelpers` |
| 5 | No change | | | |

**Read:** `GET /api/v1/mobile/helper-routing?projectId=&agentId=`, both optional, narrowing the scope.

```json
{"version":1,"revision":"r12",
 "auto":{"effective":false,"source":"project",
  "scopes":{"app":{"value":true,"editable":true},
   "project":{"value":"off","choices":["off",null],"editable":true},
   "persona":{"value":null,"editable":false},
   "agent":{"value":null,"editable":true}}},
 "providers":{
  "codex-cli":{"autoEligible":true,
   "quota":{"state":"known","source":"cli_query","asOf":"…","weekly":{"usedPercent":41,"resetsAt":"…"},"fiveHour":null},
   "choices":{"source":"live","asOf":"…","models":[{"id":"gpt-6.1-sol","label":"…","efforts":["low","high"]}]},
   "cells":{"hard":{"effective":{"model":"gpt-6.1-sol","effort":"high"},"source":"builtin","state":"valid",
     "custom":null,"builtin":{"model":"gpt-6.1-sol","effort":"high"},"editable":true},
    "medium":{"effective":{"model":"gpt-6.1-terra","effort":"medium"},"source":"builtin","fallback":"builtin_preset","state":"stale","staleReason":"model_unavailable",
     "custom":{"model":"gone","effort":"high"},"builtin":{"model":"gpt-6.1-terra","effort":"medium"},"editable":true}}},
  "copilot-cli":{"autoEligible":true,"autoCandidate":true,"quota":{"state":"unknown","unknownReason":"not_supported","asOf":null},
   "choices":{"source":"live","asOf":"…","models":[{"id":"claude-haiku-4.5","label":"Claude Haiku 4.5","efforts":[]}]},
   "cells":{"easy":{"effective":{"model":"claude-haiku-4.5","effort":null},"source":"custom","state":"valid",
     "custom":{"model":"claude-haiku-4.5","effort":null},"builtin":{"model":"claude-haiku-5.5","effort":"low"},"editable":true},…}},
  "other-cli":{"autoEligible":false,"reason":"auto_not_supported","quota":{"state":"unknown","unknownReason":"not_supported","asOf":null},"cells":null}}}
```

A cell with nothing valid has `effective: null`. `autoEligible` says whether a provider has presets, and `autoCandidate` whether `cli: "auto"` can choose it (Copilot: true as a last resort, #3279). The additive `enabled` and `available` booleans on an eligible provider report the two checks Auto makes (`cli_disabled`, `cli_unavailable`) so Settings can mark a provider whose presets are saved for later (#3605); absent on older desktops, and reading them changes no routing. The additive `copilotAuto` boolean in settings says whether the person allows that fallback; absent on older desktops. Capability fields `lastResortCandidates: ["copilot-cli"]` and `copilotAuto: true` advertise this policy and the app-wide toggle. With `agentId`, stage 2 also returns `agent:{usable,reason?}`, where `reason` is `dispatcher_locked` or `orchestration_off`. The `auto` block appears from stage 4 and `quota` from stage 3. `source` under `auto` is `agent`, `project`, `app`, `default`, `mcp_off` or `dispatcher_locked`, and `auto.reason` is set whenever `effective` is false.

**Revisions.** The full snapshot has `helperRoutingRevision`, and a `helper_routing:changed` event carries `{revision}`, so an open or cached page knows to refetch. The revision moves when a saved value changes, when an app-wide read finds that a cell's state changed, or when something that decides Auto changes: a project's `off` from any surface, an orchestrator's switch, or Clubhouse MCP. It doesn't move for a quota sample, and no snapshot is broadcast for one. It is opaque to a client. A list changing doesn't make a write stale: only a saved value does.

**Quota freshness** is pulled. See `docs/mobile-control-v1.md#quota` for the rule: the smallest `refreshAfterSeconds` across providers, at least 5 seconds, with age measured from a `serverTime` anchor on suspend-aware monotonic time, never the phone's clock.

**Labels.** `GET helper-routing` returns `labels`, keyed by code family, and helper settings add `display:{summary,reason,fallback}` with the resolved text, and `quota` from stage 3. So the desktop owns the words. A bare `GET helper-routing`, with no `agentId` or `projectId`, returns every label family, so a client can cache labels once per revision for code-only helper and Needs you rows. Precedence for a client: `display`, then `labels`, then `labels.unknownCode`, then its own generic "Other". The snapshot carries codes only.

| Family | Code | Text |
|---|---|---|
| reason | `explicit_request` | You or the orchestrator chose this |
| reason | `persona_pinned` | Set by the persona |
| reason | `preset_on_cli` | From the helper settings for this difficulty |
| reason | `only_candidate` | The only provider available |
| reason | `lower_pressure` | Less of this provider's weekly limit is used |
| reason | `lower_load` | Fewer helpers running on this provider |
| reason | `fair_rotation` | Its turn among providers with the same usage |
| reason | `better_quota_tier` | This provider has more of its limit left |
| reason | `unknown_fallback` | Its usage couldn't be checked, and the others are getting close to their limits |
| reason | `last_resort_unmeasured` | Its quota is unknown. No provider with readable plan usage was eligible |
| reason | `sticky` | Stayed on the provider chosen last |
| reason | `default_order` | No reason to switch |
| fallback | `builtin_preset` | The saved choice is no longer offered, so the default was used |
| fallback | `candidate_skipped` | Another provider was skipped |
| fallback | `model_unverified` | The model list may be out of date, so this couldn't be checked |
| fallback | `retried_after_spawn_failure` | Started on another provider after the first failed to start |
| skipped | `cli_disabled` | Turned off in Settings |
| skipped | `cli_unavailable` | Not available on this computer |
| skipped | `auto_not_supported` | Auto doesn't support this provider yet |
| skipped | `auto_disabled` | Turned off for Auto in Settings |
| skipped | `no_valid_mapping` | No choice for this difficulty is offered now |
| skipped | `cooling_down` | It failed to start recently |
| skipped | `quota_near_limit` | Close to its limit |
| skipped | `quota_exhausted` | The provider reports its limit reached |
| quota | `known` | Limit available |
| quota | `low` | Limit getting low |
| quota | `near_limit` | Close to the limit |
| quota | `exhausted` | Limit reached |
| quota | `unknown` | Unknown |
| unknown | `not_read` | Not checked yet |
| unknown | `stale` | Last checked too long ago |
| unknown | `not_applicable` | This login has no plan limit |
| unknown | `read_failed` | Couldn't check |
| unknown | `not_supported` | This provider doesn't report it |
| cell | `valid` | Offered |
| cell | `unverified` | Couldn't be checked |
| cell | `stale` | No longer offered |
| generic | `unknownCode` | Clubhouse gave a reason this version can't show |

`known` says limit available, not capacity guaranteed. `unknown` is never worded as available. Context status has no labels: see [Context window](#context-window).

**Write:** command `helperRouting.update` with `{revision,scope,projectId?,auto?,copilotAuto?,cells?:[{provider,difficulty,model,effort}],reset?:{provider?,difficulty?}}`, returning fresh settings. Only scopes the capability lists are accepted. `copilotAuto` is an app-wide boolean, independent of `auto`; a project scope accepts only `auto: "off"|null`. Errors: 400 `invalid_helper_routing`, 409 `helper_routing_stale`, 409 `model_unavailable`, 409 `effort_unavailable`. Agent scope stays in `orchestration.autoHelpers` through `agent.update`.

**A stale write** writes nothing, for any part of the command, and its 409 returns `{revision, settings}`. A client shows the fresh values and lets the person apply their change again. It must not retry on its own, since that could overwrite someone else's edit.

**Helper snapshot (minimal):** `routing:{mode,difficulty,provider,model,effort,reason}`, codes only. The snapshot frame size tests from #2659 cover these fields, on a helper in every row.

**Helper settings (detailed):** `GET /mobile/agents/:id/settings` carries the full `routing` above and `display`.

**Held starts.** The helper request gets `requestedRouting`, with no resolved choice. `no_valid_mapping` is checked before holding, so the person isn't asked about a start that can't run, and again at approval, since a cell can go stale meanwhile. If it fails at approval, `helper.approve` returns 409 with `status: "rejected"`, because nothing was created, `error.code: "no_valid_mapping"`, a sentence for a person in `error.message`, and no `routing`. The request is used up, the orchestrator is told why, and a snapshot without the row is sent, in either order with the receipt. A phone shows the sentence and offers no retry. The same `commandId` replays the receipt, and a new one gets 404 `helper_request_not_found`, so nothing can be created twice. Only a helper that starts gets `routing`.

**Fixtures:** the capability at each stage, and absent; each quota state, including `near_limit` with quota remaining, `exhausted` as reported, and `unknown` with and without a stale `asOf`; a limiting window with another window unreadable; an explicit override (Sol, `explicit_request`, `balanced: false`); a preset on a CLI; a persona pin; project-disabled; `dispatcher_locked`; a stale preset falling back to built-in; stale with nothing valid; Copilot's mapping and a Copilot cell with no effort; a held approval failing with `no_valid_mapping`; context `reset` and `not_applied`; a stale-write 409 and reset results; labels, including an unknown code; the revision in the snapshot and the changed event.

## Where Auto is off

From stage 4 these are `auto` states, as below. At stage 2 they are the `agent` block's `usable: false` and `reason`.

**Dispatcher (`dispatcher_locked`).** The Dispatcher doesn't start helpers, and this feature doesn't expand its authority. It gets no `start_helper`, no write tools and no routing inputs. For the Dispatcher's agent, `auto` is `{effective: false, source: "dispatcher_locked", reason: "dispatcher_locked"}`, with every scope `editable: false`, and `orchestration.autoHelpers` in `agent.update` stays refused as its other orchestration fields are. App-wide preset editing is a person's action from Settings or a phone, never the Dispatcher's. There are no MCP write tools for any of this.

**No Clubhouse MCP (`mcp_off`).** Retired: the Clubhouse MCP always runs (managed-agents D69), so nothing sends `mcp_off` and `mcpRequired` is gone. The code and its label stay so an older saved decision still reads.

## Orchestrator guidance

To replace the persona's model lines once Auto ships. The `start_helper` description and the difficulty enum carry the short form, and a test pins the wording against claims like "best" or "cheapest".

> - For most tasks, name a difficulty. `easy`: mechanical, well specified, easy to check (a rename, a doc fix, one test). `medium`: normal feature or bug work in a known area with clear acceptance. `hard`: ambiguous, cross-cutting, concurrency, security or data-loss risk, or a mistake that is costly to catch. Judge the task, not its urgency or size alone.
> - When Smart routing is on, default to `provider: "auto"` with a `difficulty`, and Clubhouse picks the CLI and model. If Auto is refused because Smart routing is off, start again with just the difficulty.
> - Name a CLI, model or effort only when the user asked for it, or for a deliberate user-requested case such as a security review. The task needing it alone is not a reason. They always win, and nothing is balanced for that helper.
> - Read `routing` in the result and report what it says. Unknown quota means unknown, not available. Don't claim a choice is cheapest, best or preferred, and don't compare cost across providers.
> - A helper stays on its provider for its whole task. If Auto refuses for any other reason, tell the user the reasons. Don't retry in a loop.

## Open items

- **Terminal signal limit.** Terminal helpers report no error codes, so their failures after spawn aren't seen, no cooldown is set, and quota stays whatever the last read said.
- **Phone wire** past stage 2 isn't locked.
- **Context and Auto** haven't been tested together. Effort and context have, from stage 1.

## Stages

One PR each.

1. Explicit `effort` on `start_helper`. Built.
2. Built. Mapping and `difficulty` in `preset` mode: settings, validation, reset, UI, explanation, telemetry, phone read and write including app-wide preset editing, restoring explicit fields after a persona applies, first audit rows.
3. Built. Quota service: read-only, shown in Settings and on the phone. Routing doesn't use it yet.
4. Built. `cli: "auto"`: routing, load, sticky, reservations, cooldowns, retry, tool and persona guidance. Sticky and the anchor were replaced by policy 2 (#2887).
5. Built. Wider audit.

### Reset-aware budget preference and reserves

When **Prefer useful work before quota resets** is enabled in Settings > Smart routing, new Auto helpers prefer eligible weekly budget within 48 hours of reset, with stronger priority in the final 24 hours. It uses existing tasks and mapped models and does not turn on Smart routing itself.

Per-provider reserves ("Keep for me (%)") apply to each CLI's shared local login across orchestrators and every applicable reported window. Smart routing stops admitting new Auto helpers at the reserve threshold, while running or outside work can still use more. Reserves never relax automatically and burn pace is not measured.

### Routing rules (time-window preferences, #4090)

Settings > Smart routing presents these under **Routing rules**, with time-window preferences as the first rule kind (`Time window`). Helper Auto accepts persisted provider rules with UTC epoch millisecond bounds
`[startMs, endMs)`. The saved IANA `zone` is display metadata only. Among active
rules, greatest `createdAtMs` wins, then lexicographically greatest stable `id`.
If that rule's provider is not admitted, ordinary Auto selection continues;
older rules do not become fallbacks. Admission includes quotas, reserves and
qualified pressure guards. The rule changes only provider preference and leaves
the difficulty's model mapping intact. Explicit provider and model requests use
their existing path and never apply these rules.

A routing snapshot includes `appliedRule` and the `scheduled_provider` reason,
including when Auto would already have selected that provider. Expiry needs no
cleanup write. Rule editing is exposed under Routing rules in Settings > Smart routing and via MCP under the existing Auto
settings grant.

### Editing routing rules

Smart routing's Routing rules section displays each saved time-window rule with its rule kind (`Time window`) and live Scheduled,
Active and Expired status. Add or edit a provider and explicit UTC start/end
instants; the saved IANA zone controls the displayed window only. Edits preserve
creation time and stable ID, so changing a window does not silently promote an
older rule. The page shows the winning active rule and notes that it applies
only when its provider is eligible.

MCP uses `read_helper_auto_rules` for a read-only listing with revision and
status. Rule CRUD uses the existing `set_helper_presets` tool: send that
revision and `autoRule` with `operation` set to `create`, `update` or `delete`.
Mutations use the same writer, audit and change
notification as the desktop. The existing `settings.app.read` and
`settings.app.write` app grants apply, including the existing Ask first review.
No new grant is introduced. IDs and creation times are server-owned. Unknown
fields, model overrides, invalid windows/zones, project writes and stale edits
are refused. These tools do not enable Smart routing itself.
