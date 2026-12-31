# Usage attribution

For session context fill and observed compaction, see [Context, turn and compaction telemetry](context-telemetry.md).

Where token use goes, per agent, from what providers report. Two parts:

- **In the app, going forward:** `core:usage` log lines
  (`src/main/services/agent-runtime/usage-attribution-log.ts`). Every chat
  agent writes one line per finished turn: the Dispatcher, orchestrators,
  helpers, quick agents and plain agents, on any provider. The same turns are
  kept in a durable usage store (below), which totals are read from.
- **After the fact, Codex only:** `scripts/codex-usage-summary.mjs` reads the
  rollout files Codex keeps under `~/.codex/sessions`.

## The log lines

They go through `appLog` to the local diag tier, so the Logging settings
decide whether they are written (logging on, the `core:usage` namespace on,
level `info` or lower) and how long they are kept (the retention tier). They
are never exported. The diagnostics a feedback report carries keep only
catalogued lines, and `core:usage` has no catalog entry, so its lines are
dropped there too. Telemetry consent and export are not involved.

### The usage store

The diagnostic log rotates by size, so other namespaces' lines can push usage
out within hours. Each finished turn or run is therefore also kept in
`~/.clubhouse/usage/usage-YYYY-MM-DD.jsonl`, one file per UTC day
(`src/main/services/usage-attribution-store.ts`).

- **Logging settings.** It is written only while `core:usage` lines would be:
  logging on, the namespace on, level `info` or lower. Turning any of those off
  stops it. The Logging retention tier does not apply to it.
- **Retention.** 90 days, by date only, so the log's
  2,000-lines-an-hour cap and byte budget don't drop turns here. Old files are
  removed at startup and daily, also with logging off, and never read. Turning
  logging off keeps the rest; delete the folder to clear them.
- **Content.** A fixed list of the fields below: ids, provider, model, effort,
  role, provenance and counts. A text must be one short token with no slash,
  backslash or space, and pass the log's redaction unchanged. A model id may
  have one slash, after a known vendor (`github-copilot/gpt-5`; the list is
  `MODEL_VENDORS`). Any other text is
  left out and reads as `unknown`. No prompt, path or credential. It is never
  exported.
- **Files.** The folder and files are private to the user. A link, a file with
  a second hard link, or anything but a plain file is refused, by the app
  (reads, writes and removal) and the script. On macOS and Linux both must also
  belong to the user, files are opened with `O_NOFOLLOW`, and what was opened
  must be what was checked (device and inode). Windows has no owner, device or
  inode check, so a file swapped between the check and the open isn't detected.
- **Writes.** Each turn is flushed to disk. A day file holds at most 256 MB,
  about 400,000 turns: a turn past that is not kept, and counts as a break.
- **Session totals** and session starts stay in the log only.
- **`tracking.json`** holds the time since when recording has had no known
  break. When a write fails, it is replaced at once by a note that recording
  broke. When a turn ends while recording is off, nothing is written: the file
  is removed, if there is one. The time starts again at the next recorded turn.
  A marker that is damaged, dated in the future, missing beside day files, or
  from an unknown version counts as a break.

Each line carries:

| Field | Meaning |
| --- | --- |
| `recordId`, `at` | One id and one time per turn, the same in the log and the store (as the line's `ts`), so a turn read from both counts once and on one day. Lines from before they existed have neither |
| `agentId`, `role`, `parentAgentId`, `projectId` | Who used it. The project is named by its Clubhouse id; no line carries a path. `role` is `dispatcher`, `helper`, `orchestrator`, `quick`, `agent` or `unknown`. `unknown` (with no parent) means the agent config hasn't been read yet; it is looked up again on the next line |
| `sessionId`, `nativeSessionId`, `resumed` | The Clubhouse chat session, the provider's session or thread id, and whether this run continues an earlier native session |
| `driver`, `provider`, `model`, `effort` | `unknown` when not established. A model change that names no effort (a model without effort levels, or a Codex server reroute) leaves effort `unknown` rather than carrying the earlier one |
| `kind` | `turn`: one finished turn. `final`: a session's running total when it ends |
| `input`, `cachedInput`, `cacheWrite`, `output`, `reasoning` | Tokens, in the convention below. A figure the provider didn't report is absent |
| `source`, `scope`, `dedup`, `completeness`, `baseline` | Provenance, from `RunUsageTracker` (`src/main/telemetry/helper-usage-accounting.ts`) |

To total usage, add the `turn` lines. `final` lines are a cross-check. A
resumed session's final line (`baseline: lifetime`) includes earlier runs.
Never add final lines to turn lines. A turn id is logged once. Lines are
capped at 2,000 an hour; anything over the cap is counted and logged when the
hour turns.

### Totals

```
node scripts/usage-rollup.mjs [--by day,provider,role,agentId] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--dir <log folder>] [--store <usage folder>] [--json]
```

- **What it reads.** The usage store and the `core:usage` lines in `~/.clubhouse/logs/telemetry-*.jsonl`, nothing else. With `--dir`, only that log folder, plus `--store` if given.
- **How it adds.** It sums the turn lines (`src/shared/usage-rollup.mjs`). Session totals are counted but never added. A turn read twice is added once, by its `recordId`. An older line is told by agent, session, turn id and time: Claude and Copilot number turns from 1 again when a session resumes, so the turn id alone would drop a resumed session's turns as repeats. A line with neither id is added too, but counted in `turnsWithoutId`, since a repeat of it can't be detected.
- **Unknown stays unknown.** A figure no turn reported is `null` in `--json` and `unknown` in the table, never 0; a reported 0 stays 0. `noLines` (or the message without `--json`) means no turn line was found, not zero use. Unreadable usage lines are counted in `malformed`.
- **What it shows separately.** Total, uncached and cached input, cache writes, turns that reported no usage, the turns missing each figure, and the turns per source.
- **Grouping.** `--by` picks any of `day`, `provider`, `driver`, `model`, `effort`, `role`, `agentId`, `parentAgentId`, `source` and `project`.
  `project` is `dispatcher` for the Dispatcher's own turns, else `project:<id>` with
  the project id recorded on the turn, else `unattributed`. It is never inferred from
  a path, a worktree, a parent or an agent's current project.
- **Limits.**
  - It covers only what the logging settings let through and retention kept.
  - Turns from before the usage store are covered only if they fit the
    recorder's diag budget and their log file is still there.
  - A day with logging off reads as no turns, not as zero use.

### Helper evals

A helper's own record also keeps what it used, read from the usage store at
hand-off and disposal. See [Helper evals](helper-evals.md).

### Settings › Usage

The Usage page (`src/renderer/features/settings/UsageSettingsView.tsx`) shows
the same totals inside the app, for today or the last 7 days (UTC). The main
process reads them from the usage store and the local log through the same
aggregator (`src/main/services/usage-summary.ts`).

- **Coverage.** `coverageStart` is the UTC day from which history has no known
  hole, and can be before `since`. `partialHistory` is false only when the
  store has recorded every turn since the start of `since` and is still
  recording. When it is true, totals are a lower bound. A day with no turns while recording was on is
  covered. Turns logged before `coverageStart` still count when they fall in
  the period.
  - For the time before the store began, the logs can move `coverageStart`
    earlier, but never make a period whole: logging turned off, or a log run
    deleted whole, leaves no trace. Only finished turns count, from after the
    last missing file, dropped-line notice or unreadable usage line.
  - A stored day with a damaged line or a file that can't be read still counts
    what is readable, but history then starts the day after it.
  - `read_provider_usage` returns both fields too.

- **Plan limits.** One row per provider descriptor, with providers whose
  limits can't be read (GitHub Copilot) last. A provider whose descriptor says
  `quota: 'reader'` shows one bar per window of its token-free reading:
  "62% used", and "Resets <day and time>". Antigravity's model groups are
  named once over their windows. Every other provider, and a limit never read,
  shows "unknown", never a percentage.
  - **Pace.** A tick marks the share of the window already gone, where used
    would be at an even pace. Only a window whose length and reset are known
    has one (`src/shared/quota-pace.ts`).
  - **On opening.** The page shows the limits it last showed, with their age
    ("as of 2m ago"), and asks each CLI again. A read that fails keeps them. A
    login that reports no plan limits clears them. Each window is compared by
    its own reading time, so an older answer arriving late changes nothing
    newer. The age shown is the oldest window's.
    This cache is in the window's local storage: window names, percentages and
    times.
  - **Projection.** From the readings of the last 2 hours and the last 24
    hours, one line each: how early the limit is reached at that rate, or how
    much is left at reset. A lookback needs at least 3 readings of the same
    window, spanning 30 minutes (2 hours) or 6 hours (24 hours), the newest no
    older than 30 minutes. Otherwise the page says nothing, and a line goes
    away on an open page once its newest reading passes that age.
  - **Readings kept.** `usage-quota-history.json` in the app's data folder
    holds time, percent used and reset time per provider and window, for 25
    hours. It is written when a limit read finishes or a chat session reports
    limits; there is no timer. It doesn't depend on Logging and is never
    exported.
- **Tokens used.** One row per enabled provider, also when nothing was
  logged. A row has turns, input (with cached, and cache writes when
  reported), output and reasoning. A figure no turn reported reads "unknown",
  and a row whose turns reported nothing reads "token usage not reported".
  When only some turns reported a figure, the row says its totals are partial
  and how many turns left it out.
  A provider with no lines reads "No usage logged", and says so when usage
  recording is off.
  Turns whose line had no turn id are named too ("N turns had no id and
  may be counted twice"), since a repeat of one can't be detected.
- **Refresh.** One request asks each CLI for its limits again and reads the
  tokens, roles and dates again for the selected period. An answer for a
  period no longer selected changes only the limits.
- **Cost.** The page reads only files from the period and parses
  only lines stamped within it. It makes one pass for the provider and role
  rows.
- **By role.** Turns by role, covering the Dispatcher, orchestrators,
  helpers, quick agents and other agents.
- **By project.** One row per recorded project under Tokens used, most tokens first
  (`UsageByProject.tsx`, `src/shared/usage-projects.ts`, scenarios in
  `specs/usage-by-project.feature`). Each provider's rows come from the same pass;
  the page adds up those of the providers Tokens used lists, so the totals agree.
  - **Figures.** Tokens are reported input plus output; cached input, cache writes
    and reasoning are parts of those. "New input" is input less cached input, given only
    when the same turns reported both. A row where some turn left input or output out
    reads "At least". A row's percentage, and its bar, are its share of the reported
    tokens; there is none when that is unknown or zero.
  - **Roles.** Opening a row gives exact figures by role, which add up to it. "Mostly
    helpers (66%)" shows only when one of several roles used more than half and no
    turn left tokens out.
  - **Names.** They come from the local project list. A project no longer in it reads
    "Unavailable project" with part of its id. Names two rows share get part of theirs too.
  - **Turned-off providers.** Summary leaves out their earlier turns, as Tokens used
    does, and names them when they have some in the period. By role still counts them.
  - **Privacy.** Project rows are left out of what a paired computer or phone gets,
    and of `read_provider_usage`.
- **No lines for the period.** The page says so, and says whether the
  logging settings let usage lines be written. It never shows zeros.

### Not covered

- **Terminal (TUI) agents** publish no chat events. When a terminal run ends,
  Clubhouse reads that run's usage from the CLI's own session file and logs
  one `kind: run` line (`driver: terminal`, `src/main/services/terminal-usage.ts`).
  - **What it reads.** Claude Code `assistant` usage, once per message id.
    Codex `token_usage_record` usage, once per response id, plus model and
    effort from `turn_context`. Ids, times, model, effort and counts only:
    no text, and no model call.
  - **Which file.** The session captured at exit, located by the provider's
    own `transcriptPath`.
  - **Which lines.** Only lines stamped within the run, so a resumed
    session's earlier runs are left out. The file is read backwards from its
    end, up to 256 MB. A run bigger than that is marked `partial`.
  - **Back-to-back runs.** For each session, Clubhouse remembers the last
    line a run counted and the ids it counted (in memory, for this app run).
    So a resume or restart closer than the slack doesn't count those lines
    again.
  - **Weak session ids.** A session id only scraped from the terminal's
    output isn't trusted to pick a file. The run is logged as
    `scraped_session_id`.
  - **When there are no figures.** `coverage` says why:
    - `not_supported`: Copilot and other CLIs, whose files aren't read.
    - `no_session`: the run's session wasn't found.
    - `no_usage`: the file was read, but nothing fell in the run.
    - `scraped_session_id`: see above.
    - `read_failed`.
  - **Dedup.** Claude lines dedupe by `message_id`, Codex lines by
    `response_id`.
  - **Long lines.** A line over 16 MB is dropped as it's read.
- **Headless runs** (`codex exec`, `claude -p`) are not chat sessions. Each
  run logs one `Usage turn` line of `kind: run`, `driver: headless`
  (`src/main/services/headless-usage.ts`), which the rollup adds like a turn.
  - **Figures:**
    - Claude: per message id, cache reads and writes joined to input.
    - Codex: each `turn.completed`, with cached input and reasoning kept as
      parts of input and output.
    - A result's own total is used only when nothing else reported.
  - **Requested settings.** Provider, model and effort are what the run was
    started with (`requested: true`), not a provider report.
  - **No usage.** A run that reported none is `completeness: none`.
  - **Display.** The transcript summary (`src/shared/headless-transcript.ts`)
    and the run view keep a side no event reported absent. The view shows
    "Not reported" or "unknown" for it, never 0.

Terminal runs, headless runs, transcript summaries and run timelines share the
readers in `src/shared/provider-usage.ts`. Claude's input total is reported
only when `input_tokens` is present and valid; its cache reads and writes then
join that total. Cache counts alone remain available as parts, with total
input unknown. Codex's input already includes cached input; cache writes and
reasoning are retained as parts and never added to input or output again.

This rule replaces the cache-only lower bound previously shown as total input
by the terminal reader, summary and timeline (#4494). Saved usage log records
and exports keep their existing schema and recorded values: no migration
rewrites them. Replaying a raw provider transcript uses the shared rule.

## Adapter contract

Any chat driver whose protocol reports usage gets attribution by publishing
these chat events. The contract is in `src/shared/chat/events.ts`
(`TokenUsage`, `usage`, `turn_ended`).

- **Units.** Tokens, as the provider counts them. Never derive a token figure
  from cost, context fill or a limit's utilization. A protocol that only
  reports those (ACP `usage_update`: context size and cost) sends them as
  `context` and `costUsd`, with no `tokens`.
- **Input and cache.** `input` is the whole input, cache reads and writes
  included. `cachedInput` and `cacheWrite` are parts of it. If the provider
  reports input without cache (Anthropic does), add the cache figures in.
- **Reasoning.** `reasoning` is the part of `output` spent reasoning, not an
  extra amount on top of it. `total` is the provider's own total, if it
  reports one.
- **Missing or unsupported.** Leave the field out. A turn with no figures
  ends with no `usage`, and is logged as `completeness: none`, not as zeros.
- **Turn or running total.** A turn's own figures go on `turn_ended.usage`,
  or on a `usage` event with `scope: 'turn'`. Running totals go on `usage`
  with `scope: 'session'`, with a `threadId` when the provider keeps one per
  thread, and a `subagentId` when the total is a subagent's own. A running
  total is never also reported as a turn's figure.
- **Provenance.** Set `turn_ended.usageSource`:
  - `provider_turn`: the provider's own figure for the turn.
  - `summed_calls`: your sum of its per-call figures.
  - `cumulative_delta`: your difference of its running totals.

  The four existing drivers have known methods and may leave it out. Any
  other driver that leaves it out is logged as `source: unknown`.
- **Scope.** Set `coverage: 'main'` or `'inclusive'` only when the protocol
  says whether subagents are included. Otherwise leave it out
  (`unscoped`).
- **Resume and reset.** Set `session_started.resumed`. A running total that
  goes down is treated as a reset or compaction, and no delta is claimed
  across it.

| Driver | Turn figure | Running total | Source |
| --- | --- | --- | --- |
| Claude Agent SDK | Result `usage` (main loop, `scope: main`) | Per-model totals | `provider_turn` |
| Codex app-server | Difference of `thread/tokenUsage/updated` totals | Per thread | `cumulative_delta` |
| Copilot SDK | Sum of `assistant.usage` calls | Sum over the session | `summed_calls` |
| ACP (provider-neutral) | None in the pinned schema | None (context and cost only) | `unknown`, `completeness: none` |

## Codex rollout summary

```
node scripts/codex-usage-summary.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--dir <sessions>] [--json]
```

- **Codex only.** It reads `session_meta` (id, cwd, subagent parent),
  `turn_context` (model, effort) and `token_usage_record` lines, and never
  prints text, tool input or output, or instructions.
- **Counting.** Each record is one model response, counted once by its
  `response_id`. Records are grouped by their own UTC day, so a thread
  resumed on a later day counts on that day.
- **Agent.** The agent is named from its working folder: the
  `.clubhouse/agents/<name>` folder, or `Dispatcher` for
  `.clubhouse/dispatcher[-chat]`. Helper-to-parent links are not in rollouts.
- **Output.** Cached input is reported separately from uncached input. Raw
  tokens are never converted into plan percentages.
- **Cross-check.** The positive differences of each file's `token_count`
  running totals come out slightly under the records, about 0.8% on
  2026-11-17..23.

### Asking the Dispatcher about quota (#4344)

`read_provider_usage` is a local read for the enabled Dispatcher and its chat,
using the existing `settings.app.read` app grant. `days` is 1 or 7 (default 7),
the same UTC periods as Usage settings. No remote-machine argument is added.

The tool calls `readUsageSummary` once. That service uses `readProviderQuota`,
including Smart routing's shared five-minute cache, one in-flight read per
provider, failure backoff and normal read budget. It does not force refresh,
call the model catalog, change routing, add credential reads, or add polling.
A normal cache miss may perform the same token-free quota read as Usage settings.

The version 1 DTO exposes descriptor provider IDs, numeric local logged usage
counts, and quota states, reasons, source and evidence `asOf`. `readAt` is the
local summary snapshot time; it does not make old provider evidence fresh.
The weekly window is the all-models limit. Separate model windows include Fable,
Opus, Sonnet and Haiku when reported; unknown public model-family labels are null,
with their numeric windows retained. No model window is invented when absent.
Used and remaining percentages are explicit: remaining is the complement of a
reported used percentage, not an absolute token/credit allowance or a prediction.
A missing percent stays null even if the provider reports the limit reached.
Reset times are provider-reported ISO times or null. Unknown, unsupported, stale,
unreadable and unlogged values stay explicit; absent usage is never zero use.
Local log counts are incomplete evidence, separate from provider plan utilization.

When the existing classifier marks a window incomplete, its missing or unusable
figures use reason `incomplete`, not `not_reported`. This preserves that the
window existed without guessing a stale, expired or invalid cause. The bounded
`quota.incompleteWindows` list contains only the four categories `weekly`,
`fiveHour`, `model` and `other`, never provider model labels. It also preserves
model/other omissions when fresh sibling windows remain. Fresh other-duration
figures are retained because the classifier does not identify which duration
the `other` marker describes.

Only selected numeric fields, closed enums and normalized dates are returned.
There are no credentials, account names/IDs, arbitrary provider labels, raw
responses, paths, role records, unknown-provider records or raw error messages.
Output is capped at 64 KiB, with at most 20 model and 8 other windows per provider;
`truncated` marks omitted windows. Unexpected errors return a fixed refusal.
