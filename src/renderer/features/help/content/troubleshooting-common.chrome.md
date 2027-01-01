# Common issues

Quick fixes for problems people run into most.

## An agent won't start

Check these in order:

1. **Is the CLI installed?** In **Settings > Agents & CLIs**, a CLI that wasn't found shows **Not found** with its error, and can't be turned on. Install the CLI so it's on your `PATH`, then open that page again to check. **New agent** also warns when the CLI it would run on isn't found.
2. **Is it turned on?** Check its switch on the same page.
3. **Is it signed in?** Most CLIs need an API key or a login. See the CLI's own docs.

## An agent says Needs you

It's waiting for you to approve something. Click it under **Needs you** at the top of the sidebar, read the request in the pane, and approve or deny it.

To be asked less, use headless mode for quick agents, or give the agent a higher **Access** level, such as **Auto-accept edits** or **Auto**. With Auto, a check decides what needs your approval, and it can be wrong.

## A plugin doesn't appear

1. **On for the app?** Check **Settings > Plugins**.
2. **On for this project?** Open the project's settings, pick **Plugins**, and turn it on.
3. **Where to look.** Select a durable agent for the panel rail. Project plugins with `sidebar-content` tabs appear below its divider; `full` tabs appear in the left navigation. Canvas is beside Group Projects. App plugins can appear under **More app views** or in the sidebar footer.
4. **Compatible?** Look for version errors in the `core:plugins` diagnostic lines.
5. **External plugin?** **Allow external plugins** in **Settings > Plugins** has to be on.

## Git isn't detected

A banner appears when the project has no `.git` folder. Click **git init** in the banner, or dismiss it if you don't need Git. Without Git there are no worktrees or branch tracking.

## Clubhouse is slow

**Settings > About** shows your build. If it says x64 on an Apple Silicon Mac, it's running under Rosetta. Install the arm64 build instead.

## Updates aren't arriving

1. Look for an error in **Settings > Updates**.
2. Click **Check now**.
3. Check your connection, firewall and proxy.

## The Terminal isn't responding

1. **Status says Error?** The agent crashed. Use **Sleep**, then wake it again. For a quick agent, use **Stop** and start a new one.
2. **No output?** The process may be hung. Use **Sleep** in the row menu, then wake the agent again. For a quick agent, use **Stop** and start a new one.
3. **Can scroll but can't type?** Press `⇧⌘T` to focus the Terminal again.
4. **Slow to draw?** A very long output buffer can do that. Sleep the agent and wake it again to clear it.

## Models are missing

Models come from the CLI. Update it, check your API key, and look at its status in **Settings > Agents & CLIs**.

## The command palette doesn't open

- Make sure the Clubhouse window is focused, not a popped-out window's native field.
- Look for a conflict in **Settings > Keyboard shortcuts**.
- Click an empty part of the window and press `⌘K` again.

## A project or agent seems to be missing

- **The sidebar is hidden.** Press `⌘B`.
- **The project is collapsed.** Click the arrow beside its name.
- **The project is idle.** Projects you haven't used for a while fold into one row at the bottom of the sidebar. Click it to see them.
- **The agent is sleeping or finished.** Sleeping agents fold into **N sleeping**, and finished quick agents into **N finished quick agents**, under the project.
- **The sidebar shows another computer.** If **Show** at the top of the sidebar names one of your other computers, choose **This computer** or **All computers**.

## Canvas changes didn't save

If local storage fails, unsaved canvas changes stay in memory until they are saved or the window closes. When you come back from another computer, newer local data is kept, and a conflicting unsaved version is saved separately as a versioned recovery bundle with its canvases and connections. It isn't loaded automatically.

The bundle is in the Canvas plugin storage beside the canvas data, under a key beginning `canvas-unsaved-copy-`. The canvas diagnostic log records the exact key.

## Still stuck?

Report it at [github.com/Agent-Clubhouse/Clubhouse/issues](https://github.com/Agent-Clubhouse/Clubhouse/issues), with:

- the steps that cause it;
- the newest `telemetry-*.jsonl` file from the log folder, recorded with **Settings > Logging** set to Debug while you reproduce it. Check it first: **Logging and diagnostics** explains what it holds and how to remove the diagnostic lines;
- your Clubhouse version, from **Settings > About**.

## An MCP server failed

Open the agent's **Details** and the **Skills and MCP** card. A server that failed shows **Failed** with its reason, such as a missing environment variable or the CLI's own error.

## The Dispatcher is stuck

Choose **Restart Dispatcher** in the Dispatcher's menu. It keeps your conversation and its context, and queued messages continue only if their sender is still allowed and Restart succeeds within 30 minutes. Waiting Actions, Group Project notices, handoffs and helper notices without a sender check are not sent; the chat tells you. Work with an unknown outcome is not repeated automatically. Its memory, agents, connections, Actions and settings stay. **Start new chat** in the same menu clears the chat separately.

After 15 minutes without progress, a notice offers the same Restart. It waits 60 minutes while a tool or helper is running, and stays hidden while a visible question or approval is waiting for you. The notice disappears when progress resumes. A different saved chat CLI starts a new conversation and keeps the old one saved. A terminal CLI choice is refused before stopping the current chat. If chat falls back to terminal during Restart, waiting input is not sent; use Wake to open the terminal or choose a chat CLI and retry. If Restart cannot confirm that the old process stopped, it keeps the waiting messages in this app and offers another Restart. After 30 minutes, waiting messages are not sent and need to be sent again. While Restart is needed, new messages from other agents are refused as not delivered.

To see what it does behind the scenes, turn on **Dispatcher debug view** in **Settings > Experimental**. A read-only **Dispatcher controller** row appears under the Dispatcher.

## Another computer won't connect

See [Annex Network](#help:settings-annex) for pairing, the **Devices** list and **Reconnect**.
