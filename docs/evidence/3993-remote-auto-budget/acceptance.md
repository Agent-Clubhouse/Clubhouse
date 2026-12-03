# Remote Auto budget and provider snapshot (REST-03)

Part of #3993. Part of #4013.

Computer settings displays saved Auto budget policy and provider enabled/available/autoCandidate fields from its existing helper-routing GET in one plain read-only table. It adds no request, polling, timer, probe, mutation, permission change, route or IPC. Shared schema validation accepts only the known versioned saved policy. No default policy or reserves are synthesized.

Missing/unsupported/malformed budget evidence is Unknown. Explicit no-policy and invalid-policy evidence are distinct. Valid enabled and disabled policies retain their saved reserve percentages, including an explicit zero, with configuration-only labels. Unknown provider flags stay Unknown; only literal true/false produce enabled/available/candidate labels. Missing provider entries with a valid saved reserve get a row with unknown status. A provider outside a valid saved policy is labelled Not in policy. No enabled/available flag claims execution eligibility, and saved percentages do not attest remaining quota or effective runtime gates. Model-list provenance and broader write/runtime work remain out of scope.

The host read timestamp is validated. Arbitrary provider IDs, host labels, native fields and malformed values never become display text. Oversized/malformed top-level provider data is refused. The observation reuses the landed settings owner/attempt context with separate state: renewal and pairing ABA hide old evidence, only the latest read publishes, refresh clears previous rows and failures leave the table unavailable. Existing usage and quota behavior is retained.

Combined gated validation: 211 tests across twelve suites (RemoteAutoBudget, RemoteHelperRules, RemoteHelperQuota, RemoteHostControls, RemoteDispatcherUsage, shared helper-auto-budget/helper-auto-rules/helper-routing/Dispatcher contracts, mobile-dispatcher-settings, settings-capability-inventory and theme classes), maxWorkers=2. Gated typecheck passed; full lint passed with zero errors and 3759 repository warnings. Regressions cover unknown vs absent/invalid, disabled saved values, real zero, strict boolean flags, malformed and future schemas, missing provider rows, arbitrary/private field exclusion, owner renewal/ABA, out-of-order responses, failed refresh and no extra GET or command.

Light self-review: five renderer/evidence files only; no native/service, IPC, preload, transport, save-backend, group-create, catalog or model-list changes. No API surface, telemetry, inventory pin or baseline changes. Runtime acceptance on an actual paired host remains deferred; tests use mocked reads.

Rebased onto main 510f374b83c1ff2d383de42e7e7cce3db516c435 after #4266 landed. All usage/quota/rules controls and tests are retained. The combined integration fixture displays all four tables with saved budget values from two GETs and proves pairing renewal/explicit refresh across all four.
