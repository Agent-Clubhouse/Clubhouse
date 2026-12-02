# First-effect review admission (Part of #4134)

This isolated successor of the B1/N3 candidate adds N2. The original five-minute
host review deadline is checked at submission admission, after retention and
immediately before the first requested runtime stop. If every represented agent
is already stopped, the final removal guard performs the same admission check.
Creating the coordinator or reserving metadata does not admit a first effect.

The first effect admits one independent, nonrenewable five-minute transaction.
Review expiry after that admission alone does not retire cleanup. The existing
preparation/host timers move to that transaction once, and repeated callbacks
cannot extend it. The original pairing, request, host epoch, runtime identities,
registration, retained artifacts and source/cache/primary witnesses remain
current requirements through every stop, flush, removal and membership effect.
Expiry of the transaction, authority retirement or source drift still refuses
further work and preserves the observed partial or unknown disposition. No old
command is replayed; reconciliation remains read-only.

Proof distinguishes three levels:

- The review model uses inert retention/completion ports and an injected
  monotonic clock to prove first-effect admission, fixed transaction expiry,
  original authority retirement and status-only reuse.
- Disposable Git/artifact preparation with controlled timers proves that the
  prepared source lifetime advances only once on admission and that expiry
  preserves already retained bytes.
- The actual receipt dispatcher, host plan, retained native adapter, exit-write
  flush and membership coordinator run against disposable Git/config/artifact
  stores. Runtime stop, root lock and destructive Git/folder/branch ports stay
  inert. Clock crossings cover expiry before native entry, at the first stop's
  final callback, at the first already-stopped removal, after an admitted stop,
  after an admitted removal and at the independent transaction deadline. Both
  original indices and all four artifacts are checked; a refused pre-stop
  admission leaves the original runtimes running and restores the gate.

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
