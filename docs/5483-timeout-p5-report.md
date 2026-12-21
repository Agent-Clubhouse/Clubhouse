# #5483 Part 5 static implementation report

Base: `7bf272196e0a19ef8ef11bfbaa5160b9169687bc`. Branch: `refactor/5483-with-timeout-p5`.

Both private withTimeout implementations removed. Telemetry SDK intentionally retains its old suppression of both operation outcomes as explicit `.then` handlers; its deadline remains unreferenced. Other fallback waits propagate operation rejection. Shared waits always dispose their deadlines, also fixing timer leaks on early settlement.

Interval history correction: Part 1 migrated the service intervals; Part 2 migrated deadlines and Part 3 heartbeats. Telemetry intervals remain native on this base. Structural guard pins all seven existing telemetry assignments and Annex staleEvictionInterval, while migrated services allow none. dispatcher-lead-outbox.ts was already retired. No quick-agent/pop-out or protected file edited.

## Site disposition (original base line numbers)

| Original site | Disposition |
| --- | --- |
| `src/main/chat/acp/driver.ts:1142` | Retained — Timeout aborts controller before rejecting. |
| `src/main/chat/claude/driver.ts:734` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/driver.ts:768` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/driver.ts:1032` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/driver.ts:1115` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/sdk-transport.ts:162` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/sdk-transport.ts:310` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/sdk-transport.ts:325` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/claude/stream-transport.ts:214` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/copilot/driver.ts:164` | Migrated — shared withTimeout preserves rejection factory. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/copilot/driver.ts:169` | Migrated — shared withTimeout preserves rejection factory. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/chat/copilot/driver.ts:1467` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/chat/copilot/driver.ts:1515` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/chat/copilot/driver.ts:1564` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/orchestrators/adapters/codex-chat-driver.ts:745` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/orchestrators/adapters/start-abort.ts:42` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/orchestrators/base-provider.ts:403` | Retained — Timeout kills the probe through its controller; preserve synchronous side effects. |
| `src/main/services/agent-artifact-sandbox.ts:193` | Retained — AbortSignal.timeout plus native close event listeners, cancelled together in finally. |
| `src/main/services/agent-config.ts:1871` | Retained — Timeout logs slow-project warning before resolving. |
| `src/main/services/agent-runtime/chat-driver-health.ts:124` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/agent-runtime/chat-runtime.ts:966` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/agent-runtime/chat-runtime.ts:2329` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/agent-runtime/chat-runtime.ts:2653` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/agent-runtime/chat-runtime.ts:2686` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/agent-runtime/chat-runtime.ts:3354` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/agent-runtime/chat-sent-files.ts:109` | Retained — Timeout invalidates active capture before returning fallback. |
| `src/main/services/annex-agent-calls.ts:802` | Retained — Timeout aborts request controller before rejection; three authority-fenced catalog/dispatcher reads. |
| `src/main/services/annex-agent-calls.ts:907` | Retained — Timeout aborts request controller before rejection; three authority-fenced catalog/dispatcher reads. |
| `src/main/services/annex-agent-calls.ts:1047` | Retained — Timeout aborts request controller before rejection; three authority-fenced catalog/dispatcher reads. |
| `src/main/services/annex-server.ts:1703` | Retained — Timeout registers abandoned read and attaches cleanup before rejection. |
| `src/main/services/annex-startup-probe.ts:21` | Retained — Combined cancellation signal races probe and aborts operation, not a standalone timeout arm. |
| `src/main/services/annex-voice-broker.ts:793` | Retained — Injected setTimer/clearTimer dependency preserves host/test clock and timeout sentinel. |
| `src/main/services/clubhouse-mcp/tools/dispatcher-delivery.ts:184` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/clubhouse-mcp/tools/managed-tools.ts:1264` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/context-window.ts:39` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/dispatcher/dispatcher-call-summary-helper.ts:268` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/group-project-delivery.ts:1493` | Retained — One captured real-timer budget shared across a repeated quiescence loop. |
| `src/main/services/group-project-notification-store.ts:181` | Retained — Captured real timers intentionally bypass fake timers in test settlement utility. |
| `src/main/services/handoff-capacity.ts:23` | Retained — Timeout aborts controller before rejection. |
| `src/main/services/handoff-transfer-source.ts:178` | Retained — Shared request deadline reused to bound descriptor invalidation on failure. |
| `src/main/services/handoff-transfer-source.ts:181` | Retained — Shared request deadline reused to bound descriptor invalidation on failure. |
| `src/main/services/handoff-transfer-transport.ts:36` | Retained — Timeout aborts transport before rejecting. |
| `src/main/services/handoff-worker.ts:201` | Retained — Attempt cancellation/expiry invalidates continuation authority before settlement. |
| `src/main/services/handoff-worker.ts:231` | Retained — Attempt cancellation/expiry invalidates continuation authority before settlement. |
| `src/main/services/headless-manager.ts:964` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/headless-manager.ts:1005` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/held-message-approval.ts:52` | Migrated — shared withTimeout preserves rejection factory. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/html-preview-network.ts:213` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/icon-images.ts:106` | Migrated — shared withTimeout preserves rejection factory. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/mcp-installations/broker.ts:89` | Retained — Abort/quarantine protocol coordinates admission and late completion. |
| `src/main/services/mcp-installations/claude-query-adapter.ts:257` | Retained — Cutoff starts only after external channel abort, not at race entry. |
| `src/main/services/mcp-installations/oauth.ts:106` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/operation-receipts.ts:72` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/provider-quota.ts:397` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/provider-quota.ts:433` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/provider-quota.ts:633` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/provider-selection-catalog.ts:54` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/services/scribe/scribe-judge.ts:1452` | Retained — Launch race uses early abort; spawn-disposal race uses injected clock. |
| `src/main/services/scribe/scribe-judge.ts:2225` | Retained — Launch race uses early abort; spawn-disposal race uses injected clock. |
| `src/main/services/startup-decision.ts:42` | Retained — Non-timeout lifecycle, cancellation, process-exit, refusal, handoff or restart race. |
| `src/main/services/timing.ts:121` | Retained — shared primitive implementation. |
| `src/main/services/voice/azure-voice-live-backend.ts:1402` | Retained — Three-arm credential/timeout/session-ended race. |
| `src/main/services/voice/group/group-call-coordinator.ts:1279` | Retained — Injected timer/clearTimer pair; explicitly treats both operation outcomes as settled. |
| `src/main/shutdown-guard.ts:124` | Migrated — shared withTimeout preserves rejection factory. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/telemetry/facade.ts:483` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/telemetry/sdk.ts:141` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |
| `src/main/telemetry/sdk.ts:143` | Migrated — shared timing helper preserves the existing timeout outcome and operation rejection handling. Existing milliseconds, classes/messages and reference behavior retained. |

## Changed files

- `src/main/chat/claude/driver.ts`
- `src/main/chat/claude/sdk-transport.ts`
- `src/main/chat/claude/stream-transport.ts`
- `src/main/chat/copilot/driver.ts`
- `src/main/services/agent-runtime/chat-driver-health.ts`
- `src/main/services/agent-runtime/chat-runtime.ts`
- `src/main/services/clubhouse-mcp/tools/managed-tools.ts`
- `src/main/services/context-window.ts`
- `src/main/services/dispatcher/dispatcher-call-summary-helper.ts`
- `src/main/services/handoff-worker.ts`
- `src/main/services/headless-manager.ts`
- `src/main/services/held-message-approval.ts`
- `src/main/services/icon-images.ts`
- `src/main/services/operation-receipts.ts`
- `src/main/services/provider-quota.ts`
- `src/main/services/provider-selection-catalog.ts`
- `src/main/services/timing.test.ts`
- `src/main/services/timing.ts`
- `src/main/shutdown-guard.ts`
- `src/main/telemetry/facade.ts`
- `src/main/telemetry/sdk.ts`
- `src/shared/settings-capability-inventory.ts`
- `test/timing-interval-guard.test.ts`
- This report.

## Deferred gates

No npm install, npm test, vitest, tsc, eslint, Playwright, Electron, push, rebase or PR creation performed. All execution, compiler, lint, module suites, hosted CI, independent exact-head review, desktop/provider/platform acceptance and paired-desktop socket acceptance are explicitly deferred. Fake-timer and structural test definitions added but not executed. Acceptance remains deferred pending these gates; this commit is not a landing approval.

Static review: no new timeout constants or passive rejection suppression outside the preexisting telemetry contract; no namespace spies, prohibited fake-timer spies, explicit any, @ts-expect-error, .at(), Object.hasOwn or production-source reads in src test definitions added. Existing tests were searched for timer spies/internal helper assumptions; execution compatibility remains deferred. Inventory pins refreshed only for modified pinned sources; final committed-blob verification is reported to the parent separately.

Existing timer-spy finding: `src/main/telemetry/history-recipient.test.ts:200` spies on `global.setTimeout`; it was not modified. Runtime verification of timer-spy compatibility remains deferred. Catch clauses in every touched production file were statically inspected for reporting, rethrow or explicit exemption; preexisting passive fallback catches now carry explicit exemptions preserving behavior.

Committed-blob inventory verification: 409 source pins, 44 reader expressions and 166 review-root/built-in manifest files; zero mismatches, missing pins or duplicates. Only the three modified pinned source hashes were refreshed. Git hooks/execution checks were deferred under the assignment prohibition; independent exact-head review is still required.
