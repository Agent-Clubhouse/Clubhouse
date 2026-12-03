# Reviewed remote update preferences

Fixes #4269. Part of #4140. Part of #4013.

The existing app-settings catalog now includes exactly update.autoUpdate and update.previewChannel. Reads use the fixed primary, report saved/default/unreadable provenance and explicitly describe preference resolution rather than observed running-updater state. No updater import, settings recovery or feed check is needed for GET. Internal last-check/error/version metadata and unknown fields remain private.

PATCH retains the existing main-frame human-window IPC, original pairing/request fence and reviewed revision. The revision covers the complete update primary, so concurrent bookkeeping changes retire the review. Malformed booleans in either preference refuse writes. The one-field save merges canonical defaults with the fresh primary, preserving unknown values and deletions rather than stale cached unrelated values. The canonical store receives the final atomic-commit precondition. It rolls the accepted cache back on refusal; no periodic-check effect occurs before successful persistence.

Local and remote preference saves share update-settings-control: canonical save, settingsChanged(update), then the existing start/stop periodic-check behavior. Local callers without a precondition retain the previous one-argument call and ordering. Runtime effects after commit belong to that committed save; they do not create another authorization decision. This change adds no agent tool, grant or update/apply action.

Focused validation: 761 tests across ten suites covering host/native persistence, local IPC, human-window remote IPC, selected-host renderer writes, schema, capability inventory, audit inventory, parity and telemetry. Typecheck and lint passed through the desktop gate; exact head/results are reported with the PR. The existing GET/PATCH telemetry templates are explicitly checked, and regenerating the parity baseline remains at 375 with no additions. Existing capability source pins remain valid.

Light self-review found no added native-path selector or secret export. Race tests use temporary settings and synthetic authority: stale source, queued local save and revocation at fsync all refuse before replacement; unrelated values survive and no runtime effects occur on refusal. Real paired-computer and updater/feed acceptance remain deferred; native update actions are mocked in these tests. The existing settings-store pathname/OS commit boundary remains unchanged.
