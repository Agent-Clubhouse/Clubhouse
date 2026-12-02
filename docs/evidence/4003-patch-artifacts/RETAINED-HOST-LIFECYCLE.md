# Retained host command and lifecycle checkpoint — Part of #4003

This is an unwired main-private implementation checkpoint. It does not register
`agent.deleteWithPatch`, advertise `delete-save-patch`, or change ordinary
`deleteAgent`, `deleteInMode`, MCP `delete_agents`, or `disposeHelper` callers.
The combined L security review, controller wiring and release proof remain due.
Reverse artifact GET still refuses before storage until F's actual publication
guard lands and the final-send/bulk-bypass/release fixtures pass.

## Command, original intent and observation

`HostDeletePatchCommands` binds the existing reviewedDigest admission to the
host-built original registered plan, independent replay and durable retention.
It requires an explicit native port. It admits one preparation at a time, with
the existing five-minute lifetime, at most eight destructive targets and 16
outputs. The underlying review store keeps at most 32 receipts and 128 admitted
intent identities per process. It never invokes native completion from status.

GET reconciliation retains the original artifact IDs, digests, sizes, expiry
and target/format binding. It can update availability and observed membership;
it cannot return a replacement reference. The original effective owner and host
epoch survive preparation-byte disposal for reads. They do not extend mutation
admission. A fresh review performs no mutation, and only a separate submission
with a distinct intent may execute. Restart does not recreate old review tasks;
retained-byte recovery remains the separate original-owner/local-human path.

## Native entry and compatibility

`agent-delete.ts` adds an unregistered main-private retained lifecycle port. It
uses the existing root lock, root orchestration gate and `killAgent` semantics.
Every represented target's two artifacts and the original source/pristine
membership admission must be current before closing the gate or stopping any
helper, quick agent or root. It applies the existing dirty/unpushed rules to
the protected host views with the exact reviewed force flag. Failed, missing or
unknown checks refuse even with force. Ordinary helper settling is never used
before retention/coordinator admission.

Runtime registrations, project/cwd/runtime/nonce and original quick-agent set
are captured before the lock await. Nonce retirement, replacement, a new run or
unreviewed quick agent refuses further effects. Every actual stop uses the
existing synchronous `beforeStop` after asynchronous preparation. Requested
stops, observed stopped/still-running/unknown state and a bounded stop failure
remain separate from removal and membership. A refused or uncertain reply never
replays a stop. Gate cleanup checks the original authority, runtime and cached
root identity and cannot reopen a replacement incarnation.

`disposeRetainedPatchHelper` requires active L admission and the existing delete
review context, validates original target and exact parent/project, and invokes
the unchanged private `disposeAgent`. It avoids the ordinary status/index
reader. Only the retained branch-tip lookup uses `readOnlyGit`; ordinary tip
lookup and no-options deletion/disposal behavior are preserved. The final
original ref/metadata/authority guards and #2226 branch-kept/deleted rules remain.

## Bounded proof and limits

`delete-patch-host-coordinator.test.ts` exercises the real host command,
registered plan, digest, disposable Git producer/replay, artifact store, cache,
private lifecycle entry, helper disposal and membership publisher. Its native
removal, runtime and root-lock ports are inert. The four-artifact fixture
observes all four retained outputs before helper then root effects, under
inherited `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`, and compares both
worktree indices and the primary index byte for byte. A separate real protected
tip lookup targets the original repository despite inherited foreign Git state.

The actual ordinary `updateDurableConfig` race after admission refuses before
gates/stops/removal and preserves the ordinary helper-template change. Other
fixtures cover refused-admission cleanup; dirty/unpushed/failed-check force
parity; partial stops, authority/source/runtime/nonce retirement; wrong parent,
project and original target; no-admission/no-review controls; status reference
substitution/late retirement/expiry; and ordinary delete/dispose compatibility.

Only author-run macOS fixture execution is claimed. Existing conditional
platform cases remain unexecuted where marked. No live delete, runtime stop,
device, native Save dialog, credential, approval or capability action occurred.
Protected Git is bounded/read-only; supported raw-file export, metadata,
all-target byte/storage bounds, external-writer/same-UID races, fixed stranded
stage refusal and crash/reboot limits remain as recorded by the preceding L
evidence. This checkpoint does not claim real OS removal or crash testing.

The frozen checkpoint receipt records exact test identities/counts separately
from interim 112/53-case runs and earlier checkpoints. No new IPC channels are
added here; the previously classified local recovery IPC entries remain intact.
