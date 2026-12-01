# Bounded loaded-cache membership snapshot

This additive main-private reader follows preserved
`daa1dbad798302e4e44c93442402bdd0f72e3817`. It reads one caller-admitted registered
project path synchronously. It does not load, recover, watch, flush, repair or
write a project. It adds no IPC, preload, MCP, Annex or feature exposure.

`peekCachedDurableConfigs` distinguishes an unloaded cache from a loaded empty
inventory. Loaded rows are deeply detached. The named
`CACHED_DURABLE_CONFIGS_MAX_AGENTS` ceiling is 5,000, matching the delete-patch
plan's existing cumulative 5,000-row inventory bound across all registered
projects. It is not a global agent-creation limit. The count is checked before
serialization or deep copying; 5,001 rows return only `state: 'too_large'`, with
no partial rows. Metadata above 4 MiB also refuses before cloning.

The synchronous witness retains the original cache entry, revision, config
generation and content fingerprint. It retires on an entry replacement, normal
writer change, clear/load/clear, or observed in-place content change, and cannot
become current again after reporting retirement. Snapshot caller mutation leaves
the cache and witness intact. The existing global generation conservatively
retires this witness for changes in another project as well. This is a cache
observation, not registration, persisted membership, native removal, or mutation
authority. It cannot detect an unobserved same-content change and restoration
that bypasses all existing cache generation/revision notifications.

The next persisted membership adapter must independently compare the original
registered root and primary-file witness, distinguish cache/disk disagreement,
and accept only approved transitions under the original observed-removal receipt.
This checkpoint does not claim that adapter or effect sequencing is complete.

## Author proof

133 tests pass in one worker, without file parallelism:

```text
node node_modules/vitest/vitest.mjs run \
  src/main/services/agent-config-cached-inventory.test.ts \
  src/main/services/agent-config-reader-passive.test.ts \
  src/main/services/agent-config-connection-cache-display.test.ts \
  src/main/services/agent-config-delete-patch.test.ts \
  src/main/services/delete-patch-plan.test.ts \
  src/main/services/delete-patch-outcomes.test.ts \
  src/shared/remote-parity-inventory.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

The 12 new cache cases exercise the actual cache and existing writer with inert
in-memory persisted files. They cover unloaded/empty, no reader I/O, detached
nested rows, entry/revision/content retirement, invalid scopes, 5,000/5,001 and
the metadata byte limit. Two new host-plan cases use disposable registered
metadata to confirm the unchanged cumulative bound across two projects: 5,000
is admitted and 5,001 refuses before any worktree inspection. The adjacent
removal effects remain inert; this is not real filesystem persistence, native
removal or restart-retrieval proof. Full TypeScript, scoped ESLint, parity
inventory and diff checks pass on the final checkpoint. Logs are
`/tmp/files4002-l-cache-peek-final-{joint,tsc,lint}.log`.

Earlier 91/52/64/2,136 results remain separately attributed. At this checkpoint
#4085 is still open; only its actual final landing followed by integrated saved
requester restart retrieval, replacement denial and session-only restart refusal
can release remote retrieval and the destructive executor/capability. No live
settings, pairing, agent, user files, OS Save or delete was exercised. There is
no new platform/device/physical-crash or same-UID filesystem CAS proof.
