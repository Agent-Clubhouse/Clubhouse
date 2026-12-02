# Independent host-built human review and resolver

This three-file successor starts at preserved
`a5a53ee9119342e2b22a620026e9ffe6e4fa9419`. It adds only
`delete-patch-plan.ts`, its isolated fixture and this evidence. The outcome ledger,
existing native/config writers, artifact service, reviewed-command model, IPC,
renderer, peer registration and capabilities are unchanged.

## What is bound

`prepareHostDeletePatchPlan` reads the actual registered project list and agent
primaries through the existing bounded, descriptor-safe, read-only metadata port.
It resolves exact host project/agent IDs, not a controller path or a same-name
fallback. It creates the existing human `DeleteAgentsReview` shape with
`mode: save-patch` for `agent.deleteWithPatch`. The agent-owned `delete_agents`
builder is intentionally not invoked: its caller/grant/Ask path stays unchanged.
There is no human GrantRequest, invented agent/app principal or approval answer.

The original authority function, selected IDs/helper/force choices and host work
read port are captured before any await. Complete registry/config metadata and
generation witnesses stay bound through all work reads and final review acceptance.
Fast metadata identity/change-time checks protect preparation callbacks; full
bounded metadata receipts revalidate the host review at its acceptance boundary.
Selected roots changing into Dispatcher identities, same-ID incarnations, stale
registrations, role changes and metadata generations refuse. The returned DTO is
a copy and cannot replace the private original review.

The recursive helper inventory includes live descendants through disposed parents,
and separates all visible helpers from the destructive preservation targets.
Dispose includes every live represented descendant; keep preserves only the root
while still showing the helpers and their work. Per-project excluded branch lists
include every branch the represented operation would remove. A proposed private
removal order places descendants before parents, without granting any effect.
Global duplicate agent IDs, duplicate physical registered roots, cycles and
unregistered parent aliases refuse rather than silently omitting helpers.

The resolver exposes only represented target references, their original host
worktree, recorded `branchStartSha`, registration hash and preparation-only witness.
No guessed base or fallback directory is admitted. Main-owned prepared summaries
can be bound to original HEAD/path/branch/incarnation records for the outcome ledger.
Dispose metadata scopes name each affected row. Keep scopes name only the original
root and its live direct local/foreign helper links; grandchildren remain linked
to their kept parent. Explicit same-project `parentProjectPath` in keep mode is
currently refused because the existing local release predicate treats it
differently; this checkpoint does not rewrite that native behavior.

`force` remains exactly the person-selected boolean. This is a pre-effect review
and preservation resolver, not an override of local deletion/disposal gates.
Unknown, missing or failed worktree checks refuse even with force true. A valid
review with known work and force false does not silently convert to force true;
the eventual native executor must retain the actual mode-specific local gates.

## Bounds and execution boundary

The admitted metadata budget is 8 MiB across 32 fixed files: one registry plus at
most 31 projects. Each primary is capped at 4 MiB, with at most 5,000 agent rows,
64 visible live helpers and eight destructive targets. Each worktree observation
is capped at 32 KiB and the review must fit the existing canonical review limit.
Primaries are never recovered, migrated, quarantined or written by this module.
Backup-only, missing/unreadable or ambiguous helper inventory refuses.

The source witness is for review/preparation before the first effect. It must not
be reset after an owned removal or used to adopt changed metadata. Safe remaining
source sequencing, expected own config transitions and native membership witnesses
are still separate integrations. The existing all-target producer/preparation must
independently replay and durably retain both outputs before **any** helper/root
destructive effect. A plan or suggested order is not that preservation evidence.

The host worktree read is a required main-owned port, deliberately unbound to live
Git in this checkpoint. No preparation singleton, destructive executor, mobile
schema/dispatch, route, feature advertisement or remote artifact retrieval is wired.
The metadata reader's synchronous checks narrow same-UID replacement races without
an OS compare-and-swap guarantee; native/ref/kill limits remain unchanged.

## Author proof

Final source-byte proof: **52 passing author cases**, one worker and no file
parallelism:

```text
node node_modules/vitest/vitest.mjs run \
  src/main/services/delete-patch-plan.test.ts \
  src/main/services/delete-patch-reviews.test.ts \
  --maxWorkers=1 --no-file-parallelism
```

Thirty-one new cases use actual disposable registry/config files and the actual
bounded metadata/witness implementation. Worktree/Git inspection remains inert.
They cover exact host IDs with same-name projects, recursive cross-project and
disposed-parent cases, helper keep/dispose scopes, captured selection/read ports,
first/last-await authority retirement, registry/config/incarnation/role drift,
unsupported bases/roots, failed/unknown work even with force, cycles/parent aliases,
backup refusal without recovery, inventory limits and changed prepared summaries.

The adapter fixture passes the actual host review/resolver through the existing
`DeletePatchReviews` and A canonical `reviewedDigest` contract. A mismatched digest
does not reach retention/completion. The correct digest reaches an inert retention
port once; completion explicitly returns `inert_native_not_connected` refusal.
Reusing that command remains status-only. No placeholder successful delete or fake
grant is used. This fixture does not prove production artifact retention or native
execution. Its other 21 cases are existing reviewed-command regressions.

Full TypeScript, scoped ESLint and diff checks pass. The earlier 30-case exploration
is superseded, not added. Logs remain in `/tmp/files4002-l-plan-{joint,final-tsc,final-lint}.log`.
The predecessor outcome ledger's 64 checks and f623's native/config, real replay,
dual-output and local recovery evidence stay separately attributed and were not
rerun or upgraded into device/native acceptance.

Before the full integration review push, compose actual main and its IPC inventory.
Consumption of #4085 still requires the final actual landing, followed by integrated
saved-requester restart retrieval, same-scalar replacement denial and session-only
restart refusal. Executor/capabilities and remote retrieval remain held. No live
user worktree, Git/handoff/grant/delete effect, OS Save, device or watched branch is
changed, and no PR or release is implied.
