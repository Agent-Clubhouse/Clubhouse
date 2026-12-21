# Remote agent observation over Annex

Part 1 (#6046) added sanitized identity invalidations and a 250 ms coalesced
read refresh. Part 2 (#5486) adds a complete push contract alongside that path.
Snapshot protocol version 2 and the existing legacy frames remain supported.

## Capability boundary

An accepted snapshot for an authorized paired desktop controller/member may contain:

```ts
agentObservation: {
  version: 1,
  lastSeq: number, // observation baseline, including the initial snapshot
  states: Record<durableAgentId, {
    running: boolean;
    runtime: 'chat' | 'pty' | 'headless' | null;
    turnState: 'idle' | 'running' | 'starting' | 'waiting_permission'
      | 'waiting_input' | 'error' | 'unknown';
    pendingQuestions: PendingQuestionSummary[];
    pendingPermissions: PendingPermissionSummary[];
    sleepReason?: 'idle' | 'user' | 'agent' | 'crashed' | 'exited' | null;
    exitCode?: number | null;
  }>;
}
```

Presence of **version 1 plus complete state for every cataloged durable agent**
is the additive producer promise. The signal is independent of application
version, snapshot-version ranges, control hello features and the older
`agentRunStateVersion`. Missing fields are unknown, never implicit empty queues.
A registered runtime without its nonce/read witness cannot advertise this contract.
The field is also omitted if including it would exceed the snapshot frame budget;
legacy catalog delivery remains available and the receiver retains polling.

Following that snapshot, `agent:observation` frames carry `{ agentId, state }`
using the same state schema. Only non-negative safe-integer frame sequences
strictly newer than a valid observation baseline are accepted. Missing or invalid
sequences cannot erase the cursor or enter the observation feed. A separate
additive frame keeps enriched summaries
under their own captured audience; it does not widen the audiences of existing
hook, approval, quick-agent or status frames. Older clients ignore the new field
and frame and keep their existing status/read behavior. Older servers omit the
field and continue to work with current clients. Phones, mobile session peers,
bearer sockets and unknown device kinds never receive the observation field or
companion frames. Their snapshots and replay cursors retain the mobile contract;
with no eligible desktop audience, observation-only store reads and replay-gap
allocation are skipped. Device kind comes from trusted pairing metadata, never
query parameters or telemetry hints.

Scribe requires a fresh main-process snapshot receipt for the current owned,
pinned stream, the complete schema and a connected, unpaused peer. It applies
these states directly, with no periodic 30-second status timer or status reads
for that peer. Its existing turn/waiting normalizer is shared with the poll path. Annex-client
retains each accepted observation for already-cataloged identities, so a later
observer and a restored fallback see the latest accepted lifecycle state.
Observation revisions after live snapshot assembly count as snapshot races even
though replay carries only a gap; accepted observation sequence numbers prevent an older snapshot from
overwriting that newer state. The observation baseline cursor also prevents
held/redundant older observations from replaying over the initial sampled state.
When another peer needs fallback, the shared poll timer skips complete peers.
Adding registrations while active seeds only newly covered catalog identities
from the accepted safe cache, without a new snapshot, lifecycle bursts or reads.

A missing/invalid snapshot contract or malformed advertised state restores the
full bounded, fair 30-second read cycle and the Part 1 invalidation refresh.
Every actual stream retirement, including reverse end and authorization loss,
publishes a connection invalidation. Connection/admission changes invalidate
push completeness; cached snapshots do
not re-admit a current peer. Reconnect requires a newly accepted snapshot and
baselines without synthetic lifecycle bursts. Catalog removal prevents later
frames from recreating an observation target. Legacy peer connection behavior
and polling remain unchanged.

## Producer coverage

| State | Producer and observation behavior |
| --- | --- |
| running / awake / asleep | Registry, display lifecycle, durable spawn/exit, and initial/refreshed snapshots. Running follows the registry used by `get_status`; sleeping summaries include bounded sleep reason/exit code. |
| runtime | Registry runtime, never inferred from hook content or detailed status. |
| chat turnState | Session and turn transitions trigger observations independently of legacy detailed-status dedup. |
| pending questions / permissions | Question/request/resolution events trigger observations even when state and detailed status stay identical. Waiting chat summaries use the same pending-interaction folding and bounded secret scrubbers as read tools. |
| PTY turnState | `PtyAgentRuntime.onStateChange` observes every source read by `getTurnState`: hook changes, terminal prompts, permission queue and exit. A one-shot hook-expiry deadline covers the lazy working-to-unknown transition. No status polling is introduced. Unknown stays unknown in observation state; the coarse runtime callback still maps it to idle. |
| PTY/headless pending summaries | Empty arrays match the read tools, which read pending transcripts only for chat runtimes. No question or approval text is inferred from raw hooks or terminal bytes. |
| identity / metadata / existence | Snapshot catalog remains authoritative for project/parent/name/model/provider/effort/context/routing, creation, deletion and disposal. Quick agents cannot become durable observation targets. |

Async summary reads are single-flight per runtime, bounded to five seconds, and
ordered by observation revision. Every later capture obtains a fresh
read after an earlier read completes; audiences and pending-card revisions cannot
reuse an earlier summary.
Later state changes retire older reads before publication. Failed completeness
requests a new snapshot, which withholds the capability if summaries remain
unavailable, restoring the receiver's fallback. A timed-out disk read remains
single-flight until it completes, preventing accumulating disk operations.

## Authority and sanitization

Each enriched publication captures a `LiveAudience` before any transcript await.
It rechecks pairing incarnation, control authority, exact socket/connection,
server generation and command epoch, project registry generation, durable
identity/disposal, registration and nonce, runtime/session/native/display ids,
and PTY process identity. Installation publications retain and intersect the
original `captureInstallationChat` audience and its installation freshness check.
Chat summaries obtain a trusted `captureObservationWitness()` directly from the
runtime, binding the private live driver session, generation and installation
ownership callback. This works when Annex starts after the runtime. Missing or
stale witnesses withhold completeness; they never imply ordinary/fresh ownership.
Revoked, replaced, retired and newly connected viewers cannot inherit an older
read. Every eligible desktop socket's snapshot is encoded against its own captured lease,
including reverse virtual sockets; no enriched state is shared between viewers.

Enriched frames use only a replay gap in the shared buffer. The observation
feed copies an allowlisted, bounded summary schema and deeply freezes it. It
never forwards raw hooks, toolInput, request/option ids, answer controls, token
payloads, arbitrary transport fields or unsanitized text. Snapshot receipt and
stream ownership checks remain in annex-client before feed publication.

## Acceptance evidence and deferred gates

Deterministic test definitions cover current versus legacy event parity for
chat/PTY awake/asleep/turn/waiting transitions, zero periodic current-peer status
requests across time advances, the older-peer 30-second poll, changed pending
cards, disconnect/reconnect, lost admission and audience/catalog removal, frozen
sanitization, PTY subscriptions and expiry, per-socket snapshots, and asynchronous
revocation/identity/installation fences. The two-desktop mixed-version harness
also checks a nonce-less older-shaped producer cannot claim complete coverage
while the existing v2 status read remains usable. Stacked review regressions cover
Annex starting after a pending installation question, ownership lost mid-read,
new target registration without a snapshot, invalid sequence/cursor rejection,
reverse end/auth-loss followed by a fresh lifecycle baseline, and desktop-only
observation isolation from phone/bearer snapshots and replay cursors. Pause
withdraws the stream admission flag as well as its receipt; resume alone cannot
restore observation without a fresh snapshot.

Test execution, compiler/typecheck, lint, build/Electron/Playwright, hosted CI,
independent review of the stacked fixes and live paired-platform acceptance are
deferred by the Part 2 assignment. Test definitions and static source checks do not establish
those gates as passed.
