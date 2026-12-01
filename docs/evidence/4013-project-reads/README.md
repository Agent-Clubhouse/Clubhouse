# Partial MCP-13: recipient-authorized project catalog

Branch: `mini/4013-project-reads`. Current corrective source is `ba3f0db502bdfab26e89ad1a900317661cc8b8ce`: a normal merge of GET correction `01350592b5ccfd12b5080699c5f7815519c25e4c` and fetched main `f20fe391e3b078f2cd497067fa6717a2ce10c96a`. Strict-primary correction is `47f1c608a` in its ancestry. D1 / PR #4060 and #4046 remain on their own branches; neither is updated here. The scheduling ledger orphan was read, never merged.

`list_projects` retains local behavior when machine is omitted. An explicit paired computer name or fingerprint requests authorized rows from that computer, with its identity and observation time. Unknown, ambiguous, unavailable or older peers never cause a local fallback. This slice covers explicit project reads only, not the entire #4011/#4013 scope.

## Recipient authority and privacy

The recipient derives `formatAgentAddress({agentId, machine})` from the original authenticated computer transport. It runs `decideGrant(address, 'project.read', {kind:'project', projectPath:registeredPath})` for each registered row, under its own saved callerGrants. The actual foreign default is OWN-project, with no local caller project; neither a Dispatcher label nor agent.read supplies project.read ANY. Explicit host path grants decide returned rows.

Only allowed rows receive metadata probes. The result includes recipient fingerprint/name, observedAt, allowed project id/name/path/defaultBranch, aggregate hiddenCount and access flags distinguishing denial from Ask. No hidden row identifiers/names/paths or human snapshot/pending-permission data is returned. Cross-host path text establishes neither yours nor sameRepository, so remote rows omit those local helper markers.

The source retains its local group, catalog grant and exact consumed Ask scope, original running registration/nonce, host trust and publication. The recipient retains original transport/publication/trust, policy and registry generation. A main-only AuthorizedProjectCatalog guard accompanies the result through the HTTP handler, which serializes only the MCP result and checks original request/server/effective peer/publication plus policy/registry authority before and after serialization. The guard is never transmitted.

## Two reviewed-boundary corrections

1. **Strict current primary at both snapshots.** The callback calls the existing `peekProjectsChecked({strict:true})` before metadata and again before returning. An unavailable primary refuses without recovery, stale .bak rows or a successful empty catalog. It probes no metadata after failed initial discovery. The shared default/local readers are unchanged. Actual-reader temporary-state fixtures cover torn primary, directory/unreadable primary, backup-only removed row, both files torn, and primary loss/unreadability after metadata with an old backup. Five cases reproduced the previous defect; one existing refusal control already passed (strict-primary-red.txt). The successful current tests also preserve fixture files without repair/quarantine.

2. **Authenticated, cancellable, non-retained GET.** The only catalog route is `GET /api/v1/network/agent-project-catalog?callerId=...&sender=...&receiver=...`. It accepts exactly those bounded caller/original-publication fields, derives the computer from authentication, and fixes the operation to list_projects with no model tool/role/target arguments. It sends `Cache-Control: no-store`. The pinned client uses existing GET transport semantics, a 10-second bound, AbortSignal and a 512 KiB byte cap. Catalog dispatch is removed from mutation POST /network/agent-call; hand-crafted catalog POSTs refuse. Ordinary mutation transport/replay is unchanged. No production annex-control change is made.

Existing reverse GET runRead ends/cuts off on cancellation and retains no result by ID. Real route/control fixtures verify deferred metadata cancellation, discarded continuation, then the same ID after policy or registration retirement. Completed GETs with the same ID also read afresh after retirement. No old private response, subsequent metadata probe, replay or local fallback occurs after retirement. An already-running metadata leaf may settle after cancellation; its result is discarded before further reads or serialization. Direct loopback HTTP cancellation and policy/registry/pin retirement during serialization expose no partial private bytes. Only generated loopback TLS identities, actual route/control/catalog/primary-reader code and mocked policy/metadata leaves are exercised; there are no live devices, agent effects or OS preference changes.

## Exact proof

All results below are on committed composed source `ba3f0db502bdfab26e89ad1a900317661cc8b8ce`, one worker, using shared installed binaries under `/Users/masonallen/source/Clubhouse/node_modules/.bin`.

| Check | Result | Evidence |
|---|---|---|
| Four affected unit suites (host/calls/helper/startup) | 452 passed | correction-unit.txt |
| Actual server/client catalog cases | 14 passed, 1208 filtered | correction-routes.txt |
| Existing control GET freshness and mutation retry/replay cases | 4 passed, 259 filtered | correction-control.txt |
| Entire route-table telemetry-template mapping | 1 passed, 16 filtered | correction-telemetry.txt |
| ESLint all 13 changed source/test files | 0 errors, 536 warnings | correction-lint.txt |
| Full tsc --noEmit | Blocked by 107 diagnostics outside changed paths | correction-typecheck.txt |

The full typecheck includes unavailable SDK/editor/Azure modules and a Claude SDK Options mismatch; this is not a clean typecheck claim. Production-only lint across the six main-process files had 0 errors / 99 warnings. `git diff --check` passes.

```sh
vitest run --project main src/main/services/annex-agent-call-host.test.ts src/main/services/annex-agent-calls.test.ts src/main/services/clubhouse-mcp/tools/helper-tools.test.ts src/main/ipc/mcp-binding-handlers.test.ts --maxWorkers=1
vitest run --project main src/main/services/annex-server.test.ts src/main/services/annex-client.test.ts --maxWorkers=1 -t 'project catalog'
vitest run --project main src/main/services/annex-control.test.ts --maxWorkers=1 -t 'reads are not remembered: the same id runs again|a request cancelled on the requester still runs to its end|the same id with a different request is a conflict|a retry while the original is still running waits for it'
vitest run --project main src/main/telemetry/annex-telemetry.test.ts --maxWorkers=1 -t 'covers every satellite route with a registered template'
```

The combined two-finding focus also passed **20** cases (1248 filtered) on evidence-only head `943b6479e42f06fb25f3178b27a4e1554c3ca55b`; see correction-focused.txt. The product bytes are unchanged from ba3f0db50.

Prior checkpoint logs remain immutable historical evidence: 444 at e996e9545, 445 at 66091b8a7, 34 focused at 193713632. The earlier POST transport described by those checkpoints is superseded by the GET correction above, not current behavior.

## Held scope

The composed main does not contain A's #4061 remote-grant-approval contract. A recipient Ask row remains withheld with `askFirst:true, approvalRequested:false`; no requestId, pending approval, token, parallel queue or answer is fabricated. Integration waits for actual merge and final contract inspection. Management/group operations, multi-host automatic aggregation, helpers/Actions/handoffs/Needs-you inventories and remaining Package D rows are separate follow-ups. Paired desktop/phone/Go/provider runtime proof remains deferred. This checkpoint requests only the two findings' scoped closure; normal exact hosted CI is still required before MBP landing. No PR or merge-to-main is performed here.


## #4063 composition after sole-writer handback (2026-12-01)

Composed source `becc0bbbe368e598f80fb7a57bd6be68b2acb1e6` has parents `311ef9dd54c31877ead80512532446bf255ce01f` and actual fetched main `9fbf41c290b625ed4428a022da3bb73749960af4`. Main already contains D1/#4060, remote Restart/#4048 and host availability/#4064. PHONE11 remains separate at `9268b21008a34086b361f043ab0eae1055f09f0a`, on hold with no edits here.

Four calls-test conflicts were unioned: main's peerKey and reset, full fingerprint/role trust projection, captureRemoteCallAdmission plus both catalog read exports, and all existing Wake/read cases. Moving-main collisions in annex-client.test.ts and annex-server.test.ts were also unioned, retaining both catalog/cancellation tests and host-availability route/effect tests/helpers. Self-review confirmed no additional production conflict resolution. The Wake agent-lifecycle.ts and agent-tools.ts product files are byte-identical to main; D1 receive admission and existing sender/recipient checks compose with the independent catalog code.

All bounded checks below ran on committed composed source `becc0bbbe368e598f80fb7a57bd6be68b2acb1e6`, actual shared Vitest **4.1.12**, maxWorkers=1:

- `main-compose-units.txt`: **469 passed** in host/calls/helper/startup suites; same four files as the earlier unit command above. Both new read behavior and landed Wake admission cases run.
- `main-compose-routes.txt`: **23 passed**, 1264 filtered, server/client filter `project catalog|host availability`; includes all conflicting route/helper cases and canceled/completed same-ID catalog replay, plus main's availability authority behavior.
- `main-compose-control.txt`: **5 passed**, 275 filtered; the four prior control GET/mutation replay cases plus the complete satellite route telemetry-template mapping.
- `main-compose-lint.txt`: ESLint on the three conflicted test files with `--quiet`, exit 0/no errors (warnings are not asserted absent).
- `main-compose-typecheck.txt`: full `tsc --noEmit` still blocked by **107 diagnostics** outside the affected project-read server/client/calls/host/helper/startup paths. No clean full-typecheck claim. `git diff --check` passed.

These receipts supersede no earlier revision attribution. They prove the normal merge composition, with local synthetic/temp metadata, route/control fixtures and mocked leaf effects. Physical paired devices, Go, runtime/provider launches and Ask-dependent management remain deferred. No live OS operation, real spawn/call or approval answer was performed. MBP retains CI watch/landing after handback; this update does not merge the PR.
