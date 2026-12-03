# Remote managed skills — DESK-17 / #4000

This slice mirrors the native Builder's `createPart`, `updatePart`, `forkPart`,
`backToShared` and `saveSetup` for managed skill bundles. It uses the pure
`SkillBundleEditor`, not the local PartDialog hooks. Scripts, assets, executable
flags, literal text and relative references are inert editor values. No process,
provider probe, delivery, installation or restart is introduced.

## Transport and authority

The original paired human main frame reads the host's recorded part and its full
payload through private chunks. Main validates the complete digest and native
skill grammar before returning a document-bound read proof. Review checks that
proof before the first upload POST and again before admission. Blocks and skills
have distinct proof domains. Controller nonces/proofs never cross the wire.

An upload is immutable after SHA-256 sealing. The review binds its sealed digest
to a single native admission; the prepared intent retains ids/digests, not an
ended upload/review request. Submit reacquires the native source under the
original apply authority. Recovery uses only the original operation's GET.
An uncertain create/fork is never submitted or created again automatically.

All staging, chunk, part-read and review responses carry the existing private-read
metadata: no bulk response, completed-response replay or private body in request
history. Source and authority assertions run at direct publication and final
reverse publication. Staging status/discard have no native Builder effects.

## Native limits and bounded staging

The native limits remain 500 files, 5 MiB decoded per file and 25 MiB decoded per
bundle. The encoded envelope allows 152 MiB, sufficient for worst-case JSON
escaping plus all native paths and metadata; base64 is measured in decoded bytes
by the native validator. There is no smaller remote skill-content limit.

Each chunk is at most 256 KiB decoded, with a 512 KiB request/response limit.
The private store bounds payloads, aggregate serialized-byte reservations
(608 MiB), eight active sessions, two sessions per original owner and 64 total
records. Reservations charge two body copies, and source preparation reserves
the full native envelope before it can allocate the original payload. No peer
declared whole-body allocation precedes admission.

Abandoned receiving/sealed/reviewed bodies expire after five monotonic minutes;
cleanup clears buffers and witnesses without applying or retrying anything.
Expired active native/source work keeps its reservation until its original
finally block returns. Terminal status is bounded and expires. Payloads are
memory-only and do not create filesystem staging paths or persisted secrets.

## Native persistence

Catalog and metadata commit receipts advance only this operation's exact native
write. Setup acceptance advances a detached native snapshot before listeners.
The original human fence travels into the agents.json queue and pre-rename
precondition. Possible/committed library ids and partial stages remain explicit.
Only refused, still-unpersisted fields owned by the operation are retired; every
disk commit and later local edit is retained. GET outcome never drains a write.
Existing local Access and both execution-policy checks/default callers remain
unchanged.

## Evidence and remaining acceptance

Gated validation covers 2,826 unique tests across 20 focused files, with two
expected skips. The initial complete run passed 2,825 cases; its only failure was
an incorrect new assertion that repeated private GETs are refused. The corrected
six-test direct/reverse subset passes, proving fresh GET execution, POST review
replay refusal and kind-only completed history. Production code did not change
for that fixture correction. Typecheck passes; lint covers 30 changed TypeScript
files with zero errors (565 warnings).

The tests include a full native 25 MiB decoded binary bundle through chunking,
review and submit, a controller upload larger than a single control frame, byte
and session admission/expiry, original source/owner/document/digest binding,
uncertain create/fork no-replay, agents.json revocation before rename followed by
an independent local write, pure full-file editor behavior and private draft
retirement. These disposable fixtures claim no live app/provider or paired
desktop acceptance.

Managed MCP editors on staged transport are the next separate slice. Repository
imports, delivery preview and Dispatcher-role Builder targets remain separate
follow-ups. Live paired desktop/Windows/Linux acceptance remains tracked by
#4077. This evidence does not claim acceptance for those deferred surfaces.
