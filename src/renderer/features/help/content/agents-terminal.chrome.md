# CLI and transcripts

Select an agent and the pane shows what it's doing, in a chat or in its CLI view. Agents open in chat by default. To use the CLI view, choose **Terminal** under **View** for a CLI in **Settings > Agents & CLIs**, or set one agent's **View** setting. If a CLI can't run chat, its agents open in the CLI view.

For reading and sending in Chat, attachments, previews and approvals, see [Chat and media](#help:agents-chat).

In chat, Cmd+B / Cmd+I (Ctrl on Windows/Linux) toggles bold / italic; typing `*word*` or `**word**` formats it as you finish. Start a list with `- `, `* ` or `1. `: markers render as you type, and Shift+Enter or Alt+Enter splits an item (an empty item exits or outdents). Tab / Shift+Tab indents / outdents selected list items; numbering updates automatically. Enter still sends, steers or queues as usual. Drafts are saved and sent as Markdown, and paste stays plain text.

## The agent's CLI view

The CLI view works like any terminal emulator:

- full ANSI color, following your theme;
- scrollback for the session;
- select text to copy it;
- it resizes with the window and the sidebar.

You can type into it. Keystrokes go to the agent's process, which is how you answer prompts from tools it runs.

Switching to another agent doesn't lose anything. Output keeps arriving in the background and is there when you come back.

If typing stops reaching the CLI view, press `⇧⌘T` to focus it again.

## Permission prompts

When an agent in interactive mode needs approval:

1. Its status dot changes to **Needs you**, and it appears under **Needs you** at the top of the sidebar.
2. The pane shows what it wants to do, such as editing a file.
3. Approve or deny it there.

Common requests are file edits, shell commands, deletions and Git operations. In headless mode, there are no prompts.

## Transcripts

A headless quick agent has no CLI view to scroll back through, so its summary card has **View transcript** once it finishes. The transcript lists, in order:

- each tool the agent called, by name, such as Read, Edit or Bash;
- what the agent wrote between tool calls;
- a final result line, with the cost and duration when the orchestrator reports them.

Long transcripts load the most recent events first, and earlier ones load as you scroll up.

## A terminal of your own

To work by hand in a durable agent's worktree, select the agent and click **Terminal** on its panel rail (`⌘3`), or choose **Open terminal** on its hover card when Terminal is enabled. Use **+** for a shell tab. Each shell runs separately from the agent. Click the lit Terminal icon to close the panel, or use `⌘\` or the title-bar **Panel** button. The rail stays visible, and each agent keeps its own terminal tabs.

Each one keeps running when you switch away, so you can come back to it.
