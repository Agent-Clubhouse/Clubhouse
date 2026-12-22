# Logging and diagnostics

Clubhouse keeps one local record of what it does, in the log folder on this computer. Clubhouse never sends the log folder anywhere.

## Where the record is

The log folder is `~/.clubhouse/logs` (on Windows, `%USERPROFILE%\.clubhouse\logs`). **Settings > Logging** shows the full path. Click it to show the folder in Finder or File Explorer.

The record is a set of `telemetry-<start time>.jsonl` files. Each run of the app starts a new file, and so does turning recording off and on or changing the telemetry settings below. A file that reaches 2 MB continues in `.1.jsonl`, `.2.jsonl` and so on.

## What's in it

Each line is one JSON record. Its `t` field says what kind it is.

| `t` | What it holds |
|-----|---------------|
| `diag` | Diagnostic lines: what Clubhouse and its plugins log, with a namespace, a level, a message and details |
| `span`, `event`, `exception`, `metric` | Telemetry signals: how long each flow took, how it ended, error types, and per-minute metric totals |
| `session` | The first line of a run: app version, platform, layout and detail level |
| `dropped`, `evicted` | Counts of lines that were dropped or deleted to stay within the limits below |

**Diagnostic lines** keep file paths, error messages and session ids as written, so they are useful for debugging. They are not anonymized. Before a line is written, your home folder is replaced by `<home>`, and prompts, chat messages, tool and command arguments, environment values and secrets such as tokens and API keys are replaced with a placeholder where Clubhouse can recognize them.

**Telemetry signals** hold the same anonymized data that telemetry export would send. They never contain prompts, terminal output, file paths, names or error messages, and ids are hashed.

## Before you share a file

Check a file before you share it, because its diagnostic lines can include file paths and error text. To keep only the anonymized signals, remove the diagnostic lines first.

On macOS or Linux:

```
grep -v '"t":"diag"' telemetry-<start time>.jsonl > signals-only.jsonl
```

On Windows, in PowerShell:

```
Get-Content telemetry-<start time>.jsonl | Where-Object { $_ -notmatch '"t":"diag"' } | Set-Content -Encoding utf8 signals-only.jsonl
```

## Quick setup

Recording is on by default. In **Settings > Logging**:

- **Record locally** turns the whole record on or off. While it is off, nothing is written and telemetry export has nothing to send.
- **Minimum level** and **Namespaces** choose which diagnostic lines are written. They don't affect the signals.
- **Record telemetry signals** turns the signals on or off. With it off, only diagnostic lines are written.
- **Telemetry detail** sets how much the signals cover. **Standard** (the default) covers flows, errors and metrics. **Detailed** also records each IPC call and agent tool call.

## Log levels

| Level | Use for |
|-------|---------|
| **Debug** | Maximum detail, such as internal state, timing and event traces |
| **Info** | Standard operations, such as agent starts, project loads and plugin activations *(recommended default)* |
| **Warn** | Potential issues, such as deprecated API calls and failed background fetches |
| **Error** | Operation failures, such as crashed agents and plugin load errors |
| **Fatal** | Critical failures that may require a restart |

## Namespaces

Settings lists every namespace Clubhouse writes to, plus any plugin namespaces (`plugin:<id>`) seen this run. Turn one off to stop writing its diagnostic lines. Some common ones:

| Namespace | Covers |
|-----------|--------|
| `core:startup` | App launch and initialization |
| `update:check`, `update:download` | Auto-update checks and downloads |
| `core:git` | Git commands |
| `core:agent`, `core:pty`, `core:headless` | Agent spawn, terminal sessions and exits |
| `core:chat` | Chat sessions and their drivers |
| `app:chat` | The chat view: when it stops or resumes following the bottom, and moves of more than a screen that no scroll caused. These lines hold positions and sizes, never message text. To find them, search the record for `"ns":"app:chat"` |
| `core:orchestrator` | Orchestrator CLI communication |
| `core:plugins` | Plugin discovery and loading |
| `core:safe-mode` | Crash-loop detection and safe mode |
| `core:feedback` | Feedback capture and delivery |

## Limits and retention

Diagnostic lines have a budget of 2 MB an hour. When it runs low, debug lines are dropped first (past half the budget), then info lines (past 80%). Warnings and errors use the rest. A `dropped` line counts what went.

Each run keeps its newest 10 MB. Past that, the oldest file of the run is deleted and recording continues, so the most recent part of a long run is kept. An `evicted` line says how many files and bytes went.

The retention tier sets how long files are kept and how much space they can use in total:

| Tier | Duration | Max size |
|------|----------|----------|
| **Low** | 3 days | 50 MB |
| **Medium** | 7 days | 200 MB |
| **High** | 30 days | 500 MB |
| **Unlimited** | No expiry | No cap |

Retention runs at startup (even with **Record locally** off), when recording starts, every hour while recording, and each time a file reaches 2 MB and continues in a new one. The oldest files are deleted first, and a file that Clubhouse is writing is never deleted. It also deletes the `session-*.jsonl` logs that earlier versions wrote to the same folder. The Antigravity CLI writes its own `antigravity-acp-*.log` files there. The tier applies to those separately, and each is kept for at least an hour after it was last written to.

The token counts in **Settings > Usage** are also kept in their own folder, `~/.clubhouse/usage/`, for 90 days by date. The retention tier and log rotation don't apply to it.

## Dispatcher telemetry export settings

Ask the Dispatcher to read or change Application Insights or OTLP export with `get_telemetry_export` and `update_telemetry_export`. Reads show the destination host, detail level, on/off, health, and whether credentials are set. Credentials are write-only: no connection string, instrumentation key or header value is shown back, including masked fragments. Keep credentials out of chat and memory.

Every change and connection test waits for your own tap in **Needs you**, even when **Change app settings** is set to Allow. Review the real recipient hosts and any telemetry consent or weak-storage warning before approving. HTTPS is required except for a loopback collector on this computer. Tests send a test event only to an enabled destination. These tools don't start a history send. Recorded history is sent only for events recorded as exportable. Each history send stays tied to its approved destination. Changing or turning off a destination stops any history send to it. Continuing requires a new **Send**. Turn off **See app settings** or **Change app settings** in Dispatcher abilities to stop the corresponding access.

## Sending recorded history to a new destination

When you turn on a telemetry destination under **Telemetry export** in **Settings > Logging**, Clubhouse can offer to send it the history this computer already recorded. It's never sent unless you choose **Send**.

- **Choosing how much:** pick the last day, the last 7 or 30 days, or everything kept. The record's retention limits still apply.
- **What goes:** the destination's detail level and filters apply. Diagnostic log lines never leave this computer.
- **What doesn't:** history from before your telemetry ID was last reset isn't sent. Neither is history the destination already received, so turning it off and on again never sends anything twice.
- **When it's offered:** right after you turn a destination on, until you choose **Not now** or close Clubhouse. It isn't offered at startup or when Feedback turns telemetry on for you.
- **Stopping and resuming:** **Cancel** stops partway through. If sending stops, **Send the rest** picks up where it left off, in the same window you first chose, until you close Clubhouse.
- **Where it's offered:** for the Application Insights and OTLP destinations, never for Feedback. Application Insights gets spans and events only, not metrics: it would stamp old metrics with today's time.
- **Application Insights has to be reachable.** History is sent only while Application Insights is receiving live data, and sending stops if it stops receiving. Batches it can't take wait in its offline queue, which holds at most 20 MB for up to 48 hours, so history never pushes that queue past its limits.

## Feedback reports

A feedback report never includes the log folder. The review step can attach recent diagnostics, and shows every line before you send. They come from memory, so they work with **Record locally** and telemetry export off. They cover the last 30 minutes, at most 200 lines and 48 KB, and only connection, agent and chat events from a fixed list. Each line is a fixed event name with a few values, and ids are replaced by a short hash. Log messages, paths, project names and chat content are left out, and a warning or error outside the list keeps only its namespace, level, time and a one-word failure type.

Clear **Include recent diagnostics** to leave them out. Depending on your feedback connection, they're saved and sent with the report, or they travel separately and are kept for 30 days, even if the report is deleted. The review step says which. Diagnostics sent separately can be lost if Clubhouse quits before they're sent. The report records what happened to them: queued, left out, or none available with the reason.

Each report has an id, and Clubhouse writes that id to a `core:feedback` diagnostic line when the report is saved and again when it is delivered. These lines are at the info level, so they are written while **Record locally** is on, the `core:feedback` namespace is on, and **Minimum level** is info or debug. If a maintainer asks for your record of a report, they find the matching lines by its id and the time you sent it.

## Common diagnostic scenarios

| Problem | Configuration |
|---------|--------------|
| Startup crash | Debug level + `core:startup` |
| Agent misbehavior | Info level + `core:agent` + `core:orchestrator` |
| Plugin issue | Debug level + `core:plugins` + the plugin's `plugin:<id>` |
| General monitoring | Info level + all namespaces + Medium retention |
