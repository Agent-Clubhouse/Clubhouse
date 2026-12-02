# Opt-in primary publication and cache acceptance

Part of #4003. This successor preserves 54f1fc44dd3012c9a1e44493a31a5af1752c3f7c.
The allocated `commitPatchMembership` helper sits beside the private cache peek.
It neither loads nor recovers a project. Capture requires the original loaded,
pristine cache with no dirty/pending write, timer or barrier. It pins that entry,
revision, content and namespace. Existing `writeAgents`, `startFlush` and
`updateDurableConfig` signatures/behavior are unchanged.

The bounded reservation uses the existing pending-write/barrier mechanism. Normal
mutations still change their own revision and dirty state and immediately retire
L's original witness. They are never overwritten. Normal flush barriers wait for
L's release, then retain their existing merge behavior. Disposal releases them;
a fixed five-minute timer is a backstop, never extended by successful commits.
Watcher notifications cannot drop a cache while its reservation is pending.

Only root delete, helper dispose (including its wrong-parent path) and foreign
helper release gain the optional commit port. That path computes detached changed
rows and passes original/changed rows plus the exact original target and intended
membership scope. A refused port leaves live rows untouched. Ordinary/no-option
and earlier protocol-only fixture paths retain their prior write-back behavior.
The coordinator requires a main-owned commit method and binds it to its original
active target, observed removal, scope and receipt history. Retired callbacks
cannot commit during another target. No IPC, wire DTO or renderer callback is
accepted as a commit predicate.

## Publication contract

The storage adapter requires a synchronous exact-transition approval. This is a
required main-owned port, not a permissive default or a human permission answer.
The original primary must match the reviewed rows. Registered root/config
namespaces, original primary, authority and cache are checked through publication.
Only owned, single-link regular primaries without special/group/world-write bits
are replaceable. Primary mode/group are preserved; the existing backup is left
untouched. Windows publication explicitly refuses. POSIX code paths are present;
author execution below is macOS only.

A private 0700 fixed stage contains at most one 4 MiB payload per admitted
project. It is exclusive: a leftover or someone else's stage refuses before
effects and is not adopted, recursively deleted or automatically recovered.
The payload is written and synced, then verified through its held descriptor.
Final identity, change-time, size, parent, original primary and authority checks
run synchronously immediately before rename. The approved descriptor/version is
checked against the staged pathname. No payload hashing occurs in that final
synchronous rename section.

Rename dispatch is recorded before the syscall. A thrown error can be uncertain,
including an injected error after actual rename. After publication, held bytes
are verified again and their exact stamp must survive the awaited parent fsync.
Cache acceptance is a separate synchronous boundary against the original entry
and revision. Only this owned accepted transition advances the writer's expected
primary/cache state; external changes never become a new baseline. Post-rename
cache drift leaves the observed disk publication intact and stops continuation.
Changed published bytes are unknown and are never accepted as committed rows.

Main-private observations independently record publication (`not_attempted`,
`renamed`, `unknown`), disk bytes (`original`, `observed`, `unknown`), cache
(`not_accepted`, `accepted`, `unknown`) and stage cleanup. Failed publication
permanently retires the writer; there is no mutation retry. Cleanup removes only
its held stage inode. Limits are 5,000 rows, 4 MiB encoded rows and eight scope
commits per writer, within the existing plan's cumulative 5,000-row bound.

Active-process disposal/expiry and cleanup differ from process exit. A physical
exit can strand the fixed stage (at most one bounded payload per registered
project), causing a concrete recovery-required refusal on restart. No claim of
automatic restart cleanup is made. Original artifacts stay independently retained
in host app data. No OS-wide CAS protects against a same-UID external process
between final checks and path-based publication; physical kill and other OSes
remain deferred acceptance.

## Author evidence and remaining integration

The actual cache/store fixture invokes ordinary `updateDurableConfig` with
`helperTemplateId` and `flushAllAgentConfigs`. A pre-effect race refuses L while
the normal setting persists. A post-rename race refuses cache acceptance; the
ordinary three-way flush preserves both the setting and L's disposed membership
on disk. Other cases cover pending flushes, primary/cache/namespace replacement,
staged inode/content changes, late destination changes, directory-fsync failure,
rename errors before/after publication, watcher notifications, listener reentry,
mode/link limits, stranded stages, fixed expiry and 5,000/5,001 rows.

The native root integration uses actual retained artifacts, cache/primary writer
and outcome reader; native removal remains inert. Three caller-class refusal
fixtures prove detached rows preserve live cache on refusal, including foreign
scope and wrong-parent. The legacy persistence/watcher/managed-setting cases
are separate regression coverage. Exact final suite identities/results are in
the checkpoint handback and `/tmp/files4002-l-membership-write-final-*` logs.

Production construction of the exact host-plan transition predicates, complete
metadata disposition projection and reviewed controller wiring are still
pending. These main-private primitives enable no destructive executor, command
or capability by themselves. Reverse GET remains refused before storage until
F's actual guard merge and L's route-consumer proof. No real worktree/agent
removal, OS Save, live setting, pairing, grant, phone or device action ran.
