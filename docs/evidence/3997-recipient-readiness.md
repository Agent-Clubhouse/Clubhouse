# MCP-01: sleeping recipient delivery readiness

The local message path refuses a missing live registry entry rather than waking
the recipient: `src/main/services/clubhouse-mcp/tools/agent-tools.ts:302-307`,
using the local hint at `:106-108`. The file path does the same at `:565-566`.
Remote ordinary-agent messages and files now mirror that refusal when the host
confirms sleep. They return `refused / target_sleeping`, with instructions to
wake the recipient first and send new work with a new idempotency key.

The readiness check excludes a wake reading saved configuration, a native launch
in preflight before registry publication, a live runtime, and a stopping runtime.
The existing native spawn drain retains every in-flight promise; its new agent
association is an observation, not launch authority. No readiness check starts an
agent or changes a connection, grant, approval or caller identity.

The existing durable receipt protocol persists the refusal before responding.
The sender retires that outbox attempt and retains its refusal. Retrying the same
intent after a wake returns the original refusal; new work needs a new intent.
This applies both to an online refusal and to work that waited offline before
the receiving host confirmed sleep. The sender's failure notice also explains
that the agent must be woken first.

Offline, starting and temporarily busy recipients retain the existing
bounded durable retry and authorization checks. Legacy receivers that report
only `target_not_ready` retain that retry behavior; result prose is not used to
infer a terminal refusal. Structured-runtime message acceptance and the existing
Dispatcher receiver-wake path retain their separate receipt semantics. MCP-05
wake permission work is separate; MCP-04 and MCP-12 remain deferred.

Evidence covers real native spawn preflight observation and cleanup, wake lookup
observation, remote message/file input refusal without file/input/wake effects,
transient retries, source outbox retirement and fresh-intent recovery, receiver
receipt persistence across restart, and actionable sender history. Bridge and
local wake suites check the existing delivery paths. Actual paired desktop,
phone UI and provider runtime acceptance remain deferred; no local E2E was run.
