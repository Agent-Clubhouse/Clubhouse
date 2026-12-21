# Agent Artifacts backend (#5998 Part 1)

The backend uses `agent-artifact:*` IPC, private `agent-artifacts/` storage and
`agentArtifacts` v1 Annex operations. File Offers, `receivedArtifacts` v1,
managed agents, actions, pane MCP and phone contracts are separate.

`AgentArtifactManager.show` authenticates the registered agent and nonce and
derives the worktree and project. Its path is a portable relative directory or
an `index.html` within that directory. Only the sealed copy is renderable.
Unchanged content reuses its immutable version; changed content increments it.
Linux traverses kernel descriptor-relative paths, Windows uses native
handle-relative reparse checks, and Darwin pins every ancestor path and open
descriptor and checks canonical membership and nanosecond mutation witnesses
around reads and awaits. Unsupported native facilities refuse admission.

The data store serializes transactions synchronously and publishes only after
an atomic private checkpoint succeeds. Agent reads acknowledge only their key;
list and guest/Annex reads do not acknowledge values. Tombstones consume the
bounded key/metadata budget until human Clear. Oversized exact Send changes
previews are explicitly refused; delivered content is never silently truncated.
No data mutation or subscription starts an agent turn.

The trusted app preload exposes `agentArtifact`; the guest preload exposes only
the five data methods. Human Comment observations get opaque host-minted tokens.
Confirmation consumes its nonce before checking freshness and enqueueing the
exact reviewed, provenance-framed payload. Uncertain delivery is never retried.
Raster capture accepts only native guest capture and re-encodes PNG pixels;
there is no page image input. Comment pins have bounded persistent storage and
explicit detached state after re-anchoring.

## Desktop Annex wire v1

All operations are POST requests under
`/api/v1/agents/:agentId/agent-artifacts/:artifactId/:operation`:

| Operation | Closed request | Response |
| --- | --- | --- |
| `capabilities` | `{}` | `{agentArtifacts, admission}` |
| `manifest` | `{admission, version, capability}` | `{version:1, transfer, manifest}` |
| `chunk` | `{admission, transfer, entry, offset}` | `{version:1, transfer, entry, offset, bytes, done}` |
| `data` | `{admission, operation}` | Bounded data value or metadata page |
| `subscribe` | `{admission, subscription, revision}` | `{subscription, delta}` |

The capability has version 1, separate snapshot/data/subscribe flags and numeric
caps intersected with local maxima. Admissions expire after 60 seconds and bind
the authenticated desktop pairing, listener/link authority, agent registration,
artifact and Clear generation. Transfer leases expire after 30 seconds. Chunks
are ordered, at most 192 KiB decoded / 256 KiB base64; receivers verify each
resource digest, exact offsets, completion and total snapshot limits. Empty
resources still consume an ordered chunk. A duplicate or gap retires a transfer.

Data envelopes and responses are at most 512 KiB, beneath the unchanged generic
Annex 1 MiB cap. Subscriptions poll bounded coalesced metadata deltas, reset on a
gap/overflow, and expire after 30 seconds without polling. The fixed route table
serves direct and reverse Annex and uses private response publication fences.
There is no generic WebSocket snapshot payload, consent, confirmation, Clear or
phone artifact operation. Older peers return explicit unavailable/update errors.

The proxy is a host-side building block for the Part 2 viewing surface. It holds
transport credentials outside the guest and accepts a live viewing-document/link
fence. It does not silently refresh admissions or replay uncertain writes.

## Acceptance status

Unit test definitions cover confinement, streamed/disk/file caps, mid-copy
mutation, per-key watermarks and tombstones, atomic quota failures, Clear,
limiting, delta backpressure, one-shot authorization, untrusted framing, native
Windows read boundaries and Annex chunk/generation behavior. This assignment
forbids running test/typecheck/lint/build tools; these definitions are unexecuted.
Exact-head independent review, Electron 45.6.1 sandbox/responsiveness proof,
platform native/runtime tests and actual paired direct/reverse proof remain
required orchestrator gates. Injected transport unit tests do not claim live
paired acceptance.
