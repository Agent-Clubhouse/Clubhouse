# Orchestrated helpers

An orchestrator agent takes a larger piece of work, such as an epic, and starts its own helper agents to do parts of it. It gives each helper a task, talks to it, accepts its work and disposes of it when it's done.

Helpers are full durable agents. Each has its own worktree and branch, runs in chat or the CLI view, and can be opened and talked to like any other agent. A helper's view has a **Helper of** line at the top that links to its orchestrator.

## Helpers in the sidebar

Helpers sit under their orchestrator, joined by a thin guide line. The caret on the orchestrator's row folds them away. A folded orchestrator shows how many helpers it has, with a dot when one needs you or is working.

While its worktree is being made, a helper's row says **starting**. If that fails, the row says **couldn't start**, and its hover card shows the reason.

A helper in another project sits in that project's list, not under its orchestrator. A line under its name says which orchestrator it helps and which project that orchestrator is in.

## Making an agent an orchestrator

Turn on **Let this agent orchestrate** for a durable agent. The switch is in the **Orchestration** card in the agent's details, and on the **Helpers** page of the agent's settings. Both change the same setting, and they also hold the agent's access, control and limit settings. Neither is shown for a helper.

When it's on, the agent's Clubhouse MCP gets the helper and connection tools. If the agent isn't running, the tools appear the next time it starts.

Orchestration goes through Clubhouse MCP, which is always on for every agent. If the MCP bridge can't run, a helper doesn't start and its orchestrator is told why, because it couldn't report without it.

If you turn it off while the agent has helpers, Clubhouse asks what to do with them, including helpers in other projects.

- **Keep helpers as normal agents** clears their link to the orchestrator and leaves them as they are.
- **Delete helpers** runs the delete checks for each one. If a helper would lose work, the dialog lists it, and **Delete anyway** appears only when every blocked helper has work at risk. If a check couldn't run, only keeping or cancelling is offered.
- **Cancel** changes nothing.

Turn on **Cross-project helpers** to let the agent start helpers in other projects you have added to Clubhouse. It sits with the other orchestration settings, is off by default, and only shows while orchestration is on. Turning it off stops new starts in other projects. Helpers already started there keep running, and the orchestrator can still manage them.

A Clubhouse managed agent gets it from **Can start helpers** in its setup. The built-in Orchestrator template has it on, and its blocks tell the agent how to plan, start helpers, hand off and dispose. An agent that used the Orchestrator persona keeps the switch on when it switches to managed.

While the Dispatcher is turned on, an agent's details have a card titled with the Dispatcher's name. Its switch is **Connect to Dispatcher**: it lets the Dispatcher message the agent and get its reports, with orchestration on or off. Agents that orchestrate are connected by default. Turn the switch off and the agent stays off. You can also turn it on for an agent that doesn't orchestrate, which adds no helper tools. Helpers talk only to their orchestrator, so they never connect to the Dispatcher and don't have this card.

When you turn it on, the Dispatcher asks the agent what it does, and the card shows "Asking what it does…" until the agent answers. Then it shows **When to reach it** and **Owns**, and what the Dispatcher can do to the agent. If the agent doesn't answer, the card says "No description yet". **Edit** changes both fields in place; your edit replaces what the agent wrote, and the agent can update it again later. **Permissions** shows the Dispatcher's Clubhouse permissions that reach this agent, each Off, Ask or Allow. These apply to every agent connected to the Dispatcher. Turning the switch off takes effect at once, with **Undo** in a notice. The description is kept, so turning it back on is instant.

On templates and New agent, **Connect to Dispatcher** sets the default for agents made from them.

## Starting helpers

The orchestrator calls `start_helper` with a name, a task and, if it wants, a CLI, a model, a reasoning effort, a difficulty, an access level (`plan`, `ask`, `auto_edit`, `auto` or `full_access`, never more than its own) and a branch to start from. A helper runs on the same CLI as its orchestrator unless the orchestrator picks another.

Every helper is a Clubhouse managed agent built from a template. It gets the **Default helper template** from the **Helpers** page in Settings, which starts as the built-in **Helper** template. Turn on **Let orchestrators choose helper templates** there to let an orchestrator name another template, or add and leave out parts, for one helper. Nothing it picks is saved. With the switch off, a start that names another template or changes parts is refused, and the orchestrator is told to ask you. Helpers don't take a persona: one passed by an older orchestrator is ignored, and the orchestrator is told so.

With a difficulty (easy, medium or hard), the model and effort come from **Settings > Smart routing**, for Claude Code, Codex and Copilot. These presets are starting choices, not measured best ones, so change them to suit your work. A difficulty never changes the helper's CLI. Anything the orchestrator names itself wins, even over the helper template's settings. If a preset is no longer offered, the built-in preset is used and the helper says so, and if nothing valid is left the start is refused, never run on some other model. After signing in to a CLI again, press **Check again** there to update its models and limits right away.

With **Smart routing** on in **Settings > Smart routing**, or on in the orchestrator's own settings, it can also pass `cli: "auto"` and let Clubhouse pick the CLI for each helper from Claude Code and Codex, with Copilot as a last resort. Clubhouse can't read Copilot's plan limit, so Smart routing ranks it behind every other CLI it can pick. Turn off **Allow Copilot as a last resort** on the same page and Smart routing never picks Copilot, though an orchestrator can still name it. Smart routing favors the CLI that has used less of its weekly plan limit, and it chooses once, for the helper's whole task. A CLI that has used 80% of a limit is picked after the CLIs with more room, and one at 95% or more, or out, isn't picked. If Clubhouse can't read a CLI's weekly limit, it shows as unknown, and that CLI gets helpers only when every CLI it can read is close to its limit or out. How many helpers each CLI is running only settles an exact tie, and after that they take turns. This balances use of your plans, not cost. A project can turn it off, but not on.

`list_models` lists the models each CLI accepts. Each CLI is asked for its list without sending a prompt, so no tokens are used, and the list is kept for about ten minutes. The CLI is asked from an empty folder, so the list follows its login and user-level settings, not a project's model restriction. If a CLI can't be asked, Clubhouse uses an older list that may be out of date, and says so. `start_helper` refuses a model that the CLI's own list doesn't have. If it only has the older list, it starts the helper anyway and warns the orchestrator.

Creating a worktree can take up to a minute on a large repository, so `start_helper` returns at once with the helper starting. If the orchestrator's control level asks before starting, it waits for you first, as **Control levels** describes. When it's ready, Clubhouse starts it with its task and tells the orchestrator. If it fails, the orchestrator is told why. If the helper was made but its task couldn't be delivered, the task is saved, and `wake_helper` delivers it.

The orchestrator keeps track of its helpers with `list_helpers`, which shows each one's project, status, branch, worktree and uncommitted work. It can pause a helper with `sleep_helper` and resume it with `wake_helper`, with an optional message.

The **Clubhouse helpers** section inside **Orchestration** lists helpers with their status, branch and unsaved work. From there you can open a helper, put it to sleep, wake it, or dispose of it. These are Clubhouse-managed agents, not the CLI's **Subagents**, which remain a separate accordion immediately after Orchestration. A sleeping orchestrator shows the same Orchestration card under its wake composer.

## Helpers in other projects

With **Cross-project helpers** on, the orchestrator can pass `project` to `start_helper` with the name or path of another project. The helper is created there like any agent of that project, with a worktree of that project's repository, and is built from a template as any helper is. `list_projects` lists the projects it can use, with each one's path and default branch, and marks the orchestrator's own. It only appears while the switch is on.

Remote projects and group projects can't take helpers. A project in the same Git repository as the orchestrator's, such as another worktree of it, is refused, and so is a folder that isn't a Git repository.

The orchestrator's own settings still apply. Its access, control level and limits decide what the helper gets, and approvals show on the orchestrator. Everything else works across projects too, including messages, questions, sleeping, waking, handing off and disposing.

A helper in another project works in another repository, so its branch can't be merged into the orchestrator's. It pushes its branch or opens a pull request, and the orchestrator hands it off as pushed or copied.

The link from a helper to an orchestrator in another project is saved in the helper's project. An older version of Clubhouse that opens that project removes the link, and the helper becomes a normal agent there.

## Access

A helper never gets more access than its orchestrator has right now, on the full ladder: under an orchestrator at **Plan**, a helper starts at Plan too. Clubhouse reads the orchestrator's live Access level when the helper starts and at every wake. If the orchestrator isn't running, or its level isn't known, the ceiling is **Ask first**.

| Helper access | What that means |
|-------------|-----------------|
| **Same as**, with the orchestrator's name | The orchestrator's live level. This is the default, so an orchestrator with **Full access** starts helpers with full access. |
| **Ask first**, **Auto** or **Full access** | That level, or the ceiling if it's lower |

When an orchestrator asks `start_helper` for a level above its own, the start is refused and says both levels. A level from the **Helper access** setting is lowered to the ceiling instead, since you chose it.

A helper's level is lowered until its CLI's own flags fit under the ceiling. Copilot CLI helpers only run at Ask first or Full access, so under an orchestrator at Auto they start at Ask first. When a helper gets less than it asked for, `start_helper` says so.

When the orchestrator wakes a helper with `wake_helper`, Clubhouse checks the ceiling again and never raises the helper above the access the orchestrator asked for when it started it. Permission prompts from a helper's own tool calls follow the helper's level as usual. The orchestrator can't answer them for you.

## Control levels

| Approvals | What needs you |
|---------|----------------|
| **Hands-off** | Nothing. Helpers start and are deleted without asking. This is the default. |
| **Ask before starting** | Starting a helper |
| **Ask for everything** | Starting a helper, and deleting one |

At any level the orchestrator can still ask you when it judges a choice is yours, such as when the scope is unclear or work could be lost.

Under **Hands-off**, a question a helper asks goes to its orchestrator instead of **Needs you**, and the helper waits for the answer. The orchestrator answers with `answer_helper_question`, or passes the question to you, and then it shows under **Needs you**. The helper's chat marks a question that went to the orchestrator, and you can answer it there yourself. If the orchestrator is asleep, the question comes to you. Under the other control levels, helpers' questions always come to you. Helpers running in the CLI view answer their questions there, so theirs always come to you.

Under **Ask before starting** and **Ask for everything**, `start_helper` creates nothing until you answer. The request shows under **Needs you** on the orchestrator, and as a row marked **Waiting for approval** in its **Clubhouse helpers** section. You also get a desktop notification, if those are on. Select **Approve** to start the helper with the same checks as any other start, including the helper limits and the access ceiling. If the orchestrator is asleep, wake it first, and the request keeps waiting until then. Select **Decline** to drop it. Either way the orchestrator gets a message. Each orchestrator can have up to 3 requests waiting. A request that waits 24 hours expires. Waiting requests are also cleared when Clubhouse quits, and when you turn off orchestration for the agent or dispose or delete it.

## Limits

- **Helpers at once** caps how many helpers one orchestrator can have. The default is 5.
- **Helpers running at once** on the **Helpers** page in Settings sets a cap across every orchestrator in every project. The default is 20, and no agent can be set above it.

Both count helpers in every project, so a helper in another project counts against its orchestrator's limit.

Running helpers count against your plan's usage limits, and every message between agents costs a turn on both sides. Sleep helpers that are waiting, and dispose of them when their work is in.

## Accepting work

When a helper is done, the orchestrator checks its work and calls `hand_off`, saying whether the work was pushed, merged into the orchestrator's branch, or copied. The helper then shows as **Handed off**, and Clubhouse helpers in Orchestration offers **Review**. Handing off doesn't dispose of the helper. Clubhouse never merges on its own; the agents use ordinary Git.

## Disposing

Disposing stops the helper, then deletes its worktree folder and its local branch. The copy of the branch on the remote is never touched.

Clubhouse always runs its checks first.

| Check | Effect |
|-------|--------|
| Uncommitted files | Holds the dispose |
| Commits that weren't pushed | Holds the dispose |
| A check that couldn't run | Holds the dispose, and it can't be forced |
| Commits not merged into the orchestrator's branch | Reported, but doesn't hold the dispose |

When the orchestrator calls `dispose_helper`:

- **Nothing holds it.** The helper is disposed straight away.
- **Something holds it.** Nothing is deleted and the helper keeps running. The orchestrator gets back the facts, such as which files are uncommitted and how many commits weren't pushed. It can finish the work, ask you, or call again with `force` when the only problem is work at risk.
- **Under Ask for everything**, the request goes to **Needs you** instead, and `force` is refused. Selecting it opens the dispose dialog, where you dispose of the helper or decline. If the orchestrator is running, it's told what you chose.

When you delete a helper yourself from Orchestration, the dialog runs the same checks. A clean helper shows **Delete**, work at risk shows **Delete anyway**, and a failed check only offers **Check again**. **Just sleep** stops the helper and keeps everything.

Deleted helpers move to a **Deleted** section at the end of Clubhouse helpers in Orchestration, where **Remove** deletes them for good. When you delete an orchestrator, Clubhouse removes its deleted helpers too. The **Helpers** page in Settings lists any deleted helpers left without an orchestrator under **Deleted helpers without an orchestrator**, each with **Remove**, and **Clear all** removes them all.

If you delete an orchestrator that still has helpers, Clubhouse asks whether to dispose of them, with the same checks, or keep them as normal agents.

## Connections

Each helper gets a two-way wire to its orchestrator when it starts, also when it is in another project. These wires survive restarts. The helper replies with `message_parent`.

When several helper messages and Clubhouse notices arrive while the orchestrator is busy, it gets them as one message with a section for each, in order. A helper's question isn't held back.

Helpers aren't wired to each other automatically. The orchestrator can connect them in two ways.

| Tools | What they do |
|-------|--------------|
| `connect_agents`, `disconnect_agents` | Add or remove a wire between two of its helpers, or between itself and a helper |
| `create_group_project`, `add_to_group_project`, `remove_from_group_project` | Create a named group project and choose which helpers are in it |

These tools only reach the orchestrator and its own helpers, in any project. Connections and memberships they make are saved and come back after a restart. `disconnect_agents` only removes wires made with `connect_agents`. Wires drawn on the canvas, and the wires between an orchestrator and its helpers, stay.

The **Connections** card in an agent's details lists its wires. Hover a row to see where it comes from: a canvas wire, a helper and its orchestrator, **Connect to Dispatcher**, or a link an orchestrator or the Dispatcher made. One connection can have several sources, and it stays while any of them does.

**Manage** on a row shows both directions of the connection with their tool permissions, and lists each source with what removing it changes. You can remove a link an orchestrator or the Dispatcher made, or turn off **Connect to Dispatcher**, there; removing one leaves the others, and the dialog says whether they're still connected. Canvas wires are removed on their canvas, and a helper stays connected to its orchestrator until it's disposed. A link you remove stays removed, even after a restart. A group project membership made by the connection tools still has **Disconnect**.

## Where an agent's policy comes from

An agent's orchestration settings come from its own settings, then the built-in defaults. A project used to set defaults with `.clubhouse/personas/orchestrator.md` and an agent's persona could set some too. Personas are retired: when an agent switches to managed, or at the first start after the update for one that stays unmanaged, Clubhouse copies what those files gave it into its own settings, so its policy stays the same. Editing those files changes nothing after that.

| Setting | Values |
|-----|--------|
| `orchestrate` | `true` or `false` |
| `access` | `same` (Same as the orchestrator), `standard` (Ask first), `auto` (Auto) or `bypass` (Full access) |
| `control` | `hands-off`, `ask-before-start` or `ask-everything` |
| `maxHelpers` | How many helpers at once |
| `crossProjectHelpers` | `true` or `false`. Whether the agent can start helpers in other projects. |
| `connectToDispatcher` | `true` or `false`. Whether the Dispatcher can message the agent and get its reports. If it isn't set, it follows `orchestrate`. A helper is never connected, whatever this says. |

With Smart routing on, orchestrators default to `provider: "auto"` with a `difficulty`. Name a CLI, model or effort only when the user asked for it, or for a deliberate user-requested case such as a security review. The task needing it alone is not a reason. If Auto is refused because Smart routing is off, they start again with just the difficulty.
