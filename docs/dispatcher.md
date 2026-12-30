# The Dispatcher in 1.0

What shipped under the Level Up epic (#3034), for people working on Clubhouse. The user-facing article is `src/renderer/features/help/content/agents-dispatcher.chrome.md`. "Dispatcher" is the working name; it lives in one constant, `DEFAULT_DISPATCHER_NAME` in `src/shared/dispatcher-name.ts`.

To the user it is one identity: one name, one chat, one set of settings. The debug view calls the agent that does its work the Dispatcher's controller. `src/main/services/dispatcher/dispatcher-copy.test.ts` fails on any string the app can show that names a coordinator, a second, hidden or background session, or the controller by its old name.

## Display roles (#3331)

The **chat** uses the user's chosen name, or **Dispatcher** by default. **Dispatcher controller** is the fixed display name of the internal agent that carries out hand-offs and holds connections and grants. Wires, Action targets, sender labels, fallback needs-you notifications and diagnostic conversation titles distinguish the controller from the chat. The normal Dispatcher chat stays unified.

These are display labels, not saved identities. Existing agent IDs, connections, permissions and wire tool names are unchanged; wire `targetName` retains the base name used in those tool addresses. Conversation histories project the fixed controller title without rewriting provider titles or saved records. Restart controls retain their in-flight interruption warning and next-needed resume behavior.

## Approvals across computers (#3696)

Every paired desktop shows the approval rows offered by each connected host, including one-to-one pairings, regardless of its local Dispatcher. Only human UI clicks answer; host grants and current-request checks still decide. Updates offer the same restart choices as local approvals.

The host remains authoritative: it checks the authenticated machine, current pairing, request visibility, expiry and offered answer again before consuming a request. The stored request binds the answer to its requesting agent and exact call; the answer cannot supply a different requester. The first answer wins. An exact transport retry returns its cached receipt without applying anything again; a new command answering a consumed request is rejected.

An authenticated, paired machine is trusted for its own local human UI. Only that UI's approval IPC sends answers; no agent, MCP tool, message or Dispatcher action can answer. The host checks the device surface and actor against its authenticated principal. This is the app's trust boundary, not cryptographic proof of a physical click against arbitrary code holding that machine's credentials.

Host-only requests show a machine-labelled card in **Needs you** with their kind, creation time and **Approve on &lt;computer&gt;**, without answer controls. The sidebar **Waiting on &lt;computer&gt;** line scrolls to the card. Previously hidden requests expose only the host label, request id, kind and creation time, exclusively to active paired desktop network members; their details remain on the host. Deletion batches and remote-create reviews expose their complete review to desktops and phones authorized to answer ordinary grants on the origin. A human UI answer uses reviewedDigest over that exact review; the origin rechecks it and the first valid answer wins. Updates and connection arguments that cannot be safely reviewed here also remain read-only. Incomplete or oversized reviews remain read-only.

Local diagnostics record remote approval receipt, visibility (including read-only or a bounded hidden reason), and resolution without arguments, reasons, agent names or other request contents.

Remote Dispatcher permission prompts and questions appear in **Needs you** even when their host has no projects. Terminal permission prompts use the host's existing pinned permission-response route: requests and answers stay bound to the originating computer and agent. Queue changes refresh the existing snapshot so answers on the host, expiry and cancellation clear other computers too; reconnect snapshots recover pending requests. Incomplete previews cannot be allowed remotely and must be reviewed on the host. Phone decision payloads and fixtures are unchanged.

Messages and files to an eligible paired remote Dispatcher have local default parity: Allow for the Dispatcher and ordinary agents connected to their local Dispatcher; no remote default for unconnected agents. Saved remote Ask, Off and Allow choices still win, and no standing approval is created. Unpaired, pending, one-to-one and revoked computers gain no access. Handoff agreements retain their separate Ask-first flow.

## Controller wake and launch cost (#3465)

Without Annex Network membership that could admit a remote desktop controller, launch leaves the controller asleep and makes no provider session calls. A saved local Dispatcher surface restores after local agent hydration and displays its saved transcript and history. Opening the view never wakes either runtime; submitting a message uses the existing wake/send path and resumes the saved session when available. Explicit lifecycle actions retain their behavior. When network membership can admit a remote desktop controller, launch still opens the controller idle so existing federation admission and grant checks run against its live registration. Opening **Needs you** to answer approvals does not wake or start either session, and remote grant controls remain available while the local chat sleeps. Dispatcher Off prevents these starts. The controller keeps its existing identity and stays out of the regular agent list.

An agent's `wake_agent` uses the same serialized controller wake and Dispatcher config folder as `send_message`. The wire's `agent.wake` declaration checks the grant, including Ask first, before explicit wake; `send_message` checks that grant when it needs to wake the controller. Messages arriving during an idle wake wait, then enter the opened session.

The retained federation startup wake requests no inference turn in the bundled providers:

- Claude Code: starts the CLI and its initialize handshake; no user message is sent. It may query account/usage metadata, with no model tokens requested.
- Codex CLI: starts app-server and calls `thread/start` or `thread/resume`; `turn/start` waits for a message. No model tokens are requested at launch.
- Copilot CLI: starts its SDK client and creates/resumes a session, then reads/applies session settings. No `session.send` happens until a message, so no model turn or premium request is made at launch.

A fully lazy federation wake is deferred to #4336. It needs a grant preflight that can run without a live runtime; this change preserves federation receiver admission ordering.

All three retain a local process/session and its memory overhead while idle. Actual work, including separately scheduled Dispatcher background Actions, has the provider's normal usage cost. Tests use mocked processes and fake drivers, with no paid model calls.

## On by default (#3053)

`resolveDispatcherEnablement` (`src/shared/dispatcher-types.ts`) decides, first match wins:

| Saved switch (`dispatcher-settings.json` `enabled`) | Old experimental `dispatcher` flag | Result |
|---|---|---|
| `false` | any | off, `switch_off` |
| `true` | any | on |
| missing | `false`, or the flags file can't be read | off, `experimental_off` |
| missing | missing or `true` | **on** |

The layout no longer matters (#3983): the new one always opens, and a saved `newChrome: false` stays on disk with no effect. The `classic_layout` reason stays defined for older paired computers and phones, and is never sent.

- **Fresh installs** reach the last row: on. Startup creates its agent, writes its instructions and memory layout, and saves nothing to `dispatcher-settings.json`. First-run setup relies on that: a new install is told apart from an upgrade by a marker in its folder (`.clubhouse/created-with-setup.json`), not by settings.
- **Upgrades** with nothing saved are on too, and keep their agent, id, connections and links. Setup is shown once, prefilled.
- **An explicit off stays off:** a saved switch `false`, or a saved experimental `false` from before the flag graduated (#2831, maintainer decision: a saved graduated flag `false` is kept). While `experimental-settings.json` can't be read it may hold that `false`, so the Dispatcher reads off, and a save over the file writes `dispatcher: false`. Turning on the switch in Settings > Dispatcher wins over both.
- Nothing default-on starts it. It runs when the user opens it, an agent messages it, or a check-in or upkeep Action wakes it.
- The switch is the first row of **Settings > Dispatcher**.

Tests: `dispatcher-service.test.ts` ("1.0 default"), `e2e/layout-default.spec.ts` (fresh install, nothing written), `e2e/dispatcher.spec.ts` (saved experimental false), `e2e/stable-mode.spec.ts` (Preview doesn't gate it).

## What it does

| Area | Issue | Where |
|---|---|---|
| Chat with zero tool noise, agents' news said once in the Dispatcher's voice (#3193), triage (now, next check-in, never), check-ins only when something changed, Clear chat | #3043 | `dispatcher-news.ts`, `dispatcher-triage.ts`, `dispatcher-clear-chat.ts`, `features/dispatcher/group-chat.ts` |
| Wake on message | #3037 | `clubhouse-mcp/tools/dispatcher-delivery.ts` |
| Memory: plain markdown index, agent pages, timeline, topics; old `notes/` sorted in once | #3038 | `dispatcher-memory*.ts` |
| Search over memory and transcripts | #3039 | `dispatcher-search.ts` |
| Hidden upkeep and check-in Actions tied to Behavior; usage split into conversations and background work | #3040 | `dispatcher-background*.ts`, `dispatcher-upkeep.ts`, `dispatcher-usage.ts` |
| Agent cards (`update_my_card`), asked on connect and setup change | #3041 | `dispatcher-agent-cards*.ts` |
| Subscriptions: agent-owned Actions that message the agent | #3042 | `shared/actions/subscription.ts`, `actions/engine.ts` |
| Auto minimum and maximum levels | #3044 | Auto mapping |
| Behavior: Light, Standard, Thorough; composer chip | #3045 | `shared/dispatcher-behavior.ts`, `features/dispatcher/BehaviorChip.tsx` |
| Choose models yourself: a provider, model, effort and context per job | #3191 | `shared/dispatcher-models.ts`, `dispatcher-models.ts`, `features/settings/DispatcherSettingsView.tsx` |
| Settings page with Connected agents and Forget everything | #3046 | `features/settings/DispatcherSettingsView.tsx`, `dispatcher-forget.ts`, `dispatcher-memory-gate.ts`, `dispatcher-connected-agents.ts` |
| First-run setup, personality and presets, Try it out | #3047 | `dispatcher-setup.ts`, `shared/dispatcher-personality.ts`, `features/dispatcher/DispatcherSetup.tsx` |
| Teaching: intro, suggestions, "What else can you do?" from real grants | #3048 | `shared/dispatcher-teaching.ts` |
| An agent's Dispatcher card in Details | #3049 | `features/agents/details/DispatcherCard.tsx` |
| `project.add` (ask first) and the Dispatcher's default grants | #3050 | `shared/agent-grants.ts`, `shared/default-grants.ts` |
| Telemetry: usage split, memory health, triage outcomes | #3052 | `src/main/telemetry/dispatcher-telemetry.ts` |
| Phone: the same group chat | #3043 | `mobile-dispatcher.ts` |

**Memory upkeep freshness (part of #3218).** Mechanical link repairs preserve each page's modification time, so they neither trigger another agent review nor restart the 30-day staleness clock. The preserved timestamp is applied before the repaired file is published, so it cannot hide a later agent edit. Upkeep collects changed topics and agent notes after its repairs and saves a completion-time checkpoint. Actual agent edits still trigger review; only stale, unconfirmed, unreferenced topics are archived.

**Topic provenance (#3218).** Topics use plain header lines, not front matter: `Status:`, `Source:`, `Created:` and `Updated:` (ISO 8601 with a zone), then a blank line and body. Header order is flexible and extensions survive round trips. Existing undated pages need no migration: freshness uses a valid, nonfuture Updated date with a zone, otherwise mtime. Clubhouse topic writes preserve Created and stamp Updated. Important facts carry inline dated sources. The controller records contradictions explicitly as `Conflicting: YYYY-MM-DD ...` lines (the five newest dates, 500 characters each), with both claims and sources; there is no heuristic fact detector. Upkeep surfaces open conflicts instead of archiving them, and telemetry records only their page count.

**Memory access and versions (#3219).** Both the chat and controller have `read_memory`; only the controller has `write_memory`, with the `memory.write` grant on itself allowed by default. It replaces a whole `.md` page relative to memory, rejects escaping paths, symlink components and Windows-reserved names, protects agent cards, caps the index, and stamps topic dates. Protections apply after path normalization and regardless of folder casing; existing paths use their canonical filesystem spelling for access records and write locks. Conflict limits apply only to Notes on agent pages, never their Cards. History and archive are read only through the tool. Direct agent edits are discouraged, not blocked.

All Clubhouse page writers share `memoryWrite(page, text, reason)`, including cards, migration, timeline rollup, link repair and archive moves. `dispatcher/memory-access.json`, outside the searchable memory folder, keeps the last read/write, writer, bounded counters and file stamps/digests for up to 1,000 pages (most recently accessed first), never page text. Explicit reads, index loads and returned search hits count as access; internal upkeep scans do not. At upkeep, mtime and digest distinguish direct edits from the last Clubhouse write, including edits within one timestamp tick. Clubhouse-only card/repair writes do not trigger review or erase a pending controller/direct edit.

Read-modify-write updates to cards, timeline entries and repaired links use the latest bytes under the shared page lock. Archive moves hold that same lock on the source and recheck its status and freshness before retiring it, so a concurrent tool edit is not overwritten or removed.

`memory/history/<page>/` keeps the latest five observed versions per page, including its current snapshot, for up to 30 days. Before replacing legacy bytes they are saved too; a direct edit can only retain an older version Clubhouse had already observed, not recover an unseen overwritten file. History follows archive/rename moves and is excluded from active page lists, search, staleness and health sizes. Upkeep removes expired/excess snapshots, and lists at most 15 neglected pages (the rest counted): neither read nor updated by the controller in 30 days, including old never-read pages. Recent reads or controller writes clear that neglect; without changes, problems or neglect, upkeep sends nothing. Telemetry counts neglected pages only.

## Agents' news in the chat (#3193)

What passes between the Dispatcher and an agent (progress, acknowledgements, an agent's questions to it) stays out of the chat. The agent's own chat keeps all of it. The chat shows only what is for the user:

- **A question or decision for the user** (`needs_user`) reaches the chat as a Clubhouse update, which the chat view doesn't show. The chat asks it in its own words, naming the agent, and that reply is the only time the user reads it. The user answers in the chat, which passes the answer on with `start_work` under the same request id. Nothing tells them to reply to the agent.
- **A result they asked for** (`answer`) shows the same way when it is for one of their requests (see Requests below). Anything else called an answer waits for the next check-in.
- **Routine progress** waits for the next check-in.
- No turn follows to react to news: the chat is never told that the user already read something.
- News that names an agent Clubhouse can't find (a name two projects share, a typo) is still that agent's news, under the name given.
- News is remembered as shown when it is sent. If it never reaches the chat (a wake that asks first, a chat shutting down, a start that fails), that is undone: it can be sent again, and the request it settled is put back. A question for the user also goes out as a notification that opens the chat. A chat turn that fails after the message arrived isn't detected.

## Routing (#3241)

Who does a piece of work, from the instructions and the `delegating-work` skill:

- **Project work** goes to the agent that owns the project, by card and project. Being awake, free, an orchestrator or recently busy doesn't make an agent the owner.
- **Machine setup** that no project owns yet is the Dispatcher's, done with its own command line at its own access level, and limited to: read-only checks (a tool and its version, a folder, a git remote), making a folder the user named, and cloning a repository the user gave into a new or empty folder, then adding it as a project with `add_project`. Never: project code, installs, sudo, global settings or credentials, deleting, running anything from a cloned repository, submodules unless asked, or cloning into Clubhouse's folders, a worktree or a non-empty folder.
- **Unsupported**: anything with no owner and no tool. The Dispatcher checks each part before it splits or promises the work, and says so with `needs_user` before starting.

For multi-project requests, route each part by its project's card, pass the feature decisions and relevant pointers, and sequence only actual dependencies. A pivot does not cancel or repurpose agents already working in other projects. Reuse an appropriate existing agent unless the user explicitly requests a new one; editable cards remain in each connected agent's Details.

**Creation choices (#2583, #2808).** Confirm the template and effective CLI, model, access and orchestration. `create_managed_agent` uses `settings.orchestrator` and `settings.model`; explicit settings override the template field by field, omitted fields inherit it. With no CLI in either, the project CLI then the app default applies. Misplaced top-level `provider`, `orchestrator` or `model`, `settings.provider`, and malformed CLI/model values are refused before creation rather than silently defaulted. Changing only the CLI still inherits other template fields: ask about model/effort compatibility instead of silently choosing a replacement. Creation leaves an agent asleep; connection and start require their own applicable approval.

**Import outcomes (#2808).** The delegation skill requires repository/access/branch checks, an approved destination, duplicate checks and separate clone/register/create/start outcomes, using the existing command-line clone path plus `add_project`. It does not introduce a second clone service. `add_project` returns `already_registered` on reuse. A failed display-name write returns the successfully added project's id, `partial: true`, `displayNameError` and a recovery warning; `gitignore: failed` likewise leaves registration successful with `partial: true`. Retries reuse completed state, never remove it as incidental cleanup. These instructions are prompt contracts, not a transactional import engine: URL validation, authenticated remote access, cancellation and interrupted-clone recovery still depend on the command-line flow and are not proven by no-login unit fixtures.

## Requests (#3237, #3204, #3220)

Each `start_work` is a request with an id (`dispatcher-requests.ts`, kept in `dispatcher-requests.json`). The hand-off carries the id, and the Dispatcher reports under it with `tell_user`'s `request_id`.

- **Outcomes.** An answer for a request closes it. A question about one leaves it waiting on the user, and their answer goes back with `start_work` and the same `request_id`. Clubhouse follows the Dispatcher's turns (`dispatcher-request-outcomes.ts`): when the turn reading a request fails, is stopped, or the session ends before it is read, the request ends and the chat is told, with a retry offered. A request with no outcome times out: after 10 minutes when its turn ended and no agent was reached for it, otherwise after 2 hours.
- **Which request a report is for** (`matchRequest`): the id given; else, for an agent's news, the latest open request (under way or waiting on the user) that agent was messaged or woken for, so its progress after the request closed isn't an answer; else, for the Dispatcher's own words, the request its current turn is reading; else, for an answer, the one request under way when nothing else could be meant. A question from the Dispatcher in any other turn, such as a failed Action or a missing permission, answers no request.
- **Retries.** `start_work` with a `request_id` hands that request off again under the same id. The same words as a request under way aren't handed off twice; the same words as one that failed, was stopped or timed out retry it.
- **Steps done (#3241).** `tell_user`'s `done` notes the finished steps of a request on its record. A retry's hand-off lists them as already done, and the chat's failure update says which parts are done.
- **Attribution (#3241).** An answer in the Dispatcher's own words for a request it passed to exactly one agent since the last hand-off, which has messaged it since it was reached, is shown as that agent's news, and the tool result tells the Dispatcher so. When it can't be sure (several agents, an agent from an earlier attempt, or no message since it was reached), the words stay its own and the result reminds it to set `from`.
- **Status.** While any request is under way, the sidebar row and the pane header show Working, with "Working on your request", even when the chat is between turns or asleep (`dispatcherDot` in `agent-status.tsx`). The phone still shows the chat's own status.

The rewrite step that put agents' news into their own voice under their own name (#3043) is gone; the `clubhouse.dispatcher.news.rewrite` attributes stay on the triage event, always `none`.

A separate thread per agent was considered instead. It would keep the clutter out of the main chat but leave the user two places to watch, put questions that need them out of sight, and need new UI on desktop and phone. The fix in place keeps one conversation.

## What connections start with (#3214)

The maintainer set these defaults on 2026-11-09: "the only edit actions are send, and wake". Every new connection starts with reading, sending and wake on, and with `clear_agent` and `compact_agent` off (#3333). Dispatcher connections use these narrow defaults too (#3281); saved user-owned switches are unchanged. They're in `AUTOMATIC_CONNECTION_SWITCHES` and `NEW_CONNECTION_SWITCHES` (`shared/connection-grants.ts`).

| Direction | Starts with |
|---|---|
| Orchestrator → its own helper | read, message and wake; clear and compact off |
| Dispatcher → any agent | read, message and wake; `clear_agent` and `compact_agent` off |
| Helper → its orchestrator | send and wake; `clear_agent` and `compact_agent` off |
| Any agent → Dispatcher | send and wake; `clear_agent` and `compact_agent` off |
| Agent ↔ agent: an orchestrator's connections, `connect_agents`, and `connect_orchestrators` without `allow` | send and wake; `clear_agent` and `compact_agent` off |
| A canvas wire the user draws, Make two-way | send and wake; `clear_agent` and `compact_agent` off |

An explicit `allow` on `connect_orchestrators` or `set_connection_tools` still wins. Agent-originated settings and template pushes cannot change effective Connect to Dispatcher, including clearing its saved override or changing the `orchestrate` fallback; only the separately authorized `connection.bootstrap` creation flow can establish that connection. Native desktop and paired-device user controls remain available. Sleep isn't a connection switch: `sleep_agent` is offered only to the Dispatcher (its tool group), never to another agent, whatever a direction's switches say. Wake still needs the caller's `agent.wake` grant on top of the switch, so **Ask first** or **Off** on the permissions page holds it back (see Wake on a connection below). A helper's wire to its orchestrator offers no tool the helper's grants don't cover: a helper reaches its orchestrator with `message_parent`, so wake on that direction is a switch with nothing behind it.

Each source uses `NEW_CONNECTION_SWITCHES` for new directions (#3333): status, output, reachability, messages, files and wake on; clear and compact off, including parent-to-helper and cross-machine links. Starting lists (`startingTools` on the binding: `disabledTools`, and `enabledTools` for wake) apply whichever source bound the pair first. A saved direction always wins, an explicit everything-on included. With nothing saved, the live binding carries the starting `enabledTools`, and wake reads from it (`localConnectionWakeOn` in `connection-grants-store.ts`, `localDirectionTools`). A wire drawn on the canvas is saved at once with wake on (`setDisabledTools` with `start`). A first change on the Connections card to a direction with nothing saved keeps the wake its source started it with.

**One-time pass** (`migrateAutomaticConnectionTools`, done marker `connection-defaults-3214-2026-11-09`), after a complete rebuild and after `migrateDispatcherLinkTools`. Only where nothing is saved, it gives:

- each direction a Clubhouse source lists (helper, Dispatcher and orchestrator links) the starting lists that source gave at its last collect. A start with every tool on isn't saved, since its binding already says that;
- each canvas wire with no list of its own that none of those lists the new-connection defaults (`listPairsWithoutTools`).

It never changes a saved direction, including old new-connection defaults with wake off (#3333). It waits while any source can't be read or the file is a newer build's. Until it has run, starting lists apply live only. After it, a direction's starting lists are saved the first time a rebuild finds nothing saved for it (`fillConnectionTools`, decided under the store's lock). When the file is a newer build's, nothing is saved and the warning is logged once per process. The marker was renamed from an earlier draft's `automatic-connection-defaults-3214`, so a build that ran that draft runs this pass too.

## Links between agents (#3215, #3248)

The Dispatcher can link two agents connected to it so they reach each other directly, whether or not either orchestrates (#3248), with only the tools the user wants on each direction. `connect_orchestrators` takes `allow` (and `allow_back` for the way back) from the connection switches: `get_status`, `read_output`, `check_connectivity`, `send_message`, `send_file`, `clear_agent`, `compact_agent`, `wake_agent`. With none named, a new link reads, messages and wakes, with clear and compact off. `set_connection_tools` changes the tools on a link it made, and refuses a direction whose tools are the user's. Both, and every link in `list_orchestrator_controls`, read each direction back (`tools.allowed`, `tools.disabled`, `tools_yours`), so it can check the link is what the user asked for. Sleep is never a connection tool. Details: `docs/dispatcher-orchestrator-controls.md`.

**Wake on a connection.** `wake_agent` used to be the Dispatcher's alone on this computer. It is now also a per-direction switch, **Wake it**, on every connection between two agents here. It's on for a new connection (the 2026-11-09 defaults above) and off for a direction saved before it existed (`enabledTools` on the direction, `localWakeOn` in `shared/connection-grants.ts`). With it on, the sender is offered `wake_agent` for that target while it sleeps, beside `get_status` (`wakeOffered` in `tool-registry.ts`), and a sleeping target's hints point at `wake_agent` only for a caller that can call it (`canCallWake`). The Connections card has no Wake it on a wire with the Dispatcher or a helper's link with its orchestrator. The call still needs the grant: every agent has `agent.wake` on `{ kind: 'connected', wakeOn: true }`, shown on the permissions page as "Connected agents with Wake it on", so Allow, Ask first and Off there apply on top of the switch. Off on either one stops it. The Dispatcher is unchanged: it is offered `wake_agent` on every connected agent whatever the switch says, as before, and keeps `agent.wake` on every connected agent. Across machines, wake keeps its own switch (D232) and stays the Dispatcher's.

## Debug view (#3188)

**Settings > Experimental > Dispatcher debug view** (flag `dispatcherDebug`, preview-only) changes only what is shown, never what the Dispatcher does. Off is exactly the normal view.

- **Controller row.** A row named "Dispatcher controller" under the Dispatcher's opens the controller's chat (`state.agentId`) in the Dispatcher's view, read-only: its transcript and live events, everything shown, no composer or controls (`DispatcherWorkView.tsx`). The agent isn't loaded into the agent store, so nothing else (canvas, palette, Needs you) sees it.
- **Hidden content.** The Dispatcher's chat shows every item as it is, and marks each block the group chat would hide ("Debug · hidden from the chat": tool calls, thoughts, normal turn footers, subagent work, Clubhouse updates including agents' raw news) or clean ("Debug · raw, the chat shows it cleaned"). The marks come from `groupChatDebugMarks` in `features/dispatcher/group-chat.ts`, so they follow the same rules. Desktop only: a phone still gets the filtered chat.

The switch is read at startup and updated by the Experimental page as it saves, so no restart is needed. Its copy calls the agent the controller, which `dispatcher-copy.test.ts` allows without an exception.

## Its name

The saved name, cleaned, or `DEFAULT_DISPATCHER_NAME` when it's blank, comes from `dispatcherDisplayName()` in `dispatcher-service.ts`. Its wires to connected agents carry it (`dispatcher-wire-source.ts`), so agents see the name the user chose, and so do hand-offs and the agent-card requests. A rename changes the wires' signature; the state broadcast makes the wire watcher rebuild, and the bindings are relabelled in place, so no wire drops. Its agent is still created under the working name until setup or Settings renames it.

## Choose models yourself (#3191)

A switch under Behavior in Settings > Dispatcher. Off, Behavior gives both agents their models from the Auto mapping, as before. On, each agent runs the user's pick, saved in `dispatcher-settings.json` under `models` (`byHand`, `chat`, `work`; each pick is `provider`, `model`, `effort`, `contextWindow`). The UI calls the jobs "Talking with you" (`chat`) and "Working in the background" (`work`); the copy test allows that label because it names no session.

- **Where it applies.** `applyBehavior` hands off to `applyChosenModels` while the switch is on, so every moment that gave Behavior's models (before each start, a level change, an Auto mapping change) gives the picks instead, and Behavior never overwrites them. Behavior still sets the check-in and upkeep frequencies.
- **Records follow the picks.** A pick is written to its agent's record (`updateDurableConfig`, which checks a context choice and drops a session from another CLI). Settings is the source of truth: an edit to a record from elsewhere is put back at the next start, which writes the instructions for the CLI it starts on. A saved context the model no longer offers is dropped from the record and the pick, and logged; the rest of the pick applies. A phone's CLI, model or context edit for the Dispatcher is saved as the `chat` pick instead, checked before anything else is written. A guided provider change (the phone's `agent.providerChange`, the `change_provider` tool) is refused with `dispatcher_models_by_hand` while the switch is on.
- **Order.** Every change reads and merges the saved picks inside the service's queue, so two changes in a row both land.
- **When.** A model or effort change on the same provider switches a running session where its CLI allows (`switchRunningModel`), queued after the save and reading the pick as saved then; a provider or context change, or the CLI's default model, applies at the next start. Behavior's models switch a running session only on the provider they're for too. The start path takes the pick's provider from `prepareDispatcherSessionStart`, and drops the session it would resume whenever applying the pick moved its record to another CLI.
- **Different providers.** While it's on, the identity mirror doesn't copy `orchestrator` or `contextWindow` between the records, so each runs on its own CLI.
- **Turning on** saves the provider and context the agents run on (`modelsBefore` in `dispatcher-settings.json`) and seeds each pick from what its agent runs now, so it changes nothing by itself; turning it back on with earlier picks switches a running session on the same provider. **Turning off** (`leaveModelsByHand`) puts both records back on that saved provider and context, so no context from a pick stays hidden, then Behavior applies. Without a saved one, both go to the provider "Runs on" shows with no context. The picks are kept for next time. **Setup** turns it off the same way, since setup picks one provider and a Behavior.

## Forget everything

Clears `memory/` (including `memory/archive/` and `memory/history/`), `dispatcher/memory-access.json`, an unsorted `notes/`, every `notes-archive*`, news held for the next check-in, eligible damaged copies of the held-news file, and eligible save files a crash left behind, then makes a fresh index and rewrites its instructions. It never touches its agents, connections, links, permissions, Actions, Behavior, personality, usage history or its chat. Clear chat is the separate way to start the chat over.

It never overlaps a save (#6754). Everything in Clubhouse that writes memory runs through `dispatcher-memory-gate.ts`:

- **Order.** A reset waits for the saves under way, erases what they wrote with the rest, and holds new ones until it ends. The fresh index, and the history and access entries that writing it leaves, are dealt with before it lets go.
- **Held saves.** One composed from memory as it was is dropped: the Dispatcher's `write_memory` and an agent's card save get an error that says memory was just reset, and upkeep skips that run. One that builds what it writes from what is there now runs after the reset: card sync, another computer's card, a timeline line, a Handoff record, sorting old notes. Reads through Clubhouse's tools wait too.
- **Success means the items covered by the reset are gone.** Each delete is retried. If a covered item remains or a folder cannot be read, the reset attempts the remaining work and reports an error. It also fails while held news is still in its file. Asking again finishes it, and finds every `notes-archive*` even when an earlier one is already gone.
- **Save files a crash left.** `replaceFile` writes `.<file>.tmp-<pid>-<n>` beside its target and renames it, so a crash in between leaves that file behind. A reset removes the ones made for the single files it clears (`forgetTargets` in `dispatcher-forget.ts` lists them). The whole name has to match, only the folders those files are in are read, and it has to be an ordinary file, not a folder or a link. A file that a save in this run is using is never touched: `atomic-file.ts` keeps track of those, because a process id in a name can be reused after a crash.
- **Changing the data folder.** When the configured path points to a different folder, Clubhouse reads that folder’s news. If the previous folder still has unsaved news in memory, restore the original folder before restarting or trying again. Until then Clubhouse refuses new reports, check-ins and resets, and the phone cannot get a new confirmation. If the original folder is no longer available, restarting Clubhouse lets you continue with the current folder. This loses the unsaved news. If Clubhouse can’t check the folder, restore access and try again before restarting.
- **Damaged held-news copies.** A configured Clubhouse data directory can be a symlink or Windows junction. The same resolved directory is used for interrupted news saves and damaged copies. For damaged copies, the reset removes only top-level ordinary files with a single link and the exact backup name format `dispatcher-news.json.corrupt-<timestamp>-<attempt>`. Similar names, nested copies, folders, symbolic links, junctions and multiply linked files are skipped. When the final scan finds an exact damaged-copy name that cannot be removed safely, the result includes `damagedCopiesKept: true`. Settings then tells the person that some old copies remain. The notice includes no paths or file contents. The data-directory link must resolve to a directory, and the Dispatcher folder itself must be an ordinary directory when present. If the directory stays put but some files cannot be inspected or removed, the desktop attempts the rest and reports the failure so you can retry.
- **New writers.** Wrap the whole read-then-write job in `withMemoryWork`, never only the write. A save that can wait in a queue of its own first takes a `memoryMark()` when it is asked for and passes it as `since`, so a reset that ended meanwhile still drops it. Don't wait for the Dispatcher service's queue inside one, since work in that queue can be held by the same reset. The instructions are rewritten after the reset lets go for that reason.
- **Not covered.** An agent editing the files itself doesn't pass through the gate.

## Files

All under the Clubhouse base folder (`~/.clubhouse`, or `.clubhouse-dev` in development) unless noted:

| File | Holds | Cleared by Forget everything |
|---|---|---|
| `dispatcher/memory/` | memory | yes |
| `dispatcher/memory-access.json` | bounded read/write metadata, no page text | yes |
| `.<file>.tmp-<pid>-<n>` beside a file cleared here | a save a crash interrupted | yes, for ordinary files that no save is using |
| `dispatcher/notes-archive*/` | notes from before memory | yes |
| `dispatcher-news.json` | held news, recently shown | held news only |
| `dispatcher-news.json.corrupt-<timestamp>-<attempt>` | damaged held-news state set aside during recovery | yes, for top-level ordinary files with one link |
| `dispatcher-requests.json` | the user's requests from the last week and how each ended | no |
| `dispatcher-agent-cards.json` | when each agent was asked for its card | no (a missing page asks again) |
| `dispatcher-usage.json` | 31 days of usage, conversations and background work | no |
| `dispatcher-upkeep.json` | when upkeep last ran | no |
| `dispatcher-settings.json` (app settings folder) | switch, Behavior, chosen models and what they replaced, personality, setup state | no |

## Federated Dispatchers (#2834)

Each Annex Network computer retains its own Dispatcher controller, grants, memory and work records. Membership derives two directions between hidden controllers; the visible chats are never coordination endpoints. See [Annex Network](annex-network.md), [request and delivery contracts](dispatcher-orchestrator-controls.md#requests-between-controllers), and the [glossary](glossary.md).

| Decision or trigger | Result |
|---|---|
| Two computer members publish their controllers | Automatic two-way controller links. Phones and one-to-one pairings do not create these links. |
| Controller metadata crosses a removal or re-pair | The captured pairing and lifecycle guard rejects it before learning and again at atomic commit. |
| A remote controller asks for work | The receiving controller triages now, check-in, needs-user or decline, under its own local grants. Remote text never approves a permission. |
| A correlated result returns | The origin hidden controller triages the result and continues its parent request. A remote subtask answer does not complete the parent. |
| A computer is offline | Durable delivery waits, with per-item expiry and current authorization checks. Receipts and explicit work outcomes remain separate. |
| A rate or queue resource bound is reached | The excess call is refused with a code and retry-after hint. The link stays active; fresh calls flow when the window or queue permits. Offline links are marked paused. Removal invalidates queued work and replies. |
| An authorized project agent sends news or a file | The sender checks `agent.message` on `remote_dispatcher`; the receiver validates membership, hidden-controller target, readiness and bounds. No local Dispatcher work turn is required. |
| An agent offers a Handoff to a remote Dispatcher | The normal `callTool('offer_handoff')` approval and agreement lifecycle apply, with no automatic acceptance. Its sending agent remains the origin. A source-Dispatcher memory copy grants no participant rights. |
| Another computer raises an approval | Every paired desktop and the origin show the machine-labelled item. Only a human UI answer can settle it, from any desktop or phone UI authorized to answer ordinary grants on the origin while still valid; first answer wins. |

`dispatcher-federation.ts` derives links and binds publications to pairing epochs. `annex-agent-calls.ts` carries durable admission, receipts and retry. `dispatcher-federation-requests.ts` retains triage, reports, causal tracing, resource admission and controller prompts. `dispatcher-presence.ts` exposes one read-only snapshot for desktop, phone and tools. Each computer keeps its own Dispatcher chat; memory is never shared. Lead is retired (#5646); see dispatcher-orchestrator-controls.md.

Causal depth follows runtime-delivered input (#3553). A remote hop adds one to the deepest cause delivered into the caller's turn; selecting a parent labels that ancestry and cannot lower its depth. A linked local request can recover its authenticated remote parent even after its outcome is terminal, until its pairing authorization or seven-day expiry ends. Independent human and idle turns begin at depth zero. Replies retain the original request's depth plus one, and retries/replays reuse their first cause.

Local delegation preserves that ancestry across turns: main records the sender, recipient, task and payload binding before dispatch or a delayed helper start, and restores it with the specific result or resumed task. This metadata is never accepted from MCP arguments or sent over Annex. `dispatcher-federation-local-work.json` stores deduplicated provenance without request text or transitive work IDs. History is capped at 1,000 records and 16 MiB; expired and oldest inactive history is evicted. Current input and direct sender/task bindings are checkpointed separately for resume and result delivery, with each cause retaining its own expiry. If current checkpoints alone exceed disk capacity, their full causation stays in main memory so capacity never rejects a send or lowers its inherited depth. An omitted or different `task_id` recovers no stored result binding; it still inherits all runtime turn input. An identical local resend merges newly delivered deeper input. Request and news history and saved depths remain intact. The retired depth-eight gate no longer refuses work, including through the Annex transport. Long related autonomous exchanges and repeated identical payloads are allowed, like local agent coordination. Depth and root remain provenance, never a content or progress classifier. Incrementing a depth uses checked arithmetic: an unrepresentable next value returns `depth_unrepresentable` before any request, report, triage or news mutation. Exact reply depth and parent checks remain intact. A legacy positive integer depth overflow already on disk is repaired to the maximum safe integer as tracing metadata only, preserving IDs and content; the atomic repair logs one state code. Other malformed records still fail closed.

Resource limits remain twenty crossings per minute per member link and thirty waiting requests. An excess call returns `rate_limited` with `retryAfterMs` until the oldest crossing leaves the one-minute window, or `queue_full` with a 1,000 ms advisory retry-after. Queue capacity must actually become available; the hint does not promise acceptance. Report rate admission is reserved atomically before changing outcome, revision, triage or reply state; a refused report leaves no reply for reconciliation to send. Accepted replies carry a main-only reservation marker and are not counted again when sent. Legacy unmarked replies reserve capacity once before dispatch. Neither response creates a pause, incident notice, timer probe or automatic command retry. Existing admitted requests keep their IDs, first cause and transport backoff. Receiving-side resource refusals are final durable receipts; replays return the same refusal, and the caller explicitly starts new work after pressure clears. Ordinary offline and receiver-readiness retries keep their existing behavior.

Nothing pauses a link now. A pause saved by an older build loads as not paused, with everything else in the file kept. A pause envelope from an older computer is acknowledged and has no effect. Revocation, permissions and the Dispatcher switch are what stop a link.

Terminal remote input waits durably while a tracked turn or recently submitted input is busy. Five minutes of hook inactivity releases readiness, while retaining ancestry for a tool continuation. Pending ancestry is capped at 30 entries, expires with the request, and is replaced by a new prompt delivery. A genuine new prompt replaces the turn's causes; Stop followed by a tool hook preserves them.

`dispatcher-telemetry.ts` records link state transitions, remote triage, delivery/outcome codes and refusals at a limit. Only bounded state codes are recorded, with no raw or hashed identifiers, names, labels, task text, file content or approval text. Tests cover each state and telemetry-off behavior.

The explicit Annex CI shard list includes `e2e/annex-v2/dispatcher-federation.spec.ts`: two real desktops with fake CLIs cover joining, controller requests and correlated reports, offline delivery, fixed-loop limits, removal, direct authorized-agent news/files and normal Handoff agreements. The lead/follower and Ask-first E2E specs cover lead selection, live chat, manual Take back and machine-labelled approvals, using the same token-free MCP kit. These specs run in CI, never against paid models.

Paired phones also receive one-hop, machine-labelled approval rows from the connected desktop's other hosts. Relay ids are opaque and stable per host/request. The relay validates the exact displayed digest, translates only its transport request id, and forwards through the existing authenticated desktop answer path. The origin rechecks its current request, digest, expiry and first answer. Disconnects remove the relayed rows; received relays are never relayed again. Managing a paired device itself is reviewable, including rename, reconnect and remove.

App-owned requests use agentId and projectPath `__app__`. `places.app` places them on an empty host without a registered project or visible Dispatcher; Needs you shows the same local review controls.


**Desktop voice call-start background (#5202, part A).** While the existing renderer `starting`
phase displays Connecting (with Cancel), main sends one ordinary `source: system` message to the
chat Dispatcher with a fresh call id. No provider session is created until the chat writes
`voice_call_context({callId, text})`, or 20 seconds elapse. The chat alone has this tool
(`dispatcherChat`, `agent.message` on self); the controller and ordinary agents cannot call it,
including from stale tool lists. It accepts only the matching pending call, once. Queued delivery is
removed immediately and falls back without waiting. Send failure or the deadline falls back to the
standard instructions; hanging up cancels the wait and creates no session. Timeout and cancellation
also remove this request if it is queued. Late answers are refused, never appended.

The chat chooses active topics, memory topic notes and relevant recent conversation from timestamps,
with identity and hand-down context. Main applies the existing live redaction before an 8,000 UTF-8
byte cap on the quoted JSON string (including escaped controls, without splitting a character), then
quotes the result as labelled untrusted background after the standard instructions. This leaves room
inside the 16k-token provider limit even for worst-case tokenization. The block goes only to
provider creation: no transcript or consent/approval API receives it. The internal writer is
concealed in chat history and preapproved only for the Dispatcher chat; its normal runtime tool
records retain their existing storage rules. The handoff itself writes no context log or file.
Paired-device broker calls and voice samples retain their standard instructions and timing.
