# Settings capability inventory (version 1 foundation)

Part of #4140. This is static repository evidence, not a discovery API or an authority grant. It does not read saved settings, import services, start Electron/providers, inspect private plugins, or probe the network.

`src/shared/settings-capability-inventory.ts` is the versioned inventory. Its evidence is verified by `src/main/services/settings-capability-inventory.test.ts`.

## Coverage and limits

The foundation records all 44 generic settings keys, their reader expressions, the five retained aliases, both registered generic tool schemas, the seven SettingsDefinition domains, and bounded plugin/managed-asset generator contracts. The full pinned catalog source covers resolver helpers and retirement decisions as well as individual expressions. Definition types, defaults and ranges remain owned by their source definitions; this inventory does not duplicate default values or infer support from a default.

The 41 app/project/agent page families reuse the current locations in `AccessoryPanel.tsx` and `agentSettingsPages.ts`. This is the current UI map underlying #2750/#3925, not an implementation of proposed regrouping. The 164 Settings UI, managed UI, navigation and built-in manifest source files are pinned for review. The review roots include `src/renderer/features/agents/settings`, the pages and save hooks of local agent settings (#4352). New files within the declared review roots and new built-in manifests fail the test; changes to pinned files also require review. These deliberately conservative pins catch changes to controls and generators, but are not a semantic proof of per-control completeness.

**This does not complete #4140.** Page families are explicitly `pending-field-review` until a `fieldReviews` entry classifies their controls (see below). Definition families and dynamic generators have pending capability joins. The inventory's `deferred` list records remaining work: per-control persisted ownership; types/defaults/inheritance; specialized read/preview/write/create/template/local/remote support; grant/action, scope and human confirmation; canonical service, audit, readback, broadcasts and concurrency. Stores outside SettingsDefinition and renderer-local preference storage still need field-level classification. A pending entry is neither an exclusion nor a statement that a capability is unsupported. Audit participation alone is not capability completeness.

Only the existing generic read contract is classified as supported. The source pins detect unexpected schema/authority/service drift, including alias removal. They require human review; passing hashes are not proof of live routing or approval behavior. Live desktop, phone, paired-host, provider and platform acceptance remains separate and deferred.

## Adding or changing Settings

1. Reuse the current page/location map; assign a stable control ID and canonical persisted owner/backing field. For generated controls, name the authoritative declaration/generator instead of freezing live options.
2. Record type/range/default/inheritance and stored/effective provenance, applicability and lifecycle timing. Cite exact repository source symbols and evidence tests.
3. Classify each support dimension separately. A generic read key does not establish specialized write support. Name the existing schema, grant/action/target, human confirmation class, canonical service, audit/readback/broadcast path and revision semantics for supported mutations. Explain intentional exclusions, human-only ownership and non-setting controls explicitly. Do not create a capability to make the inventory look complete.
4. For renames/removals, record the alias, migration, retirement or version disposition. Preserve #2775 aliases and #3958 retirement decisions. Change the inventory version when its format/meaning changes; do not remove old evidence silently.
5. Update only reviewed source pins after inspecting the actual diff. SHA-256 pins use UTF-8 source text with CRLF normalized to LF (`text.replace(/\r\n/g, '\n')`) before hashing. Generic reader pins use the TypeScript AST field expression text (`getText`) with the same normalization. This keeps source and per-key pins identical across Windows and Unix checkouts while retaining all other content changes. There is intentionally no blanket Settings snapshot updater: accepting changed evidence is a review decision. Pending field reviews must remain visible until their joins are supplied.
6. Run the focused inventory tests, typecheck and lint under the wave's resource rules. Include device/runtime acceptance separately where required.

## Remote parity debt ratchet

The independent remote parity ratchet remains in `src/shared/remote-parity-inventory.test.ts`. `remote-parity-unclassified-baseline.json` contains the remaining permitted legacy-unclassified IDs. Its length is the count ceiling. Tests accept reductions immediately and reject new unclassified IDs, including swaps that keep the total flat and regressions of IDs removed from the baseline.

After a reviewed backfill, run:

```sh
node scripts/update-remote-parity-baseline.cjs
```

The updater statically parses the current inventory and rewrites the baseline downward. It refuses any new unclassified ID or malformed/unknown source shape. Commit the reduced baseline with the backfill so removed debt cannot return. A count decrease without a baseline update passes (to keep parallel batches mergeable), but only a committed baseline reduction locks in the lower ceiling. The updater never edits `remote-parity-inventory.ts` or reclassifies a channel.

When rebasing, regenerate the baseline from the rebased inventory. Do not restore older unclassified IDs to resolve a conflict. The baseline is reviewable debt, not runtime remote parity acceptance.

## HTML preview remote-content choices (#3634)

`External editor → HTML previews` (`HtmlPreviewPermissions`) lists and revokes human-remembered file/project network choices from `html-preview-settings.json` (`version: 1`, at most 256 choices). Per-view consent is the default and is never saved. File and project identities are derived in main and hashed with their local/paired-host scope; UI readback exposes only an opaque choice ID, scope, display label and timestamp. `html-preview:allow-remote` is the explicit app-window human action that may remember a choice; `html-preview:revoke` removes it and immediately disables affected live guests. These channels are not agent/tool or remote-host mutation authority. A desktop viewing Annex content uses the same local viewer controls; phone implements its own platform mapping. The canonical service is `html-preview-permissions.ts`, with serialized settings-store writes, static `auditChanged('app', 'html_preview')` records and passive, fail-closed readback. External edits and unreadable settings must never imply a new grant. Runtime/device acceptance is separate from this source inventory.


## Context and Effort generic reads (#4142)

The generic catalog now includes `agent.cli.context_window` and `agent.cli.effort`.
Their entries pin the selected-field projections and document next-start saved
choice versus unresolved CLI default separately from passive current-session
facts. Context reuses `contextRequestState`; no cache accessor or tier resolver is
added, so numeric provider facts cannot confirm activation. Effort choices remain
owned by `list_models` per-model `efforts`. The catalog service, MCP schema, mobile
builder's passive Context branch and versioned read validator have reviewed source
pins, along with the reused Context and bounded display-evidence contracts.

This classifies read support only. It establishes no new write, preview, creation,
template, grant or approval capability. Runtime/device acceptance remains separate.

## Dispatcher quota and usage read (#4344)

`app.usage.provider-summary` classifies only the `read_provider_usage` read path.
It joins the Dispatcher/Dispatcher chat groups and existing `settings.app.read`
app grant to the bounded `ProviderUsageReport` projection and the Usage summary's
normal quota cache/backoff reader. Weekly all-model and reported model limits
remain separate from numeric local logged usage. Unknown states and timestamps
retain their provenance, including a closed, four-category incomplete-window
indication that does not infer why a previously reported window is unusable. The contract pins the DTO, tool, registry and reused
services. It creates no generic settings key, write, remote-host access, polling,
credential reader or routing behavior. Live provider acceptance and independent
credentials-adjacent review remain separate.

## Field-level reviews

A page family leaves `pending-field-review` only with a `fieldReviews` entry and
a `field-reviewed` disposition. The test keeps an explicit list of reviewed
surfaces, so a review cannot be added or dropped silently. For each review it
collects the static `label` and `aria-label` values in the named component and
requires them to match the classified rows exactly. A new, renamed or removed
control fails the test. Labels that are JSX elements are covered by the pinned
source hash instead. Every row states each support dimension (read, write,
preview, create, template, local, remote and agent). Generic keys must exist in
the catalog, and the cited evidence tests must exist.

### Agents & CLIs, app scope (`app.orchestrators`)

The review covers the controls in `AppAgentSettings`:

- Default access
- Default quick agent mode
- Sleep idle chat agents after
- Chat view
- Rich chat content
- The per-CLI enable toggle, View and Hook server rows
- CLI availability, which is a non-persisted status

`app.orchestrators.source-control-provider` (the app-wide Source control provider row) was retired in #4747: the UI row and its unused `source_control` settings channels were removed, while the store, the startup copy and the resolution order are unchanged.

`app.orchestrators.prompt-for-session-name` (the sleep-time session name prompt and its Settings rows) was retired in #4747: the sleep-time prompt dialog, trigger, renderer store and app/project/remote Settings rows were removed, while the persisted `session-settings.json` store, IPC channels and Annex paired-host routes remain for backward compatibility with older peers.

Each row names its persisted file and field, default, inheritance, lifecycle,
local write channel, audit key and revision behavior. Its remote reads are the
existing private `/api/v1/app/agent-defaults` snapshot and the `/api/v1/app/settings`
catalog. Only the Chat view and Rich chat content rows already had a revisioned
paired-host write, and that write is unchanged. No MCP tool writes any of these
fields. Agents can read only the five fields that have generic keys. The other
fields are recorded as not agent-readable. Whether to add more is an open
maintainer question.

The owner services and remote read sources are pinned under `contractSources`.
The project scope (`project.orchestrators`) remains pending.

This is classification and read evidence only. It adds no write, MCP tool,
grant, approval or remote capability. Runtime and device acceptance remain
separate.

### Updates (`app.updates`)

The review covers `UpdateSettingsView`:

- Automatic updates and Preview versions, saved in `update-settings.json`
  (`autoUpdate` and `previewChannel`).
- Status, the updater's in-memory state.
- Last checked, which the updater writes. Users can't edit it.
- The Check now and Download manually actions.

Both preferences already have a paired-host read and a revisioned write
through the `/api/v1/app/settings` catalog, which is unchanged. Neither is in
the generic catalog, and no MCP tool reads or writes them. A local save sends
only the preferences that changed. Main merges them over the saved file in one
serialized update and ignores updater-owned fields, so a window's stale copy
can't overwrite them. A failed save puts the switch back.

`update-settings.ts` and `update-settings-control.ts` are pinned under
`contractSources`. This review adds no new capability.

### Display & UI (`app.display`)

This review lists every component in `DisplaySettingsView.tsx`. The test
requires the list to match the file's components, so a new component can't
add controls that nobody reviewed.

- Theme gradients & fonts (`themeGradients`) is a graduated flag in
  `experimental-settings.json`. It already has a paired-host read and a
  revisioned write through the app settings catalog, which is unchanged.
- The Classic layout switch and its Restart Clubhouse action were removed
  (#3983). The new layout always opens. A saved `newChrome` stays on disk, and
  its catalog key `experimental.newChrome` stays readable and writable by a
  paired computer, with no effect on this version.
- Idle projects and the project and agent order live only in the renderer's
  `localStorage` chrome state. No main-process store, remote client or agent
  can read them.
- The theme is saved in `theme-settings.json` (`themeId`). Agents can already
  set it with the existing `set_theme` tool, which needs an Ask-first
  `settings.app.write` grant. Agents can't read it. Paired clients get the
  applied theme for display through the theme broadcast.
- The theme search and filter are component state and are not saved.

`theme-service.ts` and `theme-tools.ts` are pinned. This review adds no new
capability.

### External editor (`app.editor`)

The review covers `EditorSettingsView` and the HTML previews section it
renders (`HtmlPreviewPermissions`, pinned under `surfaceSources`).

- The editor presets and the custom Command field both save
  `editor-settings.json` (`editorCommand` and `editorName`) through the
  generic settings bridge. The saved command runs the next time a file opens
  in the external editor. Current editor only shows the saved values.
- Paired hosts can already read both fields, as inert text, through the
  private `/api/v1/app/other-preferences` route. Nothing remote can change
  them. They are not in the generic catalog, and no MCP tool reads or writes
  them.
- The HTML preview choices are the remembered "allow remote content" choices
  in `html-preview-settings.json`. This page lists them and can revoke one.
  New choices are made in a preview. Only the app window's main frame can
  list or revoke them. No remote route or agent can read them.

`remote-editor-preferences-source.ts`, `html-preview-permissions.ts` and
`html-preview-handlers.ts` are pinned. So is `passive-json-file.ts`, the
bounded file read that every passive settings source shares. This review adds
no new capability.

### Keyboard shortcuts (`app.keyboard-shortcuts`)

This review lists every component in `KeyboardShortcutsSettingsView.tsx`.

- Clipboard compatibility is saved in `clipboard-settings.json`
  (`clipboardCompat`) through the generic settings bridge. It defaults to on
  for Windows and off elsewhere, and a saved value is kept on every platform.
  Paired hosts can already read it through the private
  `/api/v1/app/other-preferences` route. Nothing remote can change it, and no
  MCP tool reads or writes it.
- App shortcut bindings live only in the renderer's `localStorage`. The new
  layout keeps its own set in `clubhouse_chrome_v2`, seeded once from the
  classic set, which it never deletes. Plugin shortcut bindings live in
  `clubhouse_plugin_shortcut_overrides`. No main-process store, remote client
  or agent can read any of them.
- Reset to default removes one override. Reset all to defaults clears only
  the active layout's app overrides. Plugin overrides and the other layout's
  set are kept.

`keyboardShortcutsStore.ts`, `plugin-hotkeys.ts` and
`remote-clipboard-security-preferences-source.ts` are pinned. This review adds
no new capability.

### Goobers (`app.goobers`)

The review covers `GoobersSettingsView`. The page appears only while the
Goobers experimental flag is on.

- Instance root, Goobers binary, Connect automatically and Manage daemon are
  saved in `goobers-settings.json` through the generic settings bridge. Main
  reacts to each change: it revalidates the root, re-resolves the binary, and
  starts or stops polling.
- Paired hosts can already read and change the instance root through the
  existing folder-settings host operation (`/api/v1/folder-settings`). The
  host validates the typed path, and the submit carries the expected value and
  a revision. A remote save tells open windows to reload before their next
  save. The other three fields have no remote route.
- Manage daemon shows the daemon hazards before it can be turned on. It gates
  the daemon start and stop actions.
- No MCP tool reads or writes these fields.

### What's new (`app.whats-new`)

The review covers `WhatsNewSettingsView`. The page has no settings. Show the
welcome tour opens the tour in the new layout and changes nothing else. The
release notes are fetched each time the page opens and are not saved.

`goobers-service.ts` and `annex-folder-setting-host.ts` are pinned. These
reviews add no new capability.

### Logging (`app.logging`)

This review lists every component in `LoggingSettingsView.tsx`. The telemetry
export section the page renders (`TelemetrySettingsSection`) is not part of
it and stays unclassified.

- Record locally, Retention, Minimum level, the namespace switches, Record
  telemetry signals, Telemetry detail and the dismissed debug-budget note are
  saved in `logging-settings.json` through `log:save-settings`. Main then
  re-syncs local recording. Saved namespace entries that aren't listed are
  kept.
- Telemetry detail is also the most any export destination can send. A
  one-time migration starts it at Detailed if export was already Detailed,
  and never overrides a later choice.
- The log folder is shown and can be revealed. It is not a setting.
- None of these fields has a paired-host route or a generic key, and no MCP
  tool reads or writes them.

`log-settings.ts` and `local-control.ts` are pinned. This review adds no new
capability.

The specialized `app.telemetry-export.dispatcher` entry separately classifies
`get_telemetry_export` and `update_telemetry_export`. They reuse the existing
telemetry controls, validator and encrypted secret store. Reads expose hosts,
levels, on/off, closed health states and set/not-set credential status only.
Writes require the existing app settings ability and exact-call human approval
in Needs you, including when the ability is Allow; the preview names recipients
and consent/storage warnings. No new remote, helper-content or history-export
authority is added. Both privacy display integrations must be installed before
the write tool admits a call. Source pins cover the service, schema and display
projection. Independent review and live desktop/provider acceptance are deferred.

The Dispatcher operation now derives its preview and execution target from one
immutable primary-settings/secret snapshot. Revisions use process-private keyed
fingerprints and writer generations; they are never credential digests exposed
to a caller. Target evidence includes backend, scheme, host and effective port.
`telemetry/mutation-lock.ts` serializes supported mutations; preview waits release
the holder. A private operation token fences logical commits and exporter/test
dispatch after asynchronous preparation. Logical cache commit and asynchronous
durability remain separate; this is not a multi-file atomicity claim. An enabled
destination is durably paused before replacement, so partial persistence leaves
that destination off. Internal pause/reconfiguration never creates a history offer.

Writer inventory for this operation:

- `telemetry/settings.ts:updateTelemetrySettings`: UI and IPC control actions,
  remote settings control actions, graduation and developer-rule migration,
  legacy-secret migration cleanup, backfill bookkeeping, startup host adoption,
  install identity save/reset/delete, and `recordAppSession` version metadata.
- `telemetry/secret-store.ts:writeSecrets/updateSecrets/deleteSecrets`: UI/IPC
  credential changes and clears, legacy migration, direct main callers, and
  safeStorage key-rotation re-encryption. The same safeStorage file and 0600 mode
  remain in use.
- `experimental-settings.ts:updateFlags`: `setStoredFlag` (including telemetry
  opt-in) and the ordinary Settings save that preserves main-owned flags or marks
  them unknown after an unreadable primary. Both serialize; only changes to the
  telemetry flag advance its revision.
- `bootstrap.ts`: startup, enable/restart/disable and test dispatch serialize.
  Identity generation, values and rotation stay with their existing helpers;
  only the existing identity settings update receives the holder's precondition.

Real-store/precondition interleavings are exercised by
`telemetry-export-settings.interleavings.test.ts`, with fake encryption/exporters
and sentinel credentials. No live endpoint or recorded-history sender is used.

### About (`app.about`)

This review lists every component in `AboutSettingsView.tsx`. The panels the
page renders from their own files (the paired-host panels and the recovered
patches section) are not part of it and stay unclassified.

- Application, Architecture and Supported plugin API versions are read-only
  status: the running version, the architecture (with a Rosetta warning), and
  a build constant.
- Command line tool installs or removes the `clubhouse` command. It is shown
  only in packaged builds and needs no admin rights. It writes the script to
  `<base dir>/bin` and puts it on PATH. It is not a setting, and no remote
  route or agent can run it.

`cli-install.ts` is pinned. This review adds no new capability.

### Helpers (`app.helpers`)

This review lists every component in `HelpersSettingsView.tsx` and
`OrchestrationIntro.tsx`. The paired-host view the Computer select switches to
(`RemoteHelpersSettingsView`) is in its own file and stays unclassified here.

- Default helper template and Let orchestrators choose helper templates are
  saved in the managed-agents `state.json` (`defaultHelperTemplateId`,
  `helperTemplateChoice`). Choosing the built-in default, or turning the
  choice off, removes the saved key. A failed save puts the field back.
- Helpers running at once is `globalHelperCap` in
  `orchestration-settings.json`, 1 to 100, default 20. It is also the generic
  `global_helper_cap` read key. A save tells every window.
- All three can be changed from a paired desktop through the existing
  `/api/v1/helper-settings` operation, which carries the expected value.
- No MCP tool writes these fields. The template choice is read as a gate on
  helper starts.
- Deleted helpers without an orchestrator lists deleted helpers whose
  orchestrator is gone. Remove and Clear all ask first, then remove those
  records. They are local only. A helper deleted a week ago, or whose
  orchestrator is deleted, is archived without asking: its record moves from
  `agents.json` to `.clubhouse/.local/deleted-helpers.jsonl`.
- The Orchestration section (`OrchestrationIntro.tsx`, rendered at the top of
  both `HelpersSettingsView` and `RemoteHelpersSettingsView`) explains that
  orchestration is turned on in each agent's own Helpers page (with its
  per-agent helper limit) and that templates can turn it on, with an Open Smart
  routing button. The former `managed-orchestration` page id stays an alias
  that opens Helpers (#3926).

### Smart routing (`app.smart-selection`)

`SmartSelectionSettingsView` only renders `HelperPresetsSection` with its
title, so the review source is `HelperPresetsSection.tsx`. The provider rules
editor it renders (`HelperAutoRules`) keeps its existing specialized row.

- Every field goes through `helper-routing.ts` `updateHelperPresets`, with
  the presets revision and one writer at a time. A stale revision changes
  nothing and returns the current values.
- Smart routing (`autoHelpers`), Prefer useful work before quota resets and
  its reserves (`helperAutoBudget`), Copilot as a last resort (`copilotAuto`)
  and the presets (`helperPresets`) are saved in
  `orchestration-settings.json`. Only presets that differ from a built-in are
  saved.
- The phone and paired desktops use the existing `helper-routing` read and
  `helperRouting.update` command. MCP reads all of it with
  `read_helper_presets` and writes only presets and provider rules with
  `set_helper_presets`.
- Check again asks each CLI for its models and limits again and saves nothing.

`annex-helper-settings-host.ts`, `annex-helper-settings.ts`,
`mobile-helper-routing.ts`, `helper-preset-tools.ts` and
`disposed-helper-cleanup.ts` are pinned. These reviews add no new capability.

### Dispatcher (`app.dispatcher`)

This review lists every component in `DispatcherSettingsView.tsx` and
`DispatcherConnectedAgents.tsx`. A review can
now name such sections in `renders`, and the ratchet checks their components
and labels as it does the page's own. `OtherMachinesList`, a read-only
presence list, is not part of it.

- Turn on Dispatcher, Behavior, Personality and Choose models yourself are
  saved in `dispatcher-settings.json` through the Dispatcher IPC. Main
  broadcasts the new state to every window. Choose models yourself keeps its
  picks when turned off and puts back the provider from before.
- Name, Color, Icon, Runs on and Auto-sleep are on the Dispatcher's own agent
  record, through the existing agent IPC. Runs on asks first and starts a
  fresh session on the next wake.
- The phone and paired desktops use the existing Dispatcher settings read and
  the `dispatcher.setEnabled`, `dispatcher.update` (name, color, emoji,
  Behavior, personality), `dispatcher.setModels` and
  `dispatcher.forgetEverything` commands.
- Voice (`DispatcherVoiceSection.tsx`, out of Experimental since v1.0) saves its on/off and
  paired-call switches as the `voiceDispatcher` and `voiceRemoteCalls` flags in
  `experimental-settings.json`, and its provider and voice in
  `voice-settings.json`. The Dispatcher can read them with
  `get_voice_settings` (`settings.app.read`) and change them with
  `update_voice_settings` (`settings.app.write`, Ask first by default, #5312).
  Both are this computer only. They return provider and voice ids and the
  paired-call support, never a key, token, endpoint or tenant value. Azure
  providers expose only `azure_config.configured`, `tenant_configured` and
  `needs_config` when the endpoint is missing, not authentication or service
  availability. `update_voice_settings` also accepts nonsecret `azure_endpoint`
  (validated https custom-subdomain Foundry resource endpoint, no project path)
  and `azure_tenant_id` (GUID). Omitted fields preserve saved values; `""` clears
  only that field. Endpoint, tenant, provider and voice save together in one
  audited store write; endpoint/tenant audit values are omitted. Azure config
  requires Voice on. Ask first retains the exact
  nonsecret arguments and authorization is rechecked in the write queue.
  A change never authenticates, manages Azure resources, tests or starts
  a call, opens the microphone or answers an approval. Provider, voice and
  paired calls need Voice on; paired calls need a provider that can take them.
  Every build honours them: Voice is on unless saved false, Azure Voice Live
  is offered whenever Voice is on (a saved `voiceAzureLive` is ignored since
  v1.0; it is never selected for you), and paired calls are off unless saved
  true. Spoken approvals (`voiceSpokenApprovals`, Settings > Dispatcher > Voice)
  is its own opt-in, off unless saved true: while off, a call gets no consent
  arbiter, the approval gate refuses, and the disclosure keeps "Voice never
  answers approvals". It is host-only and has no paired-computer row. A paired computer sees
  Voice (writable), Allow calls from paired devices (read-only, a permission
  changed only on the host) and Group voice calls (preview-only) through
  `/api/v1/app/settings` (#5643). `voice-control-settings.ts`
  and `voice-settings-tools.ts` are pinned.
- MCP can read `dispatcher_enabled` through `read_settings`. The Dispatcher
  can change its own color, emoji or image with `update_agent`, but can't
  rename itself. No MCP tool writes the other fields.
- On a phone or paired desktop, `agent.update` for the Dispatcher goes to its
  own handler. It writes Auto-sleep at any time and refuses name, color and
  emoji there. A different CLI is refused unless its models are chosen by
  hand (then it's saved as the chat pick); otherwise it goes through the
  existing provider preview and change, which need it stopped and refuse it
  while models are chosen by hand.
- Connected agents is each agent's `connectToDispatcher`, the same switch as
  its Dispatcher card. MCP and the Dispatcher can't change an existing
  connection.
- New CLI offers the existing restart confirm. The usage rows are read-only.
  Forget everything asks first and keeps agents, connections, Actions and the
  chat. As in Settings, a phone can also use it while the Dispatcher is off,
  once its agent exists.

`dispatcher-settings.ts`, `mobile-dispatcher-settings.ts`,
`dispatcher-forget.ts`, `dispatcher-handlers.ts`,
`agent-provider-control.ts` and
`orchestration-policy.ts` are pinned. This review
adds no new capability.

### Move to managed (`app.managed-switch`)

This review lists every component in `SwitchAgentsSettingsView.tsx`.

- The list shows every unmanaged agent in every local project. Helpers,
  deleted agents and agents being created aren't listed. The ticks are page
  state and aren't saved.
- Switch converts the ticked agents one at a time through
  `managed:convert-agent` with keep. Each one's instructions file becomes a
  block for that agent, and its skills and MCP servers become custom parts.
  Nothing on disk is deleted, and each failure is listed by agent.
- Preview reads `managed:preview-convert` and changes nothing.
- Neither channel has a remote route (#4662). Agents can use the existing
  `switch_agent_to_managed` tool, which needs `agent.grant` on the agent and
  `library.write`, and asks for a confirm token before it converts.

`agents.ts` and `managed-tools.ts` are pinned. These reviews add no new
capability.

### Instruction blocks, Skills and MCP servers (`app.managed-blocks`, `app.managed-skills`, `app.managed-mcp`)

All three pages are `PartLibraryView`, one per part kind. Each review lists
every component in `PartLibraryView.tsx` and the dialogs it renders
(`PartDialog`, `ManagedMcpEditor`, `InstructionEditor`, `ImpactDialog`,
`StaleEditDialog`). `PartDialog` holds the fields for every kind, so each
review classifies them all.

- Search, Source and Show parts used by one agent are page state and aren't
  saved.
- The list and row detail are read through `managed:list-parts` and
  `managed:get-part`. MCP servers show environment variable names, never
  values.
- New, Edit, Rename, Fork or Make your copy, and Delete call
  `managed:create-part`, `managed:update-part`, `managed:fork-part` and
  `managed:delete-part`. Built-in parts are read-only. Edits and renames carry
  the revision, name and description they read, and a changed part is refused
  as stale.
- An edit that reaches more than one agent or template shows who it reaches,
  with an optional restart for each running agent. A stale save offers Keep
  mine, Take theirs or Save mine as a copy.
- Delete either gives each agent its own copy or removes the part from those
  agents at their next start. Templates that list it drop it.
- Remote support is partial or none (#4662). Agents use the existing
  `list_agent_parts`, `get_agent_part` (`library.read`) and
  `create_agent_part`, `update_agent_part`, `fork_agent_part`,
  `delete_agent_part` (`library.write`) tools. Update and delete ask for a
  confirm token when other agents or templates are reached.

`managed-agents-handlers.ts` is pinned. These reviews add no new capability.

### Managed plugin import, Phase 1A (#6004)

`managedPluginImportV1` classifies the existing discovery/import tools' opt-in
plugin capability. The v3 catalog holds closed rule, hook and composite payloads
with immutable child revision/hash pins. Existing v2 entries migrate without
rewriting payloads. Ordered setup/template selections default to empty and keep
helper bookkeeping; project scope is checked in main. Future schemas refuse.

The existing Dispatcher grants and caller-bound, single-use ten-minute confirm
flow remain in force. A registered-project source adds project-target read
checks while retaining its source agent authorization context. Paths come only
from registered anchors or a main-issued desktop handle. Import is atomic and
inert: no command, hook, MCP, install, network fetch, assignment or restart.
Literal env maps are dropped in favor of names before persistence. Safe
projections omit script bodies. Imported MCP children cannot use ordinary
standalone delivery. Re-import into a referenced shared plugin requires an
independent disabled copy in this phase.

Renderer selection, delivery, execution admission and composite lifecycle pushes
remain later-phase capabilities. Remote plugin mutation/content inspection is
unavailable; legacy writers cannot discard existing selections. Static source
pins and deterministic test definitions are review evidence only. The
orchestrator owns gated test/typecheck/lint execution; independent security and
runtime/device acceptance remain separate.

The Phase 1A review correction makes `inventoryFiles` a required, bounded part
of every composite revision, including hook-free imports. Exact-content reuse
compares that persisted inventory as well as child pins and refuses missing or
unreadable strict consumer evidence. Helper starts and quick runs explicitly
refuse plugin-bearing setups until those routes support them. Template setup
versions are checked on migration, save and expansion; selected metadata reads
check that selected row while preserving isolation from unrelated malformed
rows. Catalog v3 legacy-only metadata remains readable through the legacy remote
library DTO; managed state v2 and plugin-bearing metadata remain unavailable on
that route. Execution of the new regressions remains delegated to the gate.
