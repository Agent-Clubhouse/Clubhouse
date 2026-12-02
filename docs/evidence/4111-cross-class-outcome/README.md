# Pending cross-class ID outcome observations

Part of #4111 item5. Part of #3997. Part of #4013. Source/fixture checkpoint only: no production fix or replay policy change.

Separate mini/4111-cross-class-outcome from fetched mainac45c2e9f8baec845657b4c2d37ab8f9c96a6bd3. Exact fixture product777d86c7bc006a79d9429ebba715107e071dedb7. #4170 compact and #4164 proof remain separate and unchanged.

Nine cases exercise actual onRequest via the existing in-memory linked socket fixture. While an original same-link request is pending, inject another raw request frame with its same ID. This directly tests the receiver contract; ordinary client APIs themselves reject duplicate outstanding local IDs before sending, so this is a protocol-edge proof, not evidence that normal UUID generation collides. Both protected predicates are router-owned exact POST paths, not assertions from the body.

Observed baseline:

| Original pending | Incoming same ID | Observed result |
| --- | --- | --- |
| Recovery | Group write | HTTP409 request_conflict |
| Group write | Recovery | replay_unavailable |
| Recovery | Recovery | replay_unavailable |
| Group write | Group write | replay_unavailable |
| Ordinary | Recovery or group write | duplicate_id |
| Recovery or group write | Ordinary | duplicate_id |
| Ordinary | Ordinary | duplicate_id |

The first two rows reproduce item5; they are intentional observations, not assertions that these are the desired cross-class outcomes. Every row proves no second dispatch, no duplicate private body, original blocked handler remains intact and later produces exactly one effect/200 answer, and no sentinel in logs. No real socket/network/provider/account/device/grant effect.

## Proposed production seam — held pending allocation

annex-control.ts only: beside guardedReplies at883 add recoveryReplies:WeakSet<AbortController>. In pendingReply ~890 derive incoming recovery classification once and sameRecoveryClass = recoveryReplies.has(pendingReply) === incomingRecovery. Require that condition for BOTH existing guarded group digest-conflict409 and guarded replay_unavailable branches. A recovery-vs-other mismatch uses existing duplicate_id. At original classification ~914–916 record reply in recoveryReplies only when the existing recovery boolean is true. Keep guarded computation, same-class seen/digest/conflict rules, private/group call/write non-retention, original publication assertions, Wire capture, IDs, auth/grants, transport, runOnce/seen/TTL, other-link waiting and cancellation/timeout behavior unchanged. Other-link/completed cross-request conflicts are outside this pending same-link change. Request exact hunk allocation before any production edit; no shared control writer claim assumed.

This minimal proposal isolates recovery from the other guarded classes; it does not alter the existing relation among group-write, group-call and private-read classifications. If allocated, extend regression to the affected recovery/private-read boundary while preserving same-class replay controls. No broad class policy rewrite or new receipt class.

Initial9 focused WIP observations retained separately. Exact product777d86c7b:313/313 complete annex-control tests pass, covering existing P recovery, group writes, group calls, private reads, watch disposal, original publication, expiry/replay, bulk and ordinary transport semantics. Fixture lint0errors0warnings; whitespace clean. Full tsc not rerun for fixture-only work; no new typecheck/hosted/device claim. Node25.8.1, installed Vitest4.1.12 versus requested5.1.2, Darwinarm64; one worker/no file parallelism, checks staggered. Final evidence-only child's direct focused run is reported separately. No PR, extra review, hosted rerun or merge initiated. #4170/#4164 remain preserved.
