# Retained source reconciliation — no additional writer claim

Read-only on main `370e0a345e363329c5aa495910bf554adf16a8c9`, reusing the retained D discovery in `docs/evidence/3997-caller-guidance/inventory.md`, recipient/group-call evidence and L's `docs/evidence/3999-handoff-project-policy/README.md`. Historical checkpoints are not current implementation claims. This branch changes only #4111 items1/2; the seams below are for later owner allocation, not permission to edit.

## #4111

| Item | Current source and disposition | Exact potential next seam |
| --- | --- | --- |
| 1/2 | This candidate aligns authorized receipt retention with accepted sender timestamps and returns a pre-claim clock refusal. Legacy admission/retention stays unchanged. | `group-project-host.ts`: receipt constants, `saveAppliedRecord` TTL predicate, `applyRemoteWriteOnce` age check only. |
| 3 | The reviewed trap is already absent in landed source: the legacy branch rejects `provenance.phase !== settled`, and uses the common safe receipt saver rather than `slice(-APPLIED_MAX)`. Source reconciliation is stronger than the old issue text, but this does not close the checkbox or broaden legacy activation. | No new implementation claimed; a separate legacy compatibility proof could be allocated if needed. |
| 4 | Authorized reads of earlier receipts lacking provenance still become Unknown, including old pending approvals. No authority is inferred or replayed across upgrade. This remains explicitly documented, not changed here. | Existing early `earlier.provenance` comparison in `applyRemoteWriteOnce`. |
| 5 | Shared guarded-reply classification still spans recovery/write/group-call/private-read requests; cross-class same-ID behavior remains an edge. P is unchanged by this candidate. | `annex-control.ts` pending-reply class test in `onRequest`; excluded from this branch. |
| 6 | `forward` persists a queued item before `sendClaimed` persists its attempt marker. A failed attempt-store write can escape while that definitely-unsent item stays queued. | `GroupProjectHostService.forward` enqueue/exception result and `sendClaimed` initial `editOutbox` await; needs coordinated outcome wording/removal policy. |
| 7 | `requestSatelliteRaw` still has plain predispatch `Error` paths for an already-aborted request and no selected route; sender distinguishes only explicit `ControlRequestError` non-dispatch proof. | Only those early `annex-client.ts` throws and corresponding sender classification; do not relabel later/possibly-sent aborts. |
| 8 | Policy uses qualified `formatAgentAddress`, membership/gate use host-relative `memberAddress`. They agree for a foreign machine distinct from the host; the actual boundary's self-sender exclusion/canonical mapping still needs a dedicated proof before claiming universal equivalence. | Existing `applyRemoteWrites` admission, `applyRemoteWriteOnce` and `applyRemoteWrite` address derivations; no role/grant mutation proposed. |
| 9 | `flushOutbox` selects one item per lane, preserving pending-approval ordering and unrelated-lane progress. Throughput is still a possible optimization, not an authority bug. | Batch selection only, after a separate performance/ordering allocation. |

## #3997 MCP readiness and tools

| Row | Landed source / remaining acceptance |
| --- | --- |
| MCP01 | `agent-tools.remoteInputPreflight` returns explicit target-not-ready/retry-later before input. Runtime-queued acceptance distinguishes confirmed input acceptance from unconfirmed processing; `annex-agent-calls` retains bounded readiness retry/status. Paired runtime/phone, disconnect and readiness-race acceptance remains deferred. Any later code seam is preflight/send_message plus sender readiness/result projection, not a new grant or implicit wake. |
| MCP04 | Direct recipient `sleep_agent`, `preview_provider`, `change_provider` remain remotely unreachable; #4130's tests intentionally preserve that. Native local Dispatcher behavior remains. MBP owns management/later sleep; no D claim here. Relevant eventual seams are native declarations/recipient admission and existing provider lifecycle controls, with actual support negotiation—not blanket receiver allowlisting. |
| MCP05 | Landed Wake follows the connection switch and recipient grant with original admission through creation. Retained #4060/#4130 source/fixtures are the basis; physical paired runtime acceptance is still deferred. |
| MCP11 | Landed #4082 guidance names available routes conditionally and preserves unsupported arguments. Cross-computer `start_helper` is explicitly NOT requested by the user; local Dispatcher behavior stays, and this is not a pending question. |
| MCP12 | Landed group intent supports sleep/wake only, with host-derived membership/role, independent concrete action grant and original operation/pairing/native fences. Clear/compact still lack corresponding remote member declarations and adapter support. Possible future seams: their exact group tool declarations, member resolver and `GROUP_AGENT_CALL_TOOLS`/native admission, after owner allocation. No role/membership or lifecycle implementation starts here. |

## #3999 retained source

- ACT07 now has selected-host project handoff-policy read/submit/status routes and retained original-owner/receipt proof; the old host-UI-only description is stale for that slice. Existing local secret/history/human gates remain. Physical device/Windows and competing-answer runtime proof is not inferred from source.
- ACT08 has `/api/v1/relationships/view`, admission, operations and status routes with retained relationship controls. This is supported source, not a claim that every paired-surface scenario has runtime acceptance.
- ACT10 remains host-constrained in concrete methods such as `delete`, `clearAll`, `setRetention` and automatic-membership changes. Some replica membership patches already forward; do not equate all membership writes with either full parity or total absence. D232 stays unactivated; owner coordination is required before those native commits/role seams.
- PHONE14 now has scoped read/selected-host pieces, including landed #4137 agent/handoff/pending reads; that does not authorize management tools or fill every category. Preserve the distinct #4010/#3977/#4000/MBP owners.
- MCP07's federation service now has an explicit successor/retry identity (`retryOf`, `intentId`, `successorId`, `canStartSuccessor`) and terminal outcomes. Do not repeat the old once-refused-can-never-retry claim as a source fact. Exact tool/UI exposure, original participant lifetime and paired runtime still need owner-specific proof; federation/registry/tool registration edits are excluded here.

There is no new shared hunk reservation in this inventory. Files composes this narrow clock candidate; parent/MBP coordinates the single independent review and normal CI. Prior worktrees/private receipts are preserved.
