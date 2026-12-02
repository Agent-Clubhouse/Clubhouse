# N5: consume the original host-relative review time

Part of #4134. Production activation stays off. N7 chunk/envelope and N8
presentation work are separate; artifact TTL and host execution/admission
semantics are unchanged.

Original red oracles on 9d996d545: a host wall clock one day behind caused the
renderer to discard a healthy review (zero records instead of one). One day
ahead allowed the local submit attempt after five minutes (resolved instead of
review_expired). These are inert response/controller tests, not evidence of a
host-authorized late effect. The original host monotonic deadline already
refuses late admission.

DeletePatchPreview now optionally carries integer remainingMs in 0..300000.
The host prepare/preview projections derive it from the original monotonic
deadline, cap it at the prior projection, and retain the original expiresAt.
The informational budget is outside the reviewedDigest and grants no authority.
Missing time remains decodable for original status, but cannot admit a new
preparation/submission on the controller.

The pinned main client latches the budget once from its actual review response,
keeps original review identity, and consumes elapsed monotonic deltas. Repeated
projection or edited response remainingMs cannot reset it. The window/registry
preparation and final IPC publication use that held budget; each projection can
only decrease the published value. Existing original-window/pair/host checks
remain. Status uses its original ID and never needs a live review budget.

The renderer latches once per original review in the persistent session, uses
monotonic elapsed time for locks/submit/timers and keeps the same latch across
rerender/remount. Missing, malformed or expired relative evidence never falls
back to comparing wall clocks. A regressing/nonfinite local monotonic source
permanently retires the latch. The host wall timestamp remains informational;
relative UI wording identifies it as host-reported. It is never converted into
controller authority or used to extend a review. Transport/IPC delay can make
the local estimate optimistic; authoritative host admission still checks its
original deadline immediately before the first effect. No post-dispatch expiry
check is added, so admitted settlement and status-only recovery remain intact.

The actual host response model, pinned client, main registry/publication and
mounted controller fixtures exercise skew, wall corrections, fixed budget,
expiry, original identity and missing-field status recovery. Retention/native
operations, transport endpoints and dialogs are inert. No real agent deletion,
Save, network/device action or activation occurs. Physical/device, crash and
platform acceptance remain deferred. Five-minute review timing is distinct from
24-hour artifact retention: unrelated artifact wall/TTL checks are preserved.

Private red/iteration receipts are separately attributed. Final exact-head
checks are reported with the published candidate; ancestor/interim totals are
not added to that count. The 13-case independent latch/hook proof and two red
original-controller oracles are not substitute host/native acceptance.
