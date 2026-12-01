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

## Corrective risk pass

The first review identified missing effect-boundary authority checks, state reuse at identical paths across targets, and invalid selection fallback. The correction captures request authority/pairing/server and agent-config generation, watches project-registration changes, and re-resolves registered project/agent paths. Push, pull, upstream push and PR opening invoke the fence after their final preparatory Git reads, immediately before the effect. Checks also cover reverse-link cancellation/deadline liveness and replaced running registrations. No receipt transport code changed.

Git panels now share a fresh store for the complete project/host + agent + cwd identity, with keyed component lifetimes. ProjectChanges and ChangesReview likewise remount on complete target changes; branch results carry their selection identity. Missing remote projects, missing/cross-project agents and absent explicit root selection produce blocked adapters. Malformed remote project IDs are rejected before any local IPC or remote call.

Focused corrective checks (single worker):

- `vitest run --project main src/main/services/annex-git-fence.test.ts src/main/services/annex-server.test.ts -t '#4001|Git final effect fence' --maxWorkers=1`: **44 passed**. Mock subprocess/browser effects remain zero for root and agent push/pull/upstream/PR-open after revoke/pairing/expiry/move/close. Real reverse-route dispatch tests exercise pairing replacement, project move/close and request cancellation at the service boundary for both root and agent. The existing selected info/branch-changes/stage/stale refusal fixture still passes.
- `vitest run --project renderer src/renderer/plugins/builtin/git/selected-target.test.tsx src/renderer/plugins/builtin/git/invalid-target.test.ts src/renderer/plugins/builtin/git/diff-flash.test.tsx src/renderer/features/agents/review/ChangesReview.target.test.tsx src/renderer/plugins/builtin/git/state.test.ts src/renderer/features/agents/review/review-git.test.ts --maxWorkers=1`: **27 passed**. Includes identical cwd across different hosts/projects/agents, delayed old results and failed new reads, synchronous removal of old actionable Git/Changes rows, explicit root, invalid remote IDs, missing and cross-project selections, and existing diff polling regression coverage. The focused ChangesReview test mocks unrelated rich diff rendering to avoid the inherited missing ProseMirror import; the full component suites remain deferred as above.
- Typecheck was repeated for corrective diagnostics; no changed-file diagnostics remain. Inherited missing dependency/SDK diagnostics remain. `git diff --check` passes. No real remote push, PR opening or device operation occurred in these tests.

## Effective session-pairing follow-up

The original-pairing fence now uses `findPairedPeer`, the same session-first lookup as admission, and requires original trust to exist. A focused pinned-HTTPS fixture pairs a temporary phone for the session, then replaces that actual session-map record during the final target discovery. The replacement preserves fingerprint, public key, certificate pin and role, and changes `pairedAt`. Both project-root and selected-agent operations are refused with `git_authorization_changed`, with zero effects.

Command: `vitest run --project main src/main/services/annex-server.test.ts -t '#4001.*same-pin session pairing replacement' --maxWorkers=1`.

- Restoring the original persistent-only lookup and absence-tolerant predicate makes both tests fail: the replaced session pairing incorrectly returns 200 `{ok:true}`. See `session-pairing-red.txt`.
- Restoring the correction makes both tests pass (695 unrelated cases skipped). See `session-pairing-green.txt`.
- These are local temporary TLS fixtures and mocked Git effects; no external operation or device was used. `git diff --check` passes. No receipt transport or renderer changes were included in this follow-up.
