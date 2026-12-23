# Installing and using plugins

Plugins add views, commands and tools to Clubhouse.

## Where plugins appear

| Scope | Where it shows up | Works with |
|-------|-------------------|------------|
| **Project** | A panel rail surface or a left-nav view, in each project where it's turned on | That project's files, Git and agents |
| **App** | The row under Search, beside Canvas, or an icon in the sidebar footer | Everything, not tied to a project |
| **Dual** | Both | Either |

Existing `sidebar-content` plugin tabs become agent panel rail surfaces below the divider. Existing `full` tabs become left-nav rows and keep the agent tree. Plugin settings carry over. Canvas has its own left-nav row beside Group Projects. App plugins that don't fit beside Canvas go in **More app views**.

## Built-in plugins

| Plugin | What it does |
|--------|--------------|
| **Terminal** | Shell tabs in each durable agent's Terminal panel |
| **Files** | A file browser with an editor, Markdown preview and images |
| **Git** | Status, diffs, commits and branches for the selected agent or project |
| **Browser** | A web browser inside the pane |
| **Canvas** | A board for laying out agents and notes, per project or app-wide |
| **Group Project** and **Sticky Notes** | Cards on a canvas. They're listed while Canvas is on. |

## Turning plugins on

1. **For the app**: open Settings with `⌘,`, pick **Plugins**, and turn the plugin on.
2. **For a project**: open the project's settings, pick **Plugins**, and turn it on there. It has to be on for the app first.

## Installing external plugins

External plugins load from `~/.clubhouse/plugins/`. Loading them is off by default.

1. In **Settings > Plugins**, turn on **Allow external plugins** under **From the marketplace**.
2. Put the plugin's folder in `~/.clubhouse/plugins/`.
3. Click **Reload** under **Local plugins** in **Settings > Plugins**.
4. Turn it on for the app, then for each project that needs it.

To uninstall, delete its folder from `~/.clubhouse/plugins/` or click its uninstall button in **Settings > Plugins**.

## Trust

| Label | Meaning |
|-------|---------|
| **Built-in** | Ships with Clubhouse |
| **Official** | Reviewed by the Clubhouse team |
| **Community** | From someone else and not reviewed. Use your judgment. |

## When a plugin doesn't load

A plugin's row in **Settings > Plugins** says why it isn't running, such as "Doesn't work with this version of Clubhouse." or the error it hit, with **View details**. For more, check the `core:plugins` and `plugin:<id>` diagnostic lines.

Clubhouse loads plugins built for API 0.7, 0.8 or 0.9. A plugin built for 0.5 or 0.6, which were removed in 1.0, doesn't load, and Clubhouse tells you once which plugins those are.

A plugin that asks for more permissions than you accepted doesn't start. Its row lists them, with **Reject** and **Approve and turn on**, or just **Approve** when approving doesn't start it: a plugin that is off stays off, and one that runs per project starts when you open a project it's on for. Clubhouse remembers your answer. You accept a plugin's permissions by installing it from the marketplace, approving them here, or turning on a local plugin for the first time. After **Reject**, turn the plugin off and then on to be asked again. An update that asks for more says so before you install it, when its listing includes that.

## Retired plugins

The Lounge, KanBoss and Bug Report plugins, and the Hub, were retired in 1.0. Clubhouse no longer loads them and removes them and their data at startup. Files git tracks in a project, such as a committed KanBoss board, stay where they are.

## Plugins that add agent parts

A plugin that adds instructions or MCP servers for agents adds them as parts in the library, in **Settings > Managed agents**, marked with the plugin's id. The plugin keeps them up to date, so make your own copy to change one. Uninstalling the plugin removes its parts.

## Badges

Panel rail icons can show a dot for activity on a hidden surface. Plugin badge preferences are in **Settings > Notifications & alerts**.

## Plugin settings

Some plugins have settings of their own. In **Settings > Plugins**, click the gear button on the plugin's row.
