# Per-agent MCP installations · fresh SDK chat on macOS

**Gate F is BLOCKED pending live evidence. The route remains disabled.**
This is a static study and a SIMULATED fixture. No CLI or SDK session ran.
There is no observed CLI build, tool dispatch, isolation or teardown result.

## Evidence inspected

Clubhouse source `b9fb6b50d08768fc903463853cb494088062159e` pins the
Agent SDK at **0.3.336** (`package.json:94`, `package-lock.json:157–160`).
SDK references below are to the local matching package's public `sdk.d.ts`
(`package.json:2–8` in that package). The inherited dependency tree had
0.3.316, so the declarations were read from a separate local 0.3.336 copy.
Host references are relative to `src/main/`.

### One top-level instance per query

**SUPPORTED-BY-TYPES** for construction. `sdk.d.ts:667–692,1361–1374`
defines an in-process server with tools and a non-serializable live instance.
A fresh `createSdkMcpServer` result and handler closure can go in just one
`query({ prompt, options })` call via `Options.mcpServers`
(`sdk.d.ts:2121–2137,3693–3696`). No global registration step is required.
An agent definition accepts inline process configurations. The SDK warns
and ignores a `createSdkMcpServer` instance placed there
(`sdk.d.ts:62–64,133,1374`).

**SUPPORTED-BY-TYPES** for keeping the instance off argv. The delivery
option applies to stdio, SSE and HTTP only (`sdk.d.ts:2138–2158`).
Initialization can still send server names, settings and manifests
(`sdk.d.ts:5071–5078,5095–5099,5166–5168`). Keep authority in the closure.
**UNKNOWN** whether the runtime always preserves exclusive ownership.
The API does not enforce single use or establish how dispatch is indexed
internally. Actual arguments and isolation need a live check.

### Coexistence with the ordinary bridge

**SUPPORTED-BY-TYPES** under distinct server keys. The record accepts both
stdio and SDK entries (`sdk.d.ts:1372,2137,3623–3632`).
`services/agent-runtime/chat-spawn.ts:688–692,812–827` adds the ordinary
`clubhouse` bridge last when available and passes the map to the driver.
`chat/claude/driver.ts:545–546,1542–1555,1624–1631` selects the transport
and forwards the map. `chat/claude/sdk-transport.ts:71–92,125–139` builds
options, keeps argv delivery for the bridge and retains the returned query.

The host currently supplies ordinary configurations
(`chat/claude/transport.ts:30–31`). The SDK-specific construction site
is the candidate for adding a fresh instance after checking for collisions.
The shared map also feeds a stream transport that serializes it
(`chat/claude/stream-transport.ts:45–46`). No host path was changed.
Simultaneous operation of both servers remains **UNKNOWN**.

### Dispatch and lifetime

- **UNKNOWN** for exclusive demultiplexing. The control message identifies
  a server by name and carries JSON-RPC (`sdk.d.ts:5378–5388`). The tool
  handler receives arguments and `extra: unknown` (`sdk.d.ts:6097–6104`).
  There is no typed, authenticated originating query in that signature.
  Per-query inventory and optional SDK provenance identify a server source
  (`sdk.d.ts:1391–1399,1425–1428,3435–3440`, `chat/claude/sdk-transport.ts:250–255`).
  Neither establishes which query invoked a callback.
- **SUPPORTED-BY-TYPES** for cancellation and cleanup. There is a query
  abort controller, a session-end hook, stream completion and `Query.close()`
  covering pending requests, MCP transports and the child
  (`sdk.d.ts:1696–1701,1908,3248,3682–3690,7498–7501`).
  `interrupt()` can leave work queued (`sdk.d.ts:3255–3262`).
  `setMcpServers` replaces in-process entries but cannot guarantee that
  every server is gone (`sdk.d.ts:3623–3654`).
- When the stream ends, the host waits up to five seconds for a running
  child to exit. The drain can finish with both exit code and signal still
  null, leaving exit unconfirmed (`chat/claude/sdk-transport.ts:34,183–200`).
  The host handles startup cancellation and timeout at lines 138–173 and
  checks the child again during shutdown at lines 257–284. It passes no
  SDK abort controller in the options at lines 78–130.
  Whether already queued or running callbacks can outlive revocation is **UNKNOWN**.

## SIMULATED only

`query-fixture.ts` supplies the origin object itself. Admission captures
a launch, installation, generation and synthetic authority. The tests
schedule two queries with the same tool and request number, swap handles,
misroute events with valid destination handles, replay a call, repeat
admission, try an unregistered session and close one query with work queued.
The negative control omits only the origin check and must fail the same
routing proof. These are test expectations. The fixture cannot establish
the real provider-to-callback association or pass Gate F.

## Results needed from a live trial

| Question | Observable result |
| --- | --- |
| Which callback ran? | Two fresh queries use the same tool name concurrently while the ordinary bridge works in both. Each successful tool call in the real SDK event stream matches one broker receipt for the authority bound to that query at creation. A session ID in the request cannot establish this match. |
| Can the trial detect a routing error? | Deliberately removing the origin check makes the trial report a wrong recipient. With the check restored, misdirected calls, exchanged handles, replays and calls from an unregistered third query produce no successful receipt. A second admission is refused. |
| When does access end? | No pending or new call can use the old binding after the query exits, times out, is cancelled or is replaced. The same holds when permissions change, the installation advances a generation or the broker restarts. A call on B still succeeds when only A loses access. |
| Where do authority markers appear? | The fixture finds no synthetic authority marker in the arguments prepared for the child or in any unintended output it captures. The report records pass or fail for each destination and discards the contents. |

An independent reviewer needs to tie these results to the tested configuration.
Before the trial, identify the signed CLI binary by version and build, along with
the SDK build, source commit, macOS build, CPU architecture, packaging,
backend, driver, chat mode and launch policy. The host chooses an external
executable (`chat/claude/sdk-transport.ts:52–54,78–80`). The version
2.1.326 at lines 87–92 describes delivery compatibility alone. Review
covers isolation of the query objects and their sessions in that runtime.
Production integration still needs its own authority checks.

Run the simulation first. The live trial needs separate approval. Confirm that
the sandbox and resource grants permit execution and any local networking
or listener the fixture needs. Use an already approved runtime with a
deterministic local fixture, disposable test data and synthetic credentials
in isolated stores. Defer if it requires installation, a real project or
account, sign-in, outside traffic, process inspection or access to user logs.
