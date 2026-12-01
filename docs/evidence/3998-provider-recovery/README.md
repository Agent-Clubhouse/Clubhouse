# #3998 provider recovery checkpoint

Base: supplied origin/main `3340d12f2`. Existing Git branches and MBP's #4026 head are untouched.

## Changes

The host retains a fixed provider-recovery DTO for an admitted agent: version, opaque launch attempt, built-in provider ID, public state and observation time. It contains no raw CLI output, error/hint text, account identifiers or credentials. A signed-out synthetic chat probe records login-required; local notice text no longer promises terminal success or copies a login hint. Terminal preparation/creation reports readiness only after the host sees a live PTY, reports a failure or closure separately, and never reports successful sign-in. Only a later successful chat runtime start records chat-ready.

A replacement launch retires the old token before asynchronous setup. Terminal completion/exit hooks check that token and the original running registration, so a stale attempt cannot update its successor. Repeated identical states for one attempt are deduplicated. Pending sign-out survives a retry until a later chat actually succeeds. Publication failure cannot abort the launch.

`mapDurableAgent` adds this safe status to already admitted durable catalog rows and the Dispatcher row. Provider-state changes request the existing authorized snapshot refresh; no new endpoint, membership or approval gate is introduced. Quick-agent membership/serialization remains outside this assignment. The remote store validates recovery objects and tolerates legacy missing fields.

Selected AgentRuntimePane displays host/provider, the host's reported outcome, and a disconnected/stale qualifier. Open provider terminal only selects/focuses the existing human terminal control; it sends no login command. The action rechecks selected host/project/agent, connection, current launch attempt and PTY/running state. Existing host terminal grants and socket authorization remain authoritative. No approval answering, credential/account mutation or authentication bypass is implemented.

## Observed synthetic proof

- Single-worker main tests: **13 passed**, 1105 unrelated cases skipped (main.txt). Coverage includes actual chat-spawn with synthetic signed-out probe; a later successful fake-driver chat start; state dedupe and public schema; terminal ready/failure; stale replacement token and changed running registration; deferred invocation held until fake PTY creation; admitted durable and Dispatcher snapshot rows.
- Single-worker targeted renderer tests: **7 passed**, 58 unrelated cases skipped (renderer.txt). Coverage includes host/provider explanation, existing-terminal callback, disconnect, different selected host/agent, stale launch attempt, legacy missing fields and safe durable/Dispatcher snapshot projection.
- Broader existing remote-store + notice suites: 65 tests passed. Existing AgentRuntimePane suite could not import inherited missing `prosemirror-model`; it did not execute, so full pane regression is deferred.
- Changed production file ESLint `--quiet`: exit 0. `git diff --check`: passed.
- Full typecheck attempted: inherited missing Copilot SDK, ProseMirror/Azure modules and Claude SDK type mismatch remain. No changed-source diagnostics remain.

The deferred-start case models queue invocation and uses actual spawnAgent with synthetic chat/PTY; it is not scheduler/approval execution acceptance. Dispatcher evidence is the actual shared catalog mapper, not a live Dispatcher login. Phone can receive the additive safe catalog field, but native phone rendering and paired-device runtime acceptance were not exercised. Actual provider/host failure, real disconnection, competing human actions and phone recovery require later paired-device evidence on the implementation head. No live login, external terminal command, provider process, credentials or account was used or changed. This checkpoint is not full issue acceptance and is not merged.
