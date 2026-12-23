# Project settings

Open a project's settings from its menu in the sidebar (**Project settings**), or open Settings with `⌘,` and pick the project under **Projects**. Each project has these pages:

| Page | What's there |
|------|--------------|
| **General** | Name, icon, color, launch wrapper, and closing or resetting the project |
| **Agents & CLIs** | The project's default CLI and its agent environment |
| **Notifications & alerts** | Badge overrides for this project |
| **Plugins** | Which plugins are on in this project |

## General

| Setting | What it does |
|---------|--------------|
| **Name** | Changes the name shown in Clubhouse. The folder is not renamed. |
| **Icon** | Upload a PNG, JPG or SVG and crop it. Clear it to go back to the letter icon. |
| **Color** | The project's color in the sidebar and title bar. |
| **Launch wrapper** | Runs agents through a wrapper command, when your setup needs one. |

## Agents & CLIs

Each setting here can follow the app-wide value or override it for this project:

- **Runs on**, the CLI for new agents. Only CLIs that are turned on and installed are listed.
- **Quick agent mode**: interactive or headless.

New agents start at **Default access** in **Settings > Agents & CLIs**. Projects don't override it.

**Agent environment** holds what every agent in the project runs under, managed or not: the source control provider, a command prefix run before the agent's CLI, and turning off Smart routing for helpers here.

Instructions, permission rules, MCP servers and commands a project saved for new agents before Clubhouse-managed agents stay in its `.clubhouse/settings.json`. Clubhouse doesn't copy them into new agents. Plain agents without an MCP file of their own still get the MCP servers saved there when they start, as before.

## Plugins

Turn plugins on or off for this project. A plugin has to be on in **Settings > Plugins** first. Changes apply right away.

## Close and reset

| Action | Effect |
|--------|--------|
| **Close project** | Removes the project from Clubhouse. Files on disk are untouched, and you can add it again any time. `⇧⌘W` closes the active project. |
| **Reset project** | Deletes the `.clubhouse/` folder: agent definitions, skills, personas, plugin data, and every durable agent's worktree. Work an agent hasn't committed and pushed is lost. Your main checkout is not touched. This can't be undone. |
