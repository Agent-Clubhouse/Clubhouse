# MCP-05: ordinary remote wake and recipient grants

This finishes the recipient grant gap left by #4060. The source still uses its
normalized connection Wake switch and ordinary `wake_agent` caller grants. The
receiving host now checks `agent.wake`, plus `agent.message` when a first message
is present, on the same concrete bound agent. Off wins before a review is opened.
Allow runs without a new confirmation. Ask uses the existing human grant queue.

Local parity is the bound-target/conditional-action collection in
`clubhouse-mcp/grant-check.ts:242–292` and the `wake_agent` declarations in
`clubhouse-mcp/tools/agent-tools.ts:701–704`. Wake and its first message use one card and
one human click, including when only one action is Ask. The card names both
actions, recipient and exact first message. No production code answers a request.

The optional shared grant form supports only that pair for `wake_agent`, on one
concrete recipient, with a main-owned operation ID. Its versioned action-set
namespace cannot consume a single-action approval. Existing single-action keys,
card text and optional-metadata behavior are preserved. Changed actions, target,
message or operation cannot reuse the answer; an answer is consumed once.

`wakeGrantVersion: 1` negotiates the recipient contract on the existing capability
route. A wake envelope carries `wake: { version: 1, issuedAt }`; opaque
`wakeApproval` identities select an existing pending operation and never grant
permission. The source tool advertises `wake_call_id` and `approval_request_ids`
only on ordinary remote wakes. An old receiver is refused before dispatch. An
old sender can still use recipient Allow; recipient Ask requires an updated
caller and is refused without creating an unusable approval.

The source retains the original caller registration/nonce, exact binding, grants
and revision, consumed one-shot approval version where applicable, peer trust,
pairing/publication, pinned connection generation and service lifetime. A known
pending continuation retains its exact arguments, call ID and causal context.
It uses that original source approval without another source Ask. Changed or
missing identities and completed or uncertain operations are not submitted.

The receiver captures the original TLS human pairing before body I/O, then keeps
the original connection, Wake/message switches, peer/publication, grant revision
and approval version through review and native launch. Review planning reads
saved configurations passively. Only after permission is settled can the locator
prepare a launch, restricted to the approved project and agent. The native
`beforeCreate` check receives and verifies the actual saved agent/location again.
No foreign caller is registered or synthesized as a local MCP identity.

An optional main-owned input fence retains that authority until the first
message is accepted by the running runtime or its queue. Chat drivers check it
after preparation awaits and at native input publication; terminal delivery
checks it before every delayed write. An accepted chat queue item does not retain
a call-lifetime callback. Ordinary local sends keep their existing arguments and
bytes. If a terminal paste is interrupted, already-written text may remain;
subsequent chunks and Enter are refused and the uncertain operation is not
replayed. This does not add an approval or change its scope.

Each host admits at most 200 continuations. Their fixed lifetime is bounded by
the existing grant-request TTL (24 hours), shortened by the returned expiry;
follow-ups never extend it. Scope changes, unpair/re-pair and restart retire
continuations. Expiry timers exist only while pending. Cleanup withdraws only
that operation's outstanding request/answer, preserving independent operations.

Wake stays outside the message outbox. Offline wakes keep their existing refusal;
reconnect never submits one. A known pending, proven-not-sent offline follow-up
can wait only while its original authority remains current. A new connection
generation retires it. Message-triggered Dispatcher wake and existing controller
and group call routes retain their separate behavior; no tool route is widened.

Native settings commit preconditions cover source admission and pending receipt
publication, plus receiver claims and pending publication, across both queued
writes and the immediate pre-rename boundary. Final outcome observations remain
durable after execution; a lost/uncertain effect is never retried. Existing
receipt GETs recover status. A live pending scope reads as pending; a retired
scope reads as indeterminate, without reconstructing an executable continuation.

Evidence covers real atomic temp-fsync and queued-commit revocation, one-card
scope/key isolation, passive planning, native target/location checks, exact
source/receiver continuations, count/expiry, offline and uncertain outcomes, and
private route publication/replay protection. Paired desktop, phone UI, actual
provider and platform runtime acceptance remain deferred. No local E2E is run.
MCP-04 and MCP-12 remain deferred.
