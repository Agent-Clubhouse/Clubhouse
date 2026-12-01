# D1 original recipient witness correction

Reviewed checkpoint: `c5a6c742631d74d43ee8cd9c3425e5a6ef878018`.
Corrective product/test commit: `f399a1e6be509a9746c346ac893ce07d6441a1b3`.

The first slice captured original trust/publication/direction in the wake handler, after receiveAgentCall had already yielded for target description and its durable inbox claim. Replacement authority at either await could therefore become the handler's new authority. The added fixtures reproduced six erroneous modeled creations (pin, public-key trust or allowed-but-replaced direction at each await), with the two unchanged controls passing. See receive-witness-red.txt.

receiveAgentCall now captures the main-owned peer trust/pin, publication epoch/lifecycle and exact incoming direction before its first await for a new ordinary-agent wake. The same witness travels privately with its remote caller ALS context, is checked after description/claim, and is obtained by the existing handler/lifecycle/beforeCreate path without recapturing. Target, tool and arguments must match the admitted operation. No model or wire field can replace it. Sender fences, recipient permission checks, input receipts and local/managed spawn composition remain in place.

All **440** tests in the four affected suites passed on the exact corrective product/test bytes, before committing (receive-witness-regression.txt), one worker. On the committed SHA the eight new deferred-description/claim cases passed, with **147** intentionally filtered out (receive-witness-committed.txt). Unchanged authority creates exactly once; same-pairing-ID pin/trust replacement or an allowed direction with a changed original record creates zero, returning an authorization-revoked refusal. Existing handler and final deferred runtime preparation fixtures remain part of the 440-test run. All effects are modeled; no live wake, transport/device or provider operation occurred.

Commands use `/Users/masonallen/source/Clubhouse/node_modules/.bin/vitest`:

```sh
vitest run --project main src/main/services/annex-agent-calls.test.ts src/main/services/clubhouse-mcp/tool-registry.test.ts src/main/services/clubhouse-mcp/tools/agent-lifecycle.test.ts src/main/services/clubhouse-mcp/tools/agent-tools.test.ts --maxWorkers=1
vitest run --project main src/main/services/annex-agent-calls.test.ts --maxWorkers=1 -t 'MCP05 retains admission from before deferred'
eslint src/main/services/annex-agent-calls.ts
```

Changed production file ESLint: **0 errors, 4 warnings**. `git diff --check` passed. This correction did not rerun the full environment-blocked typecheck; prior proof.md records that limitation at its own revision. Paired desktop/phone/Go/provider proof and Ask-dependent management/group/read rows remain deferred. Only the finding's independent closure is requested, not a new broad review.
