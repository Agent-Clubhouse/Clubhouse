# Inactive MCP12 group-call checkpoint

Part of #3997. This is work in progress, not activation or a completed acceptance claim.

Product under composed checks: `4813431188360800ed5a9f9c9aac2086962cd5f3`, parents `4757dd8e7931a580622d0a8c17baf231f73dd0b4` and actual main `415851d5d763b6415ce799d247ff7d26e160ec6a` (landed #4117). The evidence-only child does not change source or tests. The separate recipient-controls checkpoint and list_actions worktree remain preserved.

## Observed checks

- Complete affected eleven main suites: **1529 passed**, zero failed, on composed product 481343118. See composed-tests.json.
- Actual loopback HTTP/body-reader route fixtures: **4 passed**, 976 unrelated cases skipped, on that same product. Original pairing or transport retirement during the pending body refuses before the mocked receiver; unchanged and legacy no-group controls remain accepted. The receiver/native effects in these route tests are mocked.
- IPC remote-parity inventory: **3 passed**, same product. No new IPC channel in this slice.
- Changed TypeScript files lint: exit 0, **0 errors / 603 warnings** (includes inherited warning surfaces). Source-only `git diff --check <main> -- src` clean. Previously committed raw evidence in the recipient checkpoint has trailing blank lines; it is preserved unchanged.
- Full TypeScript 5.9.3 comparison against main 415851d5 under the same tooling: **106 diagnostics on each, no added or removed file/code/message diagnostic**. Typecheck is not green. Missing SDK/editor dependencies and the other inherited errors remain.
- Earlier product 4757dd8e7: **1525 passed** before the #4117 main merge; attribute that receipt separately.
- Prior dirty host-registration focused run: **71 passed / 1 failed**. The single failure queried getDelivery with reversed caller/call IDs. The corrected fixture retains the refusal-state assertion and passes in the full product runs above. This red receipt is retained rather than relabeled.

Tooling: Darwin arm64, Node v25.8.1, installed Vitest 4.1.12 (package requests 5.1.2), TypeScript 5.9.3; one Vitest worker and no file parallelism. No dependency install or hosted retry.

## Implemented but inactive

The new group-intent envelope and hash preserve legacy no-group bytes. The original source identity, selected receiver, effective pairing, publication epoch, group host/registration, caller binding, group membership, recipient grant and target registration remain checked across preparation and explicit approval follow-up. Roles come from recipient membership, independently of concrete sleep/wake action grants. Unsupported old-host capability refuses without an agent-direction fallback. Original pending handles remain bound to original operation identity; uncertainty never automatically resends.

Native tests use existing grant/Ask machinery with inert answers and modeled sleep/wake/provider/PTY effects. The registration hook is main-only and branded; the actual spawn preparation path checks it before registration and native creation. Legitimate own registration can proceed, unrelated replacement refuses, and ordinary callers retain no-hook behavior. Source/receiver durable-store tests use temporary files, including lost reply, reopen, spent/private-result withholding and duplicate identity controls. Original native answers are not retained in a replay catalog.

`GROUP_AGENT_CALL_ACTIVATED` remains **false**. Production receiver capability advertisement and native remote declarations are disabled. The pure bounded classifier exists but **no D annex-control edit has been made**.

## Required next acceptance

Matrix #4117 is now composed. Wait for actual F landing and compose its private-read predicate/publication contract before the allocated group-call control edit or any activation. Remaining proof: group-only guarded classification; concurrent/later duplicate nonretention and digest conflict; equal-scalar re-PIN before final publication; post-TTL durable zero duplicate effect; unchanged P recovery, D group-write, watch DELETE and F cases. Then run activation-specific proof and the one MBP security review on the published PR head.

No physical paired-device, Windows, live provider, account/login, real remote wake/sleep or process-launch acceptance is claimed. No production human answer, live native effect, hosted CI rerun or PR creation occurred for this inactive checkpoint. MBP retains landing and existing watched branches.
