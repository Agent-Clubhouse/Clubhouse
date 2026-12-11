# Agents & CLIs

A CLI is the coding tool that runs your agents, such as Claude Code or Codex. It handles AI communication, tool calls, file operations, and output streaming. Each agent's **Runs on** setting picks the CLI it uses.

An orchestrator agent is a different thing. It's an agent that starts and manages helper agents. See **Orchestrated helpers**.

## Available CLIs

| CLI | Description | Status |
|----------|-------------|--------|
| **Claude Code** | Anthropic's CLI for Claude. Most complete Clubhouse integration. | Stable |
| **GitHub Copilot CLI** | GitHub Copilot's CLI. Best for GitHub-centric workflows. | Beta |
| **Codex CLI** | OpenAI's Codex CLI. Its own sandbox and approval settings. | Beta |
| **Antigravity CLI** | Google's `agy` CLI. Chat, terminal and Full access headless runs. See **Antigravity CLI**. | Experimental |

## Setup

1. Open **Settings > Agents & CLIs**
2. Turn each CLI on or off with its switch under **CLIs**
3. Clubhouse auto-detects installed binaries via PATH

Each CLI shows a dot and **Installed**, **Not found** or **Checking**. A CLI that isn't found can't be turned on until you install it.

You can't turn off the last CLI that is on.

## Smart routing

**Settings > Smart routing** holds the model and effort each difficulty (Minimum, Easy, Medium, Hard, Maximum) picks on Claude Code, Codex and Copilot, and the switch that lets orchestrators use Smart routing to pick Claude Code or Codex for each helper, with Copilot as a last resort unless you turn off **Allow Copilot as a last resort**. Any start that names a difficulty uses these presets. Press **Check again** after signing in to a CLI to update its models and limits. See **Orchestrated helpers** for how Smart routing chooses.

## Chat and Terminal view

Agents open in Chat by default, and Terminal view stays available for every CLI.

- **View**, under each CLI, chooses Chat or Terminal for that CLI's agents. One agent can override it with its own **View** setting. Chat needs a supported CLI version; until then that CLI's agents open in Terminal.
- **Chat view** in the **Chat** section turns chat off for every agent. With it off, all agents use Terminal view, whatever a CLI or agent has saved, and those saved choices apply again if you turn it back on. Agents already running stay as they are until they sleep.
- **Rich chat content** in the **Chat** section shows images agents return, links, file chips with previews, and GitHub references with a hover card. Images from the web load only when you click them, and GitHub details load through the gh CLI only when you hover one. Chats opened after a change use the new setting.

While **Rich chat content** is on, paired phones (Clubhouse Go) can read any file your user account can read on this computer, up to a size limit, without another prompt. Turn it off to stop that. It applies only when Annex is on and a phone is paired.

## Defaults

- **Default access** is where new agents and quick agents start. A CLI that doesn't have that level starts at the nearest lower one.
- **Sleep idle chat agents after** puts a chat agent to sleep after that long with no turn. An agent can set its own with the **Auto-sleep** row in its Settings card. Agents in a group project with polling on stay awake.
- **Prompt for session name when an agent sleeps** asks you to name the session when a durable agent goes to sleep. Each project can override it.

## Capability matrix

| Capability | Claude Code | Copilot CLI | Codex CLI | Antigravity CLI |
|-----------|:-----------:|:-----------:|:---------:|:---------------:|
| Headless mode | Yes | Yes | Yes | Yes (Full access; Clubhouse grants still apply; see **Antigravity CLI**) |
| Structured output | Yes | Yes | Yes | No |
| Hooks | Yes | Yes | Yes | Yes on macOS and Linux, no on Windows |
| Session resume | Yes | Yes | Yes (resume by id when Clubhouse knows it, else `--last`, the most recent) | Yes (by hook-reported id, else most recent in folder) |
| Permissions | Yes | Yes | Yes (sandbox) | Yes |

### Hook server

**Hook server**, under each CLI that supports it, receives hook callbacks from agents in Terminal view, such as permission requests and tool events. Agents in Chat use the CLI's own protocol for status and approvals. Running agents need a restart for a change to take full effect.

### Codex hooks

The **Hook server** setting is off for Codex by default. When you turn it on, Codex asks you to approve Clubhouse's hooks once: run `/hooks` in a Codex agent's CLI view and trust them. The approval holds across launches and for every Codex agent, including the Dispatcher. Until then, Codex skips the hooks, so permission requests and tool events from Codex agents don't reach Clubhouse.

Clubhouse passes these hooks when it starts Codex. It doesn't add files to the agent's folder or change your Codex config.

## Per-project selection

Each project can use a different CLI. To choose it, set **Runs on** on the project's **Agents & CLIs** settings page. Only CLIs that are turned on and installed appear as options.

## Model selection

Each CLI has its own model list, which follows the account it's signed in to. If models are missing:
- Update the CLI to the latest version
- Sign the CLI in again, then press **Check again** in **Settings > Smart routing**
