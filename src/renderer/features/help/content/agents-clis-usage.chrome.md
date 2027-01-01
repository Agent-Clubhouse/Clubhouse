# CLIs and usage

A CLI is the coding tool an agent runs on, such as Claude Code, Codex CLI or GitHub Copilot CLI. Each agent's **Runs on** setting picks its CLI. Turn CLIs on and off in **Settings > Agents & CLIs**. See [Agents and CLIs](#help:orchestrators) for what each one supports.

## Your account

Clubhouse uses the account each CLI is signed in to on this computer, with the environment Clubhouse starts in. There's one account per CLI. To use another account, sign the CLI in to it, or start Clubhouse with that CLI's own settings folder, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `COPILOT_HOME`. After signing in again, press **Check again** in **Settings > Smart routing** to update the CLI's models and limits.

## Model, effort and context

Each agent has a model and, where its CLI offers them, a reasoning effort and a context size. They're in the agent's settings and on its **Settings** card in **Details**.

- A change applies the next time the agent starts or wakes. While a managed agent runs, its settings say "Applies when it restarts".
- When what runs now differs from what it gets next, both show, such as "300K, compacts at 267K. Next start: 500K".
- Picking another model or CLI puts effort back to the CLI's default.
- The model list comes from the CLI itself, without spending tokens, and is kept for about ten minutes.

When a CLI adds models, or stops offering one a preset uses, Clubhouse tells you, with **Review Smart routing**.

## Changing an agent's CLI

Stop the agent first, then change **Runs on** in its settings. Clubhouse asks you to confirm, because the agent starts a new session on the other CLI the next time it wakes. Its session can't move to another CLI.

If an agent couldn't start, for example because its CLI isn't installed, its pane offers **Change CLI**.

## Versions

Clubhouse checks each CLI's version when chat starts. A CLI older than chat supports shows a note to update it, and its agents use Terminal until you do. A CLI newer than the version chat was tested with is noted only when something else goes wrong, to help explain it.

## Usage

**Settings > Usage** shows plan limits as each CLI reports them first, then usage stats: the tokens your agents used. It reads files on this computer only and spends no tokens.

- **Plan limits** shows each plan's limits for Claude Code, Codex CLI and newer Antigravity CLIs (via the free `agy usage --json` command). Older Antigravity CLIs show unknown. Clubhouse can't read the plan for Copilot CLI.
  - Each limit is a bar filled to the percent remaining, with when it resets underneath. The tick on a bar is even pace: the share of the window still to go. Fill short of the tick means you're using the limit faster than that.
  - If a CLI reports separate limits for model groups, Usage shows them all. Groups that have reached a limit appear last.
  - The page opens with the limits it last showed, marked with their age, and asks each CLI again.
  - With enough recent readings, a line says where the last 2 hours' or 24 hours' rate leads, such as "weekly limit reached ~2 days early" or "~20% left at reset".
- **Tokens used** covers **Today** or the **Last 7 days**.
- **By role** splits that between the Dispatcher, orchestrators, helpers, quick agents and other agents.
- **Usage ledger** breaks tokens down by time, provider, model, project, agent and session, and can import history from local provider files.
- Days and times are this computer's own.

Usage is recorded while **Record locally** is on in **Settings > Logging**, with the `core:usage` namespace on and **Minimum level** at info or debug. Terminal runs are read from Claude Code and Codex session files, so Copilot and Antigravity runs in Terminal aren't counted.

Usage records are kept in `~/.clubhouse/usage/` with no time limit unless you set **Retention** in the ledger, separate from the diagnostic logs and their rotation. When they don't cover the whole period, Usage says the totals are partial.

## Antigravity CLI (Beta)

Antigravity CLI is off until you turn it on in **Settings > Agents & CLIs**. Clubhouse never turns it on for you. When enabled and signed in, Antigravity can join Smart selection if its weekly usage is readable. See [Antigravity CLI](#help:agents-antigravity).

See also [Agents and CLIs](#help:orchestrators), [Durable agents](#help:agents-durable)
