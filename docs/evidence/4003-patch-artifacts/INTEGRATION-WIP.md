# L integration work in progress

This successor merges preserved artifact checkpoint 044eb7303 with landed main
b5fed3b8f. No executor, capability, command, route, approval or Save wiring exists.

The first isolated producer builds a versioned JSON `.clubhouse-patch` package:
reachable HEAD history as a Git bundle, a separate full-index binary staged
delta, and full regular working-file bytes (including ignored files). Disposable
consumer fixtures unbundle original commits, restore the index separately and
materialize working bytes without staging them. This avoids the legacy producer's
live add/reset and swallowed errors. Ten real temporary Git cases pass; full
typecheck passes on this initial prototype. These are not delete-effect tests.

Provisional bounds: 4096 files/directories, 8 MiB/file, 16 MiB working payload,
8 MiB staged delta, 24 MiB Git bundle, 64 MiB encoded artifact. Refuse symlinks,
hard links, nested repositories, unsupported paths, nonregular files, non-SHA1
HEAD, conflicted/non-stage-zero index and intent-to-add/skip/assume flags.

This is NOT yet an accepted preservation contract or effect authorization.
Remaining work includes synchronous final original Git-control/root/file identity
checks after final asynchronous reads, robust format parsing/hash validation,
expanded history/replay limits, fault/empty/no-change refusal, metadata/platform
support and explicit consumer documentation. A successful prototype generation
must never authorize delete. The package format/limits need review before UI use.

All reviewed targets/helpers must independently round-trip before publication and
durable owner-bound artifacts must precede the first destructive effect. A plain
empty/no-change patch is not recovery evidence. Preserve original index and
authority/intent; never use the legacy exporter or silently enable force.
Actual receipt/review adapters, opaque GET and controller Save remain pending.
