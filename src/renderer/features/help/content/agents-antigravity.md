# Antigravity CLI

Antigravity CLI is Google's `agy` command line agent. Clubhouse runs it in chat, through its Agent Client Protocol (ACP) server, in a terminal (the CLI view), or through `agy -p` for supported headless work, as you choose for each agent. It is experimental and off by default. It never becomes your default CLI, and the Dispatcher does not offer it.

This page paraphrases Google's documentation as read on 2026-11-23, with headless details checked on 2026-12-05. Google changes these pages without dated notes, so follow the links when a detail matters to you.

## Set it up

1. **Install it.** Follow Google's [getting started guide](https://antigravity.google/docs/getting-started/), then run `agy --version` in a terminal to check that it works.
2. **Sign in once.** Run `agy` in a terminal and finish its sign-in. Chat reuses that sign-in. Over SSH or on a computer without a browser, run `agy acp --login` instead. Clubhouse does not sign in for you, and it never reads, copies or stores your Antigravity credentials.
3. **Turn it on.** It takes two steps. First switch on **Antigravity CLI** in **Settings > Experimental** and restart Clubhouse. Until then Antigravity CLI is hidden. Then open **Settings > Agents & CLIs**, where it shows an Experimental badge, and switch it on once Clubhouse finds the `agy` command. A project or agent chooses it through its **Runs on** setting like any other CLI. With both switches on, its agents open in chat; switch an agent to the CLI view if you'd rather use the terminal. Clubhouse never turns it on for you. With Smart selection enabled, it can choose Antigravity for helpers when the CLI is enabled, signed in and its weekly usage is readable.

Clubhouse does not change Antigravity's trust list. The first time `agy` opens a folder it has not seen, it asks whether you trust that folder. A new agent folder counts as a new folder, so answer the prompt in the agent's CLI view.

## What each view needs

| View | Needs | Notes |
|------|-------|-------|
| CLI view | `agy` installed and signed in | The `agy` terminal app runs as it does in your own terminal. |
| Chat | `agy` with ACP support and a cached sign-in | Google's changelog shows `agy acp` added in 1.5.0. Chat needs 1.5.10 or newer, because earlier releases have documented ACP cancel and permission fixes, and Clubhouse checks the version before it opens chat. |
| Headless | Full access and agy 1.5.25 or newer | Runs through the unmodified `agy -p` CLI. |

In chat, `agy` reports some errors from Google's service as an ordinary reply that ends the turn normally. Such a turn can show as finished, with the error in its text. Clubhouse does not read Antigravity's own session files to tell these apart, because their format is not documented.

Chat and the CLI view never stand in for each other. If chat can't start, the agent says so and you choose whether to retry or open it in the CLI view. Clubhouse does not replay a message into a different view.

## Headless and one-off runs

Full access supports unattended and scheduled local work through `agy -p`. Ask first refuses because a headless run cannot ask a person for approval. A one-off prompt needs Full access from the person's saved setting or its caller's existing grant; a prompt cannot grant itself access.

Antigravity keeps headless and one-off runs in its own session history. Clubhouse does not read, rewrite or delete that history.

Clubhouse tools are available in Antigravity headless runs, including helpers and agent-owned Action quick steps. Calls follow the normal Clubhouse grant policy. A grant set to Ask first waits for the person’s approval; Full access in Antigravity does not answer it.

## Supported interfaces

Google's [FAQ](https://antigravity.google/docs/faq/), checked on 2026-12-04, permits third-party interfaces to the unmodified Antigravity runtime, including [ACP](https://antigravity.google/docs/ide/extensions/acp/), tools or subagents of another harness, and headless CLI use. It prohibits direct use of Antigravity credentials outside that runtime, using the harness as a raw model proxy, and sharing, pooling or reselling individual entitlements. Violations may suspend Antigravity access, without affecting the broader Google account.

The FAQ does not explicitly address unattended or scheduled use. Clubhouse uses the unmodified CLI and its supported interfaces, with no model proxy, credential reuse or internal Antigravity APIs.

Plan limits come only from the free `agy usage --json` command. Clubhouse does not rotate or switch accounts.

## Your Antigravity profile

Antigravity keeps its settings, sign-in, sessions and global customizations under `~/.gemini`. Clubhouse does not isolate them, so every Antigravity agent shares your account, your quota and your global rules, skills, hooks and MCP servers. Clubhouse never writes to `~/.gemini`.

What Clubhouse adds goes in the agent's own folder:

| File | Used for |
|------|----------|
| `AGENTS.md` | The agent's managed instructions |
| `.agents/skills/` | Managed skills |
| `.agents/mcp_config.json` | The Clubhouse MCP connection |
| `.agents/hooks.json` | Status hooks, on macOS and Linux |

On Windows Clubhouse writes no hooks, because Google does not say which shell runs a hook command there. Clubhouse reads the terminal screen instead, and shows Idle, Working, or that Antigravity is waiting for folder trust, sign-in or a permission. Idle appears once the screen has stayed still for a few seconds. It doesn't recognize a question Antigravity asks you. A resumed agent always continues the most recent session in its folder.

Annex shows chat conversations from the ACP events Clubhouse records, including recorded chat after the agent stops. In the CLI view, Annex relays the host’s CLI screen. A CLI transcript and Antigravity’s native session history are unavailable; Annex says so instead of treating an empty history as an empty conversation.

Resume uses the session id a hook reports, and otherwise the most recent session in the agent's folder. Clubhouse does not list or read your Antigravity sessions or transcripts, and nothing under `~/.gemini` is scanned.

Your own entries in these files are kept, and Clubhouse restores them when the agent stops. If one of these files already has a `clubhouse` MCP server or a `clubhouse-status` hook that Clubhouse did not add, or your global Antigravity MCP settings name a `clubhouse` server, the agent does not start and says why. In chat and the CLI view, an agent also stops with a reason if its Clubhouse MCP connection does not sign in to Clubhouse soon after it starts. Antigravity also reads rules from parent folders, so a rules file above the agent's folder can apply too.

## Models and effort

The helper catalogue lists the exact model ids reported by `agy models`. Chat uses the model choices its ACP configuration advertises. On 1.5.25, Chat's list can be narrower than the CLI catalogue. A saved model that the chat session does not offer refuses to start with a reason; it does not silently use another model. See [models](https://antigravity.google/docs/models/).

Helper starts can choose an exact model id from `list_models` and a separate `effort`: `low`, `medium`, `high`, `xhigh` or `max`. Antigravity receives that value through `--effort`; the model id stays unchanged. When the catalogue advertises a smaller effort set for that model, that set applies. Chat uses only the model and effort choices its ACP session advertises.

Legacy model choices in chat can change only while the agent is idle. Clubhouse confirms the choice by reload readback over ACP, and does not add the replayed conversation to chat. A failed confirmation shows the reported current model or an unknown model and refuses the change. An unsettled model change or incomplete reload needs you to stop and reopen chat; Clubhouse does not retry or restart it automatically. Effort-only changes keep their existing behavior.

Context-window selection is not supported by Antigravity CLI. Clubhouse shows that limitation explicitly; it does not invent a size or pass an undocumented flag.

## Access levels and Auto

Antigravity agents offer Plan, Ask first, Auto-accept edits and Full access, in chat and in the CLI view. There is no Auto level. Antigravity has its own Auto mode, which Google's [CLI reference](https://antigravity.google/docs/cli/reference/) says is not available for business or enterprise accounts, and Clubhouse does not map an Access level to it.

Smart routing can choose Antigravity for helpers when it is enabled, signed in and its weekly usage is readable.

## Using an API key

Antigravity can use a Gemini API key. Google's [install guide](https://antigravity.google/docs/install/) says you must set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and export `GEMINI_API_KEY` yourself. A key on its own has no effect, and `GOOGLE_API_KEY` or a `.env` file is not read. Clubhouse does not edit that file and does not store or pass on your key.

## If something goes wrong

- **Not found in Settings.** Make sure `agy --version` works in a terminal, then press **Check again**.
- **Chat says sign-in is needed.** Run `agy` once in a terminal, or `agy acp --login` over SSH, then retry.
- **Chat won't start.** Update `agy`. Google's changelog lists ACP fixes in most releases.
- **More detail.** `agy --version` shows the version. Antigravity writes ACP logs to `~/.gemini/antigravity-cli/log/acp-*.log`. A feedback report does not include the version, these paths or any log contents, so attach a log yourself if it helps. See **Logging and diagnostics**.

Antigravity may update itself. Google documents `AGY_CLI_DISABLE_AUTO_UPDATE=true` to turn that off, and Clubhouse does not set it.
