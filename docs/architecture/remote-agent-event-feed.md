# Remote agent observation: poll versus Annex pushes

Baseline: 51477a12401a6533a495db8826a00751cc6d2f6b. This comparison precedes implementation.

| Observer input | Existing current-peer push | Older-peer behavior / fallback |
| --- | --- | --- |
| running | snapshot durable `status`; agent:status `status`; agent:woken only agentId/source; agent:completed is quick-agent completion | Missing status requires read fallback; wake alone is not complete state |
| runtime (chat/pty/headless) | Absent from these five event schemas; get_status reads registry runtime | Poll required; execution mode cannot be inferred from a hook or detailed status |
| turnState (idle/running/starting/waiting_permission/waiting_input/error/unknown) | hook:event carries event and derived detailedStatus; agent:status carries detailedStatus on chat transitions, but detailed states are not runtime turn states | Poll required for exact runtime state; older status messages can contain only agentId/status |
| pendingQuestions (first bounded summary, prompts/options/routing/truncation) | Absent; permission:request is not a question summary | Poll required; never synthesize empty pending state from absence |
| pendingPermissions (first bounded summary, title/toolName/description/reason/detail/truncation) | permission:request carries requestId, optional chatRequestId, agentId, toolName, raw toolInput, message, timeout/deadline/remainingMs; snapshot carries pending approval queue, not the read-tool summary | Poll required; raw approval input must not enter the main-process observation feed |
| agentId, parentAgentId, projectId, name | snapshot durable rows; agent:completed quick payload also includes projectId/parentAgentId; hooks/status/wake/permission generally only identify agent | Retain snapshot catalog; never add quick agents to Scribe durable observation |
| status, lastSleep.reason/exitCode | snapshot rows; durable sleeping agent:status lacks lastSleep; agent:completed exitCode describes quick agents | Snapshot remains lifecycle authority and retains exact sleep metadata |
| detailedStatus.state/message | snapshot rows; hook:event includes derived detailedStatus; current chat agent:status includes it | Optional on older frames; snapshot/poll behavior retained |
| orchestrator, model, effort, contextWindow, routing.mode/reason | snapshot durable rows; absent from these events | Snapshot remains metadata authority; canonicalModelId and token counts remain null as before |
| existence/disposal | snapshot catalog, filtering disposedAt; none of the five events is a complete catalog | Snapshot diff remains creation/deletion authority |
| connection / offline / reconnect | main-process connection lifecycle, accepted snapshots; cached snapshot survives disconnect | Do not treat cached data as a new live observation; reset observed push completeness on connection changes and require a new accepted observation |

Neither peer version nor receipt of an arbitrary hook establishes complete pushed
observation support. Poll suppression requires an explicit complete schema with
all five parsed status fields and a producer covering their subsequent changes.
A single complete sample alone does not prove that later pending-summary changes
are published. Any missing field must restore polling. Existing snapshot admission,
stream identity, session and installation read-authority fences remain mandatory.

Additive producer enrichment is authorized by the orchestrator, but acceptance
requires preserving installation-scoped audiences when reading pending chat
transcripts, ordering asynchronous summaries against later state changes, and
covering question/permission changes even if the detailed-status dedup key stays
unchanged. Hosted CI and independent exact-head review remain required.

## Part 1 delivery and deferred Part 2

Part 1 intentionally publishes sanitized identity-only invalidations, not raw
approval input, hook content, or credentials. Scribe coalesces eligible running
durable-agent invalidations for 250 ms and uses its existing bounded read cycle
to deliver exact turn/waiting summaries sooner. Snapshots remain authoritative
for awake/asleep/create/delete and metadata. Existing periodic polling remains
active for every peer. Quick-agent frames cannot add durable observation targets.
Unsubscribing cancels a pending coalesced refresh as well as the subscription.
Offline peers are excluded by the existing connected-peer filter.

In particular, `PtyRuntime.getTurnState()` reads terminalPromptState,
permissionQueue and hookTurnState, whereas `PtyRuntime.onStateChange()` emits
only process exit. Enrichment must cover changes in all those sources before
advertising complete observation. `pushChatStatus` deduplicates by detailed
state/message/toolName, so changes to pending summaries alone need their own
publication. `captureInstallationChat` captures a LiveAudience bound to pairing,
control authority, socket connection, runtime, nonce, project registry generation,
agent identity, session/native/display ids and installation freshness; async
transcript reads must preserve and recheck those fences before publication.

Part 2: producer enrichment and complete-change coverage, deterministic zero-poll
cutover proof, hosted CI and independent exact-head review. Part 1 makes no
zero-poll or complete-push-capability claim.
