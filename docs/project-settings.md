# Project settings: who owns what

Issue #3245 gives every project setting one owner. A project holds only its
environment: what every agent in it runs under. What an agent does belongs to
its Clubhouse-managed template and parts, or to a plain agent's own files. The
project's older agent defaults are legacy: kept as saved, and nothing edits
them.

The table in code is `src/shared/project-settings-ownership.ts`. A new
`agentDefaults` key doesn't compile until it is given an owner there.

## Owners

| Owner | Settings | Where they're set | What reads them |
|-------|----------|-------------------|-----------------|
| Project environment | Agents run on (default CLI) | Project settings > Agents & providers | Every agent without its own CLI, at start. One source: `projects.json`, read by `readProjectOrchestrator` in main and `effectiveOrchestratorOf` in the renderer (#2975) |
| Project environment | Quick agent mode | Same page | Quick agents, live |
| Project environment | Source control provider, Command prefix, Turn off Smart routing here | Same page, Agent environment | Every agent, at start. The source control provider fills `@@SourceControlProvider` only for agents that aren't managed |
| Project environment | Launch wrapper | Project settings > General | Every agent, at start |
| Project environment | Managed git excludes | Agents & providers | Managed delivery |
| Managed template or agent | Instructions, skills, MCP servers, access, Clubhouse permissions, model, effort, runtime, context, helper policy, quick-run profile | The template, its parts, and the agent's own settings | Managed delivery at each start. Never the project's legacy defaults (#3243) |
| Provider-native | Permission and tool rule syntax | The CLI's own settings files in the agent's folder | The CLI |
| Plain agent | Its instructions file, MCP file, local settings, build, test and lint commands | Its own folder and settings | The CLI, and Clubhouse's wildcards |
| Legacy (read-only) | `agentDefaults.instructions`, `permissions`, `mcpJson`, `buildCommand`, `testCommand`, `lintCommand` | Nowhere | See below |
| Retired | `agentDefaults.freeAgentMode`, `profileId`, `persona`, `mission` | Nowhere | Only one-time migrations |

## Effective value and source

For each setting an agent runs with, the value and where it came from:

| Setting | Managed agent | Plain agent |
|---------|---------------|-------------|
| CLI | Its own, else the project's Agents run on, else Claude Code | Same |
| Instructions | Its blocks, joined (Preview shows the exact file) | Its own instructions file |
| Skills | Its skill parts | Its own skills folder |
| MCP servers | Its MCP parts | Its own MCP file. Without one, the project's legacy MCP servers (Codex: always, as launch flags) |
| Permission rules | Its access level and Clubhouse permissions | Its own local settings file |
| Build, test, lint commands | Its build, test, lint and validate skills | Its own, else the project's legacy commands (they fill wildcards in the legacy MCP JSON) |
| Source control provider | Worked out from the repository | Its own, else the project's, else the saved app-level value (no longer editable in Settings) |
| Command prefix, launch wrapper | The project's | The project's |

`read_settings` reports the environment settings with their source. It never
returns instructions, permission rules, MCP JSON or commands, by design (see
[settings-read-mcp.md](settings-read-mcp.md)).

## Legacy defaults

They're kept exactly as saved, and nothing writes them from the settings page.
Until December 2026 that page showed them read-only, could import them as parts
or copy them into a plain agent, and the New agent page offered the same copy.
All of that is gone; the values stay in `.clubhouse/settings.json`.

Where they still apply, until they're retired:

- **Plain agents without an MCP file of their own** get the legacy MCP
  servers at start, with their wildcards filled from the legacy commands.
- **Never** for a managed agent or a managed helper. Nothing copies any of them
  into a new agent.

A create over MCP, Annex or a phone used to answer `legacyDefaults:
"not_copied"` when the project had legacy values. The field was optional and is
no longer sent.

## Plugin contributions

A plugin's `agentConfig` API no longer writes the project's legacy defaults:

| Call | Since #3245 |
|------|-------------|
| `appendInstructions` | Creates or updates the block part "<project>: <plugin> instructions" |
| `injectMcpServers` | One MCP server part per server, "<project>: <plugin> <server>"; a server left out of the next call is removed. Env values become names; a refused server is logged |
| `removeInstructionAppend`, `removeMcpServers` | Remove those parts; agents that use one keep their own copy |
| `addPermissionAllowRules`, `addPermissionDenyRules` | Do nothing, with a warning in the plugin's log once. Each CLI has its own rule syntax |
| `removePermissionRules`, `getPermissionRules` | Still remove and read rules saved before |
| Uninstall | Removes the plugin's parts for the project, as above |

The parts are library parts attributed to the plugin ("by the <plugin>
plugin", and in the description), with the catalog source
`{ kind: 'plugin', pluginId, projectId, key }`. A person adds them to an
agent or template. A plain agent doesn't get them; it uses its own files.

A plugin's write also clears what it had saved in the legacy defaults for the
same thing, since the part replaces it. Only that plugin's: a saved server is
matched to its plugin by the longest known plugin id (built-in, installed, or
named in the saved defaults), so `foo` writing never clears `foo-bar`'s
`plugin-foo-bar-*` servers. A server the catalog refuses keeps its saved copy,
since no part replaces it.

**Existing plain agents lose a plugin's MCP servers at their next start after
the plugin writes them.** Until then they got them from the project's legacy
MCP servers; afterwards those are the plugin's parts, which only agents that
list them get. Each part's description in the library says so.

A part's name follows a renamed project at the plugin's next write. Until then, its saved items stay
as they are. The plugin API version is
unchanged: every method keeps its signature.

## Later

- Not scheduled. The deprecation window is longer than one beta. A later
  change may remove the MCP inheritance and the
  wildcard fill from legacy commands, but saved legacy values are never
  deleted: they stay in the project's settings file.
