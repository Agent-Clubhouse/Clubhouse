# Mobile control v1 (additive Annex contract)

Implemented on codex/mobile-control-v1, desktop base eecbe20bf.

Existing Annex protocolVersion stays 2. Existing routes and WebSocket frames stay unchanged.
Discovery remains `_clubhouse-annex._tcp` with main TLS port and pairingPort TXT. Manual LAN / Tailscale host entry uses the same HTTPS/WSS protocol. No gateway is deployed.

## Field names

Some contract fields keep names older than the words the 1.0 app uses. These names won't change. A new alias would need its own capability gate, so older phones keep working.

- `orchestrator` (and `orchestrators` in create options and settings): the CLI (provider) an agent runs on, shown as Runs on. In prose about helpers, "the orchestrator" is the agent that started them.
- `mission`: the first prompt or task an agent was started with, also as a message `source`.
- `freeAgentMode`: the legacy access flag, kept beside `access`, which holds the saved level. See [Access](#access).
- `durable` and `quick`: agent kinds.
- `satellite` and `controller`: peer roles. The app says this computer and other computers.
- `runtime`: the View row, `chat` (Chat) or `terminal` (Terminal).
- `detailedStatus.state` `idle`: Idle. `needs_permission` is Needs you.
- `dispose` (a helper request's `kind`, `canDispose`, `helper_dispose_failed`): Delete.
- `persona`, `personas` and `clubhouseMode`: retired (#2901). They stay for phones that read them. A value is refused, and they read as null or empty.

## Trust and pairing

Mobile MUST pin SHA-256 of the server leaf certificate DER (uppercase colon-separated hex) after the user compares it with desktop Settings > Annex Network > This computer > TLS certificate fingerprint. Discovery and unauthenticated identity responses are hints, never trust roots. Never accept arbitrary TLS certificates or send a PIN over HTTP.

Pairing is only `POST https://host:mainPort/pair` with `{pin, publicKey, alias, icon, color}`. `publicKey` is base64 Ed25519 SPKI DER. Optional `pairingMode:"session"` stores peer trust only in memory until server stop/disconnect; no peer record is persisted. `pairingMode:"persistent"` (default) uses the existing peer store. The response echoes pairingMode. Integration must explicitly use session mode; a product UI must label it accurately and obtain user consent before persistent enrollment. Present a self-signed RSA client certificate whose CN is the lowercase colon-separated **first 16 bytes of SHA-256** of that publicKey (existing desktop identity format; 32 hex characters, not the full TLS pin); without one that matches, pairing is 400 `client_certificate_required`. Desktop pins the *actual presented certificate* (its SHA-256) to this peer. Response fields: `token, tlsCertificateFingerprint, mobileProtocolVersion:1, pairingMode, publicKey, alias, icon, color, fingerprint`; `token` is kept for older clients and authenticates nothing. No live pairing is performed as part of code implementation.

The PIN pairs one identity, then desktop replaces it; it also expires after 10 minutes. Refusals carry `{error, message}`, and `message` is a sentence to show: 409 `invalid_pin` (wrong PIN), 410 `pin_expired` (expired or replaced), 410 `pin_used` (already used by another identity), 409 `removed_from_network` (only with `network: 1`: that desktop was removed from its network and takes no new members until the person there leaves it or it's paired again; the PIN isn't used up). The same identity and certificate retrying a used PIN while it would still have been live gets 200 with the same response, so a lost reply can be retried. 429 `rate_limited`/`pairing_locked` are unchanged per address. Each attempt counts as it starts. After 10 wrong PINs in all, from any address, pairing is paused for every device: 429 `pairing_locked` with a `message`, until someone allows pairing again in desktop Settings (or turns Annex off and on). Pairing an identity that already has a pinned certificate with a different certificate is 409 `peer_already_paired`, unless the body has `certBinding`: base64 of the identity key's Ed25519 signature over `"annex-cert-binding/v1" || SHA-256(certificate DER)`. On the plain HTTP pairing port, `POST /pair` is 410 `update_required` and pairs nothing; if it carried the current PIN, that PIN is replaced. That port only answers `GET /api/v1/identity`, a discovery hint.

Every REST route and the `/ws` upgrade on the main port require a paired controller's pinned client certificate, and nothing else authenticates (an `Authorization` header or `?token=` is ignored). Refusals are JSON `{error, message}`, with the same status and body on a WebSocket upgrade: 401 `unauthorized` (no client certificate; `/api/v1/mobile/*` routes keep their 403 `client_certificate_required` for that case), 401 `peer_not_paired` (not paired, removed, or a certificate other than the pinned one), 401 `needs_pairing` (an older pairing with no pinned certificate: pair again), 403 `peer_role_not_allowed`. When a pairing is removed, its open WebSockets close with code 4401, reason `peer_not_paired`, and are cut shortly after; nothing more sent on them is acted on; treat both 401s as "pair again", not as a reason to retry. If desktop can't start TLS, the main port answers 503 `tls_unavailable` to everything and serves nothing over plain HTTP.

## Capability negotiation

Authenticated `GET /api/v1/mobile/capabilities` returns:

```json
{"version":1,"epoch":"uuid","controlAuth":"mtls-pinned-client","controlAvailable":true,"commands":["chat.send","chat.interrupt","chat.permission","chat.question","chat.queue.remove","agent.start","agent.stop","agent.restart","dispatcher.restart","agent.spawn","agent.create","agent.update","project.setPinned","project.setInactive","helper.approve","helper.decline","chat.setModel","chat.setLevel","quick.dismiss","quick.clear","dispatcher.setEnabled","helperRouting.update","agent.providerPreview","agent.providerChange","grant.answer","dispatcher.update","dispatcher.setModels","dispatcher.clearChat","dispatcher.forgetEverything","app.update.check","app.update.request","app.update.cancel","handoff.offer","handoff.respond","handoff.cancel","group.create","agent.artifactPresentation.dismiss"],"pairing":{"sessionRevokePath":"/api/v1/mobile/pairing"},"attachments":{"version":1,"imageTypes":["image/png","image/jpeg","image/gif","image/webp"],"maxImageBytes":26214400,"maxCount":10},"events":{"transport":"annex-websocket","replayRequest":"mobile:replay","queueState":"queue_state"},"managedCreate":{"version":1},"createOptions":{"version":1,"path":"/api/v1/mobile/projects/{projectId}/create-options"},"agentSettings":{"version":1,"path":"/api/v1/mobile/agents/{agentId}/settings"},"contextWindow":{"version":1},"helperRequests":{"version":1,"snapshotField":"helperRequests","commands":["helper.approve","helper.decline"]},"chatControls":{"version":1},"slashCommands":{"version":1,"snapshotField":"slashCommands","event":"commands_available","maxCommands":200},"permissions":{"version":1,"persistentApprovals":true,"freeAgentMode":true},"access":{"version":1},"orchestration":{"version":1},"idempotency":{"scope":"peer-and-epoch","maxEntries":2048,"ttlMs":3600000},"projectState":{"version":1},"linkedProjectState":{"version":1},"finishedQuickAgents":{"version":1},"terminal":{"version":1,"projectShell":true,"agentShell":true,"agentAttach":true,"maxShellsPerConnection":8,"maxInputLength":65536},"dispatcher":{"version":1,"enabled":true,"flagOn":true,"newLayout":true,"projectId":"__dispatcher__","snapshotField":"dispatcher","event":"dispatcher:changed","commands":["dispatcher.setEnabled","dispatcher.update","dispatcher.setModels","dispatcher.clearChat","dispatcher.forgetEverything"],"settings":{"version":1,"path":"/api/v1/mobile/dispatcher/settings"}},"conditionalGet":{"version":1,"routes":["/api/v1/mobile/capabilities","/api/v1/mobile/network","/api/v1/projects","/api/v1/projects/{projectId}/agents","/api/v1/mobile/projects/imports","/api/v1/mobile/dispatcher/settings","/api/v1/mobile/helper-routing","/api/v1/mobile/agents/{agentId}/settings"]},"compression":{"version":1,"http":["gzip","br"],"ws":["permessage-deflate"]}}
```

A 404 means unsupported: do not send mobile commands. Gate durable-agent creation on `commands` including `agent.create` and `createOptions.version >= 1`, settings on `agent.update` and `agentSettings.version >= 1`, helper requests on `helperRequests.version >= 1`, and Clubhouse permission requests on `grantRequests.version >= 1` ([Grant requests](#grant-requests)); older desktops offer quick agents (`agent.spawn`) only. Gate project pins and inactive marks on `projectState.version >= 1` (`projectState:{version:1}`); without it, keep them on the phone. See [Project state](#project-state). Pins and marks of linked projects are shared by every copy when `linkedProjectState.version >= 1` ([Linked project state](#linked-project-state)). Gate the finished quick agents list ("Finished, waiting on you") on `finishedQuickAgents.version >= 1`; without it, keep the phone's own list of quick agents it saw exit. See [Finished quick agents](#finished-quick-agents). Gate the composer's model, effort and level controls on `chat.setModel` / `chat.setLevel` and `chatControls.version >= 1` ([Chat controls](#chat-controls)). Gate terminals on `terminal.version >= 1` ([Terminals](#terminals)). Gate the composer's `/` menu on `slashCommands.version >= 1` ([Slash commands](#slash-commands)). Gate an agent's orchestration policy on `orchestration.version >= 1` ([Orchestration](#orchestration)). Gate managed creation on `managedCreate.version >= 1` ([Managed creation](#managed-creation-3538)); without it, hide managed rows and use plain creation. Gate saved Access on `access.version >= 1` ([Access](#access)). Gate the Dispatcher on `dispatcher.version >= 1` ([Dispatcher](#dispatcher)). A new epoch invalidates command retries and replay cursors. A paired phone is a full controller, so it may open a shell on the desktop; there are still no arbitrary filesystem paths (a shell's directory comes from a registered project or agent), credentials, or gateway provisioning commands.

### Slow connections

**Conditional GET** (`conditionalGet.version >= 1`): each route in `conditionalGet.routes` answers 200 with a weak `ETag` and `Cache-Control: private, no-cache`. Keep the body with its `ETag`, by computer, and send it back as `If-None-Match`. A 304 has no body and means what you kept is current. Access is checked before the version is: a phone that lost it gets the usual 401 or 403, with no `ETag` and never a 304, and should forget what it kept.

- `If-None-Match: *` is ignored.
- Helper routing's version leaves out `serverTime` and any quota countdown over a minute away, so after a 304 keep counting from the answer you have.
- An agent's settings that offer a one-use `executionPolicy.expectedState` or `mcpIsolation.expectedState` are always a whole 200 with `Cache-Control: no-store`, no `ETag` and no compression, whatever the request sends. Don't keep them.

**Compression** (`compression.version >= 1`): send `Accept-Encoding: br, gzip`, as most HTTP clients do by themselves. JSON answers of 1024 bytes or more on the larger reads (these routes, chat, transcripts, canvases, files and group projects) come with `Content-Encoding`. WebSocket messages of that size are compressed when the client offers `permessage-deflate`. Frame limits are for the message before compression.

**Kept connections:** an idle HTTPS connection stays open for 90 seconds. Anything received on `/ws` counts as a sign of life, not only a pong.

## Commands

`POST /api/v1/mobile/commands` JSON base `{version:1, commandId:"UUID-or-other-unique-id", epoch:"capabilities epoch", type:"..."}`. Commands reject unknown fields. Retry identical JSON with the same commandId; never assign a new ID after a lost reply. IDs are scoped to paired client identity and epoch. Reusing an ID for different content returns conflict. Receipts are retained for one hour, bounded at 512 entries per paired device and 2048 entries total; capacity rejects new commands instead of evicting valid receipts. After expiry or host restart the result can be uncertain: reconcile state, do not blindly retry.

<!-- mobile-commands:start -->
- `chat.send`: `{agentId, sessionId, text, delivery?, attachmentIds?}`; delivery `auto|prompt|steer|queued` (default auto). `attachmentIds` (1–10 distinct ids from the upload route below) sends images; `text` may then be `""` for an image-only message. See [Image attachments](#image-attachments).
- `chat.queue.remove`: `{agentId, sessionId, messageIds:["id"]}`; removes only messages still held in the runtime queue, returns `{removed:["id"]}`. A native-provider queue may return no removed IDs.
- `chat.interrupt`: `{agentId, sessionId}`; cancels the turn and keeps the session.
- `chat.permission`: `{agentId, sessionId, requestId, optionId, reviewedDigest?, extras?}`; exact pending option required. `reviewedDigest` approves a request sent only as a preview, after fetching it whole (see "Large permission requests"). Any offered option, persistent ones (`allow_session`, `allow_always`, `reject_always`) included, is answered as the desktop's approval dock answers it, when capabilities have `permissions.persistentApprovals`. Older desktops refuse persistent options with 403 `persistent_approval_not_supported`.
- `chat.question`: `{agentId, sessionId, requestId, answers}`; question-ID to string/string-array map. Send each key exactly as the question's `id`, with no trimming or normalizing: a Claude question's `id` is its full text. Up to 100 keys, each key and answer string 1 to 65536 UTF-16 code units (an emoji is two), and up to 100 strings in an array. Older desktops refuse a key over 256 with 400 `invalid_command`.

  The whole request also has to fit the route's 1 MiB (1048576 bytes) limit, measured as UTF-8 JSON. Over it, the desktop [refuses it with 413 `too_large`](#oversized-commands). One key at the limit always fits, but a request can only hold so many: 15 of ASCII text, 7 of emoji, 5 of three-byte text such as CJK, or 2 when every character is escaped as `\uXXXX`. Answers count toward the same limit.
- `chat.setModel`: `{agentId, sessionId, model?, effort?}`; the composer's model and effort pills. See [Chat controls](#chat-controls).
- `chat.setLevel`: `{agentId, sessionId, level}`; the composer's permission level menu. See [Chat controls](#chat-controls).
- `agent.start`: `{agentId, message?, resume?, expectedProvider?, expectedSessionId?, contractVersion?, expectedState?, expectedNextWake?}`; wake durable agent using desktop's configured runtime and permissions. Optional provider/session preconditions and `contractVersion: 2` (`expectedProvider`, `expectedState`, `expectedNextWake`) are described in [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract) and `docs/provider-control-v2.md`.
- `agent.stop`: `{agentId, waitForStopped?}`; stops agent process, including a start in progress. `waitForStopped: true` waits for process exit and settled session capture; see [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract).
- `agent.restart`: `{agentId, fresh?, whenTurnEnds?}`; stop a running Clubhouse-managed agent and start it again on its current setup. Resumes the same conversation unless `fresh: true` or the CLI changed; `whenTurnEnds: true` waits for the current turn first.
- `dispatcher.restart`: `{scope}`; start the Dispatcher's controller conversation (`scope: "work"`) or both conversations (`scope: "both"`) fresh, keeping memory, agents, connections, Actions and settings.
- `agent.providerPreview`: `{agentId, provider, contractVersion?, model?, effort?}`; preview switching a durable agent's provider (and optional `contractVersion: 2` `model`/`effort` selection) and obtain an `expectedState` precondition token without mutating config. See [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract) and `docs/provider-control-v2.md`.
- `agent.providerChange`: `{agentId, provider, expectedState, contractVersion?, model?, effort?}`; apply a previewed provider change while the agent is stopped, without stopping or starting it. See [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract) and `docs/provider-control-v2.md`.
- `agent.spawn`: `{projectId, prompt, model?, orchestrator?, contractVersion?, access?, parentAgentId?}`; quick agent under a registered project (`access` and `parentAgentId` require `contractVersion: 2`). Effective access resolves from `access`, else the parent agent's quick-agent access setting when `parentAgentId` sets one, else the host's Default access; it is always `"ask"` for a CLI without permission support.
- `agent.create`: `{projectId, name, color, managed?, templateId?, blank?, contextWindow?, orchestrator?, model?, persona? (a value is refused), freeAgentMode?, access?, useWorktree?, mcpIds?, branchName?, branchFrom?, folderName?, orchestration?}`; durable agent, as the desktop New agent page makes one. See [Durable agents](#durable-agents).
- `agent.update`: `{agentId, name?, color?, emoji?, orchestrator?, model?, runtime?, persona? (a value is refused, `null` is a no-op), clubhouseMode? (refused), freeAgentMode?, access?, idleSleep?, isolateMcps?, contextWindow?, orchestration?, sandbox?, approvalPolicy?, expectedState?}`; at least one setting. Include `expectedState` when setting `sandbox`, setting `approvalPolicy`, or sending `isolateMcps: false`. See [Durable agents](#durable-agents).
- `group.create`: `{name, scope, membership?}`; create a managed group project on the paired desktop. Returns HTTP 202 `pending`; read the outcome from `GET /api/v1/mobile/command-receipt`. See `docs/phone-group-create.md`.
- `project.setPinned`: `{projectId, pinned}`; pin or unpin a project in the desktop sidebar. See [Project state](#project-state).
- `project.setInactive`: `{projectId, inactive}`; mark a project inactive (idle until marked active) or active. See [Project state](#project-state).
- `quick.dismiss`: `{projectId, agentId}`; dismiss one finished quick agent. See [Finished quick agents](#finished-quick-agents).
- `quick.clear`: `{projectId}`; dismiss all of a project's finished quick agents. See [Finished quick agents](#finished-quick-agents).
- `helperRouting.update`: `{revision, scope, projectId?, cells?, reset?, auto?, copilotAuto?, autoBudgetPolicy?}`; change or reset helper routing presets and auto-routing settings. See [Helper presets](#helper-presets).
- `dispatcher.setEnabled`: `{enabled}`; turn the app-wide Dispatcher on or off, as Settings > Dispatcher does. See [Dispatcher](#dispatcher).
- `dispatcher.update`: `{behavior?, name?, color?, emoji?, personality?}`; at least one. Settings > Dispatcher's Behavior, name, look and personality. See [Dispatcher settings](#dispatcher-settings).
- `dispatcher.setModels`: `{byHand}` or `{role, provider?, model?, effort?, contextWindow?}`; Choose models yourself. See [Dispatcher settings](#dispatcher-settings).
- `dispatcher.clearChat`: `{expectedState}`; start its conversation over, confirmed. See [Dispatcher settings](#dispatcher-settings).
- `dispatcher.forgetEverything`: `{expectedState}`; clear its memory, confirmed separately. See [Dispatcher settings](#dispatcher-settings).
- `helper.approve`: `{requestId, force?, followUp?}`; approve a helper start or dispose an orchestrator asked the user to decide. `force:true` is the desktop's "Dispose anyway"; `followUp` (`"recheck"|"sleep"`) selects a post-approval follow-up where offered. See [Helper requests](#helper-requests) and [Complete review and helper follow-ups](#complete-review-and-helper-follow-ups-3990).
- `helper.decline`: `{requestId}`; decline it. The orchestrator is told, as from the desktop.
- `grant.answer`: `{requestId, answer, updateMode?, reviewedDigest?}`; answer a Clubhouse permission request (an Ask-first call or a `request_grant` ask) as Needs you does, from any device that controls this computer. `answer` is `allow_once`, `allow_lasting` or `decline`. An update's `allow_once` additionally requires `updateMode:"now"|"when_idle"`, and reviewed requests may require `reviewedDigest`. See [Grant requests](#grant-requests) and [Desktop updates](#desktop-updates).
- `app.update.check`: `{}`; run the desktop manual check and its existing download behavior, without requiring the Dispatcher. See [Desktop updates](#desktop-updates).
- `app.update.request`: `{}`; request human approval of the ready desktop update, without requiring the Dispatcher. Never installs or approves anything. See [Desktop updates](#desktop-updates).
- `app.update.cancel`: `{requestId}`; cancel a pending update approval or an approved idle wait. See [Desktop updates](#desktop-updates).
- `handoff.offer`: `{agentId, to, task, brief, mode, manifest?}`; offer a code/task handoff (`mode: "branch"|"worktree"`) from a host-local agent. See [By-hand code and task handoffs](#by-hand-code-and-task-handoffs-3999-phone-14).
- `handoff.respond`: `{agentId, id, accept, target_agent?, target_project?, reason?}`; accept or decline a handoff offer for a host-local agent. See [By-hand code and task handoffs](#by-hand-code-and-task-handoffs-3999-phone-14).
- `handoff.cancel`: `{agentId, id, reason?}`; cancel a pending handoff offer as its original sender. See [By-hand code and task handoffs](#by-hand-code-and-task-handoffs-3999-phone-14).
- `agent.artifactPresentation.dismiss`: `{agentId, presentationId}`; dismiss an active agent-issued artifact presentation bar across connected phones (idempotent when already dismissed or superseded by a newer presentation).
<!-- mobile-commands:end -->

For `chat.send`, `result` is `{delivery:"prompt"|"steer"|"queued",messageId:"authoritative runtime ID"}`. The matching `user_message.data` additionally echoes `clientCommandId` equal to the request commandId, including queued/steered sends. The event may arrive before the receipt: reconcile by clientCommandId immediately, then by messageId; never guess by text or timestamps. Local/legacy sends omit the optional field.

Receipt on success: `{version:1,commandId,epoch,status:"completed",result:{...}}`. Completion means command dispatch completed, not agent turn completion. Errors: `{version:1,commandId?,epoch,status:"rejected"|"failed",error:{code,message}}`. `message` is the code, or for some refusals (`invalid_name`, `create_refused`, `agent_running`, `voice_call_active`) a sentence the desktop would show; branch on `code` only. HTTP 400 invalid_command/unsupported_version; 403 client_certificate_required; 404 agent_not_found/project_not_found; 409 epoch_mismatch/command_conflict/session_mismatch/wrong_machine (the agent's address names another machine, which `machine` gives; see `docs/annex-network-phone.md`)/not_chat/pending_request_not_found/images_not_supported/attachment_unavailable/voice_call_active, and the [chat controls](#chat-controls) refusals; 413 too_large; 429 command_capacity; 500 command_failed; 504 command_timeout (handler did not settle before its deadline; the receipt stays `failed` and expires after the normal one-hour TTL). A failed command can have partial effects; retain its receipt and reconcile.

## Desktop updates

This is additive to mobile v1 and Annex v2. Gate the entire feature, including the update-specific approval buttons, on `capabilities.appUpdate.version >= 1`. An older desktop has no `appUpdate` capability, snapshot field, commands or events. Older phones can ignore the additions. The existing generic Allow cannot install an update.

The authenticated capabilities response adds exactly:

```json
"appUpdate": {
  "version": 1,
  "snapshotField": "appUpdate",
  "event": "app_update:changed",
  "commands": ["app.update.check", "app.update.request", "app.update.cancel"],
  "approvalCommand": "grant.answer",
  "approvalModeField": "updateMode",
  "modes": ["now", "when_idle"],
  "idleWaitMs": 1800000
}
```

These commands also appear in `capabilities.commands`. `grantRequests` keeps its existing version, answers and events. Its update rows add the optional `update` object below.

### Status and events

Every Annex snapshot adds `appUpdate`:

```json
{
  "state": "ready",
  "currentVersion": "0.43.0",
  "availableVersion": "0.43.1",
  "downloadProgress": 100,
  "reason": null,
  "request": {
    "requestId": "grant_uuid",
    "state": "pending_approval",
    "version": "0.43.1",
    "expiresAt": "2026-11-12T12:00:00.000Z",
    "error": null
  }
}
```

All six top-level fields are always present. `currentVersion` is the running desktop's version, never an installation promise. `availableVersion` is a newer version the updater knows, or `null`. `downloadProgress` is a number from 0 to 100, possibly fractional. `reason` is `null` or a fixed plain sentence explaining unsupported updates or the updater's last failure category. Display it; do not branch on its wording. Updater failures use fixed messages such as "The update could not be downloaded", "The installer could not be prepared", or "Restart failed". `request.error`, updater-related command refusal messages and grant-row details never include raw updater exception text. Full diagnostics stay in local desktop logs only. There are no installer paths, URLs or credentials in this object.

| `state` | Meaning |
|---|---|
| `none` | No newer update is known. This includes before the first successful check or while checking with no known version. It does not claim that a check succeeded. |
| `available` | A newer version is known but not ready. This can be brief before download, or remain after a failed download, with `reason`. |
| `downloading` | The desktop is downloading the artifact; show `downloadProgress`. |
| `ready` | The existing updater is ready to install. macOS/Linux artifacts have been downloaded and verified. Windows Squirrel downloads its package during installation, so readiness/progress 100 there does not promise that package bytes are already on disk. |
| `unsupported` | This installation cannot self-update: for example a development/unpackaged build, disabled updates, integration/main/nightly/nonrelease build, missing Windows updater, or unsupported local installer. `reason` explains. Do not offer Request update. |

`app.update.request` does not trigger a network check or download. The existing desktop updater and Settings control those. Only `ready` can be requested; an installation rechecks readiness, the installer and the reviewed version before stopping agents and again before apply. A missing installer cannot cause a restart-only fallback.

On Windows, immediately before running `Update.exe`, a remote-approved install re-reads the selected channel's actual Squirrel `RELEASES` feed. If its latest version differs from the approved version, the request fails with "A newer update became available; request again." A failed or unreadable feed also refuses installation. The existing desktop banner does not make this extra check. Squirrel still installs from the live feed: a release published in the small gap between that check and installation can replace the reviewed version. It is a Clubhouse release from the same HTTPS update channel, not an exact-version guarantee. The Windows nupkg and its embedded binaries are not currently signed. A pinned local Squirrel feed for remote approvals and signing those packages/binaries remain follow-ups.

`request` is `null` before any request in this app run. Otherwise it is the most recent request, with exactly `requestId`, `state`, `version`, `expiresAt`, and `error`. `version` is the version approved for that request, not the current app version. A fresh request replaces a terminal one; a restart clears it. Requests are not queued or persisted.

| `request.state` | Meaning |
|---|---|
| `pending_approval` | Needs a person's decision. `expiresAt` is the grant request's ISO deadline, 24 hours after creation. |
| `waiting_for_idle` | A person chose Restart when idle. `expiresAt` is the ISO deadline, 30 minutes after approval. Checks all live agents about once a second, including any started later. Never interrupts them. |
| `restarting` | A person chose Restart now, or an approved idle wait reached idle. Cancellation is no longer available. Gate actions, session capture, shutdown and installer work can take time before the socket closes. |
| `failed` | Nothing more will be attempted for this request. `error` is a sentence explaining the failure, such as expired approval, changed update/working agents, idle deadline, stop failure or installer failure. Some already interrupted/stopped agents may remain idle/asleep. |
| `cancelled` | The person declined, or a controlling device cancelled before restart began. Nothing more will be attempted. |

`error` is `null` outside `failed`; failures use fixed plain messages, not exception text. `expiresAt` is `null` for `restarting`, `failed` and `cancelled`. On a successful install the app exits; there is no success/completed request state.

Changes to updater status/progress or request state send the normal replayable WebSocket envelope `{type:"app_update:changed",payload:<the entire appUpdate object>,seq:<global Annex sequence>}` and schedule a snapshot refresh for state/version/reason/request transitions. Progress-only changes use this event without a full snapshot refresh; redundant progress within the same integer percent is suppressed. The updater sends initial progress 0 and completion 100, and transitions are always sent even if progress is unchanged. Replace `appUpdate` from the payload, not a patch. An event or snapshot can arrive before a command receipt. Multiple changes can be coalesced into one snapshot; do not require a snapshot between events or assume every intermediate state will be seen. Use normal snapshot/replay cursor rules. The event and snapshot have the same object shape.

### Checking

`app.update.check` takes no fields beyond `{version:1,commandId,epoch,type:"app.update.check"}` (payload `{}`). Discover it in `capabilities.appUpdate.commands`; capability version 1 is unchanged and older desktops may omit this command. It calls the existing desktop manual check (`checkForUpdates(true)`), including the download the desktop normally performs. It does not require the Dispatcher, matching desktop Check for updates, and creates no grant or installation approval.

The completed receipt's `result` is the entire current `appUpdate` object. On macOS/Linux the receipt can remain pending for the whole download; phones should follow `app_update:changed` for progress while waiting. Retrying with the same `commandId` is safe and returns the original receipt without starting another check. Updater failures appear in its `reason` and in the existing snapshot/event channel. A check while downloading or ready returns that current status without checking or downloading again. This also applies when the updater is ready but its installer is missing: the phone receives the current status and its `reason`, and the check does not re-download. Otherwise an in-flight desktop or mobile check is refused with HTTP 409 `update_check_running`. Unsupported development builds, platforms/installations, or disabled updaters return HTTP 409 `update_unsupported`. Both are `rejected` receipts. Normal pinned mTLS, controlling-device authorization, epoch, receipt replay and `command_conflict` rules apply unchanged; replay never starts another check. Reconnecting clients get current status through normal snapshots/replay. Checking never relaunches or installs.

### Requesting and approving

`app.update.request` takes no fields beyond `{version:1,commandId,epoch,type:"app.update.request"}`. Its successful receipt's `result` is the whole request object above with `state:"pending_approval"`. Completion means the request was recorded, not approved or installed. There is only one active update request across every device and agent.

Human-initiated `app.update.request` commands do not require the Dispatcher to be enabled or running: Desktop records an app-owned human approval (`projectId:"__app__"`, `agentId:"__app__"`, `agentName:"Clubhouse"`), never turns on the Dispatcher, and never wakes a model or runs a paid prompt. (Older desktops returned `409 dispatcher_unavailable` when the Dispatcher was off, and older clients — including Clubhouse Go `57c8e6115d` — may still gate the update-request button on the Dispatcher being enabled and available.) The Dispatcher-only MCP tool `request_app_update` records the same kind of request, preserving its Dispatcher placement (`projectId:"__dispatcher__"`) while the Dispatcher is enabled and falling back to `"__app__"` otherwise. Its narrow grant is `app.update` on the app, default Ask first for the Dispatcher and absent for all other agents and its read-only chat. Even changing it to Allow never bypasses the person's installation approval.

The existing Needs you list and Dispatcher approvals bar show **Update Clubhouse to &lt;version&gt;**. The existing `grantRequests` snapshot has the matching `kind:"call"`, `actions:["app.update"]`, `toolName:"request_app_update"`, `answers:["allow_once","decline"]`, and `projectId:"__app__"` for app-owned human requests (or `projectId:"__dispatcher__"` for requests originated by an enabled Dispatcher). It includes all existing fields and additionally:

```json
"update": {
  "version": "0.43.1",
  "workingAgents": [
    {"agentId":"durable_builder","name":"Builder"}
  ]
}
```

`workingAgents` is the list reviewed at request creation; empty means no working agents then. A name falls back to the agent id if no saved name is known. The existing `detail`/`arguments`/`allowEffect` fields disclose the interruption list, version and safe restart semantics too. Show the interruption list and explanation before offering the choices. Do not infer approval from chat text, a Dispatcher message, the request itself, or any saved permission.

Offer three human choices:

- **Restart now:** send `grant.answer` with `{requestId,answer:"allow_once",updateMode:"now"}`. The bounded #3272 gate interrupts each reviewed working agent (up to 10 seconds), then stops it if interruption did not resolve (up to another 10 seconds). A stop intent excludes that registration from automatic resume, even if it times out. If interruption or stopping cannot safely resolve the gate, or a newly working/replaced agent was not covered by the review, the request fails instead of installing. Launches close before capture; checks repeat across capture. Auto-resumable conversations are captured before shutdown; interrupted turns are not replayed. Headless runs end and do not resume.
- **Restart when idle:** send `grant.answer` with `{requestId,answer:"allow_once",updateMode:"when_idle"}`. Waits for every live agent to be idle, including permission/input waits (working) and headless runs (always working). Terminal work uses the existing gate's recent-output heuristic, not a guarantee of application-level task completion. After 30 minutes it fails without interrupting or stopping anyone. It remains cancellable until restart begins, from the phone or the desktop update notice.
- **Cancel:** send `grant.answer` with `{requestId,answer:"decline"}`. No `updateMode`.

Remote restarts also count messages still being delivered and queued chat turns as work. Once restart begins, they freeze new agent messages and terminal input alongside launches; queued chat turns pause without being removed. The working-agent check repeats after the in-flight spawn drain, before any runtime stop or config restore. Work that appeared during that drain fails the request without stopping it. A failed restart reopens admission and queued delivery; this does not change the existing desktop banner's gate.

The two allowed modes are an additive optional field on `grant.answer`, but required for an update's `allow_once`. A generic `allow_once` without `updateMode`, including from an older phone, is refused with `grant_answer_failed` and a sentence asking for a restart choice; the request stays waiting. `allow_lasting` is never offered for an update. `updateMode` on any other grant, or with Decline, is `grant_answer_not_offered`. Invalid enum values and unknown fields are `invalid_command`. A successfully answered `grant.answer` keeps its existing result shape `{requestId,kind:"call",answer:"allow_once"|"decline"}`.

Approval consumes the grant once, with the normal `grant_request:resolved` event, then publishes `waiting_for_idle` or `restarting`. The installer is deferred briefly to let the receipt leave. Actual socket delivery of that receipt or the final event cannot be guaranteed. A concurrent answer is `grant_request_not_found`; no agent retries the call to install it. `grant_request:opened` remains an id-only notification; read the row from a snapshot. Grant notifications and update events can interleave; correlate by `requestId`, and treat the fresh snapshot as authoritative.

`app.update.cancel` takes `{requestId}` besides the base fields. It cancels `pending_approval` or `waiting_for_idle`, removes an unanswered grant if any, and returns the request object with `state:"cancelled"`. The same most-recent request can be cancelled again, even if it was already terminal. It never interrupts/stops agents. Once `restarting`, it is refused.

All commands use the existing pinned-mTLS authentication, per-peer/per-epoch idempotency and receipts. Other controlling devices can see, approve or cancel this machine's request, just as they can answer other Needs you requests.

| HTTP/code | Refusal or action |
|---|---|
| 409 `update_unsupported` | This installation cannot self-update; show `error.message`. |
| 409 `dispatcher_unavailable` | Legacy refusal from older desktops when the Dispatcher was off; current desktops accept app-owned human `app.update.request` without requiring the Dispatcher. |
| 409 `update_not_ready` | Wait for ready, or the version/readiness changed while preparing the request. |
| 409 `update_request_active` | Another request is being created, pending approval, waiting for idle or restarting. Reconcile from `appUpdate.request`. |
| 409 `update_approval_capacity` | Dispatcher has too many approvals, or the interruption list is too large to review safely. Answer existing approvals or use desktop. |
| 404 `update_request_not_found` | The cancellation id is not this app run's most recent request. |
| 409 `update_restart_started` | Too late to cancel. Reconnect and reconcile. |
| 409 `grant_answer_failed` | An update choice is missing, or readiness/version/working-agent review changed. Show the sentence and refetch; an unsafe/stale update request becomes `failed` and requires a fresh explicit request. |
| 409 `grant_answer_not_offered` | Wrong approval kind/choice, such as lasting permission or a restart mode on another grant. |
| 404 `grant_request_not_found` | Expired/already answered/withdrawn, or Dispatcher no longer visible. Refetch. |

Later gate/install failures are asynchronous `appUpdate.request.state:"failed"` with `error`, not changes to an already completed receipt. A failed install does not automatically retry, restart without an applied installer, or resume stopped agents. There may still be a local operating-system installer/elevation prompt, especially on Linux; the phone cannot answer or bypass it.

### Restart and reconnect

A successful update uses the same session capture, runtime shutdown, config restore and resume path as the desktop update gate. Do not interpret WebSocket disconnection as successful installation.

For **persistent pairing**, the desktop keeps its Annex identity, TLS certificate, peer/client-certificate pins, Annex setting and preferred ports in the same user-data profile. Reconnect using the existing pinned server certificate and the same client identity/certificate; no new PIN is needed for an ordinary update. Use discovery/saved reachable addresses as usual; a preferred port can change if occupied. A loopback/tailnet forward must still be running and reachable. Never weaken pinning to reconnect.

`pairingMode:"session"` and ephemeral integration profiles deliberately do not persist trust, so cannot promise reconnect without pairing after a desktop restart. Identity/profile reset, revoked pairing, changed server certificate or unavailable network likewise requires the existing trust/recovery flow; do not pair again merely because restart temporarily disconnects.

After reconnect, fetch capabilities and the new snapshot. A process restart creates a **new epoch**: discard old receipt retries and replay cursors, and never resend the old request/approval under a new commandId to recover a lost receipt. The latest `appUpdate.currentVersion` is the installation result; compare it with the requested version. `appUpdate.request` starts at `null`. If the old version remains, the outcome is unconfirmed/failed, not an instruction to retry automatically. Restored agents follow existing auto/manual resume policy. Shells and live socket subscriptions from the previous connection end and must be opened again explicitly.

Canonical fixtures: `app-update-statuses.json`, `snapshot-app-update-approval.json`, `app-update-events.json`, `commands/app.update.check.json`, `app-update-check-events.json`, `commands/app.update.request.json`, `commands/app.update.cancel.json`, and the additive update cases in `commands/grant.answer.json`. The fixture installer is a fake that fails without applying an update or restarting an app.

## Oversized commands

A request body over 1 MiB (1048576 bytes, measured as sent, whether from `Content-Length` or as a chunked body arrives) is refused before it is parsed, after the client certificate check. The command doesn't run, nothing changes, no receipt is kept and no receipt capacity is used.

`HTTP 413`, `Connection: close`, `{version:1,epoch,status:"rejected",error:{code:"too_large",message:"too_large"}}`

The body can't be read, so this answer has no `commandId`, and `epoch` is the desktop's current one rather than an echo of the request's. Branch on `error.code`; `message` can change. It answers the request on that HTTP exchange, so it needs no id to correlate. Clubhouse Go 147 applies its general rule: a version 1 `rejected` 4xx with no `commandId` is a refusal when its epoch matches, otherwise an unknown outcome. A later Clubhouse Go adds a narrow exception for pinned mTLS, 413, `rejected`, `too_large`, version 1 and no `commandId`.

Don't resend the same bytes, since they can only be refused again. No receipt holds the id, so changed content can go out under a new commandId. Anything else stays an unknown outcome: a transport error, a mismatched commandId, or an older desktop, which drops the connection instead of answering.

The answer is written as soon as the limit is passed, while the upload may still be running. The desktop then discards what the client sends and closes the connection when the upload ends, when the client closes, after 16 MiB more, or after 10 seconds, whichever is first. A client still uploading at that point can see a transport error, even if it never got to read the answer. That is an unknown outcome, so reconcile.

## Helper requests

An orchestrator whose control level asks before starting or disposing helpers sends those requests to the user (#159). The desktop shows them under Needs you; desktops that advertise `helperRequests: {version:1}` also list them in the Annex snapshot as `helperRequests`, and accept `helper.approve` / `helper.decline`. A paired phone has the desktop's full say. Without the capability, don't show them and don't send the commands.

`helperRequests` is every waiting request in a registered project, oldest first. A fresh snapshot is broadcast whenever one is added, answered (from the desktop or a phone), expires, or changes; replace the whole list from each snapshot.

```json
{"requestId":"hstart_…","kind":"start","projectId":"proj_1",
 "requester":{"agentId":"durable_orch","name":"Planner"},"helper":{"agentId":null,"name":"impl-ipc"},
 "requestedAt":"2026-10-26T09:00:00.000Z","expiresAt":"2026-10-27T09:00:00.000Z",
 "summary":"Wants to start the helper impl-ipc",
 "start":{"task":"Wire the IPC","persona":null,"model":"opus","access":null,"branchFrom":null}}
{"requestId":"hdispose_…","kind":"dispose","projectId":"proj_1",
 "requester":{"agentId":"durable_orch","name":"Planner"},"helper":{"agentId":"durable_docs","name":"Docs"},
 "requestedAt":"2026-10-26T10:00:00.000Z","expiresAt":null,
 "summary":"Planner asked to dispose this helper (forced). 2 uncommitted files, 1 unpushed commit.",
 "dispose":{"uncommittedFiles":2,"unpushedCommits":1,"unmergedCommits":0,"checkError":null,"forceRequested":true,"workAtRisk":true,"canDispose":true}}
```

`summary` is the desktop's Needs you line. A start's helper has no id until it is approved; `start.access` is `null` for "same as the orchestrator". A start expires at `expiresAt` (24 hours); a dispose waits until it is answered. Unmerged commits are information only: disposing never deletes a remote branch.

The rules are the desktop's:

- **Start.** Approve runs every start check except the control level. If the orchestrator isn't running, or orchestration is off for it, the request stays waiting and the command is rejected with `helper_start_blocked`; wake the orchestrator and approve again. Result `{requestId, kind:"start", approved:true, helperId}`.
- **Dispose.** The desktop checks the helper again, stops it if it runs (waiting for it to exit), checks once more, then disposes. `canDispose:false` (a check couldn't run, `checkError`) means only Decline; approve is rejected with `helper_check_failed`. `workAtRisk:true` (uncommitted files, unpushed commits, or a Git operation left unfinished, which only the summary names) needs `force:true`, labelled "Dispose anyway"; without it approve is rejected with `helper_work_at_risk`. Never send `force` because the orchestrator asked for it (`forceRequested`): only the user's own Dispose anyway counts. If more is at risk than the phone was shown, nothing is disposed (`helper_work_changed`). Result `{requestId, kind:"dispose", approved:true, stopped}`.
- **Decline.** Nothing changes. Result `{requestId, kind, declined:true}`.

When a dispose finds new facts the request is reissued under a **new `requestId`** with the new checks, and a snapshot is broadcast. An answer to the old id is `helper_request_not_found`, so a phone can never confirm facts it didn't show. Refetch the snapshot after any `helper_*` rejection.

Errors (`message` is the desktop's sentence for all but `helper_request_not_found`): 404 `helper_request_not_found` (answered, expired, dropped or reissued); 409 `helper_start_blocked`, `helper_check_failed`, `helper_work_at_risk`, `helper_work_changed` (`status:"rejected"`, the request still waits); 409 `no_valid_mapping`, `no_candidate`, `auto_off` (`status:"rejected"`, nothing was created and the request is gone); 409 `helper_start_refused`, `helper_dispose_failed` (`status:"failed"`; a refused start was used up; a failed dispose may have stopped the helper).

`no_valid_mapping` means nothing valid is offered for the start's difficulty, its presets. Show `error.message`, a sentence for a person, and offer no retry. `rejected` here says nothing was done, and only the next snapshot says whether a request still waits: a snapshot without the row is sent when the request is used up, and it can arrive before or after the receipt. Sending the same `commandId` again replays the receipt. A new one gets 404 `helper_request_not_found`.

## Grant requests

Additive (#3205). An agent's Clubhouse MCP call that one of its permissions holds for Ask first (#2970), including Manage devices (#3068), and an agent's own `request_grant` ask (#3021) go to the desktop's Needs you. Desktops that advertise `grantRequests` also list them in the Annex snapshot as `grantRequests`, announce each one opening and resolving, and accept `grant.answer`. Without the capability, don't show them and don't send the command; older phones ignore the field and the events.

Who can answer: any device that controls this computer (a paired phone, or a desktop or phone in its Annex Network), the same devices that can send `chat.permission` and `helper.approve`.

```json
"grantRequests":{"version":1,"snapshotField":"grantRequests","events":{"opened":"grant_request:opened","resolved":"grant_request:resolved"},
 "commands":["grant.answer"],"answers":["allow_once","allow_lasting","decline"]}
```

These are not CLI permission requests (`permission_request` chat events, answered with `chat.permission`) and not helper starts or disposes (`helperRequests`, answered with `helper.approve` / `helper.decline`). A request id starts `grant_`.

### Snapshot

`connection.read` is View connections; `connection.manage` is Make and remove connections. Phones use the host-provided `actionLabels` and listed answers for either. A view call uses the existing generic approval, with no digest or new capability.

`grantRequests` lists every waiting request that desktop Needs you shows, oldest first. Replace the whole list from each snapshot.

- Requests from agents in registered projects.
- App-owned requests (such as human-requested desktop updates), shown under `projectId` `__app__` (`agentId` `__app__`).
- The Dispatcher's requests while Needs you shows them: while it is on, or still running after being turned off. They are shown on the Dispatcher agent you talk to (`dispatcher.agent.id`), under `projectId` `__dispatcher__`.
- Device-management (`Manage devices`) requests have local parity: a controlling device can see and answer waiting `Manage devices` requests on the same terms as desktop Needs you, including a request naming that device itself (only its authenticated human UI `grant.answer` command reaches this path).

```json
{"requestId":"grant_…","kind":"call","projectId":"__dispatcher__","agent":{"agentId":"durable_dispatcher","name":"Dispatcher"},
 "actions":["device.manage"],"actionLabels":["Manage devices"],"where":"the app","toolName":"remove_device","target":null,
 "summary":"Wants to run remove_device, which needs: Manage devices on the app.",
 "detail":"Remove Phone (phone, in this network). A device in the network goes from this computer and from the computers paired directly with this one. Another computer may keep it until it is removed there too. It comes back here only when a person pairs it again.",
 "arguments":"{\n  \"id\": \"aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99\"\n}","reason":"You said the phone was lost.",
 "allowEffect":"Allow runs this one call when it tries again. Its permissions stay as they are.",
 "requestedAt":"2027-01-15T07:58:00.000Z","expiresAt":"2027-01-16T07:58:00.000Z","answers":["allow_once","decline"]}
{"requestId":"grant_…","kind":"grant","projectId":"proj_app","agent":{"agentId":"durable_chat","name":"planner"},
 "actions":["settings.app.write"],"actionLabels":["Change app settings"],"where":"the app","toolName":null,"target":{"kind":"app"},
 "summary":"Asks for Change app settings on the app.","detail":null,"arguments":null,"reason":"To set the cheap model for easy tasks.",
 "allowEffect":"Allow adds this to its Clubhouse permissions, where you can remove it later.",
 "requestedAt":"2027-01-15T07:59:00.000Z","expiresAt":"2027-01-16T07:59:00.000Z","answers":["allow_lasting","decline"]}
```

- `kind`: `call` is a call held for Ask first; `grant` is the agent asking for a permission for itself.
- `projectId`: the asking agent's project, or `__dispatcher__` for the Dispatcher.
- `summary` and `allowEffect` are the lines the desktop shows above and below the request. `detail` is the host's plain-words line for the call, such as which device it removes, or null. `arguments` is the call's arguments in full, as JSON, or null when it had none. Allow once covers exactly these arguments, so show them whole: they are never cut short (a call whose arguments are over 20,000 characters isn't asked about). `reason` is the agent's reason in its words, or null.
- `target`: for a `grant`, the target the permission would be on (as the desktop's permissions page names it); null for a `call`.
- `expiresAt`: 24 hours after `requestedAt`. It leaves the list then.
- `answers`: what this request takes. Offer exactly these. A `call` takes `allow_once` and `decline`; a `grant` takes `allow_lasting` and `decline`.

### Events

Each is broadcast and buffered for `mobile:replay`, and a fresh `snapshot` follows it. Neither carries the request's arguments, detail or reason: read the row from the snapshot.

- `{"type":"grant_request:opened","payload":{"agentId":"…","requestId":"grant_…","kind":"call"|"grant","projectId":"…"},"seq":n}`. `agentId` is the agent the row shows on. If the next snapshot does not list the id (for example, it already resolved or is no longer shown by Needs you), ignore it.
- `{"type":"grant_request:resolved","payload":{"requestIds":["grant_…"],"outcome":"answered"|"expired"|"withdrawn"},"seq":n}`. `answered` is any answer from any device or the desktop; `withdrawn` is its agent being deleted. Tolerate other outcomes, and ids you never saw.

A request whose lasting Allow couldn't be saved comes back: `resolved` (`answered`), then `opened` with the same `requestId`. It doesn't come back if its agent was deleted meanwhile, or if the agent asked for the same thing again meanwhile (that newer request waits instead).

### grant.answer

`{requestId, answer}`. The answer goes through the same code as the desktop's Allow and Decline, with the same effects:

- **`allow_once`** (a `call`): that one call, with exactly those arguments, goes through when the agent makes it again, before the request would have expired. The agent's permissions don't change. The agent is told to call again.
- **`allow_lasting`** (a `grant`): the permission is added to the agent's saved permissions, as on its permissions page, where the user can remove it later. The agent is told it has it.
- **`decline`**: nothing changes. The agent is told not to ask again for the same thing.

Result `{requestId, kind, answer}`. The request is used up as the answer starts, so two answers at once (from the desktop and a device, or two devices) resolve it exactly once: the other is refused with `grant_request_not_found`. Every answer is recorded in the telemetry record's `clubhouse.audit.grant_request`, as a desktop answer is, with `clubhouse.audit.surface` naming where it came from: `ui` for the desktop itself, `mobile` for a phone, `annex_desktop` for another computer controlling this one. A one-to-one pairing that isn't in a network is a phone when it paired in session mode or with a phone or tablet icon.

Errors (`message` is a sentence to show):

- 404 `grant_request_not_found`: expired, already answered (from anywhere), withdrawn, or not shown by Needs you (such as the Dispatcher's while Needs you hides them, or an agent in no registered project; older desktops also returned this for a Manage devices call naming the answering device). Drop the row.
- 409 `grant_answer_not_offered`: an `answer` the request's `answers` don't list (`allow_lasting` for a call, `allow_once` for a grant). Nothing changed; the request still waits.
- 409 `grant_answer_failed`: a lasting Allow couldn't be saved. Nothing changed; the request still waits, so the user can try again or decline.
- 400 `invalid_command`: any other `answer` value.

All three refusals are `status:"rejected"`. Refetch the snapshot after any of them.

## Image attachments

Desktops that support them advertise `attachments: {version:1, imageTypes, maxImageBytes, maxCount}` in capabilities; without it, send text only. Images go in two steps: upload each one, then name the ids in `chat.send`.

**Upload:** `POST /api/v1/mobile/agents/:agentId/attachments` with the raw image bytes as the body and `Content-Type` set to one of `imageTypes` or `application/octet-stream`. Same pinned client certificate as commands (a bearer token alone gets 403). No JSON wrapper, no base64. The desktop sniffs the bytes and stages images the same way as a desktop paste. Current hosts accept up to 25 MiB of source bytes. Images with readable dimensions and valid container framing are staged byte-for-byte up to 3.75 MiB. Above that limit the host fits still images to 3.75 MiB, preserving transparency and keeping the original resolution when possible. A successful upload returns HTTP 200.

```json
{"version":1,"attachmentId":"uuid","mimeType":"image/png","bytes":123456,"width":1179,"height":2556}
```

`mimeType`, `bytes`, `width`, and `height` describe the staged image. A fitted image can have a different type, byte count, or resolution than the upload. Errors have the form `{version:1,error:"code"}`.

| HTTP | error | meaning |
| --- | --- | --- |
| 400 | `empty_body` / `upload_failed` | empty body or unreadable request |
| 403 | `client_certificate_required` / `authorization_revoked` | no client certificate, or trust changed mid-upload |
| 404 | `agent_not_found` | unknown or disposed agent |
| 409 | `not_chat` | the agent isn't a running chat agent (start it first) |
| 409 | `images_not_supported` | the agent's `capabilities.images` isn't `true` |
| 413 | `too_large` | over the advertised `maxImageBytes` source limit (25 MiB on current hosts, checked from Content-Length before reading). The answer goes out at once, and the desktop drains the rest of the upload within the same bounds as [an oversized command](#oversized-commands), then closes the connection |
| 413 | `image_dimensions_too_large` | image exceeds 16,384 pixels on a side or 64 million pixels total |
| 415 | `unsupported_media_type` / `unsupported_image` | wrong Content-Type / bytes aren't PNG, JPEG, GIF or WebP |
| 422 | `animated_image_too_large` | animated images must be 3.75 MiB or smaller |
| 422 | `invalid_image` | unreadable dimensions, a malformed image container, or a decode failure |
| 422 | `image_fit_failed` | a still image could not be fitted within the limit |
| 429 | `image_fit_busy` | the single-frame GIF or WebP decoder is busy. Retry shortly |
| 429 | `rate_limited` / `quota_exceeded` | per-peer limits below. Honor `Retry-After` (seconds) |
| 500 | `upload_failed` | the host could not save the staged image |

Each paired peer can make 20 uploads per minute and 200 uploads or 256 MiB per rolling 24 hours. For bodies within the source limit, the host counts the original bytes before staging, even when the image checks refuse the upload.

An `attachmentId` belongs to the peer and agent that uploaded it and lives 24 hours (or until desktop restart). It can be sent more than once. Uploading is not idempotent: retrying an upload after a lost reply gives a new id, which is harmless.

**Send:** `chat.send` with `attachmentIds`. The ids are part of the command fingerprint, so a retry must repeat them in the same order. Rejections (`status:"rejected"`, HTTP 409): `images_not_supported` (the running session can't take images; check `capabilities.images` in the chat snapshot), and `attachment_unavailable` (an id that is unknown, expired, another peer's or another agent's, or whose file vanished). Nothing is sent when any id fails.

**Echo:** the `user_message` event carries the images as content blocks `{type:"image", mimeType, mediaRef?, width?, height?, path?}`. `path` is only the file name. Fetch the bytes through `/content?mediaRef=` ([Rich chat content and previews](#rich-chat-content-and-previews)). Reconcile with your optimistic bubble by `clientCommandId` as for text.

## Snapshot agent avatars

The Annex snapshot carries what the desktop's `AgentAvatar` draws, so a phone can match it. These fields are additive; older desktops omit them.

- Durable agents (`agents[projectId][]`, and `GET /api/v1/projects/:id/agents`): `color`, `emoji` (a string, or `null` when unset; set through `agent.update`), and the icon as `agentIcons[agentId]`. When `emoji` is set the desktop draws it in place of initials.
- Quick agents (`quickAgents[projectId][]`): `color`, always `"gray"`. Quick agents don't inherit their parent's colour.
- The Dispatcher (`dispatcher.agent`): the durable shape, and in `agentIcons` too. It isn't in `agents`.

Each `snapshot` is complete, so replace the agent rows and `agentIcons` rather than merging them: an image that was removed is simply absent. A new snapshot follows any change to an agent's name, color, emoji or image, wherever it was made: Settings, `agent.update`, the `update_agent` MCP tool, the `clubhouse` CLI, or an edit to `agents.json`. The same goes for a project's name, color, emoji or image, and for a project being added or removed. An icon file replaced directly on disk under the same name is the exception: nothing sends a snapshot for that, and the next one has the new image. An image's bytes are also at `GET /api/v1/icons/agent/:agentId`, the Dispatcher's too while it is on. See [Drawing a sender](#drawing-a-sender) for how to draw these.

### Chat colors

The regular snapshot carries a flat palette in `payload.theme`. With progressive snapshots, take it from the matching `snapshot:tier2`. A live `theme:changed` sends the palette directly in `payload` alongside `terminalColors`. A missed theme change can require a new snapshot on resume.

Use `emphasis` for headings, bold text, list numbers and bullets. Keep links underlined and the **Needs you** text in the normal text color. The desktop sends a readable hex shade from the selected palette, including when a plugin omits the field.

Replace the palette for that host on each update. Older phones can ignore `emphasis` and keep using the other fields. If an older sender omits it or sends an invalid value, derive a readable shade of the incoming accent or fall back to that palette’s readable `text`. Never keep the previous palette’s highlight. See `snapshot.json` and `linked-project-state.json` in `test/fixtures/annex-mobile/`.

### Snapshot size

Clubhouse Go closes a WebSocket with code 1009 on a frame over 16 MiB, and a phone that reconnects into the same frame never recovers. So a snapshot stays well under it:

- `agentIcons` and `projectIcons` are still data URLs, but of thumbnails: a PNG within 128 by 128 pixels, or a PNG, JPEG, GIF or WebP file as it is when that's 64 KiB or less and within 256 by 256. They're always raster: an SVG is sent as a PNG copy or left out, because `UIImage` can't draw one. Don't assume a size. A generated PNG is a still image, already upright. A file sent as it is keeps its own frames and EXIF, so draw a GIF's first frame and honor a JPEG's orientation.
- Icons in one snapshot total at most 4 MiB of data URL characters. Past that, icons are left out: the Dispatcher's is kept first, then projects', then agents', in list order.
- A snapshot frame over 8 MiB gives things up in this order, until it fits: first `canvasState` and `appCanvasState`, which are left out; then both icon maps, sent empty. It adds `snapshotTruncated`: `{"version":1,"reason":"frame_limit","omitted":["canvasState","appCanvasState"],"bytes":9234567}`, where `bytes` is the frame's size before giving anything up. When it's there, a field in `omitted` is unknown rather than empty: keep what you have. Get canvases from `GET /api/v1/mobile/canvas/:projectId` and `GET /api/v1/mobile/canvas`, which answer `{"projectId":"…","state":{…}|null}` and `{"state":{…}|null}`. Capabilities has `snapshotTruncation: {version:1, canvasPaths}`. A desktop controller fetches these itself, once per connection, and once for a project that appears later with none known.
- **A phone's snapshot never has `canvasState`, `appCanvasState` or `terminalColors`**, whether it says it's a phone (`client=mobile`, its telemetry hello) or only paired as one. They aren't in `omitted`, because nothing was cut: canvases come from the routes above.
- A changed snapshot goes out up to 200 ms after the change, so several changes together are one snapshot. A socket's first isn't held back.
- Everything else is always sent, so a frame can still be over 8 MiB if those fields alone are that large. Over 16 MiB it isn't sent at all: see [Order on connect](#order-on-connect).
- An image that can't be made small enough is left out too: on Linux, that's any SVG, and any GIF or WebP that's large.

So `icon` set with no `agentIcons[id]` is normal. Use `GET /api/v1/icons/agent/:agentId` or `GET /api/v1/icons/project/:projectId`, or draw initials. Those routes serve the same thumbnail, or a 404 when there's none, so draw initials then. Images set through `update_agent`, `update_project` or the CLI that are over 256 KiB, or wider or taller than 256 pixels, are stored as a PNG within 256 by 256. Files on disk are otherwise left as they are.

### Icon refs

A phone that opts in gets image references in its snapshots and fetches images separately, so unchanged images are never sent again. A phone that doesn't is unaffected.

**Opting in:** when `GET /api/v1/mobile/capabilities` has `iconRefs.version >= 1`, connect with `wss://…/ws?iconRefs=1&client=mobile`, on every connection including reconnects. It's on the URL because a snapshot follows the upgrade immediately. It lasts for that socket and covers every snapshot on it. An older desktop ignores both. `client` grants nothing, and nothing trusts it. It's for metrics, and for leaving out of a phone's snapshot what only a desktop draws. A socket that doesn't say is counted as unknown, and goes by how it was paired: as a phone if it joined the Annex Network as one, paired for one session, or paired one to one with a phone or tablet icon. Any other pairing gets the whole snapshot, a phone's too, so send `client=mobile`.

**The snapshot:** `agentIcons` and `projectIcons` are always `{}` for this socket, so ignore them. `iconRefs` is new:

```json
"iconRefs": {
  "agents":   {"<agentId>":   {"version":"<64 hex>","type":"image/png","bytes":21034,"width":128,"height":128}},
  "projects": {"<projectId>": {"version":"<64 hex>","type":"image/png","bytes":18211,"width":128,"height":96}}
}
```

- `version` is the lowercase SHA-256 of the bytes the route serves. Compare it for equality only. Don't rely on it staying the same for the same picture: a file sent as it is keeps its version, but a generated thumbnail comes from the desktop's image code, so an app or OS update can change its bytes, and a restart isn't promised to keep them. A new `version` just means one refetch.
- `type` is `image/png`, `image/jpeg`, `image/gif` or `image/webp`, read from the bytes. Never SVG. `bytes`, `width` and `height` describe the served image too.
- **`iconRefs` has three states.** Absent means unknown, so keep what you have: a snapshot over its limit leaves it out and `snapshotTruncated.omitted` says so, and so does a snapshot built while an icon can't be read for a reason that can pass, with no `snapshotTruncated`. The desktop sends a fresh snapshot once that icon can be tried again (about 30 seconds), up to 3 in a row, and an icon that fails 3 tries in a row with no change to its file counts as no image. Present means complete, so replace. No entry for an id in a present map means no image, so drop what you cached. A different `version` means fetch. `icon` set with no entry is normal, and draws initials until a later snapshot gives a `version`.
- Projects are in `iconRefs.projects`. Durable agents **and the Dispatcher** are in `iconRefs.agents`. That isn't the snapshot's own `agents` map, which doesn't list the Dispatcher. A quick agent never has an entry, and draws its lightning bolt. An emoji still comes before an image.
- REST catalogs don't carry `iconRefs`, so a catalog response must not clear them. Only a snapshot on the socket changes them.
- A snapshot follows a change to an agent's or project's image and the Dispatcher turning on or off, as soon as the change is noticed. An image file replaced directly on disk under the same name has nothing to notice it: the next snapshot picks it up, whatever causes that.

**Fetching:** `GET /api/v1/icons/agent/:agentId?v=<version>` and `/project/:projectId?v=<version>`, authenticated as today.

| Case | Answer |
|---|---|
| `?v=` is current | 200, `Cache-Control: private, max-age=31536000, immutable` |
| `If-None-Match` exactly equals the current ETag | 304, no body |
| `?v=` is stale | 200 with the current image, `Cache-Control: private, no-cache` |
| No `?v=` | 200, `Cache-Control: private, max-age=3600` |
| No image | 404 `{"error":"icon_not_found"}` |
| Can't be read right now, which says nothing about the image | 503 `{"error":"icon_unavailable"}`, with `Retry-After` |

Every 200 and 304 has the current version as a strong, quoted `ETag`. Show an image only if its ETag equals the current snapshot's `version`. If it differs the response is stale: keep what you draw now and don't refetch until a new snapshot changes the `version`. Send `If-None-Match` only for an image you've validated and kept.

**Guarantees:** the desktop sends nothing, by socket or route, over 72 KiB or over 256 pixels on a side, checked on the bytes it sends. A generated thumbnail is within 128 by 128.

**What to check and keep:** check the body's SHA-256 against the ETag, its byte count, and its Content-Type, decoded type and size. Treat anything else as bad. Fetch at most 4 at once. Keep at most 32 MiB of images on disk **in total across all hosts**, least recently used first, keyed on the desktop's identity, the kind, the id and the `version`. Cap decoded images in memory at 16 MiB, at width by height by 4 bytes each: about 62 at 256 by 256, or 250 at 128 by 128.

**When anything fails** (network, 5xx, a bad decode, too large), draw initials and back off. It must never affect chat or the socket.

**Drawing:** a generated PNG is a still image and already upright. A file sent as it is keeps its frames and EXIF, so draw a GIF's first frame and honor a JPEG's orientation.

`icon-refs-cases.json` lists what to do with each kind of snapshot and response.

### Progressive snapshot

A phone that opts in gets its first screen at once and the rest when it's been read, then small changes in place of most whole snapshots. A phone that doesn't is unaffected.

**Opting in:** when capabilities have `progressiveSnapshot.version >= 1`, add `progressive=1` to the socket's URL, on every connection including reconnects. An older desktop ignores it. Only a phone gets it.

**`snapshot:tier1`** has `projects`, `activeAgents`, `quickAgents`, `agentCounts`, everything waiting on the person, and `agentsMeta` for the agents it names. Apply it as you would a `snapshot`, and take `lastSeq` as your cursor. An agent it counts but doesn't list is asleep. `iconRefs` is absent when versions aren't known yet: keep what you have, and take it from Tier 2.

**`snapshot:tier2`** has the same `snapshotId`. Ignore one that doesn't match your latest Tier 1. It has `sleepingAgents`, `plugins`, groups, boards, project links, `theme` and `ptyHost`. It has no cursor of its own: events after Tier 1 may already have come, so don't move yours back.

- `sleepingAgents` is every agent Tier 1 left out. One may have woken since: use its row's `status`.
- A `tier2Hashes` value is `""` when it isn't known. It never matches a saved one.
- **Your cursor isn't good for resuming until Tier 2 is applied.** Until then, don't save it, and reconnect without `sinceSeq`. Once Tier 2 is applied, save the newest `seq` you've applied, and advance it as usual.
- The desktop checks this too, by `sessionId`. It counts Tier 2 as received only when it was written out and `sinceSeq` is past an event sent after it. Otherwise a resume gets `replay:gap` and both tiers again. So a phone that reconnects when nothing has happened since Tier 2 gets them once more. Without a `sessionId` it can't check: the rule above is all there is.
- `snapshotTruncated:{version:1,reason:"frame_limit",omitted,bytes}` on Tier 2 names fields that didn't fit in a frame. Each is absent, not empty: keep what you have. When Tier 1 itself doesn't fit, a standard `snapshot` comes in place of both.
- An agent in Tier 1 may have an older `orchestration`. `agent:updated` corrects it right after Tier 2.

**Patches** carry a `seq`, and are replayed like any event. Each has `patchVersion:1` and replaces the whole entity:

| Event | Payload |
|---|---|
| `agent:updated` | `{patchVersion,projectId,agentId,agent,deleted}` |
| `project:updated` | `{patchVersion,projectId,project,deleted}` |
| `network:updated` | `{patchVersion,revision,summary}`, for a phone in the network |

When `deleted` is true the entity is `null`: remove it. Only an agent some phone has been sent is ever named this way. Removing a project removes its agents. A standard `snapshot` still follows a change no patch covers, such as an image, a new order or a group: replace everything with it.

## Chat state and history

Authenticated `GET /api/v1/mobile/agents/:agentId/chat` returns `{version:1,epoch,agentId,sessionId,state,capabilities,events,lastSeq,truncated,pendingPermissions,pendingQuestions}`. Events use the existing ChatEvent schema. LastSeq here is **session-local**, distinct from Annex's global WS seq. Returned history is a bounded tail; pending interactions are included separately even when their events predate the tail. GET `/api/v1/mobile/agents/:agentId/chat/sessions` returns `{version,epoch,agentId,sessions:ChatSessionSummary[]}`. The chat snapshot accepts `sessionId` (optional), `beforeSeq` (exclusive, positive integer) and `limit` (1–2000, default 2000). It also returns `currentSessionId`, `readOnly`, and `nextBeforeSeq` (null when no older page). `lastSeq` always describes the full session, not the current page. Never send actions for a readOnly historical session. Pending interactions are independent of the requested page.

**Native session history.** A durable agent in the snapshot's `agents[projectId][]` and `GET /api/v1/projects/:id/agents` may carry `sessionHistory`: `"supported"` when the host reads its CLI's own session transcripts (`GET /api/v1/agents/:id/sessions` and `.../sessions/:sessionId/transcript`), or `"unsupported"` when it never does, as for Antigravity. It is absent when the host doesn't know, for example when the agent has no saved CLI. Use it instead of matching CLI ids. With `"unsupported"`, the sessions list is empty and every transcript read returns JSON `null`; the conversation to show is the Clubhouse chat record from `GET /api/v1/mobile/agents/:agentId/chat`. With `"supported"`, a transcript read can still return `null` when that one session's transcript isn't found: treat `null` as "no transcript for this session". Additive: older desktops omit it, and older phones ignore it.

### Agent state

Capabilities advertise `agentState:{version:1,path:"/api/v1/mobile/agents/state"}`. Authenticated `GET /api/v1/mobile/agents/state` returns every agent's live state in one read: `{version:1,epoch,agents:[{agentId,projectId,kind,status,sessionId,sessionState,hasSession,detailedStatus,pendingPermission,pendingQuestion,lastActivityAt}]}`. `status` is `running` or `sleeping` for a durable agent and the run status for a tracked quick agent. `sessionId` and `sessionState` (a `ChatSessionState`) are null without a live chat session. It reads runtime state and agent configs only, never transcripts, so a phone can call it after every reconnect: events it missed while away (a sleep, a turn's end, a resolved request) never reach it, and replay starts from the reconnect snapshot. Treat it as newer than any status cached from chat events; reload history only for conversations on screen.

**Dispatcher helpers.** With `agentState.dispatcherHelpers:{version:1}` in capabilities, the read also lists each running Dispatcher helper as `{agentId,projectId:"__dispatcher__",kind:"durable",status:"running",controllerHelper:true,agentLabel,detailedStatus,pendingPermission,pendingQuestion:false,lastActivityAt}`. Show the row as the Dispatcher asking: `agentLabel` is the Dispatcher's own displayed name (`"Dispatcher"` when it can't be read) followed by `needs approval:` and the waiting request's title, at most 80 characters, or `is working` when nothing waits. The label is built from the Dispatcher's name, not the helper's. Where a helper's name shows up in the request title, the desktop removes it as best-effort display tidying, so don't count on it being absent. Tell helpers apart by the request's `data.title` and `data.toolName`. While it waits, the row carries `pendingPermissionEvent`: its oldest queued request as a `permission_request` chat event. Answer `data.requestId` with `POST /api/v1/agents/:agentId/permission-response {requestId,decision}`, which returns 403 `agent_mismatch` for another agent's request and 404 `request_not_found` once it is settled. `rawInput` follows the 64 KiB tool input rule, with `toolInputTruncated:{originalBytes}` inside it when cut; allowing a cut request returns 409, so an over-limit helper request can only be denied from a phone. `options` are always `allow_once` and `reject_once`. Read the state again on `permission:request`, `permission:response` or a snapshot refresh for the next request. The HTTP chat, session, history and command routes return 404 for a helper, and helper questions are not included.

**While the helper record can't be read completely.** The desktop knows which ids are Dispatcher helpers from its own record of them. Until it can read that whole record (it's unreadable, or it was loaded with entries that had to be dropped and hasn't been saved since), the desktop answers as if any agent might be a helper:

- Session transcript and summary reads, and fetching a whole pending request, can return 404 `agent_not_found` for ordinary agents too.
- Terminal buffer and busy reads still answer for terminals the desktop knows aren't helpers.
- `POST …/permission-response` refuses `allow` with 409 `incomplete_representation` for any agent's cut request, even after a full review. Deny still works.

The bodies are the usual ones, with no separate code for this case, so retry later instead of treating the agent as gone. Helper approval rows may also be missing from the state read meanwhile. This state isn't cleared by any reset; access comes back once the desktop reads the complete record again, for example after it next saves it.

When a durable agent's process exits (stopped, idle-slept, crashed; terminal or chat), the desktop broadcasts `pty:exit` and then `{type:"agent:status",payload:{id,agentId,kind:"durable",status:"sleeping",detailedStatus:null,lastActivityAt},seq}`. Exiting drops the agent's earlier events from replay, so this frame is what a replaying phone sees.

When a quick agent's process exits, the desktop broadcasts `pty:exit` and then `agent:completed {id, kind:"quick", status, exitCode, projectId, parentAgentId}`. `status` is `completed`, `failed` or `cancelled` (stopped by a person or an agent tool, or interrupted), the same outcome the desktop gives Actions, and the agent's `quickAgents[].status` takes the same value.

## Live events and replay

### Order on connect

Until a socket's first `snapshot` (or `{type:"error",payload:{message:"snapshot_failed"}}` if one can't be built), it gets no events: nothing sequenced, no replay and no broadcast. WebSocket replies aren't held, so `pty:attach:ack`, the other `*:ack` frames, `error`, `replay:gap`, `telemetry:hello:ack` and a shell's `pty:data` can arrive before it. They have no `seq`, so you have no cursor to move. HTTP isn't affected at all: `POST /api/v1/mobile/commands` and every route answer whatever the socket is doing. After the snapshot come the held events in order, then live frames.

After `snapshot_failed` the socket stays open. Events still don't arrive: without a snapshot you have nothing to read them against. They're held on the desktop, up to 10,000 frames or 32 MiB. Past that, what's held is dropped but `lastSeq` stays where it was, so you'll see a jump in seq after the snapshot: replay as for any gap. A successful try sends the snapshot and then what's held. Reconnect whenever your own grace period ends.

Snapshots are built one at a time for the whole desktop, so several phones or quick reconnects don't add work: a socket connecting during a build is served by it, with its own `lastSeq`. Trying again works the same way. Inside the window a connecting phone gets `snapshot_failed` straight away and nothing is built. When the window ends, one build serves every socket waiting, each with its own `lastSeq`.

- If building failed, or took over 15 seconds, the window is 2, 8 and 30 seconds and then a minute each time, until a build works. Changes wait for the end of the window.
- A snapshot too large to send (over 16 MiB) is never sent. The window is 5 minutes, and a change to what a snapshot shows brings a look at most every 30 seconds. A connected phone keeps what it has until one fits.

The desktop never closes a socket for any of this. A phone can't rely on a close code: on iOS, `URLSession` reports 1013 as 1005.

- The first snapshot's `lastSeq` is the seq when the socket connected. Events during the build follow it with no gap. The snapshot's state may already include some of them, so applying one must be safe.
- A later `snapshot`'s `lastSeq` says what its state includes. If what it shows changed while it was being built, it's the seq from before that, so a phone that has seen the change drops it as a duplicate, and a fresh `snapshot` follows within a moment. `pty:data` and `chat:event` don't count, because they don't change a snapshot's fields. While a socket waits for its first snapshot, only the newest refresh is kept.

### Authoritative local queue

Chat snapshots add `queuedMessageIds: string[]`, `queueStateSeq: number`, and `queueRemovalSupported: boolean`. The IDs are the last published state of the runtime-owned queue, independent of history pagination. `queueStateSeq` is the session-local sequence of that state (zero before the first queue event), not the global Annex replay cursor. Native provider queues and historical sessions return `[]`, `0`, and `false`; do not offer local removal for provider-managed submissions.

Capabilities advertise `events.queueState: "queue_state"`. The additive rich event is `{type:"queue_state",data:{queuedMessageIds:["id"],transition:{messageIds:["id"],status:"queued"|"dispatching"|"delivered"|"failed"|"removed"}}` inside the normal ChatEvent envelope. The full ID list is authoritative for local cancellation. `dispatching` removes the item before sending; `delivered` means the driver send resolved, not that its turn completed. `failed` does not guarantee no provider effect, so do not automatically retry. Existing `user_message` and `queue_removed` events are unchanged. Merged MCP submissions share their original queue item ID via queuedWith.

`user_message` also carries an optional, additive `routed: [{sender?: {agentId?, name}, fromClubhouse?, text, artifactComment?}]` on messages from other agents, Clubhouse and artifact comment authors. Each part is one message, with its sender and without routing text such as `[FROM:...]`; a burst of updates has several. `content` still holds exactly what the agent received. A client that wants to show the sender should prefer `routed`, and can ignore it to keep showing `content` as today. Older transcripts don't have it. An agent part's text can still start with the reply marker `TASK_RESULT:<id>:` or `TASK_ACK:<id>:`; don't show it. See [Who sent a message](#who-sent-a-message).

For each session, apply a queue snapshot or event only if its queueStateSeq/event.seq is at least as new as the queue state already applied. Snapshot queue state can be newer than the returned transcript page, so track this watermark separately from chat history and Annex replay cursors. Don't infer that a runtime-owned queue item was consumed from turn_started; [Queued messages](#queued-messages) has the one exception. Session termination makes remaining IDs non-cancellable and [settles them as not delivered](#queued-messages); a new session resets the queue watermark.

Existing WebSocket `{type:"chat:event",payload:{agentId,event:ChatEvent},seq}` stays unchanged. Deduplicate rich events by `(agentId,sessionId,event.seq)`. Annex `seq` is the transport cursor.

Send `{type:"mobile:replay",epoch:"capabilities epoch",since:123}`. Replies use existing top-level `replay:start`, original event frames with `replayed:true`, and `replay:end`; each replay control frame includes `epoch`. Every `seq` from `fromSeq` to `toSeq` gets one frame, in order, and `count` is how many. Where there's nothing for this phone the frame is `{type:"seq:skipped",seq,replayed:true}`: advance the cursor and draw nothing. That's an event only watching desktops get, or one from an agent that has since exited. The first kind also comes live, as `{type:"seq:skipped",seq}`, to phones, and must advance the cursor in the same way. Invalid/stale epoch, cursor beyond lastSeq, events dropped for age or size, installation chat this phone could have read, or more than 2,000 skipped seqs produces top-level `{type:"replay:gap",epoch,oldestAvailable,lastSeq}`. Resnapshot chat and project state on gap. Buffer live events while applying a snapshot/replay and deduplicate; do not advance the cursor to a snapshot's lastSeq before its data has been applied.

Chat event definitions: src/shared/chat/events.ts. Driver capabilities: src/shared/chat/capabilities.ts. Existing snapshots/projects/agents: src/main/services/annex-server.ts. Read runtime state/driver capabilities before presenting steer/approval actions. Errors, cancellation, waiting_input, waiting_permission, turn_ended and session_ended remain normal rich events.

## Chat pages and overflow

One `GET …/chat` response is at most 8 MiB encoded, whatever `limit` asks for, because real TLS rejects a response over 16 MiB, and retrying the same page fails the same way.

**Pages:** newest events first, until the page is full. `truncated` says there's more, and `nextBeforeSeq` is where the next page starts. A page can hold fewer than `limit`. An event over 1 MiB has a preview, as for live tool output, and each page is worked out afresh from the transcript, so an event reads the same each time. It doesn't carry the appended note a live update can have.

**Nothing is skipped without saying so.** An event that still doesn't fit once nothing else on the page has taken room comes in its smallest form, at its own `seq`, with `truncated` set, so paging moves on:

| Event | Smallest form |
|---|---|
| `question_resolved` | Same type: `requestId`, `cancelled`, and `answers: {}`. The answers are on the desktop. |
| `permission_resolved` | Same type: `requestId`, `decision`, `by`, and `optionId` if short. |
| `user_message` that isn't queued | Same type: `messageId`, `clientCommandId`, `source`, `delivery`, `queuedWith`, short text, and its first `routed` part. |
| `tool_call`, `tool_call_update` | Same type: `toolCallId`, `status`, `kind` or `title`, `durationMs`, exit code, and a note in `content`. |
| Text and thinking output, `usage`, `notice`, and a question or permission request that's no longer pending | `{"type":"notice","data":{"level":"info","code":"event_omitted","message":"…","omitted":{"type":"…","originalBytes":N}}}`, with the event's `requestId`, `messageId` or `toolCallId` if short. |
| Anything else, including `queue_state`, `queue_removed` and a type added later | No smaller form. If it can't fit, the page is a 503. |

Fold a `question_resolved` or `permission_resolved` as usual: empty `answers` with `truncated` still means answered. A smaller form depends on what's pending, because that shares the page: read it again once less is pending and the event comes back whole. A request or question still pending is in the lists, so a tail copy with no room is simply left out.

**Queued rows are always there.** Every `user_message` a row in `queuedMessageIds` is built from comes on the page, however old, in `seq` order at the front of `events`, so `events` can jump in `seq` there. `nextBeforeSeq` doesn't count them, so you can see one again on an older page: match by `seq`. They're whole if they fit. Otherwise only their text is shortened, to share the room left, with `truncated` set: `messageId`, `queuedWith`, `source`, `delivery`, and every block and `routed` part stay. A queued row is never a stub. If that can't fit, it's a 503.

**What's pending is all or nothing.** A partial list would read as requests being answered.

1. Up to 1 MiB of permissions: each whole, or a preview within its cap.
2. Over that, every row is minimal: `requestId`, `toolCallId`, `toolName`, `title`, a `description` starting with the warning, and only its deny options, with `reject_always` only while `persistentApprovals` is on. A row with none of those can only be viewed. Approve is refused for all of them.
3. Over 4 MiB of minimal rows, or if pending questions, queued rows or an event with no smaller form can't fit, there's no page: 503 `{"error":"pending_overflow","pendingCount":N,"message":"…"}`. If whole rows are what doesn't fit, rows go minimal first.

A question is never shortened or sent without its text, so it stays whole or the page is a 503. The full question stays on the desktop.

**A 503 leaves a phone read-only.** On build 147 it keeps its cached state but sets `requiresResync`, which disables chat send, deny and question answers until a refresh succeeds, so the desktop has to reduce what's pending. It shows only "Desktop request failed (503): pending_overflow". A cold open shows unavailable, with Try again. A refresh recovers once it's smaller.

## Frames over the limit

No frame is meant to go over 8 MiB. Most have a bound of their own, in the sections here. These are the rest.

**`canvas:state`** over the limit comes with no `state`: `{"type":"canvas:state","payload":{"projectId":"…","stateOmitted":{"version":1,"reason":"frame_limit","bytes":N}}}`, and `"projectId":null,"scope":"global"` for the app's. Ignore a `canvas:state` with no `state`, or fetch the canvases through `snapshotTruncation.canvasPaths`.

**`frame:omitted`** is the last resort, at the `seq` the event would have had, live and on replay: `{"type":"frame:omitted","seq":N,"payload":{"version":1,"originalType":"chat:event","eventType":"agent_message","agentId":"…","sessionId":"…","eventSeq":N,"bytes":N}}`.

- Advance your cursor past it, as for any `seq`. A reader that doesn't know the type loses nothing else.
- It only stands in for `agent_message`, `agent_message_chunk`, `agent_thought` and `agent_thought_chunk`: text that changes no state. A new type is never added by default. Never an approval, a question, a queue change or a status.
- It isn't fetched for you. A later `agent_message` that fits is a normal event, with its whole text, so an omitted chunk is restored by its final message, which replaces it once.
- If that final message is itself over the limit, it's omitted too, and `turn_ended` still comes. **A phone then shows the earlier text as if complete, with no live warning, until a history read.** Clubhouse Go measured this on build 147 and on its main branch: the chat goes idle with the prefix. A read of `/chat` shows that message as a preview of about 256 KiB with a note, or a stub. The whole text stays on the desktop.

**Still sent whole.** A live `chat:event` carrying a `user_message`, `question`, `question_resolved`, `plan_document` or `queue_state` over 8 MiB goes as it is and is reported, because each holds facts that can't be left out. A `hook:event` with a very long `message` is the same. Up to 16 MiB, a phone receives it.

**Over 16 MiB, a phone can't receive it.** The transport closes the socket.

- Live, it's sent once. The phone reconnects, and the new connection's first `snapshot` has a `lastSeq` at or past it, so nothing brings it back.
- On replay it's never sent. A `mobile:replay` or `replay` from before it gets `replay:gap`.
- **Recovery depends on that fresh checkpoint on each connection, not on `replay:gap`'s `lastSeq`.** Clubhouse Go measured that build 147 and its main branch ignore `gap.lastSeq`: they close once, then adopt the next connection's snapshot. So every connection's first snapshot captures its cursor when that socket connects, including one joining a running build or waiting on a retry, and tests hold that in place. A phone that kept using an older snapshot would cycle with backoff.
- The event itself doesn't reach that phone. A question that size is a 503 on `/chat` while it's pending, so it's answered on the desktop.
- Each new event of that size closes the socket once more. Nothing re-sends the same one.

## Large tool output

A `tool_call_update` whose `chat:event` is over 1 MiB goes out as a preview, live and on replay:

- `toolCallId`, `status`, `durationMs` and `exitCode` are kept.
- `content` is the start and end of each block, with a plain note between them saying how much is omitted. `contentMode` is `replace`, so it replaces what you have rather than adding to it.
- A `diff` block too large to send becomes a `text` block, because part of a diff would read as the whole change.
- `rawOutput` is left out unless it's small. If no block was cut, a text block says it's a preview, because a client may ignore `truncated`. With no `content` at all, that note is the only `content`, with `contentMode: append` so what's shown stays, and only one update for a call carries it. After a desktop restart a call can get one more. These notes are in the tool's content, so on a client that collapses tool cards they're seen when a card is opened. The always-visible warning is the permission request's `description`, below.
- `truncated: {originalBytes}` is the whole event's size.

The transcript on the desktop is whole. `GET …/chat` still returns the full event, so this recovers the output only if the whole response fits in what you can receive. With `fullEvents` in capabilities, fetch one event whole instead (see "The whole of an event"). Permission requests have their own rules, below. Other `chat:event` types aren't bounded yet (#2673).

Conditions from Clubhouse Go's tests on build 147, for any later change here: a preview must keep the id and final status, and must replace rather than append. A frame may only be left out entirely if it carries no critical fact, so never a permission, question, queue or status frame.

## Large permission requests

A permission request over 256 KiB is too large to review on a phone, wherever it arrives. For a `chat:event` `permission_request`, and `pendingPermissions` in `GET …/chat`, a phone gets:

- `description` starting with the warning below, so it's the first thing shown. `content` is one text block starting with it too, then a preview.
- `rawInput` with only its small plain fields, such as the path. `requestId`, `title`, `toolName`, `toolCallId` and `options` are kept. `truncated: {originalBytes}`.

The warning is: "Incomplete input: this request is too large to show in full here. Review it on the desktop to approve it. You can still deny it here." That last sentence is only there when a phone has a deny it supports: `reject_once`, `cancel_turn`, or `reject_always` while `persistentApprovals` is on. With none of those it's: "Incomplete input: this request is too large to show in full here. Review it on the desktop." The refused approve's message follows the same rule.

**Approve is refused:** `chat.permission` with anything but a deny option answers 409, `status:"rejected"`, `error:{code:"incomplete_representation",message}`. Denying still works. Full review is on the desktop, and the pending call itself is never changed. Approve is also refused when the desktop can't establish you were shown the whole request: one left pending across its restart, unless the whole original request, options included, is at most 4 KiB, which is whole on every path. It's refused too if the options the agent would act on aren't the ones you were sent.

**Approving after fetching it whole (#2731):** a desktop with `fullEvents` in capabilities lets a phone fetch the request and then approve it. Fetch it as described in "The whole of an event", below, and keep the response's `digest`. Then send `chat.permission` with `reviewedDigest` set to that digest. The approval is taken when all of these hold, and refused with `incomplete_representation` otherwise:
- this same paired device fetched the request, since the desktop last started and since it was last paired;
- the request still pending is exactly what it fetched;
- the options the agent would act on are the ones in the request.

The record is in memory, so after a desktop restart, fetch it again.

**The `tool_call` for it:** over 256 KiB, a `tool_call` keeps its id, title, kind, status and locations. Its `rawInput` has only small plain fields, its `content` starts with a text note saying it's a preview, then a preview of any content, and it has `truncated: {originalBytes}`.

**All pending, together:** the permissions in `/chat` total at most 1 MiB. Past that each gets a share, and one forced below its own cap counts as incomplete, with the same warning and refusal. None is ever left out.

**Paths that draw no card** (`hook:event`, outer `permission:request` and the snapshot's `pendingPermissions`) carry at most 64 KiB of `toolInput`: its small plain fields, and `toolInputTruncated: {originalBytes}`. `POST …/permission-response` refuses `allow` with 409 `incomplete_representation` for a call that's over that. `hook:event` keeps `detailedStatus`.

## The whole of an event

Capabilities `fullEvents: {version:1, path, maximumBytes, approvalField:"reviewedDigest"}` (#2731). Any `chat:event`, or event in `GET …/chat`, that came with `truncated` can be fetched whole:

`GET /api/v1/mobile/agents/{agentId}/chat/events/{seq}?sessionId={sessionId}`, with pinned mTLS like `/content`.

It answers `{"version":1,"agentId":"…","sessionId":"…","seq":7,"digest":"sha256:…","event":{…}}`, where `event` is the original from the desktop's transcript.

Errors:
- 400 `invalid_query`: the seq or `sessionId` is missing or bad.
- 404 `agent_not_found` or `event_not_found`.
- 413 `event_too_large` with `bytes` and `maximumBytes`: the response would be over `maximumBytes`, 32 MiB.
- 403 `client_certificate_required` or `authorization_revoked`.

It's an HTTP response, not a frame, so it isn't held to the socket's 16 MiB. A permission request's `digest` is what `chat.permission` takes as `reviewedDigest` (see "Large permission requests"). Treat the digest as opaque: send back exactly what you got, and fetch again rather than reuse one from before a restart or a new pairing.

Fixtures: `chat-full-event.json` has the fetch, approve refused before it, refused with another digest, taken with the fetched one, and the 400 and 404 errors. `fullEvents` is in `capabilities.json`, and `chat-permission-incomplete.json` has the preview a phone is sent first.

Events over 16 MiB that carry a fact that can't be left out (a `user_message`, `question` or `plan_document`, for example) still close the socket, as in [Still sent whole](#frames-over-the-limit). Nothing is built for them: a check of `clubhouse.annex.frames.over_limit` on 2026-11-13 found no `sent_over_limit`, only one `fallback`. If one is ever reported, that's a new issue.

## Rich chat content and previews

`GET /api/v1/mobile/capabilities` adds `richContent: {version:1, enabled:boolean, maximumBytes:8388608}`. Enabled mirrors the desktop `richChatContent` setting, which is on unless saved off or the settings file can't be read (Settings > Agents & CLIs > Rich chat content).

`GET /api/v1/mobile/agents/:id/chat` adds `canStart:boolean`, true only for a known non-disposed durable that is neither running nor starting. Mobile uses it for explicit Wake and wake-with-message; commands retain their existing mTLS/idempotency semantics.

`GET /api/v1/mobile/agents/:id/content?mediaRef=<sha256.ext>` reads a stored image; alternatively `?path=<agent-relative-or-absolute-path>` uses the desktop file-preview policy. Exactly one selector is required. All responses require the pinned mobile client certificate, a known agent and the setting. Authorization is rechecked after IO. There is no remote URL fetch, shell/reveal action, custom root or bearer-only access. Errors return bounded `content_unavailable`/authorization responses without logging paths or bytes.

### Absolute paths: `contentRoots` and `contentAnyPath`

The chat snapshot (`GET /api/v1/mobile/agents/:id/chat`) adds `contentRoots: string[]`, the agent's folders: its working folder or worktree first, then its project, its chat media folder and the live session's output folder (`agentFolders` in `chat-files.ts`). Relative paths resolve against the first. The list is empty while rich content is off, or when the folders can't be found. Older desktops omit the field: offer relative paths only.

Since #2478 the snapshot also carries `contentAnyPath: boolean`, true while rich content is on. The desktop then serves any absolute path that resolves to a regular file the desktop user can read, wherever it is, as desktop file chips do: an agent with a terminal could copy the file into its project anyway, so a folder allowlist only added friction. A phone that sees `contentAnyPath: true` may offer a link for any absolute path. Without it (older desktops), offer absolute paths only when they equal a root or start with a root plus the host's path separator (compare whole path segments, so `/a/proj` does not cover `/a/project`). Roots are host paths: on a Windows desktop (`ptyHost.platform` is `win32`) they use drive letters and backslashes, and match case-insensitively.

Either way the desktop resolves every requested path, symlinks included, and refuses what it can't serve (missing, not a regular file, network and device paths), so a link can still come back `content_unavailable`.

We chose roots in the snapshot over marking servable paths in each `tool_call` event. Marking paths would mean finding and stat-ing paths in every tool event on the event path, and older events in history would carry no marks.

Response metadata follows desktop previews: kind (`text`, `image`, `video`, `audio`, `pdf` or `other`; `pdf` since #2478, detected by its `%PDF-` header, with `mimeType` `application/pdf`), name, optional mimeType/text/truncated/tooLarge, and optional base64 binary. Binary is capped at 8 MiB to fit the existing 16 MiB mobile HTTP limit. Cache-Control is no-store. The desktop's symlink, regular-file, type and size policy is reused.

The opt-in process-local `CLUBHOUSE_ANNEX_BIND_ADDRESS` accepts only an existing non-loopback IPv4 interface address. It conflicts with LOOPBACK_ONLY, disables Bonjour and permits EPHEMERAL only with an isolated USER_DATA profile. No default setting is changed. Configuring source is not permission to start that listener; physical tests need specific approval. Normal existing desktop Bonjour publication remains available for an approved LAN test.

### User images in chat (#2453)

Images in a `user_message` (sent from the phone through [image attachments](#image-attachments), or from the desktop composer) reach Annex clients as `{type:"image", mimeType, mediaRef?, width?, height?, path?}`, both in live `chat:event` frames and in `/chat` snapshots. Annex never sends a desktop path or inline base64 in `user_message`: `path` is cut to the bare file name, `data` and `data:` URIs are dropped, and file blocks keep only their name (`{type:"file", path:"notes.txt"}`).

`mediaRef` points at a copy the desktop stores in the agent's media folder when the message is sent, whatever the `richChatContent` setting. Reading it uses the same `GET /api/v1/mobile/agents/:id/content?mediaRef=` as tool images, so **it follows the `richContent.enabled` gate**: with the setting off, `/content` refuses and the phone shows its own local copy (it has the bytes it uploaded) or a placeholder. Turning the setting on later makes earlier images readable, because the copy was stored anyway. Messages sent before this change, and images whose copy couldn't be stored, have no `mediaRef`: show a placeholder with the name.

## Chat links

Capabilities `chatLinks: {version:1, path, maxEntries:500, cursorParam:"cursor"}` (#3208, #3718). A link in an agent's message can name a file, a folder, or nothing. `/content` only reads files, so a folder comes back `content_unavailable` there; a missing file returns 404 `{error:"content_unavailable",code:"not_found"}`. This route says which it is, and lists a folder:

`GET /api/v1/mobile/agents/{agentId}/link?href={href}`, with pinned mTLS like `/content`.

`href` is the link as the agent wrote it, percent-encoded once more for the query the way `encodeURIComponent` does it: `Some%20Folder/` is sent as `href=Some%2520Folder%2F`, and `C++ notes.md` as `href=C%2B%2B%20notes.md`. Encode `+` as `%2B`: the desktop reads the query as form data, so a bare `+` becomes a space. In Swift, `URLComponents.queryItems` leaves `+` as it is, so build the string yourself and set `percentEncodedQuery`. The desktop resolves it as it does a chat link on the desktop (`resolveChatLink` in `chat-files.ts`): relative links against the agent's worktree, absolute paths and `file:` URLs as they are, percent-decoding tried too, a `#heading` dropped, symlinks resolved. A folder with or without its trailing slash answers the same. Like `/content` there is no folder allowlist ([Absolute paths: contentRoots and contentAnyPath](#absolute-paths-contentroots-and-contentanypath)): any path the desktop user can read counts.

It answers 200 with one of:

- `{"version":1,"type":"file","path","name","kind","size"}`: `kind` is a [preview kind](#rich-chat-content-and-previews) (`text`, `image`, `video`, `audio`, `pdf` or `other`). Read it through `/content?path=` with `path`.
- `{"version":1,"type":"directory","path","name","entries":[{"name","kind","size?"}],"truncated"}`: `kind` is `file`, `directory`, `symlink` or `other`, and `size` is on files only. Symlinks are listed as themselves, not followed: send `path` plus the name back here to find where one goes. Entries are sorted by name, at most `maxEntries` of them; `truncated: true` says the folder has more (which ones were left out is arbitrary).
- A folder over `maxEntries` is read a page at a time. A page holds the first names in sort order after `cursor`, and when `truncated` is `true` it carries `cursor`: send it back as `&cursor={cursor}` for the next page. The cursor is the last name listed, so a page is never skipped or repeated when the folder changes between requests, though what was added or removed meanwhile shows or not by where it sorts. A folder of more than 200,000 entries answers `entries: []`, `truncated: true`, `tooManyEntries: true` and no `cursor`; browse it with `projectFiles` if it is inside the project. A bad `cursor` (not one the desktop sent) is 400 `invalid_query`. Older desktops have no `cursorParam` and ignore `cursor`.
- `{"version":1,"type":"missing","error":"not_found"}`: nothing is there (the error field is additive, #4318).
- `{"version":1,"type":"not_allowed"}`: the desktop won't look or can't read it: a network or device path (`\\host\share`, `//host/share`, `\\?\`, `/net/…`), a `file:` URL for another host, an `href` over 1024 characters, a path the desktop user can't read, a folder whose listing can't be read, or something that is neither a file nor a folder.

`path` is the desktop's real path, in the host's form (backslashes on Windows).

Errors:
- 400 `invalid_query`: no `href`, an empty one, more than one, or another parameter.
- 404 `agent_not_found`, or `content_unavailable` while `richContent.enabled` is false.
- 403 `client_certificate_required` or `authorization_revoked`.

The same rules as `/content` apply: the pinned client certificate of a paired phone controller, a known agent that isn't disposed, the rich content setting, and authorization and the setting rechecked after the read. `Cache-Control` is `no-store`. Paths are never logged or sent to telemetry. Older desktops have no `chatLinks` capability and answer this route 404 `not_found`; fall back to `/content` there.

A paired desktop uses `/stat`, `/content?path=` and this route for a remote chat's file chips, their previews and its file links (#4668): a file opens in a read-only preview read from the host. It has no Open in Files or Reveal there (both act on that desktop's own files), and a folder link shows nothing.

## Chat file candidates

Capability `chatStat: {version:1, path:"/api/v1/mobile/agents/{agentId}/stat", maxPaths:200}` advertises
`GET /api/v1/mobile/agents/{agentId}/stat?path={candidate}&path={candidate}`.
Encode each candidate as a query value. One to 200 nonempty paths, each at most 1024 characters,
are required; extra parameters or an oversized batch return 400 `invalid_query`.
The cap is the desktop `MAX_STAT_PATHS`. Resolution uses `statChatPaths`, relative to the
agent's cwd, with the existing local-file read policy and symlink handling.
The response is `{version:1, paths:[{path, exists, kind?}]}`, in request order.
Only readable regular files have `exists:true`; `kind` is the desktop preview kind.
No contents, sizes, resolved names or refusal details are returned.
Authentication, rich content setting, agent lookup, post-read authorization checks,
and `no-store` match `/link` and `/content`.

Use `chat-file-detection.json` from the shared contract fixtures for candidate detection,
then show chips only for existing files. Its expectations are candidates before stat.
Extensions start with a letter. Bare names require a letter/underscore-led stem of at least
two characters and an extension of 2–10 alphanumeric characters; numeric version suffixes
are not extensions. The desktop runs its detector against this fixture.

A subsequently missing `/content` target returns 404 `{error:"content_unavailable",code:"not_found"}`;
refused paths retain `content_unavailable` without a code. The legacy error stays unchanged for existing phones; newer phones branch on the additive code. Missing `/link` targets retain
200 `type:"missing"` and add `error:"not_found"` for compatibility.
The reserved 404 `{error:"content_unavailable",code:"expired"}` identifies retained deliveries removed by cleanup;
retention integration is deferred to #4317. Generic refusals never claim a file is missing.
`chat-stat.json` captures stat and missing/refused content responses.

## Headless run transcripts

`GET /api/v1/mobile/agents/{agentId}/run-transcript?op=…`, with pinned mTLS (a bearer token is 403 `client_certificate_required`). The transcript of a headless run, read from the host's run records with the readers its own run views use (#4668). `agentId` is a run the host knows (a durable agent, a tracked quick agent, or a quick run it recorded) and only letters, digits, `_` and `-`; anything else is 404 `agent_not_found`.

- `op=full`: the whole transcript text (JSON lines).
- `op=info`: `{totalEvents, fileSizeBytes}`.
- `op=page&offset=N&limit=M`: `{events, totalEvents}`, with `limit` from 1 to 1000.
- `op=from&cursor=N`: `{events, cursor, skipped, more, reset}` from a byte cursor, the run monitor's reader.

The answer is `{version:1, op, result}`, with `result` null when the run has no record. Any other query is 400 `invalid_query`. An answer over 16 MiB is 413 `transcript_too_large`: it is refused, never cut short. The record is read only as a regular file with one link in the host's run records folder, through the descriptor it was checked on: a record that is a link, a hard link, a folder or any other kind of file is 404 `run_record_unavailable`, and none of it is sent. Authorization is checked again after the read (403 `authorization_revoked`). A paired desktop uses this for a remote run's transcript views.

## Project files

Capabilities `projectFiles: {version:1, route, operations, scopes, read, list, errors}` (#3718). A paired phone can browse a project, or one agent's worktree, and read any file in it a chunk at a time, without an agent-authored link. This is the read half of the route every paired controller uses; it adds no grant, and the writes on that route are not part of this contract. Desktops older than the capability answer the route 404: keep the bounded `/content` preview and `/link` listing there.

`POST /api/v1/projects/{projectId}/files/operation`, pinned mTLS, JSON body `{op, path?, agentId?, root?, ...}`. Without `agentId` the root is the project; with it, that agent's worktree. `root` is optional: send the root a previous answer was read under and the desktop refuses a changed one with 409 `stale_target`. `path` is relative to the root, or absolute inside it. A path that resolves outside the root (a `..`, or a symlink out) is 403 `path_denied`: the real path is checked, and nothing resolves on the phone. Authorization is checked again after the read: a pairing revoked meanwhile is 403 `authorization_revoked`, and nothing is returned.

- `capabilities`: the limits.
- `stat`: `{size, isDirectory, isFile, modifiedAt, version}`.
- `read` with `offset` and `length`: one chunk, `{session, name, mime, encoding:"base64", data, offset, length, total, eof, truncated, next?, version}`. `length` is at most `read.chunkBytes` (256 KiB), `offset` at most `read.maxFileBytes`, and a file over `read.maxFileBytes` (64 MiB) is 400 `too_large`. The first request (`offset` 0) opens a read session; send its `session` and `version` back on each later chunk. `next` is where the following chunk starts and `truncated` is `!eof`. A session reads at most `maxFileBytes` in all and lasts `sessionTtlMs` after its last use; more than that is 400 `session_budget`. If the file changed since `version`, whatever the change, the answer is 409 `changed`: start over from offset 0; chunks of two revisions are never joined. `"align":"utf8"` ends a chunk between characters, so each text chunk decodes alone; the chunk may then be up to three bytes shorter than `length`, and the next one starts at `next`. Without it, chunks are exact byte ranges: join them before decoding. A file is bytes: an image, a PDF or a file with NUL bytes reads the same way, and `mime` is set from the extension for images, PDF, audio and video only: any other file is `application/octet-stream`, so treat it as text by its `kind` from `/link` (or its name), not by `mime`.
- `list` with `cursor` and `includeHidden`: `{entries:[{name,path,isDirectory,kind,size?}], version, truncated, cursor?}`, sorted by name, at most `list.pageEntries` (500) per page. `kind` is `file`, `directory`, `symlink` or `other` (a symlink is listed as itself, not followed); `size` is on files only. `truncated: true` comes with a `cursor` to send back. The cursor is bound to the folder's contents: if a name was added, removed or changed from file to folder since, the answer is 409 `changed`; list again from the start. Hidden entries (a leading dot) are left out unless `includeHidden` is true.

A file from a chat's `/link` answer inside the agent's worktree can be read with its `path` and that `agentId`. One outside it (a link may name any readable file) is only reachable through `/content`, as before.

Other errors: 400 `invalid_path`, `invalid_range`, `unsupported` (not a regular file or folder); 404 `ENOENT`; 404 `project_not_found`; 409 `stale_target`. File contents and paths are never logged or sent to telemetry.

### Remote file limits and large saves

**Large saves are desktop-only.** `capabilities.largeSaves` is
`{version:1, phoneAllowed:false, desktopOnly:true}`. The phone `projectFiles`
contract advertises only `capabilities`, `stat`, `read` and `list`; it does not
advertise `saveBegin`, `saveChunk`, `saveCommit`, `saveStatus`, `saveAbort` or
`saveCheck`. Phones must not use these staged-save operations. The transport
may refuse a request or expose only the older generic route; reachability does
not declare phone support. The limits and refusal codes below describe the
existing paired-desktop save protocol, not an additional phone capability.

The ordinary remote write limit is 512 KiB (`ANNEX_FILE_LIMITS.writeBytes`). Larger saves use staged writes, up to a hard maximum of 8 MiB (`ANNEX_FILE_LIMITS.stagedWriteBytes`); saves above that are refused. The review/preview limit is 64 MiB (`ANNEX_FILE_LIMITS.reviewBytes`). These constants are in `src/shared/annex-files.ts`. Staged saves are available for eligible files on macOS, Linux and Windows. Opening a remote computer's file in a local external editor is unsupported.

Large saves fail closed when the host cannot safely save the file. Refusal reasons include:

| Reason | Codes |
|---|---|
| Not a regular file | `unsupported_not_regular_file` |
| A linked or unusual path | `unsupported_hardlinked_file`, `unsupported_linux_no_follow_path`, `unsupported_linux_noncanonical_path`, `unsupported_windows_reparse_point`, `unsupported_windows_noncanonical_path` |
| Filesystem lacks needed native support | `unsupported_linux_native_filesystem`, `unsupported_windows_native_filesystem` |
| Access denied | `unsupported_linux_access_denied`, `unsupported_windows_access_denied` |
| Required native component unavailable | `unsupported_linux_native_save_backend`, `unsupported_windows_native_save_guarantees` |

Other ownership, permissions or metadata constraints can also refuse a save. These codes come from `annex-staged-file-saves.ts`, `linux-staged-file-io.ts` and `windows-staged-file-io.ts`; they are not an exhaustive list. A refused save leaves the host file unchanged and the desktop keeps the draft open.

## Who sent a message

How a phone shows `user_message`, so it matches the desktop's chat (`messageDisplay` and `findSenderAgent` in `src/shared/chat/message-routing.ts`, `agentAvatarSpec` in `src/shared/agent-avatar.ts`). `sender-identity.json` has a case for each row here, with what the desktop's code draws for it.

### Reading a message

Decide who it is from in this order. The first match wins.

| Message | Reads as |
|---|---|
| `routed` includes a human artifact comment | Show the parts in order. The comment belongs to you, even on a wake mission. |
| `source` is `user` or `annex` | You. The text is never parsed, whatever it looks like. |
| `source` is `voice` | You, spoken: "you · Spoken". Words said to the Dispatcher in a voice call on the desktop. The text is never parsed. |
| `routed` has parts | One entry per part, in order. |
| `source` is `system` | Clubhouse. |
| `source` is `group_project` | "Group project", no avatar. |
| `source` is `shoulder_tap` | Parse `content` (below): the sender `user` means you. |
| Anything else | Parse `content`. A `mission` with no tag is you. |

**Parsing** is only for older transcripts and deliveries with no `routed`; new messages from agents and Clubhouse carry it. Each line is a prefix on `content` text. The sender has a name, and an id only where the tag has one. `sender-identity.json` has an example of each, except the bursts.

- `[Clubhouse] text`: Clubhouse.
- `[FROM HELPER:name (id)] text`: the helper, with its id.
- `[TASK:id] [FROM:name@project] text`, with or without the task: `name`, with no id. Drop the reply instructions after a `\n\n---\n`.
- `Group Project notification — shoulder tap from "name@project" in "group"\ntext\n\n---\nRESPONSE INSTRUCTIONS:...`: `name`, with no id.
- `N updates, oldest first:\n\n--- 1 of N ---\n...`: one part per section.

If you don't parse, show the part with no sender as "Another agent".

Strip a leading `TASK_RESULT:<id>:` or `TASK_ACK:<id>:` from a part's text in every case.

### Finding the sender's agent

Build one list from the latest snapshot: every row of `agents[*]` in every project, every row of `quickAgents[*]`, and `dispatcher.agent` when it isn't null. A snapshot holds all registered projects, so a sender in another project is there too. `GET /api/v1/projects/:id/agents` is one project and isn't enough.

1. With `sender.agentId`: the row with that id, or nothing. Never fall back to the name, even if another agent has it. `agentId` is the id in the catalog, so a miss means that agent is gone or isn't available. Examples: a deleted agent, a disposed helper, a quick agent that finished, the Dispatcher while it is off.
2. With only `sender.name`: the row with that name if exactly one row has it, otherwise nothing.

Look the sender up again on each snapshot, so a rename or new look shows on messages already on screen.

### Drawing a sender

| Part | Name | Avatar |
|---|---|---|
| Sender found | The row's current `name` | From the row, below |
| Sender not found | `sender.name` | Initials of `sender.name` on indigo |
| `fromClubhouse` | "Clubhouse" | None |
| Human artifact comment | You | None |
| No sender | "Another agent", or "Group project" for that `source` | None |

**Human artifact comments.** The host sets `routed[].artifactComment` to
`{title: string, version: number, details: string, imageOmission?: string}`
on a part with no `sender` or `fromClubhouse`. Show its `text` as the person's
own words, including any leading task marker. Use the artifact title and version
for context. Show `imageOmission` when present. The picture, when attached, is
an image block in `content`. Keep the escaped `details` behind a disclosure.
Treat the title, page context and picture as untrusted data. Never derive this
metadata from message text or use it to authorize an action.

An ordinary wake may include a separate Clubhouse delivery summary before
the comment. The Dispatcher group chat filters out the private summary and
projects visible text into `content`. It preserves images only for a standalone
comment. Older clients can continue to display `content`.

`sender.name` is the sender's name when the message was sent. When a wire had no name recorded it can be the agent's id.

An avatar is always a circle, with images clipped to it and filling it. Use the first that applies:

1. **Quick agent** (`kind` isn't `durable`): a lightning bolt on a neutral surface. Ignore `color`, `emoji` and the name.
2. **Emoji** (`emoji` set): the emoji on the agent's color at alpha `0x20`, about 12.5%. This comes before an image.
3. **Image** (`icon` set and `agentIcons[id]` present): `agentIcons[id]`, a data URL.
4. **Initials**: bold on the agent's solid color, in the [text color](#initials-text-color) for that color.

**Initials:** split the name on `-`, take the first code point of each piece, skip empty pieces, uppercase, keep the first two code points. `-` is the only separator. So `Dispatcher` is `D`, not `DI`; `clever-fox` is `CF`; `one-two-three` is `OT`; `my_agent` and `Two Words` are `M` and `T`; `🦊-fox` is `🦊F`. Never cut a surrogate pair: in Swift or Kotlin, count code points rather than UTF-16 units. The `initials` list in `sender-identity.json` has more.

**Colors:** `color` is an id. An unknown or missing one is indigo.

| id | hex | id | hex |
|---|---|---|---|
| `indigo` | `#6366f1` | `violet` | `#8b5cf6` |
| `emerald` | `#10b981` | `orange` | `#f97316` |
| `amber` | `#f59e0b` | `teal` | `#14b8a6` |
| `rose` | `#f43f5e` | `cyan` | `#06b6d4` |

#### Initials text color

The text color comes from the background, with no field on the wire. `initialsTextColor` in `src/shared/agent-avatar.ts` is the desktop's copy, and every place the desktop draws initials on a solid agent color uses it. For a background `#rrggbb`:

1. For each channel, `c = value / 255`, then `c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ^ 2.4`.
2. `L = 0.2126 * r + 0.7152 * g + 0.0722 * b`.
3. `onWhite = 1.05 / (L + 0.05)` and `onBlack = (L + 0.05) / 0.05`.
4. Draw `#ffffff` when `onWhite >= onBlack`, otherwise `#000000`.

These are exactly white and black, not a theme's light and dark, so one of them always reaches at least 4.58:1. Every color in the table above gets `#000000` today. `colors[].initialsText` in `sender-identity.json` has the result for each color. This covers initials on a solid color only: an emoji's tinted background and images are unaffected.

### Laying out a message

- **You:** on the right, in a filled bubble, labelled "You".
- **Others:** on the left, one entry per part: the avatar, then the name above an unfilled bubble with a neutral hairline border. Parts of one message stay together, even with different senders. The active agent's replies aren't in this layout.
- **Color:** agent color appears only in the avatar. Don't tint bubbles, borders, names or message backgrounds with it. The desktop fills your bubble with a neutral surface and draws the others with no fill and a 1px neutral border, so the fill alone says who wrote it.
- **Long messages:** see [Chat reading rules](#chat-reading-rules). Desktop folds a part with a newline or over 120 characters to a three-line preview in its bubble, with a Show more control under it; Clubhouse-Go shows routed parts as their own bubbles with their own Show more (per its owner's check of the current app).
- **Text:** a part with a `sender` is Markdown. A Clubhouse notice or a part with no sender is plain text.

### Chat reading rules

Desktop and phones apply the same rules to a busy transcript (#2664). They are computed on the client from existing events, with no contract change. Chronology is always preserved.

**What groups.** A run of adjacent groupable items with at least 2 counted items becomes one expandable row, for example "Made 6 tool calls". With fewer than 2, the item shows as its normal row.

- Counted: a top-level `tool_call` that hasn't failed, didn't exit non-zero, has no open permission request and shows no images. A routed message never counts on desktop (#3614): it stays out of every group and splits the tool calls around it into separate groups. Clubhouse-Go already shows routed parts as their own bubbles outside activity runs.
- Carried: a thought, and a finished, non-streaming `agent_message` with no text. These stay in the group, in order, uncounted, and only when something counted follows. Otherwise they show after it.

A group's identity is its first item's id, so it survives growing. Its rows aren't built until it opens, and each keeps its own open state.

**What breaks a group and always stays visible.** An `agent_message` with text, and one still streaming even with no text yet; the user's own message; a question, plan, error, every notice, a turn end and a subagent card; a failed tool, a command that exited non-zero, a tool awaiting approval and a tool with visible images; a routed message; a change of subagent id. A tool that later fails or needs approval leaves its group and splits it. Compaction stays one notice row, in progress and then settled.

**Failed output.** The row, exit status and error always show. Output of 6 lines or fewer starts open. Longer output starts closed with its last line showing. Blank lines, including lines of only whitespace, are left out of both the length and that last line, on the desktop and in Clubhouse-Go#217. The user's toggle wins.

**Navigation stops.** One stop per item, never merged, landing on the item's top:

- an `agent_message` with no `subagentId` and non-empty text once the task marker is stripped (`messageId`), which counts while streaming once it has text, and includes slash command output
- a `plan_document` (`planId`)
- a `question` (`requestId`)
- a routed message (`messageId`) on desktop. Whether Clubhouse-Go treats routed messages as stops is not yet verified.

Tools, thoughts, the user's messages and subagent work aren't stops, and a stop is never inside a group. Previous goes to the top of a stop partly scrolled past, otherwise the stop before. Next goes to the first stop below the viewport's top.

**Reading position.** The anchor is the first row reaching into the viewport and its offset, identified by key. It is restored after streaming, expansion, history loading, a window move or a layout change.

**Following and Latest.** The bottom means within 16 of the end. An upward scroll of more than 1 stops following, even inside that band, and Latest shows while paused there. At the true bottom with every row mounted, following resumes and Latest hides, whether the reader scrolled there or content shrank, with no scroll event. Latest shows only when not following or when later rows aren't mounted, and an explicit Latest resumes following.

**Platform differences.**

| | Desktop | Phones |
| --- | --- | --- |
| Routed message | Its own bubble, never in a group and a navigation stop; folded to a preview with Show more when it has a newline or is over 120 characters, shorter ones show in full | Its own bubble with its own Show more (Clubhouse-Go); navigation stops not yet verified |
| Single routine item | Its normal row | Compact |
| Routed attachments | Shown on the message | Counted in the summary |
| Finished thoughts | Carried in a group | Finished system messages stay as boundaries, because the wire has no reliable thought marker |
| Bottom tolerance | 16px | 16pt initial tolerance |
| Plans as stops | A plan row | A `plan_document` reaches the phone as an assistant message, so it stops there |
| Previous and next | Buttons, and Cmd+Opt+Up/Down (Ctrl+Alt off macOS) | Touch controls |
| Sender faces on a closed activity row | None. The label names the first two senders, then "and N others" | Clubhouse Go keeps the first three unique sender faces, then a count of the rest |

Tool images break a group on both. Phones have no subagent rows.

**On Clubhouse Go's main, not in a phone build yet.** Clubhouse-Go#217 merged at `edab44e` with these shared rules, but they aren't in a phone build yet: the long failed output fold (status or exit code, with a last-line preview), and telling the true bottom from paused near the bottom for Latest. The evidence so far is from the Mac and the simulator only, with no test on a phone by hand.

### Queued messages

There is **no `user_message` when a queued message is delivered**. Delivery is only `queue_state`, so a burst's combined parts exist only if you build them from the queued events. `queued-bursts.json` has each case below as the real runtime emits it.

**Building the row.** On `user_message` with `delivery: "queued"`, the row's id is `queuedWith`, or `messageId` when there is none.

- **Joining:** if that row exists, append this event's `routed` parts and content to it. A join has its own `messageId` and no `queue_state` of its own, and only the row's id appears in `queuedMessageIds`.
- **Missing target:** if the row doesn't exist, as when a page starts mid-burst, create it under the `queuedWith` id. Later joins and its `queue_state` then find it.
- **No `routed`:** an event without it is parsed, so the parts stay in step with the content.

Only MCP messages join, and only an MCP row at the end of the queue. `queuedWith` means nothing on any other `delivery`: treat that event as a normal message. `user_message` in `chat-events.json` has `queuedWith` with `delivery: "steer"` so that a decoder sees every optional field. The runtime never sends that combination.

**Delivery of a runtime-owned queue** follows `queue_state`:

| `transition.status` | What to do |
|---|---|
| `queued` | The row waits. |
| `dispatching` | Move it into the timeline, so it comes before that turn's output. |
| `delivered` | The send resolved. Don't assume this comes before `turn_started`. |
| `failed` | Mark it not delivered, and don't retry: the provider may still have acted on it. |
| `removed` | Drop it (with `queue_removed`). |

`delivered` and `failed` also move a row still in the queue, for when its `dispatching` was cut off. For a row already in the timeline they only update its state. A `queue_state` naming a row you don't have changes nothing.

`queuedMessageIds` is the whole queue on every event. A row a newer list has dropped is no longer queued, even if you missed why, so a missed event is not a reason to use `turn_started`. After a `replay:gap`, reload the chat and apply its `queuedMessageIds`.

**The `turn_started` exception.** Some rows have no `queue_state` at all: a provider-held queue (capability `queue: "native"`, where `delivery: "queued"` comes with no queue events), and older desktops or transcripts (no `events.queueState` in capabilities). On `turn_started`, consume the oldest row that no `queue_state` has named, in `transition.messageIds` or `queuedMessageIds`. A runtime-owned row is always named before its turn starts, so this never takes one. Don't require `trigger: "queued"`: older transcripts drained their queue with `prompt`.

**System turns.** A `turn_started` with `trigger: "system"` consumes no row, including under the exception above. It is the agent's own work (`/compact`, a permission or question with no turn open, an agent starting on its own), so the row stays for the next turn that isn't `system`. `systemTurn` in `queued-bursts.json` shows this on a provider-held queue, with `rowId` naming the row that stays.

**Settling.** When the run that held a row is over, the row becomes not delivered. This covers rows still queued, named or not, and rows at `dispatching` with no `delivered` or `failed` yet. They go at the end of the timeline. It happens on:

- **`session_ended`.**
- **A new run in the same session:** a `session_started` whose `sessionId` is the one already on screen. That is normally `resumed: true`, but the desktop doesn't check the flag. After a crash no `session_ended` comes first, so this is the only event that settles the row.
- **History of a dead session:** after building the view from a transcript that nothing runs now, which may stop without a `session_ended`. The desktop does this in `settleDeadSession`. On a phone, the signal is `readOnly: true` on the chat snapshot.

A `session_started` with a different `sessionId` is a new conversation: start from an empty view, with no rows carried over. If `delivered` arrives for a row after it settled, the send did resolve, so clear the mark.

For a native queue this is best evidence, not proof. The CLI's queue dies with its process and no turn opened for the row, but a CLI that folded the message into a running turn without opening a new one would make the label wrong. A row at `dispatching` is similar: its send never reported back, so the provider may have received it. Don't retry either one. The desktop adds `Not delivered` to the message's label line (`You · Not delivered`), with no other styling.

**Matching is by id only, never by text.** Two sends with the same words are two messages, so a `user_message` with the same text as a row leaves the row alone. If a `user_message` with another `delivery` arrives with the same `messageId` as a row, it replaces the row. The runtime doesn't send one today.

The desktop's chat follows this section too (`foldChatEvents` in `src/renderer/stores/chatFold.ts`). It acts on `transition` alone and doesn't compare `queuedMessageIds`, because it reads every event in order and has no replay gap to recover from.

## Review clarifications

- Transport loss does not cancel an accepted command. Reconnect and retry its exact commandId within the receipt window. Use chat.interrupt or agent.stop to cancel work deliberately.
- `failed/start_cancelled` means a stop or Annex shutdown interrupted startup; the process may briefly have existed. Reconcile agent state, and never treat this as a no-effect rejection.
- `rejected/authorization_revoked` means peer trust or the server epoch changed before a command reached its next side-effect boundary. Authorization and runtime identity are rechecked after asynchronous prerequisites.
- Mobile replay fills interior holes (events purged when an agent exits, and ones only watching desktops get) with `seq:skipped`, and answers replay:gap only for what the phone should have had. Legacy replay behavior remains unchanged.
- A paired mobile certificate is a full Annex controller identity, not a restricted role. Its certificate pin applies across legacy routes too, but those routes retain their existing controller powers. Enrollment UI must describe that trust; no persistent enrollment is performed by this implementation work.

### Pairing review, self-revocation and recovery

The existing `pairing.sessionRevokePath` remains `/api/v1/mobile/pairing`. `pairing.selfRevoke` adds `{version:1,reviewPath:"/api/v1/mobile/pairing",method:"DELETE",reviewTtlMs:60000}`. On the existing human self-remove click, a new client first sends authenticated direct `GET` to that path. Its no-store response is `{version:1,pairingMode:"session"|"persistent",review:"opaque UUID",expiresInMs:60000}`; it contains no PIN. The main-owned handle is sensitive, bounded to 128 outstanding entries, expires on a monotonic clock, and belongs to the original effective pairing nonce and server generation.

Send `DELETE` with `{version:1,review}` on the same original pairing. The handle is consumed before any member tombstone/broadcast or checked trust removal. Successful response remains `{version:1,epoch,revoked:true,pairingMode:"session"|"persistent"}`. A session-only action removes only that effective session, preserving saved trust with the same fingerprint. Persistent removal uses the atomic peer store. A replacement pairing is never selected in place of the original. Expired/spent/retired v1 handles get 409 `pairing_review_required`; read a new review before an explicit retry. Do not automatically retry. A partial announcement, uncertain durable removal or follow-up failure gets 409 `pairing_removal_unconfirmed` with `outcome:"unconfirmed"`, never a synthetic success/no-effect result. Trust may already be gone. Unpaired/wrong-pin callers remain unauthorized. GET review and DELETE are not carried over the reverse control connection.

Legacy empty-body DELETE remains supported for both persistent and session self-removal without a new human confirmation. It captures original effective pairing and trust before reading even a delayed empty body and checks that witness through the effect; a changed lifetime gets 409 `pairing_changed_reopen_required`. A wholly new bodyless request authenticates the then-current pairing. Legacy requests have no durable intent identity and cannot provide token-bearing v1 replay protection. Never infer permission to retry from a lost response. No caller-selected target identity is accepted. Offline local removal alone cannot revoke host trust; reconcile with the host when reachable.

`pairing.recovery` advertises `{version:1,path:"/api/v1/annex/pairing/recovery",method:"POST",actions:["show-code","allow-pairing"]}`. An already paired human device may explicitly POST `{version:1,action}` to help another phone pair. `show-code` refuses paused pairing; only the explicit local-equivalent `allow-pairing` choice uses the existing unlock helper. A ready no-store result contains `{outcome:"ready",code:{version:1,pairingUrl,pairingHosts,port,expiresAt}}`. These short-lived secrets must not enter status, logs, telemetry or tool output. An uncertain issuance returns no code and must not be retried automatically. Existing PIN expiry/use, certificate binding, pinned TLS and actual enrollment gates remain. A device that has lost pairing has no recovery authority itself. Phone UI adoption, verified installation distribution and real device/runtime acceptance remain separate from this desktop protocol slice.

## Chat controls

Desktops that support them (#2462) advertise `chat.setModel` and `chat.setLevel` in `commands` and `chatControls: {version:1}` in capabilities. They are the desktop composer's level, model and effort pills.

**Read.** A live chat snapshot carries `chatControls`; it is `null` for a sleeping agent or a readOnly historical session:

```json
"chatControls":{"model":"opus","startModel":"opus","modelUnknown":false,"effort":"high","effortIsDefault":false,"effortReported":true,
 "level":"ask","models":[{"id":"opus","label":"Opus","description":"…","costHint":"1x"}],"efforts":["low","medium","high"],
 "levelNames":{"ask":"default","plan":"plan"},"liveLevels":["plan","ask","auto_edit","full_access"],
 "modelSwitch":"live"|"per_turn"|"restart"|"none","effortSwitch":"live"|"per_turn"|"restart"|"none","effortDefault":true,
 "switchNote":"Applies from the next message."|null}
```

- `context` is what the running session reports: `{"effectiveTokens":300000|null,"compactAtTokens":267000|null,"reservedTokens":33000|null,"note":"…"|null}`, or `null` until it reports anything. A null field isn't reported, so omit that line and show no estimate. `note` is plain text or null, for example that Claude's figure is a working window and not the model's capacity. It changes with `session_info.contextLimits` and `usage.context.size`, which arrive at session start, after a model change and at turn end. Claude reports all three numbers; Codex and Copilot report `effectiveTokens` only. See [Context choice](#context-choice) for how this differs from the saved choice.
- `startModel` is an optional `string | null` added within mobile contract v1 and `chatControls.version:1`; both versions are unchanged. Current desktops always emit it in live snapshots and pages, folded from the full transcript regardless of the history page the phone loaded. Older desktops omit it; older phones can ignore it. `session_started` resets it to `data.model ?? null`. While null, the first non-null `session_info.model` or `model_changed.modelId` fills it; later model changes leave it intact until another session starts.
- Match the desktop's `sessionModelLine` comparison with `model !== startModel`, only when both are non-null. When they differ, show the current session model and the saved settings model for the next start, for example “Session: Sonnet / Saved: Opus (next start)”. `startModel` is the session's original model ID, not the saved model ID; comparing it with `model` avoids treating a saved full ID and a session alias as different. See `chat-start-model.json` in the contract fixtures for a running session that changed models and a bounded page that omits the start event.
- `model` is `null` with `modelUnknown:true` while the session runs the provider's default and hasn't named it: show "Default model".
- `efforts` belong to the current model. Another model's efforts are only known once the session runs it (a `session_info` replaces the list).
- `effortReported:false`: the session hasn't reported its effort yet; hide the effort chip rather than show "Default effort".
- `effortIsDefault`: `effort` is the level the provider picked, not one chosen. The menu checks "Default" when `effortDefault` is true.
- `level` labels are the desktop's: Plan, Ask first, Auto-accept edits, Auto, Full access. `levelNames` is the provider's own name for a level, shown under it. Offer the current level plus `liveLevels`, in that ladder order; the current level stays listed even when it can't be re-entered.
- Offer the model menu only when `models` is non-empty and `modelSwitch` isn't `none`; the effort menu only when `efforts` is non-empty and `effortSwitch` isn't `none`. Show `switchNote` under them.

**Live updates.** These fields change with the session's own chat events, which every client receives: `session_info` (lists, capabilities, `model`, and `effort` for an agent with no model choice, where no `model_changed` can carry it), `model_changed` (`modelId`, `effort`, `effortIsDefault`) and `mode_changed` (`level`). `session_info.effort` is additive; older clients ignore it. `session_info.level` is additive too: the level the CLI reports at its handshake (Claude's permission mode), folded like `mode_changed.level`. Desktops before #4357 sent it on a second, driver-written `session_started` in the same session; keep accepting that shape for saved transcripts. Fold them in the same way, or resnapshot. A change made from a phone or the desktop arrives the same way, once the driver applies it.

**`chat.setModel {agentId, sessionId, model?, effort?}`.** `model` may be left out only to change the effort of an agent that offers no model choice (`model` null, no `models`): the result's `model` is then the current one, and `effort_switch_not_supported` also covers a desktop or driver that can't change effort alone. Older desktops require `model` and answer 400 without it, and no capability tells a phone which desktop accepts it yet. A phone must not send an effort-only `chat.setModel` until the desktop advertises a capability for it; that flag is a follow-up, added before any phone ships the effort-only form. `effort` is a string, `null` (the provider's default, only when `effortDefault`), or omitted. Omitted while switching model does what the desktop menu does: a chosen effort the current list still offers is kept; a default effort follows the new model's default. Result: `{model, effort, changed}`, where `effort` is what was sent (`null`: the provider's default) and `changed:false` means nothing was asked of the agent (same model, no effort). The change takes effect per `modelSwitch` / `effortSwitch`. Refusals (409): `model_switch_not_supported` (no model menu: `modelSwitch:"none"` or no `models`), `unknown_model` (not in `models`), `effort_switch_not_supported`, `effort_default_not_supported` (`null` without `effortDefault`), `unknown_effort` (not in the current model's `efforts`; checked only when the model stays the same).

**`chat.setLevel {agentId, sessionId, level}`.** `level` is one of `plan|ask|auto_edit|auto|full_access` (400 otherwise). Any level in `liveLevels`, raising included, is accepted: see [Permissions from a phone](#permissions-from-a-phone). Result: `{level, changed}`; the current level is `changed:false`. Refusals (409): `level_not_live` (not in `liveLevels`), `level_switch_not_supported`.

Both are idempotent like every command; every field is part of the fingerprint.

## Slash commands

Desktops that support them advertise `slashCommands: {version:1, snapshotField:"slashCommands", event:"commands_available", maxCommands:200}` in capabilities. They are the desktop composer's `/` menu: the CLI's own commands, project and user skills, custom commands and MCP prompts, as the session reports them.

**Read.** A live chat snapshot carries `slashCommands`, the session's latest list (even when the page of `events` doesn't reach back to it); it is `null` for a sleeping agent or a readOnly historical session:

```json
"slashCommands":[{"name":"compact","description":"Clear conversation history but keep a summary in context","inputHint":"<optional custom summarization instructions>","startOnly":true},
 {"name":"review","description":"Review a pull request","inputHint":"<pr>"}]
```

- `name` is typed after the `/`, without it. `description` (≤160 characters, whitespace collapsed, cut with `…`) and `inputHint` (≤64) are optional.
- `startOnly: true` runs only at the start of a message (the CLI's own commands, #2135); mid-message the text goes to the model as is, so don't offer these there. Absent: it works anywhere.
- At most `maxCommands`, in the session's order. A name longer than 64 characters or containing whitespace is left out.

**Live updates.** A `commands_available` chat event (`{commands:[…]}`, bounded the same way) replaces the whole list. It arrives when a session starts and when its commands change.

**Composer.** Show the menu only when the session's `capabilities.slashCommands` is true. While the caret ends a `/word` that starts the message or follows whitespace, offer up to 8 commands whose name starts with `word` (case-insensitive), skipping `startOnly` ones unless only whitespace comes before the `/`. Picking one replaces the word with `/name ` and leaves the caret after the space. The placeholder reads "Message {name}… / for commands". Without the capability, `/` is plain text.

## Permissions from a phone

A paired phone has full control of the desktop's permission settings, the same as the desktop's own controls. A paired phone can already approve every request one by one, so these controls don't widen what it can do; they save it the taps. Pinned mTLS, idempotency and capability gating are unchanged.

Capabilities advertise what the desktop accepts: `permissions: {version:1, persistentApprovals, freeAgentMode}`. Older desktops have no `permissions`: they refuse persistent options (403 `persistent_approval_not_supported`) and `freeAgentMode` (403 `free_agent_mode_not_allowed`), and have no `chat.setLevel`.

- `persistentApprovals`: `chat.permission` answers persistent options (allow for the session, always allow, always reject).
- `chat.setLevel` accepts any live level, raising included (`chatControls.version >= 1`).
- `freeAgentMode`: `agent.create` and `agent.update` accept `freeAgentMode` (boolean), with the desktop's rules: see [Durable agents](#durable-agents).
- Saved Access is its own capability, `access: {version:1}`: see [Access](#access).

## Durable agents

Create (#2451) and settings (#2452) follow the desktop New agent page and the Details → Settings card. Both reads need an authenticated client; the commands need the pinned client certificate like every mobile command.

**Helpers** are durable agents another agent started. They carry `parentAgentId`, the id of that agent, in the snapshot's `agents[projectId][]`, `GET /api/v1/projects/:id/agents` and the [settings route](#settings). Top-level agents leave it out, so its presence is what marks a helper. The parent can be in another project (#2511), so it may not be in the same `agents[projectId]` list. A helper handed off as a normal agent loses the field. Additive: older desktops never send it, and older phones ignore it.

**Free Agent Mode** (skip all permission prompts) is settable from a phone when capabilities have `permissions.freeAgentMode` ([Permissions from a phone](#permissions-from-a-phone)). As on the desktop, it needs an orchestrator with `permissions:true`: turning it on for one without is 409 `free_agent_mode_unavailable`; turning it off is always allowed. Omitted on create, the agent starts at the desktop's Default access (see Access below). Older desktops refuse the field with 403 `free_agent_mode_not_allowed`.

**Access (#2761).** The desktop now stores one Access level per agent (Plan, Ask first, Auto-accept edits, Auto, Full access) instead of Free Agent Mode. The phone contract keeps `freeAgentMode` unchanged. It reads `true` when the agent is at Auto or Full access, and `false` at the other levels. Setting it from a phone moves the agent to the nearest level: `true` keeps a level that is already Auto or Full access, or takes the level the desktop's old free agent permission mode gives (Full access, or Auto when that mode was Auto); `false` keeps a level that is already below Auto, or becomes Ask first. Omitted on create, the agent starts at the desktop's Default access, which replaces the project's agent defaults for this. A phone that knows `access.version >= 1` reads and sets the level itself instead: see [Access](#access).

### Managed creation (#3538)

Gate the managed rows and commands on `capabilities.managedCreate.version >= 1`. The additive capability is exactly `"managedCreate": {"version": 1}`. `createOptions.version` stays 1 so existing plain-create clients keep their behavior. An older desktop has no `managedCreate` capability and rejects the new command fields as 400 `invalid_command`; hide the managed rows there.

Create options add this block (example templates):

```json
{"managed":{"defaultOn":true,"templates":[
  {"id":"builtin-template-helper","name":"Helper","description":"A focused helper","builtin":true},
  {"id":"user-lead","name":"Team lead","description":"Coordinates work","builtin":false,"orchestrator":"claude-code","model":"opus","access":"plan"}
]}}
```

`defaultOn` is the desktop's **shipped default**, true. The desktop remembers its toggle in renderer localStorage; that per-window preference is not a main-process setting. `templates` includes only `isListed` templates, in the desktop Start with template step's order: Built-in, then Your templates, preserving library order within each section. Each row has `id`, `name`, `description`, `builtin`; `orchestrator`, `model`, and `access` appear only when the template sets them. Other template settings and parts still apply at creation through the desktop service. Blank is not a template and has no synthetic row: the phone supplies its Blank choice.

Both command variants use the ordinary command envelope and receipt:

```json
{"version":1,"commandId":"create-template-1","epoch":"uuid","type":"agent.create","projectId":"p1","name":"calm-otter","color":"emerald","managed":true,"templateId":"user-lead","orchestrator":"claude-code","model":"opus"}
```

```json
{"version":1,"commandId":"create-blank-1","epoch":"uuid","type":"agent.create","projectId":"p1","name":"calm-otter","color":"emerald","managed":true,"blank":true}
```

Name and color come from the request. Optional request `orchestrator` and `model` override the template independently; omitted fields use the template's setting, then the desktop managed service's defaults. Model `"default"` is an explicit provider-default override. A template creates as it is, including its parts, Access, effort, orchestration and grants, through the same `prepareManagedAgentCreation` / `createManagedAgent` path as desktop CREATE_AGENT IPC. Blank uses that service's Build from scratch seed: identity instructions and the always-on Clubhouse MCP part, with no added skills. Managed creation always makes its own folder (a worktree in a git project). It skips legacy defaults without deleting saved legacy values. It creates a sleeping agent; starting remains a separate `agent.start` command.

Exactly one of `templateId` or `blank: true` is required with `managed: true`. The phone has no Customize step. It cannot send `useWorktree`, `mcpIds`, `branchName`, `branchFrom`, `folderName`, `freeAgentMode`, `access`, or `orchestration` alongside managed creation, even with false or empty values: these belong to plain creation or the desktop builder; the template/blank service supplies them. Persona values retain their existing 409 `managed_agent` refusal. Unknown fields remain 400 `invalid_command`.

| HTTP | code | meaning |
|---|---|---|
| 400 | `managed_required` | `templateId` or `blank` was sent without `managed: true` |
| 400 | `invalid_managed_selection` | both/neither selection, or `blank` is false |
| 400 | `managed_options_conflict` | plain-only fields accompanied a managed create; message names them |
| 404 | `template_not_found` | unknown template, including one removed since the sheet opened; refresh or choose Blank |
| 409 | `create_refused` | desktop managed service refused creation; message gives the reason (for example unavailable CLI or a name conflict) |

Existing name/color validation, `orchestrator_unavailable` (409), persona refusal, authorization checks, commandId fingerprinting and retries apply. Leave all managed fields out for byte-for-byte existing plain-create requests and receipts. `managed: false` without selection fields also takes the plain path. Fixtures: `create-options.json`, `capabilities.json`, and the managed cases in `commands/agent.create.json`.

### Access

Saved Access (#3207): the level an agent's CLI starts at, the same setting as the desktop's Access picker on the New agent page and the Settings card. Gated on `access: {version: 1}` in capabilities. Older desktops refuse an `access` field with 400 `invalid_command`.

| id | label | description |
|---|---|---|
| `plan` | Plan | Reads and plans. Makes no changes. |
| `ask` | Ask first | Asks before edits and commands. |
| `auto_edit` | Auto-accept edits | Makes file edits without asking. Asks before commands. |
| `auto` | Auto | A check decides what needs your approval. It can be wrong. |
| `full_access` | Full access | Runs everything without asking. |

The ids are the chat composer's levels (`chat.setLevel`, `chatControls.level`). The labels and descriptions come with every list (`accessLevels`, `settings.access.choices`), so draw those rather than this table.

- **Agent rows.** The snapshot's `agents[projectId][]`, the Dispatcher's `agent` and `GET /api/v1/projects/:id/agents` carry `access`, the saved level. `freeAgentMode` stays beside it, `true` at Auto or Full access, so older phones read what they always did. Don't show `true` as "every permission skipped": Auto asks when its check says to.
- **Create options.** `accessLevels` lists all five as `{id, label, description}`. Each orchestrator's `accessLevels` holds the ids a new agent on that CLI can be given (the levels either runtime has, since the runtime isn't decided yet), and only `["ask"]` when `permissions` is false. `defaults.access` is the desktop's Default access, which a new agent gets when the command sets neither `access` nor `freeAgentMode`.
- **Settings.** `settings.access` is `{value, editable, choices, startsAt, default, applies}`. `value` is the saved level. `choices` are the levels its CLI can start at in the runtime it starts in (`settings.runtime.resolved`), as `{id, label, description}`. `startsAt` is the level it really starts at: the saved one, or when the runtime lacks it, the nearest lower one it has (Copilot in a terminal has no Auto, so Auto starts at Ask first). Show `value` even when it isn't in `choices`, as the desktop marks it "not available for this CLI". `default` is the desktop's Default access. `editable` follows the spawn settings: `sleeping` for an ordinary agent, `always` for the Dispatcher, `never` when the CLI sets access itself.
- **When it applies.** `applies` is always `next_start`: saving never changes a running session. The running session's level is `chatControls.level`, which `chat.setLevel` changes for that session only. The desktop's details card shows both when they differ ("Auto now, starts at Ask first"), and a phone should too.
- **agent.create `access`** sets the level. It must be one of that orchestrator's `accessLevels`, else 409 `access_unavailable` with a sentence in the message, before anything is created. It wins over `freeAgentMode` in the same command, which is then ignored.
- **agent.update `access`** saves a level for the next start. It is a spawn setting, so it is 409 `agent_running` while an ordinary agent is awake, and accepted at any time on the Dispatcher. It must be one of the `choices` for the CLI and runtime the agent will start on, counting a new `runtime` (or, for the Dispatcher under Choose models yourself, a new `orchestrator`) in the same command, else 409 `access_unavailable`. Sending the saved level back unchanged is always accepted. It wins over `freeAgentMode` in the same command. The result's `settings.access` is fresh.

Fixtures: `create-options.json`, every `agent-settings*.json`, the agent rows in `snapshot.json`, `rest-catalog.json` and `snapshot-dispatcher.json`, and the `access` cases in `commands/agent.create.json` and `commands/agent.update.json`.

### Create options

`GET /api/v1/mobile/projects/:projectId/create-options` (404 `project_not_found`):

```json
{"version":1,"epoch":"uuid","projectId":"p1",
 "orchestrators":[{"id":"claude-code","displayName":"Claude Code","shortName":"CC","badge":"…","available":true,"unavailableReason":"…","permissions":true,"accessLevels":["plan","ask","auto_edit","auto","full_access"],"chat":true,"models":[{"id":"default","label":"Default"},{"id":"opus","label":"Opus"}]}],
 "personas":[],
 "colors":[{"id":"indigo","label":"Indigo","hex":"#6366f1"}],
 "accessLevels":[{"id":"plan","label":"Plan","description":"Reads and plans. Makes no changes."}],
 "mcp":{"catalog":[{"id":"ado","name":"Azure DevOps","description":"…"}],"defaults":["ado"]},
 "isGitRepo":true,"suggestedName":"brave-otter",
 "defaults":{"orchestrator":"claude-code","color":"indigo","model":"default","useWorktree":true,"access":"ask"},
 "freeAgentMode":{"allowed":true}}
```

`orchestrators` are the enabled ones, in the desktop's order (provider profiles were removed in #2749, so a project no longer narrows them); the first is the default. `available:false` (with `unavailableReason`) means the CLI isn't found; the desktop still lets you create such an agent. `permissions:false` means the CLI sets access itself. `chat` means the agent can run in chat (Chat preview on, and the provider has a chat driver). `models` may include custom IDs; any model string is accepted. `badge` and `unavailableReason` are omitted when absent. `suggestedName` is a fresh random name per request. `freeAgentMode.allowed` means `agent.create` takes `freeAgentMode`; offer the toggle only for orchestrators with `permissions:true`, as the desktop page does ("Free Agent Mode (skip all permissions)", otherwise "(not supported)").

### agent.create

Plain creation (managed omitted or false) keeps the following validation. Managed creation is described [above](#managed-creation-3538). All validation runs before anything is created:

- **name**: trimmed. With a worktree it becomes a folder and a git branch (unless `folderName` is given), so it must be a valid git name: 400 `invalid_name`, with the reason in `message`.
- **color**: one of the `colors` ids (400 `invalid_color`).
- **orchestrator**: one of `orchestrators` (409 `orchestrator_unavailable`). The default is `defaults.orchestrator`.
- **model**: `"default"` or omitted means the provider default.
- **freeAgentMode**: `true` skips all permission prompts. Needs an orchestrator with `permissions:true` (409 `free_agent_mode_unavailable`). Omitted starts at the desktop's Default access.
- **access**: the level it starts at, one of the orchestrator's `accessLevels` (409 `access_unavailable`). Wins over `freeAgentMode`. See [Access](#access).
- **persona**: a value is refused with 409 `managed_agent` and a sentence in the receipt's message, and nothing is created. Personas were retired (#2901), so `personas` is always `[]`; the key stays for phones that read it.
- **mcpIds**: unique catalog ids (400 `unknown_mcp`). Omitted means the project defaults when the agent starts.
- **useWorktree**: defaults to `isGitRepo`. `true` outside a git repo is 409 `not_git_repo`.
- **folderName, branchName, branchFrom**: need a worktree (400 `worktree_options_require_worktree`). They are git-name checked (400 `invalid_folder_name` / `invalid_branch_name`).
- **orchestration**: the policy fields to set, without nulls ([Orchestration](#orchestration)); 400 `invalid_orchestration` before anything is created.

A conflict found at creation, such as a folder or branch already in use or a missing base branch, is 409 `create_refused` with the reason in `message`.

The receipt returns as soon as the agent's record exists. Its worktree is made in the background, as on the desktop:

`result: {agentId, projectId, name, branch, worktreePath, state:"creating"|"sleeping"}`

A phone's create never copies the project's legacy agent defaults (instructions, permission rules, MCP servers and commands saved before Clubhouse-managed agents, #3245). Desktops from November and December 2026 may add `legacyDefaults: "not_copied"` when the project has some; newer ones don't send it, because no page copies them any more.

The snapshot (via `snapshot:refresh`) shows the agent, then its creation ending as ready (sleeping) or failed. To give it a first prompt, wait for it to leave `creating`, then send `agent.start {agentId, message}`.

### Settings

We chose a route rather than snapshot fields. The settings need disk and CLI reads: model lists and CLI availability. The snapshot is rebuilt on every refresh for every client, and an agent's settings change rarely.

`GET /api/v1/mobile/agents/:agentId/settings` (404 `agent_not_found`; durable agents only). `options` may be a read from up to two minutes ago; `?refresh=true` reads it now, for pull to refresh, on a desktop with `conditionalGet`. An older one answers 404 to a query here:

```json
{"version":1,"epoch":"uuid","agentId":"durable_1","projectId":"p1","parentAgentId":"durable_0",
 "state":"sleeping"|"running"|"starting"|"creating"|"failed","sleeping":true,
 "settings":{
  "name":{"value":"brave-otter","editable":"sleeping"},
  "color":{"value":"indigo","editable":"sleeping"},
  "emoji":{"value":null,"editable":"sleeping"},
  "hasImageIcon":false,
  "orchestrator":{"value":null,"resolved":"claude-code","editable":"sleeping"},
  "model":{"value":"default","editable":"sleeping"},
  "runtime":{"value":"default"|"chat"|"terminal","resolved":"chat"|"terminal","editable":"sleeping"|"never"},
  "persona":{"value":null,"editable":"never"},
  "clubhouseMode":{"value":null,"projectEnabled":false,"editable":"never"},
  "freeAgentMode":{"value":false,"editable":"sleeping"|"never"},
  "access":{"value":"ask","editable":"sleeping"|"always"|"never","choices":[{"id":"ask","label":"Ask first","description":"Asks before edits and commands."}],"startsAt":"ask","default":"ask","applies":"next_start"},
  "idleSleep":{"value":"inherit"|"never"|30,"minutes":30,"source":"agent"|"app","applies":true,"editable":"always"}},
 "orchestration":{…},
 "options":{"orchestrators":[…],"personas":[…],"colors":[…],"idleSleep":{"minutes":[15,30,60,240],"appMinutes":30}},
 "details":{"branch":"brave-otter/standby","worktreePath":"/work/app/.clubhouse/agents/brave-otter","worktree":".clubhouse/agents/brave-otter",
  "mcpIds":["github"],
  "changes":{"available":true,"base":"main","noBase":false,"files":6,"additions":94,"deletions":51,"ahead":2,"uncommitted":1}}}
```

`options` uses the same shapes as create options.

`details` is what Agent details shows besides the settings: the agent's hover card and Changes card. Older desktops leave it out, so treat it as optional:

- **branch**, **worktreePath**: null when the agent has no worktree. **worktree** is the worktree relative to the project folder, as the hover card shows it, or the whole path when it's elsewhere.
- **mcpIds**: the MCP servers set for the agent in Clubhouse. Which ones a running chat agent loaded, with their status, comes from the chat session's `session_info.mcpServers`.
- **changes**: the branch against main, as the Changes card's summary: counts only, never file names or diffs. `available` is false outside a git work tree; `noBase` means there's no main line to compare with. `ahead` is commits since the branch left main, `uncommitted` is uncommitted and untracked files. `null` while the agent is being created or when git can't be read. It isn't part of the `agent.update` result.

`editable` says when a setting can change:

- `always`: at any time, applied live.
- `sleeping`: only while `sleeping` is true. These are read at spawn and applied on the next wake. Show the desktop's hint: "Sleep the agent to change these".
- `never`: not from a phone.

Field notes:

- **orchestrator**: `value` null means the project default. `resolved` is what it runs on. `changeStartsNewSession` is true when the agent has a saved session that a new CLI can't resume. Changing an agent's CLI goes through `agent.providerPreview` and `agent.providerChange` rather than `agent.update` (which refuses cross-provider changes with 409 `provider_change_requires_preview`); see [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract) and `docs/provider-control-v2.md`. Older desktops omit `changeStartsNewSession`.
- **runtime**: `resolved` is the runtime the agent runs in now (awake), or the one its next wake uses (asleep). It is `never` when chat isn't available for the agent's CLI.
- **clubhouseMode**: always `null` with `never`, and `projectEnabled` always `false`. Clubhouse Mode was retired (#2901); the keys stay for phones that read them.
- **persona**: always `null` with `never`. Personas were retired (#2901); the key stays for phones that read it.
- **idleSleep**: `minutes` and `source` are the resolved timeout, where 0 means never. An inherited value follows the app's chat idle timeout (`options.idleSleep.appMinutes`). Desktop copy: "After 30 min idle" / "Never", summary "Sleeps after 30 min" / "Never sleeps". Only chat agents idle-sleep (`applies`), but the value is kept either way.
- **freeAgentMode**: `sleeping` when the agent's orchestrator has permission support, else `never` (the Settings card's Access row: "Free agent" / "Ask before edits").
- **access**: the saved level, with its choices and when it applies. See [Access](#access).
- **hasImageIcon**: image icons are read-only from a phone. Setting an emoji replaces an image icon.

### agent.update

For managed agents, a host that supports MCP isolation returns `settings.isolateMcps` with a boolean `value` and `editable: "always"`. To allow personal connectors and CLI-discovered MCPs on the next launch, confirm with the person, then send `isolateMcps: false`, `epoch`, and the one-use `expectedState` from `mcpIsolation: {version: 1, expectedState}`. Use the original settings response for the same agent and human pairing. If the review handle is unavailable, reload settings or apply the opt-out directly on the host. Send `isolateMcps: true` to enable isolation. Plain agents and the Dispatcher settings surface omit the field. See the provider behavior in [Managed agents](managed-agents.md#isolate-mcps).

Send only what changed:

- **name**: trimmed. Git-name checked when the agent has a worktree (400 `invalid_name`).
- **color**: a `colors` id.
- **emoji**: up to 16 UTF-16 units. `null` clears it.
- **orchestrator**: one of `orchestrators` (409 `orchestrator_unavailable`). For an ordinary durable agent, changing to a different CLI is refused before any write with 409 `provider_change_requires_preview`; passing the already-resolved CLI is a no-op that does not pin an inherited provider. Preview and apply cross-provider changes with `agent.providerPreview` and `agent.providerChange` (see [Guided Sleep and provider Save](#guided-sleep-and-provider-save-draft-additive-contract) and `docs/provider-control-v2.md`). For the Dispatcher, a different CLI is likewise refused with 409 `provider_change_requires_preview` unless Choose models yourself (`models.byHand`) is enabled, in which case `agent.update` saves the new CLI and resets its model to `"default"` unless `model` is in the same command (checked against the new CLI's models).
- **model**: `"default"` clears it.
- **contextWindow**: a `choices[].id`, or `null` to clear it. See [Context choice](#context-choice).
- **runtime**: `default`, `chat` or `terminal`. `chat` and `terminal` need chat to be available (409 `runtime_unavailable`).
- Every agent refuses a **persona** value and any **clubhouseMode**, with 409 `managed_agent` and a sentence in the receipt's message. Nothing in the command is saved. `persona: null` changes nothing, so it is accepted, also while the agent runs, and the rest of the command applies.
- **freeAgentMode**: boolean. `true` needs an orchestrator with permission support (409 `free_agent_mode_unavailable`).
- **access**: a level from `settings.access.choices` (409 `access_unavailable`). Wins over `freeAgentMode`. See [Access](#access).
- **idleSleep**: `"inherit"`, `"never"`, or one of `options.idleSleep.minutes`.
- **orchestration**: a partial policy, or `null` to clear every override ([Orchestration](#orchestration)). It changes at any time, also while the agent runs, and is written first: a refused policy change saves nothing else.

**Independent execution policy (PHONE16).** Only a fresh agent-settings GET with
`executionPolicy: {version:1, expectedState, provider, runtime, cliVersion?}` offers
`sandbox` and `approvalPolicy`. An older host omits this capability: hide these
controls and send neither axis. Only verified `codex-cli` settings offer this slice;
the Dispatcher does not. Optional handle issuance failure leaves the full ordinary
settings GET available with `executionPolicy` absent. Hide the controls in that case.
`sandbox` accepts `read-only`, `workspace-write`, `danger-full-access` or null;
`approvalPolicy` accepts `untrusted`, `on-request`, `never` or null. Omission keeps
that axis; null removes only its saved override. Access is independent. Provider,
runtime and any verified CLI version retain the desktop's existing constraints;
an unknown CLI version is not an installed-version or launch guarantee.

A named axis requires the original GET's `epoch` and opaque 48-hex `expectedState`.
The main-only read handle is bounded to 128 outstanding/preparing reads globally
and 16 per authenticated principal (including renewed pairing lifetimes). It expires
after ten minutes, binds the original effective pairing, registered project/root,
agent incarnation and config, and is consumed at native cache acceptance. It grants
no authority. Mixed identity/config/orchestration settings validate before this
one guarded acceptance. Ordinary running/starting agents lock policy edits;
managed agents permit policy edits for their next start. A failed flush or lost
reply after acceptance remains unconfirmed; acceptance alone is not disk proof.

Send one POST with the original epoch and command ID and opt into
`?receiptVersion=1`. After a pending or ambiguous reply use only
`GET /api/v1/mobile/command-receipt?epoch=…&commandId=…` under the original host
lifetime. Do not refresh the epoch or automatically re-POST. Receipt lookup returns
disposition only; completion is followed by a fresh settings GET to confirm values.
Expired/replaced pairing, target or handle requires a fresh read and explicit edit.
See `execution-policy-v1.json` and the actual disposable native-store tests.

Rejections:

- A `sleeping` setting on an awake or starting agent is 409 `agent_running`, and nothing is saved.
- An agent still being created is 409 `agent_creating`.
- Instructions, skills, agent definitions, MCP JSON, permission rules, the launch wrapper and helpers are not accepted. Any unknown field is 400 `invalid_command`.

The receipt `result` is the settings payload above, without `version`, `epoch` and `options`. The desktop windows and other clients are told about the change through `snapshot:refresh`.

### Context choice

A per-agent context setting, where the CLI really has one (#2660). `settings.contextWindow` is on `GET /mobile/agents/:id/settings` and in every `agent.update` result.

**Gates.** `capabilities.contextWindow: {version:1}`: the host accepts `agent.update.contextWindow`; don't send the field without it. `settings.contextWindow` absent: an older host, so hide the row. Present: draw it, as below.

```json
"contextWindow":{"value":"500000"|null,"editable":"always"|"sleeping"|"never","configurable":true,
 "kind":"working_window"|"context_window"|"tier"|null,"label":"Working context","description":"…"|null,"defaultLabel":"Auto"|null,
 "choices":[{"id":"500000","label":"500K","tokens":500000}],"defaultTokens":258400|null,"maxTokens":1000000|null,"costNote":"…"|null,
 "applies":["launch","resume"],"state":"unsupported"|"pick_model"|"unavailable"|null,"reason":"…"|null,"notice":"…"|null}
```

- **value** is the saved choice for the next start. It equals a `choices[].id`, or is `null` for no saved choice, where the CLI decides and the row reads `defaultLabel`. With `state:"unavailable"` it can be a saved id with no matching choice: show it as saved and not applied.
- **configurable** says whether the CLI offers this for this model. **editable** says when Clubhouse lets it change. A row can change only when `configurable` is true and `editable` allows it. `editable` is `sleeping` for an ordinary agent (changeable when the response's `sleeping` is true, otherwise locked), `always` for the Dispatcher, and `never` when `configurable` is false.
- **applies** is `["launch","resume"]` for running agents, sleeping agents and the Dispatcher alike. No value means live: saving never restarts anything and doesn't change a running session. Ignore an entry you don't know.
- **state** and **reason** are set when `configurable` is false: `unsupported` (no such setting for this CLI or model), `pick_model` (it depends on the model, so choose one), `unavailable` (the catalog can't be read, for example no Copilot login). Show `reason`, disabled.
- **tokens**, **defaultTokens** and **maxTokens** are null or absent where the CLI doesn't say. Never estimate one. **costNote** is plain text.
- **notice** says why a saved choice was last cleared. The next explicit choice removes it.

**kind** is a closed list, null when `configurable` is false. Draw the host's `label` and `description` rather than hardcoding them.

| kind | label | CLI | what it is |
|---|---|---|---|
| `working_window` | Working context | Claude Code | When Claude Code compacts. It doesn't change the model's own window, so it mustn't read as the model's capacity. |
| `context_window` | Context window | Codex | The window Codex uses. A choice's `tokens` is the usable size, after Codex's percent. |
| `tier` | Context tier | Copilot | One of the model's tiers. Ids are `default` and `long_context`. With no saved choice, Copilot uses its own setting and a resumed session keeps the tier it last used. |

An unknown `kind` from a newer host: when `configurable` is true, the choice list still works, so draw `label`, `description` and `choices` generically, with no kind-specific behaviour.

**agent.update `{agentId, contextWindow: string|null}`.** A string must be a current `choices[].id`, or 400 `invalid_context_window`; it's also refused when the catalog can't confirm it. `null` clears it and always succeeds. On an ordinary agent it's a spawn setting (409 `agent_running` while awake). On the Dispatcher it's allowed at any time, and every other locked field stays locked.

The result carries fresh `settings`, so don't refetch after a model or orchestrator change. When that change cleared the saved choice, the result also has `contextWindowReset: {previous, reason}`, absent otherwise, with `settings.contextWindow.value` null and `notice` set to the reason. A new orchestrator always clears it, because a value only means something to the CLI it was chosen for.

**Current and pending.** `settings.contextWindow.value` is pending: the next start. [`chatControls.context`](#chat-controls) is current: the running session as the CLI reports it. They can differ, so show both and don't overwrite one with the other.

**Not applied at a start.** The existing chat `notice` event, with no new event type: `{"type":"notice","data":{"level":"warn","code":"context_window_not_applied","message":"…"}}`. It's sent once, at session start, when a chat agent with a saved choice starts or resumes without it being passed to the CLI. If the model no longer offers it, it's cleared and `notice` is set. If the catalog can't confirm it, it stays saved. Draw `message` as any notice and match on `code`, not on the text. A terminal agent has no chat stream, so a phone sees only `notice`, in the cleared case.

Fixtures: `agent-settings-context-window.json` has `cases` (each kind, `unsupported`, `pick_model`, `unavailable`, `unavailableWithSavedChoice`, `dispatcher`), `currentAndPending` and `notAppliedNotice`. `commands/agent.update.json` has the updates, the null reset, the refusals and `contextWindowReset`.

## Orchestration

An agent's orchestration policy (#2228), as the desktop's Orchestration card and the agent's Helpers settings edit it. Gated on `orchestration: {version: 1}` in capabilities.

Every durable agent in the snapshot (`agents[projectId][]`), `GET /api/v1/projects/:id/agents` and the [Settings](#settings) payload (so the `agent.update` result) has:

```json
"orchestration":{"orchestrate":false,"access":"same","control":"hands-off","maxHelpers":5,
 "crossProjectHelpers":false,"connectToDispatcher":false,"mcpEnabled":true,
 "sources":{"orchestrate":"default","access":"default","control":"default","maxHelpers":"agent","crossProjectHelpers":"default","connectToDispatcher":"default"},
 "maxHelpersCap":20,"controls":["hands-off","ask-before-start","ask-everything"],"accessLevels":["same","standard","auto","bypass"]}
```

- **orchestrate**: "Let this agent orchestrate".
- **access**: "Helpers get": one of `accessLevels`. `same` follows the orchestrator; a fixed level is a ceiling request, and a helper never gets more than its orchestrator runs with.
- **control**: one of `controls` (hands-off, ask before starting helpers, ask about everything).
- **maxHelpers**: "Helpers at once", a whole number from 1 to `maxHelpersCap` (the app-wide helper cap, at most 100).
- **crossProjectHelpers**: "Cross-project helpers" (#2512): the agent may start helpers in other registered projects. The desktop shows it while `orchestrate` is on; turning it off leaves helpers already running elsewhere alone.
- **mcpReportOnly**: no longer sent. The Clubhouse MCP always runs, so a helper is never report-only.
- **connectToDispatcher**: "Connect to Dispatcher" (#2534): the Dispatcher may message this agent and get its reports. The desktop shows it while the [Dispatcher](#dispatcher) is on, with `orchestrate` on or off; turning it on while the Dispatcher is off is 409 `dispatcher_off`. Unset (source `default`), it follows `orchestrate` (#2578). A helper (an agent with `parentAgentId`) talks only to its parent, so on a helper it is always `false` with source `default`, and a value sent for one has no effect while it is a helper. Don't offer the switch on a helper. So an agent can report `true` with the Dispatcher off: send this field only when the user changes it.
- **mcpEnabled**: always `true`. The Clubhouse MCP always runs, and no setting turns it off for an app, a project or an agent (the maintainer, 2026-11-07). It stays in the payload so older phones keep working; never disable the orchestration switches on its account.
- **sources**: where each field comes from. `agent` is an override on the agent, which `null` clears; `default` is the built-in default. (A `persona` source, from a persona's front matter, was retired in #2901.)

`agent.update` takes `orchestration` as a partial object: `{"orchestrate"?: bool|null, "access"?: string|null, "control"?: string|null, "maxHelpers"?: int|null, "crossProjectHelpers"?: bool|null, "connectToDispatcher"?: bool|null}`. Each key sets that field; `null` clears it back to the default. `"orchestration": null` clears all six. Phones gate `crossProjectHelpers` and `connectToDispatcher` on the payload having them (and Connect to Dispatcher on `dispatcher.enabled`); a phone that doesn't know them ignores them. `agent.create` takes the same object without nulls. Writes go through the desktop's own policy service, so the desktop UI updates live.

Rejections:

- 400 `invalid_orchestration`, with the reason in `message`: an unknown field, a bad `access` or `control`, `maxHelpers` outside 1 to `maxHelpersCap`, an empty object, or a null on create.
- 409 `orchestration_has_helpers`: turning `orchestrate` off while the agent has live helpers. Nothing changes; the desktop asks whether to keep or dispose them.
- 409 `dispatcher_off`: `connectToDispatcher: true` while the Dispatcher's switch is off.
- 409 `mcp_off` is no longer returned: the Clubhouse MCP always runs. Tolerate it from an older desktop.
- A non-object `orchestration` (or `null` on create) is 400 `invalid_command`.

## Helper presets

The model and effort a `difficulty` picks on each CLI (#2671), as Settings > Smart routing edits them. Fixtures: `helper-routing.json`, `helper-routing-helper.json`, `helper-routing-changed.json`, `helper-routing-projections.json`, `commands/helperRouting.update.json`. The design, and what later stages add, is in `docs/helper-auto-routing.md`.

Gate on `helperRouting` in capabilities. It lists only what works now, so don't offer anything it doesn't list. Offer Auto only when `modes` has `auto`.

```json
"helperRouting":{"version":1,"path":"/api/v1/mobile/helper-routing","modes":["explicit","preset","auto"],"scopes":["app","project","agent"],"quota":true,
 "quotaStates":["known","low","near_limit","exhausted","unknown"],"unknownReasons":["not_read","stale","not_applicable","read_failed","not_supported"],"quotaSources":["cli_query","session_event","none"],
 "commands":["helperRouting.update"],"snapshotField":"helperRoutingRevision","event":"helper_routing:changed",
 "difficulties":["easy","medium","hard"],"levels":["minimum","easy","medium","hard","maximum"],
 "presetProviders":["claude-code","codex-cli","copilot-cli"],"autoCandidates":["claude-code","codex-cli","copilot-cli"],"lastResortCandidates":["copilot-cli"],"copilotAuto":true,
 "reasons":["explicit_request","persona_pinned","preset_on_cli","only_candidate","lower_pressure","lower_load","fair_rotation","better_quota_tier","unknown_fallback","sticky","default_order"],
 "fallbacks":["none","builtin_preset","candidate_skipped","model_unverified"],
 "skipped":["cli_disabled","cli_unavailable","auto_not_supported","no_valid_mapping","cooling_down","quota_near_limit","quota_exhausted"],
 "autoOffReasons":["not_enabled","project_off","orchestration_off","mcp_off","dispatcher_locked"],
 "cellStates":["valid","unverified","stale"]}
```

### Reading

`GET /api/v1/mobile/helper-routing`, with optional `projectId` or `agentId`, which add that project's or agent's Auto setting. Model lists and quota are each CLI's own, for its one local login (provider profiles were removed in #2749), whichever is given. The answer may be from a read up to a minute ago, unless a setting changed since; `?refresh=true` reads it now. 404 `project_not_found`, `agent_not_found`.

```json
{"version":1,"epoch":"uuid","revision":"r12.0","serverTime":"…","labels":{…},
 "providers":{
  "codex-cli":{"autoEligible":true,
   "quota":{"state":"known","source":"cli_query","asOf":"…","limitingWindow":"weekly","resetsAt":"…",
    "weekly":{"usedPercent":41,"resetsAt":"…"},"fiveHour":{"usedPercent":12,"resetsAt":"…"},"refreshAfterSeconds":300},
   "choices":{"source":"live","asOf":"…","models":[{"id":"gpt-6.1-sol","label":"Sol","efforts":["low","high"]}]},
   "cells":{"hard":{"effective":{"model":"gpt-6.1-sol","effort":"high"},"source":"builtin","state":"valid","custom":null,"builtin":{"model":"gpt-6.1-sol","effort":"high"},"editable":true},…}},
  "copilot-cli":{"autoEligible":true,"autoCandidate":false,
   "quota":{"state":"unknown","unknownReason":"not_supported","source":"none","asOf":null},
   "choices":{"source":"live","asOf":"…","models":[{"id":"claude-haiku-4.5","label":"Claude Haiku 4.5","efforts":[]}]},
   "cells":{"hard":{"effective":{"model":"claude-opus-5.5","effort":"high"},"source":"builtin","state":"valid","custom":null,"builtin":{"model":"claude-opus-5.5","effort":"high"},"editable":true},…}}}}
```

- **labels**: the words for every code, in the families `reason`, `fallback`, `skipped`, `quota`, `unknown`, `window`, `autoSource`, `autoOff`, `cell` and `generic`. Every read has all of them, including a bare one, so cache them once per revision for rows that only have codes. For a code you don't have, use `labels.generic.unknownCode`, then your own generic "Other".
- **cells**: `effective` is what a start uses now. `custom` is the saved choice, or null. `state` is that of the saved choice, or of the built-in without one: `valid`, `unverified` (the list may be out of date, so it couldn't be checked) or `stale` (no longer offered, with `staleReason` `model_unavailable` or `effort_unavailable`). A stale saved choice stays saved. `effective` is then the built-in, with `fallback: "builtin_preset"`, or null if that is stale too, and a start with that difficulty is refused. Offer Reset whenever `custom` is set.
- **levels** (#3044): `cells` has a row for each entry in the capability's `levels`, which adds `minimum` and `maximum` around the `difficulties`. Without `levels`, show only `difficulties`. An unset minimum or maximum shows the cell of the difficulty it uses, with `follows` (`easy` or `hard`) and `custom: null`. `follows` is also set on a stale saved one that falls back. `difficulties` stays what `start_helper` takes.
- **autoEligible**: whether a provider has presets, so show its cells. A provider without them has `reason: "auto_not_supported"` and `cells: null`.
- **autoCandidate** (#3085), and the capability's `presetProviders` and `autoCandidates`: whether `cli: "auto"` chooses between it and the others. Copilot is a candidate (#3279) but has no quota source, so it is in `lastResortCandidates` and Auto picks it only when no provider with readable quota is eligible. `copilotAuto` in the capability means the desktop takes the `copilotAuto` setting, which turns that last resort off. Absent from older desktops, where every eligible provider was a candidate.
- **pools** (#5689): absent unless the CLI's reading reports two or more groups of limits. Then `[{id, quota, untried?}]`, one per group, where `id` is the group's name as the CLI reported it, `quota` is that group's reading in the same shape as the provider's, and `untried: true` means it reads 0% with no reset time, so its room is unknown. Show each as a line under the provider's quota, with `untried` worded as not used yet, never as empty or full. A local cooldown's reset is hidden in a pool's `quota` the same way as in the provider's. Older desktops don't send it.
- **efforts**: a model's `efforts` can be empty (some of Copilot's are). Then a cell for it has `effort: null`, which is valid, and a level on it is refused with `effort_unavailable`. Say the model has no effort levels rather than offering a picker.
- **choices**: what the pickers offer, per model, with `source` `live` or `fallback`. Always the app-wide list, even with `projectId` or `agentId`, because a write is checked against it. `default` isn't offered, since a preset has to name a model.
- **agent**: with `agentId` only. `{usable: true}`, or `{usable: false, reason}` with `dispatcher_locked` or `orchestration_off`, for presets. The Dispatcher doesn't start helpers, and this gives it no new authority.
- **auto**: whether `cli: "auto"` is allowed at the scope asked about. See [Smart routing](#smart-routing).

The built-in presets are starting choices, not measured best ones. Don't present them as a recommendation.

### Quota

Each provider's `quota` is what its CLI says about its plan limits. Read token-free, with no prompt, only when this route or Settings asks. It is the same whatever `projectId` or `agentId` says. Fixtures: `helper-routing-quota.json`.

| `state` | Meaning |
|---|---|
| `known` | Under 80% used |
| `low` | 80% up to 95% used |
| `near_limit` | 95% or more used, and the provider hasn't said the limit is reached. Quota remains. Don't word this as exhausted. |
| `exhausted` | The provider itself reported the limit reached. Used percent alone never produces this, even at 100%. |
| `unknown` | No current reading. `unknownReason`: `not_read` (a read is going, or hasn't run), `stale` (over 15 minutes old, keeping its `asOf`), `not_applicable` (this login has no plan limit, such as an API key), `read_failed`, `not_supported` (this provider doesn't report it) |

The thresholds are starting proposals, not measured values. `known` means under our threshold, not that capacity is guaranteed. `unknown` is never available capacity: use `labels.quota` and `labels.unknown`, and don't treat it as healthy in the UI.

- **limitingWindow**: the most constrained readable window, `weekly`, `fiveHour` or `other`, which sets `state`. `resetsAt` is that window's. A limit the provider reports reached wins over a fuller window. Words are in `labels.window`, and an unknown value uses `labels.generic.unknownCode`.
- **`other`** means the provider reported a limit of another length. It has no percent or name of its own on purpose: there's no window field for it, and a raw duration isn't worth showing. Show `labels.window.other` with `state` and `resetsAt`.
- **weekly**, **fiveHour**: `{usedPercent, resetsAt}`, or null when there is no such window, which is normal on some plans. A window that exists but can't be read has `usedPercent: null` and is named in `unreadableWindows`. The other one decides.
- **A local cooldown is never a reset.** After a failed start or session, the desktop may hold a limit as reached until a time it estimated itself. `resetsAt` is null for that window, and at the top level when that window is the limiting one. This is so on the GET, in `helperRouting.update`'s result and in a refusal's `settings`.
- **modelWindows**: limits for one model, `[{name, usedPercent, resetsAt}]`. They don't set `state`, because they only apply to that model. `name` is the provider's label for it, not a model id, so show it as it is.
- **source**: `cli_query`, `session_event` (a running chat session reported it) or `none`. Diagnostic only, with no labels: don't show it or branch on it. A terminal session reports nothing. The capability's `quotaSources` is for the same use.
- **asOf**, **serverTime**: ISO 8601 in UTC, such as `2027-01-15T08:00:00.000Z`. To show a reading's age, don't subtract from the phone's clock. Anchor when the response arrives: age is `serverTime - asOf`, plus the suspend-aware monotonic time elapsed since that response. `asOf` is when the reading was made, or the oldest that counted.

**Fetching again.** Nothing pushes quota, and `helperRoutingRevision` doesn't move for it. `refreshAfterSeconds` says how long a fetch returns the same reading for that provider. There's one GET for all of them, so while the page is open:

- Wait the smallest `refreshAfterSeconds` across providers, and at least 5 seconds. Reading another provider sooner than its own delay does no harm: it comes back cached.
- `0` means its next read is due or going. It waits the 5 second floor, so it can't make a client spin.
- A provider with no `refreshAfterSeconds`, such as `not_supported`, asks for nothing. With none at all, set no timer.
- Also fetch on returning to the foreground.

A read still going returns `not_read` after at most 3 seconds, with a short `refreshAfterSeconds`. A refresh still going returns the last reading, with `0`. Fetching can't cause extra CLI reads: they are shared and cached for 5 minutes per provider, with a minute's wait after a failure. `helper-routing-quota.json` has whole responses for these under `fullResponses`, with the delay each one gives.

### Usage projections

Where each plan limit ends up at its recent burn rate (#5044), as Settings > Usage says it. A provider's entry has `projections` only when the desktop has one to give. Don't compute your own. Fixture: `helper-routing-projections.json`.

```json
"providers":{"codex-cli":{"quota":{…},"projections":{
  "weekly":[{"lookback":"2h","newestAt":1800025200000,"outcome":"runs_out","earlyMs":219600000},{"lookback":"24h","newestAt":1800025200000,"outcome":"runs_out","earlyMs":221076923.0769043}],
  "fiveHour":[{"lookback":"2h","newestAt":1800025200000,"outcome":"left","leftPercent":82}]}}}
```

- **Keys** match windows in the same entry's `quota`: `weekly`, `fiveHour`, `model:<name>` for a `modelWindows` entry, and `bucket:<group>|<window>|<bucket>` for a `buckets` entry. With `buckets`, only bucket keys appear. `otherWindows` never has one. Ignore a key you don't know.
- **Each list** has one or two entries, one per `lookback` (`2h`, `24h`) with enough readings. `outcome` is `runs_out`, with `earlyMs`, how many milliseconds before the window's reset the limit would be reached (it can be fractional, so decode a number, not an integer; under 5 minutes, the desktop says about at the reset), or `left`, with `leftPercent` unused at the reset.
- **newestAt** is epoch milliseconds, the newest reading behind it. Stop showing it 30 minutes later, measuring from `serverTime` as for `asOf` below, and once its window has reset.
- **Absent** field, key or list: nothing to say, from too few readings, a limit already reached, a window with no percent or reset, or an older desktop. It is not a sign of spare capacity.

Only this GET sends it. `helperRouting.update`'s result and a refusal's `settings` don't, so after replacing the page's data with those, fetch again to get them. Reading it needs nothing beyond the GET itself.

### Smart routing

Lets an orchestrator's `cli: "auto"` pick between Claude Code and Codex for a helper, favoring the CLI that has used less of its plan limit, with Copilot as a last resort unless the person turns that off (`copilotAuto`). It balances plan use, not cost, and a helper stays on its provider for its whole task. A wake never decides again. Off unless a person turns it on. Fixtures: `helper-routing-auto.json`.

```json
"auto":{"effective":false,"source":"project","reason":"project_off",
 "scopes":{"app":{"value":true,"editable":true},
  "project":{"value":"off","choices":["off",null],"editable":true},
  "persona":{"value":null,"editable":false},
  "agent":{"value":null,"editable":true}}}
```

- **effective**: whether it would work now. **reason**, when it wouldn't, is one of `autoOffReasons`, with words in `labels.autoOff`. **source** is the level that decided: `agent`, `project`, `app`, `default` or `dispatcher_locked`, with words in `labels.autoSource`. `mcp_off` stays in `autoOffReasons` and the labels as a code only, for an older saved decision, and is never sent.
- **scopes**: each level's say, for the scope asked about: `app` always, `project` with `projectId` or `agentId`, and `persona` and `agent` with `agentId`. `persona` is always `{"value":null,"editable":false}`: personas were retired (#2901). For the Dispatcher nothing is `editable`.
- **The order:** `dispatcher_locked` is always off. Then a project's `off`, which can never be `on`. Then the agent's own, then the app's.
- **The agent's own:** `orchestration.autoHelpers` in `agent.update`, offered only when `modes` has `auto`. `true` or `false` sets it, at any time, also while the agent runs. `null` clears it, so the agent inherits the app's setting again. On a row or in settings, `orchestration.autoHelpers` is that switch, `true`, `false` or `null` while it inherits, and `orchestration.autoHelpersEffective` says whether Auto would work, with the app and the project included. Show the effective one. A non-boolean is 400 `invalid_orchestration`.

To change it, send `helperRouting.update` with `auto`: `true` or `false` at `scope: "app"`, or `"off"` or `null` at `scope: "project"` with `projectId` (404 `project_not_found`). A project scope takes nothing else. A project's `null` removes its override, and never turns Auto on: the levels below it decide. A stale write at project scope returns that project's fresh values.

A held start that names Auto has `requestedRouting.provider: "auto"`, and decides at approval. `helper.approve` then refuses with 409 `status:"rejected"`, code `no_candidate` or `auto_off`, as for `no_valid_mapping`: show `error.message`, offer no retry, and take the row from the snapshot.

**A provider looking unwell.** A start that names a CLI is never blocked by quota or a cooldown. It's only told, in `startWarning` on a held request, `warning` on `helper.approve`'s result, and `routing.warning` in a helper's settings, with `display.warning`:

```json
{"code":"quota_near_limit","asOf":"…","message":"codex-cli is close to its plan limit. The helper is started on it anyway, as asked."}
```

`code` is `quota_near_limit`, `quota_exhausted` or `cooling_down`. Show `message`, the server's words, and don't add a claim about capacity. It comes from what was already known and never asks a CLI, so there may be none where a limit hasn't been read yet. `asOf` is when it became known, on the same clock as `serverTime`. A held request's warning is from when it was asked. Approval decides again, so its result can differ or have none: show the result's. Don't block on any of them, and absent says nothing about capacity.

A helper Auto chose has this in its settings' `routing`, as of `decidedAt`, not live:

```json
{"mode":"auto","balanced":true,"reason":"lower_load","fallback":"candidate_skipped","quotaBasis":"known",
 "requested":{"provider":"auto","model":null,"effort":null,"difficulty":"hard"},
 "resolved":{"provider":"codex-cli","model":"gpt-6.1-sol","effort":"high","difficulty":"hard"},
 "source":{"provider":"auto","model":"builtin_mapping","effort":"builtin_mapping"},
 "load":{"claude-code":2,"codex-cli":0},
 "quota":{"claude-code":{"state":"known","asOf":"…","limitingWindow":"weekly"},"codex-cli":{"state":"unknown","unknownReason":"not_applicable","asOf":"…"}},
 "skipped":{"copilot-cli":"auto_not_supported"}}
```

- **balanced** is true only when Auto chose among providers. `persona_pinned` (a persona's pin decided, with `mode: "auto"` and `balanced: false`) only appears on a decision saved before personas were retired (#2901).
- **quotaBasis**: diagnostic only, with no labels: don't show it. `unknown_fallback` means the chosen provider's quota was unknown, and it was used only because every measured provider was close to its limit. `unknown_scored_as_healthy` is the same on an older decision, from a policy that scored unknown as known. Show `quota[provider].state` instead, which stays `unknown`. Never word it as healthy or available.
- **skipped**: why a provider wasn't considered, with words in `labels.skipped`.
- **pool** (#5689): present when Auto chose one pool of a CLI that reports several, with the group's name. A pool other than the one the preset model is in runs the first model the CLI lists for it, so `source` is `{"provider":"auto","model":"auto","effort":"cli_default"}` and `resolved.effort` is null. `quota[provider]` is the chosen pool's reading. Absent on older desktops and on CLIs with one pool.

The snapshot's row has the same codes as any helper: `routing:{mode:"auto",difficulty,provider,model,effort,reason}`.

### helperRouting.update

`{revision, scope, projectId?, cells?: [{provider, difficulty, model, effort}], reset?: {provider?, difficulty?}, auto?}`, with at least one of `cells`, `reset` and `auto`. `cells` and `reset` are for `scope: "app"`. `effort` null leaves the level to the CLI. `difficulty` takes any entry in `levels`, so `minimum` and `maximum` too. `reset: {}` resets everything, `{provider}` one provider, and `{provider, difficulty}` one cell. A reset runs before `cells`. The result is the page's data, so don't refetch.

- 409 `helper_routing_stale`: another edit got there first. Nothing was written, and the refusal's body has `revision` and `settings` with fresh values. Show them and let the person make the change again. Never retry on your own, because that could overwrite someone's edit.
- 409 `model_unavailable`, `effort_unavailable`: a live list doesn't offer it. `message` says what it does offer. Nothing was written.
- 400 `invalid_helper_routing`: a provider with no presets, a bad value, `default` as a model, an unknown scope, or anything but `auto: "off"|null` at project scope.

A value missing from a fallback list is accepted, and shows as `unverified`.

### Staying current

The snapshot's `helperRoutingRevision` and the `helper_routing:changed` event (`{revision}`) tell an open or cached page to refetch. The revision is opaque. It moves when a saved value changes, when an app-wide read finds a cell's state changed, or when something that decides Auto changes anywhere: a project's `off`, including from the desktop, or an orchestrator's switch. A list changing never makes your write stale: only a saved value does.

### A helper's routing

What the start decided, on a helper whose start named a CLI, model, effort or difficulty. Absent otherwise, and on helpers started before this. It goes if the helper's model or CLI is changed later.

The snapshot's agent row has codes only: `routing:{mode,difficulty,provider,model,effort,reason}`. Its settings have the whole record, and `display` with the words:

```json
"routing":{"mode":"preset","balanced":false,"decidedAt":"…","policyVersion":1,
 "requested":{"provider":null,"model":null,"effort":null,"difficulty":"hard"},
 "resolved":{"provider":"codex-cli","model":"gpt-6.1-sol","effort":"high","difficulty":"hard"},
 "source":{"provider":"orchestrator","model":"builtin_mapping","effort":"builtin_mapping"},
 "reason":"preset_on_cli","fallback":"none","context":{"status":"none"},
 "display":{"summary":"gpt-6.1-sol, high effort. From the helper settings for this difficulty.","reason":"From the helper settings for this difficulty"}}
```

`context.status` is `none`, `applied`, `reset` or `not_applied`. It has no words of its own. Show the [context notices](#context-choice) you already show, and don't add a second warning.

A held start's helper request has `requestedRouting:{provider,model,effort,difficulty}`, when it named any of them, and nothing resolved. The choice is made at approval.

## Dispatcher

The app-wide Dispatcher (#2533): one durable agent that coordinates the orchestrators in every project. It lives in its own folder under the Clubhouse base dir, which is no git repo, and is in no project, so it never appears in `projects`, `agents{}`, `GET /api/v1/projects` or `GET /api/v1/projects/:id/agents`. It is on by default, unless the switch in Settings > Dispatcher is saved off. The Clubhouse MCP always runs, so it never turns the Dispatcher off. Gated on `dispatcher.version >= 1` in capabilities:

```json
"dispatcher":{"version":1,"enabled":false,"flagOn":true,"requestsUnderWay":0,"voiceCallActive":false,"newLayout":true,"projectId":"__dispatcher__",
 "snapshotField":"dispatcher","event":"dispatcher:changed","commands":["dispatcher.setEnabled","dispatcher.update","dispatcher.setModels","dispatcher.clearChat","dispatcher.forgetEverything"],
 "settings":{"version":1,"path":"/api/v1/mobile/dispatcher/settings"}}
```

- **enabled**: it is on now.
- **flagOn**: always `true`. It was `false` while Clubhouse MCP was off at app level, which can no longer happen. The experimental flag it once reported is gone.
- **requestsUnderWay**: optional non-negative count of user requests handed off from the chat with no outcome back yet (#3261). Present on capabilities, the snapshot's `dispatcher` (when non-null), `dispatcher:changed` and the `dispatcher.setEnabled` result, whether enabled or off. Older desktops omit it; treat absence as zero. Older phones can ignore it.
- **voiceCallActive**: optional boolean indicating whether a live voice call with the Dispatcher (desktop or paired device) is currently starting or active (#5929). Present on capabilities, the snapshot's `dispatcher` (when non-null), `dispatcher:changed` and the `dispatcher.setEnabled` result. While `true`, Dispatcher Chat text input is locked until the call ends (`chat.send` for the Dispatcher Chat agent returns HTTP 409 `voice_call_active`; approvals, questions, and non-Dispatcher agents are unaffected). Older desktops omit it; treat absence as `false`. Older phones can ignore it.
- **newLayout**: always `true` (#3983). Older desktops send `false` while they run the classic layout, where the Dispatcher can be turned off but not on. The field stays, so keep reading it.
- **settings**: present when the desktop has the [Dispatcher settings](#dispatcher-settings) route and its four commands, which `commands` also lists. Gate them on `settings.version >= 1`.

### Snapshot

The snapshot's `dispatcher` is `null` only until the Dispatcher is first created. After that it is always present: while it is off it has `enabled: false`, keeps `agent`, and adds the fields in [While it is off](#while-it-is-off). While it is on:

```json
"dispatcher":{"enabled":true,"flagOn":true,"requestsUnderWay":0,"voiceCallActive":false,"projectId":"__dispatcher__",
 "agent":{"id":"durable_dispatcher","projectId":"__dispatcher__","name":"Dispatcher","kind":"durable","isDispatcher":true,"color":"indigo",
  "emoji":null,"branch":null,"model":null,"orchestrator":"claude-code","freeAgentMode":true,"access":"full_access","icon":null,"status":"sleeping",
  "detailedStatus":null,"executionMode":null,"hasSession":true,"lastActivityAt":1800000000000}}
```

`agent` is the `agents[projectId][]` shape with `projectId: "__dispatcher__"` and `isDispatcher: true`, and no `orchestration` (its orchestration settings are locked). It is the Dispatcher you talk to (#3036). Since that change its `id` is a new one, and its conversation starts fresh: work on agents happens out of sight under the Dispatcher's name, and only this agent is ever listed. Its chat, agent routes and commands take this `id`, and a phone should not keep an older one. It is in `agentIcons` when it has an image icon and in `agentsMeta` while it runs. `GET /api/v1/mobile/agents/state` has a row for it (`projectId: "__dispatcher__"`, `isDispatcher: true`) while it is on.

For the Dispatcher's display status, **Needs you**, **Error** and **Starting** take priority. Otherwise show **Working** while `requestsUnderWay > 0`, even if the visible chat is between turns or says Done. When the count returns to zero, use the chat's usual status. This count does not change `agent.status` or reveal the hidden work agent.

### Live changes

`dispatcher:changed` is broadcast and buffered for `mobile:replay` whenever `enabled`, `flagOn`, the agent id, `requestsUnderWay` or `voiceCallActive` change, from the desktop or a phone: `{"enabled":bool,"flagOn":bool,"agentId":"id"|null,"requestsUnderWay":number,"voiceCallActive":bool}` (`agentId` is null while it is off). Both `requestsUnderWay` and `voiceCallActive` are additive and optional for compatibility; no protocol version bump is needed. A fresh `snapshot` follows it, and also follows any change to its config (its CLI or model changed on the desktop). Add or drop the Dispatcher from that snapshot. See `dispatcher-requests.json` for request-only transitions with a sleeping chat.

### While it is off

Optional fields on the snapshot's `dispatcher`, `dispatcher:changed` and the capabilities' `dispatcher`, present only while it is off, and the same in all three. A phone that doesn't know them keeps working: `enabled` is `false`, and `agentId` in `dispatcher:changed` is `null`, as ever. An older phone drops the Dispatcher then, so it may not show one still running. The desktop can stop it.

| Field | Meaning |
| --- | --- |
| `offReason` | `switched_off` (its switch is off). `classic_layout` (an older desktop on the classic layout, with nothing saved on) is retained for compatibility and never sent since #3983. `mcp_off` is no longer sent. Tolerate other values. |
| `running` | Whether its session is running. |
| `status` | The same as `agent.status`, which for a desktop agent is `running` or `sleeping`. |
| `detail` | Plain text to show: `Turned off`. Older desktops also send `Needs the new layout`, with `classic_layout`. |
| `commandsWhileOff` | What is accepted for its id now. |
| `agent` | The record, in the same shape as `agents[projectId][]`, or `null` before it was first created. The snapshot's `dispatcher` keeps it while it is off, so history isn't lost. |

| State | `commandsWhileOff` | Reads | Anything else |
| --- | --- | --- | --- |
| `switched_off` | `dispatcher.setEnabled` | 404 `agent_not_found`, as ever | 409 `dispatcher_off`, as ever |
| `classic_layout` (retained for compatibility, never sent since #3983) | `dispatcher.setEnabled` | 404 `agent_not_found`, as ever | 409 `dispatcher_off`, as ever |

- `dispatcher.setEnabled` with `enabled: false` always works. With `true` it answers as under [dispatcher.setEnabled](#dispatchersetenabled).
- A shell in its folder is only for while it is on.
- The `mcp_off` states are gone: the Clubhouse MCP always runs.

Fixtures: `dispatcher-off-states.json` and `dispatcher-off-routes.json` for `switched_off`, the only off state sent. The `classic_layout` and `dispatcher_layout_off` codes stay defined but are never sent, so they have no fixtures since #3983. Fixtures from before these fields show the older shape: they are what a phone that doesn't know the fields reads.

### dispatcher.setEnabled

`{type:"dispatcher.setEnabled", enabled:bool}` is Settings > Dispatcher's switch. Result `{enabled, flagOn, agentId, requestsUnderWay, voiceCallActive}`, as `dispatcher:changed` (`requestsUnderWay` and `voiceCallActive` are optional on older desktops). Turning it off stops the agent and keeps its folder, notes and config, so turning it on again carries on. Turning it on is never refused for the layout. The 409 `dispatcher_layout_off` (an older desktop on the classic layout) is retained for compatibility and never sent since #3983. Turning on one that is on, or off one that is off, succeeds with the current state.

### Its agent

While it is on, its id works wherever an agent id does: the chat snapshot, chat history pages, `/chat/sessions`, `/content`, attachments, `/settings`, every `chat.*` command, `agent.start`, `agent.stop`, `agent.update`, `pty:attach`, and `GET /api/v1/agents/:id/sessions…` with `projectId=__dispatcher__`. While it is off and stopped, GET routes answer 404 `agent_not_found` and commands 409 `dispatcher_off`. While `voiceCallActive` is `true`, `chat.send` (including `/clear`) for the Dispatcher Chat agent returns 409 `voice_call_active` until the voice call ends; `chat.permission`, `chat.question`, and other agents' `chat.send` continue unaffected (#5929).

See [While it is off](#while-it-is-off) for what changes while it is off.

- **Shells.** `pty:spawn-shell` with `projectId: "__dispatcher__"` (with or without its `agentId`) opens a shell in its folder while it is on; otherwise `project_not_found`.
- **No git.** Git routes for `__dispatcher__` answer 409 `{"error":"not_git_repo"}`. Its settings' `details.changes`, `branch` and `worktree` are null.
- **No project.** `agent.create`, `agent.spawn`, `project.*` and `quick.*` with `projectId: "__dispatcher__"` are 409 `dispatcher_locked`.
- **Settings.** `GET /mobile/agents/:id/settings` has `isDispatcher: true`, `orchestration: null` and `notHonored`, the rows Settings > Dispatcher doesn't offer, to hide ([Dispatcher settings](#dispatcher-settings)). `orchestrator`, `model`, `runtime`, `freeAgentMode` and `access` are `editable: "always"` (as on Settings > Dispatcher they apply the next time it starts), `idleSleep` `"always"`, and `name`, `color`, `emoji`, `persona` and `clubhouseMode` `"never"`.
- **agent.update.** Only `orchestrator`, `model`, `runtime`, `freeAgentMode`, `access`, `idleSleep` and `contextWindow`, at any time. A new `orchestrator` resets `model` to `default` unless the command sets one; `model` must be `default` or one the CLI lists (400 `invalid_model`). `name`, `color`, `emoji`, `persona`, `clubhouseMode` or `orchestration` are 409 `dispatcher_locked`, the desktop's own rules.

The Dispatcher can change its own color, emoji and image through the `update_agent` MCP tool, and the `clubhouse` CLI can change them too (#2645). A phone can't: `agent.update` stays `dispatcher_locked` for them. A fresh `snapshot` carries the new look. Its name stays "Dispatcher", whichever look it has. Messages it sends name it as the sender like any agent; find it in `dispatcher.agent`, not `agents`.

Messages other agents send the Dispatcher arrive as `user_message` with `source: "mcp"` and [`routed`](#live-events-and-replay) naming the sender, as for any agent. `content` is what the Dispatcher received, with a `[FROM:<name>@<project>]` tag in the text, and that tag is all older transcripts have.

**Its chat is a group chat (#3043).** Live, on replay, in history pages and from `/chat/events/{seq}`, its chat comes as the desktop draws it: the same shapes, without tool calls, thoughts, plan documents, subagent work, Clubhouse updates or its own hand-offs, and with task ids, routing tags and JSON cleaned out of `routed` and the final `agent_message`. State events (turns, the session, the queue, approvals, questions) all still come, so `seq` can skip; `lastSeq` counts every event. Every other agent's chat comes whole.

### Other computers' Dispatchers (#3349)

The capabilities' `dispatcher.presence` is `{"version":1,"snapshotField":"dispatcherPresence","event":"dispatcher:presence"}`. The snapshot's top-level `dispatcherPresence` is `{"remotes":[...]}`: one entry for each other computer in this person's Annex Network, never phones, sorted by machine name. Each entry has `machineId` (lowercased fingerprint), `machineName`, `address` (the controller's machine-qualified address, or null while it is unknown), `dispatcherName` (or null), `label` ("<Dispatcher name> on <machine>"), `state` (`online`, `working`, `asleep`, `offline`, `off` or `unknown`), `lastSeen` (ISO, only while `offline`) and `link` (`{"state":"active"|"paused"|"unavailable","reason"?:string}`). `dispatcher:presence` is broadcast and buffered with the same object whenever it changes. Read-only: there are no presence commands. Phones that don't know the field ignore it. Show the `label`, never a bare id or address.

### Dispatcher settings

Settings > Dispatcher from a phone (#3206): Behavior, Choose models yourself (#3191), name, look and personality, today's usage, and its two resets. Gated on `dispatcher.settings.version >= 1`. Everything here works only while it is on, except Forget everything, which the desktop offers while it is off too: its memory is kept then (#4663).

`GET /api/v1/mobile/dispatcher/settings` answers 404 `{"error":"dispatcher_off"}` while it is off or not created yet. While it is off and was created, the 404 also carries Forget everything's confirmation, `{"error":"dispatcher_off","forgetEverything":{"expectedState":"opaque"}}`; offer only Forget everything then. While it is on:

```json
{"version":1,"epoch":"uuid","agentId":"durable_dispatcher",
 "behavior":{"value":"standard","editable":"always","applies":"now","setsModels":true,"auto":{"ready":true},"note":null,
  "choices":[{"id":"light","label":"Light","description":"…"},{"id":"standard","label":"Standard","description":"…"},{"id":"thorough","label":"Thorough","description":"…"}]},
 "models":{"byHand":false,"editable":"always","note":"…",
  "applies":{"provider":"next_start","model":"now_or_next_start","effort":"now_or_next_start","contextWindow":"next_start"},
  "roles":[{"id":"chat","label":"Talking with you","help":"…","pick":null},{"id":"work","label":"Working in the background","help":"…","pick":null}]},
 "identity":{"name":{"value":"Dispatcher","editable":"always","maxLength":40},"color":{"value":"indigo","editable":"always"},"emoji":{"value":null,"editable":"always"},"hasImageIcon":false},
 "personality":{"value":{"preset":"concise","text":"…"},"editable":"always","applies":"next_start","maxLength":2000,
  "presets":[{"id":"friendly","label":"Friendly","description":"Warm and upbeat","text":"…"},{"id":"custom","label":"Custom","description":"Write your own","text":null}]},
 "usage":{"day":"2027-01-15","conversations":{"turns":4,"turnsWithoutUsage":0,"input":182000,"cachedInput":120000,"cacheWrite":9000,"output":6400,"reasoning":0,"costUsd":0.42,"costIsEstimate":true},"background":{…}},
 "notHonored":[{"setting":"model","reason":"behavior"},{"setting":"contextWindow","reason":"behavior"},{"setting":"runtime","reason":"not_offered"},{"setting":"freeAgentMode","reason":"not_offered"},{"setting":"access","reason":"not_offered"}],
 "clearChat":{"expectedState":"opaque","applies":"next_start"},
 "forgetEverything":{"expectedState":"opaque"}}
```

Draw `label`, `description`, `help` and `note` as sent; they are the desktop's words.

- **behavior**: the level, saved at once (`applies: "now"`). The models it gives switch a running chat where the CLI allows, otherwise at the next start. `setsModels` is false while the models are chosen by hand: then Behavior only sets how often it checks in, and each choice's `description` says only that. `auto` is `{ready:true}` or `{ready:false, code:"auto_not_supported"|"no_valid_mapping"}`, and `note` is the line to show under the field, or null.
- **models**: Choose models yourself. `byHand` is the switch. Each role is one row of Settings > Dispatcher, with `pick` `{provider, model, effort, contextWindow}` (each `default` or null meaning the CLI's own), or null before the switch was first turned on. Picks are kept while the switch is off, so turning it on again restores them. `applies` says when a change to each field takes effect. Model and effort lists come from the [create options](#create-options) `orchestrators`.
- **identity**: its name (at most `maxLength`, one line), color (a [create options](#create-options) `colors` id), emoji, and whether it has an image icon, which a phone can't set. Setting an emoji replaces an image.
- **personality**: what it's told about how to sound. A preset fills the text; the text is always what it's told. `applies: "next_start"`: its chat reads it when a session starts.
- **usage**: today's split, the same numbers as Settings > Dispatcher. `conversations` are your chats with it and the work you hand it; `background` is the check-ins and memory upkeep it runs on its own. Token figures add up what the provider reported, and a turn that reported nothing counts in `turnsWithoutUsage` instead. The desktop's labels are "Conversations today" and "Background work today", with "None yet" for no turns.
- **notHonored**: despite the name, the rows of its raw agent settings ([Its agent](#its-agent)) that Settings > Dispatcher doesn't offer, so a phone hides them to match. The same list is on `GET /mobile/agents/:id/settings` as `notHonored`. `agent.update` still takes every one of them, as the desktop's own update does, and older phones rely on that. `reason` says what a change does:
  - `not_offered` (`runtime`, `freeAgentMode`, `access`): the desktop doesn't show it for the Dispatcher, but a change from a phone is saved and applies at the next start, as for any spawn setting.
  - `behavior` (`model`, `contextWindow`, listed only while `models.byHand` is false): Behavior owns it. Behavior gives the model before each start, so a saved model doesn't last, except while Behavior's Auto isn't ready (`behavior.auto.ready` false), when the Dispatcher keeps the model it has and a saved one is used. A saved `contextWindow` is kept, but the desktop doesn't offer it.
  - With `models.byHand` true, `model` and `contextWindow` aren't listed: `orchestrator`, `model` and `contextWindow` in `agent.update` save the pick for talking with you.

  Tolerate settings and reasons you don't know.
- **clearChat**, **forgetEverything**: the confirmations ([Confirmations](#confirmations)). `clearChat.applies` is `now` when its chat is running (it starts a new conversation at once) and `next_start` when it sleeps. `expectedState` is null for a client without the pinned certificate, which can't send commands.

Every command below refuses with 409 `dispatcher_off` while it is off, except `dispatcher.forgetEverything`, which refuses it only before the Dispatcher was ever created. Their results are the settings payload without `version` and `epoch`, except the two resets. A fresh `snapshot` follows a change to its name or look.

**`dispatcher.update`** `{behavior?, name?, color?, emoji?, personality?}`, at least one. Everything is checked before anything is written.

- **behavior**: `light`, `standard` or `thorough` (400 `invalid_behavior`).
- **name**: one line; control characters become spaces, and it is trimmed and capped at `maxLength`. Nothing left is 400 `invalid_name`.
- **color**: a `colors` id (400 `invalid_color`). **emoji**: up to 16 UTF-16 units, or null to clear it.
- **personality**: `{preset?, text?}`, at least one. `preset` alone fills that preset's text (Custom keeps the current text). `text` alone becomes Custom unless it is exactly a preset's text. Both saves both. Empty text reads as Concise, as on the desktop. An unknown preset, or text over `maxLength`, is 400 `invalid_personality`.

**`dispatcher.setModels`** `{byHand: bool}`, or `{role: "chat"|"work", provider?, model?, effort?, contextWindow?}` with `effort` and `contextWindow` null for the CLI's default. Not both at once. A malformed change is 400 `invalid_models` with the reason. A change the desktop refuses (the switch is off, a provider Clubhouse doesn't know, a model the CLI doesn't list, a context its model doesn't offer) is 409 `models_refused` with its sentence, and nothing is kept. Turning it on seeds each pick from what it runs now; turning it off puts Behavior back in charge of the models.

#### Confirmations

Start new chat (the `clearChat` command) and Forget everything each need explicit confirmation, the precondition pattern `agent.providerChange` uses. The phone reads the settings route, asks the person, and sends the `expectedState` used when opening the confirmation. If a refresh produces another token, use it only for a new confirmation. Treat it as opaque. It is bound to this phone and this action, and to what the question showed. A token for one never confirms the other. It goes stale when:

- that action has run since, from the phone, another phone or the desktop (Start new chat in its menu, Settings > Dispatcher's Forget everything);
- its switch turned the Dispatcher off or on since;
- for Start new chat, the conversation it would end changed, or the chat woke or went to sleep;
- for Forget everything, anything it would erase changed since it was read: a file in its memory (or its record of what was read), the old notes or a notes archive was added, removed or rewritten, a save file a crash left there appeared or went, the news held for the next check-in changed, a damaged news copy eligible for removal appeared, disappeared or changed, or the app data directory mapping changed. That happens as the Dispatcher works. Read the route again right before asking, and expect `stale_state` if the person waits a long time.

A token that doesn't match now is 409 `stale_state` (message: "This changed since you were asked. Check again and confirm.") and nothing happens. Read the route again and ask again. A token works once. Forget everything consumes it when the reset is reserved, even if cleanup fails. A new command using a consumed token gets `stale_state`, while an identical retry with the same commandId gets the receipt. Two commands with the same token can't both run. Tokens don't survive a desktop restart.

While the desktop can't verify the data folder or the Dispatcher folder, read or recover the news waiting for a check-in, or finish scanning for damaged news copies, `forgetEverything.expectedState` is null with the Dispatcher either on or off. Disable Forget everything and say it is currently unavailable. Clear chat has its own confirmation. Forget everything checks the confirmed scope again after waiting for in-progress saves. If the scope changed or the news or copy scan is still unreadable, the command returns 409 `stale_state` before erasing anything. Fetch a fresh token and ask the person to confirm again. During cleanup the desktop checks the data directory mapping and each confirmed damaged copy before trying to delete it. The same [damaged-copy rules](dispatcher.md#forget-everything) apply on the desktop and phone. A copy that appears or is replaced after the final scope check can remain and cause the reset to report a cleanup failure.

**`dispatcher.clearChat`** `{expectedState}`: its conversation starts over, as Start new chat in its menu does. The command keeps the name `clearChat`. Its memory, its agents and their connections, Actions and news waiting for the next check-in all stay. Result `{cleared:"now"|"next_start"}`. A clear that fails is 409 `clear_failed` (outcome `failed`) with the reason. Desktop words: "Start a new chat?" with the button "Start new chat", and "The chat starts over. <name> still remembers what you decided and who is doing what, and keeps working on what it is handling. Your agents, connections and Actions stay as they are."

**`dispatcher.forgetEverything`** `{expectedState}`: its memory goes and starts over empty, as Settings > Dispatcher's Forget everything does, on or off. This can't be undone. Its chat, agents, connections, Actions and settings stay. The result gives the number of folders and files removed (`removed`) and the number of pending news items dropped (`heldNews`). A successful reset includes `damagedCopiesKept: true` only if the final scan finds a top-level entry with an exact [damaged-copy name](dispatcher.md#forget-everything) that cannot be removed safely. Tell the person that some copies remain. These entries do not affect the confirmation token unless they become eligible for removal. Older hosts can omit the field and may leave old damaged copies in place. When support is unknown, qualify the promise as in remote Settings. “If that computer supports it, Clubhouse removes old damaged copies when it’s safe and tells you if any remain.” The desktop confirmation reads "Forget everything?" and "<name> forgets its notes on your agents and your work, its timeline, and any news waiting for the next check-in. Clubhouse removes old damaged copies when it’s safe and tells you if any remain. This can’t be undone. Your agents, connections, Actions, settings and its chat stay. To start the chat over too, use Start new chat in its menu."

It succeeds only when everything it erases is gone. When something can't be erased (a file another program holds open, say), it erases the rest and the command fails with the generic `command_failed`. The confirmation is used up either way: read the route again, ask again, and a new command finishes the job (#6754).

Fixtures: `dispatcher-settings.json` (the route off, on, off again after a forget (`offWithMemory`), and with the models chosen by hand, with `notHonored` from the agent settings in both modes), and `commands/dispatcher.update.json`, `dispatcher.setModels.json`, `dispatcher.clearChat.json` and `dispatcher.forgetEverything.json` with every refusal.

## Project state

The desktop sidebar folds projects into "N idle projects" (docs/chrome-redesign-spec.md §5.4). The state behind it now lives in the desktop's main process (`project-state.json` in userData), not renderer localStorage, so a phone sees the same pins, inactive marks and idle projects. Older desktops don't advertise `projectState` and don't send these fields; keep local pins and idle there.

The snapshot adds, for every project in `projects`:

```json
"projectState": {"proj_1": {"lastActivityAt": 1800000000000, "pinned": false, "inactive": false, "idle": true}},
"idleDays": 7
```

- `lastActivityAt`: epoch ms of the last project activity (an agent running or waking, a quick agent starting, a desktop tab opened), or `null` before the desktop has seen the project. Written at most once a minute per project.
- `idle`: computed by the desktop, so the phone doesn't re-implement the rule. A project is idle when it is unpinned, has no agent with status `running`, and is either marked inactive or had no activity for more than `idleDays` days. `idleDays` 0 means only marked projects are idle. The desktop also keeps its own selected project out of the idle section; that doesn't apply to a phone.
- Both fields are left out until the desktop has moved the state out of localStorage. That happens once, when a desktop window first opens after the update.

Commands follow the desktop's rules:

- `project.setPinned {projectId, pinned}`: pinning puts the project last among the pinned.
- `project.setInactive {projectId, inactive:true}`: refused with 409 `project_pinned` for a pinned project (unpin it first).
- `project.setInactive {projectId, inactive:false}`: clears the mark and counts as activity now, as on the desktop, so the project stops being idle.

Both return the project's entry, `{projectId, lastActivityAt, pinned, inactive, idle}`. Asking for the state the project already has succeeds. Errors: 404 `project_not_found`; 409 `project_state_unavailable` before the state has moved into main. After each command, and after every change made on the desktop, connected clients get a fresh `snapshot`.

### Linked project state

Gate on `linkedProjectState.version >= 1` (`{"linkedProjectState":{"version":1}}`). A desktop with it shares Pin and Mark inactive across the copies of a project in a [linked group](#linked-projects) on every Annex Network computer.

- A `projectState` entry of a linked project has `linked: true`. Its `pinned`, `inactive` and `idle` already reflect the group: every copy's desktop reports the same `pinned` and `inactive` once synced. `lastActivityAt` and `idle` are still that desktop's own; activity isn't shared, except that an explicit Mark active of an inactive project is recorded as activity on every copy. A pinned group never reports `inactive: true`, even if a mark made at the same time on another computer is newer; once unpinned, the newest mark applies.
- `project.setPinned` and `project.setInactive` on any copy apply to the whole group. Send once, to any connected desktop that has a copy; the result has `linked: true`. Pinning also clears inactive on every copy. `project_pinned` refuses Mark inactive when the group is pinned, including when it was pinned on another copy.
- When the group changes on another computer, each desktop pushes its connected clients the ordinary top-level snapshot frame, `{"type":"snapshot","payload":{...}}` (the same message as `snapshot.json`), as soon as it hears, so there's no need to ask for one. Read `payload.projectState` from it. It isn't a sequenced event, so there's nothing to replay: a reconnect's snapshot carries the current values. The same push follows a phone's own command and any change made on the desktop. A desktop applies a change at once; other desktops apply it within normal sync latency, or when they reconnect. There is no per-copy acknowledgement or pending count (a desktop can't know which other computers have heard), so show the group's value from the desktop you sent to and reconcile with later snapshots.
- Show one Pin and one Mark inactive per linked group, not one per machine. Without the capability, or for projects without `linked`, keep per-copy behaviour.

The canonical `test/fixtures/annex-mobile/linked-project-state.json` has a snapshot with a linked project, a Pin and the snapshot after it, and the whole frame a phone receives after a change on another computer (`changedOnAnotherComputer.frame`). `commands/project.setPinned.json` and `commands/project.setInactive.json` have `linked:` cases.

## Finished quick agents

The desktop's project start page lists quick agents that have exited under "Finished, waiting on you", with Dismiss and Clear all. The list now lives in the desktop's main process (`finished-quick-agents.json` in userData), not renderer localStorage, so a phone sees the same list. It covers every quick agent, whether started on the desktop, by another agent, or from a phone, and outlives the ~60 s that an exited quick agent stays in `quickAgents`. Older desktops don't advertise `finishedQuickAgents` and don't send the field; keep the phone's own list there.

The snapshot adds, for every project in `projects` (an empty array when it has none):

```json
"finishedQuickAgents": {"proj_1": [{"agentId": "quick_1", "name": "swift-fox", "prompt": "Fix the flaky test", "summary": "Fixed the race in …", "exitCode": 0, "finishedAt": 1800000000000, "parentAgentId": "durable_1"}]}
```

- Newest first, at most 50 per project; older ones drop off, as on the desktop.
- `prompt` is the mission the agent was started with. `summary` is the agent's own summary, or `null` when it left none.
- `exitCode` is 0 when the agent left a summary, whatever its process exit code (quick agents are often stopped after finishing). `cancelled: true` is added when the user stopped it.
- `parentAgentId` is present when another agent started it.
- `finishedAt` is epoch ms.
- The field is left out until the desktop has moved the list out of localStorage. That happens once, when a desktop window first opens after the update.

Commands:

- `quick.dismiss {projectId, agentId}`: removes one entry. Dismissing one that isn't in the list succeeds.
- `quick.clear {projectId}`: empties the project's list.

Both return `{projectId, finishedQuickAgents: [...]}`, the project's list after the change. Errors: 404 `project_not_found`; 409 `finished_quick_agents_unavailable` before the list has moved into main. After each command, and after every change on the desktop (an agent finishing, a dismissal), connected clients get a fresh `snapshot`.

## Terminals

A paired phone is a full controller (maintainer decision, #2476), so it can open the same terminals as the desktop's Terminal panel: a shell at a project root or at an agent's worktree. It can also view and type into a terminal-mode agent's own PTY. Everything here is WebSocket-only, so it always runs on a pinned mTLS connection.

Capabilities: `terminal: {version:1, projectShell:true, agentShell:true, agentAttach:true, maxShellsPerConnection:8, maxInputLength:65536}`. Older desktops have no `terminal`. They accept `pty:spawn-shell` at the project root only (an `agentId` is ignored), send shell output to every client through replay, and have no `pty:close` or `pty:attach`.

### Shells

- `pty:spawn-shell {sessionId, projectId, agentId?}` → `pty:spawn-shell:ack {sessionId, cwd}`.
  - The phone picks `sessionId`: any string of 1–128 characters, unique among its open shells. Use an unguessable random id, such as a random UUID, never a counter or a name: some answers about an id (for example a spawn over another connection's shell is `session_in_use`) say that it exists.
  - The shell opens where the desktop's Terminal panel opens for the same selection. Without `agentId`, that's the project root. A durable agent opens at its worktree, or at the project root when it has none. A quick agent opens at the folder it runs in. `cwd` is the resolved absolute directory.
  - It's an interactive login shell (`$SHELL -il`, or the default shell on Windows), starting at 120×30. Send `pty:resize` once the view knows its size.
  - Spawning a `sessionId` the phone already owns replaces that shell.
- `pty:input {agentId: sessionId, data}` and `pty:resize {agentId: sessionId, cols, rows}`. These are the existing messages, keyed by `agentId`. `data` is at most `maxInputLength` UTF-16 code units.
  - Raw bytes, such as legacy (X10) mouse reports, can go as `pty:input {agentId, binary}` instead: one character per byte (U+0000 to U+00FF), written to the terminal unconverted, with the same length limit and refusals. Send `data` or `binary`, never both (`data` wins). A message with a character above U+00FF is ignored, and so is any `binary` message on a desktop that predates it.
- `pty:data {agentId: sessionId, data, outputSeq}` and `pty:exit {agentId: sessionId, exitCode}` go **only to the connection that spawned the shell**. They carry no top-level `seq` and are never kept for replay, so `replay` and `mobile:replay` never return shell output.
- `pty:close {sessionId}` → `pty:close:ack {sessionId}`. The shell is killed, and no `pty:exit` follows.
- Lifetime: a shell lives until it exits (`pty:exit`), the phone closes it, or its connection drops. On a desktop with `shellReattach`, a dropped connection detaches its shells instead (see [Reattaching a shell](#reattaching-a-shell)). An older desktop ends them, so after a reconnect you spawn again. They also end when Annex stops.
- At most `maxShellsPerConnection` shells per connection. On a desktop with `shellReattach`, the device's detached shells count too.

### Reattaching a shell

When a phone's connection drops, for example while it is in the background to open a login page, its shells keep running for a short grace, still waiting for input. The phone can take each one back: the same PTY and the same process, with its screen.

**Capability:** top-level `shellReattach: {version:1, graceSeconds:300}`. `version` 1 is exactly this contract. Use reattach only when `version` is exactly 1 and `graceSeconds > 0`. A missing or malformed block, or any other version, means legacy behaviour: shells end with their connection. A future incompatible change gets a new version number. An older desktop has no `shellReattach` and silently ignores `pty:reattach-shell`, so never send it there.

**While detached** (from the drop until a reattach, at most `graceSeconds`):
- The shell is private. Its output goes to no connection and never into replay; the desktop keeps it in the PTY's own bounded buffer (2 MB) for the reattach snapshot.
- `pty:input`, `pty:resize`, `clipboard:image` and `pty:attach` for it are refused, from any connection.
- `pty:close {sessionId}` from the same device ends it without reattaching (`pty:close:ack`).
- It ends right away when the device's pairing is removed or forgotten, within 30 seconds when the device stops being allowed here in some other way, when the desktop disconnects the device, when the connection was closed for a removed pairing (4401), when the process exits, when the grace runs out, and when Annex stops or the app quits.
- A device keeps at most `maxShellsPerConnection` detached shells; past that, the oldest ends, and its reattach gets `session_expired`.

**Reattach:** `pty:reattach-shell {sessionId, cols?, rows?}` → `pty:reattach-shell:ack {sessionId, cwd, buffer, outputSeq, cols?, rows?, scrollbackLines?}`.
- Only the same paired device can reattach: the same pairing and the same certificate, still allowed, as for every control frame. A session id alone is never enough.
- `cols`/`rows` resize the PTY before the snapshot is taken, when both are within the `pty:resize` limits: whole numbers from 1 to 1000 columns and 1 to 500 rows, at most 250,000 cells in all. Otherwise they are ignored, not refused: the reattach goes on, the shell keeps its size, and the ack's `cols`/`rows` report it.
- `buffer`, `outputSeq`, `cols`, `rows` and `scrollbackLines` mean what they do in `pty:attach:ack`, with the same 8 MiB limit. Live output follows as `pty:data {agentId: sessionId, data, outputSeq}` to this connection only.
- Output can reach this connection **before** the ack: the shell is its from the moment of the claim, and the snapshot is taken after. Buffer `pty:data` for the session until the ack arrives, then drop every frame with `outputSeq <= ack.outputSeq`; of a frame that straddles it, keep only the last `outputSeq - ack.outputSeq` units. If the reattach is refused instead, discard what you buffered.
- A reattach never starts a shell. "New shell" after a refusal is a `pty:spawn-shell` with a **new** `sessionId`, sent only when the user asks. Never answer a refusal, including a code you don't know, by spawning.
- The same device may also reattach a shell that another of its connections still holds (a connection the desktop hasn't seen drop yet). The later claim wins. The earlier connection gets `error {code:"session_in_use", op:"pty:reattach-shell", sessionId}`, then no more of the shell's output, and its input, resize and close for it are refused. Two reattaches racing for the same shell end with exactly one ack; the other gets `session_in_use`.
- A spawn is never a reattach. `pty:spawn-shell` from the same device over its own detached shell replaces it with a new shell, as over its own attached one, so a phone that doesn't reattach still gets a working shell.
- A spawn ack that never went out (the connection closed while the shell started) ends that shell, so a reattach for it gets `session_not_found`. An ack that went out but was lost in transit leaves the shell detached, and a reattach returns it.

**Refusals:** `error {message, code, op:"pty:reattach-shell", sessionId}`. `message` and `code` are the same stable string. An older phone reads `message`, a newer one `code`. `sessionId` is the one sent; it is left out only when the request had no string id. Nothing changes on the desktop for a refusal, except as noted.

| `code` | Meaning |
| --- | --- |
| `session_not_found` | No shell of this device has this id. That covers an id that was never created, one that was closed, a desktop restart, and every id that isn't this device's: another device's shell, a desktop terminal, an agent PTY. They all look the same. |
| `session_expired` | This device's shell ended because the grace ran out. |
| `session_exited` | This device's shell's process ended while detached. `exitCode` is included when known. |
| `session_in_use` | This device's shell, claimed by a later reattach from the same device (also sent to a connection that held it when it is taken). |
| `authorization_revoked` | The device was no longer allowed, before or during the reattach. A shell of this device under that id ends. |
| `invalid_session_id` | `sessionId` missing, not a string, empty, or longer than 128 characters. |
| `too_many_shells` | Taking it would put this connection over `maxShellsPerConnection`, counting the device's detached shells. |
| `terminal_unavailable` | The screen can't fit in one frame. The shell stays detached, with the grace it had left; try again. |
| `internal_error` | An unexpected desktop failure. The shell stays detached. |
| `busy` | The connection has too many lifecycle requests in flight. Nothing was claimed; try again. |

`session_expired` and `session_exited` are remembered for an hour, at most 256 per device (and 4096 in all), and only for the device that owned the shell. After that, or after a desktop restart, the answer is `session_not_found`.

`GET /api/v1/agents/:id/buffer` serves a controller's shell only to the device that spawned it (attached or detached). Asked for any other device's shell, it answers exactly as for an id with no terminal: 200 with an empty body. Agent and desktop terminals are served as before. `agent:kill` for another connection's shell answers `agent_not_found`, as for an unknown id.

`GET /api/v1/agents/:id/shell-busy` answers `{"busy": boolean}`: whether that terminal is running something other than its shell (always `true` for a live terminal on a Windows host, which doesn't report the foreground process). It follows the buffer route's visibility, so another device's shell and an id with no terminal both answer `false`. A host without the route answers 404; treat that as busy.

A desktop controller (another computer controlling this one) gets the same detachment as a phone. It never reattaches, so its shells wait out the grace, or are replaced when it spawns the same id again.

### Attaching to an agent's PTY

For agents running in a terminal (`executionMode: "pty"`; chat and headless agents have no PTY):

- `pty:attach {agentId}` → `pty:attach:ack {agentId, buffer, outputSeq, cols?, rows?}`. `buffer` is the agent's current screen and scrollback, serialized as terminal output. `cols`/`rows` is the PTY's size, when known. A frame is at most 8 MiB, so a large buffer drops old scrollback: `scrollbackLines` then says how many lines it kept, and the screen and cursor are whole. Raw output with no mirror is rebuilt through a terminal first. Its resynchronized start carries checkpointed bracketed paste and application cursor modes, but other earlier modes are not reconstructed. A command cut by the shortening is skipped to its end, so a mode it sets is still carried; see [the replay limits](terminal-input-mode-replay.md). If even the screen is over the limit there's no ack: you get an `error` with `terminal_unavailable`, the agent keeps running, and you can try again. `GET /api/v1/agents/:id/buffer` has the same limit: `x-clubhouse-scrollback-lines` says how many lines it kept, and it answers 503 `{"error":"terminal_unavailable"}` in that last case.
- Live output is the existing broadcast `pty:data {agentId, data, outputSeq}`, which every controller already receives. There is no subscription and no `pty:detach`: to stop viewing, stop rendering. `outputSeq` counts output in UTF-16 code units and is the count after its chunk. Drop frames with `outputSeq <= ack.outputSeq`; of a frame that straddles it, only the last `outputSeq - ack.outputSeq` units are new. Frames may arrive before the ack, so buffer them until it does.
- `pty:input {agentId, data}` types into the agent. `pty:resize {agentId, cols, rows}` resizes the agent's **real** PTY, and the desktop's view reflows with it. A phone shouldn't resize an agent PTY unless the user asks to; render at the snapshot's `cols`/`rows` instead.
- `pty:exit {agentId, exitCode}` (broadcast, as before) ends the view.

### Errors

Errors use the existing envelope with correlation fields: `error {message, op, sessionId?, agentId?}`. `op` is the request type. Shell errors carry `sessionId`, except input and resize, which carry the `agentId` they were sent with. Attach errors carry `agentId`.

| `message` | `op` | Meaning |
| --- | --- | --- |
| `invalid_session_id` | `pty:spawn-shell` | `sessionId` is missing, not a string, or longer than 128 characters. |
| `project_not_found` | `pty:spawn-shell` | No such project. |
| `agent_not_found` | `pty:spawn-shell`, `pty:attach` | Spawn: the agent isn't a durable agent of the project or a running quick agent in it. Attach: `agentId` is missing. |
| `session_in_use` | `pty:spawn-shell` | The id belongs to an agent, a desktop terminal, or another connection's shell. |
| `too_many_shells` | `pty:spawn-shell` | The connection already has `maxShellsPerConnection` shells. |
| *(spawn error text)* | `pty:spawn-shell` | The shell failed to start, for example when the worktree folder is missing. |
| `internal_error` | any terminal message | An unexpected desktop failure. On `pty:input` the error also has `code: "pty:input_refused"`: the input was dropped and the terminal stays open. |
| `session_not_found` | `pty:close`, `pty:input`, `pty:resize` | Close: the connection doesn't own this shell. Input/resize: it's another connection's shell. |
| `pty:input data exceeds 64KB limit` | `pty:input` | `data` is longer than `maxInputLength`. |
| `invalid_size` | `pty:resize` | `cols` and `rows` are numbers but not whole numbers from 1 to 1000 columns and 1 to 500 rows, at most 250,000 cells in all. The terminal keeps its size. A missing or non-number size is ignored, as before. |
| `host_restarting` | `pty:input` | The desktop is preparing to restart and takes no new terminal input. The error also has `code: "pty:input_refused"`: the input was dropped and the terminal stays open. Reconnect after it restarts. |
| `agent_not_terminal` | `pty:attach` | A chat or headless agent. |
| `agent_not_running` | `pty:attach` | No running PTY by that id, or the id is a shell rather than an agent. |
| `terminal_unavailable` | `pty:attach` | The terminal's state is too large to send, even the screen alone. The agent keeps running. Don't retry automatically. |

`pty:reattach-shell` refusals are listed under [Reattaching a shell](#reattaching-a-shell).

A desktop controller's image paste, `clipboard:image {agentId, base64, mimeType}`, that fails while the image is saved or pasted is answered `error {message, code, op:"clipboard:image", agentId}`. `message` and `code` are `host_restarting` while the desktop is preparing to restart, else `internal_error`. The terminal stays open. Phones don't send it: they upload [image attachments](#image-attachments).

## Contract fixtures

`test/fixtures/annex-mobile/` holds a canonical example of every message in this document: capabilities, icon refs and their routes, a snapshot over its limit and the canvas routes, [chat links](#chat-links) in `chat-links.json`, frames over the limit, large tool output, the WebSocket snapshot (agents, quick agents, `projectState`, `finishedQuickAgents`, `helperRequests`, `grantRequests`, theme), the grant request events, the chat snapshot with `chatControls`, `slashCommands` and `contentRoots`, create options and agent settings, a request and receipt for every `MOBILE_COMMAND_TYPES` command with each refusal its code path can reach, one `chat:event` of every chat event type followed by `user_message` with each form of `routed` (one sender, a burst, `fromClubhouse`, no `sender`), every kind of sender and how to draw it, queued bursts, every `pty:*` message and error, `mobile:replay`, the attachment upload's answers, and the [oversized command](#oversized-commands) refusal in `command-too-large.json`, with its exact response bytes. The phone (Clubhouse Go) vendors these files and decodes each one in its contract tests, and checks that the commands it builds match the requests here. Neither side tests only against its own fakes.

`src/main/services/annex-mobile-contract.test.ts` writes them. It runs the real annex-server, mobile-control, mobile-agents, mobile-helper-requests, mobile-attachments and chat echo code over pinned mTLS and the WebSocket handler. Only the leaves are faked (disk, git, CLIs, PTYs, the orchestrator side of helper requests, and the saving of a lasting grant and the message to the agent for grant requests). The output is deterministic: fixed ids and clock, sorted keys, and random UUIDs (epochs, tokens, attachment and helper request ids) renumbered `00000000-0000-4000-8000-<n>` in order of first appearance.

- `npm run fixtures:annex-mobile` rewrites the files. Commit them with the change that caused them.
- `npm run fixtures:annex-mobile -- --check` (and the suite itself, in `npm test`) fails when a file is stale or extra.
- A changed fixture is a protocol change: keep it additive, update this document, and tell the phone side.
- A new command type or chat event type fails the suite until it has an example.

A helper is `durable_docs` in `snapshot.json` and `agent-settings-helper.json`; the other agents there are top-level.

`sender-identity.json` is for [Who sent a message](#who-sent-a-message). `catalog` is the snapshot's agent rows and `agentIcons`, `frames` are the live `chat:event`s, and `expected` is, for each event, what the desktop's code draws given only `catalog` and that event: `{from:"you", text}` or `{from:"others", parts:[{name, agentId, text, avatar}]}`, where `agentId` is the row it found or null. `avatar` is null, `{type:"quick"}`, `{type:"emoji", emoji, background}`, `{type:"image", image}` or `{type:"initials", initials, background}`, with `background` a CSS hex color. `history` and `replay` carry the same messages through the chat route and `mobile:replay`. `colors` (with `initialsText`, the [text color](#initials-text-color) for each) and `initials` are the tables to check against. `queued-bursts.json` is for [Queued messages](#queued-messages): events from the real chat runtime for a burst, the same burst missing its first event, a failed send, a provider-held queue and a system turn over a held row, with `rowId` and the combined `routed` to expect.

Grant requests (#3205) are in `snapshot-grant-requests.json` (a held Remove device call from the Dispatcher and a `request_grant` ask), `grant-request-events.json` (opened, and resolved with each outcome) and `commands/grant.answer.json`.

The Dispatcher has its own files: `snapshot-dispatcher.json` (the snapshot's `dispatcher` and its `agent-state` row while it is on), `dispatcher-changed.json` (the event), `agent-settings-dispatcher.json` `dispatcher-routes.json` (its chat and sessions while on, its GET routes while off, git, and a shell in its folder), `dispatcher-group-chat.json` (one conversation as the Dispatcher's group chat and as an ordinary agent's, history and live), and `dispatcher-settings.json` ([Dispatcher settings](#dispatcher-settings)).

`pty-reattach.json` is for [Reattaching a shell](#reattaching-a-shell): a reattach, a same-device takeover with the notice the earlier connection gets, and the `session_not_found`, `invalid_session_id`, `session_exited` and `session_expired` refusals.

`commands/<type>.json` lists `cases` of `{name, request, response:{status, body}}`; `name` is `accepted…` or the error code. `commands/_common.json` has the refusals any command can get (`invalid_command`, `unsupported_version`, `epoch_mismatch`, `command_conflict`, `client_certificate_required`, `command_capacity`) and an identical retry. Not covered: `authorization_revoked`, `start_cancelled` and the upload `quota_exceeded` / `authorization_revoked`, which need races or a day of uploads; `/content` previews and git routes.

## Guided Sleep and provider Save (draft additive contract)

Gate this flow on `providerControl.version: 1` and the advertised commands.
`agent.stop` accepts optional `waitForStopped: true`. Only its successful receipt
`{agentId, stopRequested: true, state: "sleeping", stopped: true}` acknowledges
both process exit and settled session capture. A failed stop or capture rejects;
`stopRequested` alone is not a stopped acknowledgment. Legacy stop is unchanged.

`agent.providerPreview` accepts `{agentId, provider}`. Its result contains:

| Field | Draft values and meaning |
| --- | --- |
| `savedProvider`, `provider` | Current saved provider and requested provider IDs |
| `activeProvider` | Running registry provider ID, or null |
| `state` | `running`, `stopping`, `starting`, `creating`, `sleeping` |
| `expectedState` | Opaque precondition bound to actor, target, configuration and lifecycle; never parse it |
| `available`, `availabilityMeaning` | Boolean and `local_cli_only`; not authentication or remaining quota |
| `instructions`, `instructionScope` | `equivalent`, `different`, `unverified`; scope `native_primary_only` |
| `targetRuntime` | `terminal` or `chat` |
| `blocked`, `canSave` | Refusal code or null, and whether Save is allowed |
| `historyRetained`, `contextTransferred` | true and false; existing recorded history is retained, context is not transferred |
| `nextStart` | `new_session` or `resume_requires_validation` |
| `settingsReset` | Empty for same provider; otherwise `model`, `effort`, `contextWindow`, `routing`, `resumePointer` |

Instruction inspection compares only the two native primary instruction files.
It does not establish equivalent global/nested instructions, skills, or effective
MCP composition. Missing files are empty; unreadable, linked or oversized files
block verification. Permission defaults that cannot be safely translated block
Save. Existing access, MCP and orchestration settings are preserved.

`agent.providerChange` accepts `{agentId, provider, expectedState}`. It never stops
or starts the agent. A stopped-state reservation, authorization recheck and fresh
preview are required before mutation. Success adds `status: "changed"` or
`"already_selected"`. A changed result omits `expectedState`, reports the new saved
provider, `activeProvider: null`, `state: "sleeping"`, and `nextStart: "new_session"`.
Refresh after Save. Start is a separate explicit user action.

Refusals use the existing receipt, e.g. HTTP 409:
`{version:1,commandId,epoch,status:"rejected",error:{code:"stale_state",message:"stale_state"}}`.
Codes include `agent_running`, `agent_stopping`, `agent_starting`, `agent_creating`,
`orchestrator_unavailable`, `incompatible_permissions`, `incompatible_runtime`,
`instructions_not_equivalent`, `session_capture_failed`, `agent_transition_busy`,
`stale_state`, `resume_unverified`, and `resume_failed`. Authorization and argument
validation retain their existing statuses. Clients must handle unknown refusal codes.
A capture failure conservatively blocks guided Save/resume for the current desktop
process; later best-effort capture does not erase evidence of a lost history write.

Retry identical commands with the existing commandId and epoch for receipt replay.
A new commandId with an old pre-change token rejects as stale. A fresh preview of
the already selected provider can return `already_selected` without mutation.
No extra command-id field is introduced.

`agent.start` accepts opt-in `expectedProvider` and, with `resume: true`,
`expectedSessionId`. It checks the saved provider and provider-tagged history;
strict resume never falls back to a fresh session. Native chat resume must honor
the exact requested native ID. Terminal strict resume is conservatively refused
in this slice; legacy start remains compatible. Switching back does not promise
resumption of the previous provider's session. A fresh start is explicit. The initial guided phone UI offers **Start new only**;
Resume is unavailable. This slice exposes no validated provider-tagged resume
eligibility read. `resume_requires_validation`, including on a same-provider
preview, and `hasSession` must never enable Resume.

The paired phone retains its existing manual controller authority. Dispatcher MCP
`preview_provider` and `change_provider` use existing target control policy, not a
new grant: the caller must be an enabled, running Dispatcher with open MCP and a
current permitted wire to an opted-in durable orchestrator. User removals,
disabled tools, helper/self targets and denied control still block.
`hands-off` and `ask-before-start` allow saved provider changes; `ask-everything`
returns `control_requires_user` for manual settings. Wake remains separately gated.
Preview and commit resolve the same target policy, with revocation rechecks and
redacted audit records. These tools do not expose general model/settings control.

A phone preview with `terminal_context_phone` means a saved handoff cannot
be delivered reliably in Terminal. On the agent’s computer, choose **Chat**
under **View** in the sleeping agent’s settings when available, then preview
again. An earlier move (`terminal_context_pending`) needs confirmed delivery
in a fresh connected Chat session. A queue that contains messages or could
not be checked (`terminal_context_held`) needs attention on that computer.
All three refusals report `canMoveWithoutContext: false`. The phone has no
`withoutContext` option. The phone command fields and the rules for Chat
destinations are unchanged.

## Linked projects

This is an additive optional feature of mobile contract **v1**, which remains
unchanged. Gate it on `projectLinks.version >= 1` in capabilities:

```json
{"projectLinks":{"version":1,"snapshotField":"projectLinks","event":"project-links:changed"}}
```

A snapshot's optional `projectLinks` array contains the desktop's actual shared
Annex Network display groups. Each entry has a content-derived `id` and
`projects: [{"machine":"<Annex identity fingerprint>","projectId":"<project id>"}]`.
`machine` is the same lowercase fingerprint used by the snapshot's `machine`
field and qualified agent addresses. Project ids are scoped to that computer;
two computers may have the same project id. Match both fields when joining the
phone's project and agent catalogs. Group ids are identical on replicas with the
same members, and change when a group's membership changes. They are opaque to
the phone.

A sequenced, replayable `project-links:changed` event has payload
`{"projectLinks":[...]}`. Replace the whole array, including when it is empty.
A reconnect snapshot also replaces it. Publication is bounded to 200 whole groups
and 2,000 project references. If some groups do not fit, the snapshot and event
payload also contain optional `projectLinksTruncated: true`; no partial group is
published. For example, `{"projectLinks":[...],"projectLinksTruncated":true}`.
Without the marker, the published array is complete. On an unreadable shared
record, the snapshot remains available with `projectLinks: []` and the desktop
logs the failure. Accepted suggestions and manual links
both appear. Keep separate, split and unlink remove groups or members. Negative
pair records remain desktop-side tombstones and never appear as mobile groups.
Go must not infer groups from `repoKey`, project names, paths or git remotes.

The set is shared across member desktops, with newest-change-wins conflict
resolution per pair. Computers push changes and catch up when they connect or
reconnect. A phone paired with one computer receives that computer's replica of
the entire set, including references to other computers; render agents only for
catalogs the phone can access. Keep references to offline or unavailable
computers so reconnecting restores their place in a group. With several paired
computers, use one connected capable member's snapshot and event stream as the
current source of this full set. Do not union old full-set snapshots, which would
bring removed links back. Member replicas converge through desktop sync; the
phone does not replicate or edit pair records. A desktop without this capability
supplies no link information; retain the per-computer display in that case.
Older phones ignore the optional capability, field and event.

The canonical `test/fixtures/annex-mobile/project-links.json` includes an accepted
link, its snapshot value, a Keep separate removal, a manual link and an unlink
change. The fixture uses qualified references even when only one desktop answers.

### Selected-computer app settings catalog (#4005 N1)

The existing authenticated `GET /api/v1/app/settings` adds an optional `catalog`.
Each allowlisted row names its `key`, opaque `revision`, `stored` and `effective`
values, `source`, and whether it is `writable`. Host build eligibility and
unreadable settings remain visible. `annexRuntime` reports the effective listening
scope and any host-process restriction, without exposing process configuration.
`startup.instanceId` identifies this app run; a lost restart reply does not prove
that a new run started. Older `richChatContent` reads and patches remain supported.

Write one displayed row with `PATCH` on the same route:
`{version:1, expectedRevision:row.revision, key:row.key, value}`. Unknown keys,
batches, wrong types and oversized text are rejected. The revision covers the
persisted sources for that key; authorization and the revision are rechecked at
atomic replacement. Another computer's selected settings are never written to
this computer's local stores. A missing reply has an uncertain outcome: GET once
to read back, and never resubmit the mutation automatically.

Errors before a completed operation are HTTP 400 `invalid_settings`, HTTP 403
`authorization_changed`, HTTP 409 `settings_changed`, `settings_unreadable` or
`setting_unavailable`, and HTTP 500 `settings_write_failed` for an unconfirmed
failure. Each retains the ordinary host validation and consent gates. When a
completed operation loses its original pairing, server generation or request
connection before its reply, the host returns HTTP 409
`{error:"settings_committed_connection_changed", committed:true}` if it can still
reply. This body contains no settings catalog. The change and its runtime effects
stand; perform a GET when reachable to inspect the current state, never retry the
mutation automatically. A closed transport can lose any reply, so a missing reply
still proves neither success nor refusal.

Local and remote Annex changes share the same queue, including their runtime
reconciliation; the preceding state is captured only when a change enters that
queue. A queued remote change must still pass its original revision and pairing
checks at persistence. Annex reset/disconnect and the existing verified
scope-change path join the same queue.

Newer hosts may add catalog keys. Desktop clients discard unknown rows, retaining
validated known rows and the legacy rich-content view; malformed known rows or
out-of-bounds result/runtime metadata still refuse the read. Each GET shares one
read of its persisted primary sources and encrypted recipient file, while every
commit fence uses a fresh read. Flag rows state when existing host views may need
reopening or restart to reflect a saved remote choice.

The catalog includes the local Chat/rich-content/layout/gradient controls,
locally offered experimental flags (only when this host build is eligible),
the local composite Annex Network switch, scope/handoff switches and editable name,
color and reachable-as fields. `annex.on` writes server and client together, and
sets networkEnabled true when turning on, exactly as the local switch does. Turning
off preserves the saved networkEnabled value. There are no standalone server, client,
networkEnabled or autoReconnect controls. The host's process-level scope restrictions still
apply. Disabling Annex or changing its scope can sever the requesting connection.
`annex.reset: true` uses the same local reset confirmation and host action: save
disabled settings, stop Annex, remove identity/certificate/pairings. Pairing recovery
is a separate capability. `app.restart: true` uses the existing local bounded
shutdown and relaunch; it does not introduce an agent restart policy.

The three `telemetry.{azure,otlp,framebriar}.enabled` choices use the same local
telemetry control, consent version, actual destination and secure-storage checks.
An enable needing local consent returns `result.status: "needs_confirmation"`
with `needs`, `host`, `hosts` and optionally `followHost`. Render the same consent
copy and recipients; only the person's confirmation click resubmits that explicit
choice with `acknowledgements: {consent, host?, followHost?, weakStorage?}` and the
original reviewed revision. No acknowledgement is inferred from pairing, an agent
message or a transport retry. `refused` contains the host's explanation. Secrets,
configuration credentials and hash salts are never projected; the revision also
binds telemetry's configured encrypted secret file. No destination configuration,
secret editing, install-ID resets or data deletion is added by this package.

Runtime acceptance on two desktops and a phone is deferred. Exercise selection
of each computer, stored/effective values, host build and process restrictions,
simultaneous/stale writes, pairing revocation during persistence, local and remote
telemetry consent equivalence, request/reply loss, restart, and a reset which
revokes its own transport. Availability/login controls, picker alternatives,
pairing recovery and agent restart policy belong to separate packages.

### Project management over authenticated REST (#4010)

`capabilities.projectManagement` advertises additive version-1 routes. These use the same pinned controller/member HTTP authorization, direct or reverse, without changing Annex or MobileCommand versions or the desktop command allowlist.

| Method | Route | Body |
| --- | --- | --- |
| POST | `/api/v1/mobile/projects/add` | `path`, optional `displayName`, `operationId` |
| GET | `/api/v1/mobile/projects/{projectId}/close-preview` | none |
| POST | `/api/v1/mobile/projects/{projectId}/close` | `operationId`, optional `force` |
| GET | `/api/v1/mobile/projects/{projectId}/settings` | none |
| POST | `/api/v1/mobile/projects/{projectId}/settings` | `operationId`, changed `displayName`, `color`, `icon`, `orchestrator` |

The same capability also advertises package M maintenance routes:

| Method | Route | Body |
| --- | --- | --- |
| GET | `/api/v1/mobile/projects/{projectId}/defaults` | none |
| POST | `/api/v1/mobile/projects/{projectId}/defaults` | `operationId`, changed `patch` |
| GET | `/api/v1/mobile/projects/{projectId}/reset-preview` | none |
| POST | `/api/v1/mobile/projects/{projectId}/reset` | `operationId`, exact `confirmName`, `expectedDigest` from preview |
| GET | `/api/v1/mobile/projects/imports` | none |
| POST | `/api/v1/mobile/projects/imports/cancel` | `operationId`, exact `importId` and `destination` |

The defaults patch accepts environment `agentDefaults` (`sourceControlProvider`, `commandPrefix`, `helperAuto`), `defaultMcps` from the host catalog, `acknowledgeCatalog`, or a separate `removeWrapper` operation. Legacy and plugin-owned defaults are preserved. Reset permanently deletes `.clubhouse` using the local reset routine, then removes the project registration; the host binds approval to a bounded display list and full filesystem metadata digest. A changed digest refuses the reset and requires a fresh preview. Import listing exposes the existing host receipts and progress. Cancellation requests preserve files and registrations; `cancellation_requested` means read progress for the final outcome, not that the import has already stopped. See `test/fixtures/annex-mobile/project-maintenance-v1.json`.

An operation ID is a caller-chosen stable alphanumeric/underscore/hyphen identifier, at most 100 characters. Retry the identical request after approval; the host binds consent to the authenticated device, exact request, preview and current grants. A changed preview requires review again. Completed receipts are retained in memory for up to 24 hours (bounded to 1,000); reconnect/restart never authorizes an automatic write retry.

Responses name `computer` and report `completed`, `needs_approval`, `queued`, `refused` or `indeterminate`. HTTP 202 means awaiting human approval, not completion. Reviews are app-owned Needs you requests, including on empty hosts with the Dispatcher off. They have a separate bounded pending owner, are not withdrawn with a Dispatcher, and never tell an agent to repeat a call it did not make. Only existing human `grant.answer` clicks answer these requests. The receiver's project grants remain authoritative; force always requires the displayed risk warning. Closing uses registration removal only, leaves files and agents untouched, and refuses running agents. Settings cover project name, color, icon and CLI only; `icon` is a PNG/JPEG/WebP data URL or null to clear, and `orchestrator: null` restores the default. Icon files are limited to 700 KiB in the desktop dialog, with a matching bounded data-URL limit on the host, leaving room for base64 and the other fields within the 1 MiB request cap. An empty or whitespace-only display name clears the override through the same local project-store behavior. Folder paths retain literal leading/trailing spaces.

On a host with no registered project and the Dispatcher off, the review is queued but has no Needs you placement until app-owned placement lands (#3990). The request remains stored and is never answered implicitly. A host missing these routes returns 404/405; desktop clients show “not available on <computer> (older version)”. See `test/fixtures/annex-mobile/project-management-v1.json` for Go response examples.

### Complete review and helper follow-ups (#3990)

Grant rows carry the host's complete `importReview`, `agentReview` and any additional `details`. Desktop UIs reuse the local review components. Rows that exceed the review limit carry `reviewUnavailable` and no offered answers. Reviewed answers use the existing `reviewedDigest`; a changed review, expiry or second answer is refused. Agents, MCP tools, Dispatchers and messages cannot answer.

`grantRequests.reviewFeatures` advertises `delete-review-mode`, a **viewer** capability. A capable client offers it as `approvalFeatures=delete-review-mode` on `/ws` and sends `x-clubhouse-approval-features: delete-review-mode` on answer requests. Reverse desktop subscriptions negotiate the same feature in the control hello. Older control parsers receive no unknown header. A save-patch row without this offer is bounded, has `reviewUnavailableReason: "newer_client"`, and offers no answers; the host refuses answers with `review_unavailable`. Plain delete rows are unchanged. Explicit item `mode: "delete"` normalizes to absent for legacy canonical bytes. `mode: "save-patch"` is included and is valid only for `worktree: "delete"` under host operation `agent.deleteWithPatch`. Other values, a mode with worktree keep, and save-patch on legacy delete are `invalid_review`. No patch destination enters the review digest. No host prepares save-patch rows: saving a patch works only on the agent's own computer.

For plain call arguments over 4,000 characters, a viewer without `delete-review-mode` gets no direct answers and a summary directing the person to the full review in Needs you on the named host. The same request stays pending there and can be allowed by the host's human review UI. An absent or malformed feature header uses this conservative fallback. Calls at or under 4,000 characters and capable viewers keep their existing behavior. This fallback does not require upgrading; the save-patch fallback above retains its separate newer-client requirement.

`helperRequests.followUps` advertises `recheck` and `sleep`. Dispose rows offer `followUps: ["recheck"]` when checks failed or `["sleep"]` when the helper is running with readable checks. A human sends `helper.approve` with the current `requestId` and `followUp`. Check again rotates the request ID after fresh checks; Just sleep claims the current request before stopping the helper and keeps its files. Neither action deletes files. See `helper-follow-ups.json` and `reviewed-grant-answers.json` in the mobile fixtures. Phone rendering is in Clubhouse Go; runtime acceptance with two desktops and a phone is deferred.

Recipient-side Ask first uses `authorizeRemoteGrant(input)` in `remote-grant-approval.ts`. Inputs are the authenticated `callerAddress` and `machine`, recipient `{agentId, projectPath}` (or both `__app__`), `action`, host-resolved concrete `target`, `toolName`, exact `args`, review `details`, and `assertAuthorized()`. An optional `requestId` identifies an exact retry. It returns `allow`, `needs_approval` with request ID/expiry, or `refused` with code/reason immediately, without awaiting a human. Callers keep the exact operation pending and retry after the ordinary human answer. Existing host grants stay authoritative and one-shot approvals retain their exact context. RemoteCreateRequest carries an author set by main: person only at the human IPC boundary, or agent with its caller address at the MCP boundary. A person's request uses the normal host create path without extra consent. An agent request uses the destination host's grants and ordinary Ask first through authorizeRemoteGrant. An older request with no author retains the host approval, including when the Dispatcher is off. Pending quotas are per authenticated caller, separately from app-owned UI placement.

### Received files and previews

`GET /api/v1/mobile/capabilities` advertises `receivedArtifacts: {version:1, enabled:boolean, listPath:"/api/v1/mobile/artifacts", contentPath:"/api/v1/mobile/artifacts/{id}/content", previewStagingMaxBytes:67108864}`. Use the feature only when version 1 is advertised and `enabled` is true; an absent capability is unavailable. The 64 MiB staging limit is `RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes`. ZIP listing support is separately advertised as `richContent.zipListing: {version:1, caps}`.

Both routes require an authorized pinned mobile client certificate, take no query parameters, recheck authority before publishing, and return `Cache-Control: no-store`:

- `GET /api/v1/mobile/artifacts` returns `{version:1, artifacts:[{id,name,size,reportedType,state,expiresAt,previewAvailable,previewUnavailableReason?}]}`. The ID is an opaque UUID, `expiresAt` is Unix epoch milliseconds, and `state` is `offered`, `transferring` or `verified`. The list is the host's visible received inbox, not an agent or conversation list. It contains no host path, pairing owner, source credential or destination.
- `GET /api/v1/mobile/artifacts/{id}/content` returns a preview of a verified private stage, or metadata for an over-cap offer. It does not start a transfer or select a destination. An explicit human Preview click on the desktop prepares an eligible stage; there is no phone preparation request. `previewAvailable` is true only for a complete verified stage. An unstaged eligible offer gets `previewUnavailableReason:"not_staged"` in the list and 409 `artifact_not_ready` on content. An offer over 64 MiB gets `preview_staging_limit` and a content body with `kind:"other"`, `tooLarge:true`, `name`, `size` and `reportedType`; it has no `mimeType` or `typeMismatch` assertion.

An inspected content response has `{kind,name,size,reportedType,typeMismatch}` and kind-specific fields: `text`, `mimeType` and `truncated` for text; `mimeType` and whole-file `base64` for image or PDF; or metadata only for `other`. `previewUnavailableReason` can also be `binary_preview_limit` or `html_preview_unavailable`. Text is capped at 512 KiB; image and PDF bytes at 8 MiB, with no partial base64, and images at 67,108,864 pixels. HTML is returned as inert text. `reportedType` is the sender's coarse type; inspected kind and MIME come from the staged bytes, and `typeMismatch` reports a disagreement with a specific claim or recognized filename suffix.

A ZIP preview returns `{kind:"zip",name,size,mimeType:"application/zip",reportedType,typeMismatch,entries,entryCount,truncated,caps}`. Each entry is `{name,compressedSize,uncompressedSize,isDirectory}`. Names are literal display text, not paths to extract or execute. `entryCount` is the verified total and `entries` contains at most `caps.maxEntries` (1,000); `truncated` marks omitted entries. The advertised caps also bound directory records, name bytes, central-directory bytes, total uncompressed size and compression ratio. See [the received-artifact contract](contracts/received-artifact-previews-v1.md) for their values and parsing rules.

Refusals are JSON bodies without artifact data:

| HTTP | Body | Meaning |
|---|---|---|
| 400 | `{error:"invalid_query"}` | Invalid artifact ID or any query parameter. |
| 403 | `{error:"client_certificate_required"}` or `{error:"authorization_revoked"}` | Missing or retired client authority. |
| 404 | `{error:"artifact_unavailable"}` | Feature disabled, or artifact missing, expired, declined, cancelled, saved, invisible or no longer owned by the original sender. |
| 409 | `{error:"artifact_not_ready"}` | No complete verified stage. |
| 422 | `{error:"zip_preview_unavailable",reason}` | ZIP refusal: `malformed`, `bounds_exceeded`, `zip64_unsupported`, `encrypted` or `unsupported_encoding`; no partial entries. |
| 429 | `{error:"preview_busy"}` | Preview read capacity is full. |
| 503 | `{error:"content_unavailable"}` | The stage cannot be read safely. |

Unlike `fileAttachments` below, this is a host received-artifact inbox backed by a private verified preview stage, with no agent or chat-session association. `fileAttachments` refers to a captured version of a mutable file sent in a particular agent chat; it is not a retained received copy. Neither contract grants a Save or destination action. Examples are in `test/fixtures/annex-mobile/received-artifact-previews-v1.json`; phone adoption and runtime acceptance are separate.

### Sent file attachment references (#3716)

`capabilities.fileAttachments.version: 1` advertises a read-only sent-file contract.
A file block adds `attachment: {version, ref, sessionId, name, kind, mimeType, size,
availability, expiresAt}` (image dimensions when known). `ref` is an opaque random
`att_` identifier allocated on the originating host, bound to the original agent,
chat session and captured file version. It is never a basename or path. The
original safe display name is retained. Existing clients ignore this optional
field and keep showing the filename in `path`; they must not treat that label as
a fetch identity. Image mediaRef and image uploads are unchanged.

The host privately persists the original resolved file path, file identity and
SHA-256 of the bytes read at the sent echo. This is a reference to that version
of a mutable source, not a retained copy of the document. The descriptor is
persisted in the transcript, so echo, replay, history and relaunch use the same
reference. Capture has one five-second deadline for the whole message; a stalled
lookup/read falls back to filename-only blocks and does not hold later chat events. Changed/replaced sources return `changed`; missing sources return
`missing`. Neither case guesses a cwd-relative filename. Older transcripts that
have no descriptor keep the filename fallback and acquire no guessed reference.
References expire 30 days after capture. The host retains at most 1,000 private
reference records, evicting oldest records before admitting another; an evicted
reference is `missing`. Each new capture also prunes records older than the
30-day retention period, even below the count cap. Metadata is stored with
owner-only permissions and no source path, file bytes or digest is sent in
descriptors or telemetry.

`GET /api/v1/mobile/agents/{agentId}/attachments/{ref}?sessionId={sessionId}`
returns `{version:1,status:"available",attachment}`. Add `preview=1` to request
`preview: {text?,base64?,truncated}`. Text stops at a complete UTF-8 boundary within
512 KiB; binary previews stop at 8 MiB. Source inspection is at most 20 MiB, with two concurrent reads on the
host; nothing falls back to an unbounded read. Preview bytes and the verified
digest come from the same bounded open-file read. The source's identity is
checked after reading. Ordinary file links retain the existing `/link` and
`/content` routes.

The route requires pinned mTLS for desktops and phones, checks the exact agent
and session binding, honors the host rich-content setting, and rechecks the
original pairing/server generation and authorization after I/O. Every answer is
`Cache-Control: no-store`. Other typed statuses are `missing` (404), `expired`
(410), `changed` (409), `unsupported` (415), `too_large` (413), `unreadable` (503),
`refused` (403, including a cross-agent/session reference or revoked pairing),
and `busy` (429). Invalid query fields return 400 `invalid_query`. A changed file
must be attached again for a new reference. Offline clients keep the descriptor
but cannot infer availability. See `file-attachments-v1.json` for same-basename,
non-cwd/original-name, replay/history, expiry, changed and cross-agent examples.
Phone card rendering is implemented separately in Clubhouse Go. Runtime
acceptance with two desktops and a phone is deferred.

### Complete native permission prompts and response extras (#2396)

A truncated hook/PTY permission prompt can be fetched whole with authenticated
`GET /api/v1/agents/:agentId/permissions/:requestId`. The response is
`{version:1, request, digest}` with `Cache-Control: no-store`, bounded to the same
32 MiB limit as full chat events. Render the complete `request.toolInput` before
enabling Allow, then include `reviewedDigest: digest` in the existing
`POST /api/v1/agents/:agentId/permission-response` body. The host checks the
fetching principal, current epoch, current request and exact digest. A preview
alone cannot approve a truncated request. Deny remains available. These reads
and human UI answers use the existing pairing and answer authorization.

`chat.permission.extras` optionally carries `{message?: string, updatedInput?: {plan: string}}`.
Send `message` only with a deny option when live `capabilities.permissionExtras.denyMessage`
is true, and `updatedInput` only with an allow option when
`capabilities.permissionExtras.updatedInput` is true and the pending tool is `ExitPlanMode`.
Only a nonempty plan string of at most 262144 JavaScript characters is accepted;
no other updated input keys or tool kinds are allowed. The host rebuilds the
input from the reviewed original using `editedPlanInput`, replacing only `plan`.
Feedback is trimmed and limited to 16384 JavaScript characters. The host refuses unsupported
extras with `permission_extra_not_supported` instead of silently dropping them.
The existing command body limit applies. A lost claim or already answered
request returns `pending_request_not_found`, never `answered: true`.
Stopping the Annex transport preserves pending permissions; the owner runtime,
human answer or original timeout ends them.

## By-hand code and task handoffs (#3999 PHONE-14)

The command inventory advertises `handoff.offer`, `handoff.respond`, and
`handoff.cancel`. These are authenticated human-control commands on the existing
`POST /api/v1/mobile/commands` route; the envelope and retry receipts are unchanged.
Phone UI is separate from the host command implementation.

`capabilities.handoffs` declares `mobile-handoffs-v1`, version 1, `enabled`, the
three commands, `commandPath`, `listPath`, `targetsPath`, `pageSize: 50`,
`refresh: "poll"`, and `targetsAdvisory: true`. Its availability is the same as
the authenticated handoff command inventory. Rich chat content being off does
not disable handoff reads or commands. Missing capability means no declared
read support; never guess another endpoint or fall back to MCP.

All three name `agentId`: the original agent on the controlled host. The phone
never supplies an actor machine or substitutes its own identity. Commands use the
dedicated handoff-only host service with the saved actor’s effective grants, exact-call
Ask requests, connection checks, secret checks, prepared code snapshot and host limits.
Saved and sleeping agents work without registering or impersonating an MCP caller.
The phone gets no general tool/MCP access. Receiving-helper creation separately checks
`agent.create`, `agent.grant` and `connection.bootstrap`, reviews the effective managed
setup/settings, and retains the original human controller at creation and connection
mutation boundaries.

- `handoff.offer`: `agentId`, `to`, `task` (1–256 characters), `brief` (1–16000),
  `mode` (`branch` or `worktree`), optional prepared `manifest` summary
  (`fileCount`, `totalBytes`, `sha256`). The brief carries the task; code uses the
  existing verified handoff preparation/transfer path.
- `handoff.respond`: `agentId`, handoff `id`, boolean `accept`, optional `reason`
  (1–512), `target_agent`, and `target_project` (only with `target_agent: new_helper`).
  A decline cannot select a target. Receiver/Dispatcher identity checks remain on
  the host. Acceptance authorizes the existing verified transfer and apply.
- `handoff.cancel`: original sender `agentId`, handoff `id`, optional `reason`
  (1–512). The existing result includes `cancellation_pending` when delivery is
  still queued; a receipt does not imply the receiver has cancelled yet.

`result` is the original tool result (`content` and optional `isError`), including
retained handoff state or a refusal. A completed command receipt means the tool
returned, **not** that a refused operation or an Ask has succeeded. Render the tool
outcome. An Ask is answered only through the existing human `grant.answer` flow;
then retry the same intent with a **new commandId**. Never auto-answer an Ask.
Retries with the original commandId return the original receipt without repeating
work. Competing/stale responses are resolved by the host agreement state machine.

### Handoff reads v1 (#4302)

The following GET routes use the existing mobile router and the same pinned
pairing, controller role, original human lifetime and host epoch as handoff
commands. The agent must be a saved, non-disposed agent on this host (including
the enabled Dispatcher); sleeping agents work. Both responses are private,
`Cache-Control: no-store`, and carry `{version: 1, epoch, agentId, revision, ...}`.
The opaque revision is a change detector, never authority to act. No approval is
requested, consumed or answered by either read.

| Route | Request | Response fields |
| --- | --- | --- |
| `GET /api/v1/mobile/agents/{agentId}/handoffs` | Optional `cursor` from the previous page; no other query fields | `handoffs`, optional `nextCursor`, optional `review` |
| `GET /api/v1/mobile/agents/{agentId}/handoff-targets` | Optional handoff UUID `id` for response choices; no other query fields | `offers`, optional `response: {id, agents, projects}` |

The list contains only handoffs the selected agent sent, received, or was
explicitly selected to receive. Each row has `id`, `direction` (`incoming` or
`outgoing`), `from`, `to`, `counterpart`, `task: {title, brief}`, `mode`, native
`state`, `cancellation_pending`, `createdAt` and `updatedAt` (Unix milliseconds),
`blockers`, and optional `transfer: {fileCount, totalBytes}`. Agent addresses are
`{agentId, machine}`; a computer's Dispatcher target is `{machine, via: "dispatcher"}`.
Native states are `offered`, `accepted`, `transferring`, `verifying`, `applying`,
`applied`, `declined`, `cancelled`, `failed`. Render `cancellation_pending: true`
as pending cancellation over the retained native state; it does not confirm
receiver cancellation. IDs remain usable with `handoff.respond` and
`handoff.cancel` after the phone restarts, subject to the command's participant
and current-state checks.

Rows are sorted by descending creation time then id. Fetch subsequent pages with
`nextCursor`; when the data or policy changes, an old cursor returns HTTP 409
`handoffs_changed`. Discard accumulated pages and restart the list. Poll the first
page to observe offers, responses, cancellations and policy changes made elsewhere;
no re-pairing is needed. The endpoint reads current retained storage, not a phone
session cache. A page contains at most 50 rows; a response is capped at 2 MiB.

For an ordinary agent, `review` contains the desktop project's numeric transfer
`limits: {totalBytes, perFileBytes, maxFiles}` and
`secretExceptions: {count, reviewOnDesktop: true}`. The list's `blockers` can
contain `size_limit` when retained totals exceed that project's limits. These are
policy facts for human review, not a new preflight scan: no per-file check, secret
finding, exception or limit change is performed here. Secret exception paths and
receipts remain on the desktop; detailed findings still come from the existing
command/preparation path. Dispatcher response choices check the chosen project's
repository match and file/total limits internally. No snapshot file names,
hashes, manifests, Git internals, checkpoints, history reasons, worktree paths or
secret values are returned. Secret-bearing display metadata is redacted.

Each target choice has `{value, label, available, requiresApproval, reason?}`.
Use an offer's exact `value` as `handoff.offer.to`. With `id`, use an available
response agent's `value` as `target_agent`; with `new_helper`, choose an available
response project's `value` as `target_project`. An ordinary receiver can select
only itself. The addressed Dispatcher can select an existing permitted local
agent or a matching registered project for a new helper. A nonparticipant UUID
returns the same 404 `handoff_not_found` as a missing UUID before inventory or
manifest reads. An outgoing or terminal handoff has unavailable response choices.

Stable unavailable reasons are `self`, `connection_required`, `permission_denied`,
`target_unavailable`, `not_receiver`, `handoff_not_offered`, `project_mismatch`,
`manifest_unavailable`, and `size_limit`. These choices are advisory: `available`
means the read-time checks passed, not consent or guaranteed execution. Full
saved-actor grants, exact template/setup review, target policy, connection and
repository checks run again in the existing command. `requiresApproval` reports
an observed Ask; it does not create or answer one. Remote Dispatcher choices can
still be refused by that host. Preserve Ask and require a human click.

Read errors are HTTP 400 `invalid_query`, 403 `client_certificate_required` or
`authorization_revoked`, 404 `agent_not_found`, `handoff_not_found` or
`handoffs_unavailable`, 409 `handoffs_changed`, 413 `handoffs_too_large`, and
503 `handoffs_unavailable`. The router's normal unpaired/pin/role refusals also
apply. Pairing retirement during an in-flight read yields only an opaque refusal.
See `test/fixtures/annex-mobile/handoffs-v1.json` and the existing
`commands/handoff.offer.json`, `handoff.respond.json`, `handoff.cancel.json`.

## Human group roles on the paired desktop (#4252)

Phones may use the approved `human-group-roles-v1` routes. See the complete
[human group roles protocol](phone-group-roles.md) for authority, revision and
recovery rules. `capabilities.groupRoles` declares `version: 1`, the capability,
`path`, `outcomePath`, `methods: ["GET", "POST"]`, `outcomeMethod: "GET"`, and
`phoneAllowed: true`. The retained `localDesktopOnly: true` field identifies the
controlled desktop as the native host: the phone cannot select another host or
write through a replica.

- `GET /api/v1/group-projects/{groupProjectId}/roles` returns
  `{version, capability, revision, groupProjectId, own: {deliver, wake, actions}, holders: [{agentId, lead, admin}]}`.
- A human click sends `POST` to that same path with exactly
  `{version: 1, operation: <UUID>, groupProjectId, agentId, role: "lead" | "admin", mode: "allow" | "ask" | "off", revision}`.
  HTTP 202 `{version: 1, operation, state: "submitted"}` acknowledges submission.
- `GET /api/v1/group-projects/{groupProjectId}/roles/operations/{operation}`
  returns `{version, operation, change, state: "pending" | "settled", applied: true | false | null, error?, observed?: {lead, admin, revision}}`.

A stale revision settles the original operation with `applied: false` and
`error: "group_roles_stale"`; POST can still return 202. Always recover through
the original GET outcome, then fetch a fresh view. Never infer success from POST
or automatically submit a new operation after an uncertain reply. A revoked
in-flight controller gets HTTP 403 `group_roles_authorization_revoked` with no
view or outcome. Invalid input returns 400 `group_roles_invalid`, unknown outcome
or target 404 `group_roles_outcome_unknown` / `group_roles_target_unavailable`,
capacity 429 `group_roles_busy`, and other role conflicts/unavailability 409.
All private responses use `no-store`. Ask remains the saved Ask mode; this path
answers no approvals. The canonical `group-roles-v1.json` fixture covers view,
acknowledgement, GET outcome, stale revision and original-pairing revocation.

The nine existing route families from #4301 are now declared in
[Paired-computer human controls on phones](#paired-computer-human-controls-on-phones-4301).
The sleeping-recipient transcript failure slice remains deferred with the
held-delivery contract work.

### Resolved execution policy evidence (#4326)

A fresh phone agent Settings GET may include `executionPolicy.resolved` with
`version: 1`. Its presence and exact nested version gate this read-only slice;
older hosts omit it. It adds no mutation capability or authority and does not
change the original `expectedState` handle or reset rules.

`sandbox` and `approvalPolicy` each contain `state`, `value`, `source` and
`applies: "next_start"`. `state: "known"` carries a policy enum value;
`unknown` or `unavailable` carries null. Sources are `agent_override` for an
explicit axis, `agent_access` for the desktop mapping of the agent's saved
Access, `project_default` or `app_default` for inherited desktop Access defaults,
and `provider_default` for an axis left to native Codex configuration. An
unreadable desktop input uses `unavailable`. These sources describe the next
launch inputs, not authorization or proof of provider enforcement.

The host reuses its launch resolvers. In Terminal, an unset axis can remain
provider-owned and unknown; the host does not parse or guess native settings.
`runningSession.state: "unavailable"` explicitly says no verified running-session
policy evidence is available. Never present next-start intent as the current
session's effective policy. Saved overrides still appear separately in
`settings.sandbox` and `settings.approvalPolicy`.

After resetting an override, fetch Settings again to display the inherited result.
Keep the existing explicit reset confirmation because defaults may broaden access.
`execution-policy-v1.json` includes the fresh post-reset read with provenance.
Reading this evidence does not write host settings, probe a CLI, answer approvals,
or change grants.

## Paired-computer human controls on phones (#4301)

The nine existing route families below are phone-allowed under Option A. Their
admission, grants, native validation, human review and mutation behavior is
unchanged. `GET /api/v1/mobile/capabilities` advertises the named objects at
`version: 1`, with `phoneAllowed: true` and their paths. An absent capability is
not declared support. These are pinned paired-human HTTP requests, never MCP
access. Every write still requires the person's existing Save, review or Resume
click; discovery, GET, a revision, or a review response does not authorize an
automatic change, approve an Ask, or relax a grant.

In the table, `A` means `/api/v1/projects/{projectId}/agents/{agentId}`. IDs and
query values must be URL-encoded individually. The canonical
`test/fixtures/annex-mobile/paired-computer-controls-v1.json` records real mTLS
handler exchanges, with synthetic native leaves and normalized opaque handles.
Skill-stage expiry is illustrated as 300000 ms; clients must use each actual
response's `expiresInMs`, which decreases with elapsed time. The fixture includes
the existing review engines and private skill staging. It is wire contract evidence, not live phone or native-save acceptance.

| Capability | Existing phone-allowed routes | View/change DTO |
| --- | --- | --- |
| `permissionRules` | GET `A/permission-rules`; POST `A/permission-rules/reviews`; POST `/api/v1/agent-permissions/operations`; GET `/api/v1/agent-permissions/operations/{operation}` | View `{version,target,revision,provider,relative,scope,missing,content,editable,reason?}`. Review `{revision,content}`; content is JSON permission rules with allow/deny string lists. Unsupported providers remain non-editable. |
| `managedSetup` | GET `A/managed-setup`; POST `A/managed-setup/reviews`; POST `/api/v1/managed-setup/operations`; GET `/api/v1/managed-setup/operations/{operation}` | View `{version,target,revision,setup,parts}`. Review `{revision,setup}`. Setup selects ordered `blocks`, `skills`, `mcps` and optional `templateId`. |
| `managedBlocks` | GET `A/managed-blocks/new` or `A/managed-blocks/parts/{partId}`; POST either path plus `/reviews`; POST `/api/v1/managed-parts/operations`; GET `/api/v1/managed-parts/operations/{operation}` | View `{version,target,revision,part,selected,consumers,templates}`. Review `{revision,action,draft?}`. Actions `create`, `update`, `fork`, `back_to_shared`; draft `{name,description,content}`. |
| `managedSkills` | GET `A/managed-skills/new` or `A/managed-skills/parts/{partId}`; POST either path plus `/reviews`; POST `/api/v1/managed-skills/operations`; GET `/api/v1/managed-skills/operations/{operation}`; staged payload routes below | Header `{version,target,revision,part,payload,selected,consumers,templates}`. Review `{revision,action,stage?}`. Create/update require a sealed `{session,digest}`; fork/back-to-shared operate on an existing part. |
| `managedTemplates` | GET `/api/v1/app/managed-templates/new` or `/api/v1/app/managed-templates/templates/{templateId}`; POST either path plus `/reviews`; POST `/api/v1/managed-templates/operations`; GET `/api/v1/managed-templates/operations/{operation}` | View `{version,target,revision,template,templateRevision,templates,parts,consumers}`. Review `{revision,action,draft,consumers?}`. Actions `create`, `save`, `copy`, `push`; draft `{name,description,setup,settings}`. Consumer scope and Access checks remain on the host. |
| `managedLibrary` | GET `/api/v1/app/managed-library?kind={kind}&offset={offset}&selection={selection}` | Recorded metadata only; no payload or apply authority. `kind` is block/skill/mcp/template. See pagination below. |
| `helperTemplate` | GET `A/helper-template`; POST `A/helper-template/reviews`; POST `/api/v1/agent-helper-template/operations`; GET `/api/v1/agent-helper-template/operations/{operation}` | View `{version,target,revision,value,primaryValue,appDefault,templates}`. Review `{revision,expected,value}`; expected/value are template ID or null. This chooses the saved agent's future-helper template; it does not apply a template to that agent. |
| `helperSettings` | GET `/api/v1/helper-settings`; GET `/api/v1/helper-settings/admission`; POST `/api/v1/helper-settings/operations`; GET `/api/v1/helper-settings/operations/{operation}` | View `{defaultTemplate,templateChoice,globalHelperCap,templates}`. Intent `{operation,admission,change:{key,expected,value}}`, only the three existing keys. The distinct helper-default protocol is described below. |
| `launchCatalog` | GET `A/launch-catalog` | Read-only `{version,target,editable:false,wrapperConfigured,catalog,defaultMcpIds,agentMcpIds,nextStartMcpIds}`. Next-start selection is not running MCP status. |
| `sessionResume` | GET `/api/v1/agents/{agentId}/sessions?projectId={projectId}`; POST `/api/v1/agents/{agentId}/sessions/{sessionId}/resume` | Resume accepts only optional `{message}` for a session listed by the host. Result `{version,agentId,sessionId,resumed,started:true}`; null session plus resumed=false does not confirm a native resume. |
| `nextWakeRuntime` | GET and POST `/api/v1/agents/{agentId}/runtime` | GET `{version,agentId,running,chat,chatAvailable,switchAvailable,runtime,nextRuntime,sessionId}`. POST `{mode:"chat"|"terminal",expectedRuntime?}` returns `{version,agentId,runtime,sessionId,resumed}`. Native availability, stopped/running transition and captured-session checks remain authoritative. |

### Review, Save and original-operation recovery

`permissionRules`, `managedSetup`, `managedBlocks`, `managedSkills` and
`managedTemplates` use `protocol: "review-submit-outcome-v1"`. Their declaration
includes the exact read/review/submit/outcome methods and paths, with separate
`newPath`/`newReviewPath` where applicable. Read the view, let the person edit,
POST the exact review against that view's opaque revision, and display the
returned `{operation,admission,summary}`. Only the person's existing Save action
POSTs `{operation,admission}` to the declared operations path. Neither a caller
host, arbitrary filesystem path nor a generic settings object is accepted in
these review envelopes.

POST returns HTTP 202 with `{operation,subject,state,applied,error?,result?}`.
It may be pending or settled; never infer success from HTTP status alone. GET
the original operation for recovery until settled. `applied:true` means the
retained feature result must also be inspected (managed persistence or selection
can be unknown/conflicted). `applied:false` proves refusal before effect;
`applied:null` means the host cannot confirm the outcome. A lost reply is
recovered by GET, never by automatically reviewing/submitting a new operation.
Existing single-submit deduplication and original pairing ownership remain.

The error prefixes are `agent_permissions`, `managed_setup`, `managed_parts`,
`managed_skills`, and `managed_templates`. A stale revision returns HTTP 409
`<prefix>_stale`; refresh the view and require a new human review. After submit,
a source change can instead appear as a settled operation error. Common
transport mappings are 400 `_invalid`, 403 `_authorization_revoked`, 404
`_target_unavailable`/`_outcome_unknown`, 413 `_too_large`, 429 `_busy`, 503
`_unavailable`/`_storage_unavailable`, and 409 for stale/expired/admission/conflict
refusals. Feature-specific native errors retain their prefix. Private views,
reviews and results use `Cache-Control: no-store`. Pairing retirement does not
transfer old admissions or outcomes to a new phone lifetime.

`helperTemplate` uses `protocol: "agent-helper-template-v1"`: review returns only
`{operation,admission}`, submit returns HTTP 202, and original-operation GET
returns `{operation,target,state,applied,persistence,error?}`. `persistence` is
`not_observed`, `observed`, `conflict` or `unknown`. An accepted cache change is
not proof of a disk commit. Its errors are `agent_helper_template_*`, including
400 `_invalid`, 409 `_stale`, 403 `_authorization_revoked`, 404
`_outcome_unknown` and `_target_unavailable`, 413 `_too_large`, 429 `_busy`,
and 503 `_unavailable`.

`helperSettings` uses `protocol: "helper-settings-v1"`. A person's selected-host
Save obtains an admission by GET, then POSTs the exact change with its
`expected` value. No generic app settings or agent identity is accepted.
POST and original GET return `{operation,state,error?}`, with state
`pending`, `completed` or `rejected`. These routes return HTTP 200 for a retained
receipt; inspect its state. A changed expected value is rejected with
`helper_settings_stale`; authorization loss is HTTP 403
`helper_settings_authorization_revoked`, unknown recovery 404
`helper_settings_outcome_unknown`, conflicting intent 409
`helper_settings_intent_conflict`; invalid/admission/budget refusals return 400.
Opaque admission strings must be stored unchanged, not parsed or synthesized.

### Skill payload staging and read-only catalogs

`managedSkills.stagingPath` uses `{part}` equal to `new` or `parts/{partId}`.
For that selected skill path `S`, the existing staging requests are:

- POST `S/stages` with `{revision,bytes,digest}` starts a private write stage.
- POST `S/stages/{session}/chunks` with `{offset,data}` appends base64 bytes.
- POST `S/stages/{session}/seal` with `{}` verifies and seals the digest.
- GET `S/stages/{session}` reads stage status.
- GET `S/stages/{session}/chunks?offset={offset}` reads an existing read payload.
- POST `S/stages/{session}/discard` with `{}` discards that private stage.

Descriptors contain `{session,mode,state,bytes,offset,digest,expiresInMs}` with
optional operation/reason. Chunks contain `{offset,next,total,data,digest}`.
A skill draft is `{name,description,content:{skillName,files:[{path,content,encoding?,executable?}]}}`.
This is the existing managed-skill content protocol, not the desktop large-file
save protocol. Stages are original-owner/private, bounded, expire, and grant no
native apply authority until the ordinary review and human Save. Stage errors
remain in `managed_skills_*`; do not fall back to a larger generic write.

`managedLibrary` returns `{version:1,state:"recorded",kind,offset,selection,total,next,rows,payloadsVerified:false}`
or `{version:1,state:"unavailable",reason}`. Rows are only
`{id,kind,name,description,revision,builtin,source}`. Start with kind and offset 0;
next offsets are multiples of 25 and require the same opaque selection. A source
change is unavailable/changed, not an empty catalog. `managed_library_invalid`
is HTTP 400; failed private publication is HTTP 403 `managed_library_unavailable`.
The launch catalog remains read-only and uses `agent_launch_catalog_*` refusals.

Runtime errors retain the existing nested `{error:{code,message}}` shape; an
outdated `expectedRuntime` returns HTTP 409 `stale_state`. Selected-session
resume errors use the same nested shape with the host's existing status/code;
invalid session/message is 400, missing agent/session 404, lost authority 403,
and stale/busy/unsupported transitions 409. Never infer a native session from a
saved ID, or turn a stale/refused resume into a new start automatically.

### Expanded Details on phones

`capabilities.expandedDetails` declares only GET
`/api/v1/agents/{agentId}/details`, `version:1`, `readOnly:true`,
`phoneAllowed:true`. This is the sole new admission change in this declaration:
a directly paired persistent or session phone may read the existing expanded
Details endpoint. It uses exactly the desktop `RemoteAgentDetails` DTO and
selected-source query parser; no fields, source types or mutation routes are
added. Pairing/request/private-read fences remain, including retirement of an
in-flight original phone pairing. GET is not review or Save authority.

The version-1 DTO contains `agentId`, `readOnly:true`, `readAt`, `providerId`,
`running`, `status`, `spawnedAt`, `sessionId`, `nativeSessionId`, `settings`, and
bounded `cards` with literal rows/notes and observation times. Existing optional
provider evidence and selected-source page envelopes retain their desktop
schemas. See `src/shared/remote-agent-details.ts` and
`src/shared/remote-details-query.ts` for those unchanged additive schemas.
A malformed query is HTTP 400 `invalid_details_query`; an unadmitted caller is
403 `desktop_controller_required`; authority lost during the read is 403
`settings_read_refused`; native evidence refusals retain their existing codes.

Desktop quick-chat attestation, `/agents/{id}/settings-details`,
`/agents/{id}/changes`, and selected `/dispatcher/details` remain desktop-only.
A phone's ordinary already-supported chat route does not gain desktop quick-run
or generation evidence. Expanded Details may include a bounded Changes card;
that does not admit the separate Changes read endpoint. Large saves remain
[desktop-only](#remote-file-limits-and-large-saves). Held-message phone access
and sleeping-recipient transcript changes are deferred until after this beta.

## Reviewed provider-local MCP editing (desktop and mobile contract)

The selected-host MCP editor uses the existing human-only host-operation routes:
`GET /api/v1/projects/:projectId/agents/:agentId/mcp-config`,
`POST /api/v1/projects/:projectId/agents/:agentId/mcp-config/reviews`,
`POST /api/v1/agent-provider-mcp/operations`, and
`GET /api/v1/agent-provider-mcp/operations/:operation`.
Shared shapes and validators are in `src/shared/remote-agent-provider-mcp.ts`.
Targets contain registered project/agent IDs only; the host resolves the effective
provider and its fixed relative file. No caller path or format is accepted.

Alongside ordinary provider JSON, `provider: "codex-cli"` identifies existing
`.codex/config.toml`. The wire shape/version remains unchanged: the read returns
original `content` and an owner-sealed `revision`; review accepts `{target,
revision,content}` and returns the existing `{operation,admission,summary}`.
Controller IPC retains its original document-bound `readProof`. A human reviews
the visible TOML diff and clicks Save; one original submit follows, with GET-only
outcome checks after uncertainty. Older hosts may refuse TOML; never fall back to
JSON or another host/file. This does not add a mobile UI or change approval answers,
approvers, pairing, grants, permissions or their scopes.

Codex uses the same `smol-toml` validation and value-splice planner as the local
editor. Only existing supported MCP values may change; unrelated keys, comments
and formatting must remain byte-for-byte intact. Missing or invalid TOML is
refused, with no creation or repair fallback. Parsed TOML is never serialized over
the source. All complete serialized messages retain the JSON editor's 256 KB cap.
Symbolic/hard links and linked parent directories are refused. The host rechecks
the target, authority, running state, file identity and exact original digest in
the final synchronous turn before replacement. The existing owner-bound admission,
receipt, partial-write and withheld-cleanup semantics remain unchanged.

This edits only an ordinary agent's provider-local file for its next start.
Launch catalogs, managed/global config and install settings remain out of scope;
no server probing, provider startup or runtime-loaded claim is made. Coverage uses
disposable files and inert runtime/authority fixtures in
`agent-provider-mcp-registered.test.ts`, `agent-provider-mcp-files.test.ts`, and
`RemoteAgentProviderMcp.test.tsx`. The prior JSON editor has no dedicated canonical
mobile fixture; these contract tests cover both formats. Live paired-device,
Windows-host and packaged acceptance remain deferred.

## Retired unused HTTP routes

The caller audit for #4424 uses v0.42.0 (current stable) as the supported
desktop floor and checks desktop annex-client at v0.42.0, v0.43.0-beta.10
and main. It also checks Clubhouse-Go main at
`ceff0789cc843a1ce97be75ee3d41c182ddf16ff` and every published tag,
v2.0.0-beta.1 through v2.0.0-beta.4. None calls the following routes.
The desktop no longer serves them. Phone commands continue through the
advertised mobile command surface.

- `POST /api/v1/projects/{id}/agents/quick`
- `POST /api/v1/agents/{id}/agents/quick`
- `POST /api/v1/agents/{id}/wake`
- `POST /api/v1/agents/{id}/message`
- `GET /api/v1/group-projects`
- `GET /api/v1/group-projects/{id}/members`

The legacy `/ws` `replay` handler remains supported. Its compatibility
removal waits until Clubhouse-Go #804 ships in a supported build, since
supported phones can still send legacy replay before capabilities load. The audit fixture is
`test/fixtures/annex-mobile/retired-http-routes.json`.

`GET /api/v1/status` remains served. Clubhouse-Go `AnnexTransport.read(.status)`
constructs this URL from `["api", "v1", "status"]`, and its
`TransportFailureModeTests` calls that read. This builder exists on Go main
and v2.0.0-beta.1 through v2.0.0-beta.4, so it is retained for supported callers.
