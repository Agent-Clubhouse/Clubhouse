# Actions read explicit follow-up checkpoint — incomplete

Part of #4011. No release, PR or completed final-publication acceptance claim.

Tested product: `adc80f9410598022d9baad17d23df31d75ca64e9`, parent merge `f42f8f58f399903963588072d3ef6d535e7e0c8c` (parents retained `49ed708111aff0d0c124a0709969ee16b8f2be57` and actual main `08888231888db68c2da96295fd6e7128bc9d21f9`). The evidence child changes no source or fixture. Main includes landed #4074, #4082 and #4117; the old retained checkpoint's proof is separately attributed in ../WIP.md.

## Author proof on adc80f941

- Seven complete affected main suites: **951 passed**, zero failed; main.json.
- Actual loopback TLS/reverse Actions GET fixtures: **5 passed**, 981 unrelated cases skipped; route.json. Includes the real authenticated foreign app-grant adapter and existing human grant queue with a synthetic in-memory answer, fresh exact follow-up and consumed-handle refusal. The row projection is mocked in route fixtures; separate real Actions engine fixtures cover reader-specific owner/source/device/history filtering.
- Shared IPC parity inventory: **3 passed**; no new IPC channel.
- Changed TypeScript files ESLint: exit0, zero errors / 574 warnings. Source diff whitespace check clean.
- Full TypeScript5.9.3 versus actual main088882318 using the same installed tooling:106 diagnostics each, no added or removed file/code/message diagnostic. Typecheck is not green.

Main suite counts:
- annex-actions-read-approval.test.ts: 11
- annex-actions-read.test.ts: 15
- annex-agent-calls.test.ts: 187
- annex-client.test.ts: 638
- annex-project-read-approval.test.ts: 12
- remote-grant-approval.test.ts: 15
- action-tools.test.ts: 73

Earlier interim 285+5 checks remain attributed to their earlier working-tree bytes. Preserved interim red evidence includes one direct sender alias acceptance (211 passes/one failure, now requires the original fingerprint consistently) and three fixture cleanup failures (282 passes/three failures, nonexistent unregister corrected to existing untrack). Assertions were retained. These are not relabeled as passing runs.

Node25.8.1, installed Vitest4.1.12 (package requests5.1.2), TypeScript5.9.3, Darwinarm64; one worker and no file parallelism, shared installed node_modules, no dependency install.

## Implemented within the allocated reader slice

The initial pinned GET still carries only callerId/sender/receiver. The dedicated Actions GET/client add optional exact operationId/requestId fields for explicit follow-up. The list_actions declaration has optional computer and opaque IDs; local calls and project-read semantics are preserved. Its refusal-only preflight and final Ask check reject unavailable/spent/wrong-owner/stale handles before a local prompt, queue or recipient read. A live handle still requires the current native local action.read grant and original source admission.

The recipient resolves the authenticated foreign caller address and app-scoped action.read, without a federation or Dispatcher override. Ask uses authorizeRemoteGrant and its existing queue, exact args/context and caller-isolated one-shot answer. Bounded handle state stores IDs/provenance/currentness only, never catalog/results. Initial request lifetime is checked through queue preparation, while the separately retained original operation is independent of that completed HTTP response. Follow-up requires both the original operation and its fresh request. Allowed follow-up reprojects current native reader-specific rows and checks the projection through serialization. No history endpoint, per-action grant, management schemas or human catalog/snapshot were added.

Lost consumed replies remain spent; no cached row, renewed approval or automatic read/retry occurs. Unsupported/failed reads do not use local or mutation fallback. Caller retirement/grant change, original host/epoch/pairing change and an alias instead of original fingerprint withhold the read.

## Blocking acceptance dependency

F retains shared reverse dispatch, controlTarget and onRequest. The Actions handler now composes the existing assertRecoveryCurrent carrier with original request/effective pairing and reader projection, but current main's reverse dispatch/rawSend cannot yet enforce this private GET carrier. After actual F guard landing, compose it and opt in ONLY this dedicated GET through landed privateRead route metadata. No shared control or dispatch edit was made in this checkpoint.

Required final proof remains: direct refusal before first body byte; reverse re-pair, equal-scalar re-PIN and grant retirement after handler completion/before rawSend => authorization_revoked and zero catalog bytes; in-flight duplicate replay_unavailable, live delivery and no catalog content in logs. No PR or independent review until this dependent integration and proof are complete. One proportionate independent review then normal MBP landing.

No physical device/Windows/live Actions run, provider process, real human answer or saved permission change was exercised. Synthetic loopback/temp/in-memory fixtures only. Inactive group-intent a9fb57589 and other owner checkpoints remain preserved; parked management/user-held scopes are untouched.
