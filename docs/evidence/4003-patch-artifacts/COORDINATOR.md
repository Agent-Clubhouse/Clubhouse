# Original-intent removal coordinator (unwired)

Part of #4003. This successor preserves 0bbf59bf532e7039fb5afd4896c71710124ad1ac.
It introduces a main-private coordinator over the actual host plan, retained
batch, source sequence and observation ledger. No production lifecycle port,
mobile command, controller action or executor capability is connected.

Preparation copies the original target order, scopes, summaries, owner, command
identity and main-owned methods before awaits. The existing ledger validates and
checks every target's exact-restore and plain-patch artifacts before source
sequence capture. Preparation and reconciliation invoke no lifecycle action.
`execute` claims its one-shot lifetime before awaiting anything. It calls each
original lifecycle entry once in the host plan's descendant-before-root order.
Duplicate or concurrent execution refuses; neither a rejected response nor a
status read can dispatch another mutation.

At the native opt-in boundary, the coordinator composes original task authority,
all retained-artifact availability, original source sequence and a required
main-owned metadata-write predicate. The old whole-source guard remains required
at the first effect and is never rebased after owned changes. In-flight authority
checks do not insist that the source currently being removed still exists.
Membership predicates require the exact original observed removal and reviewed
membership scope. Every per-target predicate retires when that target's scoped
lifecycle call ends, including while the next original target is active.

An ordinary lifecycle success is not observation. Before advancing, the prior
target must report observed removal, membership-write acknowledgments and an
explicit disposition for any original branch. The coordinator then awaits the
required persistence port and uses the original read-only membership/retention
ledger to verify cache/primary convergence again after the final artifact await.
Pending/conflicting/unknown membership or failed persistence stops continuation.
Observed partial work survives; unattempted targets are not invented as refused
or completed. Private native error strings are not returned as public outcomes.
Owner retirement withholds the result. Mutation-deadline retirement can retain
truth for the still-authorized original owner's status read.

## Required production work

The required metadata `beforeEffect`, `beforeMembership` and `settle` ports have
NO default implementation. This coordinator is deliberately not an effect permit
by itself. Production wiring still needs the original cache-entry/row and primary
file write-phase witnesses through exact owned transitions. Actual agent-config
cache writes notify synchronously but persist later; a cache acknowledgment alone
cannot admit the next target. The read-only membership adapter does not flush or
repair, and this change does not weaken the ordinary native writers or flushes.

Reviewed controller/route wiring is also pending. Reverse artifact GET remains
503 before storage until the actual F guarded-read merge and route-consumer
final-send/bulk-bypass/cleanup proof. L consumes `assertRecoveryCurrent`; it edits
no control implementation and requires no later D control change. No capability,
PR or executor release is claimed by this checkpoint.

## Focused evidence

The coordinator cases use real disposable artifact persistence and the actual
observation ledger. Native Git/folder removals, metadata-write admission and
persistence completion are modeled. They cover one-shot/concurrent dispatch,
original owner/task/TTL fences, all-artifact retention, source and membership
refusal, missing branch disposition, already-absent targets, lost replies,
read-only status, stale callbacks, original-input copying, async final-predicate
refusal, disposal and late cache/primary uncertainty.

The protected-reader integration additionally uses actual host registration,
Git source inspection, independent patch generation/replay, four durable outputs,
source sequence and descriptor-safe primary-file membership reads. Only fixture
primary metadata changes. Both original disposable worktrees, raw working bytes
and indexes remain intact. Cache and native effects are modeled in this fixture;
it is not actual destructive executor acceptance.

178 author-run cases pass in one worker, without file parallelism, across:

```text
src/main/services/delete-patch-coordinator.test.ts
src/main/services/delete-patch-worktree-read.test.ts
src/main/services/delete-patch-removal.test.ts
src/main/services/delete-patch-outcomes.test.ts
src/main/services/delete-patch-membership.test.ts
src/main/services/delete-patch-reviews.test.ts
src/main/services/delete-patch-sequence-source.test.ts
src/shared/remote-parity-inventory.test.ts
```

That total includes 28 coordinator cases, 16 protected-reader cases and three
IPC inventory cases (no added IPC). Full TypeScript, scoped ESLint and diff
checks pass. Logs are `/tmp/files4002-l-coordinator-final-{joint,tsc,lint}.log`.
Earlier 136+3 at 0bbf59bf5 and 387+7 at 208fdc393 are separate
evidence. Native removal/OS Save, Windows-specific execution, devices, process
kill/crash and external-writer stat-to-dispatch atomicity are not newly proved.
