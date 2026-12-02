# First-effect review admission (Part of #4134)

This isolated successor of the B1/N3 candidate adds N2. The original five-minute
host review deadline is checked at submission admission, after retention and
immediately before the first requested runtime stop. If every represented agent
is already stopped, the final removal guard performs the same admission check.
Creating the coordinator or reserving metadata does not admit a first effect.

The first effect admits one independent, nonrenewable five-minute transaction.
Review expiry after that admission alone does not retire cleanup. The fixed
transaction deadline admits new stops and new targets only. It is checked at
the final first-stop/removal callback and at later target boundaries, including
the final callback after asynchronous target entry. An admitted target finishes
its observation, branch, membership commit and reconciliation even if time
crosses the bound immediately after Git removal. The next target is refused.
Post-effect current() checks remain authority/task/source checks, without time.
The original pairing, request, host epoch, runtime identities,
registration, retained artifacts and source/cache/primary witnesses remain
current requirements through every stop, flush, removal and membership effect.
Host/preparation timers defer cleanup through active execution. The fixed
membership-writer timeout defers disposal only while an original admitted target
holds the original affected writer set; an idle sibling writer cannot indirectly
retire that target. Its pending expiry is released on target settlement or error,
without renewal, and ordinary flush waiters are released exactly once. Idle
writer expiry remains unchanged. Authority retirement or source drift still refuses
further effects and preserves the observed partial or unknown disposition. No old
command is replayed; reconciliation remains read-only.

Proof distinguishes three levels:

- The review model uses inert retention/completion ports and an injected
  monotonic clock to prove first-effect admission, fixed transaction expiry,
  original authority retirement and status-only reuse.
- Disposable Git/artifact preparation with controlled timers proves that the
  prepared lifetime advances only once, active cleanup is deferred until
  execution settles, and expiry preserves already retained bytes. Separate real
  primary/cache writer tests cover idle expiry, cross-project affected-writer
  holds, pending-expiry release and subsequent ordinary flushes.
- The actual receipt dispatcher, host plan, retained native adapter, exit-write
  flush and membership coordinator run against disposable Git/config/artifact
  stores. Runtime stop, root lock and destructive Git/folder/branch ports stay
  inert. Clock crossings cover expiry before native entry, at the first stop's
  final callback, at the first already-stopped removal, after an admitted stop,
  after an admitted removal and at the independent transaction deadline. Both
  original indices and all four artifacts are checked; a refused pre-stop
  admission leaves the original runtimes running and restores the gate.

The MBP review of `344da875d` was code-reading only: its test/mutation admission
was refused for memory. The author reproduced the mid-target defect with both
an injected clock and actual scheduled timer callbacks: immediately after the
first original Git-removal admission, the old code returned unknown before
membership settled. These red receipts remain separate. The correction's
regression requires that helper removal, branch disposition, primary/cache
membership and all four artifacts settle, then root admission refuses with an
accurate partial receipt and no replay. Destructive operations and stops remain
inert; actual disposable Git/index/replay/storage/metadata bytes are exercised.

The required author mutation checks individually remove the host's pre-runtime
review admission, restore review expiry inside current(), and remove the
coordinator's final beforeFirstEffect call. Matching red signatures, byte-for-byte
restoration and exact composed-head clean proof belong to the successor report.
These are not independently executed reviewer results.

Author mutation signatures (each protection restored byte-for-byte afterward):

- Removing host checkReviewAdmission from checkBeforeRuntime made the expired
  pre-stop case call killAgent once instead of zero times.
- Restoring the review deadline inside current() made the admitted-stop cleanup
  case throw `delete_patch_review_expired` after the original review expired.
- Removing coordinator beforeFirstEffect made its delayed first-removal case
  complete instead of refusing; the expected unknown refusal assertion failed.

The initial six-file settlement iteration passed 135 cases with one platform
skip. Its counts, the new failing mutation runs, and the original red regression
are not included in final composed-head acceptance.

The first expanded fixture run had two assertion failures: already-stopped
observations were incorrectly expected to be absent, and the transaction-expiry
case asserted disk bookkeeping before flushing the ordinary writer. Its log is
retained separately from corrected runs. The earlier 74 interim passes and all
iteration results are not aggregated into exact-head acceptance.

Production execution and its negotiated feature remain disabled. N4's force
default, controller clock-skew presentation and other #4134 rows are unchanged.
Author execution is macOS with disposable stores and inert destructive ports;
the conditional Windows case, physical exit/kill, live deletion, OS Save,
multi-device acceptance and crash recovery are not claimed. B1/N3 remains a
separate frozen reviewed candidate with its own exact-head evidence.
