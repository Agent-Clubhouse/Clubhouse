# Recovery / actual group-write pending collision correction

Part of #4111 item5. Part of #3997. Part of #4013. Partial work only.

The allocation supersedes the original generic recovery equality proposal, which was NOT implemented. Production changes only8 lines in the three released annex-control.ts hunks: a main-only WeakMap remembers whether the original reply is recovery or ACTUAL group-write; the pending branch returns existing duplicate_id only for those two ordered cross pairs; original host-derived classification populates that map. It does not store bodies, IDs or assertions in the map, serialize metadata, change grant/transport admission or touch Wire capture. Every existing digest/conflict/replay branch, seen/runOnce/TTL, cancellation, authorization and final publication remains unchanged.

Baseac45c2e9f8baec845657b4c2d37ab8f9c96a6bd3; composed actual landed main9d996d545a0c2002acb4d98e605d3d8827622782 (includes #4170). Exact tested product935461a469b66559515a6181741fe6c86f65cb9b has parentsf6b9e166672cd9aace5f710122aaec675c3477af and9d996d545. The original fixture-only checkpoint0ed2e3b8e and its private receipts remain intact; the four added unrelated controls were committed as15776d682 before production changed.

## Observations versus correction

Original nine cases and313 complete control passes remain attributed to777d86c7b, in the parent directory. Expanded13 unmodified-source observations pin four additional pairs: recovery→group-call remains409 request_conflict; group-call→recovery remains replay_unavailable; recovery→private-read and private-read→recovery both remain replay_unavailable. These outcomes are deliberately preserved, not claimed universally desirable. Normal UUID APIs reject a duplicate pending local ID before sending; these fixtures inject raw frames to exercise the receiver edge.

After correction, recovery→ACTUAL group-write and actual group-write→recovery both get duplicate_id. Same-class P/P and write/write still get replay_unavailable while their existing same-class changed-body409 behavior is unchanged. Ordinary pairs remain duplicate_id. Other-link waiting/completed receipts and cross-class replay are not redefined by this same-link pending fix. Every added case proves no second dispatch/effect, original answer delivered once only after release, no duplicate private bytes and no sentinel in logs. No native account/provider/device effect.

## Exact-product acceptance

Product935461a46:317/317 complete annex-control tests pass, including P recovery, D write/group call, F private-read, watch disposal, bulk, original publication and authorization, cancellation, seen TTL/conflict and ordinary receipt controls. Thirteen corrected focused cases pass before the composed full run; that initial focused receipt is attributed to its WIP bytes. Final evidence child is src/test identical; its direct13-case result is reported separately in handback.

Fresh sequential full tsc on actual composed main9d996d545 and product:106 diagnostics each, identical file/code/message multiset, zero added/resolved. Scoped lint0errors2 warnings; whitespace clean. Light author review confirms the new early return is restricted by BOTH original and incoming router-owned classifications; it cannot accidentally match group calls/private reads. The WeakMap lifetime follows the existing reply AbortController, no secret/receipt retention added.

Node25.8.1, Darwinarm64, installed Vitest4.1.12 versus requested5.1.2; single worker/no file parallelism, heavy checks staggered. Fake sockets/model handler barriers only; no live network/grants/runtime actions, new identities, hosted rerun or merge. Physical/Windows acceptance deferred. #3999 scope apply, clear, registry/binding/role/membership changes remain held and absent from this PR; their source trace was relayed separately to the parent. #4170/#4164 preserved.
