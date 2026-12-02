# Durable queue / pre-send claim persistence outcome

> Superseded for the post-commit acknowledgement/cache boundary by [correction-in-process](correction-in-process/README.md), then composed with landed #4145 in [composed-main](composed-main/README.md). The original 175-pass receipt remains attributed to 30d2b9062; its lost-ack fixture reset the host before the first flush and did not prove same-process safety.

Part of #4111 (checkbox6 only). Part of #3997. Part of #4013. No full-issue closing claim.

Separate branch mini/4111-claim-write-outcome from verified main370e0a345e363329c5aa495910bf554adf16a8c9. Tested product30d2b9062fa1d72f0904fc44ae2a0b0ed5f2fbb1, direct parent370e0a345. Final evidence child is src/test identical. The approved #4145 clock candidate4ceb2a860 and all prior worktrees/private evidence remain unchanged; this candidate does not contain its receiver clock/TTL hunks.

## Reproduced boundary

A connected person edit is durably enqueued with its original ID. The next atomic network-outbox replacement, which writes its pre-send attempt marker, fails. Previously that exception escaped as failure although the original durable item remained queued and could later send. On base370e0a345 plus the new focused fixture:0passes/1failure, actual injected rename error after enqueue. Raw red receipt retained.

## Narrow implementation

Production changes only sendClaimed's attempt-persistence await and its comment. Failure at this stage is definite non-dispatch: no transport function has been invoked. Returning the existing notSent:true result lets forward report its existing Queued/pending shape and lets a flush stop with the original item still waiting. It does not claim applied input, invent a replacement ID, clear uncertain markers, change a timer or add a retry policy. No new shared DTO/type/route/IPC, approval or grant seam.

Failure before the initial enqueue commits still fails with no future send. Once transport may have run, the original unknown/non-dispatch distinction remains unchanged. If the marker committed but its acknowledgement was lost, the living process still knows no POST occurred; after restart the persisted marker has no such witness and the existing Unknown/no-automatic-send policy remains. Queued is the original pending intent, not a guarantee of eventual execution or a claimed native effect.

## Exact-product proof

175/175 across complete outcome19, network95, host58 and store-guard3 suites. Four new inert storage/transport cases prove:

- Immediate enqueue+claim failure returns pending, no POST/effect at failure, then later sends the same original ID once and settles Applied.
- A queued flush claim failure retains the durable ID across restart and later delivers once when the pre-claim save succeeds.
- Initial enqueue failure leaves no queued operation or later POST.
- An unacknowledged committed marker reopens as Unknown and produces zero automatic POSTs/effects.

Existing lost-answer, exact read reconciliation, already-applied-before-claim-removal, pending approval, ordinary offline and lane/authority controls pass unchanged in these complete suites. No receiver/P/control/federation/registry/#4011/#4119 edit; no new lifecycle/role/membership action.

Affected ESLint0errors3warnings, source whitespace clean. Full sequential TypeScript checks on clean base and product:106 inherited diagnostics each, no added/resolved file/code/message multiset entries. Heavy checks staggered, Vitest one worker/no file parallelism, same shared installed dependencies; no full simultaneous build or install.

Darwinarm64, Node25.8.1, installed Vitest4.1.12 (package requests5.1.2), TypeScript5.9.3. Two existing synthetic machines in-process with disposable stores, modeled transport and temporary native board effects; no real peer/provider/process/account/grant operation or extra identity. Physical paired devices/Windows and normal hosted CI acceptance deferred. One bounded parent/MBP independent review candidate; no duplicate PR/review, merge or hosted rerun.
