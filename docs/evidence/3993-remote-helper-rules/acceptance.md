# Remote scheduled provider preferences (REST-03)

Part of #3993. Part of #4013.

Computer settings displays the scheduled preferences already returned by the host helper-routing GET. The plain read-only table shows rule ID, provider, Scheduled/Active/Expired state, end-exclusive UTC window, saved IANA display zone and precedence. Provider names, state and precedence selection reuse the local Helper presets helpers; eligibility wording matches the local view. This is a snapshot at the host serverTime, not an advancing prediction or a promise of the provider a future helper will run.

The table adds no request, polling, timer, provider probe, write, approval, route or IPC. It shares the landed settings read's owner/attempt witness, with its own observation state. Host ID/fingerprint, connection generation/state and pairing changes hide old evidence synchronously, including ABA changes. Refresh clears prior evidence and only the latest read attempt can publish. A host failure leaves the table unavailable. Existing Dispatcher usage ownership and host-settings mutation behavior are retained.

Missing/older-host autoRules is unavailable, not an empty policy. Malformed timestamps, invalid rules/providers/zones, duplicate IDs and excessive list sizes refuse the table. Valid empty rules are explicitly empty. Unrelated response fields and host labels are never rendered. The state uses the validated host time exclusively; the controller clock does not advance it.

Combined gated validation: 164 tests across ten suites (RemoteHelperRules, RemoteHelperQuota, RemoteHostControls, RemoteDispatcherUsage, shared helper-auto-rules/helper-routing/Dispatcher contracts, mobile-dispatcher-settings, settings-capability-inventory and Tailwind theme classes), maxWorkers=2. Gated typecheck passed; full lint passed with zero errors and 3759 repository warnings. Tests cover inclusive/exclusive boundaries, local labels, zones, newest-created/ID tie precedence, divergent controller time, no timers, malformed/absent/empty reads, unrelated field exclusion, renewal/ABA, out-of-order replies and failures.

Light self-review: five renderer/evidence files only; no #4002, group-create, catalog, native service, IPC, preload or transport changes. No API surface, telemetry, inventory pins or baseline changes. Paired-host runtime acceptance remains deferred; fixtures use mocked host settings, with no actual provider or paired-device action.

Rebased onto main a93197031 after #4264 and #4213 landed. The existing quota and usage controls/tests are retained. A combined integration case shows all three tables from two GETs, hides all three across pairing renewal and restores them only after explicit refresh.
