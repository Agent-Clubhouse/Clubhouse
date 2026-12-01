# PHONE-11 selected-host quick-start parity (partial #4003)

Product/checkpoint: `b1c3dcd44766ea46322e6ed50f6d8bca8b0dc2e4`, composed from `71c4841059a019c6e804369d06f5c504e7921fd9` and fetched main `e752c3a041e0ed41d11e8784b7b71dd2aac6de54`.
Branch: `mini/4003-quick-start-parity`. No changes to other task branches or hosted PR heads.

## Behavior and authority

The existing per-project create-options response retains envelope version 1 and epoch, and advertises only the implemented quick contract as `quickSpawn.contractVersion: 2`. The existing quick form offers host-supported Access and a durable parent from the selected host/project. It sends a parent ID, never a caller-supplied cwd. The recipient resolves the registered project and strict primary parent, rejects another project/disposed/missing parent, and derives cwd/provider/model/system prompt from host-owned records. Explicit Access wins, then parent quick defaults, then host Default access. Providers that own permissions retain Ask semantics and refuse unsupported explicit Access. Human quick ownership and an empty delegation chain are retained.

A final `beforeCreate` guard preserves original effective pairing/trust, epoch/ordinary authorization, registry/config generation, exact primary project/parent identity and implicit Default access. Deferred preparation with revocation, removed registration, moved/disposed parent, changed Default access, changed pin or fresh pairing lifetime produces zero modeled creates; unchanged authority produces one. These are synthetic leaves, not actual runtime launches.

The v2 branch is inside `postMobileCommand` immediately after its existing opening comment. It uses the reviewed epoch and original command ID, makes one POST even on epoch mismatch, and never refreshes/downgrades/reposts. Missing, invalid or oversized reviewed epochs send nothing. Ordinary callers retain their existing branch/epoch behavior. An initially older host hides explicit choices and receives the exact legacy command shape. Host/connection/parent/support retirement after review disables action while preserving task text. The support-retirement case reloads options on the same connection generation. Existing draft/result handling remains in use.

## Exact product proof

All following checks ran on committed `b1c3dcd44766ea46322e6ed50f6d8bca8b0dc2e4`, one Vitest worker. Installed Vitest reports **4.1.12**; this is the available shared installation, not a claim about the lockfile's requested version.

- `main-focused.txt`: 3 files, **47 passed**, 1337 filtered. Command: `vitest run --project main src/main/services/mobile-control.test.ts src/main/services/annex-client.test.ts src/main/services/annex-server.test.ts --maxWorkers=1 -t 'PHONE11|exited quick agent cleanup window|quick agent spawning|reads the epoch from capabilities'`. Includes strict parser, one-shot client, host Access/parent/final-create fences, old quick route and cleanup/legacy epoch cases.
- `mobile-contract.txt`: full canonical `annex-mobile-contract.test.ts`, **70 passed**, including freshness. Only tracked wire fixture changes are additive accepted `agent.spawn` fields (`contractVersion`, `access`, `parentAgentId`) and the nested create-options marker. Legacy requests/receipts remain fresh. The canonical disk registry is modeled by its existing W fixture plus checked-reader/identity adapters; host fence tests use real disposable primary JSON files and mocked runtime creation.
- `renderer.txt`: **24 passed**, 22 filtered in two files: 18 mounted remote creation/form cases plus six existing local Access/cwd cases. The unrelated Composer leaf is mocked to avoid unavailable ProseMirror dependencies; the quick form and existing store/route boundaries are mounted/real, bridge I/O is mocked. No actual terminal input or spawn.
- `eslint-errors.txt`: targeted ESLint over all ten changed TypeScript files with `--quiet`, exit 0 / no errors; warnings are not asserted absent.
- `typecheck.txt`: full `tsc --noEmit` remains blocked by **107 diagnostics**, including unavailable shared SDK/ProseMirror/Azure declarations and existing Claude Options mismatches. No diagnostics name the changed quick-start server/client/parser/schema/form paths. No passing repository-wide typecheck claimed.
- `git diff --check` passed. `annex-agent-calls.ts` and `clubhouse-mcp/tools/agent-lifecycle.ts` exactly match composed main; landed #4060 Wake authority/beforeCreate implementation is preserved. The sole merge conflict was the canonical test's `trustOf` mock; main's equivalent projection was retained.

## Earlier/non-acceptance observations

`initial-contract-wip.txt` records the pre-composition working-tree run (subsequently checkpointed as `71c484105`): **69 passed / 1 failed** solely for the two expected additive fixture differences. This is separate from the committed 70-pass freshness run above. An isolated `agent commands` filter was invalid because it skipped the earlier capabilities test that initializes the fixture epoch; it is not product/baseline failure evidence. No unrelated settings fix was made.

## Limits and remaining acceptance

Source/unit/component/protocol proof only. Runtime/provider leaves and transport bridge effects are mocked; protocol suite uses local synthetic TLS/HTTP fixtures. No real spawn, credential/login change, arbitrary host filesystem path, device action or external service call. No Go UI or paired physical host/phone run, no device mixed-version rollout proof, no broad runtime suite assertion. PHONE-11 is partial #4003; patch/artifact/save and other L/G work remain owned elsewhere. Existing grants/human controls and receipt semantics are reused. Independent targeted review and hosted CI remain required before MBP landing; this branch does not merge itself.
