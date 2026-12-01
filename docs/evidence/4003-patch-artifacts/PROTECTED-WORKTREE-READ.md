# Protected original-worktree read binding

This independent successor starts at preserved
`b6d67c551b966c58a5a48f1c866c7f22dfe1e2fa`. It binds the host plan's default
worktree reader to an original registered project/agent/root/base/branch/registration
tuple. It does not add an executor, peer writer, remote retrieval, IPC, route,
feature advertisement or native delete integration.

## Read and source contract

The new `delete-patch-worktree-read.ts` uses the existing protected read-only Git
transport and the preservation producer's bounded source snapshot. It never uses
`git status`, index refresh, clean/smudge filters, external diff/textconv, credentials,
hooks or a network operation. It compares raw HEAD/index/working blob identities
and Git modes, so staged, unstaged and untracked/ignored bytes remain represented.
Rename display is a raw delete/add comparison; filtered or normalized bytes are
compared as represented, rather than claiming the legacy Git status projection.
An independently replayed preservation package remains mandatory later.

The captured worktree must belong to the original registered project's actual
common Git directory. A cloned/unrelated repository is refused even if it contains
the same base commit. Destructive targets retain their recorded, reachable
`branchStartSha`; a kept helper may be inspected without inventing a preservation
base. Branchless detached inspection is explicit. An existing configured branch
cannot silently switch to another branch during reads.

Commit visibility preserves the local rule: with a configured remote, only remote
tracking refs count as pushed survival; an unfetched remote refuses. Without a
remote, other local branches survive, excluding every branch represented for
deletion in the batch. All arguments are host-built local object reads. Commit
rows are complete or refused, capped at 128 and 32 KiB. Ref metadata (including
packed refs) and original source files/index/HEAD are synchronously checked after
the final awaited query. Ref traversal is bounded to 4,096 entries / 32 levels;
linked/nonregular ref controls refuse. No errors containing native paths/stderr
are projected into a human review by this reader.

The plan now captures a private inspection HEAD/source version and synchronous
witness. It never replaces that witness on a later read. The resolver passes the
expected HEAD/version and the original final review witness to
`DeletePatchPreparation`. The actual independently replayed generation must match
the original review version before any artifact publication. Both generated-source
and original-review witnesses run at the final no-await preparation/retention
boundary; an async callback cannot masquerade as a synchronous fence.

Ancestor metadata directories are bound by namespace identity, mode and ownership,
not changing entry timestamps. Metadata **files** retain full change-time stamps.
This permits the app-owned retention directory to be created without adopting a
new registration, while replacing the registered root (even moving identical
metadata into it) still refuses. Retained source fences use separate factories
holding metadata primitives, not the source walk's raw payload context. The plan
inspects at most eight physical worktrees even in keep mode; visible helper
inventory remains complete and larger cases refuse instead of omitting helpers.

## Effect-transition boundary

The original pre-effect registration/root/base/HEAD/version records continue into
the main-owned removal/outcome bindings. They are not rederived from a post-effect
row or a new source snapshot. The private ledger from a5a53ee91 preserves actual
observations independently of artifact availability and cache acknowledgements.

This checkpoint deliberately does not turn the old view into a later effect permit.
After a source disappears or changes, its old review witness refuses. An owned
removal must be represented by the original native receipt; the future coordinator
must validate remaining sources and precisely approved own metadata transitions
without resetting the pre-effect witness. That native sequencing/writer connection
is still unwired. Neither `plan.current` (metadata/admission) nor this reader alone
substitutes for retained `assertBeforeFirstEffect[Sync]` and final native fences.
No implicit force, helper release or branch deletion is introduced.

## Exact source-byte author proof

**91 passed, 2 platform-conditional cases unexecuted** in one worker with no file
parallelism:

```text
node node_modules/vitest/vitest.mjs run \
  src/main/services/delete-patch-worktree-read.test.ts \
  src/main/services/delete-patch-plan.test.ts \
  src/main/services/delete-patch-preparation.test.ts \
  src/main/services/delete-patch-generator.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

The 13 protected-reader cases run actual Git only in disposable repositories.
They cover raw staged/unstaged/untracked state with failing configured filters and
unchanged original index, matching independently replayed HEAD/version, local
surviving versus batch-removed branches, unfetched remote refusal without contact,
detached HEAD, final-await working/index/commit/ref/authority drift, wrong registered
common repository, real default host-plan → real preservation → dual retention,
and changed-after-review source refusing with zero publications.

The other 78 cases are 34 host-plan cases with actual temporary registered metadata
and inert work ports, 14 all-target preparation cases and 30 producer/replay cases.
The first end-to-end run exposed the ancestor-directory timestamp false refusal;
namespace identity binding corrected it. Intermediate 87/90-case runs are
superseded, not added. Full TypeScript, scoped ESLint and diff checks pass. Logs:
`/tmp/files4002-l-protected-read-final-{joint,tsc,lint}.log`.

Native execution is macOS temp-fixture evidence. Windows protected source/replay
remains unsupported and the two Windows-specific cases are unexecuted here; Linux,
physical devices, power loss/kill and OS metadata beyond the existing Git/regular
file contract are not newly proved. Same-UID external filesystem/ref/config writers
remain outside an OS compare-and-swap guarantee. No user worktree, live file,
real handoff, removal/branch-delete, grant, approval, OS Save or watched branch was
modified. Fixture setup commits/index writes are confined to disposable repos;
the reader and actual preservation leave their original index unchanged.

The prior 52/64/2,136 results remain separately attributed. Before the final full
integration review, compose actual main and its IPC inventory. #4085 is consumed
only after its final actual landing, followed by integrated unchanged saved-requester
restart retrieval, same-scalar replacement denial and session-only restart refusal.
Remote retrieval and executor/capability release remain held. No PR is implied.
