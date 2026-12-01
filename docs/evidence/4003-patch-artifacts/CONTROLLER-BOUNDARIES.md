# Controller protocol and presentation — Part of #4003

This checkpoint adds an independent typed client, controller state and mounted
dialog child. It does **not** register host review/status routes, mobile command
dispatch, IPC/preload, or the normal DeleteAgentDialog mount. The capability
constant is a contract only: neither mobile capabilities nor control hello
advertises it. The combined PR/security review and executor-release gates remain.

`RemoteDeletePatchClient` requires the exact `delete-save-patch` executor
capability, fixed review/status paths and `agent.deleteWithPatch` command before
offering a review and again before submitting it. `delete-review-mode` only
declares viewer support. The client uses one separate mutation POST with the
original command ID, epoch and reviewedDigest. Post-dispatch errors, 403s,
pending replies or invalid completion evidence never become generic success or
an automatic second POST. Status uses only the original epoch/ID GET, including
expired reviews and an absent original agent. There is no local fallback.

The 512 KiB reply parser bounds target/output/receipt collections, binds format,
hash and byte totals to the original review, projects known outcome fields and
rejects generic completed receipts lacking all retained pairs, observed removal,
membership publication/cache evidence and settled lifecycle. The actual
disposable four-artifact host/coordinator fixture crosses these parsers too.
The host's monotonic-to-wall preview expiry can contain fractional milliseconds;
the original value is preserved without rounding or extending the deadline.

The controller session keeps at most 32 original review histories per host/target.
It captures immutable target and choices, snapshots the port methods, freezes its
visible snapshots, consumes submit before awaiting, and binds every result and
busy clear to a nonreusable mounted-view token plus original command ID. A
remount preserves an uncertain command as status-only. Explicit GET must precede
a separate fresh review after unknown; a still-pending receipt does not permit
another intent. Preparing a fresh review sends no deletion and its submission
uses a distinct ID. Old replies/finally cannot update or clear newer work.

`DeletePatchReviewController` exercises those controls and the existing retained
file child. Command history and original file references survive unknown status;
replacement artifact IDs are refused. Previously retained references are labeled
as unconfirmed availability, not a successful host read. Deletion, stop,
membership, branch, host expiry, byte fetch and controller Save are separate.
Its Save port passes only the original artifact reference to the future
main-frame adapter, never a renderer-selected path or renderer bytes. The new
main Save implementation and normal dialog/IPC integration are still due.

The allocated optional `preparedPatch` prop on `DeleteAgentsReview` displays the
original host-issued expiry and the stricter L preservation/refusal rules. It
distinguishes the five-minute review from original 24-hour artifact retention.
Without the prop, the two legacy paragraphs and existing human answer/digest
behavior are unchanged; no approval, queue, grant or engine behavior was edited.

Evidence is bounded author-run source, model and mounted-renderer testing. Pinned
transport, host command receipts and native Save in the new controller fixtures
are inert ports. The real disposable producer/store/cache/native-primitive
fixture keeps removal/runtime/root-lock effects inert. These tests do not prove
HTTP/TLS integration, the normal DeleteAgentDialog entry, physical devices,
native Save or OS destruction. Reverse artifact GET still refuses before storage
until F's actual `assertRecoveryCurrent` extension lands and final publication,
inline-size/bulk bypass and cleanup tests pass. Existing saved/session restart,
all-target retention, original index, metadata, race and crash limits remain.
