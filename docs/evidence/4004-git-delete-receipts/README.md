# REST-20: Git and durable deletion receipts

Current corrective product source and focused main tests: `cedf8a8be48d15cd14bbbd29f8dd965abd27028c` on `mini/4004-git-delete-receipts`.
Started from verified main `3b21df64fad8b48a36ef6e5c5fd1f24852f9361d`; composed landed #4026/main `619ad57db7726a7b6fd65c6558f8002b837d7a3a` by merge, preserving its target serialization and final-effect fences. Other named branches were not updated.

## Behavior

- The main process allocates the original host/intent handle before negotiation. A pinned, authorized capability GET must confirm receipt v1 plus the host epoch. Only an authenticated `404 {error:'not_found'}` confirms an older host and permits one unchanged legacy POST. Lost/malformed/refused negotiation stops as **not sent**. There is no fallback POST.
- The only Git serializer change wraps its final POST. All read query fields and mutation fields `path/message/branch/agentId/expectedWorktreePath/isUntracked/url` from #4026 survive. The host derives the worktree from registrations; supplied paths remain mismatch guards.
- The original POST carries an internal v1 epoch/intent claim. The host records pairing, canonical route/body hash and pending provenance **before** invoking the existing Git/delete service. Running/expired claims are not evicted to admit another effect. Reused IDs with another scope are rejected; matching duplicates read the existing attempt.
- Quick successful terminal responses retain their original body/status. Proven pre-dispatch refusals retain their error response; an unproven HTTP error after dispatch remains unknown with its original diagnostic. The host answers pending after 250ms. Each desktop operation request, including negotiation and lookup, has a 10-second absolute abort deadline and a 128KiB receive limit. A loss after dispatch stays unknown; no operation is automatically resubmitted.
- “Check outcome” uses only GET with the locally retained original host, epoch, ID and intent hash. Main refuses a different host/handle, disallows lookup before uncertainty, and blocks reads under a changed pairing. The host independently checks its effective (including session-only) pairing. A missing/expired/old-epoch receipt is unknown, never evidence of refusal or non-execution. Legacy hosts explicitly report lookup unavailable.
- Successful deletion remains queryable without requiring that agent or project to remain in the snapshot. Another pairing cannot read the retained outcome. The same `deleteAgent` service, helper choices and existing human review gates remain in use.
- Git sidebar, Changes and Delete controls disable additional mutations while uncertain. Status reconciliation can refresh reads and apply the original result, but cannot continue a push/open-browser workflow. Target changes/unmount retire old callbacks, including identical cwd on different hosts. The delete dialog retains its original display/receipt when deletion removes its snapshot row.

## Bounded retention and limits

The ledger is in memory and private to the server epoch. It admits at most 2,048 claims, 64 pending effects and 64KiB per retained result. Payloads expire after 30 minutes; replay tombstones stay until every claim is expired and settled, when capability discovery can rotate the epoch. Capacity refusal occurs before invocation. A still-running effect is never evicted/replayed. Main retains at most 2,048 attempt handles; resolved/not-sent entries can age out, while unresolved intents retain their replay guard across re-pairing as well. Restart or expired/missing status means unknown; this is not crash-durable storage or rollback.

A retained handler HTTP error is reported as an error with a warning that earlier effects may remain. An exceptional or oversized ledger outcome remains unknown. These states do not authorize retry.

No command allowlist, peer/approval, project-tools or agent-call files were edited. No live account, device, provider, browser, Git mutation or deletion was used in the proof. Git/deletion effects and responses are mocked. Temporary directories are empty resolution fixtures. Loopback route tests use test TLS identities; control transport/UI and terminal outcomes are modeled. Actual remote filesystem/Git operations and real network failure timing are not acceptance claims.

## Corrective boundary proof

The initial reviewed checkpoint was `86a82a851ae0d33dbeb938c5aa3b9dc69749cb20`, with product/UI source `67090e7642cd17d9f363b15ddb011c571d4db4c4`. The single targeted risk review identified two boundary corrections; this successor changes only those boundaries and focused main tests.

1. A healthy 202 is a receipt handoff, not cancellation. Receipt-backed effects retain the originally authenticated principal/pairing, host epoch/generation and project-registration subscriptions until actual settlement. Direct HTTP's normal finish/socket close no longer invalidates that work. Reverse work still checks the original live link and cancellation signals. Genuine pre-handoff cancellation, pairing/role removal or replacement, project registration changes, epoch/server retirement and a separate five-minute pre-effect deadline still prevent effects. Legacy unclaimed requests keep their existing request fences.
2. HTTP status alone cannot prove non-execution after dispatch. Ambiguous auth/protocol/server responses keep the original handle, diagnostic and intent lock, including when the local pairing changes. Check outcome remains GET-only under the original pairing/epoch. A bounded refusal header acknowledges **not dispatched** only for the exact version/epoch/intent ID and canonical operation hash. Mismatched/missing proof stays unknown. This response header changes no ordinary terminal body and introduces no write retry.

`corrective-main.txt`: **68 passed** on committed corrective source with one worker. The new route proof holds mocked Git discovery across the actual healthy direct/reverse 202. Root and selected-agent unchanged cases produce exactly one effect; re-pair, removal, project close/reopen, expiry and reverse-link closure produce zero. Direct and reverse cancellation before handoff produce zero. Deletion's pre-effect project lookup also spans 202: unchanged runs once, re-pair/removal run zero times. An effect followed by re-pair returns an ambiguous 403 without a refusal proof; another pairing cannot read its outcome. Client checks cover 401/403/404/409/500/503 after an effect, original-handle lookup and duplicate submission after re-pair, all with exactly one POST. The actual desktop adapter also preserves a scope-bound proven refusal without lookup or retry.

The earlier 38 mounted renderer and one preload checks below remain evidence for unchanged UI/bridge bytes. Current main/ledger/adapter proof supersedes the initial 41-check main run. ESLint remains zero errors with inherited warnings; the repeated full typecheck remains blocked by the same 107 inherited diagnostics, none in changed production paths. No real Git/delete/account/device effects were introduced.

## Initial focused checks

All runs used one Vitest worker, with no hosted retries or broad test campaign.

- `main.txt`: **41 passed** across the ledger/client, actual Git/delete REST handlers, final Git serializer, absolute deadline boundary, receipt IPC and route telemetry checks. Includes root/agent same-pin session re-pair during final discovery with **zero effects**, legacy response compatibility, duplicate intent, successful deletion after removal and read-only reconciliation.
- `renderer.txt`: **38 passed** across the mounted Changes/Delete controls, Git selected-target/sidebar action and existing deletion tests. Includes pending/unknown/not-sent, no continuation on lookup, late host changes and a removed snapshot row.
- `preload.txt`: **1 passed**, original host/handle through the dedicated receipt bridge.
- ESLint on changed production files: **0 errors**; existing server/client warnings remain. No lint configuration or import-boundary exceptions were added.
- Full `tsc --noEmit --pretty false` remains blocked by inherited missing Copilot, ProseMirror and Azure dependencies, plus the installed Claude SDK Options mismatch and their downstream errors. No diagnostics name changed receipt/Git/delete production files. This is not a full typecheck pass.

Commands (from repository root):

```
vitest run --project main src/main/services/annex-client.test.ts src/main/services/annex-server.test.ts src/main/services/operation-receipts.test.ts src/main/services/annex-operation-client.test.ts src/main/ipc/annex-client-handlers.test.ts src/main/telemetry/annex-telemetry.test.ts --testNamePattern 'REST-20|Git/delete|OPERATION_RECEIPT|registered|template|route table|#4001' --maxWorkers=1
vitest run --project renderer src/renderer/features/agents/review/operation-receipts.test.tsx src/renderer/features/agents/DeleteAgentDialog.test.tsx src/renderer/plugins/builtin/git/selected-target.test.tsx --maxWorkers=1
vitest run --project preload src/preload/index.test.ts --testNamePattern 'operation receipt' --maxWorkers=1
```
