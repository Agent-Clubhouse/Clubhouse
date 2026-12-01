# Disposable conflict flow

Standalone source: `0067857397ddf3d9194fb2aa22cd4e17d9b86f02`.

A temporary Git repository has main and selected branches with conflicting edits to the same `conflict.txt`; the selected branch is a registered linked worktree. Root has its own same-named file and an unrelated dirty sentinel. No remote is configured. Git hooks and signing are disabled for these fixtures; no provider/browser is involved.

The standalone test uses the actual `createGitOps` renderer adapter and mounted `ChangesReview`. Its modeled preload transport checks the selected host/project, invokes the actual `resolveGitTarget` with host-owned registration and actual Git worktree discovery, and calls real Git service methods. It verifies UU conflict status and conflict-marker diff, a refused pre-resolution commit through the normal Changes commit button, selected file staging through the normal Git operation entry point, and merge commit through the Changes commit button. Resolved index content, clean selected status and exactly the two original branch parents are asserted. Root HEAD, root index, same-named root content and root dirty status remain unchanged.

Standalone edit/save is deferred: `plugin-api-files.ts` on this source throws for remote `writeFile`. The test explicitly substitutes a temporary host fixture file write; this is NOT remote editor save acceptance. No paired desktop/phone session is claimed. The rich diff renderer is stubbed; Git read/status/stage/commit services and native temporary Git are real. Transport authentication/serialization are modeled, not an actual paired link.

Command: `vitest run --project renderer src/renderer/features/agents/review/conflict-flow.evidence.test.tsx --maxWorkers=1` — 1 passed. Raw result: `conflict-standalone.txt`.

A separate exploration of the ordinary unstage checkbox exposed an inherited local Git-status issue: leading spaces are trimmed before porcelain parsing, so a first unstaged path `conflict.txt` appears as `onflict.txt`. The proof uses explicit-file staging via the standard adapter and does not claim the checkbox unstage/edit/restage route works around this defect. No production fix is included on the evidence branch.

## Combined remote editor save

Combined production source: `fa7c5d3e449f08692a28960cfe81268619cd5fda` (local merge of standalone evidence parent `f52bdc9ff17ae075d9da6dd8a91d48b3110b9756` containing #4026 source `006785739`, with #4023 `f83eb7fcd3abb9eb3aa89db33ec09c062c7b645f`). Follow-up fixture/helper changes contain no production source changes.

The combined fixture places the selected registered worktree in the normal `.clubhouse/agents/selected` folder below the registered project, then mounts actual `FileViewer` with the selected remote agent in the stores. Its editor input control is a lightweight Monaco substitute that invokes the actual FileViewer save callback. That callback uses actual `useFilesScope` / `remoteFiles`, emitting read/stat/write requests with the selected fixture host/project/root/agent. The modeled preload receiver validates that target and invokes actual `projectFileOperation`, actual path sandbox, actual file-service and native filesystem. The resolved text is saved successfully; there is no direct fixture write for resolution in this combined case.

Actual `createGitOps.stage` then stages only that selected file. The mounted ChangesReview commit button makes a real merge commit through the actual Git service. Assertions verify resolved stage-0 index contents, no unmerged index entries, a clean selected worktree, exactly the original selected and main commits as parents, and unchanged root same-named content, root index, root HEAD and dirty sentinel. A commit attempted before resolution returns the actual unmerged-index error in ChangesReview.

Command: `vitest run --project renderer src/renderer/features/agents/review/conflict-flow.combined.evidence.test.tsx --maxWorkers=1` — 1 passed. `conflict-combined.txt` contains the actual operation sequence, selected host/agent/root requests, merge-parent hashes and root HEAD from that run.

Modeled boundaries are preload transport, pairing/route authorization, and the Monaco input control. Actual mounted FileViewer save handling, remote-files adapter, host file operation/sandbox, selected Git target resolver, native temporary filesystem/Git and ChangesReview commit control are exercised. This is not paired desktop/phone acceptance, a Monaco keyboard-shortcut test or a real network session. Rich diff rendering and PR/history reads are stubbed. There is no configured Git remote, push, external browser, provider or PR creation. Hosted PR heads remain unchanged.
