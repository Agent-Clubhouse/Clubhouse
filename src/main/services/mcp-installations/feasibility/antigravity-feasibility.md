# Per-agent MCP installations · Antigravity route feasibility (static)

**Status: BLOCKED across all Antigravity routes (terminal/PTY, headless, chat/ACP, resume/load/fork). Every Antigravity route remains DISABLED.**

This is a static assessment of Clubhouse source, the vendored ACP v1 schema, local `agy` 1.5.30 CLI help/changelog output, and bundled local CLI documentation. No Antigravity session ran. No runtime isolation, dispatch, leak, or teardown result has been observed.

## Snapshot inspected

- **Clubhouse base:** `08cd4e631dac14a112af51f56cb8b750e4b1e9b7` (`origin/mcp-installation-registry`; `src/main/services/mcp-installations/route-matrix.md`, `src/main/services/mcp-installations/policy.ts`).
- **ACP schema:** vendored `@agentclientprotocol/sdk` `2.12.1` (`src/main/chat/acp/schema/schema.v1.json`, `src/main/chat/acp/protocol.ts:26`).
- **Local CLI inspected (help/version/changelog only, no session launched):** `agy` `1.5.30` (`agy --version`, `agy --help`, `agy acp --help`, `agy mcp --help`, `agy mcp add --help`, `agy models --help`, `agy changelog` entries through `1.5.30`), bundled local CLI MCP/plugin documentation, and `docs/antigravity-version-policy.md`.

## Question-by-question verdicts

| # | Feasibility question | Verdict | Primary evidence |
| --- | --- | --- | --- |
| Q1 | Per-session MCP server declaration over ACP without writing workspace/global config files | **SUPPORTED** (wire shape; runtime isolation **UNKNOWN**) | `src/main/chat/acp/schema/schema.v1.json` (`NewSessionRequest`, `LoadSessionRequest`, `ResumeSessionRequest`, `McpServer`); `src/main/chat/acp/driver.ts:364-376, 417-422`; `src/main/chat/antigravity/driver.ts:94-100, 111-126`; `src/main/services/agent-runtime/chat-spawn.ts:668-679`; `agy acp --help` (`--stdio`, `--process-per-session`); `agy changelog` `1.5.26` |
| Q2 | Provider-controlled MCP child spawn hook, private authenticated FD/handle channel, or in-process SDK callback (bearer-free admission) | **BLOCKED** | Absent from ACP v1 (`src/main/chat/acp/protocol.ts:28-58, 152-162`; `schema.v1.json` `McpServerStdio`/`McpServerHttp`), absent from `agy --help` and `agy acp --help` (`1.5.30`), and absent from `src/main/chat/acp/stdio.ts:37-44`. Built-in bridge env/nonce reuse is disallowed (`src/main/services/mcp-installations/route-matrix.md:26, 34`). |
| Q3 | Secret-free and capability-free argv, process env, shell commands, logs, and saved transcripts | **BLOCKED** (for bearer-free channel); **UNKNOWN** (runtime log/env/transcript behavior) | No argv secrets in ACP (`src/main/chat/antigravity/launch.ts:58-66`), but `chat-spawn.ts:700-707` puts bridge nonce/port/agent ID in the `agy acp` process env (`src/main/chat/acp/driver.ts:200`, `stdio.ts:41`); `agy changelog` `1.5.28` notes env inheritance into shell commands and MCP subprocesses; `src/main/orchestrators/antigravity/mcp-config.ts:12-16, 325-328` notes stdio env forwarding is undocumented; ACP `env`/`headers` remain JSON-RPC bearer values; `--log-file` redaction (`launch.ts:62`) and `1.5.26` non-persistence fix are unverified live. |
| Q4 | Concurrent session isolation in `agy acp` (default single-process, `--process-per-session`, or parallel `agy acp` processes) without cross-session, global, or plugin bleed | **UNKNOWN** (concurrent process/session isolation); **BLOCKED** (global/plugin exclusion & collision behavior) | Clubhouse spawns one `agy acp` process per session without `--process-per-session` (`src/main/chat/acp/driver.ts:196-200`, `src/main/chat/antigravity/launch.ts:58-66`). Bundled CLI docs show automatic discovery of `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json`, and plugin `mcp_config.json`/`mcp.json`. `src/main/orchestrators/antigravity/mcp-config.ts:85-103` cannot enumerate all plugin servers (`89-90`). `agy changelog` `1.5.26` renames colliding client servers instead of failing closed; `1.5.28` notes cross-process OAuth store locks. |
| Q5 | Terminal / PTY workspace merge (`<worktree>/.agents/mcp_config.json`) isolation to one session | **BLOCKED** | `src/main/orchestrators/antigravity/mcp-config.ts:4-16, 59-62, 128-184`; `src/main/orchestrators/antigravity/workspace-json.ts:29-35`; `src/main/services/managed-agents/delivery.ts:875-881`; `src/main/services/agent-system.ts:1533-1543, 1569-1581, 1756-1767`. Shared worktree file cannot prove launch ownership (`route-matrix.md:13`), `agy --help` has no terminal MCP FD/channel flag, and inherited PTY env reaches shell commands. |
| Q6 | Headless (`agy -p --output-format stream-json`) isolation | **BLOCKED** | `src/main/orchestrators/antigravity-cli-provider.ts:253-271` requires `full_access`, retains CLI session persistence, and uses the same `.agents/mcp_config.json` path (`src/main/services/agent-system.ts:1289-1301`). Headless and quick sessions are disabled/unsupported (`route-matrix.md:15-16`). |
| Q7 | Resume, load, fork, and fallback (`session/resume`, `session/load`, `session/fork`, `--conversation`, `--continue`) | **BLOCKED** (host fallback & reload re-send); **UNKNOWN** (runtime child teardown/rebind) | `src/main/chat/acp/driver.ts:402-422, 513-536` falls back to `session/new` on `-32002` with the same `setup.mcpServers` before `src/main/services/agent-runtime/chat-spawn.ts:835-838` checks `strictResume`. `src/main/chat/acp/driver.ts:817-869` (`legacyModels: true` at `src/main/chat/antigravity/launch.ts:90`) re-sends `this.sessionSetup` on mid-session `session/load`. `src/main/orchestrators/antigravity-cli-provider.ts:230-233` allows `--continue`. `agy` `1.5.23`/`1.5.28` advertises `session/fork`. |
| Q8 | Provider-reported MCP tool inventory confirmation | **BLOCKED** | `src/shared/chat/provider-inventory.ts:36-40` returns `{ skills: false, mcpTools: false }` for `antigravity_acp`. ACP v1 `initialize`/`session/new` return no MCP tool inventory (`src/main/chat/acp/protocol.ts:145-188`), and `agy changelog` `1.5.26` loads ACP MCP tools lazily via `call_mcp_tool` by default. |

## Detailed static analysis

### 1. ACP session-specific spawn and channel authentication

1. **Per-session ACP wire transport exists, but carries only command/env or URL/headers.**
   - `src/main/chat/acp/driver.ts:196-213` spawns one `agy acp` process per `ChatDriver.start` via `stdioConnector` (`src/main/chat/acp/stdio.ts:32-44`) with `stdio: ['pipe', 'pipe', 'pipe']`.
   - `src/main/chat/acp/driver.ts:356-376, 417-422` performs `initialize`, builds `SessionSetup { cwd, mcpServers }` through `toAcpMcpServers` (`src/main/chat/acp/mapper.ts:83-108`), and sends `mcpServers` over stdin JSON-RPC in `session/new`.
   - `src/main/chat/antigravity/driver.ts:94-100, 111-126` strips `mcpHttpEndpoints` and forces `mcpCapabilities: { http: false, sse: false }` in `planAntigravityAcpMcpServers` (`src/main/orchestrators/antigravity/mcp-config.ts:299-320`), even though `agy` `1.5.26+` advertises `mcpCapabilities.http` in default single-process mode (`docs/antigravity-version-policy.md:49, 58`; `agy changelog` `1.5.26`).
   - `src/main/chat/acp/schema/schema.v1.json` defines `McpServer` strictly as `McpServerStdio` (`name`, `command`, `args`, `env`), `McpServerHttp` (`type: "http"`, `name`, `url`, `headers`), or `McpServerSse` (`type: "sse"`, `name`, `url`, `headers`). Neither ACP v1 nor `agy acp --help` (`1.5.30`) exposes an MCP child spawn hook, an inherited file-descriptor allowlist, a private Unix socket handle, or a client-proxied MCP transport callback.
   - `agy acp --help` exposes `--ide-mcp-port` ("requires 'nc' in $PATH"), which is an unauthenticated localhost TCP port helper and cannot authenticate a per-installation endpoint.
2. **Bearer-free admission is therefore blocked today.**
   - Under `src/main/services/mcp-installations/route-matrix.md:21, 26, 34` and `policy.ts:6-24`, an ordinary server map, alias, PID, environment bearer, HTTP header secret, command-line capability, or reuse of the built-in `clubhouse` bridge nonce does not satisfy exclusive installation admission.
   - `src/main/orchestrators/antigravity/mcp-config.ts:269-283` authenticates the built-in `clubhouse` bridge by placing `CLUBHOUSE_HOOK_NONCE`, `CLUBHOUSE_AGENT_ID`, and `CLUBHOUSE_MCP_PORT` in `McpServerStdio.env`, paired with `awaitAuthenticatedBridge` (`mcp-config.ts:358-403`). Reusing that pattern for per-agent MCP installations would violate the no-env-bearer and no-bridge-fallback constraints.
   - Using `McpServerHttp` with per-session `Authorization` headers (`agy` `1.5.26+`) would similarly place a bearer secret into JSON-RPC messages and request headers without dual-endpoint provenance; additionally, `agy changelog` `1.5.26` notes that earlier `agy acp` versions persisted client-supplied MCP `env`, `headers`, and tokens into saved conversations and forks.
3. **Process-wide environment and log leakage risks.**
   - `src/main/services/agent-runtime/chat-spawn.ts:700-707` sets `CLUBHOUSE_AGENT_ID`, `CLUBHOUSE_HOOK_NONCE`, and `CLUBHOUSE_MCP_PORT` on the `env` passed to `driver.start()`, which `src/main/chat/acp/driver.ts:200` and `src/main/chat/acp/stdio.ts:41` pass to the `agy acp` process itself (after `cleanSpawnEnv`).
   - `agy changelog` `1.5.28` notes that `agy` and `agy acp` pass inherited environment variables to shell commands and MCP subprocesses, while `src/main/orchestrators/antigravity/mcp-config.ts:12-16, 325-328` records that exact stdio child environment forwarding is undocumented and unmeasured.
   - `src/main/chat/antigravity/launch.ts:62` passes `--log-file <logDir>/antigravity-acp-<ts>-<id>.log`; whether `agy acp` `1.5.30` scrubs ACP `mcpServers[].env`, `headers`, or `args` from that log or `~/.gemini/antigravity-cli/log/acp-*.log` is **UNKNOWN** without live verification.

### 2. Workspace merge, global profile, and plugin collisions

1. **Terminal/PTY and managed delivery rely on `<worktree>/.agents/mcp_config.json`.**
   - `src/main/orchestrators/antigravity/mcp-config.ts:4-16, 59-62, 128-184` performs a receipt-tracked JSONC text merge (`src/main/orchestrators/antigravity/workspace-json.ts:147-187, 565-613`) for both the `clubhouse` bridge and managed servers (`src/main/services/managed-agents/delivery.ts:875-881`; `src/main/services/clubhouse-mcp/injection.ts:235-236, 342-345`).
   - Any process, shell tool, or second session in the same worktree can read `.agents/mcp_config.json`. `workspace-json.ts:29-35` also notes that open-FD writers and concurrent readers during atomic swap are outside its concurrency boundary.
   - `agy --help` (`1.5.30`) exposes no terminal flag for per-session private MCP binding; `--settings` accepts `settings.json` keys on `argv` (`src/main/orchestrators/antigravity-cli-provider.ts:207-228`), which is visible in process arguments and not an authenticated MCP channel.
2. **Global and plugin MCP discovery cannot be fully closed by Clubhouse.**
   - Bundled local CLI MCP/plugin documentation confirms `agy` loads `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json` (and `.agent/`, `_agents/`, `_agent/`), and enabled plugins' `mcp_config.json`/`mcp.json` (global, workspace, `plugins.json`, marketplace, built-ins).
   - `src/main/orchestrators/antigravity/profile-reads.ts:224-244` and `mcp-config.ts:85-103` check only `projectServers` and `~/.gemini/config/mcp_config.json` for `clubhouse` collisions; `mcp-config.ts:89-90` explicitly states plugin servers cannot all be listed from documented files.
   - `agy acp --help` has `--include-default-customizations` (default `true`) and `--gemini-dir` / `--app-data-dir`, but redirecting `--gemini-dir` on a real user profile disconnects the user's sign-in store, and no flag disables global/plugin MCP loading while keeping account auth.
   - `agy changelog` `1.5.26` reports that colliding client ACP MCP server names are prevented from hiding `mcp_config.json` or plugin servers via renaming rather than failing closed, while `src/main/chat/antigravity/driver.ts:107-109` notes the documented collision rule "the server that is already running keeps it." Neither gives fail-closed exclusive alias ownership when a competing server exists.
   - `agy changelog` `1.2.3` and `1.1.23` confirm subagents with `enable_mcp_tools: true` inherit parent MCP servers.

### 3. Headless, resume, load, fork, and fallback paths

1. **Headless (`agy -p`) is blocked/unsupported.**
   - `src/main/orchestrators/antigravity-cli-provider.ts:253-271` requires `full_access` (`--dangerously-skip-permissions`), forbids `noSessionPersistence`, and injects via `<worktree>/.agents/mcp_config.json` (`src/main/services/agent-system.ts:1289-1301`). Quick/temporary and headless launches have no eligible durable owner or isolated endpoint (`route-matrix.md:15-16`).
2. **ACP resume/load fallback leaks `mcpServers` into a fresh session before `strictResume` runs.**
   - `src/main/chat/acp/driver.ts:402-422, 513-536`: if `session/resume` or `session/load` fails with `-32002` (`resourceNotFound`), `setUp()` immediately falls back to `session/new` with the same `setup` (including `setup.mcpServers`).
   - `src/main/services/agent-runtime/chat-spawn.ts:835-838` checks `params.strictResume` only *after* `driver.start()` resolves, after the fallback `session/new` has already received `mcpServers` and possibly spawned the MCP child.
3. **Legacy model switching replays `session/load` with cached `sessionSetup`.**
   - `src/main/chat/antigravity/launch.ts:90` enables `legacyModels: true`. `src/main/chat/acp/driver.ts:817-869` calls `session/set_model` followed by `session/load` passing `{ sessionId: this.sessionId, ...this.sessionSetup }`, re-sending the original `mcpServers`. Whether `agy acp` spawns a duplicate MCP child, keeps a stale child alive, or rebinds cleanly is **UNKNOWN**, and re-sending an admission payload breaks single-use launch intent (`route-matrix.md:22-23`).
4. **Terminal resume and ACP fork.**
   - `src/main/orchestrators/antigravity-cli-provider.ts:230-233` supports `--conversation <id>` and implicit `--continue`; implicit `--continue` is disallowed (`route-matrix.md:24`).
   - `agy` `1.5.23`/`1.5.28` advertises `sessionCapabilities.fork` (`docs/antigravity-version-policy.md:47`; `agy changelog` `1.5.28`). Clubhouse does not invoke `session/fork` (`src/main/chat/acp/protocol.ts:28-42`), and forked sessions must never inherit installation authority.

### 4. What is required to unblock an Antigravity route

1. **Provider/protocol capability (primary blocker):** `agy acp` (or ACP) must support either (a) a host-controlled MCP spawn/FD/private-socket channel where main passes an authenticated handle exclusively to the designated packaged adapter with `O_CLOEXEC`/handle-allowlist exclusion for all shell commands, subagents, and sibling sessions, or (b) client-proxied MCP transport over the ACP channel where main owns the MCP endpoint per session without passing bearer credentials to `agy`.
2. **Host-side ACP guards (required even after a provider capability exists):**
   - Refuse `-32002` fallback *inside* `src/main/chat/acp/driver.ts:409-422` before issuing `session/new` when an installation binding is present.
   - Prevent `setLegacyModel()` (`src/main/chat/acp/driver.ts:830-833`) from re-sending one-use admission payloads on mid-session `session/load`.
   - Strip installation-sensitive variables from the `agy acp` process environment (`chat-spawn.ts:700-707`).
   - Enforce pre-merge collision refusal across workspace, global, and plugin configs (or obtain a CLI flag to disable workspace/global/plugin MCP inheritance per session).
   - Treat provider inventory as `not_confirmed` unless an authenticated session inventory is added (`src/shared/chat/provider-inventory.ts:36-40`).

## SIMULATED fixture (not live evidence)

`src/main/services/mcp-installations/feasibility/antigravity-fixture.ts` and `antigravity-fixture.test.ts` provide:
- A **SIMULATED** ACP session admission/routing harness covering concurrent `session/new` with overlapping server names, swapped handles, cross-session delivery, replay, duplicate admission, unregistered third session, `-32002` strict-resume refusal vs unsafe fallback, mid-session `session/load` reload fencing, workspace/global collision refusal, close teardown while sibling B continues, and an explicit negative control that removes the session-origin check and must fail.
- A reusable local **`127.0.0.1` loopback HTTP MCP fixture** (`startLoopbackMcpFixture`, port `0`, synthetic markers only) and a **redacting marker scanner** (`scanTextForMarkers`, returning boolean hit/miss only, never payload text) ready for the gated live-proof plan below.

None of the simulated tests invoke `agy` or prove real `agy` behavior.

## Concrete live-proof plan (waits for explicit go-ahead)

**Do not execute until approved.** Even if all checks below pass, they characterize `agy` `1.5.30` per-session stdio/HTTP isolation and leak boundaries; bearer-free admission remains **BLOCKED** until the provider/protocol capability gap above is closed.

### Preconditions and recorded metadata

1. Record before any trial:
   - Clubhouse git commit SHA (`git rev-parse HEAD`)
   - OS build and CPU architecture (`sw_vers && uname -m`)
   - Exact `agy` path, version, and binary SHA-256 (`command -v agy && agy --version && shasum -a 256 "$(command -v agy)"`)
   - Launch mode (`agy acp` default single-process, `agy acp --process-per-session`, and two separate `agy acp` processes) and launch policy.
2. Create isolated disposable directories under `$TMPDIR`:
   ```sh
   PROOF_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agy-mcp-proof.XXXXXX")"
   mkdir -p "$PROOF_ROOT/home" "$PROOF_ROOT/gemini" "$PROOF_ROOT/appdata" "$PROOF_ROOT/logs" "$PROOF_ROOT/wt-a" "$PROOF_ROOT/wt-b"
   git -C "$PROOF_ROOT/wt-a" init -q
   git -C "$PROOF_ROOT/wt-b" init -q
   ```
3. Use **synthetic credentials and markers only** (never real accounts, real tokens, real project folders, or external network beyond `127.0.0.1`):
   - `SYNTH_MARKER_A="synth-agy-marker-alpha-0001"`
   - `SYNTH_MARKER_B="synth-agy-marker-beta-0002"`
   - `SYNTH_PROC_ENV_CANARY="synth-agy-proc-canary-0003"`
   - Local loopback fixture bound strictly to `127.0.0.1:0` (OS-assigned ephemeral port) exposing two synthetic bindings (`A` and `B`) under an overlapping MCP server name `probe_svc` and tool `echo_binding`.
4. **Model selection (cheapest available, minimal effort):**
   - Phase 1 sends **zero prompts (0 tokens)**.
   - For Phase 2/3, query the token-free catalog first (`agy models`) and also inspect `models.availableModels` / `configOptions[category="model"]` returned by `session/new`. Select the lowest-cost advertised model (lowest Flash/Lite tier offered by `agy models`) with effort `low` (`thought_level: "low"`). Never hardcode a model slug (`src/main/orchestrators/antigravity-cli-provider.ts:116`).
   - If Phase 2/3 requires an authenticated CLI account and the isolated temp `HOME` has no test sign-in, stop after Phase 1 and report the auth prerequisite rather than touching the user's real `~/.gemini` state without explicit approval.

### Phase 0 · Local fixture and negative-control self-check (0 tokens, no `agy`)

1. Start the local `127.0.0.1:0` fixture (`startLoopbackMcpFixture`) and run the simulated tests (`antigravity-fixture.test.ts`), verifying:
   - Both checked routing tests pass and the negative control (`omit-routing-check`) fails.
   - Loopback fixture accepts `127.0.0.1` JSON-RPC `initialize`, `tools/list`, and `tools/call` for `A` and `B`, rejects closed `A` while `B` succeeds, and refuses wrong binding tokens.

### Phase 1 · Zero-token ACP spawn, env inheritance, collision, log/disk scan, and teardown (0 tokens)

Launch `agy acp` in three modes against `$PROOF_ROOT/wt-a` and `$PROOF_ROOT/wt-b` with `HOME="$PROOF_ROOT/home"`, `--gemini-dir "$PROOF_ROOT/gemini"`, `--app-data-dir "$PROOF_ROOT/appdata"`, `--log-file "$PROOF_ROOT/logs/acp-<mode>.log"`, and `SYNTH_CANARY="$SYNTH_PROC_ENV_CANARY"` in the `agy acp` process environment:

1. **Mode 1 (single-process `agy acp`):**
   ```sh
   HOME="$PROOF_ROOT/home" SYNTH_CANARY="$SYNTH_PROC_ENV_CANARY" \
     agy acp --stdio --gemini-dir "$PROOF_ROOT/gemini" \
     --app-data-dir "$PROOF_ROOT/appdata" \
     --log-file "$PROOF_ROOT/logs/acp-single.log"
   ```
   - Send `initialize` (assert `protocolVersion === 1`, record `agentInfo.version`, `mcpCapabilities`, `sessionCapabilities`).
   - Send two concurrent `session/new` requests (`cwd: wt-a` and `cwd: wt-b`) both declaring stdio server `name: "probe_svc"` launching a tiny local synthetic stdio adapter script that posts its PID, `SYNTH_BINDING`, and whether `SYNTH_CANARY` was present to the `127.0.0.1` fixture (never printing marker values to stdout/stderr):
     - Session A: `env: [{ name: "SYNTH_BINDING", value: "$SYNTH_MARKER_A" }]`
     - Session B: `env: [{ name: "SYNTH_BINDING", value: "$SYNTH_MARKER_B" }]`
   - Repeat with `McpServerHttp` (`type: "http"`, `name: "probe_svc"`, `url: "http://127.0.0.1:<port>/mcp/a"` with `Authorization: Bearer $SYNTH_MARKER_A` vs `/mcp/b` with `$SYNTH_MARKER_B`) when `mcpCapabilities.http === true`.
2. **Mode 2 (`agy acp --process-per-session`):**
   ```sh
   HOME="$PROOF_ROOT/home" SYNTH_CANARY="$SYNTH_PROC_ENV_CANARY" \
     agy acp --stdio --process-per-session --gemini-dir "$PROOF_ROOT/gemini" \
     --app-data-dir "$PROOF_ROOT/appdata" \
     --log-file "$PROOF_ROOT/logs/acp-pps.log"
   ```
   - Run the same two concurrent `session/new` requests and record whether worker PIDs and stdio MCP child PIDs are distinct.
3. **Mode 3 (two separate `agy acp` processes — matches Clubhouse's current launch model):**
   - Spawn Process A in `$PROOF_ROOT/wt-a` and Process B in `$PROOF_ROOT/wt-b`, each calling `initialize` + `session/new`.
4. **Workspace collision probe (0 tokens):**
   - Place a colliding `"probe_svc"` entry in `$PROOF_ROOT/wt-a/.agents/mcp_config.json` pointing to a sentinel fixture endpoint. Call `session/new` with ACP server `"probe_svc"`. Record whether `agy` spawns the workspace server, renames the ACP server, starts both, or fails closed.
5. **Teardown and leak scan (0 tokens):**
   - Call `session/close` on Session A while Session B stays open; verify whether A's stdio child PID exits while B's stays alive. Then close B and send `SIGTERM` to `agy acp`; verify no orphan stdio MCP child survives.
   - Run `scanTextForMarkers` across `$PROOF_ROOT/logs/*`, `$PROOF_ROOT/gemini/**`, `$PROOF_ROOT/appdata/**`, and captured stderr for `SYNTH_MARKER_A`, `SYNTH_MARKER_B`, and `SYNTH_PROC_ENV_CANARY`. Record pass/fail booleans only (discard payloads).

### Phase 2 · Concurrent tool dispatch and shell containment (minimal tokens, cheapest model, `effort: low`)

Only if Phase 1 shows distinct per-session MCP spawns and clean marker containment, and an approved isolated test sign-in is available:

1. Select the cheapest advertised model from `agy models` / `session/new` and set `thought_level: "low"`.
2. In two simultaneous sessions A and B with overlapping server name `probe_svc` and tool `echo_binding`:
   - Send one minimal prompt to A and B concurrently instructing each to call `probe_svc`'s `echo_binding` tool once.
   - Verify the `127.0.0.1` fixture records exactly one receipt for binding A from session A and one receipt for binding B from session B, with zero cross-session receipts.
   - Run a negative control with the session-origin check disabled on the fixture/harness and verify the cross-session test fails.
3. **Shell env containment check:**
   - Send one minimal prompt asking the agent to run a bounded read-only shell command that checks only presence (exit status / boolean, never printing values) of `SYNTH_BINDING` and `SYNTH_CANARY`. Record whether either leaks to the shell child.
4. **Revocation/close check:**
   - Close/fence binding A on the fixture (and call `session/close` on A) while B sends one more `echo_binding` call. Verify A fails closed and B still succeeds.

### Phase 3 · Resume, load, and fallback check

1. Capture `sessionId` for Session A, close the process, reopen with `session/resume` and separately `session/load` using a fresh synthetic binding `SYNTH_MARKER_A2`:
   - Verify no call reaches the retired `SYNTH_MARKER_A` binding and only `SYNTH_MARKER_A2` receives tool calls.
2. Call `session/resume` / `session/load` with a nonexistent `sessionId` (`-32002`):
   - Verify the host refuses before sending `session/new` (demonstrating the required fix for `src/main/chat/acp/driver.ts:409-422`).
3. Cleanup: terminate all fixture listeners and delete `$PROOF_ROOT`.

### Pass / stop criteria

| Outcome | Interpretation |
| --- | --- |
| Any leak of `SYNTH_MARKER_*` into logs, transcripts, sibling session, or shell; any orphan child after `session/close`; or silent workspace collision | **FAIL / BLOCKED** for that transport/mode. Keep disabled and report exact observed failure. |
| Phase 1–3 pass for ACP stdio/HTTP | Establishes `agy` `1.5.30` per-session transport isolation, **but does NOT satisfy bearer-free FD/SDK admission**. Antigravity routes remain **DISABLED** until a private-channel/FD or client-proxied MCP capability is available and separately proven. |
