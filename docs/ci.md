# CI

How Validate spends runners, and why. The constraint: this plan has about 60 concurrent Linux and Windows runners but only **5 macOS** runners. When every PR also ran macOS, the macOS queue became the bottleneck for the whole repository.

The rules, in short:
- Linux gates every code PR. Windows runs on every push to `main` and daily, and on a PR when its diff is Windows-relevant or it carries `full-ci`.
- A failed job on `main` or the daily run is reported on one open `ci-main-failure` issue, and fixed from there.
- macOS runs only what genuinely differs on macOS: at most **2 short macOS jobs per PR**, neither of them the long pole. **macOS is paused** (`MACOS_PAUSED: 'true'` in the Plan step, since 2026-11-16): no automatic run starts a macOS job, and only a manual run with **Run macOS jobs** checked does ([Pausing macOS](#pausing-macos)). When it isn't paused, the `full-ci` label or a manual run adds the complete macOS matrix.
- `vitest related` has one hosted home, a step in the macOS unit job, so a PR gets no hosted related-tests selection while macOS is paused. Linux runs the full unit suite on every code PR, and Windows runs it when selected. For a quick local first answer use `npm run test:changed` ([Local first check](#local-first-check)).

## What runs when

| Trigger | Linux (and Windows where noted) | macOS |
|---|---|---|
| PR, docs only | nothing, even with `full-ci` (`paths-ignore`; markdown directly under `.github/` isn't on that list, see [Deciding what a change needs](#deciding-what-a-change-needs)) | nothing |
| PR, code | Linux only, unless Windows-relevant (below). lint; workflow lint (actionlint); Codex schema drift; typecheck + API surface (one Linux job); unit tests (Linux: 2 shards; Windows: 2 pooled shards + 2 isolated heavy jobs); Main bundle chunk guards (one job per OS); **one build per OS, then E2E (3 shards per OS), Annex E2E (6 shards), Chat E2E (3 shards), Stable-mode E2E and Classic layout E2E (1 shard) from that build** | **macOS unit** (~2.5 min), plus **macOS build + E2E smoke** (~9 min) only if the change touches packaging, dependencies or window/keyboard chrome |
| PR touching only unit tests (a native add-on test, or a `test/` helper that an E2E file imports, makes it a code PR) | lint, workflow lint, Codex schema drift, typecheck, unit, Linux shared main chunk guards | macOS unit |
| Dependabot PR | as a code PR, plus the Linux package smoke test | as a code PR. Electron and native-module bumps trigger macOS build |
| `full-ci` label, manual dispatch | everything, including the Linux package smoke test | everything (unit, build, sharded E2E, Annex E2E, Copilot SDK chunk), except Chat E2E, Stable-mode E2E and Classic layout E2E, which stay on Linux and Windows |
| Push to `main` | everything the push's own diff selects, plus the Linux package smoke test. A push whose diff doesn't select E2E (for example only docs, unit tests or stable-candidate files) gets no build, E2E or Copilot SDK chunk jobs | macOS unit, plus macOS build if the push is macOS-relevant |
| Daily (cron 07:00 UTC) | everything, plus nightly Linux V8 coverage blobs merged by `coverage-summary` (`vitest --merge-reports`, #4530) and non-gating per-job slow unit-file step summaries (`scripts/ci/unit-slow-files-report.mjs`, partial visibility per job; #4810; scheduled Linux durations include V8 coverage instrumentation and are not comparable to uncovered benchmarks) | macOS unit and macOS build (when not paused). This catches runner-image and Xcode drift that no change would trigger, for about 12 macOS minutes a day. |
| `stable-candidate.yml`, dispatched by hand | Linux and Windows package and launch | macOS package and launch. Nothing else runs, and nothing in Validate starts it |

**The daily start time:** `0 7 * * *` is when the run is scheduled, not when it starts. Of the 25 scheduled runs from 2026-11-11 to 2026-12-06, 23 started between 13:56 and 19:56 UTC, and two at 03:58 and 08:40 UTC.

**While macOS is paused,** every macOS cell in this table, and in the macOS tables and sections below, describes the policy once `MACOS_PAUSED` is set back to `'false'`; automatic hosted runs show those jobs as skipped ([Pausing macOS](#pausing-macos)).

**Pushes to main are an accepted tradeoff toward the macOS cut.** They run the same reduced macOS set as a PR: macOS unit, plus macOS build when the merged diff is macOS-relevant. The complete macOS matrix doesn't run on merges. Together with the daily run of both macOS jobs, that's the deliberate trade for the cut in macOS minutes.

## Where Windows and macOS run

Windows was 2 to 4 times slower than Linux on the same unit and E2E work, and runner stalls of about 3 minutes turned real-I/O tests into timeouts that had nothing to do with the PR. Gating every PR on it held up the whole queue. So Linux gates PRs, and Windows works like a final validation:

| When | Windows | macOS |
|---|---|---|
| Ordinary code PR | no | as above (paused, see "Pausing macOS") |
| PR whose diff is Windows-relevant | everything, gating | as above |
| `full-ci` label, manual run | everything | everything when macOS isn't paused; while paused, only a manual run with **Run macOS jobs** checked |
| Push to `main` | everything the push selects ([What runs when](#what-runs-when)) | macOS unit, plus build if macOS-relevant |
| Daily (cron 07:00 UTC) | everything | macOS unit and build |

A PR is **Windows-relevant** when it changes `.github/workflows/`, `scripts/ci/`, `package.json`, the lockfile, `forge.config.ts` or a Vitest config, or when a changed line names `win32`, `Windows`, PowerShell, `.cmd`, `cmd.exe`, CRLF, Squirrel, `EBUSY`, `EPERM` or the Windows-retrying temp-dir cleanup helpers (`removeTestTempDir`, `removeTestTempDirSync`). The Plan step prints `windows_reason`. Add `full-ci` to any other PR you suspect behaves differently on Windows.

**Failures:** the `report-main-failure` job runs on pushes to `main` and the daily run. When any job fails, it comments on the open issue labelled `ci-main-failure`, or opens one, with the failed jobs, the run link, the commit range since the last completed `main` push run, and bounded failing test file paths parsed from current-run JUnit artifacts without re-running tests (#4811). Fix the failure, or revert the change that caused it, and close the issue once `main` is green again. A Windows-only failure on `main` is a real failure, not a flake to rerun past.

**Merging:** the `main` ruleset requires no status checks, so the merge rule is "every reported check passed". Skipped Windows jobs on an ordinary PR don't count against it.

**Labels:** only the `full-ci` label starts a run. Any other label gets its own concurrency group, so it can't cancel a run in progress, and it stops at the `changes` job.

**Concurrency:** `validate.yml` groups runs by ref and event. A new push to a PR cancels that PR's in-progress run. Pushes to `main` share one group with `cancel-in-progress: false`, so one run executes and at most one waits; a newer push replaces the waiting run, which ends `cancelled` without starting a job. Scheduled runs use their own group and never queue behind a `main` push. Per-SHA coverage on `main` is therefore not guaranteed: a commit that lands while another is waiting may never get a run. The next run checks out a tree that contains it, so lint, typecheck and unit tests cover the combined code, but the Plan step classifies only that run's own push (`before` to the new head). If that push's diff doesn't select E2E, the replaced commit's app change gets no E2E until a later app-changing push or the daily run: on 2026-12-07 UTC the pending run for `741677ad7` (app code) was replaced, and the test-only `f00d7a144` ran without E2E. We keep this because it bounds runner use and never kills a `main` run that is already in flight. On 2026-12-06 `1bee1955b`, `c8684884a` and `036cd381a` queued behind `74579f411` and were cancelled with no jobs started, while `977a40d17` ran in full.

## Windows unit isolation

These jobs follow [Where Windows and macOS run](#where-windows-and-macos-run).
The Plan step's `windows` output gates both isolated heavy jobs; the pooled
Windows matrix entries come from its `os_unit` runner list. An ordinary PR
whose Plan leaves Windows off starts neither kind of Windows unit job. When
Windows runs, `runner.os == 'Windows'` selects the pooled wrapper config;
Linux and macOS keep the standard config.

Linux unit tests use four shards to shorten PR wall time; Windows and optional
macOS keep two shards, preserving their runner budgets. Scheduled Linux coverage
merges all four instrumented shard reports.

The two Windows unit shards use Vitest's `unit-pool` mode. Eighteen heavy
suites (expanded from the original five in #4795) run in two separate Windows
jobs, nine per job, each capped at two workers:
- `unit-heavy-transfer` selects 3 `main` suites (`annex-agent-calls.test.ts`,
  `framebriar/feedback-service.sdk.test.ts` and `group-project-network.sim.test.ts`)
  and 6 `io` suites (`agent-runtime/checkpoints.git.test.ts`,
  `handoff-apply.git.test.ts`, `handoff-host-transfer.git.test.ts`,
  `handoff-preparations.git.test.ts`, `handoff-snapshot.git.test.ts` and
  `read-only-repository-changes.git.test.ts`) under `src/main/services/`.
- `unit-heavy-producer` selects 4 `main` suites (`annex-server.test.ts`,
  `clubhouse-mcp/tools/project-import-tools.test.ts`, `git-service.branch.test.ts`
  and `project-import/service.test.ts`) and 4 `io` suites (`git-watcher.git.test.ts`,
  `handoff-git-bundle.git.test.ts`, `handoff-git-receive.git.test.ts` and
  `handoff-transfer-integration.git.test.ts`) under `src/main/services/`,
  plus `test/annex-v2/handoff-producer-admission.test.ts` from its existing
  `integration` project, which keeps its real-WebSocket aliases and original
  project setup.

These modes use the dedicated `vitest.windows-unit.config.ts` wrapper. The
standard config retains a static default export so the runtime-QA discovery
guard can inspect it directly; the wrapper shares its selection builder.

These 18 files are excluded only from the pooled mode and included once in
the isolated jobs. There are no new test skips, retries or platform conditions
inside tests. Default Vitest discovery, Linux and macOS remain unchanged.

To check coverage without executing tests or setup hooks, run
`node scripts/ci/check-unit-suite-coverage.mjs`. It lists the default selection,
the wrapper default, both original shards, both pooled shards and both isolated selections, and
refuses omissions, overlaps or changes to the isolated files' project ownership.
An optional first argument supplies a previously captured
`vitest list --filesOnly --json=<file>` baseline to check that default discovery
also remains identical. Use the normal local test gate for this check.

## Deciding what a change needs

The `changes` job classifies the diff with `node scripts/ci/classify-changes.mjs`. For a PR it diffs the base against the head; for a push to main it diffs `before` against the new head. With no usable base, for example a new branch, it runs everything. The step summary prints the decision and the reason.

- **Docs-only:** everything under `docs/`, top-level `*.md`, `.github/ISSUE_TEMPLATE/`, markdown directly under `.github/`, or `LICENSE`. The PR trigger's `paths-ignore` lists all of these except markdown directly under `.github/`. A PR whose files are all on that list starts no runner, with or without `full-ci`. One that touches markdown directly under `.github/` still starts Validate, and if the rest is docs too, the classifier selects no E2E and no macOS build. Pushes have no `paths-ignore`. Markdown under `src/` is bundled app content, so it doesn't count as docs.
- **E2E:** every change except docs, unit tests (`*.test.ts(x)`, `__fixtures__`, `__mocks__`, `test/`) and stable-candidate-only files. Two kinds of test change still select it: a helper under `test/` that an E2E file imports, and a native add-on test (`*.linux-native.test.ts`, `*.windows-native.test.ts`), which needs the build job's add-on. The stable-candidate-only files are `.github/workflows/stable-candidate.yml`, `scripts/ci/stable-candidate.mjs`, `scripts/ci/stable-candidate-lib.mjs` and `scripts/ci/stable-candidate.test.ts`; they select neither E2E nor the macOS build.
- **macOS build:** any one of these.
  - **A packaging input:** `forge.config.ts`, `entitlements.plist`, `scripts/fix-node-pty.js` or `.icns` icons.
  - **Window and app chrome:** `src/main/menu.ts` (the app menu) and anything under `src/renderer/chrome/`.
  - **The CI files themselves.**
  - **A dependency change** to Electron, node-pty, `@electron/*` or `@electron-forge/*`, in `package.json` or the lockfile, including lockfile `resolved` URLs.
  - **A changed line in any non-test source file** that touches macOS behaviour:
    - `'darwin'`, `safeStorage`, `systemPreferences`;
    - window chrome: `titleBarStyle`, `titleBarOverlay`, `hiddenInset`, `trafficLightPosition`, `app.dock`, `setVibrancy`;
    - Cmd shortcuts: `isMac`, `metaKey`, `CmdOrCtrl`;
    - macOS install paths and signing: `/opt/homebrew`, `osxSign`, `osxNotarize`.

    An unrelated edit to a file with a darwin branch elsewhere doesn't count, and neither does a darwin platform mock in a test.

The macOS unit job needs no classification, because it runs on every code PR once macOS isn't paused. Its fixed test list covers auto-update, the keychain, the login shell, the CLI paths, the FSEvents watchers (`goobers-service`, `file-watch-service`), the app menu, window chrome and shortcuts. `vitest related` adds the change's own tests ([Local first check](#local-first-check)).

The Squirrel code in `src/main/index.ts` is the Windows installer hook (`electron-squirrel-startup`). The macOS update path lives in `auto-update-service`, which the macOS unit job tests on every PR once macOS isn't paused.

Over the 67 PRs measured in the 2026-10-16 historical baseline below, macOS build would have run on **12 (18%)**:
- window and renderer chrome: 5;
- darwin lines in telemetry install-kind, resource and bootstrap code: 3;
- the Electron bump in #1941;
- CI changes: 3.

## Local first check

`vitest related` runs in one hosted place: the last test step of the macOS unit job. It selects the changed `src/` `.ts`/`.tsx` files from the PR base (pull requests) or the push's `before` commit (pushes to `main`), and exits without running when there is no usable range, as on scheduled runs. The job is automatic on pull-request, push and scheduled runs once macOS isn't paused, while `full-ci` and manual runs use the macOS unit shards (the full suite) instead. While macOS is paused it is skipped, including in a manual macOS check, so no hosted run selects tests by change today. Linux runs the full unit suite on every code PR, and Windows runs it when selected ([Where Windows and macOS run](#where-windows-and-macos-run)).

For a quick answer before pushing, run `npm run test:changed`. It runs `scripts/ci/related-tests.mjs`, which passes your staged, unstaged and untracked files to `vitest related --run`, and skips Vitest when nothing changed.

- `npm run test:changed -- --base origin/main` also includes the commits on your branch, by comparing from the merge base with that ref to your working tree. Fetch the ref first if needed.
- It is a first answer, not a gate. `vitest related` follows static imports, so it can miss tests that read source files by path or reach a module only through a mock. Run `npm test` before merging; hosted gates are unchanged by it.
- Its selection differs from the macOS step's: it takes every changed file in your tree, not only `src/` `.ts`/`.tsx` in a PR or push range.

See CONTRIBUTING.md, "Testing".

## The test typecheck

`npm run typecheck` (`tsc --noEmit`) leaves out `*.test.ts(x)` and `test/`. `npm run typecheck:tests` checks them with the product source (`tsconfig.tests.json`) in the typecheck job. They already had errors, so it compares each file's count with `tsconfig.tests.baseline.json` and fails if a count rose, or a file not listed has errors (#4508). `e2e/` specs are out of scope; the files a test imports from there are checked.

- **TS7011 and TS7018 aren't counted** (`IGNORED` in the script). They mark a function or property whose type widened to `any` from a bare `null`, `undefined` or `[]`. Without `strictNullChecks` every untyped literal like that raises one, so `{ error: null }` in a new test would fail. Turning `strictNullChecks` on here would also hold product source to it, which is a separate decision. `npm run typecheck` still reports both codes in product source, and `tsc -p tsconfig.tests.json` still lists them.
- **A failure** lists the file's errors. Fix the new ones; the baseline can't be raised by the script.
- **After fixing errors,** lock the lower counts in: `node scripts/ci/tsc-baseline.mjs tsconfig.tests.json tsconfig.tests.baseline.json --update`.
- **After renaming** a file with errors, move its baseline entry by hand.
- **A count is per file,** so fixing one error and adding another in the same file passes.
- **It needs about 6 GB of memory** and half a minute on a recent Mac; the script raises Node's heap limit itself.

## The Copilot SDK chunk

The `copilot-sdk-chunk` job, displayed as `Main bundle chunk guards (<os>)`, runs `scripts/check-copilot-sdk-chunk.mjs --static-only` (docs/copilot-test-boundary.md): it checks chunk size and fails if a CLI, FFI host, native binary or test-only v3 SDK alias reaches any chunk. It also exercises Forge's native-package staging and rejects those packages from the staged node_modules. It also fails if `koffi` was compiled from source during `npm ci`. The runtime handshake is separately authorized QA; this CI job does not prove it. No E2E job needs it, so it is on no path to E2E. It waits for `Build app` and checks that build's main bundle ([below](#the-main-bundle-is-built-once)). Its Linux leg also runs [the Claude SDK, telemetry and voice chunk guards](#the-claude-sdk-telemetry-and-voice-chunk-guards).

The Copilot check runs only where E2E is selected ([Deciding what a change needs](#deciding-what-a-change-needs)), on the build job's runner list: Linux always; Windows only where the Plan turns Windows on, so not on an ordinary PR ([Where Windows and macOS run](#where-windows-and-macos-run)); and macOS only on a `full-ci` or manual run with macOS on. While macOS is paused, that means only a manual run with **Run macOS jobs** checked ([Pausing macOS](#pausing-macos)). A bump of `@microsoft/copilot-sdk` should carry `full-ci`.

## The Claude SDK, telemetry and voice chunk guards

`scripts/check-claude-sdk-chunk.test.ts`, `scripts/check-telemetry-chunk-size.test.ts` and `scripts/check-voice-chunk.test.ts` each check the main bundle, and run on Linux. Where they run depends on the run (#4725):

| Run | Job |
|---|---|
| E2E selected (code PRs, pushes to `main`, the daily run, `full-ci`, manual) | `Main bundle chunk guards (ubuntu-latest)`, reusing Build app facts |
| Any run with `e2e=false` (a unit-test-only change, for example) | `Main bundle chunk guards (ubuntu-latest)`, preparing one production main bundle for all three guards |

The Plan sets `chunk_guards_delegated=true` on every route. Its Linux unit shards get `CLUBHOUSE_CHUNK_GUARDS_DELEGATED=1`, which `scripts/chunk-guard-enabled.ts` reads: the shards report all three tests as skipped and each file stays in its shard. The Linux chunk job executes each named guard once, including on unit-only runs. A false or missing flag still preserves the unit tests' standalone fallback outside this workflow. The `CLUBHOUSE_CHECK_CLAUDE_SDK_CHUNK=1`, `CLUBHOUSE_CHECK_TELEMETRY_CHUNKS=1` and `CLUBHOUSE_CHECK_VOICE_CHUNK=1` overrides still run a guard on Windows or macOS; the delegated flag wins over them. Local `npm test` is unchanged.

The guard step runs after the Copilot check, even if that failed, as long as `npm ci` passed. Unit-only runs select only the Linux chunk leg and skip the Copilot and koffi checks, preserving their E2E-selected routes. It uploads `test-results-ubuntu-latest-chunk-guards`. The main-failure report reads it only when the guard step itself failed or timed out, so a failure elsewhere in the job is listed as having no test evidence.

To aggregate a delegated run's unit JUnit, require the chunk artifact:

```
node scripts/ci/unit-slow-files-report.mjs --artifacts-dir <dir> --expected-artifacts test-results-ubuntu-latest-chunk-guards
```

Without it, a partial download can show the three guards only as skipped. With the option, the report says the artifact is missing and marks Linux `incomplete`; it still exits 0. Every Validate route now delegates these guards; leave the option off only when aggregating other runs that upload no chunk artifact.

What isn't covered: if `npm ci` fails or the job is cancelled or hits its 15-minute limit, the guards don't run or don't finish in that run (the job is not green). When the guards and the Copilot check both fail, the report lists the guard file and doesn't name the Copilot failure. The routing tests execute the Plan and guard-step shell with stand-ins (not on Windows). Separate POSIX tests use real children and a TERM-ignoring descendant to check exit-first, cancellation, deadline and escalation cleanup. Tiny webpack fixtures check clean and deliberately leaked Claude/Copilot/telemetry/voice placement. These tests do not execute Actions; actual unit-only route timing remains separate natural-run evidence.

### The main bundle is built once

Where `Build app` runs, no guard builds the app's main bundle again (#5452, #5453). `Build app` sets `CLUBHOUSE_EMIT_MAIN_BUNDLE_FACTS`, and `webpack.main.config.ts` then writes the bundle's assets, chunks and modules to that file, in the runner's temp directory. Without the variable the config has no extra plugin, which is how release builds run. The chunk job downloads the file as `main-bundle-facts-<os>` and passes it to all four guards in `CLUBHOUSE_MAIN_BUNDLE_FACTS`.

- **Set means required.** A guard given a missing, cut-off, development or app-less file fails; it never falls back to a build of its own (`scripts/main-bundle-facts.js`). Facts also carry the actual git HEAD, Node/platform identity, effective build SHA, compiler target/entry and SHA-256 identities of the checkout's `src`, `scripts`, `assets`, root webpack/Forge/TypeScript configuration, package manifests/lockfile and `.npmrc`. Each reader computes the expected identity from its own checkout, independently of the artifact. Wrong revision, config or input content fails closed. Source archives use content identity with a null git revision; release builds still emit no facts unless explicitly requested.
- **Unit-only runs or a failed build leg:** the Linux guard step runs `node scripts/main-bundle-facts.js --write <file>` once, using the same outer process supervisor as the individual guard CLIs: a 290-second deadline and at most five seconds to terminate and join its process group. It uses the same production main compilation as the individual guards, removes stale facts first, and gives all three guards the resulting required path. The Claude smoke entry remains a separate small build.
- **Preparation failure, timeout or cancellation:** an external supervisor owns the compiler scratch, sends TERM then KILL, and joins the direct child and POSIX process group even when the child exits before its descendants. It removes scratch before returning, and reports failure if joining cannot finish within the bound. On preparation failure the step still invokes all three named guard tests. Missing or malformed facts fail each guard without a fallback compilation, retaining per-file JUnit and failure attribution.
- **The Build app route:** a successful build supplies the artifact. A failed download fails the job; the three Linux guards require the expected downloaded path and do not rebuild. Copilot keeps its existing download/fallback behavior and static-only invocation on the selected build matrix.
- **The Claude smoke** isn't part of the app, so the guard still builds that one small entry and runs it.
- **Locally,** `node scripts/check-<name>.mjs` builds the app's entry itself. To check a packaged build instead, run `CLUBHOUSE_EMIT_MAIN_BUNDLE_FACTS=/tmp/facts.json npm run package`, then the guard with `CLUBHOUSE_MAIN_BUNDLE_FACTS=/tmp/facts.json`.

## Paths Windows can't check out

Before it classifies anything, the `changes` job runs `node scripts/ci/check-windows-paths.mjs`. It fails if a tracked path has a segment Windows can't create: a backslash, `:` or another reserved character, a device name like `CON` or `NUL`, or a trailing dot or space. Without it, one such commit makes every Windows job fail at `actions/checkout` with no clear message (#2347).

`npm test` runs the same check after every run with `--untracked`, which adds untracked and ignored paths, so a stray directory fails locally before anyone commits it.

## The two macOS jobs

This section describes the jobs as configured. Both are skipped while macOS is paused ([Pausing macOS](#pausing-macos)).

**macOS unit**, on every code PR (about 2.5 min). It skips the Electron download, then runs:
- **The unit tests for code that behaves differently on macOS:**
  - `auto-update` (the apply test runs only on darwin);
  - `secret-store` (keychain) and `install-kind`;
  - `shell` (zsh login env), and `shared` (the `/opt/homebrew` CLI paths);
  - `window-handlers` and `app-handlers`;
  - `goobers-service` and `file-watch-service` (FSEvents);
  - `menu` (the app menu);
  - `renderer/chrome`;
  - the terminal `clipboard` and `keyboardShortcutsStore` (Cmd versus Ctrl).
- **`vitest related` for the changed `src/` source files** in the PR or push range, where one exists. Which runs get it is in [Local first check](#local-first-check).

**macOS build + E2E smoke**, only when the change is macOS-relevant (about 9 min).
1. **`electron-forge package` for macOS:** asar, fuses, the `osxSign` config, and node-pty's darwin prebuild with the `fix-node-pty.js` spawn-helper fix.
2. **The specs whose behaviour differs on macOS:** `default-shell-macos`, `smoke-blank-screen` and `popout-window` for window chrome, default-layout startup and traffic lights; `command-palette` and `find-replace` for Cmd shortcuts; and `terminal` for the node-pty spawn helper.

## Coverage map

The table below shows where every behaviour the old macOS legs tested is covered now. "Before" is the PR matrix before #1984, which ran typecheck, unit, E2E and Annex E2E on macOS for every PR.

Where a Linux or Windows row says "every PR", the Plan step still selects by job:

- **Linux typecheck and unit tests:** every PR that `paths-ignore` doesn't skip.
- **E2E rows** (core, Annex, Chat, Stable mode, layout default, Classic): only where E2E is selected. A PR or a push to `main` selects it from its own diff, so a docs, unit-test-only or stable-candidate-only change gets none ([Deciding what a change needs](#deciding-what-a-change-needs) lists the test changes that do select it). Manual runs, daily runs and `full-ci` PRs that `paths-ignore` doesn't skip always select it.
- **Windows jobs:** only on Windows-relevant or `full-ci` PRs, pushes to `main`, manual runs and the daily run ("Where Windows and macOS run"). Windows E2E needs E2E selected as well.

| Previously tested on macOS, on every PR | Now covered by | Why that's equivalent |
|---|---|---|
| Typecheck | Linux typecheck, every PR | `tsc` output doesn't depend on the OS, and Linux paths are case-sensitive, so Linux catches more |
| Unit/component tests: 2,147 tracked test files at source `da151b0b0`. By directory: `src/main/` 1,153 (24 of them `*.git.test.ts`), `scripts/` 34, `src/renderer/` 712, `src/shared/` 167, `src/preload/` 24, `test/` 57. By Vitest project: `main` 1,163 (1,129 under `src/main/` plus the 34 under `scripts/`), `io` 24, `renderer` 712, `shared` 167, `preload` 24, `integration` 57. The 2026-10-16 baseline had ~560. | Linux (2 shards) on every code PR; Windows (2 pooled shards + 2 isolated heavy jobs) when selected ("Where Windows and macOS run") | These tests mock `process.platform` and use temp dirs, so one suite covers platform-sensitive logic on each OS that runs it. That is a coverage judgment, not a proof of identical behaviour on every OS; darwin-only paths have the macOS unit list below |
| Unit tests with darwin-only paths (Squirrel.Mac apply, keychain, login shell, `/opt/homebrew` CLI paths, FSEvents watcher, title bar, Cmd shortcuts, clipboard) | macOS unit, every PR once macOS isn't paused; **skipped on automatic runs while paused** | Same tests, on a real Mac, on every PR |
| Unit tests affected by the change | The full unit suite on Linux (every code PR) and on Windows (when selected) includes them. The macOS unit job's `vitest related` step is the only hosted selection by change and is paused (see [Local first check](#local-first-check)) | A related test is a subset of the full suite, so it runs wherever the full suite runs; the Mac re-run applies only once macOS isn't paused |
| macOS packaging (it ran inside every macOS E2E job) | macOS build, when packaging, dependency or chrome inputs change; also daily | Packaging only changes when its inputs change; daily covers runner-image drift |
| Core E2E specs: 36 files in `e2e/e2e-shards.mjs` as of 2026-12-07 (~28 in the 2026-10-16 baseline; 87 E2E specs total across all E2E jobs) | Linux and Windows E2E, 3 shards each (lists in `e2e/e2e-shards.mjs`), every PR | The same specs; their only platform branch is Meta versus Control, which Linux and Windows run with Control |
| macOS-specific E2E behaviour: traffic lights, title bar, app menu, Cmd shortcuts, node-pty spawn helper | macOS build smoke set, when chrome or keyboard code changes; also daily. Runs `default-shell-macos`, `smoke-blank-screen`, `popout-window`, `command-palette`, `find-replace` and `terminal` (covering both default-layout startup and classic window chrome/shortcuts) | Those specs on a real Mac, triggered by the changes that can break them |
| Annex E2E (dual instance, `bonjour-service` discovery; 23 files in `e2e/e2e-shards.mjs`) | Linux and Windows Annex E2E, 6 shards each (lists in `e2e/e2e-shards.mjs`; balanced in #4713/#4735 with `agents-across-machines.spec.ts` solo in shard 1), every PR | `bonjour-service` is pure-JS multicast DNS, and Annex has no darwin code path |
| (new) Rich chat content and chat UX specs, `e2e/chat-rich` and dispatcher/actions specs (22 files in `e2e/chat-shards.mjs`; #2480) | Linux and Windows Chat E2E, 3 shards each, every PR; never macOS, not even on `full-ci` | Paths, pdf.js, media playback and IPC have no darwin branch; see docs/testing/chat-e2e-plan.md |
| (new) Stable mode, `e2e/stable-mode.spec.ts` | Linux and Windows Stable-mode E2E, every PR; never macOS, not even on `full-ci` | Preview off and on, with no saved flags and with the saved state a beta leaves behind, through `CLUBHOUSE_TEST_STABLE_BUILD`. It runs unpackaged, so it proves the gates and not a packaged build. |
| (new) Layout default, `e2e/layout-default.spec.ts` | In the same Stable-mode E2E job | Which layout each saved state starts on, the Display toggle across relaunches, and what a stable upgrader keeps. This build writes the state and reads it back, so no released build is upgraded. Specs that use legacy selectors pin `newChrome: false`. Its last group is a smoke of the default layout, on one launch: sidebar, New agent page, settings and command palette. That's thinner than the classic specs it sits beside. |
| (new) Classic layout, `e2e/classic-specs.mjs` (7 files: 3 classic-only and 4 shared journeys; #2843) | Linux and Windows Classic layout E2E (1 shard per OS, list in `e2e/classic-specs.mjs`), every PR; never macOS | Specs launch on the new layout. This job sets `CLUBHOUSE_E2E_LAYOUT=classic`, runs only the list in `e2e/classic-specs.mjs`, and launches default to classic. It runs the classic-only specs and a few short journeys whose navigation differs on classic (navigation, project tabs, terminal, file preview). The specs moved to the new layout ran here too until their new-layout runs were stable. The specs for classic-only UI (agent list, rail, flyout) pin classic and run only here. So they no longer run on macOS, even on `full-ci`; none has a darwin branch. To run one locally: `CLUBHOUSE_E2E_LAYOUT=classic npx playwright test e2e/rail-pin.spec.ts`. `test/e2e-classic-layout.test.ts` keeps the files that still pin `newChrome: false` to a listed set. |

**How the unit file count is made.** The directory counts are tracked test files at the source SHA: `git ls-tree -r --name-only <sha> | grep -E '\.test\.tsx?$'`, grouped by top-level directory. At `da151b0b0` every match is under one of the six directories, so they add up to the total with nothing left over. The project counts follow `vitest.config.ts`: `main` takes `src/main/**/*.test.ts` and `scripts/**/*.test.ts` except the `src/main/**/*.git.test.ts` files, which `io` takes, so `scripts/` is counted and the 24 `io` files are part of the 1,153 directory count, not extra. Since then (#4526) `io` also takes ten whole-file real-socket suites (`annex-server-controller-terminals`, `annex-server-group-project`, `annex-server-snapshot-frames`, `cli-endpoint`, `clubhouse-mcp/bridge-env-auth`, `clubhouse-mcp/bridge-server`, `goobers-event-stream`, `hook-server` and `html-preview-network` under `src/main/services/`, and `telemetry/telemetry-egress` under `src/main/`), listed once in `scripts/ci/io-socket-suites.json`, which the Vitest config, the unit-suite guard and the slow-file report all read. The three Annex suites start the real Annex server through the shared harness (`__fixtures__/annex-server-harness.ts`), which binds its plain-HTTP and TLS listeners on loopback; their cases still reach the server through mocked WebSocket sockets or the harness's HTTP client, and a few cases touch no listener at all, so the move classifies the whole file, not each case. The `bridge-server` suite's main group starts the real MCP bridge, which binds a loopback HTTP listener, before each of its cases; as with the Annex suites, the whole file moves. The first six alone would have made `main` 1,157 and `io` 30, and the first nine `main` 1,154 and `io` 33; all ten make `main` 1,153 and `io` 34, applied to the `da151b0b0` file set (the three Annex suites and `bridge-server` exist there). #5047 then renamed `read-only-repository-changes.test.ts` to `.git.test.ts`, which makes `main` 1,152 and `io` 35 on that same set. These figures come from the configuration, not from a hosted run, and the 2,147 total and the directory counts do not change. The two groupings are different views of the same 2,147 files and must not be added together. The hosted JUnit agrees: Validate run `47698847955` (head `367305e10`) reported 2,147 test files on each of Linux and Windows, summed over its two unit shards (plus, on Windows, the two heavy jobs). No test file was added, removed or renamed between `367305e10` and `da151b0b0`. Recount against the current SHA with the command above; the count moves with every PR that adds a test file.

The one narrowing: a change that touches none of the triggers can't break the macOS-specific UI and packaging checks by construction. Even so, if a runner image or Xcode update changes behaviour, the daily run surfaces it within a day, and `full-ci` runs the complete macOS matrix on demand.

## Building once

The E2E specs launch `.webpack/<arch>/main` with Electron from `node_modules` (`e2e/launch.ts`). The `build` job packages once per OS. Validate sets `CLUBHOUSE_STANDALONE_TYPECHECK=1` so the `build` job skips duplicate webpack `fork-ts-checker` work already enforced by the standalone `Typecheck + API surface` job (#4737); `release.yml` likewise runs a standalone `typecheck` job before its platform builds and sets `CLUBHOUSE_STANDALONE_TYPECHECK=1`, while dispatch-only candidate workflows remain unmarked and keep the webpack typechecker (with a 4096 MB worker heap limit). Node-pty keeps its existing N-API prebuilds. The owned Linux/Windows large-save module is rebuilt for Electron, then staged into `.webpack/` with a source/version/platform/hash manifest. Each shard restores that exact binary after downloading the existing artifact, without invoking a compiler. macOS skips the owned module.

The E2E, Annex E2E, Chat E2E, Stable-mode E2E and Classic layout E2E jobs for that OS each run `npm ci`, download the artifact and run. The sharded E2E job skips `e2e/chat-rich` and the specs with their own jobs (`PLAYWRIGHT_IGNORE_CHAT_RICH`), so the chat specs add a parallel job instead of lengthening a shard. Before, every E2E and Annex E2E job packaged the app itself.

## Caching and skipped downloads

- **npm:** `actions/setup-node` caches it.
- **ESLint:** `.eslintcache` (`--cache-strategy content`) is cached via `actions/cache@v6`, keyed on `package-lock.json`, `eslint.config.mjs` and `eslint-rules/**` with per-commit primary keys and config-pinned restore keys (#4739).
- **Incremental TypeScript:** `typecheck` keeps separate `.cache/tsc/root.tsbuildinfo` and `.cache/tsc/tests.tsbuildinfo` caches, keyed exactly on the OS, the TypeScript version and a hash of every typecheck input from `scripts/ci/tsc-input-key.mjs` (tracked and untracked source, declaration, JS and JSON files outside `node_modules`, the `typecheck` job text, and the Node and npm versions), with no fallback prefixes (#5454). They are restored with `actions/cache/restore@v6` only outside the daily run, which is always cold, and only when the inputs can be shown complete: a tracked symlink, a dirty tracked input, a missing lockfile, a linked package outside the repository or a git dependency not pinned to a commit runs cold with nothing restored or saved. Build info is kept only after an exact hit; otherwise it is removed before `tsc` runs. They are saved via `actions/cache/save@v6` only at the end of a successful push to `main` (#4817). Limits for the current tree: `.css` files aren't hashed, which holds while `noUncheckedSideEffectImports` is off; `.npmrc` and git submodules aren't covered, and the repository has neither. A warm hit happens only when a later commit's inputs match a saved `main` key, such as a docs-only push.
- **Electron binary:** the build job and the jobs that launch Electron cache the roughly 100 MB binary in its default cache directory, keyed by the lockfile. `electron-forge package` still downloads Electron's `SHASUMS256.txt` on every run, since `@electron/get` never caches it, so the build job retries the package step once when it fails on a GitHub 5xx.
- **actionlint:** the release tarball is cached by version and checksum, and the download retries.
- **Skipped downloads and shallow checkouts:** `lint`, `typecheck`, `unit-and-component`, `unit-heavy-windows`, `copilot-sdk-chunk` (#4739) and `macos-unit` set `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, because vitest aliases `electron` to a mock and these jobs never launch Electron. `Plan the run` emits `plugin_types_changed` while `fetch-depth: 0` is already checked out, so `typecheck` uses a shallow checkout (#4739).

## Current measurements (2026-12-06)

Collected from single-attempt (`attempt=1`) green hosted Validate runs on **2026-12-06 UTC** via `gh api …/actions/runs/{id}/jobs`, after #4713/#4735 (6 Annex shards), #4737 (standalone typecheck marker), #4739 (ESLint cache and skipped Electron in `copilot-sdk-chunk`) and #4795 (18-file Windows heavy unit split), and spanning #4817 (incremental `tsc` cache, warm starting after `47597888025`). Because `MACOS_PAUSED` is `'true'`, every run below has **0 macOS jobs** and **0 macOS runner-minutes**.

Definitions:
- **Active wall-clock:** first active job `started_at` to last active job `completed_at` (excludes pre-start concurrency queuing behind an earlier `main` run).
- **Run elapsed:** workflow `run_started_at` to `updated_at` (includes concurrency queue wait when a push waits behind an in-flight `main` run).
- **Runner-minutes:** sum of `completed_at − started_at` across all non-skipped jobs in the run.

### PR vs `main` run totals (2026-12-06 UTC, `attempt=1` green runs)

| Run type | Sample (UTC range & run IDs) | Active jobs | Active wall-clock (min / med / max) | Run elapsed (min / med / max) | Linux runner-min (min / med / max) | Windows runner-min (min / med / max) | Total runner-min (min / med / max) | Typical long pole |
|---|---|---|---|---|---|---|---|---|
| **Ordinary code PR (Linux only)** | `n=5`, 01:24–03:12 UTC (`47592908337`, `47593323957`, `47596618547`, `47600495422`, `47600778428`) | 23 (23L, 0W, 0M) | 10.9 / 13.1 / 14.8 | 11.0 / 13.6 / 17.4 | 64.0 / 69.4 / 73.6 | 0 | 64.0 / 69.4 / 73.6 | Linux unit shard (1/2 or 2/2) |
| **Windows-relevant code PR** | `n=6`, 01:47–03:16 UTC (`47594858496`, `47595997201`, `47597654430`, `47599817898`, `47600766671`, `47601025855`) | 43 (23L, 20W, 0M) | 14.7 / 16.4 / 18.4 | 14.9 / 16.5 / 18.9 | 65.8 / 69.8 / 73.3 | 100.9 / 106.8 / 110.0 | 168.7 / 174.2 / 182.5 | Windows unit shard 1/2 |
| **Push to `main`** | `n=6`, 00:16–02:50 UTC (`47586846960`, `47589443712`, `47589868063`, `47592115834`, `47597888025`, `47599128354`) | 44 (24L, 20W, 0M) | 12.4 / 13.4 / 15.9 | 13.1 / 15.6 / 25.9* | 72.6 / 76.7 / 79.7 | 98.3 / 102.5 / 106.6 | 170.9 / 180.7 / 183.9 | Unit shard (Windows 1/2 or Linux 1–2/2) |

\* The 25.9 min `main` run elapsed max is `47589868063`, which waited ~12.7 min in the `main` concurrency group behind `47589443712` before its 13.2 min active execution.

### Per-job run durations on `main` (2026-12-06 UTC, `n=6` runs above, minutes)

Times are active job execution (`started_at` to `completed_at`). Median per-job runner queue wait in this sample was `0.02–0.73 min` across all jobs (`max 5.0 min` on post-build E2E fan-out shards during busy windows).

| Job | OS | Run min / med / max (min) | Notes |
|---|---|---|---|
| `Unit + Component Tests` (shard 1/2, 2/2) | Windows | 9.2 / 12.3 / 15.7 (1/2); 9.4 / 11.7 / 13.3 (2/2) | Pooled shards (`unit-pool`), 18 heavy files isolated |
| `Unit + Component Tests` (shard 1/2, 2/2) | Linux | 9.1 / 10.2 / 12.9 (1/2); 8.6 / 12.1 / 13.3 (2/2) | Standard config, 2 shards; typical PR long pole |
| `Heavy Unit Tests` (`producer`, `transfer`) | Windows | 7.8 / 11.6 / 12.1 (`producer`); 6.5 / 9.5 / 11.5 (`transfer`) | 9 files each, `--maxWorkers=2` |
| `Build app` | Windows / Linux | 4.8 / 6.4 / 7.4 (W); 3.9 / 5.5 / 6.0 (L) | Runs once per OS (`CLUBHOUSE_STANDALONE_TYPECHECK=1`) |
| `Linux Package Smoke Test` | Linux | 5.6 / 6.4 / 7.6 | `main`, daily, manual, `full-ci`, Dependabot only |
| `E2E Tests` (3 shards) | Windows / Linux | 3.2–5.8, shard meds 4.4–4.6 (W); 3.0–4.5, shard meds 3.3–4.0 (L) | 36 specs at the sampled commits (`e2e/e2e-shards.mjs`) |
| `Annex E2E Tests` (6 shards) | Windows / Linux | 2.6–4.9, shard 1/6 med 4.1, 2–6/6 meds 3.3–3.5 (W); 1.5–3.2, shard 1/6 med 3.0, 2–6/6 meds 1.7–2.4 (L) | 24 specs at the sampled commits (23 as of 2026-12-07); shard 1/6 is solo `agents-across-machines.spec.ts` |
| `Chat E2E Tests` (3 shards) | Windows / Linux | 2.8–4.4, shard meds 3.3–3.8 (W); 1.7–2.9, shard meds 2.1–2.8 (L) | 22 specs (`e2e/chat-shards.mjs`) |
| `Stable-mode E2E Tests` | Windows / Linux | 2.2 / 2.7 / 3.2 (W); 1.8 / 1.9 / 2.6 (L) | 2 specs (`stable-mode`, `layout-default`) |
| `Classic layout E2E Tests` (1 shard) | Windows / Linux | 2.2 / 2.8 / 3.2 (W); 1.9 / 2.1 / 2.3 (L) | 6 specs at the sampled commits (7 as of 2026-12-07; `e2e/classic-specs.mjs`) |
| `Copilot SDK chunk` | Windows / Linux | 2.2 / 2.6 / 3.0 (W); 2.2 / 2.5 / 2.6 (L) | Static bundle + staged native check; skips Electron download |
| `Typecheck + API surface` | Linux | 1.1 / 2.7 / 3.3 | Pre-warm `47586846960`–`47597888025`: `2.4–3.3 min` (`144–195s`); first warm post-#4817 `main` run `47599128354`: **1.1 min (67s)** (warm PR `47600495422`: **1.2 min, 69s**) |
| `ESLint (errors only)` | Linux | 0.7 / 0.7 / 2.0 | Warm cache: `0.7–0.9 min` (`39–55s`; PR sample `0.7–0.9 min`); cold rebuild on `47599128354` (#4822 changed ESLint rules): **2.0 min (121s)** |
| `Codex app-server schema drift` | Linux | 0.25 / 0.28 / 0.30 | Vendored binding check |
| `Plan the run` / `Workflow lint (actionlint)` | Linux | 0.23 / 0.24 / 0.30 (`Plan`); 0.10 / 0.15 / 0.23 (`actionlint`) | Fast gating setup and workflow lint |

Compared with the 2026-10-16 baseline below (~560 unit files, ~28 E2E specs), the test suite has grown to **2,077 unit files** (the count recorded in the earlier documentation snapshot; the current count and how it is made are in the [Coverage map](#coverage-map)) and **88 E2E specs** at the sampled `main` commits (87 as of 2026-12-07) across more parallel E2E jobs (including 6 Annex shards, 3 Chat shards, Stable-mode and Classic layout). Total runner-minutes are therefore higher (`~69` Linux runner-min on an ordinary PR; `~181` Linux+Windows runner-min on `main`), and **unit shards (~10–13 min)**—rather than `build` + E2E—are now the typical wall-clock long pole.

## Historical baseline (2026-10-16, pre-#1984 / #1984 transition)

The measurements and before/now/proposed analysis in this section are **historical**: they were collected before the current matrix and suite growth to justify the #1984 macOS reduction and build-once architecture.

These are from the Validate runs between 2026-10-16 07:00 and 2026-10-17 06:40 UTC: 187 runs (193 attempts), 186 of them for PRs, across 67 PR branches. They were collected with `gh api …/actions/runs/{id}/attempts/{n}/jobs`. Most of the runs used the pre-#1984 matrix. Times are minutes: queue is job created to started, and run is started to completed.

| Job | OS | Queue p50 | Queue p90 | Run p50 | Run p90 |
|---|---|---|---|---|---|
| E2E | macOS | 6.2 | 34.5 | 14.2 | 17.1 |
| E2E | Windows | 0.0 | 0.1 | 12.8 | 13.6 |
| E2E | Linux | 0.0 | 0.0 | 11.4 | 12.2 |
| Annex E2E | macOS | 8.9 | 39.8 | 8.0 | 10.0 |
| Annex E2E | Windows / Linux | 0.0 | 0.1 | 7.2 / 6.1 | 7.9 / 6.5 |
| Unit + Component | macOS | 7.3 | 41.4 | 4.5 | 5.4 |
| Unit + Component | Windows / Linux | 0.0 | 0.1–0.5 | 6.1 / 4.3 | 6.7 / 5.5 |
| Typecheck | macOS / Windows / Linux | 4.7 / 0 / 0 | 37.0 / 0.2 / 0.6 | 1.1 / 1.4 / 0.7 | 1.4 / 1.8 / 0.8 |
| Linux package smoke | Linux | 0.0 | 0.0 | 6.4 | 6.9 |
| Lint, API surface | Linux | 0.0 | 0.3–0.4 | 0.8 | 0.8 |

- **macOS load:** across the 119 runs with a complete macOS leg, macOS used 27.2 minutes per run at the median (p90 32.1). macOS took about 30% of all runner minutes, 3,579 of 11,778, on 5 of the ~65 runners. It was the only queue: 5 running and 89 queued at the snapshot, against 51 running and 0 queued on Linux and Windows.
- **Dominant steps:**
  - "Build app" (`electron-forge package`) took 4.5 (Linux), 5.1 (Windows) and 6.0 (macOS) minutes, and it ran in every E2E and Annex E2E job: 6 packages per run.
  - E2E execution took 6.5 to 7.4 minutes, and `npm ci` 0.5 to 0.7.
  - `tsc` ran 4 times per run, on 3 OSes plus the API surface job.
- **Superseded runs:** 75 of 193 attempts were cancelled by a newer push. Jobs already running when that happened burned 163 macOS minutes.
- **Flakes:**
  - Unit failed and then passed on rerun of the same commit 5 times (3 macOS, 2 Windows).
  - E2E failed on 9 macOS commits, against 5 Linux and 2 Windows.

### Historical compute and long pole: before, now and proposed (2026-10-16)

These are per-job medians from the 2026-10-16 historical table above. The proposed figures were estimates for the #1984 redesign, built from those same medians:
- **Unit shards:** half the test step, plus the job overhead.
- **E2E shards:** a third of the test step, plus overhead and an artifact download.
- **The build job:** the old "Build app" step, plus overhead and the upload.

#### Per PR run (2026-10-16 historical, minutes of runner time)

| | Linux | Windows | macOS | Total | macOS jobs | Long pole |
|---|---|---|---|---|---|---|
| **Before** (pre-#1984: E2E on all 3 OSes) | 30.5 | 27.5 | 27.8 | 85.8 | 4 | macOS E2E: 14.2 run, ~20.4 with the median queue, ~52 at p90 |
| **Now** (#1984 + #1995: no E2E on PRs, no macOS) | 6.6 | 7.5 | 0 | 14.1 | 0 | Windows unit, 6.1 |
| **Proposed** | ~22.6 | ~27.1 | ~4.2 average (2.5 always, plus 9.3 on 18%) | ~54 | 1, or 2 for 18% of PRs | Windows build then E2E shard, ~10.5 |

Proposed against before, with the same coverage:
- **Total compute:** −37%.
- **Long pole:** −26% on run time alone, or −49% once the median macOS queue is counted.
- **macOS minutes:** 27.8 → ~4.2 average (−85%), with at most ~12 in the worst case.
- **macOS jobs:** at most 2 per PR, both shorter than the Linux/Windows critical path.

With demand down from 4 macOS jobs per PR to ~1.1, the macOS queue that drove the p90 should drain too.

Proposed against now (at the 2026-10-16 snapshot): more compute, because E2E returns to every PR. At that point, PRs got no E2E at all, and E2E problems only surfaced after merge.

#### Per push to main (2026-10-16 historical)

| | Linux | Windows | macOS | Total |
|---|---|---|---|---|
| Before and now (full matrix) | 30.5 | 27.5 | 27.8 | 85.8 |
| Proposed | ~29.0 (with the package smoke test) | ~27.1 | ~4.2 average | ~60 (−30%) |

#### If E2E should stay opt-in on PRs (2026-10-16 historical)

Gating the `build` job on `complete`, as #1984 did, gave a lean PR at that baseline:
- **Compute:** about 7.0 on Linux, 7.3 on Windows and 2.5 on macOS, ~17 minutes in total.
- **Long pole:** a Windows unit shard, ~3.7 minutes. That was 40% shorter than the 6.1-minute baseline.
- **Pushes to main:** they kept the ~30% saving.

## Follow-ups

- **Webpack-only build:** Validate already skips duplicate webpack `fork-ts-checker` work in `build` via `CLUBHOUSE_STANDALONE_TYPECHECK=1` (#4737). E2E still only needs `.webpack/`, while `electron-forge package` also packages the app into `out/`, so a webpack-only build or webpack filesystem cache remains an open follow-up.
- **Shard balancing and unit timing:** E2E, Annex E2E (rebalanced to 6 shards in #4713/#4735), Chat E2E and Classic layout E2E each run explicit lists balanced from per-shard JUnit times, because Playwright's `--shard` splits by test count (#2843). A new spec goes in the list with the most room in `e2e/e2e-shards.mjs`, `e2e/chat-shards.mjs` or `e2e/classic-specs.mjs`; `test/e2e-shards.test.ts` and `test/chat-e2e-shards.test.ts` fail if one is missing. JUnit leaves out each spec's app launch, a few seconds per spec (twice that for Annex), so count it when balancing. On Windows units, 18 slow suites are balanced across the two isolated heavy jobs (#4795), and daily runs emit non-gating per-job slow unit-file step summaries (`scripts/ci/unit-slow-files-report.mjs`, #4810) to spot future drift. Because scheduled Linux unit shards run with V8 coverage instrumentation (#4530), their nightly slow-file durations are not comparable to uncovered PR/`main` or Windows benchmarks.

## Stable candidate

`.github/workflows/stable-candidate.yml` checks the Preview gates in a real packaged build. `isPreviewEligible` is always true unpackaged and on a prerelease version, so neither E2E nor a beta can show what a stable build does.

It's a file of its own because dispatching `validate.yml` runs its complete matrix. Its only trigger is `workflow_dispatch`, with a `stable_candidate` input that's off by default, and `scripts/ci/stable-candidate.mjs` refuses to do anything unless it's on a hosted runner, on that dispatch, with the input on. To run it, once the workflow is on the default branch:

```
gh workflow run stable-candidate.yml --ref main -f stable_candidate=true -f candidate_sha=<full sha>
```

**Which source is which:** there are two checkouts, and `provenance.json` records both SHAs.
- **Candidate:** `candidate/`, at `candidate_sha`. This is the only source packaged, with its own `forge.config.ts` and `node_modules`. `candidate_sha` must be a full 40-character SHA of a commit on `main`, and it must include the `core:startup` fields below. The run checks the input's format before checking anything out, then checks that `git rev-parse HEAD` equals it, that it's on `main` and that no tracked file changed. It does that before `npm ci`, before packaging, after packaging and before every launch. The packaged main bundle must also carry `candidate_sha` as its build commit.
- **Harness:** `harness/`, at the workflow's own revision (`github.sha`, from `--ref`). This is the script, its checks and the seeds, and none of it is packaged. A harness fix can be re-run against the same candidate without moving it, and the candidate can't change the checks.

**What it builds:** the candidate with `package.json` at its base version (`0.42.0-beta.13` becomes `0.42.0`), for packaging only, restored afterwards. It has no signing, notarization, secrets, environment or installers, and it commits and publishes nothing. On macOS, Apple Silicon needs a signature to run, so a copy in the runner temp gets `codesign --force --deep -s -`. On Linux, the job makes `chrome-sandbox` root-owned with mode 4755, as the package does at install, and the sandbox stays on. `provenance.json` records the source commit, ASAR hash, fuses (they must match the hardened values) and every difference from a release.

**How it launches:** each launch gets a disposable `CLUBHOUSE_USER_DATA` under the runner temp, which also redirects home, plus `CLUBHOUSE_DISABLE_AUTO_UPDATE=1`, `CLUBHOUSE_ANNEX_LOOPBACK_ONLY=1` and `CLUBHOUSE_ANNEX_EPHEMERAL=1`. The environment is an allowlist, so no CI credential reaches the app, and `CLUBHOUSE_TEST_STABLE_BUILD` is refused. No agent wakes and no CLI runs.

**The matrix:** Preview off and on, flags absent and present, on fresh and beta state, plus beta state through Preview on, off and on in one profile. The seeds are shared with `e2e/stable-mode.spec.ts`, in `e2e/stable-state-seeds.mjs`.

**What each result proves** (`results.json`):

| Result | Source | Proves | Doesn't prove |
|---|---|---|---|
| `main` | `previewEligible`, `newChrome` and `chatEnabled` in the app's `core:startup` record | The packaged app's main-process gates, its real version and that it starts | What the window drew |
| `renderer` | `--remote-debugging-port` and CDP `Runtime.evaluate` | The layout on screen, the Settings pages, the flags the preload returns, and main's runtime decision for the Chat-mode agent | A real wake |
| `files` | Bytes on disk after quitting | With Preview off, saved beta state is untouched | |

Playwright's `_electron.launch` can't drive a hardened build, because it needs `--inspect` and that fuse is off. CDP is used directly, since all this needs is `Runtime.evaluate`, and it doesn't rely on Playwright's browser-level commands.

The job is green only if every result ran and passed. If CDP can't connect, `main` and `files` still report, the summary says `incomplete`, and the job fails.

**Artifact:** results, provenance and logs for 7 days, checked to hold no app, archive or installer.

**CI budget:** nothing depends on it, so it can't lengthen the long pole. It costs one macOS job per dispatch, of up to 45 minutes. A PR touching only the [stable-candidate-only files](#deciding-what-a-change-needs) runs lint, workflow lint, Codex schema drift, typecheck and unit tests, Windows unit jobs included (those paths are Windows-relevant), with no E2E and no macOS build.

## Unsigned desktop integration artifacts

The existing hosted macOS packaging jobs also upload `clubhouse-integration-<arch>-<commit>` for seven days. `scripts/ci/package-integration.mjs` registers a Forge configuration object directly; a separate config filename can be overridden by Forge auto-discovery. The artifact uses the Clubhouse Integration display name, a distinct bundle identifier and a run-specific integration version. The script asserts the resolved configuration disables explicit signing, notarization and the fuse plugin's implicit ARM64 ad-hoc signing. All six production hardening fuses are retained and checked on the output. Production packaging configuration remains unchanged.

The archive contains the app, source-commit/ASAR-hash/fuse provenance and instructions. It is uploaded only as a CI artifact, never a release. No URL-scheme association is declared by the test bundle. Packaging does not launch it or verify its executed embedded runtime; the provenance explicitly records those limits. Any later launch requires separate authorization, a disposable profile, updates disabled and loopback-only ephemeral Annex settings. No local build/test/app invocation is required to produce this artifact.

The Windows build also runs `scripts/ci/smoke-packaged.mjs`. This hosted-only check launches the actual packaged executable with an isolated profile, updates/Annex disabled, no inherited CI credentials and no sandbox or inspector override. It checks the existing startup log for `packaged: true` and the embedded Electron/Node/Chromium versions, verifies the six hardened fuse values, records the binary hash, then stops only its owned process tree. The uploaded `packaged-runtime-*` evidence covers packaged Windows startup; development E2E, Annex/network tests and other platforms' packaged launch are separate checks.

The raw Linux package startup attempt in run 40053080627 aborted before runtime reporting because its `chrome-sandbox` lacked root ownership/mode 4755. No sandbox flags, privileged helper permissions or host security settings were changed. Linux installer production remains checked separately; this is not a successful Linux packaged-launch test.

## Pausing macOS

Since 2026-11-16, desktop macOS jobs in Validate are **paused** to free the shared macOS runners for Clubhouse Go (maintainer decision). While `MACOS_PAUSED` is `'true'` in the Validate "Plan the run" step:

- No Validate run starts a macOS job: not on PRs, pushes to `main`, the daily schedule or `full-ci`. The `macOS unit` and `macOS build + E2E smoke` jobs show as **skipped**, never as passed, and the run summary says macOS was paused. Linux and Windows checks are unchanged.
- Coverage gap: macOS-only behaviour (window chrome, Cmd shortcuts, the macOS node-pty spawn helper, macOS packaging) isn't checked per PR or per merge.
- One-off macOS check: Actions > Validate > Run workflow on `main` with **Run macOS jobs** checked, or `gh workflow run Validate --ref main -f macos=true`. That runs the complete matrix, macOS included, for the chosen ref, plus the macOS build + E2E smoke, the only job that launches the packaged macOS app (terminal included).
- To resume: set `MACOS_PAUSED: 'false'` in `.github/workflows/validate.yml` and run one manual macOS check on `main` to catch anything that landed while paused.

`release.yml` and `stable-candidate.yml` are unaffected; they're dispatched by hand for releases.
