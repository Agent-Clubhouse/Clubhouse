# Helper evals

One record per helper, from start to disposal: what it was asked, which model ran
it, what it used and how its work turned out (#5937). Records are written by
`src/main/services/helper-evals-store.ts` to `~/.clubhouse/helper-evals/`, kept
for 90 days, and never exported. The roll-up
(`src/main/services/helper-evals-rollup.ts`) groups them by task, difficulty,
provider, model and effort. No tool or screen returns it now: only Scribe's judge
did, and that is gone. The roll-up, its blinding and the search for later fixes are
kept without a caller on purpose until #5937 decides what uses them: don't remove
them as dead code.

Capture runs after `hand_off`, `dispose_helper` or the user's own disposal has
moved on. It never delays or fails them. A failure is logged as
`Device-local helper eval persistence failed`, without its message.

A helper deleted along with its orchestrator, or while its changes are kept as a
patch, doesn't have its record closed: it stays without a disposal time.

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

`complete` can still miss use in these cases:

- **A CLI that crashes in the middle of a turn.** The turn is recorded with the
  figures seen so far, as if it had finished: the store keeps no outcome.
- **A turn stopped before the disposal**, for example when the helper was put to
  sleep while working. Only a turn the disposal itself cut off is noted.
- **A turn recorded while the store was being read**, if the store loses an older
  one before the next reading.

| `usage.gaps` | Why the figures may not be the whole use |
| --- | --- |
| `no_store` | Usage was never recorded on this device |
| `not_recorded` | Recording was off, failed, or began after the helper did, or the helper is older than the store's 90 days |
| `damaged_day` | A day file has a damaged line or couldn't be read |
| `read_failed` | The last reading failed; the figures are from the one before |
| `history_lost` | Turns counted earlier are no longer in the store |
| `not_disposed` | The helper could still use more when this was read |
| `run_missing` | The runs and chat sessions recorded don't match how often the helper was started. A resumed chat keeps its session, so a woken helper usually has this with nothing missing |
| `turn_cut_off` | The helper was in the middle of a chat turn when it was stopped to be disposed |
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
  If the helper is woken, the earlier count no longer stands: a later closeout
  replaces it, and a hand-off without one drops it.
- **`verdict`**: `accepted`, `accepted_with_changes` or `rejected`. It is the
  parent's opinion, not a check of the work. If the helper is woken and handed off
  again without one, the earlier verdict is dropped.

## Links

`outcome.artifacts` holds the pull requests, commits and branches the hand-off
names. A full GitHub URL is kept as it is, whatever its repository. "PR #12",
"PR 12", "PRs #12 and #13" and "#12 as <commit>" become pull requests in the
helper's own repository, read from its git remote.

Anything unclear is left out: "#12" or "merged #12" (it may be an issue), "after
PR #12", "PR 2 of 3", and any number in a sentence that names another
`owner/name`. So a missing link doesn't mean there was no pull request. A
repository named without its owner isn't recognized.

## Later changes that may be fixes

The roll-up also looks for changes that may have fixed a helper's merged work
within 7 days (`src/main/services/helper-later-fixes.ts`).

**They are candidates, not confirmed defects.** Most changes to the same files are
planned follow-up work, and many real fixes don't say so in their title. In
Clubhouse's own repository, roughly 4 to 5 in 10 ordinary merged pull requests have
one, so a count is not a defect rate. Read a candidate before drawing anything from
it. `cleanLandingRate` doesn't use them.

It is worked out each time from the project's local git history and never stored:
the default branch as last fetched, or the local one without a remote. Nothing is
fetched.

- **What counts as the helper's work.** The pull requests its record links in the
  project's own repository, and the hand-off's `landingCommit`. Failing both, the
  merge commit that brought in its HEAD. Only commits on the default branch after
  the helper was created count. Commits next to each other that carry its pull
  request's number are all its work.
- **`reverts_it`**: the later change says it reverts this one, by commit, number or
  title. The stronger signal, so it is listed first and counted separately.
- **`same_files_and_fix_title`**: it touches a file the helper's change touched,
  followed through renames, and its title reads like a fix. `titleWord` is the
  word that matched, `sharedFiles` how many files.
- **Left out of `sharedFiles`**: lockfiles, version files (`package.json`,
  changelogs), generated files, and any file in more than a tenth of the commits
  read (from 50 commits). A fix to such a busy file is
  missed; `busyFiles` says how many of the helper's files that concerns.
- **`sameHelper`** marks another change by the same helper. It is listed, but not
  counted in `candidateCount`, `revertCount` or the group's counts.

One later change can be a candidate for several helpers.

| `status` | Meaning |
| --- | --- |
| `checked` | The full 7 days were read. Only here does an empty list mean that no candidate was found |
| `pending` | 7 days haven't passed. Candidates so far are listed |
| `unknown` | It can't be told; `unknownReason` says why. Candidates found anyway are listed |
| `not_applicable` | A review helper: its links name the pull request it read |

| `unknownReason` | Why |
| --- | --- |
| `no_pull_request` | The record names no pull request or commit |
| `no_repository` | The project or its folder is gone, or it has no default branch |
| `other_repository` | A linked pull request is in another repository |
| `merge_not_found` | A linked pull request isn't on the default branch: not merged, not fetched, or from before the helper |
| `history_behind` | 7 days have passed, but local history has nothing from after them. Either nothing has been merged since, or it hasn't been fetched |
| `bad_dates` | A commit is dated in the future, or a change that would match has a date that contradicts its place in the history |
| `single_commit` | The work was found only by a `landingCommit` that is neither a pull request nor a merge commit. After a rebase or fast-forward it is just the last of several |
| `only_common_files` | The change touched only files that are left out |
| `over_limit` | Past a limit: 5,000 commits or 32 MB per project, 20 projects, 1,000 helpers, or the time allowed |
| `git_failed` | Git reported an error |

A wrong but believable commit date, on the branch's tip or on the fix itself, can
still read as `checked`.

Each group in the roll-up has the counts in `laterFixCandidates`:
`checkedWithCandidates`, `checkedWithReverts` and `checkedWithBusyFiles` are all out
of `checked`. `laterFixes`
lists up to 50 records with candidates, newest helper first and up to five
candidates each, and counts what it leaves out. It gives commits and pull request
numbers, never titles or file names.

## Blinding

The roll-up can be blinded for a judge
(`src/main/services/helper-evals-blinding.ts`). `usage`, `verdict`, the links and later
fixes stay out of it, because a gap, a model or a pull request could name what the labels hide.
Coverage is only `known` or `unknown`, and of the tokens only input and output are
given, both or neither: which other figures are missing, and why, depends on the CLI. Turns
are left out when coverage is `unknown`.
