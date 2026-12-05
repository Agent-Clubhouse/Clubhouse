---
name: prepare-beta
description: Prepare a beta prerelease by analyzing commits since the last stable tag, classifying changes, proposing version + release notes, and opening a version bump PR for the preview channel
---

# Prepare Beta Skill

Automates the beta prerelease preparation workflow. A beta publishes to the preview update channel so testers can validate before a stable release. The pipeline is tag-driven: a `-beta.N` tag (e.g., `v0.34.0-beta.1`) triggers a preview build.

Beta versions use proper semver prerelease format (`0.34.0-beta.1`) and support multiple iterations (`beta.1` → `beta.2` → … → stable) without consuming version numbers.

## Scope, evidence and user-only GO

Freeze the candidate SHA and included PRs before drafting. Record each run’s steps, commands, observed SHAs, checks, failures, rerun justification and outstanding acceptance in the preparation report, outside the public bump PR body. Use public product language only: no private names or external links in notes. Carry a `# Known limits` section for concrete limitations and pending acceptance.

Never bump, tag or publish without the user’s explicit GO. A preparation request or approval of wording is not GO. After the bump merges, verify main CI is green on the exact bump merge commit, not a later head, before presenting tag commands. At most one rerun is allowed, only for a demonstrated known-flaky test (for example the Windows Settings test); otherwise stop and fix the failure.

Present this block to the user before release execution:

> USER-ONLY GO: Confirm the exact version, scope, notes and bump commit. Pushing the signed tag publishes immediately: the release environment has no approval gate. Only you run the tag/push commands after exact-commit main CI is green. The agent never tags or publishes.

Return to standby following the managed Identity block (“return to your standby branch”).

## Prerequisites

- You must be on a clean working tree (no uncommitted changes)
- `gh` CLI must be authenticated
- The repository must have at least one existing `v*` tag

## Phase 1: Gather Data

1. **Switch to main and pull latest:**
   ```bash
   git checkout main && git pull origin main
   ```

2. **Read current version** from `package.json` (the `"version"` field).

3. **Freeze scope:** record the candidate main SHA, included PRs, previous stable tag and previous beta tag for this base. Do not absorb later merges silently; reopen scope review if the candidate changes.

4. **Read the previous stable release and every beta for this base**, using read-only `gh release list` and `gh release view`. The stable tag is the baseline for the full running log. The previous beta is only the baseline for “New in this beta”. Keep the same base across beta iterations.

5. **Collect both ranges**, with `git log <previous-stable>..<candidate> --format='%H %s' --no-merges` and `git log <previous-beta>..<candidate> --format='%H %s' --no-merges`. Read diffs where needed. Reconcile the full range against prior notes so earlier content is retained and expanded.

## Phase 2: Classify Commits

For each commit, assign exactly one category using the rules below. Apply them in order — first match wins.

### Classification Rules

| Priority | Signal | Category |
|----------|--------|----------|
| 1 | Prefix `feat:` or `feat(...):`; or commit clearly introduces new user-visible functionality | **Feature** |
| 2 | Prefix `fix:` or `fix(...):`; or commit fixes a bug visible to end users | **Bug Fix** |
| 3 | Prefix `perf:` or `perf(...):`; or commit improves performance, forward-looking API changes, or internal optimizations that *could* affect UX but are invisible | **Internal** |
| 4 | Prefix `chore:`, `ci:`, `test:`, `docs:`, `build:`, `refactor:`; or commit is infrastructure, test coverage, devops, tooling | **Non-User** |
| 5 | Ambiguous commits — read the full message and diff summary to decide. When in doubt, classify as **Internal**. | — |

### Special handling
- **Version bump commits** (e.g., `chore: bump version to X.Y.Z` or `chore: bump version to X.Y.Z-beta.N`) — skip entirely, these are release mechanics.
- **Runtime-critical dependency bumps** — a `chore(deps)` commit that bumps Electron, `node-pty`, `@xterm/xterm`, or any dependency listed in `.github/dependabot.yml`'s `ignore` list is classified as **Internal**, not **Non-User**. These bumps can affect runtime behavior and should remain visible to beta testers.
- **Merge commits** are already excluded by `--no-merges`.

## Phase 3: Coalesce

Reduce the classified list by merging related entries:

1. **Feature absorbs its fixes:** If a feature was added and subsequent commits fix bugs *in that same feature*, collapse them into the single feature row. The feature description should reflect the final working state.
2. **Multiple fixes in one area → one row:** If several bug fixes target the same component or behavior, combine into a single descriptive bug fix row.
3. **Keep distinct items separate:** Don't over-merge. Two unrelated bug fixes stay as two rows.

After coalescing, you should have a clean list with categories: **Feature**, **Bug Fix**, **Internal**. **Non-User** items are dropped entirely, but runtime-critical dependency bumps classified as **Internal** remain in the release-notes table.

## Phase 4: Propose Beta Release

Present the following to the user:

### Recommended Version

Determine the base version first, then apply the beta suffix:

- If the classified list contains at least one **Feature** → **minor** version bump (e.g., `0.33.0` → `0.34.0-beta.1`)
- If no features, only bug fixes and/or internals → **patch** version bump (e.g., `0.33.0` → `0.33.1-beta.1`)
- **Never** propose a major version bump

**Beta increment rules:**
- If no existing beta tags for this base version → `<base>-beta.1`
- If there are existing beta tags (e.g., `v0.34.0-beta.1` already exists) and the last tag is a beta for the same base → increment: `<base>-beta.2`
- Keep the base version throughout its beta cycle; a different base requires a user-owned scope decision.

The beta tag will be `v<version>` (e.g., `v0.34.0-beta.1`).

### Release Title

A brief phrase (not a full sentence, no period): a short summary of the biggest and best things since the last stable. Keep it to about 50 characters and at most 4 items.

- **Judge it fresh each beta.** Rank everything since the last stable and name the top items. If there is a standout feature, name it (`"New Group Projects Board"`); if several, name the top few or generalize (`"Plugin System & Agent Improvements"`); if only fixes and internals, `"Bug Fixes & Performance Improvements"`.
- **Never grow it by appending.** A later beta's title is not the previous title plus the new thing. Something new gets in only if it outranks an item already there, and then it replaces that item.
- **Keep it recognisably continuous.** When the headline items haven't changed, keep the previous beta's title as is; change it only when the ranking warrants it.
- **Never name only the latest delta** (for example `Antigravity Fixes, HTML Preview & Safer Deletes`). The latest delta belongs under `## New in this beta`.
- Get the previous title from the previous beta's release (`gh release view v<base>-beta.<N-1> --json name`) and check the proposal: `node scripts/ci/release-notes.mjs check-beta-title --previous "<previous>" --proposed "<proposed>"`. It exits 1 when the title is over 50 characters or names more than 4 items, and prints both titles. It doesn't compare them; that judgement is yours and the user's.
- In the preparation report, show the previous and proposed titles side by side, with a one-line reason for any change.

### Running release log

Each beta carries ONE expanding “since last stable” log for its base version. Preserve earlier beta content, merge related fixes into their feature descriptions and expand scope as it grows. Titles and entries may move from minor to moderate prominence as scope grows; never replace the log with only the latest delta. Keep the existing New Features, Bug Fixes and Improvements groups.

Start the extracted notes with `## New in this beta`, above `# New Features`, with 3–6 short bullets covering this beta’s new features and notable fixes. It is a standalone summary, never nested inside New Features. Follow with a short “Cumulative changes since last stable (v<stable>).” intro, then `# New Features`, `# Bug Fixes`, `# Improvements`, and `# Known limits`, each cumulative since stable. Carry unresolved limits forward and remove only with evidence. The shared release-notes validator used by release.yml and republish-notes.yml accepts this first heading; preserve the `Release: <title>` first line in the bump PR body.

No private project names or external links in public notes. Keep raw commits and run evidence in the private preparation report.

### Raw Commit List

In the private preparation report, show the full raw commit list (one-liners) with their classifications for transparency.

### Ask for Feedback

Use `AskUserQuestion` or direct prompting to ask the user:
- Is the version correct?
- Is the release title good? (Show the previous beta's title beside it.)
- Any edits to the running release log?
- Ready to proceed?

Iterate until the user confirms. Do not proceed to Phase 5 until explicit user GO.

## Phase 5: Create Version Bump PR

Only after the user explicitly says GO for the exact version, scope, title and notes:

1. **Create branch:**
   ```bash
   git checkout -b release/<full-version> main
   ```
   Where `<full-version>` includes the beta suffix (e.g., `release/0.34.0-beta.1`).

2. **Update version in `package.json`:**
   Change the `"version"` field to the full version **including the `-beta.N` suffix** (e.g., `0.34.0-beta.1`). This is critical — unlike legacy RC tags, beta versions are stored in `package.json` and the release pipeline verifies the tag matches.

3. **Commit:**
   ```bash
   git add package.json
   git commit -m "chore: bump version to <full-version>"
   ```

4. **Push:**
   ```bash
   git push -u origin release/<full-version>
   ```

5. **Open PR** using `gh pr create`. The PR format is critical — the release pipeline extracts release notes from the PR body.

   - **Title:** `chore: bump version to <full-version> (Preview)`
   - **Body:** Markdown with the following structure. The first line **must** be the `Release:` title — the release pipeline parses this to populate the update banner. Skip any section that has no items.

   ```markdown
   Release: <Release Title>

   ## New in this beta
   - New feature since the previous beta
   - Notable fix since the previous beta
   - Another noteworthy change since the previous beta

   Cumulative changes since last stable (v<stable>).

   # New Features
   - Retained and expanded feature entries from all betas of this base

   # Bug Fixes
   - Cumulative fixes since stable

   # Improvements
   - Cumulative improvements since stable

   # Known limits
   - Concrete limits and outstanding acceptance
   ```

   Section mapping:
   - **Feature** rows → `# New Features`
   - **Bug Fix** rows → `# Bug Fixes`
   - **Internal** rows → `# Improvements`

   Use a HEREDOC to pass the body:
   ```bash
   gh pr create --title "chore: bump version to <full-version> (Preview)" --body "$(cat <<'EOF'
   Release: <Release Title>

   ...body content...
   EOF
   )"
   ```

## Phase 6: Provide Tag Commands

The release pipeline takes the notes from the PR that bumped `package.json` to the tag's version, and **fails when the tag isn't on that bump commit** (other PRs merged after the bump would ship without being in the notes). So the tag must name the bump PR's merge commit, not `main`.

### Beta Tag (run after PR merge)

Once the PR has merged, look up its merge commit and check whether `main` has moved past it:

```bash
git fetch origin main
BUMP_SHA=$(gh pr view <pr-number> --json mergeCommit --jq .mergeCommit.oid)
git log --oneline "$BUMP_SHA"..origin/main
```

Then print the exact tag command, with the real sha filled in (not a variable):

```bash
git tag -s v<full-version> -m "<Release Title> (Beta)" <bump-merge-sha> && git push origin v<full-version>
```

If `git log` listed any commits, warn the user: `main` has moved past the bump commit, so those PRs are **not** in this beta. Tagging `<bump-merge-sha>` is still correct; don't tag `main` instead. If they want the later PRs in this beta, they need another bump PR (or to edit this PR's notes and use the `RELEASE_NOTES_ALLOW_PAST_BUMP` override described in `.github/workflows/release.yml`).

The tag must be signed (`-s`); the pipeline rejects unsigned tags. Pushing it triggers the preview release pipeline: builds are published to the preview channel (`preview.json`) and the GitHub release is marked as a prerelease.

If shipped notes need correction, report the proposed correction to the user. Do not dispatch a publishing workflow yourself.

### Stable Promotion (run after beta validation)

Once the beta has been tested and validated, the same base version can be promoted to stable. This requires a separate version bump PR (use the `prepare-release` skill) to set `package.json` to the clean version (e.g., `0.34.0`) before tagging. That skill prints the tag command for its bump merge commit, in the same form:

```bash
git tag -s v<base-version> -m "<Release Title>" <stable-bump-merge-sha> && git push origin v<base-version>
```

This triggers the stable release pipeline: builds are published to the stable channel (`latest.json`), `history.json` is updated, and the GitHub release is created as a full release.

**Multiple betas:** If additional testing reveals issues, create another beta (`beta.2`, `beta.3`, etc.) by running this skill again. Each beta increments the beta number while keeping the same base version.

Then return to your standby branch:
```bash
git checkout <agent-name>/standby
```

## Critical Rules

1. **Never tag or push tags yourself** — only the user does this after PR merge.
2. **Never propose a major version bump.**
3. **Non-User changes never appear in the release title, release notes table, or PR body.**
4. **Internal changes appear in the table and PR body (as "Improvements") but not in the release title.**
5. **The PR body format is load-bearing** — the release pipeline parses `Release: <title>` from the first line and the section content as release notes. Do not add extra markdown, emoji, test plans, or co-authored-by lines to the PR body. The pipeline fails unless the notes start with `## New in this beta`, `# New Features`, `# Bug Fixes` or `# Improvements`, and fails on PR-description content such as `Fixes #N`, `## Validation`, `npm run` or checklists.
6. **Version bump commits from previous releases must be skipped** during classification.
7. **Iterate with the user** — do not open the PR until the user explicitly confirms the version, title, and notes.
8. **The full version including `-beta.N` is stored in `package.json`** — the release pipeline verifies the tag version matches `package.json` for beta tags (unlike legacy RC tags which skipped this check).
9. **Beta tags trigger the preview pipeline** — the release workflow detects `*-beta.*` patterns as preview releases.
10. **Tag the bump PR's merge commit, never the tip of `main`** — the release pipeline fails when the tag sits past the bump commit.
