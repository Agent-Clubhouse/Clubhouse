# Independent all-target outcome reconciliation

This isolated successor starts at preserved
`f6239e82fb07fba851ee78f8ec17ba57854dea46`. It adds only the main-private
`delete-patch-outcomes.ts`, its focused fixture and this evidence. Existing
native/config, artifact, reviewed-command, IPC and renderer sources are unchanged.
It is not an executor, effect permit, remote recovery bridge or capability release.

## Observation contract

`DeletePatchOutcomes.prepare` captures the original owner/host/command identity,
original target records, membership scopes, both output summaries, read ports and
retention guards before asynchronous work. It accepts at most eight targets,
sixteen distinct outputs, 64 MiB total output, 8 MiB per plain patch and a 64 KiB
plan. Both artifacts for every represented target must match the planned hashes,
byte counts and formats. The real owner-bound store status is checked for every
reference, followed by the original synchronous retention guard and final store
availability fences. Incomplete retention, replacement owner or changed guards
cannot yield an observation sink.

The returned object grants no native admission. Future execution must still use
the existing host review, all-target preparation and original-target native fences
at every effect. In particular, the existing preparation guard must not simply be
called again after an owned helper removal and then treated as a new snapshot.
Remaining-target sequencing and expected own mutations require the real host plan
adapter; this successor does not silently skip removed sources or rebase a review.

Each original target gets a main-owned report callback. It validates the exact
path/branch/HEAD/registration/agent incarnation, expected membership scope and
monotonic progress. An observed removal cannot regress into a refusal; effects
cannot be reordered or replayed; unknown or wrong-parent membership scopes refuse.
Cache acknowledgements and branch observations cannot precede observed removal.
Reports are cloned, bounded to 256 KiB each and retained privately even after
authority retirement. Raw reasons/paths remain main-private. The public disposition
projection uses controlled states and whitelisted existing local kept-branch
reasons; unknown native branch text becomes `host_kept_branch`.

`settled` records that the actual native task has settled; a legacy `ok` or
`deleted` result is not evidence of individual target removal. Completion requires
every represented target's observed removal, a branch disposition where relevant,
and a fresh read witnessing intended live/cache **and persisted** membership.
That read port is currently modeled and must be supplied by the future host adapter.
The original read authority stays bound through every await and final publication.
The active mutation admission/deadline remains a separate existing guard; a pending
task flag must not be substituted for the owner lifetime needed for later status.

Membership witnesses and previously available artifacts are synchronously checked
again after the final awaited lookup. A Promise cannot masquerade as a synchronous
witness. A late native report invalidates the combined read; another explicit
read can reconcile it without executing anything. Reconciliations serialize. The
ledger has no submit, retry, stop, delete, membership-write or branch-write port.

## Honest independent outcomes

- Some observed removals plus a root refusal or membership pending/conflict/unknown
  remain **partial**; prior helper observations are preserved.
- A dispatched but unobserved effect remains **unknown**, even after repeated reads.
- All already-absent/refused targets remain **refused**, with the distinction still
  visible per target. Missing reports cannot be filled by a legacy success return.
- A missing branch disposition prevents completion; ordinary local kept-branch
  decisions can complete without deleting a branch containing later commits.
- Artifact availability/expiry stays separate from deletion disposition. An artifact
  expiring after observed completion does not rewrite what was removed. Fetching,
  listing or checking an artifact never claims a controller Save.
- Retired original authority withholds the combined result while private removal
  observations remain available to the main-owned host outcome pipeline.

## Author proof and remaining gates

Final source-byte proof: **64 passing cases**, one worker and no file parallelism:

```text
node node_modules/vitest/vitest.mjs run \
  src/main/services/delete-patch-outcomes.test.ts \
  src/main/services/delete-patch-removal.test.ts \
  src/main/services/delete-patch-reviews.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

Thirty new cases exercise real disposable artifact publication/status/expiry plus
modeled original authority, native reports and membership witnesses. They cover
complete dual retention before the sink, partial preparation refusal, owner/guard
replacement across awaits, native settlement, cross-project scope validation,
cache acknowledgement versus persisted observation, partial/absent/unobserved
states, kept/missing branches, late observation and membership drift, expiry
crossing a later lookup, retired authority, synchronous-witness enforcement and
private-error redaction. Actual `PatchRemovalProgress` generates the positive
report stream; all worktree/branch effects remain inert. The other 34 cases are
the adjacent original removal-protocol and reviewed-command regressions.

Full TypeScript, scoped ESLint and diff checks pass. The first 25-case exploratory
run and 62-case interim joint run are superseded, not added. The predecessor's
2,136 checks, native/config post-read fixtures, producer/replay and dual-output
proof remain separately attributed; they were not rerun or extended into a claim
of actual deletion. Logs remain in `/tmp/files4002-l-outcome-final-{joint,tsc,lint}.log`.

Artifact fixtures use normal private-directory checks on this macOS host. Windows
fixture construction injects inspection/directory-sync policy solely for model
portability; no Windows execution or production ACL/fsync support is claimed.
No original worktree or live user file is read or removed. Native/metadata actions,
OS Save, peer changes and devices are not exercised.

The actual host-built reviewedDigest plan adapter, report wiring, membership
read-witness implementation, post-own-removal source sequencing and public receipt
projection remain unwired. No IPC channel or feature advertisement was added.
Before the full integration review push, compose actual main and its parity
inventory. The saved-incarnation dependency is consumed only after #4085's final
actual landing, followed by unchanged saved-requester restart retrieval and
same-scalar replacement denial; session-only restart refusal remains explicit.
Local host-human retained recovery remains independent. Physical kill/power-loss
and same-UID filesystem/ref race limits are unchanged. No PR or release is implied.
