# Usage snapshot foundation

`shared/usage-snapshot.ts` adapts one existing `UsageSummary` into a versioned,
immutable local snapshot. `main/services/usage-snapshot.ts` owns the latest
snapshot for each supported UTC period, explicit reads, and subscriptions.
Creation, subscription and peek do no IO. A read invokes the existing summary
reader once, retaining its quota cache and optional forced-refresh behavior.
No current Settings, routing, or telemetry consumer is switched to the service
in this slice. The Dispatcher reader only reuses the extracted pure projection
in `shared/provider-usage-report.ts`; its existing DTO and read behavior remain.

Each bundle contains the normalized snapshot and Settings-summary, bounded
Dispatcher-report, and raw-quota companion views carrying the same snapshot ID.
These are local views, not a new IPC payload or telemetry export. The raw views
must continue through their existing authority and output-sanitization paths.
The quota companion is evidence only: it does not run routing policy, project
provider exhaustion into pools, or change a cooldown.

Numbers distinguish reported, estimated, and not reported. Unreported values
are null with a reason, while a reported zero stays zero. Estimates require a
method and range; the current adapters produce none. Deterministic sums and
percentage complements retain their derivation. Missing-record counts describe
the coverage of a field within the existing log subset, not full account or
collector coverage. Provider totals, pool subtotals and unattributed values are
alternative breakdowns and must not be added together.

Quota windows preserve their own observation and reset times, public duration,
percent unit, and freshness evaluated at `snapshot.readAt`. A later consumer
must evaluate dates against its current decision time rather than treating an
old peek's freshness as current. A reset, stale observation, missing timestamp,
or future timestamp stays explicit. Percentage scales are never absolute token
or credit allowances. An unreported reached flag remains null, not false.
Classifier `incompleteWindows` evidence survives even when the corresponding
window was filtered out. Exact weekly, 5-hour and model identities retain a
window with unreported measurements and reason `incomplete`; retained objects
with that marker are also suppressed. No stale/reset/invalid cause or sibling
observation time is inferred from the marker. Broad `other` evidence remains
at provider level because it cannot identify a particular remaining duration.

Legacy token rollups supply neither last-event time nor a collection watermark.
Those fields remain null, and token freshness and collection coverage remain
unknown; reading again does not establish new token evidence. The legacy
Dispatcher `usage.asOf` intentionally retains its original read-time meaning.
Its `turns` also includes terminal/headless run records, so normalized user-turn,
model-call and completed-run counters remain unreported rather than relabeled.

Grouped quota establishes pool structure but not token attribution. Existing
provider token figures remain unattributed, and every group has explicit missing
token figures until a supported collector can associate actual model evidence.
No model-name guessing or private session reading is introduced. Provider-wide
quota state is retained separately and never inherited by a group's windows.

`projectUsageSample` accepts the unchanged structural public `UsageSample` from
`RunUsageTracker`. It preserves source, scope, dedup, observation time, reset,
subagent exclusion, and resume baseline. Final samples are cross-checks rather
than additive turn figures. The adapter does not subscribe to events, aggregate
samples, or modify the tracker.

Snapshots and all companion views are detached from caller-owned data and deeply
frozen. A slower earlier read cannot replace a newer request for the same
period. Failed or mismatched reads do not publish a new snapshot. Subscribers
can unsubscribe, and one subscriber failure does not stop others. Persistence,
collector watermarks, consumer migration and export parity remain later slices.
