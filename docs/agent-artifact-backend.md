# Agent Artifacts backend (#5998 Part 1)

The backend uses `agent-artifact:*` IPC, private `agent-artifacts/` storage and
`agentArtifacts` v1 Annex operations. File Offers, `receivedArtifacts` v1,
managed agents, actions and pane MCP are separate.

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

Confirmed comments and replies appear as cards in structured chat for
the owning agent, mentioned agents and the Dispatcher. A fixed Clubhouse label
introduces the user's plain comment before the escaped page context and its
provenance. The card uses metadata that the host adds to the sent event.
**Details** explains how the agent receives the marked spot. Open **Raw page
data** inside it to inspect the escaped context. Both sections start closed.
Older messages retain their original presentation.

The reviewed crop travels as a PNG attachment when the running chat supports
images. Wake missions and text-only runtimes receive an explicit omission
notice. A reply includes a picture only when the selector and saved text
identify one live element. If several rows share an ID or data attribute,
only a complete, nonblank quote unique among those rows can distinguish them.
A positional selector must match exactly one element. If the lookup exceeds
its scan limit, Clubhouse leaves the picture out.
Detached or unverified spots and unavailable crops produce a text-only reply
with an omission notice. Terminals receive the text
in their terminal stream. With rich chat content off, the card shows the
standard attachment chip. Copies of pictures already sent in chat remain
subject to ordinary chat media retention.

## Unsent notes on this computer

Closing a note or reply keeps the saved draft. **Drafts** lists unsent notes
across versions and opens the version where you left each one. **Remove draft**
asks you to confirm before discarding it. If a save fails, copy the text
before quitting. The latest edits may exist only in that window. Follow the
message on the draft and choose **Retry save**. **Review & send** becomes
available once the draft has been saved. If an agent’s name changes, pick the new
name from the mention list. Untick **Assign to Dispatcher** if unavailable.

**Not sent yet** means the note is saved locally. Choose **Review & send**
on a comment or reply to check its recipients and message. Only **Confirm & Send**
sends it. The host checks the draft revision, recipients and original spot again. If it cannot verify a picture, the review
explains the omission.

The draft is removed once every recipient's agent confirms it got the message.
Handing the message over, or queueing it, is not enough:

| Draft says | Meaning |
|---|---|
| **Waiting for confirmation** | Sent or queued. You can't edit it or send it again yet. Removing the draft doesn't cancel the message. |
| **Not confirmed** | It may have arrived. Check the agent's chat, then choose **It arrived** to remove the draft or **Send again**. A late confirmation still removes it while Clubhouse follows the message. |
| **Edited, not sent** | An earlier version may have arrived, or did, but not this text. **It arrived** isn't offered, so new text is never removed as if it had been sent. |
| **Not sent** | The message never went out, for example because it was dropped from the queue. Choose **Send again**. |
| **Not sent to everyone** | Some recipients didn't get it. **Send again** leaves out those who confirmed it. If others may have it, the draft names who didn't, and **It arrived** isn't offered. |

**Send again** opens the same review and keeps the comment or reply already in
the thread, updating its text if you edited it. It leaves out recipients who
confirmed the same words. An agent that got an unconfirmed message can get it
twice. Restarting Clubhouse turns a waiting draft into **Not confirmed**, but
remembers who confirmed which words and who didn't get them. Clubhouse never resends a draft automatically. A new
comment's pin also shows when its send isn't settled.

If you remove a waiting draft and its message is then dropped, the comment stays
in the thread, because it is the only copy left.

A provider taking a message is not confirmation. Each one confirms like this:

| Agent | Confirms when |
|---|---|
| Codex chat | It shows the message in its conversation with the id Clubhouse gave it. This covers new turns and messages sent during a turn. |
| Copilot chat | Its `user.message` event carries the id of that send. |
| Claude chat | Its reply lists the message among the ones it read. |
| ACP chat | It answers the prompt with `end_turn`, `max_tokens` or `max_turn_requests`. Cancelled, refused, failed, missing or unknown results don't count. |
| Claude, Codex or Copilot in a terminal | The CLI's own session record shows that a turn took exactly that message. A message still queued in the CLI doesn't count. The turn can still fail afterwards, for example at a usage limit. |

A version that doesn't report ids stays **Not confirmed**. A message still queued
when a turn ends keeps waiting. It becomes **Not confirmed** if no turn follows
within a minute.

In a terminal, a comment also becomes **Not confirmed** if the agent hasn't taken it
after a minute and isn't known to be working, for example because the CLI is asking
whether to trust the folder. The draft is still removed if the agent takes it later,
unless Clubhouse has stopped following it.
Some terminal sends can never be confirmed:

- Antigravity. Clubhouse doesn't read which messages it took.
- Codex or Copilot, if another agent of the same provider has been in the same folder
  since the comment was sent, even briefly or through a link. Their records name the
  folder, not the agent. An agent whose folder can't be identified, for example on a drive
  that doesn't answer, could be in any folder. A comment to any other terminal agent of its
  provider that was sent before it ended, and isn't confirmed before it starts, stays
  **Not confirmed**, even after it ends. Clubhouse stops following such a comment, so
  only **It arrived** or a new send clears it.
- Codex, in a resumed conversation that started before its 500 newest ones. Clubhouse
  looks no further back.
- Claude, with **Hook server** turned off in Settings. Its hooks tell Clubhouse which
  session is the agent's.

At most 64 terminal messages are followed at once, across all agents. When there are
more, the oldest becomes **Not confirmed** and is no longer followed. Clubhouse reads the records of
an unconfirmed message again at least every 30 seconds until that terminal ends.
The check relies on how each CLI writes its records, which can change with its version.

The desktop stores up to 256 drafts per artifact in a local file of up to
2 MiB. Each note allows 2,000 UTF-16 code units, 8,192 UTF-8 bytes and
16 picked mentions. No draft API is available to the page, agents, mobile
clients or paired computers. There is no draft plugin API. Draft files are ordinary app data. Programs
running as your operating-system user may be able to read them.

**Clear** removes data, comments and drafts for all versions and keeps
the snapshots. It also removes verified temporary draft files left by an
interrupted save. Deleting snapshots also clears this data. Reopening after
a clear or deletion starts a fresh draft list.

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
These desktop operations exclude phones, consent, confirmation and Clear.
Older peers return explicit unavailable/update errors.

The proxy is a host-side building block for the Part 2 viewing surface. It holds
transport credentials outside the guest and accepts a live viewing-document/link
fence. It does not silently refresh admissions or replay uncertain writes.

## Mobile Annex wire v1

The phone discovers `agentArtifacts` in `GET /api/v1/mobile/capabilities`.
All four routes under `/api/v1/mobile/agent-artifacts` require the original
pinned Annex pairing. The desktop admission and chunk protocol above and
the separate received-file inbox keep their existing routes.

| Method and suffix | Result |
| --- | --- |
| GET collection | Published artifacts newest first, optionally filtered by `agentId` and `projectId` |
| GET `/{artifactId}/versions/{version}/manifest` | Sealed entry names, sizes, SHA-256 digests, MIME types and current data revision and Clear generation |
| GET `/{artifactId}/versions/{version}/files/{path}` | Verified bytes with offline CSP. Optional `digest` pins the **manifest** digest (409 on mismatch). The ETag identifies the **entry** digest. |
| POST `/{artifactId}/data` | A single `operation` in up to 512 KiB of UTF-8 JSON. Reads use `get` or `list`. Writes use `set` or `delete` and require the matching mobile control principal. |

The mobile viewer should treat all published bytes and saved values as
untrusted. Keep the authenticated transport outside the document. Load only
the selected manifest's resources. SVG stays outside the v1 resource allowlist
because the snapshot and sandbox profiles both reject scriptable SVG documents.

The live `agent-artifact:changed` frame carries the latest version summary,
`dataRevision`, `clearGeneration` and the action (`published`, `data`, `cleared`
or `deleted`). It carries no keys or values. Refresh the listing on reconnect.
Deleting snapshots clears data first. The subsequent deletion event names the
last published version so the viewer can retire it.

## Acceptance status

Unit tests cover confinement, streamed/disk/file caps, mid-copy
mutation, per-key watermarks and tombstones, atomic quota failures, Clear,
limiting, delta backpressure, one-shot authorization, untrusted framing, native
Windows read boundaries and Annex chunk/generation behavior. Mobile tests
use temporary sealed files, loopback TLS with fixture identities and test sockets.
Independent review of the final commit, Electron 45.6.1 sandbox/responsiveness proof,
platform native/runtime tests and actual paired direct/reverse proof remain
required orchestrator gates. Injected transport unit tests do not claim live
paired acceptance.
