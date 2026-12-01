# Disposable conflict flow

Standalone source: `0067857397ddf3d9194fb2aa22cd4e17d9b86f02`.

A temporary Git repository has main and selected branches with conflicting edits to the same `conflict.txt`; the selected branch is a registered linked worktree. Root has its own same-named file and an unrelated dirty sentinel. No remote is configured. Git hooks and signing are disabled for these fixtures; no provider/browser is involved.

The standalone test uses the actual `createGitOps` renderer adapter and mounted `ChangesReview`. Its modeled preload transport checks the selected host/project, invokes the actual `resolveGitTarget` with host-owned registration and actual Git worktree discovery, and calls real Git service methods. It verifies UU conflict status and conflict-marker diff, a refused pre-resolution commit through the normal Changes commit button, selected file staging through the normal Git operation entry point, and merge commit through the Changes commit button. Resolved index content, clean selected status and exactly the two original branch parents are asserted. Root HEAD, root index, same-named root content and root dirty status remain unchanged.

Standalone edit/save is deferred: `plugin-api-files.ts` on this source throws for remote `writeFile`. The test explicitly substitutes a temporary host fixture file write; this is NOT remote editor save acceptance. No paired desktop/phone session is claimed. The rich diff renderer is stubbed; Git read/status/stage/commit services and native temporary Git are real. Transport authentication/serialization are modeled, not an actual paired link.

Command: `vitest run --project renderer src/renderer/features/agents/review/conflict-flow.evidence.test.tsx --maxWorkers=1` — 1 passed. Raw result: `conflict-standalone.txt`.

A separate exploration of the ordinary unstage checkbox exposed an inherited local Git-status issue: leading spaces are trimmed before porcelain parsing, so a first unstaged path `conflict.txt` appears as `onflict.txt`. The proof uses explicit-file staging via the standard adapter and does not claim the checkbox unstage/edit/restage route works around this defect. No production fix is included on the evidence branch.
