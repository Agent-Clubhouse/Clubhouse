# D1 MCP-05 remote ordinary-agent wake proof

Product/test commit: `cfc2209a5ef560b7e4f7bd24264974bc6dd54fb4`.
Base: `56d2376ab59f2345c613d919c147502a60e83be8`.
Branch: `mini/4013-recipient-authority`.

The four affected suites passed **432/432** on the exact product/test bytes committed above, before committing (regression.txt). After committing, a focused run passed **22**, with **410** intentionally filtered out (committed-proof.txt). Both runs use one worker and the shared installed Vitest v4.1.12. No effects were performed against a real agent, runtime, remote host or account.

Commands (binaries under `/Users/masonallen/source/Clubhouse/node_modules/.bin`):

```sh
vitest run --project main src/main/services/annex-agent-calls.test.ts src/main/services/clubhouse-mcp/tool-registry.test.ts src/main/services/clubhouse-mcp/tools/agent-lifecycle.test.ts src/main/services/clubhouse-mcp/tools/agent-tools.test.ts --maxWorkers=1
vitest run --project main src/main/services/annex-agent-calls.test.ts src/main/services/clubhouse-mcp/tool-registry.test.ts src/main/services/clubhouse-mcp/tools/agent-lifecycle.test.ts src/main/services/clubhouse-mcp/tools/agent-tools.test.ts --maxWorkers=1 -t 'MCP05|during sender admission'
eslint src/main/services/annex-agent-calls.ts src/main/services/clubhouse-mcp/tool-registry.ts src/main/services/clubhouse-mcp/tools/agent-lifecycle.ts src/main/services/clubhouse-mcp/tools/agent-tools.ts
tsc --noEmit
```

ESLint: **0 errors, 11 warnings** (lint.txt). Full typecheck does not pass in the installed environment: **107 diagnostics**, including unavailable Copilot/ProseMirror/Azure modules and a Claude SDK Options mismatch. None names the eight changed source/test files. This is a limitation, not a clean typecheck claim (typecheck.txt). `git diff --check` passed.

## Focused modeled boundaries

- Ordinary connected sender: normalized remote Wake switch offers and forwards; stale list or forged wakeOn cannot override Off; caller Off blocks; Ask first returns pending without transport or a simulated human answer.
- Final sender dispatch: original caller registration/runtime nonce, exact binding, fresh wake/message grants, peer trust/pin/pairing, direction and service lifecycle are checked. Changes during the durable store await yield not_sent and zero POSTs.
- Recipient discovery: unchanged original authority allows one modeled creation; replacement pairing/pin, removed link, disabled Wake or restarted service produces zero effects. Recipient message-Off refuses the optional first prompt independently of Wake.
- Main-owned wake handler callbacks are threaded into the existing lifecycle. Client admission/authorize fields cannot supply callbacks.
- Final runtime preparation: retirement during deferred preparation throws before creation (zero modeled creates); unchanged admission creates once. Existing local callers receive no new callback.

This proves the individual real registry, receiver, handler and lifecycle seams with mocked transport/runtime boundaries; it is not an end-to-end paired-device wake. Existing saved target access/session and composed managed/runtime spawn gates are preserved by calling the existing spawn path. No approval-answer path, new remote gate, sleep/provider/group/management forwarding, remote inventory route or wire protocol change is introduced.

The source reconciliation and held approval-dependent remainder are in discovery.md. One independent scoped risk review and exact hosted CI remain required before MBP landing. Real desktop/phone/Go/provider acceptance is deferred.
