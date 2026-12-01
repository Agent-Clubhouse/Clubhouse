# #3999 MCP-07: retained refusals and explicit successor intents

Scope: `hand_off_request` between existing Dispatcher controller connections. The
request service, MCP router response and tool schema change; peer writers,
settings, grants, human approval answers and code-transfer handoff services do
not. Base: `619ad57db7726a7b6fd65c6558f8002b837d7a3a`.

The response reports retained delivery and explicit receiver outcome separately.
Queued input does not establish recipient acceptance or completion. Indeterminate
transport effects remain described as unknown, including the possibility that
work started. An explicit terminal receiver report takes precedence over an old
transport diagnostic.

Calling with the original `request_id` and exact text observes the original
record. A separate submission requires both `retry_of` (the latest retained
attempt) and a fresh stable `new_intent_id`. It keeps the original local request,
caller, remote peer, target and pairing, and extends the original causal lineage.
The previous attempt must have refused/expired delivery or a declined/failed
outcome; answered and still-active work are ineligible. Concurrent successors
serialize through existing atomic store updates. Reusing an intent with different
arguments refuses; reusing it unchanged observes its record without resending.
A durable successor marker also prevents reconstructing a lost successor from an
older retained refusal. Missing original records refuse a successor; no forgotten
operation is reconstructed. Existing record retention/budgets still apply.

The original refusal, reason and outcome remain intact. The successor is a new
request with a new transport key, not a reset of the old delivery. Existing
pairing/current checks, paused-link and resource admission checks, prepared
transport and receiver-local grants/triage remain on the path. Unknown delivery
requires inspecting the target before a deliberate separate submission; a new
intent cannot guarantee that the earlier uncertain work did not happen. Neither
MCP task text nor a new intent answers a human approval.

## Focused proof

All transport, runtime and configuration effects are mocked; storage checks use
isolated OS temporary directories. No real handoff, activation, settings change
or installation is exercised.

- `dispatcher-federation-requests.test.ts`: refusal retention, explicit distinct
  intent and stable repeat, original peer/content/local-request binding, competing
  successors, pairing retirement while admission waits, active/answered refusal,
  declined/failed outcomes and lost successor/original records.
- `dispatcher-federation-request-store.test.ts`: real atomic settings-store reload
  retains both intent identities and the original refusal; injected rename failure
  rolls back admission and supersession without sending.
- `dispatcher-federation-runtime.test.ts`: real MCP router and request service with
  inert adapters, actual-state response, explicit paired fields, controller/local
  request checks, paused/replaced pairing, unknown effect and no automatic new
  intent, and explicit answered-report precedence.
- `clubhouse-mcp/tools/federated-request-tools.test.ts`: existing typed admission
  refusals through the ordinary tool registrations.
- Selected existing `dispatcher-federation-receiver.test.ts` cases exercise local
  allow/ask/off decisions, pending human prompts, forbidden approval-answer tools
  and retirement during configuration I/O, using its existing isolated fixtures.

Full repository typecheck is not claimed: the shared local dependency environment
reports SDK and renderer dependency/type errors. Hosted CI, actual paired desktop
and phone acceptance and real receiver execution remain outstanding.

## Remaining #3999 rows

ACT-07 human-owned handoff blocker controls, ACT-08 connection/tool/orchestration
controls, ACT-10 group project management and the non-Action/project portions of
PHONE-14 are outside this MCP-07 slice and remain unimplemented here. #4000 owns
Actions; #4010 and #3977 track the project portions. No claim of whole-issue parity
or device acceptance is made.

## Separate #4023 Windows diagnosis (read only)

Original job: https://github.com/Agent-Clubhouse/Clubhouse/actions/runs/46574894916/job/142394976321
(attempt 1). Head `0c59fd414d5d04669de995e49343f5e30b17a8c8`; checkout
was merge `6d0322005303c7595806ca64c2705fafb44006c5` into base
`5c64f5bba8dcac959c2d13cc75cbd9ffa0af1745`.

The exact-ID bulk test timed out at 30,663 ms against its existing 30,000 ms
budget; the file took 47,771 ms, and its adjacent 100-row update/delete test
8,150 ms. One test failed; 782 files and 17,598 tests passed. The original Linux
2/2 job `142394976360` succeeded. The test performs 1,024 sequential immutable
page updates with per-file fsync mocked, then real directory flush, cold paging
reads and per-file stats. Its existing comment records previous hosted Windows
25–45 second sensitivity.

`pages.ts` blob `f058508d00c11bf48001d0ef188cf9881bf78d47` and `pages.test.ts`
blob `e4c7b5f807f233ed685bc34594c47d2be1a9010b` match at the PR head, merged
main parent `e80f9b5ca` and run base `5c64f5bba`. No notice-ledger/config/package/
workflow changes exist between that main parent and PR head. The log has no
intra-test phase or failed pagination assertion. This leaves the trigger
unresolved: unchanged real-I/O timing sensitivity is supported, but an
environment-only cause or a pagination defect is not established. This diagnosis
changed no timeout, skip, CI run, PR or production source and started no retry.
