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
An inline server in an agent definition would be ignored (`sdk.d.ts:62–64`).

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
- The host handles startup abort and timeout, drains through child exit,
  and bounds shutdown after finishing input (`chat/claude/sdk-transport.ts:138–200,257–284`).
  It does not pass an SDK abort controller in the options at lines 78–130.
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

## Outstanding live proof

1. Obtain separate approval and confirm execution, resource, sandbox and
   any local fixture listener or network grants. Record source SHA, macOS
   build and architecture, backend, packaging, driver, mode, launch policy,
   exact SDK build and exact signed CLI version and build identity before
   testing. The host selects an external binary
   (`chat/claude/sdk-transport.ts:52–54,78–80`). The 2.1.326 threshold at
   lines 87–92 concerns delivery compatibility only.
2. Use the approved runtime, isolated synthetic stores and credentials,
   and a deterministic local fixture. Defer if a real account, login,
   installation, external traffic, real project, process inspection or
   user logs would be needed. Run the simulation first.
3. Exercise two simultaneous fresh real queries alongside the bridge.
   Correlate actual session events with broker receipts for overlapping
   tool names and distinct authorities. Repeat the rejection cases and
   negative control. A supplied session ID or a mocked dispatch cannot
   establish origin. Check synthetic markers only in constructed inputs
   and controlled sinks. Retain outcomes without payloads.
4. Verify closure on exit, abort, replacement, timeout, grant or generation
   change and broker restart. Check that fencing A leaves B usable.
   Require independent review of object, runtime and session isolation for
   this exact build and route. Integrated authority needs separate proof.
