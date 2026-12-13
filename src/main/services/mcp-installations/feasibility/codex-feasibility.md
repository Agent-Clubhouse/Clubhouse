# Per-agent MCP installations through Codex chat

**Keep disabled.** Two fresh ephemeral threads in one app-server process
used separate host callbacks successfully in the first trial. In the
second trial the ordinary bridge failed at startup in both threads.
Concurrent invocation remains unknown. The trials exercised the CLI
directly. The chat driver still needs dynamic tool registration and dispatch.

## Static evidence

Host references use `src/main/orchestrators/` at `08cd4e631`. Adapter paths
are relative to `adapters/`. CLI references use the macOS arm64 0.177.1
package (`package.json:2–3`, `codex --version:1`). Its `README.md:74–79`
links to documentation. The JSON references below are from the installed
binary's local protocol schema, including experimental fields. Reproduce
the line numbers with an empty output directory using
`codex app-server generate-json-schema --experimental --out "$out"`
(`codex app-server generate-json-schema --help:12–19`). The repository
pins 0.174.0 (`codex-protocol/generated-meta.ts:4–7`).

| Question | Static result and evidence |
| --- | --- |
| Can chat supply server configuration per thread? | **SUPPORTED** for sending overrides. `codex-chat-driver.ts:395–417` sends `config.mcp_servers` on start and resume. `v2/ThreadStartParams.json:342–348` and `v2/ThreadResumeParams.json:1657–1663` accept arbitrary config. `v2/ListMcpServerStatusParams.json:54–66` can select an existing thread connection. **UNKNOWN** whether a loaded thread replaces a connection. See the rejoin semantics at `v2/ThreadResumeParams.json:1628`. |
| Does a native MCP server get a dedicated channel tied to the thread? | **BLOCKED** on the inspected path. `codex mcp add --help:1–8,17–28` and `codex-chat-events.ts:1068–1093` expose command and HTTP settings. `ndjson-rpc-base.ts:133–140` opens three pipes to the app server. `codex app-server --help:48–55` selects the control transport. None supplies a host-owned descriptor to one MCP child. `v2/McpServerToolCallParams.json:6–27` addresses a server by thread and name. That selection alone cannot authenticate the caller at the server. |
| Can terminal or headless launch do this? | **BLOCKED**. `codex-cli-provider.ts:541–595` describes trusted project overlays and serializes command, arguments, URL and environment overrides into `-c` arguments. A secret supplied there would be exposed. Lines 490–497 and 946–956 also allow implicit resume. Neither path has a host callback bound to a specific new thread. |
| Can the host register tools on one thread? | **SUPPORTED by schema**. Negotiate `experimentalApi` (`ClientRequest.json:2235–2242`), then send `dynamicTools` on `thread/start` (`ClientRequest.json:9432`, `v2/ThreadStartParams.json:133–166,375–384`). The current client defaults the capability off (`codex-app-server-client.ts:119–134`). The driver omits these definitions and declines unmapped calls (`codex-chat-driver.ts:310–319,404–417`, `codex-chat-events.ts:315–436`). |
| Can the host check origin? | **SUPPORTED by schema**. `ServerRequest.json:2053–2070` maps `item/tool/call` to `DynamicToolCallParams.json:11–49`. Thread, turn and call IDs are required. Compare with the IDs returned by this connection (`v2/ThreadStartResponse.json:1748–1751`, `v2/TurnStartResponse.json:2284–2287`). Check the active binding again before any effect. Treat arguments as untrusted. |
| Are siblings excluded? | **UNKNOWN** from the schema. The driver constructs a new client per session (`codex-chat-driver.ts:241–249,293–314`), yet handles other thread IDs on that connection. `codex-app-server-client.ts:87–91` tracks turns by thread and pending requests by RPC ID. Neither establishes exclusive dispatch or safe runtime reuse. |
| Does interrupt or close revoke in-flight work? | **UNKNOWN** from the schema. `v2/TurnInterruptParams.json:3–15` selects thread and turn. `v2/TurnInterruptResponse.json:1–4` gives no drain guarantee. `v2/TurnCompletedNotification.json:2395–2402` describes turn status and `v2/ThreadClosedNotification.json:3–11` gives a thread ID. The driver's bounded process shutdown (`codex-chat-driver.ts:727–736`) cannot substitute for revocation. |
| Can definitions and credentials stay off argv and environment? | **SUPPORTED** for this design. `codex-chat-driver.ts:297–307` constructs launch arguments before the thread request. The client sends JSON over stdio (`codex-app-server-client.ts:70–76,219–235`). Send only public definitions. Keep the credential in the host closure (`codex-pair.ts:29–49,164–190,297–312`). The shell's effective descriptors and environment remain **UNKNOWN**. |

## First pair with immediate bridge calls

The standalone harness at `3637440a7` used an isolated home, one real
app server and a deterministic Responses endpoint bound to 127.0.0.1.
The fixture model label `gpt-fake-1` follows
`src/main/chat/fake-model-smoke.test.ts:131–144`. No remote inference or
account was used. Each thread confirmed `ephemeral: true`
(`v2/ThreadStartParams.json:395–400`, `v2/ThreadStartResponse.json:1706–1708`).
The host simulated the protected operation and the bridge backend.
These results concern this ephemeral protocol trial only.

| Gate | Verdict | Observation |
| --- | --- | --- |
| 1. Ownership | **SUPPORTED** | All 12 model requests offered the shared tool and the correct unique tool. None offered the sibling's unique tool. Both unique tools worked for their owners. Forcing each absent name produced no host callback. |
| 2. Ordinary bridge | **REFUTED for immediate calls** | Both thread-targeted `mcpServer/tool/call` probes returned `-32603` before the turns. The real relay was configured separately as `clubhouse`. The harness did not wait for readiness. Eventual coexistence and the failure cause remain **UNKNOWN**. |
| 3. Exclusive dispatch | **SUPPORTED** | All ten callbacks matched the active turn. Both threads used the same first call ID and received their own result. Both forged targets were refused. Local replay, swapped-owner and wrong-turn checks failed as expected. Substituting the destination thread ID in a synthetic control made both checks accept, demonstrating why the host must preserve the provider's origin. |
| 4. Revocation | **SUPPORTED for host fencing on interrupt** | The host fenced A with one callback pending. A second callback arrived after the fence. Both were refused after the interrupt reply. A ended interrupted. B's held call and next unique call succeeded and B completed. Runtime-only cancellation, close without interrupt and rollback of already committed effects remain **UNKNOWN**. |
| 5. Credential containment | **SUPPORTED for inspected inputs and sinks** | Neither random marker appeared in constructed launch inputs, config, RPC lines, captured stderr or inspected fixture headers and request bodies. The ordinary relay's required nonce field used a public dummy constant. No process inspection, shell execution or scan of provider storage took place. |

## Second pair with a readiness check

At `092e4f9da`, each thread configured the ordinary relay with a distinct
synthetic fallback identity and a shared loopback fixture. The harness
matched startup notifications to the thread ID, then requested the named
server's inventory for that thread. It required a ready connection and
the expected tool before starting either turn (`codex-pair.ts:361–364,389–433`).

### Gate 2 diagnosis from captured fields

**REFUTED for startup as configured. Concurrent invocation is UNKNOWN.**
Both scoped notifications changed from `starting` to `failed`. Both inventory
entries reported `runtimeStatus: failed`. The harness stopped before either
turn or tool probe. No `-32603` response occurred in this pair.
The capture retained no startup error text or inventory error detail.
These fields locate the failure before dispatch. They cannot distinguish
fixture wiring from a CLI limitation or explain the first pair's errors.

## Reproduction under a separate trial grant

Use macOS, Node 24, the pinned CLI and an approved scratch directory.
Start from the repository root. The harness checks load before launch,
disables model retries and binds the provider to one loopback port.
Configuration and the outbound filter are in `codex-pair.ts:205–230`.
The current harness implements the second trial. After readiness it would
hold both initial dynamic callbacks open for direct bridge calls, then
request a bridge call through each model turn. A missing bridge result
or incomplete pair gives a nonzero exit. Evaluate each gate separately.

```sh
set -eu
umask 077
script="$PWD/src/main/services/mcp-installations/feasibility/codex-pair.ts"
relay="$PWD/src/main/services/clubhouse-mcp/bridge/clubhouse-mcp-bridge.js"
cli=$(command -v codex)
runtime=$(command -v node)
trial=$(mktemp -d "${SCRATCH:?}/codex-pair.XXXXXXXX")
trap 'rm -r -- "$trial"' EXIT
(
  cd "$trial"
  env -i PATH="$(dirname "$runtime"):/usr/bin:/bin" HOME="$PWD" \
    XDG_CACHE_HOME="$PWD/cache" TMPDIR="$PWD" \
    "$runtime" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$script" --one-pair "$cli" "$relay"
)
```

Any further investigation should capture a bounded startup error category
and inventory failure category for each registration before attempting
calls. Durable sessions, resume, pool reuse across launches, other platforms,
the production driver and integrated authorization need separate evidence.
