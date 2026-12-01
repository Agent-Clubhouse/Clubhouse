# Browser evaluate approval (#3991)

Unsafe Browser expressions use the host's Needs you queue, projected through
Annex's existing `grantRequests` and `grant.answer` paths. The host and every
authorized paired human surface answer the same request. Safe expressions keep
their existing bypass; the original browser binding and grants still apply.

`browserEvaluateReview` contains `agentId`, `widgetId`, `webContentsId`, `url`,
`uniqueContextId` and the complete `expression`. Render the full expression,
the page and widget, the security warning, and `expiresAt`. Never approve a
preview. Like the other reviewed requests, send `reviewedDigest`: lowercase
SHA-256 of UTF-8 canonical JSON for `{requestId, browserEvaluateReview}`. Sort
object keys recursively; preserve array order and JavaScript JSON string
escaping. Local desktop answers use the same digest requirement as Annex.

Only the human UI answer path can release a held invocation. A request expires
after 60 seconds on the host, including when devices disconnect. The first
answer consumes it synchronously; it produces no reusable call approval and
does not ask the agent to retry. Navigation, widget removal/replacement,
debugger loss, process failure and caller/binding invalidation withdraw it.
The host checks the stored digest, current page, caller and permissions again
before execution. CDP `uniqueContextId` pins execution to the reviewed world,
so navigation between the last check and execution fails instead of evaluating
in a replacement page. Host restart loses pending in-memory requests and
changes the existing Annex command epoch.

## Acceptance status

Local tests and typecheck were NOT RUN: the shared Mac's required desktop test
gate refused admission with exit 75. Hosted CI supplies automated validation.

Runtime acceptance on two desktops and a phone is deferred. The phone client
is maintained outside this repository; it must render this complete review
and send its digest from the human click. On the implementation head, exercise
Allow and Decline from each surface, competing answers, wrong/missing/stale
digests, expression changes past the former 500-character preview, navigation
and reload, widget/caller removal, host failure/restart, disconnection and
unanswered expiry. Confirm one evaluation at most, visible synchronized queue
resolution, finite error results, unchanged grants, and no answers from tools
or relayed messages. Automated simulations do not establish this acceptance.
