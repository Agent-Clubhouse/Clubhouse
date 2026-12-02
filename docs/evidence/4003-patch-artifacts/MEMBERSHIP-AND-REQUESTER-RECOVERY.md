# Original membership evidence and retained-requester recovery

This checkpoint follows preserved `1dd81f2c87e970186241c24a7022ccec79bd913e`.
Membership WIP was committed as `2481ada5c` before composing actual main
`ad07dcf97bcb2451025727b87ef6faed5df51c59`, which contains the final #4085
saved-incarnation implementation. The sole manual merge union preserved both
the DeletePatch and landed HandoffPolicy IPC imports and registrations.
The final proof composition also includes main
`6cc5d2b3036364c1d07e882d9f3142281ce91211`, preserving the landed session-resume
and terminal-drop/stream-scope routes, imports, handlers and IPC inventory.

## Membership observation, not another effect permit

The host plan captures a private original inventory and exact intended changes
before effects. Pre-effect `current` still checks the original full metadata and
agent generation. The separate post-effect reader keeps the original requester,
project registration, namespace and role fences; it does not adopt replacement
rows or reset the pre-effect witness after a write.

Only private native receipts matching the original target can explain a changed
row: root deletion, helper disposal (only removal of worktreePath and addition of
disposedAt), or the existing local helper-link field removal for keep. Unknown
rows, unrelated edits, changed incarnations, parents, Access or custom fields
conflict. A copied cache acknowledgement cannot establish completion. The reader
independently reads descriptor-verified bounded primary metadata and the loaded
cache snapshot. Missing, corrupt, linked or backup-only primaries are unknown;
cache/disk disagreement remains pending or conflict. It never repairs or flushes.
An unloaded cache is explicitly different from a loaded empty cache. All
observation witnesses run again after the ledger's last artifact-status await.

Bounds remain 5,000 aggregate rows, eight affected projects/targets, 8 MiB aggregate
metadata and 4 MiB per primary/cache view; the private transition description is
capped at 64 KiB. A read result has no native callback, retry or write authority.
The remaining executor must still carry original pre-effect source witnesses
through its own observed transitions before any subsequent helper/root effect.

## Durable artifact owner versus live request

The new read-only `GET /api/v1/delete-patch-artifacts/:id` uses standard mTLS
authorization and `Cache-Control: no-store`. Its owner is the host identity,
authenticated requester, and the host-captured effective `HumanPairingLifetimes`
key. Saved keys use the actually landed private saved incarnation. The owner
excludes server generation so the unchanged saved person can retrieve retained
bytes after store reopen. Each live request separately captures the original
pairing witness, server/host, connection and current standard authorization.
An opaque ID alone never authorizes access, nor does a fetch mean a Save.

Actual disposable `AnnexPeerStore` and artifact-store reopen cases establish:
unchanged saved ownership retrieves; equal-scalar accepted-factory re-PIN does
not; a session-only person or saved shadow cannot inherit the old session owner;
and the retained bytes remain available through the distinct local host-human
backend after the original agent is absent. Restoring a saved shadow can give a
fresh request its saved bytes without resurrecting an old request witness.
These are real fixture store reopens, not a full Electron/OS restart or a live
PIN acceptance flow. Host identity and transport state are modeled in these
cases; the separate server fixtures exercise the actual handler with inert
storage and pinned-identity/TLS test dependencies.

## Response publication and the held reverse seam

`DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES` is the named shared 4 MiB raw response
ceiling. Over-limit/invalid ranges refuse before a read. The default remains
256 KiB; a larger permitted response aggregates at most sixteen unchanged
256 KiB storage reads, checking original authority and the same reference on
each part. At most four response assemblies run concurrently (16 MiB raw
assembly budget). Raw buffers are wiped and assembly admission released on every
exit. Existing artifact storage remains 16 entries / 256 MiB total, 64 MiB per
artifact, and a fixed 24-hour TTL; duplicate reads do not extend it.

Both binary and control-character UTF-8 4 MiB fixtures become base64 in the reply
data field. The actual control response encoder, frameFits and inert socket send
accept their complete JSON envelopes within the existing 8 MiB frame bound,
without negotiating bulk. This proves capacity, not the pending guarded-read
authority extension. Direct JSON encoding precedes a separate synchronous
original pairing/owner/reference/TTL assertion immediately before writeHead/end.
The publication assertion factory retains no decoded payload/body.

Self-review identified a later reverse-send gap: ordinary control runRead awaits
again after the route finishes and checks pin/role, which does not detect an
equal-scalar re-PIN. L does not edit annex-control or use pairing-recovery's
different authority/retention behavior. The production artifact route currently
refuses reverse reads with `guarded_artifact_read_required`, before storage.
Consumption waits for actual #4110 landing and then F's actual guarded-read
extension. Its original-request assertion must survive to final rawSend, remain
inline even with bulk negotiated, avoid response-body retention, and release on
size failure/refusal. Actual late reverse retirement, negotiated-bulk bypass and
witness-release/size-failure consumer proof remain outstanding. No successful
reverse artifact retrieval is claimed at this checkpoint.

## Exact-head author proof

387 passed, two Windows-specific cases unexecuted on macOS, in 25 targeted files,
one worker with file parallelism disabled. Cohort: the three new membership/read
test files and response-envelope fixture, cached inventory, host plan, outcome
ledger, preparation, generator/replay, protected worktree reader, removal/native
adapters, reviews, artifacts, legacy refusal, actual config writer, local recovery
handlers/storage, preload, mounted recovery/transfer, command model, IPC inventory
and Annex telemetry. Seven filtered actual-server cases pass; the remaining
server cases were not executed. They cover desktop/phone identity models,
no-store, unpaired/range refusal, in-read saved replacement, post-encoding direct
pairing/expiry refusal, and the temporary reverse refusal.

The four membership chain cases use the actual cache/writer, primary metadata,
artifact store and outcome ledger with inert native removal. Their retained
payloads are labeled fixture placeholders: they do not establish independent
Git replay. The separate actual disposable Git producer/replay cases supply that
proof. Seventeen requester-reopen cases use real disposable peer/artifact stores;
six envelope/admission cases use modeled bytes and a real control codec/transport
engine with inert sockets. The standalone 33 membership cases model cache and
native receipts while reading actual primary files. Full TypeScript, scoped
ESLint, IPC inventory, telemetry and diff checks pass. Logs:
`/tmp/files4002-l-membership-restart-final-{joint,server,tsc,lint}.log`.

The pre-4-MiB 381+6 runs and pre-composition 106 cases are interim evidence, not
added to this total. The earlier 133/91/52/64/2,136 checkpoints retain their own
attribution. No real agent/worktree removal, branch deletion, OS Save, pairing,
device action or grant was performed. Native removal remains inert, native Save
is mocked, and Windows/Linux/physical-device/crash acceptance is not newly proved.
Same-UID external writers lack an OS CAS guarantee, and elapsed TTL across reboot
or wall-clock rollback retains the artifact service's documented limits.

The destructive command executor, controller delete/Save integration and
capability advertisement remain unwired/held. Artifact reading and save-patch
deletion will share one reviewed PR; no separate read-only PR or release is
implied by this checkpoint. Actual #4085 consumption/reopen proof is demonstrated
here, while the coordinated reverse extension and the complete original-source
native sequence remain prerequisites for the combined review and executor release.
