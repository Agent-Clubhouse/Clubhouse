# Desktop helper approval compatibility

The desktop branch includes five candidate commits composed onto main at `874c603f25cc5cd615155ff2bda4f33c4d8f91f3`. They applied without conflicts. The source candidate refs were left unchanged.

The consumer reference is the landed Go repository merge `5696286bf360c35c2ad9084429330ac04eff55a7`. All consumer reads used `git show` at that commit. The paths below are relative to that repository; line numbers refer to the merge contents.

## Wire agreement

| Desktop value or field | Consumer source |
| --- | --- |
| `agentState.version: 1`, optional `dispatcherHelpers.version: 1`; missing or zero versions leave the helper reader dormant | `Annex/Annex/Transport/AnnexCommands.swift:526-544`; `Annex/Annex/Companion/Adapters/CompanionLiveService.swift:1033-1046,1056-1057` |
| `GET /api/v1/mobile/agents/state` | `Annex/Annex/Transport/AnnexTransport.swift:298` |
| `agents`, `controllerHelper: true`, nonempty `agentId`, `pendingPermissionEvent.type: permission_request`, `agentLabel` | `Annex/Annex/Companion/Domain/CompanionDispatcherHelperPermission.swift:33-41` |
| `__dispatcher__` synthetic project | `Annex/Annex/Companion/Domain/CompanionModels.swift:265`; helper target uses it at `Annex/Annex/Companion/Domain/CompanionDispatcherHelperPermission.swift:20` |
| Event `data.requestId`, millisecond `ts` | `Annex/Annex/Companion/Adapters/CompanionChatProjector.swift:475-478` |
| `data.options[].optionId`, `label`, `kind: allow_once` / `reject_once`; `Allow` / `Deny` labels | `Annex/Annex/Companion/Adapters/CompanionChatProjector.swift:479-492`; `Annex/Annex/Companion/Domain/CompanionDispatcherHelperPermission.swift:23-24` |
| `data.toolName`, `title`, `rawInput.command` for the displayed command | `Annex/Annex/Companion/Adapters/CompanionChatProjector.swift:494-504,522-524` |
| Presence of `data.rawInput.toolInputTruncated` makes a helper request incomplete and deny-only | `Annex/Annex/Companion/Domain/CompanionDispatcherHelperPermission.swift:21-24,38-39`; `Annex/Annex/Companion/Domain/CompanionModels.swift:769-772` |
| `POST /api/v1/agents/:agentId/permission-response`, JSON `requestId`, `decision: allow` / `deny`, method `POST`, `application/json` | `Annex/Annex/Transport/AnnexTransport.swift:661-684` |
| `404 request_not_found` drops the card and schedules a new state read; `409 incomplete_representation` remains deny-only; `403` causes a refresh | `Annex/Annex/Companion/Adapters/CompanionLiveService.swift:1004-1016` |

The fixture additionally asserts the desktop envelope (`v: 2`, `sessionId: null`, `seq: 0`), running-row metadata, and truncation byte count. These are desktop shape assertions, not helper-specific consumer prerequisites. The phone constructs helper targets from the agent id and does not use row session metadata. An older catch-up reader patches only cached agent ids (`CompanionLiveService.swift:2205,2215-2227`); helper rows do not create catalog entries.

## Synthetic checks and deferred validation

`src/main/services/mobile-dispatcher-helpers.compat.test.ts` calls the real desktop route table and JSON body parser with in-memory requests, responses, permission queue entries and mocked discovery leaves. It never starts a listener or calls a phone. `test/fixtures/annex-mobile/dispatcher-helper-permissions-v1.json` contains independent, fixed wire examples. A small contract oracle checks the cited consumer fields and capability gate; it does not execute Swift.

The new suite covers unsupported capabilities, older cached readers, omitted idle requests, helper terminal-read refusal, exact permission display fields, oldest-request selection, bounded input and its deny-only marker, accepted allow/deny responses, repeated responses, invalid decision values, missing ids, agent binding, authorization rechecks, unavailable ownership, and matching synthetic review records for truncated helpers.

Tests, lint and typechecking: **NOT RUN**. The worktree has no `node_modules`; no install, dependency copy or symlink was used. Static whitespace checking used `git diff --check`. No phone runtime, live phone, network test, Go test, build, independent review or CI result is claimed.

Priority gates, including all suites in each file:

- `src/main/services/mobile-dispatcher-helpers.compat.test.ts`: `Dispatcher helper phone compatibility (Go 5696286bf, synthetic fixtures)`; nested suites `unsupported capability and older readers`, `permission data displayed by the phone`, `desktop response controls independent of the phone UI`.
- `src/main/services/mobile-dispatcher-helpers.test.ts`: `Dispatcher helper rows (#5685)`, including `helper identity`.
- `src/main/services/agent-config-persistence.test.ts`: especially `strict read-only durable inventory`; gate the complete file for the cache bookkeeping change.
- `src/main/services/annex-server.test.ts`: especially `Dispatcher helper approval rows (#5685)` and the queued permission response tests; gate the complete file.
- `src/main/services/annex-mobile-review-routes.test.ts`: `one-to-one phone review routes`.
- `src/main/services/annex-mobile-contract.test.ts`: `Annex mobile contract fixtures`, including capability fixture agreement.
- `src/main/services/annex-server-controller-terminals.test.ts`: `annex-server`, including helper identity and terminal route interactions.

[The test gate inventory](phone-helper-approval-test-gates.md) lists every complete test-file suite found by static relative import/mock matching against the changed modules, including shared fixture users. It is broader than the priority gates and does not claim a full transitive dependency graph. Execution and independent review on the pushed head remain deferred to the receiving agent.
