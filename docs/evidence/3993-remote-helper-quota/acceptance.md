# Remote helper provider quota (REST-03)

Part of #3993. Part of #4013.

## Acceptance boundary

Computer settings on a paired host displays a plain provider quota table from the existing helper-routing GET. Opening or refreshing the form issues the same two reads as before; the table adds no request, polling, provider probe, write or local-settings lookup. It does not change routing, permissions or approvals.

Weekly and five-hour usage are reported percentages of each provider's own plan. The host read timestamp, observation timestamp and reported reset timestamp are absolute UTC times. Percentages do not compare capacity or token cost. Model-specific windows and names are withheld, and host quota status is not a promise that Auto will choose that provider.

Unknown/stale quota never supplies percentages or reset claims, even if those fields remain attached to the DTO. A numeric zero is shown only if explicitly reported in a valid window of a known reading. Missing windows, missing numeric usage, invalid windows, unsupported/older responses, read failures and disconnection are distinct. Invalid calendar dates, unknown state/source codes, missing observation times, out-of-range numbers and oversized provider collections are refused. Host labels, unknown provider names and extra fields are not rendered.

Observation ownership includes host ID, fingerprint, state, connection generation and pairing state. A context change invalidates evidence synchronously, including A-to-B-to-A changes. Only the latest read attempt can publish evidence; refreshing clears the previous table immediately. The existing refresh control rereads after renewal. No controller-clock quota inference is used.

## Proof

Gated focused validation: 132 tests across eight files (RemoteHelperQuota, RemoteHostControls, RemoteDispatcherUsage, shared helper-routing/Dispatcher settings contracts, mobile-dispatcher-settings, settings-capability-inventory and Tailwind theme classes). Typecheck passed. Full lint passed with no errors and existing warnings. The existing inventory pins/baseline are unchanged: these Annex renderer files are outside the pinned settings roots, and no API inventory surface changes.

Regression coverage includes actual zero usage, every unknown reason with stale attached percentages, malformed numbers and timestamps, missing windows, explicit reported limits, exclusion of model names/host labels, read failures, context renewal and ABA, late replies, refresh clearing, and no extra GET or command. Existing host settings mutation tests pass unchanged.

Light self-review checked the diff against the renderer-only scope and confirmed no host/service, IPC, preload, transport, permission, save-backend or reserved catalog files changed. The only shared wiring is the helper-routing read observation and table mounting in RemoteHostControls, plus its tests.

Paired-computer runtime acceptance is deferred: this pass used mocked renderer/contract tests, not an actual paired host or live quota CLI. Rebased after #4263 landed onto origin/main fc042416b55fe5adb6fcb9208ed752cf3787513f. Combined validation retains the Dispatcher usage tests and independent observation ownership alongside the new quota table.
