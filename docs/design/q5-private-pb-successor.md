# Q5 private physical backend successor

This is one **unwired private review candidate** under the extraction contract
`e5001edd3b405371522db938db923d5d7024a01c` and independent design review
`d3a0efaf9bfd42db84df7b94b86251cf80ba3a42`. It is not a production adapter,
catalog, activation, migration, root GC, runtime coordinator or feature PR.
Canonical tracking remains #3758; the independent producer identity concern
#3770 and future eligibility adapter are not resolved here.

## Preserved starting points

`079a257acf38b168b529fb7745dae97f686b72b8` remains the frozen WIP reference.
It differs from the executed `6007f8afa23bd507d1ce0802455037d93df1a26d`
only by six `.gitattributes` lines in two files, enforcing LF for hash-checked
frozen inputs. That is a static source bridge, not execution or acceptance on
079. Earlier root-state, reader, journal and index approvals remain limited to
their original sources. Historical WIP notes are retained as historical notes.

The private successor branches from 079. It deliberately does not compose
current application main: exact P1 module/type bytes come from the previously
composed c43 checkpoint, not a promise that the current runtime is integrated.
`runtime-hooks.test.ts` uses that actual module plus synthetic witnesses and a
real private journal. All unapproved backend receipt outcomes remain UNKNOWN;
no provider ACK mapper is introduced.

## Ownership and publication

- `NoticeFramedJournal` owns the only serialized queue and canonical real-path
  process opening registry. Checkpoint, commits, lookups, recovery and settlement
  share that queue. The guard is process-local, not a cross-process lock or CAS.
- `legacyNoticeCodec` preserves the supported legacy framing, field ordering,
  checkpoint namespace and opaque extras. Its cold state still loads full arrays.
  Frozen71 journal and both original CJS sources are kept with SHA identities;
  the active CJS fixtures are explicit adaptations, not unchanged execution.
- `sparseRootCodec` requires fixed installation, full recipient/generation,
  explicit version/profile and exact prior header. All roots cross a fresh
  descriptor/content/identity sync and directory barrier before append. Header
  digests are local metadata checks, not signatures or send authority.
- `NoticeJournalOwner` holds strong anchors only for current active attempts and
  pending claims. Historical proofs are WeakMap entries retained only by their
  caller-held original capability. No historical accepted-shaped row mints ACK.
  All contenders install synchronous claims before scheduling the same queue.
- Append publishes revision, digest, state, segment number, segment bytes,
  current file hash and anchor invalidation in one non-yielding internal phase,
  after sync, directory barriers and final file-hash bookkeeping. No driver or
  UI callback runs there. Unknown IO/invariant errors escaping the codecs poison
  admission; typed no-effect validation can release a claim. The legacy wrapper
  and unchecked inspection exceptions are described below.

Matched source-derived defects in the retained WIP were exposed by held-work and fault
controls and corrected here. Retirement previously selected anchors while an
already-admitted intent was still unpublished. It now closes admission, drains
the admitted prefix on the existing queue, selects conservative losses, and
waits for all selected producers before reporting their original error.
Post-preparation validation previously ran outside the poisoning boundary; an
unexpected validator exception now poisons while preserving the original error
and old publication. Record JSON/hash/frame construction uses the same typed
validation-versus-unknown-invariant distinction; its matched encoding-fault
control also exposed healthy admission after rejection in the earlier candidate.
These findings are source-derived, not observed runtime incidents.

## Known exceptional-path limits

Publication is one non-yielding phase, not exception rollback. The physical
backend assigns its state, revision, digest and position before calling the
internal anchor publication callback. That callback's explicit throw path is
capability-epoch exhaustion: settlement or recovery can assign an anchor status
and then fail the safe-integer check while incrementing its epoch. This is
practically unreachable in ordinary operation, but is not proved impossible.
If it occurs, the owner is poisoned with new backend metadata and partly applied
anchor invalidation. `current`, committed metadata getters and `snapshot()` do
not check health, so they can expose that view. They are unchecked inspection
surfaces under poison, not admission or receipt authority. No preflight anchor
transaction, rollback or production behavior change is introduced here.

The legacy codec intentionally wraps **every** error from its local reducer and
recipient validator as `NoticeLedgerValidationError`, including a reducer
programming defect such as `TypeError`. Its current reducer is copy-on-write and
this wrapper performs no IO, so a failed preparation leaves committed state
unchanged. The wrapper nevertheless classifies that failure as benign: the
backend can remain healthy and the claim can be released. Thus the general
unknown-preparation-error poison rule applies to errors that escape a codec,
including root-profile failures; it does not describe every original error
inside the legacy wrapper. This is a retained legacy compatibility limitation,
not a claim that reducer defects were distinguished or that future defects are
safe. Encoding and physical IO still have their separate failure boundaries.

## Finite review obligations and controls

| Obligation | Source and proof boundary |
| --- | --- |
| PB1 | Recovery selects the first <=50 active IDs from the newly committed state; unchanged/nonshrinking/repeated selections typed-refuse and poison. A51-attempt control and actual exit before batch two test restart/idempotence, old uncertainty and later work. |
| PB2 | Pure invalid settlement releases its claim without reviving blocked handles. Ambiguous after-sync failure retains failed ownership and poisons until close/reopen; unexpected prepared-state invariant error also poisons. |
| PB3 | Real-path alias and duplicate opens refuse; the registry remains held through queued IO and close, and failed open releases it. No filesystem CAS is claimed. |
| PB4 | Anchors are proportional to active same-process attempts, plus pending producer claims; settle/recover/retire release them. Held intent versus retirement includes duplicate retire and zero capability controls. Future receipt sources must still be drained by their owner before close. |
| PB5 | Held final bookkeeping shows old state/revision/digest/position and zero new anchor/capability. Strict in-memory mutants move individual publication fields early and remove ownership/recovery/retirement guards. Setup/compile errors never count as killed safety mutants. |
| Root barrier | Fresh cold traversal bypasses caches and syncs each reachable exact descriptor, including shared/reused trees, before directory flush. Tokens reject clones, wrong instance/roots/epoch and overlapping mutations; sync/corruption refuse. Native-sync removal is distinguished from a progress hook. |
| Legacy/failure | Actual frozen71 writer/new reader and new canonical writes/frozen reader preserve supported extras and payload bytes. Real child exits cover append and checkpoint cuts for both profiles. Explicit forced partial-tail truncation is labelled separately, saved before trim; complete checksum/length/interior damage refuses unchanged. Own-current temp failures preserve original errors and foreign residue. |

Exact commands, before/after head/tree/import hashes, raw output, original
failures, process exit traces and source-specific bridges are retained in a
private portable review package. These are bounded local storage controls, not
native power-loss, all-filesystem or current-main integration acceptance. Test
counts and results must be attributed to their executed source, including any
annotation-only runtime bridge; no old receipt is relabelled as final execution.

## Explicit limits

The whole-root barrier is a new pages API requiring independent exact-source
review and eventual native Windows/POSIX proof before reliance on those platforms.
Prior W1 reused-page approval does not cover the new traversal. Directory-sync
weak observations, symlink/identity limitations, single-writer assumptions and
lstat-to-rename/unlink races remain visible. The POSIX local controls are not a
Windows durability claim.

Root commits currently traverse all reachable roots. No throughput or whole-heap
bound is measured. Decoded index caches remain at most4 leaf plus16 index pages,
encoded at most256KiB each (~5MiB per index), plus parsed/transient expansion.
Root GC is withheld, so obsolete pages accumulate and retained storage is not
O(holes+active). Legacy arrays remain unbounded. IB3 identity/promise choices,
C1 adapter truth, catalog/R1 activation, generation adoption, migration/rollback,
human retry, runtime binding, provider ACK strength, UI and product acceptance
remain separate work. None prevents independent review of this private boundary.
