# Coming from classic

If you used Clubhouse before 1.0, this page says where things went. Your projects and agents are still here.

## What moved

| Before | Now |
|--------|-----|
| The rail of projects and the agent column | The sidebar. See [Navigation and layout](#help:navigation). |
| **Free Agent Mode** | **Access** on each agent. Off became Ask first, and on became Auto or Full access, matching what you had. |
| Personas and Clubhouse Mode | Managed agents and their parts, in **Settings > Managed agents** |
| Orchestrator settings | **Settings > Agents & CLIs** |
| Annex and Annex control | One page, **Settings > Annex Network** |
| Blueprints | The builder and templates in **Settings > Managed agents** |

New pages in Settings include **Managed agents**, **Smart routing**, **Usage**, **Dispatcher** and **Actions**.

## Agents that used personas or Clubhouse Mode

Versions up to 0.43 switched them to managed at their next start, keeping what they had. The instructions file each had before is in `managed-agents/before-managed` in the `.clubhouse` folder of your home folder. If you come straight from an older version, they open as plain agents that use the files in their own folders, and what they had saved stays on disk. Helper settings that came from a persona (whether an agent may start helpers, how many, and whether it asks first) no longer apply, so check each agent's **Helpers** settings. Switch a plain agent with **Switch to managed** in its **General > Setup**, or several at once in **Settings > Managed agents > Move to managed**.

The Clubhouse MCP server now always runs, for every agent.

## What's gone

| Feature | What happened to its data |
|---------|---------------------------|
| Home view | Nothing was stored. The sidebar replaces it. |
| Hub, Lounge, KanBoss and Bug Report plugins | Removed, with their data. Files git tracks in a project, such as a committed board, stay. |
| Provider profiles | Each CLI uses the account it's signed in to on this computer. Your old profiles file is kept as it was, and past sessions stay in history. |
| Plugin API 0.5 and 0.6 | Plugins need API 0.7, 0.8 or 0.9. |
| Blueprints | Removed. Any blueprints still saved in a project's `.clubhouse` folder stay there, unused. |

## Legacy project defaults

Instructions, permission rules, MCP servers and commands a project saved for new agents before managed agents stay in its `.clubhouse/settings.json`, as they were. Clubhouse doesn't copy them into new agents. To reuse the text, make a part from it under **Settings > Managed agents**.

## The classic layout

The classic layout has been removed. Clubhouse has one layout, and no setting brings the old one back.

See also [Navigation and layout](#help:navigation), [Durable agents](#help:agents-durable)
