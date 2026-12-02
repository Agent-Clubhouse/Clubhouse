# Original sources across owned Git control changes

This independent successor preserves `208fdc393ab7cc9f4238d6220f67ed70450e82b7`.
It adds a main-private source observer and host-plan binding. No native executor,
controller action, IPC, route, command entry or capability is enabled here.

The existing producer and its original whole-source assertions stay strict. Its
package schema and source-version calculation are unchanged. Metadata is retained
only by an opt-in internal capture; ordinary generation does not keep another
metadata map. The new capture must match the original reviewed source version,
HEAD, configured branch and registered common Git repository. The same original
host-plan review guard is checked before/after capture awaits; it is never rebuilt
from a post-effect view. Inner reads keep their descriptor/metadata and original
authority checks without rescanning every full review for every file.

`captureSourceSequence` takes the original private ledger observation function,
captured once before awaits. Effect checks accept no caller-supplied receipt body.
Capture refuses any already-reported operation, including an unchanged-looking
kept-branch observation. It cannot recapture after its own effect. Subsequent
observations must match the original per-target tuple, remain monotonic and
cannot authorize replay of a terminal target or continuation after refusal.

Every remaining worktree retains its original file/directory/index/HEAD/control
metadata. Only a matching observed removal permits shared common-directory
timestamp changes. Only its original reported removed branch can explain a
deleted loose/packed ref. Remaining loose refs retain their exact original
metadata; packed ref values/peeled values must equal the original projection
minus those particular branches. New refs, rewritten values, unreported or kept
branch removals, replacement namespaces, changed source bytes, HEAD or index
refuse. A post-read packed-ref lookup failure refuses; it is not reclassified as
an initially absent file. No source/ref baseline is updated after an effect.

Checks use descriptor-safe bounded regular ref files and synchronous metadata,
never index refresh, filters, hooks, fetch or a mutation. Limits are eight targets,
8 MiB aggregate captured source metadata, 4,096 ref namespace nodes / 32 levels,
and 2 MiB ref-file bytes per common repository. The observer holds no decoded
working bytes, bundle, patch or response body, and disposal retires/clears it.
The host binding also refuses a destructive root containing any originally
admitted app/project metadata root, including another registered project.

## Focused author evidence

136 cases pass, with two Windows-specific cases unexecuted on macOS, in one
worker with file parallelism disabled:

```text
node node_modules/vitest/vitest.mjs run \
  src/main/services/delete-patch-sequence-source.test.ts \
  src/main/services/delete-patch-worktree-read.test.ts \
  src/main/services/delete-patch-generator.test.ts \
  src/main/services/delete-patch-preparation.test.ts \
  src/main/services/delete-patch-plan.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

The 34 sequence cases read real disposable sources and exercise temporary Git
refs: loose, packed, mixed/shadowed and nested refs; original index/working bytes;
unrelated ref changes with an unchanged raw source version; wrong branch/common
repository; namespace/ancestor alias redirection; duplicate physical targets;
source/index/HEAD/authority drift; report mismatch/regression/replay; locked or
linked controls; and a bounded injected post-read lookup failure. The full-review
boundary case prevents accidentally quadratic source-tree rescanning.

The protected-reader integration uses the actual host plan, two independently
replayed preservation outputs per target, and all four durable retained artifacts
before a modeled helper transition. Its source feed is the actual original
`DeletePatchOutcomes` ledger. Only disposable ref metadata changes; the helper
worktree is not removed. The remaining original source passes while the old
whole-source pre-effect assertion still refuses. No human answer is fabricated.

Full TypeScript, scoped ESLint, diff and IPC inventory checks pass. Exact-source
logs: `/tmp/files4002-l-source-sequence-final-{joint,tsc,lint,ratchet}.log`.
Earlier 387+7 at 208fdc393 and the 20/29/47/132/134 interim runs are not added to
this result. No live files, worktree/agent removal, OS Save, grant, pairing,
setting, device or hosted retry was exercised.

## Still required

This is not a standalone effect permit. The native coordinator must compose it
with original task/pairing/target authority, all-target durable availability and
the separately captured original metadata-row transition fences. Use it at actual
Git/fallback dispatch; in-flight authority checks must not insist that a source
already being removed still exists. Past observed removals remain in the outcome
ledger if any later guard fails. Local branch disposition keeps the #2226 rules.

The write-phase metadata fence/coordinator and reviewed controller wiring remain
unwired. Reverse artifact reads remain 503 before storage until actual D then F
guard landing and consumer proof, using the landed `assertRecoveryCurrent` name
without pairing-recovery classification or control edits. Executor/capability
release and the combined MBP review/PR remain held. Windows/Linux, physical
devices, kill/crash and external-writer stat-to-dispatch CAS are not newly proved.
