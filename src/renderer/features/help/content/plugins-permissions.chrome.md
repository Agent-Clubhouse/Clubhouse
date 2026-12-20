# Plugin permissions

Plugins declare the permissions they need in their manifest, and Clubhouse uses those declarations to decide which APIs it offers each plugin. Plugins run inside Clubhouse with your access, so install only plugins you trust.

## What each permission allows

| Permission | Allows |
|------------|-----------------|
| **files** | Read/write files within the project directory |
| **files.external** | Access files outside the project (requires declared external roots) |
| **git** | Git status, log, branches, diffs |
| **terminal** | Spawn and control shell sessions |
| **agents** | List, run, stop, resume, and monitor agents |
| **agents.free-agent-mode** | Start agents above Ask first, at Auto-accept edits, Auto or Full access (elevated, requires `agents`) |
| **notifications** | Show notices, errors, confirmations, input prompts, open URLs |
| **storage** | Persistent data storage (project, project-local, global scopes) |
| **navigation** | Focus agents and switch existing project views |
| **projects** | List open projects, get active project info |
| **commands** | Register and execute commands |
| **events** | Subscribe to the application event bus |
| **widgets** | Use shared UI components (AgentView, AgentTerminal, AgentAvatar, etc.) |
| **logging** | Write diagnostic lines to the local record, under the plugin's `plugin:<id>` namespace |
| **process** | Execute allowed CLI commands (requires `allowedCommands` list) |
| **badges** | Set and clear badges on its tabs and sidebar items |

## Permission violations

If a plugin calls an API it hasn't declared:
1. The call is **blocked**
2. A **red banner** identifies the plugin and missing permission
3. The plugin is **automatically disabled**

Re-enable after updating the manifest to include the missing permission.

## External file roots

Plugins needing files outside the project must:
1. Declare `files.external` permission
2. Declare `externalRoots` in the manifest mapping settings keys to named roots

```json
{
  "permissions": ["files", "files.external"],
  "externalRoots": [{ "settingKey": "docsPath", "root": "docs" }]
}
```

The user controls which directories are exposed via the setting value. The plugin accesses files via `api.files.forRoot('docs')`.

## Allowed commands

Plugins with `process` permission must list exactly which CLI commands they can run:

```json
{
  "permissions": ["process"],
  "allowedCommands": ["gh"]
}
```

Any unlisted command is blocked.

## Starting agents above Ask first

The `agents.free-agent-mode` permission lets a plugin start agents at Auto or Full access. The plugin passes `freeAgentMode: true` to `api.agents.runQuick()`. Without this permission declared, the call throws an error.

```json
{
  "permissions": ["agents", "agents.free-agent-mode"]
}
```

The agent starts at your **Default access** in **Settings > Agents & CLIs** when that is **Auto** or **Full access**. Otherwise it starts at the level Clubhouse used for these agents before the Access setting: **Full access**, or **Auto** if you had picked Auto. With Auto, a check decides what needs your approval, and it can be wrong. Without `freeAgentMode`, a durable agent a plugin creates starts at **Ask first**, whatever your Default access, and the plugin can't ask for a higher level.

Only grant to plugins you fully trust.
