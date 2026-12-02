> Current candidate proof is in the final section below. Earlier 158d696e0 counts remain attributed to that historical product.

# Host write clock / applied receipt retention candidate

Part of #4111. Part of #3997. Part of #4013. Only #4111 checkboxes1/2, not full issue completion.

Branch mini/4111-group-write-clock begins at supplied landed main370e0a345e363329c5aa495910bf554adf16a8c9. Tested product158d696e09462be7b1ea5c39860fc4cb592bc761, parent51f775f78d8f866e5aaa1fe8c7cf6c6cb62e0ee0. Final evidence-only child changes no src/test. Files owns subsequent composition; old worktrees and private evidence remain untouched.

Authorized settled receipts now retain for seven-day admission TTL plus60seconds, while sender admission still allows at most30seconds future skew. This makes receipt pruning later than the latest admitted queuedAt's entire window. Protected/uncertain claims and capacity watermarks remain unchanged. Landed watermarks already blocked exact replay after TTL pruning; the reproduced gap was loss of a still-admissible receipt and resulting Unknown, not a newly observed duplicate effect. Legacy receipts retain their original TTL and admission behavior.

A finite sender timestamp more than30seconds ahead returns a determinate Refused result mentioning clock skew before writing a claim, asking approval or reserving a sequence. Invalid or expired timestamps remain Unknown. Original request/operation/pairing authority checks still precede admission. The actual connected sender settles the refusal, clears its claim and does not POST again on flush. No new wire fields, transport classes, grants or activation.

Exact-product author proof:182/182 across complete group-project-network.sim106, group-project-host58, group-project-outcomes.sim15 and store guard3. Eleven new clock cases cover maximum future skew, TTL housekeeping at seven days+15seconds, exact retention edge, receipt reload/restart and no second effect; ±30second admission boundaries; >30second refusal with no claim/sequence/effect/approval; invalid/expired Unknown; unchanged legacy receipt TTL; subsequent valid same-batch work; actual sender Refused settlement/no resend. Lint0errors3warnings; whitespace clean. Full tsc106 inherited diagnostics on both clean base and candidate, zero added/resolved file/code/message multiset entries. Heavy checks were sequential, Vitest one worker/no file parallelism; shared installed dependencies, no builds/install.

Baseline source370e0a345 with the initial six clock fixtures:3 passed/3 failed (receipt pruned during its valid skew window; future-clock attempts threw Unknown). Raw receipt and exact initial fixture hash retained. A later legacy control initially compared Date.now's fake time against a new Date legacy timestamp; it was corrected to use the recorded timestamp. The connected-sender fixture initially omitted flushOutbox's host argument; corrected. Those fixture mistakes are not product defects or claimed passing runs; final182 are on committed product bytes.

No annex-control, federation, registry, membership/role or #4011 code edit. P unaffected by production diff; no D232 activation. See remaining-rows.md for read-only reconciliation and exact later seams, including the user decision against cross-computer start_helper.

Tooling: Darwinarm64, Node25.8.1, installed Vitest4.1.12 (package requests5.1.2), TypeScript5.9.3. Actual temporary stores/board effects and two synthetic machines inside one process; no real peer/device/provider/account action, live grant, extra identity or OS process. Paired device/physical Windows/hosted runtime proof deferred. One parent/MBP independent review and normal hosted CI still required; no merge/release authority taken.


## Final rollback / replay-barrier safeguard

Final tested product ca661fc7297042fdf34161886e08d4c08cc9c103 adds one clock-rollback control after the original evidence checkpoint6f27c8fa7. The final evidence child is identical src/test to this product.

A host clock rollback can make an already-admitted identity appear future-dated. The future-clock branch therefore reads the existing private receipt store before asserting a new pre-claim refusal. A matching receipt or persisted sender replay barrier returns Unknown, never a false claim that an earlier effect did not happen. Unreadable history cannot prove absence. The original request witness is rechecked after the read. Only a readable store with neither matching receipt nor barrier evidence gives the clock Refused result. This does not create a receipt or approval, repeat an effect, or change expiry/legacy semantics.

Exact final product:183/183 in the same four complete suites (network107, host58, outcomes15, store guard3). Twelve new clock cases include real receipt reload/retention edges, deterministic absent-claim refusal, unchanged legacy timing, actual connected sender settlement/no automatic resend and known receipt/watermark rollback uncertainty. Typecheck106 vs clean base106, no added/resolved file/code/message diagnostics; lint0errors3warnings; source whitespace clean. No extra process/device/identity, grant, activation, federation/registry or control edit. Full suites finished before the final typecheck; no simultaneous full builds. One independent review remains parent/MBP-coordinated; Files composes the candidate.
