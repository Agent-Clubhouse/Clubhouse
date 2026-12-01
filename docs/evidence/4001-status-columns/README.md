# First porcelain row status columns

Follow-up base: `0067857397ddf3d9194fb2aa22cd4e17d9b86f02`. Prior conflict evidence is preserved separately on `evidence/4001-conflict-flow` at `019f3723a`; no changes to that branch or the hosted product head are included here.

The Git status reader passed porcelain output through `.trim()`. If the first row began with the unstaged status column (` M conflict.txt`), this removed its leading space. Parsing then classified the row as staged and dropped the first filename character, yielding `onflict.txt`. A real same-suffix file could therefore receive the row action.

Only the status-output call now requests whitespace preservation. All other result/scalar trimming retains its existing default. Unit cases cover a first unstaged modified/deleted row and scalar branch/remote trimming.

The temporary native-Git fixture creates a registered selected worktree containing both `conflict.txt` and `onflict.txt`, modifies only the first, and leaves a same-named dirty root sentinel. Mounted ChangesReview uses its normal stage and unstage checkbox controls. The modeled preload bridge checks the selected host/project, resolves the actual host-owned registered worktree and invokes real Git services. Assertions verify both action paths are exactly `conflict.txt`, the selected index changes then clears correctly, the suffix sibling stays untouched, and root content/index/HEAD/status are unchanged. There is no configured remote, push, browser, provider or user repository. Rich diff rendering and transport/pairing are modeled; UI row actions, resolver, Git service and filesystem/Git effects are real.

Proof:

- Restoring the original status-output call makes the fixture fail with `path: onflict.txt, staged: true` (red.txt).
- Corrected code: `vitest run --project renderer src/renderer/features/agents/review/status-columns.git.test.tsx --maxWorkers=1` — 1 passed; green.txt contains actual action-path JSON.
- `vitest run --project main src/main/services/git-service.test.ts -t getGitInfo --maxWorkers=1` — 25 passed, 89 unrelated cases skipped (git-info-tests.txt).
- `git diff --check` passed. No new PR was created.
