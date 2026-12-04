# Reading settings over MCP

Agents can look up settings with two read-only MCP tools, `list_settings` and `read_settings` (#2653). They are for answering questions like "why did this agent go to sleep after 30 minutes?" without dumping a config file. The rules live in `src/main/services/settings-read-service.ts`, which knows nothing about MCP. The tools only say who is asking.

Nothing here edits a setting. [Project admin and scoped edits](#design-only-project-admin-and-scoped-edits) is a proposal, and none of it is enabled.

## Tools

Both are global tools with no tool group, so every agent with Clubhouse MCP has them from its first tool list. Scope is decided on each call, so a CLI that never re-reads its tool list (`ignoresToolListChanged`) behaves the same, and a Dispatcher that gets turned off drops to its own scope on the next call.

### `list_settings`

Takes no arguments. Returns the sections and keys the caller can read now, as names only:

```json
{"sections":[{"section":"agent.idle","keys":["agent.idle.idle_sleep"]}]}
```

An agent with no saved config, such as a quick agent, sees no `agent.*`. An agent outside a registered project sees no `project.*`. Only the Dispatcher sees `app.system`.

### `read_settings`

| Argument | Meaning |
| --- | --- |
| `select` | Required. 1 to 40 sections or keys from `list_settings`. There is no read-everything form. |
| `agent_ids` | The agents to read for `agent.*` entries, up to 100. Defaults to the caller. |
| `project` | The project for `project.*` entries, by name, path or id. Defaults to the caller's own. For the Dispatcher it also limits where `agent_ids` are looked up, and it has no default. |
| `all_agents` | Every agent in `project`, leaving out disposed ones. Needs `project`. |
| `all_projects` | Every registered project. |
| `limit` | Targets per page, 1 to 25. Default 10. |
| `cursor` | `next_cursor` from the last page. |
| `detail` | Adds `stored` to each value, and `name` and `project_id` to each agent. |

```json
{"targets":[{"target":"agent","id":"durable_1","settings":{"agent.idle.idle_sleep":{"effective":30,"source":"app"}}}],"total":1}
```

Targets come in the order app, projects, agents.

## Limits

- A page holds at most 25 targets and 8,000 characters of JSON, whichever comes first.
- A page that stops early returns `next_cursor`, and targets past the stopping point aren't read.
- A single target too big for a page comes back with `truncated: true` and the keys it left out in `omitted`. Ask for those by key. The cursor moves past that target, so the omitted keys only come back if you ask.
- The cursor is an offset into the current target list. A project or agent added or removed between pages can shift it.
- The Dispatcher gets a per-target `error` of `not_found` or `unreadable` rather than losing the whole page.

## Who can read what

| Caller | Agents | Projects | App |
| --- | --- | --- | --- |
| An agent, helpers included | Itself | Its own | `app.defaults` |
| The running Dispatcher | Any | Any registered | `app.defaults`, `app.system` |

- A helper is an ordinary agent. It can't read its parent or its siblings, and an orchestrator can't read its helpers. See the design section for that.
- Refusals don't reveal what exists. Any other agent id gets the same fixed message, before any lookup, whether or not the agent is real. The same goes for projects.
- A Dispatcher-only key reads as `Unknown setting` to everyone else, the same as a key that doesn't exist.
- The Dispatcher's own folder isn't a registered project, so it has no `project.*` of its own. Its `agent.orchestration` keys come back in `not_applicable`, because they are locked.

## The allowlist

Only the keys below ever come out. Each is read by name from its source, never by spreading a config object, so a new setting doesn't appear until someone adds it here and to the catalog. A test pins this exact list, and another fails if a key looks sensitive.

| Section | Keys |
| --- | --- |
| `agent.identity` | `name`, `color`, `emoji`, `has_image` |
| `agent.cli` | `provider`, `model`, `runtime`, `context_window`, `effort` |
| `agent.access` | `access`, `permission_mode` |
| `agent.mcp` | `mcp_ids` (ids) |
| `agent.idle` | `idle_sleep` |
| `agent.orchestration` | `orchestrate`, `helper_access`, `helper_approvals`, `max_helpers`, `cross_project_helpers`, `connect_to_dispatcher`, `auto_helpers` |
| `project.identity` | `name`, `display_name`, `color`, `emoji`, `has_image` |
| `project.defaults` | `provider`, `source_control_provider`, `default_mcps` |
| `project.modes` | `permission_mode` |
| `app.defaults` | `idle_timeout_minutes`, `chat_enabled`, `provider_runtime`, `permission_mode`, `default_access`, `global_helper_cap`, `enabled_providers` |
| `app.system` | `dispatcher_enabled`, `experimental_chat`, `experimental_copilot_sdk`, `annex_server_enabled`, `annex_client_enabled`, `annex_network_enabled`, `annex_loopback_only`, `annex_discovery_enabled` |

`app.defaults` is open to every agent because those values feed its own effective settings.

### Older key names

Five keys were renamed in #2775, so the names say provider for the CLI an agent runs on, and say helper for what an agent's helpers get. The older names are kept aliases. They still read, with the same value, under the name you asked for. `list_settings` and a whole-section select show only the new names.

| New key | Kept alias |
| --- | --- |
| `agent.cli.provider` | `agent.cli.orchestrator` |
| `agent.orchestration.helper_access` | `agent.orchestration.access` |
| `agent.orchestration.helper_approvals` | `agent.orchestration.control` |
| `project.defaults.provider` | `project.defaults.orchestrator` |
| `app.defaults.enabled_providers` | `app.defaults.enabled_orchestrators` |

- `agent.orchestration.helper_access` is the access level the agent's helpers get. The agent's own access is `agent.access.access`.
- `agent.orchestration.helper_approvals` is how much the user is asked about the agent's helpers.
- Only the read names changed. The saved files keep their own fields (`orchestrator`, `orchestration.access`, `orchestration.control`, `enabled`).
- A computer running an older Clubhouse knows only the older names. Its `list_settings` shows the names it knows.
- `agent.orchestration.auto_helpers` keeps its name for now.

### Deliberately left out

- **Secrets and raw config:** `agents.json` and `settings.json` as a whole, `mcpJson`, `mcpConfigs`, launch wrappers, `commandPrefix`, the old `profiles.json`, Annex pairing, TLS and device data, the CLI token, nonces, and the whole telemetry settings file.
- **Free text that can hold a credential:** build, test and lint commands, project instructions and permissions.
- **Session and work data:** session ids and history, `pendingTask`, handoff notes.
- **Editor, Goobers and security settings.** Nothing an agent needs to explain its own behavior. The security store only holds the retired `allowLocalFileWebviews` key, which nothing reads (#3869).

### Removed keys

These keys always read the same value, so they were removed (#3958). Asking for one, or for the `agent.persona` section, gets the same `Unknown setting` refusal as any other name. Old saved values stay on disk, and only the switch to managed reads them.

| Removed | Why |
| --- | --- |
| `agent.persona.persona`, `agent.persona.mission`, `project.defaults.persona`, `project.defaults.mission` | Personas and Clubhouse Mode's missions were retired (#2901). |
| `agent.mcp.clubhouse_mode`, `project.modes.clubhouse_mode`, `app.defaults.clubhouse_mode_enabled` | Clubhouse Mode was retired (#2901). |
| `agent.mcp.clubhouse_mcp`, `agent.mcp.clubhouse_bridge`, `project.modes.mcp`, `app.defaults.mcp_enabled` | The Clubhouse MCP always runs, and no setting turns it off (managed-agents D69). |
| `agent.access.free_agent_mode`, `project.defaults.free_agent_mode` | Access replaced Free Agent Mode (#2761, #3245). Read `agent.access.access`. |
| `project.defaults.profile_id` | Provider profiles were removed (#2749). |
| `app.system.experimental_copilot_legacy_acp` | The legacy ACP driver was removed (#2868). |

A computer running an older Clubhouse still lists these keys, and a read there answers for that computer.

## Values and sources

Each value has `effective` and `source`, and `stored` with `detail`.

- `effective` comes from the resolvers the app itself uses: `buildAgentSettings`, `resolveOrchestrationPolicies` and so on. For an awake agent it's what the agent runs with now, and for a sleeping one it's what the next start uses.
- `stored` is what is saved at the level the key belongs to, or `null`.
- `applies: false` marks a setting with no effect on this target. Only chat agents idle-sleep, so `idle_sleep` on a terminal agent has it.
- `reason` is there when a value is derived off, and `stored` is what comes back when that clears. See [Derived off](#derived-off).

| `source` | Meaning |
| --- | --- |
| `agent` | Set on the agent. |
| `project` | From the project's `.clubhouse/settings.json`, or its entry in an app-wide project override. |
| `app` | The key is present in the app's settings file. |
| `default` | Nothing is saved, so a built-in value or a fixed rule decides. |
| `uncertain` | The app's settings file exists but can't be read or parsed, so nothing proves whether the value is saved. |

### What the sources can't tell you

- **`app` means saved, not chosen.** Presence in the file is what's checked, never the value, because the stores merge defaults in. The stores also save the whole object, so changing one setting on a page can save its neighbors at their default values, and those then read `app`.
- **A save still queued** shows on the next read. The file is checked, while `effective` comes from the store's memory.
- **`uncertain` still has an `effective`.** It's what the app is using: its in-memory value, or the default if it never loaded the file.
- **`chat_enabled` and `experimental_chat`** are on when nothing is saved: `stored: null`, `effective: true`, `source: default`. A saved `false` reads `effective: false`, `source: app`, in every build. While `experimental-settings.json` can't be read they read `effective: false`, `source: uncertain`, since a saved `false` may be in it.
- **A preview-only experimental flag in a stable build** keeps `stored` and `source: app` when it's saved, and its `effective` is `false`. The flag is still in the file and comes back with Preview, but the build doesn't honour it. Compare `stored` with `detail` on.
- **`experimental_copilot_sdk` is a retired control**, not a temporarily gated flag: its `effective` is always `false`, while raw `stored` and `source` remain available for provenance. Copilot SDK itself is standard.
- **Fixed rules read `default`.** A helper is never connected to the Dispatcher, whatever is saved. Compare `stored` with `detail` on.
- **A sleeping helper's `access`** is its saved level, before its orchestrator's ceiling applies at the next start. Awake, it's what the helper runs with.
- **`agent.cli.model`** reads `default` when the CLI picks. No CLI is asked which model that means, since that can spawn a process.
- **A saved Free Agent permission mode has no agent level**, so `agent.access.permission_mode` has a `stored` of `null`. See `project.modes` and `app.defaults` for the saved values.
- **Access (#2761).** `agent.access.access` is the agent's Access level: `plan`, `ask`, `auto_edit`, `auto` or `full_access`. `stored` is the saved `access`, or `null` for an agent saved before #2761. `effective` is the level an awake agent's session started at, or for a sleeping one the level its next start uses, which for an older agent comes from its legacy `freeAgentMode` and the old permission mode. `source` is `agent` when either `access` or `freeAgentMode` is saved. `app.defaults.default_access` is the app's Default access for new agents, `ask` when nothing is saved. `permission_mode` stays as a legacy key, derived from the level, and nothing edits the old permission mode any more.

### Derived off

Turning something off never rewrites what depends on it. The dependent value reads `effective: false` with a `reason`, and `source` is the level that decided, so it names what to change, not where the kept value lives. `stored` still shows the kept value.

| Key | `reason` | Means |
| --- | --- | --- |
| `connect_to_dispatcher` | `dispatcher_off` | The Dispatcher is off. |
| `dispatcher_enabled` | `switch_off` | Its switch is saved off. |
| `dispatcher_enabled` | `classic_layout` | Nothing is saved and this session runs the classic layout. `source` is `default`. A saved `true` stays on there. |
| `dispatcher_enabled` | `experimental_off` | Nothing is saved on its switch, and `experimental-settings.json` has `dispatcher: false` from before the flag was removed. |

`dispatcher_enabled` with nothing saved reads `source: default`, `effective: true` in the new layout. The `mcp_off` and `helper_report_only` reasons are gone with the MCP switches.

`effective` says what the settings give. A running agent keeps the connection it started with, so some of its tools outlast a change.

## The call gate

The Clubhouse MCP always runs, so no setting closes it. `clubhouse-mcp/mcp-call-gate.ts` still answers at the entry of `callTool` and `getScopedToolList`, before anything else, by who the caller is: the Dispatcher, a quick agent, a durable agent and a helper are open. A caller it doesn't know, such as an agent whose settings couldn't be read at its start, gets an empty list and every call refused with `caller_unknown`, until a read succeeds and the CLI is told to re-list.

**Not gated:** inbound messages, and the `clubhouse` CLI endpoint, which isn't an MCP tool: it changes a project's or agent's appearance and has no route to orchestration or other agents.


## Reads change nothing

A read doesn't write, wake an agent, touch a tool gate or trigger a broadcast or refresh. Several existing reads aren't safe for this, so the service avoids them:

| Avoided | Why | Used instead |
| --- | --- | --- |
| `getDurableConfig`, `listDurable` | First load of a project can write `agents.json`, reassign copied ids, start a watcher and settle interrupted creations. | `peekDurableConfigs` |
| `projectStore.list` | Can migrate the store, quarantine a corrupt file and restore the backup, and creates the base folder. | `peekProjects` |
| `getOrchestrationPolicy` | Can close the tool gate. | `resolveOrchestrationPolicies` |
| `getModelOptions`, `checkAvailability` | Can spawn a CLI. | Not called |

`peekDurableConfigs` returns what's loaded, or parses the file and keeps nothing. So a project not loaded yet shows its records as they are on disk, before any repairs: a copied id still shows under its old value until the project loads. If two projects hold the same agent id, the Dispatcher gets the first match, starting with the project the agent runs in. Pass `project` to choose.

Settings stores still load a file into memory on first `get`, and `isPreviewEligible` logs at debug level. Neither changes anything on disk.

## Tool definitions

Every agent carries these definitions in its tool list, so they stay short: a test caps both together at 1,200 characters. Output is compact JSON for the same reason.

## Superseded: project admin and scoped edits

**Superseded by Clubhouse permissions (#2921).** What an agent may read or change through Clubhouse, on itself, its helpers, other agents, projects or the app, is now a grant: an action on a target, Off, Ask first or Allow, set per agent on its Clubhouse permissions page and checked on every call. There is no separate project admin, and "app-level settings stay out of scope even for an admin" no longer holds as written: an app settings write is the `settings.app.write` grant, which no agent holds by default (the Dispatcher's is Ask first). The same goes for project defaults (`project.configure`) and for adding or opening a project (`project.add`, #3050): no agent holds either by default, and the Dispatcher's are Ask first. Reading a project's settings is `project.read`, which every agent holds on its own project and the Dispatcher on every project. The proposal below is kept for its reasoning about which settings should stay with the user.

### Project admin

A named capability on a project, modeled on group project admins (`src/shared/group-project-admin.ts`): a list of agent ids in the project's settings.

- **Who gets it:** only by an explicit user action. It could become a default for orchestrators, as with group projects, but that default should be a separate decision, and a project should be able to turn it off.
- **Read scope:** the project's agents, and an orchestrator's own helpers in any project. That second part is the read that's deliberately missing today.
- **Limits:** it never reaches another project's other agents, `app.system`, or anything left out of the allowlist above. Secrets stay out for admins too.
- **Not inherited:** a helper never gets its parent's admin capability, the same way `connectToDispatcher` is always false on a helper.
- **Gate:** checked on each call inside the service, not by listing a tool. A CLI that keeps its first tool list must not keep authority that was taken away.

### Scoped edits

A separate tool, such as `update_settings`, and a separate allowlist.

- **Editable is not readable.** Each key opts in to editing on its own. The first candidates would be low-risk: `idle_sleep`, `color`, `emoji`. Never by default: `free_agent_mode`, `permission_mode`, `clubhouse_mcp`, `orchestrate`, `access`, `cross_project_helpers` and `connect_to_dispatcher`, since those raise an agent's own authority. They should keep needing the user.
- **Scope:** explicit target on every call, with no default target, so an agent can't change the wrong thing by leaving an argument out.
- **Same rules as the app:** go through the services the Settings page and `agent.update` use (`updateDurableConfig`, `setOrchestrationPolicy`), so locks like "sleep the agent first" and "settle its helpers first" still apply.
- **Stale writes:** take the `stored` value the caller read as a precondition, and refuse if it has changed.
- **Audit:** log each change with who asked, the target, the key, and old and new values, and show it to the user in the app, not only in a log file. Refusals should be logged too.
- **Permission boundary:** the user's own settings stay above any agent. (Superseded: see the note at the top of this section.)


## One agent on another computer (#3656)

`list_settings({agent: "agentId@machine"})` lists that target's readable key names.
A local `agent` argument may name only the caller; another local target is refused.
`read_settings({agent_ids: ["agentId@machine"], select: ["agent.cli.model"]})` reads one
remote target; `detail`, `limit` and `cursor` retain their existing meaning.
Remote calls reject mixed/bulk targets, project selectors and write arguments.
They use the same authenticated computer-member read transport as
`read_agent_config`, without entering the durable input-delivery ledger.

The sender checks its grants. Only a paired member's authenticated federated
Dispatcher may read another agent's settings remotely, matching the local rule
that an ordinary agent reads only itself. An ordinary connected remote agent is
refused. The receiving host independently checks its own
`agent.read` permission, connection (or authenticated federated Dispatcher),
per-tool switches and current membership, and rechecks authorization before
returning bytes. Phones, pending members and non-members are refused. The host
uses the existing settings allowlist/redaction and the selected agent's own
read scope; a remote Dispatcher never receives the host's unrestricted local
Dispatcher scope. No settings write is exposed.

## Opt-in versioned generic discovery (#4142, slice 1)

Ordinary `list_settings` calls retain the existing names-only JSON response. Add `schema_version: 1` to request a typed, bounded description of that same caller-visible generic read catalog:

```json
{"schema_version":1}
```

The response adds `schema_version: 1`, `coverage: "generic-read-catalog"`, visible compatibility `aliases`, and `operations`. The sections and keys are identical to ordinary listing for the same caller. `operations.read` identifies `read_settings` and selection by listed sections or keys. `preview` and `write` explicitly say `not-provided-by-generic-settings`; `specialized` says `not-classified`. This describes the generic catalog only. It does not assert that a setting lacks specialized tools, nor that every Settings UI control has capability coverage. The separate versioned inventory records that remaining classification work.

Discovery returns no setting values, target identities, source paths, provider facts or approval tokens. Quick agents and agents outside registered projects get the same narrowed sections as ordinary listing. Aliases appear only when their canonical key appears. Dispatcher-only sections remain hidden from ordinary callers. Limits are 32 sections, 128 canonical keys, 128 aliases, 200 characters per identifier and 8,000 serialized characters. The service refuses a result outside the version-1 bounds rather than silently omitting capabilities.

For a remote target, use `list_settings({agent: "agentId@machine", schema_version: 1})`. The existing transport sends the requested version to the receiving host. Its existing agent-read grant and single-target scope apply; local and remote use the same discovery service. An unsupported version, old host refusal, malformed response or legacy unversioned success remains an error. There is no local fallback and no automatic downgrade. Omit `schema_version` explicitly if names-only legacy discovery is desired.

This first slice establishes version negotiation and truthful generic-operation coverage. Per-key types, defaults, lifecycle/provenance distinctions, specialized capability joins and approved scoped mutations remain separate work. No grants, approval scope or write capability changes are included. Static/unit evidence does not establish live desktop, phone, paired-host or provider acceptance.

## Opt-in versioned read semantics (#4142, slice 2)

`read_settings` accepts `schema_version: 1` locally and on the existing single-agent receiving-host path. Omit it to retain the ordinary response. The versioned result adds `schema_version: 1` and a `semantics` annotation to each returned setting; existing `effective`, `source`, optional `stored` and applicability/reason fields remain.

This slice classifies only `agent.cli.provider`, `agent.cli.model` (and their aliases), and `agent.cli.runtime`:

- Provider and model are `configured-choice`, not a claim about the provider/model currently serving a session. A model value of `default` has `resolution: provider-default-unresolved`.
- Runtime is `next-start-resolution` without a registration, or `recorded-registration` when a consistent registration supports the returned runtime. A registration, including one still starting, is not proof that its provider is running. Changed/inconsistent records are `uncertain`; missing runtime evidence is `unavailable`.
- Existing `source: uncertain` and `applies: false` take precedence as `uncertain` and `inapplicable`. Other keys remain `unclassified` in this read-semantics contract. This does not change whether those keys are readable.

The existing `source` field retains its resolver-origin meaning; `recorded-registration` does not claim the current saved choice caused that registration. These existing-key annotations say `provider_facts: not-reported`. No provider probe or enforcement inference is made. Per-key apply timing beyond these distinctions, running/provider model facts and Access/sandbox reporting remain separate work. Five-level Access behavior continues to be owned by #4141; provider-effective policy remains #3885.

Scope, grants, aliases, unknown-key refusals, pagination and detail-only stored values are preserved. Versioned pages include annotations and their envelope within the 8,000-character bound; truncation removes a setting and its annotation together. Remote negotiation must return exactly one expected text block with a valid versioned envelope. Unknown/legacy/malformed/multi-block success is refused, with no downgrade or local fallback; host error responses remain errors. No mutation or approval-scope changes are introduced.

## Passive idle-policy reads (#4142, slice 3)

Version-1 reads additionally classify only `app.defaults.idle_timeout_minutes` and `agent.idle.idle_sleep`. Known policy values use the existing `configured-choice` annotation; they describe resolved idle policy, not an observed timer, current activity or a guarantee that a running session has applied it. Ordinary reads and runtime idle behavior are unchanged.

Missing or empty host settings establish the declared 30-minute default. An explicit saved default remains `source: app`; zero is a known Never policy, and finite nonnegative custom host values remain valid. Agent `inherit` or an absent override follows that host evidence. A valid positive numeric override uses the existing canonical rounding, and `never` resolves to zero independently of unreadable host settings.

Unreadable host evidence returns `effective: null`, `source: uncertain`, and an `uncertain` annotation. A malformed selected value or invalid agent override returns `effective: null` with `unavailable` semantics instead of silently inheriting or promoting a fallback. Invalid structured/string payloads are not echoed as stored values. Stored values remain detail-only. Terminal inapplicability takes precedence in the annotation and retains `applies: false`. If relevant inherited host evidence changes across the setup awaits, the agent result is explicitly uncertain rather than assembled from two policies.

The selected-field helper uses bounded passive primary or established host-cache evidence, never ordinary store loading, migrations, recovery copies, temp cleanup, callbacks or timer listeners. `mobile-agents.ts` accepts an optional captured passive idle input for the generic versioned reader so building its view does not trigger the ordinary idle getter. Its ordinary UI and runtime callers retain their existing getter path. The reader projects unavailable idle output separately; its internal unresolved input is never exported as a known policy.

No wire keys, generic read allowlist entries, grants, confirmation scope or write operations were added. Host and local reads use the same projection. Static/unit evidence covers this path; live desktop, phone, paired-host and timer acceptance remains deferred.

## Passive project source-control choice (#4142, slice 4)

Version-1 reads additionally classify the existing `project.defaults.source_control_provider` key. A valid project `github` or `azure-devops` choice returns that configured enum with `source: project`. A genuinely absent choice returns configured `null` with `source: default`: this means the project's **Use app setting** choice, not a resolved app setting, wildcard expansion, repository host or provider fact. App/legacy source-control values are not added to this read surface.

The canonical project service supplies a bounded selected-field projection from `.clubhouse/settings.json`. It reads at most 256 KiB plus an overflow byte, rejects non-file/changed/replaced evidence, and validates only the selected field. Missing primary with no backup establishes an absent choice. A malformed/unreadable/oversized primary, or a missing primary with a backup, yields null with existing unavailable/uncertain semantics. It never recovers state or reads backup contents, and it never echoes an invalid enum, private siblings or raw settings. Stored values remain detail-only.

A versioned request selecting only this key skips the permissive project-default/MCP readers entirely. Mixed selections retain their existing readers for other keys while this key still uses the passive projection. Ordinary reads retain their existing values and response path. Scopes, aliases, pagination, bounds, receiving-host authority, wire fields/kinds and the generic allowlist are unchanged. No write or confirmation behavior changes. Static/unit evidence is separate from live desktop/phone/paired-host and source-control acceptance.

## Passive configured MCP IDs (#4142, slice 5)

Version-1 reads additionally classify the existing `project.defaults.default_mcps` and `agent.mcp.mcp_ids` keys. They describe configured IDs/legacy wrapper selection only, not MCP server configuration, catalog membership, loaded/enabled/running servers, managed/template composition, or provider facts. No installed catalog or private plugin enumeration is performed.

Absent project defaults establish an empty effective list with `source: default` and no stored value. Explicit saved empty/nonempty lists retain `source: project`. An absent agent override inherits that projection, while an explicit empty or nonempty agent list is its own choice and remains valid independently of unavailable project defaults. Invalid selected lists are null/unavailable rather than trimmed, clamped or silently inherited. Unreadable, oversized, replaced or backup-only evidence is null/uncertain. Stored values remain detail-only; invalid objects are not echoed.

List validation uses the existing strict project contract: at most 1,000 nonempty strings, each at most 1,024 characters. This does not verify that an ID exists or a server is active. The shared private project reader retains the 256 KiB source limit, stat witness, supported-platform no-follow, no backup-content reads and no recovery/write/cache behavior. The source-control projection remains independent of unrelated MCP fields. MCP-only requests bypass permissive project readers and the agent view; mixed requests project these keys passively while retaining other readers. Large values and annotations are omitted together under the existing 8k page bound, with no partial-list claim.

Ordinary read bytes, wire fields/kinds, key allowlist, scopes, receiving-host authority and approval/mutation behavior are unchanged. No args, environment, URLs, credentials, raw configs or paths are added to output. Static/unit evidence does not establish live desktop/phone/paired-host or MCP activation acceptance.

## Passive global helper-cap projection (#4142, slice 6)

Version-1 reads additionally classify the existing `app.defaults.global_helper_cap` key using passive evidence owned by the orchestration service. A missing/empty primary establishes the declared default of 20; saved integer values from 1 through 100 remain configured app choices, including an explicit saved default. Invalid selected values are null/unavailable instead of a verified fallback; unreadable or oversized evidence is null/uncertain. Invalid objects/strings and private presets are not echoed. Stored values remain detail-only.

During any pending orchestration save the projection withholds both stored and effective evidence as null/uncertain, rather than promoting an attempted cache value or claiming a durable result. The existing admission/published-policy getters and conservative pending restrictions remain unchanged. After a completed or failed save, the projection observes the resulting verified evidence. A private receipt rechecks the selected projection at final assembly; changed/non-current evidence becomes null/uncertain, with no receipt or failure detail added to the wire.

This describes a configured cap, not current helper counts, available capacity or an admission guarantee. It never initializes the ordinary settings store, migrates, recovers, sweeps temp files, enumerates presets, runs settings load/save callbacks, wakes agents or probes providers. Ordinary reads, the key allowlist, wire fields/kinds, scopes, receiving-host authority and write/approval behavior are unchanged. Static/unit evidence is distinct from live desktop/phone/paired-host/helper-admission acceptance.

## Passive Chat gate projection (#4142, slice 7)

Version-1 reads additionally classify the existing `app.defaults.chat_enabled` and Dispatcher-only `app.system.experimental_chat` keys as the same configured graduated Chat gate. Missing means the declared default `true`; explicit saved booleans retain app provenance. This is configured policy, not evidence of a running Chat session, a provider driver, or restart/activation success.

The canonical experimental-settings service supplies bounded passive evidence without store initialization, migration, recovery, temp sweeping or unrelated flag export. Invalid selected values are null/unavailable; unreadable, pending-save or changed evidence is null/uncertain. Stored booleans remain detail-only, and private final-assembly receipts never enter the wire. Ordinary reads, both existing scopes, key allowlist, receiving-host authority and all write/approval behavior are unchanged. Desktop/phone/paired-host/runtime acceptance remains deferred beyond static/unit evidence.


## Passive agent Context and Effort (#4142)

`agent.cli.context_window` and `agent.cli.effort` are readable locally and through
the existing receiving-host route, in both ordinary and version-1 reads. Each
returns an `effective` object with two separate parts:

- `next_start`: `value` is the saved override with state `configured-choice`, or
  null with state `provider-default-unresolved`. An unset choice inherits the
  CLI's own default; there is no project/app Context or Effort default to invent.
  The outer `source` is `agent` or `default` for this configured choice, and
  `stored` remains detail-only. This is a next-start preference, not a claim that
  the current session uses it, or that its model offers the choice.
- `running`: `not-running` means no runtime or registration was observed;
  `unavailable` means no usable current-session fact was recorded. A stale or
  mismatched report is `uncertain`. A registration alone never proves provider
  activation. Only bounded display evidence matching the agent, registration,
  provider, current session, native session and run may contribute facts.

Context additionally returns `running.requested` (the tier value sent on a
successful SDK create/resume, plus its operation), `reported_tokens` (a numeric
provider limit or context size, separately), and `activation`. A request alone is
`recorded-request`, not a numeric provider report. The existing #4330
`contextRequestState` semantics supply `waiting` when the saved choice differs
from the matching request; a changed model or missing evidence stays
`not confirmed`. No passive tier mapping is available on this path, so a numeric
limit never establishes named-tier activation. This read neither guesses a tier
from token counts nor queries a catalog to confirm it.

Effort's current-session fact has `state: provider-reported`, `value` and
`is_default` when available. A reported default marker is separate from the
unresolved inherited next-start default, and the reported value may differ from
the saved override. Offered effort levels remain the existing
`list_models` per-model `efforts` capability. `read_settings` does not call that
tool, query a provider, read its configuration or add another effort resolver.

Version-1 annotations retain `kind: configured-choice` for these combined
projections. Only these two keys may additionally say `provider_facts: reported`
when an actual numeric Context or Effort fact is included. Existing keys retain
`not-reported`; this does not claim enforcement. Malformed selected values are
null/unavailable without echoing them, and changed or unreadable target evidence
is null/uncertain. Session identifiers, catalog contents and unrelated report
fields are not exported. Existing scopes, grants, detail handling and page limits
remain unchanged.

The selected-key path bypasses the mobile Settings builder. Mixed and whole
section reads supply the builder's passive Context option so they cannot reach
`contextWindowOptionsFor` either. Tests deny Context/model queries, snapshot host
files, and cover local/receiving-host parity, defaults, saved overrides, running
reports, create/resume requests and identity drift. No write, preview, mutation,
approval, creation or template path is added. Live provider/device acceptance
remains deferred.
