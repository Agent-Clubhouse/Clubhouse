# Navigation and layout

Clubhouse has a sidebar and a pane, with a title bar above them. What you select in the sidebar opens in the pane.

## Title bar

The breadcrumb shows where you are. The button at the left shows or hides the sidebar (`⌘B`). The **Panel** button shows or hides the selected agent's panel (`⌘\`). Project tabs no longer appear in the title bar.

## Agent panel and rail

Each durable agent has a 40px rail on the right edge of its chat. Choose **Files** (`⌘1`), **Changes** (`⌘2`), **Terminal** (`⌘3`), **Browser** (`⌘4`) or **Artifacts** (`⌘5`). Choose the active icon again to close the panel; the rail stays visible. Tooltips show your configured shortcuts. Surfaces without content show a placeholder.

Drag the divider to resize, or focus it and use the arrow keys. **Expand** fills the chat area with the panel; **Restore** brings chat back with your draft intact. In a narrow chat area, the panel opens as a sheet. **Close** or Esc dismisses it. **Pin** puts it beside chat when there is enough room; widen the chat area if Pin is disabled.

The panel remembers its surface, width, inner tabs and Follow setting for each agent on each computer. A dot marks activity in a surface that is not showing. The rail is hidden in Canvas, Group Projects and Settings. Quick agents and pop-out windows keep their existing layout.

## Sidebar

From top to bottom:

- **Show**, once you've paired another computer with Annex Network. It narrows the sidebar to **All computers**, **This computer** or one of your other computers, and says whether each is connected.
- **Filter projects and agents** narrows the tree as you type. Enter opens the first match, and Esc clears it. With no match, **Search everything** opens the command palette with what you typed. The button beside it opens the command palette, and **New** starts a durable or quick agent.
- **Canvas** and **Group Projects**, with other app-wide plugins under **More app views**.
- The **Dispatcher**, above every project. With Annex Network, each of your other computers' Dispatchers has a row too.
- **Needs you** lists what's waiting on you, across every connected computer. It hides when nothing is waiting.
- **Projects** lists every project with its agents.
- The footer has **Add project**, **Feedback** once it's set up, **Help** and **Settings**.

Drag the sidebar's right edge to resize it.

## Needs you

These land in **Needs you**, oldest first:

- an agent with a question for you, or one that needs permission to use a tool
- a tool call that failed, or an agent that stopped with an error
- a helper an orchestrator wants to start or delete, when you asked to approve that
- an agent asking for a Clubhouse permission set to Ask first

Each item clears by itself once it's handled. The Dispatcher's own requests, and approvals from your other computers, show on the Dispatcher's row. An item from another computer says which one.

## Projects

The **Order** menu at the top of the list sorts projects and agents separately, each in your manual order or most recent first. Drag projects and agents, or use **Move up** and **Move down**, while their order is manual. **Collapse all projects** and **Expand all projects** are beside it.

Pinned projects come first, then the rest. Projects you haven't used for a while fold into one **idle projects** row. Set when that happens with **Idle projects** in **Settings > Display & UI**.

Hover a project for **Pin to top**, **+** to start an agent in it, and its menu. The menu also has **Mark inactive**, **New agent…**, **Project settings** and **Close project**. With the same repository on two of your computers, **Merge with…** shows them as one project, and **Split per computer** separates them again. A project on another computer is named with that computer.

Inside a project, sleeping agents fold into a **sleeping** row. It closes again a few seconds after you move away. The pin beside it, **Keep open**, keeps it open for that project. Finished quick agents fold into their own row, with **Clear all**.

## Lists, Settings and Help in the sidebar

Settings and Help use the sidebar for their page lists. Use their back control or select an agent to return to chat. `⌘1` now toggles Files in an agent's panel.

## Agent details

**Details** beside an agent's conversation opens a column of cards, in this order when they apply: Settings, Changes, the Dispatcher's card, Orchestration, Subagents, Connections, Other computers, Actions, Skills and MCP, Session and Canvases. Press `⌥⌘D` to show or hide it. See [Agents](#help:agents-overview).

## Quick agents from anywhere

Press `⌘N` to give a quick agent a one-line job in the project you're looking at. **Details** in the prompt sets its project, CLI, model and access. See [Quick agents](#help:agents-quick).

## Windows

**Pop Out** in an agent's menu opens it in its own window, which stays in step with the main one. Each agent has one window, so asking again brings it to the front. The main pane then offers **Pop back in** and **Show window**. The Dispatcher can pop out its chat the same way.

## Moving around

| Action | Shortcut |
|--------|----------|
| Open the command palette | `⌘K` |
| Choose a panel surface | `⌘1` to `⌘5` |
| Show or hide the panel | `⌘\` |
| Switch agent, in sidebar order | `⌥⌘1` to `⌥⌘9` |
| Show or hide agent details | `⌥⌘D` |
| Show or hide the sidebar | `⌘B` |
| Open Settings | `⌘,` |
| Open Help | `⇧⌘/` |

Each agent remembers its panel. Saved title-bar layouts return to chat with a closed panel on first use; existing files, canvases and plugin settings are kept.

## The classic layout

The layout from before 1.0, with its rail of projects and agent column, is still there for now. Turn on **Classic layout** in **Settings > Display & UI**, under **Layout**, and restart Clubhouse. The classic layout will go away in a future update.
