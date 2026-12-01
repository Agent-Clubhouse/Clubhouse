# #4001 selected-worktree Git evidence

Implementation starts from supplied origin/main `7a6310de9`. No merge or release is authorized here.

## Contract

Explicit project-root requests omit both selectors. Selected agents send `agentId` and `expectedWorktreePath` (GET query, POST body). Host configuration/registry supplies the actual directory; the caller path is only a mismatch guard. The agent must belong to the project and the directory must be a registered Git worktree. Missing selection returns 400, unknown agent 404, moved/unregistered selection 409. Agent registration and authorization are rechecked after discovery awaits. A selected request never falls back to root.

Git reads: info, log, diff, show-commit, commit-diff, branch-changes, branch-log, branch-file-patch, pull-request-info. Mutations: stage, unstage, stage-all, unstage-all, commit, push, pull, checkout, stash, stash-pop, discard, push-branch, open-pull-request. PR opening uses the existing repository URL validation. Existing mTLS/security gates remain in place. Deadline/receipt transport and operation allowlists belong to other assignments.

## Observed local checks

- `vitest run --project main src/main/services/annex-git-target.test.ts src/main/services/annex-server.test.ts -t '#4001|registered selected Git worktree' --maxWorkers=1`: 5 passed. Real temporary repo plus linked worktree proves stage/commit isolation. Resolver exercises missing/stale/unknown/unregistered targets and registration change during discovery. Reverse-link route fixture exercises info, branch-changes, stage and stale-stage refusal.
- `vitest run --project renderer src/renderer/plugins/builtin/git/remote-git.test.ts src/renderer/plugins/builtin/git/manifest.test.ts src/renderer/features/agents/review/review-git.test.ts src/renderer/plugins/builtin/git/main.test.ts src/renderer/plugins/builtin/git/GitCanvasWidget.test.ts --maxWorkers=1`: 64 passed. Adapter checks host/target capture for diff/stage/commit/push-branch/PR-open, cross-host refusal, explicit root and rejection without resubmission.
- `git diff --check`: passed.
- Full typecheck attempted; unavailable inherited dependencies include Copilot SDK, ProseMirror and Azure exporter, plus Claude SDK type mismatch. No diagnostics remain in changed files. Full ChangesReview and ProjectChanges component suites cannot import due to missing `prosemirror-model`; their acceptance is deferred to a dependency-complete environment and normal hosted CI.

## Deferred acceptance

No paired desktop/phone runtime was available or exercised. Phone client source is absent from this repository; the selected Git HTTP contract is exposed but PHONE-09 end-to-end acceptance remains outstanding. No real remote push, PR creation, external URL opening or device action occurred in fixtures. Push/PR behavior uses the existing services and mock adapter evidence only. Full conflict-resolution workflow, competing callers during mutation, actual host failure/disconnection and exact-head hosted CI require follow-up evidence. The existing transport owner must integrate status/unknown outcome behavior without resubmitting writes. Do not mark all issue acceptance criteria complete based on these local checks.
