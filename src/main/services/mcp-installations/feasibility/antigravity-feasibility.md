# Per-agent MCP installations · Antigravity route feasibility (static)

**Status: BLOCKED across all Antigravity routes (terminal/PTY, headless, chat/ACP, resume/load/fork). Every Antigravity route remains DISABLED.**

This is a static assessment of Clubhouse source, the vendored ACP v1 schema, local `agy` CLI help/changelog output, and bundled local CLI documentation. No Antigravity session ran. No runtime isolation, dispatch, environment transfer, or teardown behavior has been observed.

## Snapshot inspected

- **Clubhouse base:** `08cd4e631dac14a112af51f56cb8b750e4b1e9b7` (`origin/mcp-installation-registry`; merged with `origin/main` at `f5b11125f207f0c66b7617d595433761567366ee`; `src/main/services/mcp-installations/route-matrix.md`, `src/main/services/mcp-installations/policy.ts`).
- **ACP schema:** vendored `@agentclientprotocol/sdk` `2.12.1` (`src/main/chat/acp/schema/schema.v1.json`, `src/main/chat/acp/protocol.ts:26`).
- **Local CLI inspected (help/version/changelog only, no session launched):** `agy` `1.5.30` (`agy --version`, `agy --help`, `agy acp --help`, `agy mcp --help`, `agy mcp add --help`, `agy models --help`), bundled `agy changelog` starting at `1.5.29` (all cited entries are `1.5.28` or earlier), bundled local CLI MCP/plugin documentation, and `docs/antigravity-version-policy.md`.

## Question-by-question verdicts

| # | Feasibility question | Verdict | Primary evidence |
| --- | --- | --- | --- |
| Q1 | Per-session MCP server declaration over ACP without writing workspace/global config files | **SUPPORTED** (wire shape; runtime isolation **UNKNOWN**) | `src/main/chat/acp/schema/schema.v1.json` (`NewSessionRequest`, `LoadSessionRequest`, `ResumeSessionRequest`, `McpServer`); `src/main/chat/acp/driver.ts:364-376, 417-422`; `src/main/chat/antigravity/driver.ts:94-100, 111-126`; `src/main/services/agent-runtime/chat-spawn.ts:668-679`; `agy acp --help` (`--stdio`, `--process-per-session`); `agy changelog` `1.5.26` |
| Q2 | Provider-controlled MCP child spawn hook, private authenticated FD/handle channel, or in-process SDK callback (bearer-free admission) | **BLOCKED** | Absent from ACP v1 (`src/main/chat/acp/protocol.ts:28-58, 152-162`; `schema.v1.json` `McpServerStdio`/`McpServerHttp`), absent from `agy --help` and `agy acp --help` (`1.5.30`), and absent from `src/main/chat/acp/stdio.ts:37-44`. Built-in bridge env/nonce reuse is disallowed (`src/main/services/mcp-installations/route-matrix.md:26, 34`). |
| Q3 | Secret-free and capability-free argv, process env, shell commands, logs, and saved transcripts | **BLOCKED** (for bearer-free channel); **UNKNOWN** (runtime env/log/transcript behavior) | No argv secrets in ACP (`src/main/chat/antigravity/launch.ts:58-66`), but `src/main/services/agent-runtime/chat-spawn.ts:700-707` passes bridge nonce/port/agent ID in the `agy acp` process env (`src/main/chat/acp/driver.ts:200`, `src/main/chat/acp/stdio.ts:41`); `agy changelog` `1.5.28` mentions `GOMAXPROCS` inheritance into shell commands and MCP subprocesses only (not arbitrary variables); general stdio child env forwarding is undocumented and unmeasured (`src/main/orchestrators/antigravity/mcp-config.ts:12-16, 325-328`); ACP `env`/`headers` carry bearer values over JSON-RPC; `--log-file` handling (`src/main/chat/antigravity/launch.ts:62`) and `1.5.26` non-persistence behavior are unmeasured. |
| Q4 | Concurrent session isolation in `agy acp` (default single-process, `--process-per-session`, or parallel `agy acp` processes) without cross-session, global, or plugin overlap | **UNKNOWN** (concurrent process/session isolation); **BLOCKED** (global/plugin exclusion & collision behavior) | Clubhouse spawns one `agy acp` process per session without `--process-per-session` (`src/main/chat/acp/driver.ts:196-200`, `src/main/chat/antigravity/launch.ts:58-66`). Bundled CLI docs show automatic discovery of `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json`, and plugin `mcp_config.json`/`mcp.json`. `src/main/orchestrators/antigravity/mcp-config.ts:85-103` cannot enumerate all plugin servers (`89-90`). `agy changelog` `1.5.26` renames colliding client servers instead of failing closed; `1.5.28` notes cross-process OAuth store locks. |
| Q5 | Terminal / PTY workspace merge (`<worktree>/.agents/mcp_config.json`) isolation to one session | **BLOCKED** | `src/main/orchestrators/antigravity/mcp-config.ts:4-16, 59-62, 128-184`; `src/main/orchestrators/antigravity/workspace-json.ts:29-35`; `src/main/services/managed-agents/delivery.ts:875-881`; `src/main/services/agent-system.ts:1533-1543, 1569-1581, 1756-1767`. Shared worktree file cannot prove launch ownership (`route-matrix.md:13`), `agy --help` has no terminal MCP FD/channel flag, and general PTY env forwarding to child processes is undocumented and unmeasured. |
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
   - `agy acp --help` lists `--ide-mcp-port` ("Port for host IDE tools MCP server (requires 'nc' in $PATH)"). Help describes only the IDE port and `nc`, not its authentication or session-binding semantics; any authentication behavior on that port is **unverified** and cannot be relied upon for per-installation admission.
2. **Bearer-free admission is therefore blocked today.**
   - Under `src/main/services/mcp-installations/route-matrix.md:21, 26, 34` and `src/main/services/mcp-installations/policy.ts:6-24`, an ordinary server map, alias, PID, environment bearer, HTTP header secret, command-line capability, or reuse of the built-in `clubhouse` bridge nonce does not satisfy exclusive installation admission.
   - `src/main/orchestrators/antigravity/mcp-config.ts:269-283` authenticates the built-in `clubhouse` bridge by placing `CLUBHOUSE_HOOK_NONCE`, `CLUBHOUSE_AGENT_ID`, and `CLUBHOUSE_MCP_PORT` in `McpServerStdio.env`, paired with `awaitAuthenticatedBridge` (`src/main/orchestrators/antigravity/mcp-config.ts:358-403`). Reusing that pattern for per-agent MCP installations would violate the no-env-bearer and no-bridge-fallback constraints.
   - Using `McpServerHttp` with per-session `Authorization` headers (`agy` `1.5.26+`) would similarly place a bearer secret into JSON-RPC messages and request headers without dual-endpoint provenance; additionally, `agy changelog` `1.5.26` notes that earlier `agy acp` versions persisted client-supplied MCP `env`, `headers`, and tokens into saved conversations and forks.
3. **Process environment and log file transfer (unmeasured).**
   - `src/main/services/agent-runtime/chat-spawn.ts:700-707` sets `CLUBHOUSE_AGENT_ID`, `CLUBHOUSE_HOOK_NONCE`, and `CLUBHOUSE_MCP_PORT` on the `env` passed to `driver.start()`, which `src/main/chat/acp/driver.ts:200` and `src/main/chat/acp/stdio.ts:41` pass to the `agy acp` process itself (after `cleanSpawnEnv`).
   - `agy changelog` `1.5.28` states only that capping the CLI's default in-process `GOMAXPROCS` does not change the `GOMAXPROCS` environment variable inherited by shell commands or MCP subprocesses; it makes no statement about arbitrary environment variables. `src/main/orchestrators/antigravity/mcp-config.ts:12-16, 325-328` notes that general environment forwarding into stdio MCP children is undocumented. Whether arbitrary process environment variables are transferred to stdio MCP children or shell commands is **unmeasured**.
   - `src/main/chat/antigravity/launch.ts:62` passes `--log-file <logDir>/antigravity-acp-<ts>-<id>.log`; whether `agy acp` transfers or redacts ACP `mcpServers[].env`, `headers`, or `args` in that log file or `~/.gemini/antigravity-cli/log/acp-*.log` is **unmeasured**.

### 2. Workspace merge, global profile, and plugin collisions

1. **Terminal/PTY and managed delivery rely on `<worktree>/.agents/mcp_config.json`.**
   - `src/main/orchestrators/antigravity/mcp-config.ts:4-16, 59-62, 128-184` performs a receipt-tracked JSONC text merge (`src/main/orchestrators/antigravity/workspace-json.ts:147-187, 565-613`) for both the `clubhouse` bridge and managed servers (`src/main/services/managed-agents/delivery.ts:875-881`; `src/main/services/clubhouse-mcp/injection.ts:235-236, 342-345`).
   - Any process, shell tool, or second session in the same worktree can read `.agents/mcp_config.json`. `src/main/orchestrators/antigravity/workspace-json.ts:29-35` also notes that open-FD writers and concurrent readers during atomic swap are outside its concurrency boundary.
   - `agy --help` (`1.5.30`) exposes no terminal flag for per-session private MCP binding; `--settings` accepts `settings.json` keys on `argv` (`src/main/orchestrators/antigravity-cli-provider.ts:207-228`), which is visible in process arguments and is not an authenticated MCP channel.
2. **Global and plugin MCP discovery cannot be fully closed by Clubhouse.**
   - Bundled local CLI MCP/plugin documentation confirms `agy` loads `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json` (and `.agent/`, `_agents/`, `_agent/`), and enabled plugins' `mcp_config.json`/`mcp.json` (global, workspace, `plugins.json`, marketplace, built-ins).
   - `src/main/orchestrators/antigravity/profile-reads.ts:224-244` and `src/main/orchestrators/antigravity/mcp-config.ts:85-103` check only `projectServers` and `~/.gemini/config/mcp_config.json` for `clubhouse` collisions; `src/main/orchestrators/antigravity/mcp-config.ts:89-90` explicitly states plugin servers cannot all be listed from documented files.
   - `agy acp --help` lists `--include-default-customizations` (default `true`), `--gemini-dir`, and `--app-data-dir`, but makes no promise about how those storage flags interact with sign-in or global/plugin MCP loading; their effect on sign-in isolation is **unverified**, and no flag is documented to disable global/plugin MCP discovery independently.
   - `agy changelog` `1.5.26` reports that colliding client ACP MCP server names are prevented from hiding `mcp_config.json` or plugin servers via renaming rather than failing closed, while `src/main/chat/antigravity/driver.ts:107-109` notes the documented collision rule "the server that is already running keeps it." Neither gives fail-closed exclusive alias ownership when a competing server exists.
   - `agy changelog` `1.2.3` records that custom subagents created with `enable_mcp_tools: true` inherit the parent agent's configured MCP servers, and `1.1.23` records that the MCP dispatcher meta-tool is made available to the subagent executor.

### 3. Headless, resume, load, fork, and fallback paths

1. **Headless (`agy -p`) is blocked/unsupported.**
   - `src/main/orchestrators/antigravity-cli-provider.ts:253-271` requires `full_access` (`--dangerously-skip-permissions`), forbids `noSessionPersistence`, and injects via `<worktree>/.agents/mcp_config.json` (`src/main/services/agent-system.ts:1289-1301`). Quick/temporary and headless launches have no eligible durable owner or isolated endpoint (`route-matrix.md:15-16`).
2. **ACP resume/load fallback transfers `setup.mcpServers` to `session/new` before `strictResume` runs (runtime effect unmeasured).**
   - `src/main/chat/acp/driver.ts:402-422, 513-536`: if `session/resume` or `session/load` fails with `-32002` (`resourceNotFound`), `setUp()` falls back to `session/new` passing the same `setup` (including `setup.mcpServers`).
   - `src/main/services/agent-runtime/chat-spawn.ts:835-838` checks `params.strictResume` only *after* `driver.start()` resolves, after `session/new` has already received `setup.mcpServers`. Whether `agy acp` spawns an MCP child during that window before `session.close()` is **unmeasured**.
3. **Legacy model switching replays `session/load` with cached `sessionSetup` (runtime effect unmeasured).**
   - `src/main/chat/antigravity/launch.ts:90` enables `legacyModels: true`. `src/main/chat/acp/driver.ts:817-869` calls `session/set_model` followed by `session/load` passing `{ sessionId: this.sessionId, ...this.sessionSetup }`, re-sending the original `mcpServers`. Whether `agy acp` spawns a duplicate MCP child, keeps a stale child alive, or rebinds cleanly is **unmeasured**, and re-sending an admission payload breaks single-use launch intent (`route-matrix.md:22-23`).
4. **Terminal resume and ACP fork.**
   - `src/main/orchestrators/antigravity-cli-provider.ts:230-233` supports `--conversation <id>` and implicit `--continue`; implicit `--continue` is disallowed (`route-matrix.md:24`).
   - `agy` `1.5.23`/`1.5.28` advertises `sessionCapabilities.fork` (`docs/antigravity-version-policy.md:47`; `agy changelog` `1.5.28`). Clubhouse does not invoke `session/fork` (`src/main/chat/acp/protocol.ts:28-42`), and forked sessions must never inherit installation authority.

### 4. What is required to unblock an Antigravity route

1. **Provider/protocol capability (primary blocker):** `agy acp` (or ACP) must support either (a) a host-controlled MCP spawn/FD/private-socket channel where main passes an authenticated handle exclusively to the designated packaged adapter with `O_CLOEXEC`/handle-allowlist exclusion for all shell commands, subagents, and sibling sessions, or (b) client-proxied MCP transport over the ACP channel where main owns the MCP endpoint per session without passing bearer credentials to `agy`.
2. **Host-side ACP guards (required even after a provider capability exists):**
   - Refuse `-32002` fallback *inside* `src/main/chat/acp/driver.ts:409-422` before issuing `session/new` when an installation binding is present.
   - Prevent `setLegacyModel()` (`src/main/chat/acp/driver.ts:830-833`) from re-sending one-use admission payloads on mid-session `session/load`.
   - Strip installation-sensitive variables from the `agy acp` process environment (`src/main/services/agent-runtime/chat-spawn.ts:700-707`).
   - Enforce pre-merge collision refusal across workspace, global, and plugin configs (or obtain a CLI flag to disable workspace/global/plugin MCP inheritance per session).
   - Treat provider inventory as `not_confirmed` unless an authenticated session inventory is added (`src/shared/chat/provider-inventory.ts:36-40`).

## Concrete live-proof plan (deferred — waits for explicit go-ahead)

**No live run is scheduled or needed today:** Antigravity remains **DISABLED** because the provider/protocol capability required for bearer-free admission is missing. If a future trial is ever approved to measure `agy acp` transport/env behavior, it must obey these strict boundaries:

- **Synthetic-only:** use synthetic markers, synthetic credentials, disposable `$TMPDIR` directories, and disposable git worktrees only. Never use real accounts, real tokens, real user `~/.gemini` profiles, or real project directories.
- **Loopback-only:** bind any local probe fixture strictly to `127.0.0.1` on an OS-assigned ephemeral port (`0`), with zero external network traffic.
- **No ambient environment inheritance:** every example command must clear the ambient environment (`env -i`) and pass only an explicit minimal `PATH`, disposable `HOME`/`TMPDIR`, and synthetic test markers.
- **Defer any phase requiring external inference or real credentials:** any step that sends prompts to a model backend, calls external inference APIs, or requires real account sign-in is **deferred** and excluded from a loopback-only synthetic run unless separately authorized under a different policy.

### Preconditions and recorded metadata

1. Record before any trial:
   - Clubhouse git commit SHA (`git rev-parse HEAD`)
   - OS build and CPU architecture (`sw_vers && uname -m`)
   - Exact `agy` path, version, and binary SHA-256 (`command -v agy && agy --version && shasum -a 256 "$(command -v agy)"`)
   - Launch mode (`agy acp` default single-process, `agy acp --process-per-session`, and two separate `agy acp` processes) and launch policy.
2. Create isolated disposable directories under `$TMPDIR`:
   ```sh
   PROOF_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agy-mcp-proof.XXXXXX")"
   mkdir -p "$PROOF_ROOT/home" "$PROOF_ROOT/tmp" "$PROOF_ROOT/gemini" "$PROOF_ROOT/appdata" "$PROOF_ROOT/logs" "$PROOF_ROOT/wt-a" "$PROOF_ROOT/wt-b"
   git -C "$PROOF_ROOT/wt-a" init -q
   git -C "$PROOF_ROOT/wt-b" init -q
   AGY_BIN="$(command -v agy)"
   MIN_PATH="/usr/bin:/bin:$(dirname "$AGY_BIN")"
   ```
3. Use synthetic markers only:
   - `SYNTH_MARKER_A="synth-agy-marker-alpha-0001"`
   - `SYNTH_MARKER_B="synth-agy-marker-beta-0002"`
   - `SYNTH_PROC_ENV_CANARY="synth-agy-proc-canary-0003"`

### Phase 1 · Zero-token, loopback-only ACP spawn, env transfer, collision, log/disk scan, and teardown

Run with no external network, no real credentials, and a cleared environment (`env -i` — never inheriting ambient shell variables):

1. **Mode 1 (single-process `agy acp`):**
   ```sh
   env -i PATH="$MIN_PATH" HOME="$PROOF_ROOT/home" TMPDIR="$PROOF_ROOT/tmp" \
     SYNTH_CANARY="$SYNTH_PROC_ENV_CANARY" \
     "$AGY_BIN" acp --stdio --gemini-dir "$PROOF_ROOT/gemini" \
     --app-data-dir "$PROOF_ROOT/appdata" \
     --log-file "$PROOF_ROOT/logs/acp-single.log"
   ```
   - Send `initialize` (assert `protocolVersion === 1`; record `agentInfo.version`, `mcpCapabilities`, `sessionCapabilities`).
   - Send two concurrent `session/new` requests (`cwd: wt-a` and `cwd: wt-b`) declaring stdio server `name: "probe_svc"` launching a local synthetic stdio probe script that reports only its PID, whether `SYNTH_BINDING` matched its assigned synthetic marker, and whether `SYNTH_CANARY` was present to a local `127.0.0.1:0` collector (never printing marker values):
     - Session A: `env: [{ name: "SYNTH_BINDING", value: "$SYNTH_MARKER_A" }]`
     - Session B: `env: [{ name: "SYNTH_BINDING", value: "$SYNTH_MARKER_B" }]`
   - If `session/new` requires sign-in (`-32000`) under the isolated empty `$PROOF_ROOT/home`, stop immediately and record that `session/new` cannot run without credentials rather than touching any real profile.
2. **Mode 2 (`agy acp --process-per-session`):**
   ```sh
   env -i PATH="$MIN_PATH" HOME="$PROOF_ROOT/home" TMPDIR="$PROOF_ROOT/tmp" \
     SYNTH_CANARY="$SYNTH_PROC_ENV_CANARY" \
     "$AGY_BIN" acp --stdio --process-per-session --gemini-dir "$PROOF_ROOT/gemini" \
     --app-data-dir "$PROOF_ROOT/appdata" \
     --log-file "$PROOF_ROOT/logs/acp-pps.log"
   ```
   - Send the same two concurrent `session/new` requests and record whether worker PIDs and stdio MCP child PIDs are distinct.
3. **Mode 3 (two separate `agy acp` processes — matches Clubhouse's current launch model):**
   - Spawn Process A in `$PROOF_ROOT/wt-a` and Process B in `$PROOF_ROOT/wt-b` using the same `env -i` invocation, each calling `initialize` and `session/new`.
4. **Workspace collision check (0 tokens):**
   - Place a colliding `"probe_svc"` entry in `$PROOF_ROOT/wt-a/.agents/mcp_config.json` pointing to a local sentinel script. Call `session/new` with ACP server `"probe_svc"`. Record whether `agy` spawns the workspace server, renames the ACP server, starts both, or fails closed.
5. **Teardown and marker scan (0 tokens):**
   - Call `session/close` on Session A while Session B stays open; record whether A's stdio child PID exits while B's stays alive. Close B and send `SIGTERM` to `agy acp`; verify no orphan stdio MCP child survives.
   - Scan `$PROOF_ROOT/logs/*`, `$PROOF_ROOT/gemini/**`, `$PROOF_ROOT/appdata/**`, and captured stderr for `SYNTH_MARKER_A`, `SYNTH_MARKER_B`, and `SYNTH_PROC_ENV_CANARY`. Record boolean hit/miss per sink only and discard contents.
   - Delete `$PROOF_ROOT`.

### Phase 2 · Prompted tool dispatch, shell containment, and resume/load rebind (DEFERRED)

**Deferred:** sending prompts to invoke MCP tools, execute shell commands, or test prompted behavior across `session/resume` / `session/load` requires external model inference and account credentials, which are outside the synthetic-only / loopback-only boundary. If separately authorized in the future (and only after a bearer-free private-channel/FD or client-proxied MCP capability exists in `agy acp`), select the lowest-cost model advertised by `agy models` / `session/new` with effort `low`, verify concurrent tool dispatch isolation with a negative control, verify shell env containment, and verify teardown/rebind across `session/resume` and `session/load`.

### Pass / stop criteria

| Outcome | Interpretation |
| --- | --- |
| Any synthetic marker transferred into logs, transcripts, sibling session, or shell; any orphan child after `session/close`; or silent workspace collision | **FAIL / BLOCKED** for that transport/mode. Keep disabled and report exact observed failure. |
| Phase 1 completes cleanly | Characterizes `agy` `1.5.30` zero-token spawn/teardown/persistence behavior only. **Does NOT satisfy bearer-free FD/SDK admission or prove prompted dispatch.** Antigravity routes remain **DISABLED** until a private-channel/FD or client-proxied MCP capability is available and independently proven. |
