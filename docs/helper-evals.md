# Helper evals

One record per helper, from start to disposal: what it was asked, which model ran
it, what it used and how its work turned out (#5937). Records are written by
`src/main/services/helper-evals-store.ts` to `~/.clubhouse/helper-evals/`, kept
for 90 days, and never exported. The roll-up
(`src/main/services/helper-evals-rollup.ts`) groups them by task, difficulty,
provider, model and effort. It comes with `scribe_calibration_summary` when
`includeHelperEvals` is true.

Capture runs after `hand_off`, `dispose_helper` or the user's own disposal has
moved on. It never delays or fails them. A failure is logged as
`Device-local helper eval persistence failed`, without its message.

## What a helper used

`execution.turns`, `turnsWithoutUsage`, `tokens`, `tokenCoverage` and `usage` come
from the [usage store](usage-attribution.md#the-usage-store), added up by the same
roll-up as Settings › Usage.

- **When.** Read at hand-off and again at disposal. If a disposed helper's last
  line arrives later (a terminal run's is written after it exits), it is read once
  more, while the app is still running.
- **No double counting.** Each reading covers the helper's whole life and replaces
  the last one. Running totals are never added. If the store has since lost turns
  an earlier reading counted, those figures are kept and only newer turns are
  added.
- **Unknown is null, never 0.** Records from before this capture hold `turns: 0`
  with `tokenCoverage: none`. Read that as unknown too.
- **`turns`** counts finished chat turns. It is null when the helper ran in a
  terminal or headless: such a run is recorded as one line, whatever happened in it.
- **`usage.byModel`** splits the tokens when a wake moved the helper to another
  model. The roll-up still puts the whole record under the last model it was routed
  to, and says how many such records a group has in `multiModelRecordCount`.

| `tokenCoverage` | Meaning |
| --- | --- |
| `complete` | The helper is disposed, the store recorded its whole life without a break, and every turn reported input and output, subagents included |
| `partial` | Some figures. They are a lower bound; `usage.gaps` says why |
| `none` | No figures. Not zero use |
| `not_supported` | No figures, because the CLI doesn't report any |

A turn cut off before it finished reports nothing, and the store can't tell. So
`complete` means every finished turn.

| `usage.gaps` | Why the figures may not be the whole use |
| --- | --- |
| `no_store` | Usage was never recorded on this device |
| `not_recorded` | Recording was off, failed, or began after the helper did, or the helper is older than the store's 90 days |
| `damaged_day` | A day file has a damaged line or couldn't be read |
| `read_failed` | The last reading failed; the figures are from the one before |
| `history_lost` | Turns counted earlier are no longer in the store |
| `not_disposed` | The helper could still use more when this was read |
| `run_missing` | Fewer terminal or headless runs were recorded than the helper had |
| `no_turns` | No finished turn was found |
| `turns_without_usage` | Some turns reported nothing |
| `figures_incomplete` | Some turns left out input or output |
| `subagents_excluded` | The figures leave subagents out |
| `subagents_unknown` | The CLI doesn't say whether subagents are included |
| `repeats_unknown` | Some lines have no id, so a repeat can't be told |

`subagents_unknown` and `subagents_excluded` are the usual state for Codex and
Claude Code. To compare helpers on those, look for records with no other gap.

## What the parent reports

`hand_off` takes two optional facts only the parent knows. Neither is required,
and disposal never asks for them. Left out, they stay unknown.

- **`reviewRounds`**: how many review rounds the work took. A closeout report
  (`write_helper_closeout`) can also give it, but doesn't replace the parent's.
- **`verdict`**: `accepted`, `accepted_with_changes` or `rejected`. It is the
  parent's opinion, not a check of the work.

## Links

`outcome.artifacts` holds the pull requests, commits and branches the hand-off
names. A full GitHub URL is kept as it is, whatever its repository. "PR #12",
"PR 12", "PRs #12 and #13", "merged #12" and a note that says only "#12" become
pull requests in the helper's own repository, read from its git remote.

Anything unclear is left out: a bare "#12" beside other words, "fixes #12",
"after PR #12", "PR 2 of 3", or another repository's `owner/name#12`. So a missing
link doesn't mean there was no pull request.

## Blinding

Scribe's judge gets the blinded roll-up. `usage`, `verdict` and the links stay out
of it, because a gap, a model or a pull request could name what the labels hide.
