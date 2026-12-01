# Package D recipient authority: source reconciliation

Discovery base: verified `origin/main` `56d2376ab59f2345c613d919c147502a60e83be8`, branch `mini/4013-recipient-authority`. The immutable scheduling ledger is `dd64c836f2688c6bac21faa74c8161a0c64ba119:LEDGER-4013.md` (docs-only orphan; read, never merged). Actual issue bodies #3997, #4011 and epic #4013 were read alongside current source. Ledger statuses are static scheduling evidence, not runtime acceptance.

## Deduplication

| Existing work | What it covers | What remains in D |
|---|---|---|
| #4015, merged as `3b21df64f` | MCP-01 truthful queued wording, original expiry/retention, no delivered/model-executed claim; remote lifecycle UI receipts | Sleeping-recipient wake/delivery authority; no duplicate queue wording-only implementation |
| #4040, open at discovery | Person-facing desktop command/settings/create/helper controls, existing mobile command contract | Foreign model recipient grants and MCP management/inventories; a human command is not authority for a relayed agent call |
| #4046, MBP-owned at discovery | Git/delete timeout receipts and GET-only outcome recovery | Recipient tool authority is separate; do not update its branch or transplant its operation ledger into agent calls |
| #4014, already in base | Remote add_project, preview_close_project, close_project through federation receiver and recipient callTool | Other management, remote inventories, and a route independent of the second Dispatcher's availability |

All seven official D rows remain uncovered in whole or part: #3997 MCP-01/04/05/11/12; #4011 MCP-03/13. This slice does not claim the entire issues complete.

## Reads and mutations are separate surfaces

| Surface | Current source and local rights | Remaining recipient work |
|---|---|---|
| Agent status/output/connectivity | Connection templates in agent-tools.ts; agent.read on bound target; receiving direction and per-tool disables | Preserve these existing checks; do not derive mutation authority from a read result |
| Agent config/settings | SETUP_READ_TOOLS in annex-agent-calls.ts; configReader in annex-agent-call-host.ts checks authenticated controller identity/connection and recipient agent.read, with post-I/O recheck | These three reads already exist and bypass the input/delivery ledger; not a new general management grant |
| Projects | helper-tools.ts listProjects resolves local caller/project store; project.read on all_projects | Remote host-labelled inventories, observed age and exact recipient project.read. Never silently resolve a requested remote project locally |
| Helpers | helper-tools.ts listOwnHelpers; orchestration group, agent.read on my_helpers | Host-derived helper membership/lineage and caller identity; no broad all-agent read shortcut |
| Actions | action-tools.ts list_actions; action.read with existing owner/scope rules | Read service is outside the named first-slice files; coordinate its adapter rather than copy logic |
| Handoffs | handoff-tools.ts list_handoffs/get_handoff; existing READ grant and only caller's own sent/received records | Preserve participant privacy, not an all-handoff catalog |
| Needs you | Human queue/services exist; no equivalent general MCP inventory was found in the named tools | Coordinate A's read metadata/recipient identity; reading a request must never supply an answer, approval token or delegated permission |

## Exact mutation checks to retain

| Local operation | Existing controls |
|---|---|
| Wake wire | Wake switch offer plus agent.wake on bound target; agent.message also applies when message is supplied; receiver's own connection and disables; target's own saved access/session |
| Sleep/provider wire | sleep_agent is Dispatcher-group + agent.sleep; provider preview/change are Dispatcher-group + agent.configure, preview expected-state token, sleeping/compatibility checks |
| Group member wake/sleep/clear/compact | group_project.lead on bound group plus agent.wake/message, agent.sleep or agent.reset on host-derived members; foreign args currently fail in agent-addresses before handlers |
| Managed create | agent.create on project; agent.grant for setup/template; separate connection.bootstrap only on newly created agent; Access/policy ceiling and creation receipt |
| Setup/convert | set_agent_setup requires agent.grant + agent.configure; convert requires agent.grant + library.write; own service previews, writes and policy checks |
| Managed restart | agent.restart plus agent.sleep for now:true; original caller, registration/runtime, provider/setup/turn-end and persisted restart receipt fences |
| Delete | agent.dispose; exact project/agent resolution; own/self/Dispatcher restrictions; helper choice, worktree checks, force semantics and existing human review |
| Helper start/wake/sleep | Orchestration/cross-project policy, agent.create/agent.grant for customized starts, agent.wake/message or agent.sleep on host-derived own helpers |

Main's wake receiver already accepts v1 wake_agent and checks its stored incoming direction and disabled tools. The sender's registry additionally hard-coded non-Dispatcher remote wake off, and its ordinary agent.wake grant used a local-only lookup of a qualified target. The first implementation slice corrects that mismatch; it does not unlock sleep/provider/group/management tool names at the receiver.

## D1 first slice and owned paths

- `clubhouse-mcp/tool-registry.ts`: normalized main-owned remote Wake switch; same caller grant/Ask-first checks; original caller registration/nonce and exact binding retained through final sender admission. No agent-supplied wakeOn assertion becomes trusted context.
- `annex-agent-calls.ts`: optional main-only sender recheck immediately before dispatch after durable admission; recipient admission captures original publication/pairing/peer trust and incoming direction. Existing direct receipts and wire version/fields stay intact.
- Allocated narrow `tools/agent-tools.ts` wake callback: pass recipient admission/authorize into existing wakeWiredAgent.
- Allocated narrow `tools/agent-lifecycle.ts` adapter: pass admission into existing spawnAgent.beforeCreate, throwing on retirement. Existing managed/runtime gates and local callers remain composed unchanged.
- Matching tests only; all effects and runtime creation are modeled. No real wake, call, login or device action.

The optional wake message also requires the recipient's existing send_message switch. That conditional right mirrors the local tool's agent.message declaration and is rechecked before creation.

## Held interfaces and remainder

Package A's proposed, **unmerged** `remote-grant-approval.ts` / `authorizeRemoteGrant(input)` is design intent only. It takes verified caller machine/address, recipient host-resolved agent/project or __app__, concrete GrantTarget and preferably engine GrantCallTarget, action/tool/exact args, host-reviewed details, assertAuthorized and optional priorRequestId. The host derives review/digest. Return allow | needs_approval(requestId, expiresAt) | refused(code, reason). No model-supplied role, approval assertion or phone/person command substitutes for it.

Ask-dependent management/group forwarding remains held until PR B actually merges and the final contract is inspected. A pending approval must retain the existing source outbox entry, ID, provenance and original lifetime, with no effect, replay on uncertainty, or parallel queue. No production import or enabled adapter to that provisional API is included here.

MCP-01 automatic/readiness behavior, MCP-04 sleep/provider execution, MCP-11 remaining address/instruction hints, MCP-12 group forwarding and MCP-03/13 management/inventories remain separate follow-ups. Shared transport routes and approval seams require coordination before edits. Paired desktop/phone/Go and real provider acceptance are deferred.
