# Main remote Save boundary — Part of #4003

This checkpoint adds the main-private remote Save service and original-ref GET
client. The remote native/window ports are required and still unregistered;
there is no new remote IPC/preload or normal-dialog mount yet. Native Save in
these new fixtures is inert. Host command/executor capability release and the
one combined MBP security review remain pending.

`RemoteDeletePatchClient.readArtifact` makes only the original opaque-ID GET,
without a capability/agent lookup, review refresh or mutation. It checks the
fixed ID/size/hash/expiry, offset, EOF and canonical base64, bounds each Save read
to 256 KiB and its reply to 512 KiB, and checks the original selected transport
and expiry before/after the await. No renderer body/path or changed reference
can substitute for host bytes. Later binding to the normal pinned transport is
still due; this client fixture is a required transport port, not TLS proof.

`saveRemoteDeletePatch` takes the held original review/reference and main-captured
original WebContents/window/picker, plus a required host read port and native
destination/write ports. It snapshots those methods before any await and freezes
the original reference. It verifies owner/ref/TTL with a one-byte host probe
before showing the picker. Cancel does not fetch the full artifact or write.
After an explicit destination choice it materializes bounded host chunks,
checks the complete digest, awaits destination protection, then rechecks the
original window, selected host and original TTL synchronously immediately
before the native write. Preview expiry does not extend or cancel the separate
retained artifact TTL. After a dispatched rejected write or retired window/host,
the disposition stays unknown; no mutation/Save is automatically retried.
Materialized byte buffers are zeroed on every exit. Host retention is unchanged.

The approved local hunk extracts only `saveWindows`/`reservedSaveBytes`
admission/release into `delete-patch-save-budget.ts`. Existing local capture,
dialog, target-path protection, reads and native writes are unchanged. Both
paths use the exact original WebContents key, eight-window ceiling and 64 MiB
aggregate. Each successful reservation has a one-shot token-bound release;
calling an old release cannot free a later same-window Save. The local finally
always invokes its successful release, independent of the byte count.

Proof covers cross-contention between the actual local IPC handler and the
remote Save service's required main-window/native port, both directions;
cancel/error reuse; exact eight/nine-window and 64 MiB/next-byte boundaries;
original ref/encoding/digest/offset/EOF checks; retirement during the picker or
the final destination await; asynchronous authority refusal; method replacement
without original-authority adoption; local source bytes and temporary retained
store reopen; and unknown after a dispatched write. This does not yet claim
that a remote IPC handler or OS picker has been exercised.

The authoritative remote publication fence is still the host GET's original
owner/ref/TTL/request assertion proven at the preceding artifact checkpoint.
The local effect additionally uses the captured local window and selected-host
transport plus the fixed received expiry. It is not a distributed atomic lock
between a remote host and a local filesystem. No claim of crash-durable local
Save, native OS/device execution or cross-platform acceptance is made. Retained
host copies, native destruction, metadata/index constraints and all earlier
recovery/replacement/race limits remain separately observable.
