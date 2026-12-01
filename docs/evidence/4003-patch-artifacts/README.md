> **Historical checkpoint evidence.** This document records the source and limits at its original checkpoint, not the current integration state. See [RECEIPT-NATIVE-DISPATCH.md](RECEIPT-NATIVE-DISPATCH.md) and the current PR for the integrated implementation. Production execution remains disabled; activation blockers are deferred to a separate reviewed PR.

# #4003 isolated patch artifact checkpoint

This branch contains an **unwired service**, temporary-file tests and a legacy
parser test. It does not generate patches, register a capability/command/route,
answer an approval, delete an agent, open a Save dialog or write a user file.
The source base is `56d2376ab59f2345c613d919c147502a60e83be8`.

## Fixed integration contract (not implemented here)

- New mobile operation: `agent.deleteWithPatch`. Never send `mode: save-patch`
  to the legacy delete executor and never fall back to plain delete.
- Host executor capability: `delete-save-patch`, offered in mobile capabilities
  and control hello only when the full executor is ready. Check the original
  selected host before offering and submitting. Missing support says
  **Update <host> to save as patch**.
- A owns the separate viewer capability `delete-review-mode`, full visible
  review, canonical DTO and authenticated human answer. Viewer support alone
  does not establish executor support.
- A permits `DeleteAgentsReviewItem.mode = save-patch` only for the distinct
  operation. Existing plain/keep reviews retain their exact prior digest shape.
  Controller destination is excluded from that digest.
- Compose actual landed #4048 before adding schema entries after
  `agent.restart` / `dispatcher.restart`. Shared production integration waits
  for actual #4040, #4046 and #3990 PR B landings. No approval/shared/watched
  branch changes are part of this checkpoint.

## Service guarantees and limits

`DeletePatchArtifacts.publish(owner, binding, completeBytes, current)` accepts
only already complete, host-built bytes. The future generator/executor must
prove those bytes cover the reviewed worktree; this storage service cannot
establish patch completeness. It must fail before deletion on incomplete,
unsupported or oversized exports. It cannot use the existing best-effort
`deleteSaveAsPatch` implementation unchanged: that function stages/resets the
live index and ignores several Git failures.

`owner` must come from host main: original host identity, requester fingerprint
and effective pairing nonce (including session-only shadow pairing). Aliases,
lastSeen, a renderer claim, opaque artifact ID or fresh peer lookup cannot
replace the original owner. `current` is a synchronous main-owned fence, checked
after asynchronous work and before returning publication/status/bytes. A new
authenticated GET may read a retained artifact under the same original pairing;
re-pairing/session-to-persistent transitions do not inherit its ownership.
Socket/epoch authority for each request remains the caller's responsibility.

The binding retains original operation epoch, intent ID, review digest and
worktree version. Live duplicate publication of that exact binding and bytes
returns the same artifact; conflicts refuse. This is artifact idempotence only,
**not** a command replay ledger or permission to execute deletion again. Receipt
recovery remains #4046's responsibility, including restart/expired/unknown states.

Bounds are fixed: 64 MiB per patch, 256 MiB total retained payload, 16 artifacts,
16 queued service calls, one publisher, 256 KiB per read, 24-hour absolute TTL.
One admitted publisher detaches at most 64 MiB of caller bytes and verifies with
one bounded read buffer. Caller generation/input memory is outside this service.
Manifests are at most 4 KiB on recovery, plus a temporary manifest per publication;
filesystem allocation/directory metadata is additional to the payload budget.
No second publisher copies bytes while a service call is active.

The root's immediate app-data parent must already exist and be established by
the caller. The service creates no ancestor chain. Initialization flushes that
parent's directory entry naming the root before it can return an artifact,
including retry after a previous mkdir succeeded but the parent flush failed.
An unsafe/missing parent or failed flush prevents publication.

Publication writes/fsyncs a reservation before content, verifies complete bytes,
fsyncs content, publishes/fsyncs the manifest and checks root/directory/content
identity before returning. Failure never tells a caller to proceed to deletion.
The final synchronous section checks identity/type/size/change time and current
authority; it does not hash a payload. Private app-data storage survives worktree
removal and is never exposed as a filesystem path to its controller.

The default private-directory check supports POSIX owner/mode verification.
Windows production private-storage/ACL and directory durability support is
**unproven**; its fixture injects directory inspection/durability only. Do not
advertise executor support on an unsupported host. One host main owns the store;
duplicate in-process owners refuse. Multiple simultaneous OS processes using the
same root are unsupported until the integration establishes the app instance
ownership boundary. Same-UID privileged mutation of the private store remains an
OS race limitation; pathname checks do not claim a sandbox against that actor.

Active-process expiry uses an unref'd timer and runs before admissions/reads.
Publication, duplicate publication, status and chunk returns also check the
absolute expiry synchronously after their final awaited work. Expired status
contains no available reference; an expired chunk returns no bytes. Cleanup is
queued through the existing serialized service; original TTL is never refreshed.
In process, each monotonic elapsed delta advances the last effective-time sample,
then a later wall time can advance it further. This carries forward the effect
of a pre-admission forward jump after the wall clock is corrected backward;
fractional deltas are retained. Duplicate reuse does not refresh the original
expiry, and a bounded in-process expiry tombstone refuses reuse of that old
intent while retained. This is not a durable command-replay ledger: #4046 must
still refuse old mutation intents beyond artifact tombstone retention.
Monotonic time is not persisted across process exit/reboot. With an
incorrect wall clock after restart, real elapsed retention cannot be established
from these manifests alone; sleep/monotonic behavior is platform dependent.
Recovery refuses timestamps beyond its bounded future window, but this is not a
trusted-time or reboot-independent 24-hour real-time guarantee.

Process exit itself runs no cleanup. Next initialization validates bounded owned
manifests, hashes live published bytes, removes interrupted reservations and
expires retained artifacts before admitting new ones. Only known regular private
members of owned UUID directories are removed. Unknown members, bad accounting,
unsafe ownership or invalid manifests fail closed; they are not deleted to make
room. This prevents fresh admissions from hiding stranded storage across restarts.
Expired references can become `unknown` after restart; neither state authorizes
export regeneration or deletion replay.

## Separate observable outcomes and future controller Save seam

Keep the existing `AgentDeleteResult.ok/deleted` meaning: agent deletion only.
Extend the #4046 operation response with a separate artifact reference/status;
an available patch does not mean deletion completed. Patch publication must
finish durably **before any delete**. Recheck the reviewed target, original
pairing and helper choices through existing effect guards before execution.

The batch executor currently refuses dirty targets unless force is true
(`tools/delete-agents.ts:121-125`). Integration must distinguish a successfully
preserved root worktree from helpers being disposed: exporting the root must not
silently enable force or imply helpers were exported. Preserve existing
commit-push/cleanup-branch/force/unregister behavior and existing grants.

L owns the future bounded `GET /api/v1/delete-patches/:id` metadata/content adapter
under standard `requireMtls`, `Cache-Control: no-store`, original effective
pairing ownership and final request authority check. It must not require the
deleted target to continue existing merely to fetch the retained patch. Offset,
length, hash and expiry remain bound to one immutable artifact. GET/status has
no executor callback and cannot resubmit a command.

L's future dedicated controller-main Save IPC takes original selected-host and
artifact/operation references, never a renderer-provided local destination.
Main derives its authority, ties the native Save dialog to the actual requesting
main-frame window, retains the chosen local path privately, downloads bounded
chunks, verifies total bytes/SHA-256 and reports local publication separately.
Local `saved`, `cancelled`, `failed` or `unknown` must not change host deletion or
artifact availability. Fetch alone never means saved. Cancellation/failure leaves
the host artifact available until expiry; a later explicit Save can fetch that
same artifact without another delete. Late host-switch replies cannot retarget
the Save. A lost/expired artifact cannot automatically regenerate or repeat the
delete. Generic picker/settings/tool areas are MBP/N-owned and require hunk
coordination; phone Go export is separate acceptance work.

## Focused proof scope

`delete-patch-artifacts.test.ts` uses only isolated temporary directories and
inert patch bytes. It exercises ownership/re-pair refusal, final authority and
content checks, fsync failure, live duplicate/conflict, 64/256 MiB limits, record
caps, timer expiry, restart accounting/recovery and nonregular/changed content.
It does not establish a real Git patch, helper cascade, delete effect or OS Save.

`delete-patch-legacy-command.test.ts` calls the actual base host's strict
`parseMobileCommand` with `agent.deleteWithPatch`, including a viewer-only
`delete-review-mode` fixture. The new wire shape returns `invalid_command` before
any mocked delete/export effect. When production registration lands, retain this
proof against a frozen old-host parser fixture rather than treating the now-new
parser as old or dropping the zero-effect assertions.

Required later proof: complete supported Git export (including binary/untracked
and index semantics), A format negotiation and stale review, actual original
pairing/target fences at every effect, #4046 receipt integration, desktop Save
cancel/failure/unknown publication, host switch/disconnect, platform storage and
paired desktop/phone acceptance. No PR or issue-completion claim is made here.
