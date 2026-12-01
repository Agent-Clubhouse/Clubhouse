# Partial MCP-13 recipient project catalog

Branch: `mini/4013-project-reads`. Product/test commit: `02099c5fab8c3284440672f4e2c7f1a3c8c5bf92`. Exact composed proof commit: `e996e954599b03c2e32b65e3f27bf89fe8986345`, joining that work with fetched main `b29193354160996e492b836f5fdb64febad4acf4`. The main merge changed no owned read files. Frozen D1 / PR #4060 remains on its own branch; no writes to D1 or #4046 occur here. The source ledger and actual #4011/#4013 reconciliation were read during D discovery; the orphan ledger was never merged.

## Normal entry and authority

`list_projects` retains its local behavior when `machine` is omitted. An explicit paired computer name or fingerprint requests that computer's catalog over the existing pinned agent-call transport (`to: __app__`, `tool: list_projects`, empty args, original pairing epoch). Ambiguous/invalid/offline/old targets never fall back locally. No second Dispatcher runtime or connection is needed. This is a read-only callback beside configReader, separately wired at startAgentCalls; it never enters input/delivery queues or mutation receipts.

The source keeps its normal tool group and project.read catalog grant/Ask-first checks. Final read admission and return recheck the original running registration/nonce, group/grant and effective pinned member trust/publication. There is one send with a 10-second wait bound and no replay. Later read completion after authority loss is discarded.

The recipient derives `formatAgentAddress({agentId, machine})` from its authenticated pinned request. For each actual registered row it runs `decideGrant(address, 'project.read', {kind:'project', projectPath:registeredPath})`. Actual callerGrants for a foreign principal has an OWN-project default, with no local caller project; it is not project.read ANY. Neither a remote Dispatcher display name nor existing authenticated agent.read adds project.read. Explicit recipient-host saved path grants control the returned rows. No local agent registration or origin path is invented.

Only allowed rows receive metadata reads. The response carries the recipient fingerprint/name, observedAt, allowed project id/name/path/defaultBranch rows, an aggregate hiddenCount, and access flags distinguishing denial from Ask. No hidden row identifier, name or path is returned or probed for Git metadata. It never reads the person-facing SatelliteSnapshot or pending permissions. Cross-host identical paths establish neither yours nor sameRepository, so those local helper-placement markers are omitted remotely.

The original recipient policy is captured before registration I/O. Original publication/trust, current recipient grants and the exact registered catalog are checked after awaits and before return. Retirement discards every catalog byte. Native/read errors return a fixed bounded error with no paths. Unavailable default-branch metadata is null.

## Ask and remainder

At the fetched main used here, no remote-grant-approval.ts implementation has merged. A recipient Ask row is hidden and reports `askFirst: true, approvalRequested: false`; there is no fabricated requestId, pending request, approval token, parallel queue or human-answer operation. The future actual A adapter must be inspected after merge and use its exact target/args/human-answer contract. Management/group forwarding remains held independently.

This is partial MCP-13 only: explicit remote project reads. Automatic multi-host aggregation, helpers/Actions/handoffs/Needs-you inventories, management operations and remaining Package D rows are not claimed complete. Desktop/phone/Go/provider and second-Dispatcher-on/off device acceptance remain deferred; the implemented read path has no Dispatcher runtime dependency, demonstrated only with inert seams.

## Proof and limitations

On composed commit `e996e954599b03c2e32b65e3f27bf89fe8986345`: four affected suites pass **444/444**, one worker (regression.txt). Tests use fake transport, runtime and Git metadata; no live call, OS operation, device, approval answer or account action occurred. Cases cover actual foreign grant defaults, explicit path Allow/Off/Ask without hidden details, agent.read non-escalation, original registration/grant/publication/pin changes after discovery/metadata/transport, explicit app target and malformed args/epoch, no input ledger, source nonce/group/grant retirement, normal tool entry/local compatibility, startup callback identity, old-host refusal and unresolved read timeout without replay/fallback.

```sh
vitest run --project main src/main/services/annex-agent-call-host.test.ts src/main/services/annex-agent-calls.test.ts src/main/services/clubhouse-mcp/tools/helper-tools.test.ts src/main/ipc/mcp-binding-handlers.test.ts --maxWorkers=1
eslint src/main/services/annex-agent-call-host.ts src/main/services/annex-agent-calls.ts src/main/services/clubhouse-mcp/tools/helper-tools.ts src/main/ipc/mcp-binding-handlers.ts
tsc --noEmit
```

Shared installed binaries are under `/Users/masonallen/source/Clubhouse/node_modules/.bin`. ESLint reports **0 errors / 4 warnings**. Full typecheck reports **107 installed-environment diagnostics**, including missing SDK/editor/Azure modules and Claude Options mismatch, none in the changed paths; this is not a clean typecheck claim (typecheck.txt). `git diff --check` passes. An independent scoped review and exact hosted CI remain required before MBP landing. No PR or merge is performed by this evidence commit.

## Final bounded transport checkpoint

Corrective product/test commit: `66091b8a7848f068dcb72d906aca7cabe7163ee7` (still composed with main b29193354). This adds only optional main-owned signal/maxResponseBytes metadata to AgentCallTransport.post. The allocated agent-call startup closure passes those options to the existing postToMachine API; ordinary three-argument calls keep their original invocation unchanged. No other transport/startup listener, route, command allowlist or mutation serialization is edited.

Only this explicit catalog read supplies its own AbortSignal and 512 KiB cap. Its 10-second deadline aborts the underlying selected-host request as well as settling the wait. A mock which ignores cancellation and later produces private bytes cannot update the returned result. An oversized catalog returns no partial content. These are read failures, never empty-catalog success, a queued operation or permission to retry a side effect.

On committed `66091b8a7848f068dcb72d906aca7cabe7163ee7`, all **445** affected tests pass with one worker (bounded-regression.txt). Startup fixtures additionally prove the signal/byte cap reaches postToMachine and ordinary calls retain three arguments. Exact-head production ESLint has **0 errors / 4 warnings** (bounded-lint.txt). Exact-head tsc remains blocked by **107** diagnostics outside changed paths (bounded-typecheck.txt). Earlier 444 and 33 results remain attributed only to their earlier checkpoints; this section supersedes the final product proof, without altering those original logs. Independent scoped review/normal hosted CI and device limits above still apply.
