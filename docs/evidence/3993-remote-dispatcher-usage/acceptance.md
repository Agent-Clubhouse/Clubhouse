# Dispatcher usage in selected-host Computer settings

Part of #3993. Part of #4013. Read-only renderer slice for REST-03.

The landed Dispatcher settings GET already includes the canonical conversations /
background usage split used by local Settings and the phone surface. Computer
settings previously ignored that field. It now renders a plain table from the same
response, labeling the host's calendar day, reported turn/token subtotals, turns
without reports, and cost subtotals with any API-price estimate label. It never
substitutes controller-local usage or interprets a missing report as zero usage.
An aggregate zero cost is labeled as no positive cost recorded, not a missing cost
report or a verified free/subscription charge. Tiny positive costs do not round
down to zero. Estimates are not represented as remaining subscription quota.

Validation accepts only real calendar dates, bounded nonnegative numeric figures,
boolean estimate markers and coherent turn counts. Missing/invalid/older-host
usage is unavailable, not an empty day. Unknown fields and host diagnostic text are
not rendered. All labels use plain rows/table, with no stat tiles or accent bars.

The observation belongs to the modal's original selected host and the latest GET
attempt. Host identity, connection generation, connectivity or pairing-state
changes retire a local owner token synchronously during rendering, including an
ABA transition back to the same scalar state. Older responses cannot publish
usage after a newer explicit read. Disconnects and pairing retirement withhold
previous observations; Refresh host settings performs the existing fresh read.
The human's already-open modal remains on its original selected host even if the
sidebar switches hosts, preserving existing modal semantics.

No native service, IPC/preload, route, telemetry registry, parity row, grants,
writer, mutation command or mutation-result path changes. Existing Dispatcher,
helper and update controls retain their behavior. The table has no write control,
local usage hook, polling or extra network call. No #4213 or reserved #4002 save
backend file is touched. No reviewed settings source pin changes: these Annex
components are outside the pinned review roots, and the existing inventory test
is included to verify that claim.

Tests cover selected-host provenance, reported vs missing/estimated data, valid
empty days, malformed and unsupported data, controls and unknown text, source
retirement, same-value pairing renewal, late reads and read-order inversion, and
unchanged existing remote host controls. Inputs and transport are synthetic; the
canonical DTO/formatting tests are included in the focused gate. No real host,
provider, credentials or usage ledger was used. Native mutation behavior is unchanged. Exact-head counts,
typecheck and lint are recorded in the PR. Live paired-desktop/phone, platform and
full runtime acceptance for #3993 remain deferred.
