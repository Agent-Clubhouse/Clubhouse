# Same-process committed-claim correction

Part of #4111 checkbox 6. Part of #3997. Part of #4013.

Product f2460aa67cc9425258f99f5087e0949dcf30f99a, direct parent 63238119055c7850c5936a6e9c33b7cca58a532d. This correction supersedes the earlier living-process assumption. The original 175/175 receipt belongs to 30d2b9062, whose lost-ack fixture reset before any flush. It proved restart behavior only.

## Observed failure

At parent 632381190 plus the retained baseline-flush-fixture.patch, a real temporary outbox rename completed and the injected wrapper then rejected. Without resetting the service, two flushes caused one unexpected modeled POST. The focused run was 0 passed / 1 failed. The prior stale-status red receipt independently observed Queued instead of Unknown. Both red receipts remain here; neither is counted as corrective acceptance.

## Sender-only correction

Failed outbox persistence invalidates the stale cached list inside its existing serialized edit, before releasing the lock. If a nonempty durable list existed, an absent primary cannot be interpreted as a new empty outbox until an authoritative read succeeds. The attempt-save catch now reloads that primary: only original entries proven present and unclaimed retain the existing queued result. A committed marker or failed authoritative reload reports the existing outcome_unknown. No transport has been invoked at this boundary.

A later flush observes committed attempts, preserves their original operation IDs as Unknown and issues no automatic POST, both in the same process and after reopen. A genuine precommit failure reloads the old unclaimed record, remains Queued and can later deliver that same ID once under the existing queue policy. Missing/corrupt reloads refuse rather than using stale cache or replacing the queue. No new result type, retry policy, ID, receiver/clock/TTL/control/federation/registry change or permission surface. #4145 stays separately frozen.

## Exact-product proof

On committed f2460aa67: complete outcome22 + network95 + host58 = 175 passes in product-main.json; store-guard3 separately pass in product-guard.json (178 total). The seven claim-persistence cases include original-ID immediate and flush paths, true precommit failure, initial-enqueue failure, committed-but-rejected attempt in both send paths, same-process/reopen zero POSTs/effects and failed primary reload (missing and corrupt). Existing lost-answer, approval, offline, reconciliation, retained partial/unknown and ordinary local/receiver controls remain in the complete suites.

The missing/corrupt tests deliberately alter the temporary primary after the real rename, keep flushes refused, then restore those exact committed bytes before reopen. They do not establish recovery from permanently lost storage. The ACK-loss wrapper deliberately throws after awaiting a real rename; this models an ambiguous persistence acknowledgement, not an observed OS/kernel failure, physical power loss, real peer or actual transport acknowledgement. Transport/native board calls use two existing synthetic machines and disposable stores. No live effects or new identities.

Sequential fresh full TypeScript runs under the same dependencies: base370e0a345 and product each106 diagnostics, identical file/code/message multisets, zero added/resolved. Scoped ESLint0errors3 inherited warnings; git diff --check clean. Darwinarm64, Node25.8.1, installed Vitest4.1.12 versus requested5.1.2, TypeScript5.9.3. Single Vitest worker, no file parallelism; checks staggered. Windows/physical-peer acceptance deferred to normal CI/device owners. No hosted retry, duplicate review or merge.
