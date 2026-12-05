---
name: prepare-release
description: Prepare a new release by analyzing commits since the last tag, classifying changes, proposing version + release notes, and opening a version bump PR
---

# Prepare Release Skill

Automates the release preparation workflow: analyze changes since the last release, propose a version bump with release notes, and open a PR that feeds the tag-driven release pipeline.

## Scope, evidence and user-only GO

Freeze the candidate SHA and included PRs before drafting. Record each run’s steps, commands, observed SHAs, checks, failures, rerun justification and outstanding acceptance in the preparation report, outside the public bump PR body. Use public product language only: no private names or external links in notes. Carry a `# Known limits` section for concrete limitations and pending acceptance.

Never bump, tag or publish without the user’s explicit GO. A preparation request or approval of wording is not GO. After the bump merges, verify main CI is green on the exact bump merge commit, not a later head, before presenting tag commands. At most one rerun is allowed, only for a demonstrated known-flaky test (for example the Windows Settings test); otherwise stop and fix the failure.

Present this block to the user before release execution:

> USER-ONLY GO: Confirm the exact version, scope, notes and bump commit. Pushing the signed tag publishes immediately: the release environment has no approval gate. Only you run the tag/push commands after exact-commit main CI is green. The agent never tags or publishes.

Return to standby following the managed Identity block (“return to your standby branch”).

## Prerequisites

- You must be on a clean working tree (no uncommitted changes)
- `gh` CLI must be authenticated
- The repository must have at least one stable `vX.Y.Z` tag (a beta tag alone is not a baseline)

## Phase 1: Gather Data

1. **Switch to main and pull latest:**
   ```bash
   git checkout main && git pull origin main
   ```

2. **Read current version** from `package.json` (the `"version"` field).

3. **Check for prerelease suffix:**
   If the current `package.json` version carries a prerelease suffix (`-beta.N`; `release.yml` rejects any other shape, including `-rc.N`), the target stable version **is** the base version with the suffix stripped. Do not apply minor or patch bump logic; record the prerelease base version as the target (e.g., `0.41.0-beta.5` → `0.41.0`). Then continue with steps 4 and 5 and Phases 2 and 3 as usual: the notes for a promoted release cover everything since the previous stable tag, betas included. Only Phase 4's bump logic is skipped. This mirrors the promotion path documented in the sibling `prepare-beta/SKILL.md` stable promotion section.

4. **Find the last stable release:**
   ```bash
   git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1
   ```
   This is the baseline. All commits between this tag and `HEAD` are candidates. Stable notes always start from the previous stable tag, never a beta: `--sort=-v:refname` puts `v0.42.0-beta.14` above `v0.42.0`, so without the filter a patch release would be diffed from a beta. This applies to prerelease promotion too. If the command prints nothing, stop and tell the user: there is no stable baseline to draft notes from.

5. **Collect commits since the last stable tag** (from step 4):
   ```bash
   git log <last-tag>..HEAD --oneline --no-merges
   ```
   Also collect the full messages for classification:
   ```bash
   git log <last-tag>..HEAD --format='%H %s' --no-merges
   ```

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
- **Version bump commits** (e.g., `chore: bump version to X.Y.Z`) — skip entirely, these are release mechanics.
- **Runtime-critical dependency bumps** — a `chore(deps)` commit that bumps Electron, `node-pty`, `@xterm/xterm`, or any dependency listed in `.github/dependabot.yml`'s `ignore` list is classified as **Internal**, not **Non-User**. These bumps can affect runtime behavior and should remain visible in release notes.
- **Merge commits** are already excluded by `--no-merges`.

## Phase 3: Coalesce

Reduce the classified list by merging related entries:

1. **Feature absorbs its fixes:** If a feature was added and subsequent commits fix bugs *in that same feature*, collapse them into the single feature row. The feature description should reflect the final working state.
2. **Multiple fixes in one area → one row:** If several bug fixes target the same component or behavior, combine into a single descriptive bug fix row.
3. **Keep distinct items separate:** Don't over-merge. Two unrelated bug fixes stay as two rows.

After coalescing, you should have a clean list with categories: **Feature**, **Bug Fix**, **Internal**. **Non-User** items are dropped entirely.

## Phase 4: Propose Release

Present the following to the user:

### Recommended Version

- If the current version carries a prerelease suffix (`-beta.N`), recommend the prerelease base version as the target (determined in Phase 1, step 3). Still present it to the user and wait for explicit confirmation before proceeding.
- If the current version is a clean release (no prerelease suffix):
  - If the classified list contains at least one **Feature** → **minor** version bump (e.g., `0.26.0` → `0.27.0`)
  - If no features, only bug fixes and/or internals → **patch** version bump (e.g., `0.26.0` → `0.26.1`)
  - **Never** propose a major version bump

### Release Title

A brief phrase (not a full sentence, no period) capturing the marquee theme. Guidelines:
- If there is a standout feature, name it: `"New Group Projects Board"`
- If multiple features, generalize: `"Plugin System & Agent Improvements"`
- If only fixes/internals: `"Bug Fixes & Performance Improvements"`
- If nothing meaningful: `"Various Bug Fixes & Improvements"`
- Keep it short: about 50 characters and at most 4 items. Check it with `node scripts/ci/release-notes.mjs check-beta-title --previous "<last beta title>" --proposed "<proposed>"`.
- When stable follows a beta cycle, judge the title fresh as a short summary of the biggest and best things since the last stable, the same way the betas were titled. Usually that is the last beta's title, unchanged; replace an item only if something outranks it, never append, and never title a stable after the last beta's delta. Show the last beta's title beside the proposal in the report, with a one-line reason for any change.

### Release Notes Table

Present a markdown table:

```
| Type | Description |
|------|-------------|
| Feature | ... |
| Bug Fix | ... |
| Internal | ... |
```

- **Non-User** items are excluded from this table.
- **Internal** items are included in the table but excluded from the release title.
- If a category is empty, omit its rows entirely.
- Descriptions should be user-friendly, concise, and written in past tense (e.g., "Added model selector to agent settings", "Fixed plugin permission popups clipping under panels").

### Raw Commit List

Below the table, show the full raw commit list (one-liners) with their classifications for transparency, so the user can verify the coalescing was reasonable.

### Ask for Feedback

Use `AskUserQuestion` or direct prompting to ask the user:
- Is the version correct?
- Is the release title good?
- Any edits to the release notes table?
- Ready to proceed?

Iterate until the user confirms. Do not proceed to Phase 5 until explicit confirmation.

## Phase 5: Create Version Bump PR

Only after the user explicitly says GO for the exact version, scope, title and notes:

1. **Create branch:**
   ```bash
   git checkout -b release/<new-version> main
   ```

2. **Update version in `package.json`:**
   Change the `"version"` field to the new version. Only `package.json` needs updating.

3. **Commit:**
   ```bash
   git add package.json
   git commit -m "chore: bump version to <new-version>"
   ```

4. **Push:**
   ```bash
   git push -u origin release/<new-version>
   ```

5. **Open PR** using `gh pr create`. The PR format is critical — the release pipeline extracts release notes from the PR body.

   - **Title:** `chore: bump version to <new-version>`
   - **Body:** Markdown with the following structure. The first line **must** be the `Release:` title — the release pipeline parses this to populate the update banner. Skip any section that has no items. Do not include a section header if its list would be empty.

   ```markdown
   Release: <Release Title>

   # New Features
   - Description A from the confirmed table
   - Description B from the confirmed table

   # Bug Fixes
   - Description C from the confirmed table

   # Improvements
   - Description D from the confirmed table

   # Known limits
   - Concrete limitations and outstanding acceptance, if any
   ```

   Section mapping:
   - **Feature** rows → `# New Features`
   - **Bug Fix** rows → `# Bug Fixes`
   - **Internal** rows → `# Improvements`

   Use a HEREDOC to pass the body:
   ```bash
   gh pr create --title "chore: bump version to <new-version>" --body "$(cat <<'EOF'
   Release: <Release Title>

   ...body content...
   EOF
   )"
   ```

## Phase 6: Provide Tag Command

The release pipeline takes the notes from the PR that bumped `package.json` to the tag's version, and **fails when the tag isn't on that bump commit** (other PRs merged after the bump would ship without being in the notes). So the tag must name the bump PR's merge commit, not `main`.

Once the PR has merged, look up its merge commit and check whether `main` has moved past it:

```bash
git fetch origin main
BUMP_SHA=$(gh pr view <pr-number> --json mergeCommit --jq .mergeCommit.oid)
git log --oneline "$BUMP_SHA"..origin/main
```

Then give the user a single copy-pasteable command, with the real sha filled in (not a variable):

```bash
git tag -s v<new-version> -m "<Release Title>" <bump-merge-sha> && git push origin v<new-version>
```

Where:
- `<new-version>` is the confirmed version (e.g., `0.27.0`)
- `<Release Title>` is the confirmed release title (e.g., `New Group Projects Board`)
- `<bump-merge-sha>` is the bump PR's merge commit

If `git log` listed any commits, warn the user: `main` has moved past the bump commit, so those PRs are **not** in this release. Tagging `<bump-merge-sha>` is still correct; don't tag `main` instead. The tag must be signed (`-s`); the pipeline rejects unsigned tags.

**Clearly instruct the user:** "Run this command only after the PR is merged to main." If the PR hasn't merged yet, say you'll provide the command with the sha once it has.

If notes need fixing after a release has shipped, report the proposed correction to the user. The user dispatches the **Republish Release Notes** workflow (`.github/workflows/republish-notes.yml`) instead of cutting a new version. Do not dispatch a publishing workflow yourself.

Then return to your standby branch:
```bash
git checkout <agent-name>/standby
```

## Critical Rules

1. **Never tag or push tags yourself** — only the user does this after PR merge.
2. **Never propose a major version bump.**
3. **Non-User changes never appear in the release title, release notes table, or PR body.**
4. **Internal changes appear in the table and PR body (as "Improvements") but not in the release title.**
5. **The PR body format is load-bearing** — the release pipeline parses `Release: <title>` from the first line and the section content as release notes. Do not add extra markdown, emoji, test plans, or co-authored-by lines to the PR body. The pipeline fails unless the notes start with `# New Features`, `# Bug Fixes` or `# Improvements`, and fails on PR-description content such as `Fixes #N`, `## Validation`, `npm run` or checklists.
6. **Version bump commits from previous releases must be skipped** during classification.
7. **Iterate with the user** — do not open the PR until the user explicitly confirms the version, title, and notes.
8. **Tag the bump PR's merge commit, never the tip of `main`** — the release pipeline fails when the tag sits past the bump commit.