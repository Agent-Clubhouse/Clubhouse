# #4026 hosted CI successor

This successor includes status-column fix `768e5c1dd` on top of product source `006785739`. The prior combined conflict evidence branch remains unchanged at `019f3723a`.

Hosted run `46568499952` was checked against exact head `0067857397ddf3d9194fb2aa22cd4e17d9b86f02` before successor push. ESLint job `142373563831` reported two direct host-store imports in builtin Git's new `useGitScope.ts`. Ubuntu unit/component shard 2, job `142373563833`, subsequently completed with one failed test: registered Annex route-template coverage (780 other suites and 17,656 other tests passed). The failing values were exactly the new grouped GET Git review route and POST Git mutation group beginning with `discard`. Other unit shards remained in progress at that observation; no full hosted pass is claimed.

Corrections:

- The selected Git scope implementation now lives behind the existing host chrome scope adapter (`chrome/scope.ts`), following the scope model documented in `docs/chrome-redesign-spec.md` section 4.5. The builtin module only reexports the adapter. No import-boundary rule, allowlist or permission is changed.
- Grouped Git route patterns normalize to `git/:op`, with the new GET template registered alongside the existing POST template. Specific read route templates retain their current names. The change is Git-only; #4024 templates are outside this successor.

Focused checks:

- ESLint `--quiet` on changed scope, builtin adapter, Git service/test, telemetry/attribute and row-action fixture files: exit 0.
- Renderer scope, invalid selection, target isolation, diff polling and real same-suffix row-action fixture: 27 tests passed (renderer.txt).
- The exact failing REST-template suite plus explicit new GET/POST cases: 3 passed, 14 unrelated cases skipped (telemetry.txt).
- `git diff --check`: passed. The earlier status correction's 25 Git-info checks and red/green fixture proof remain in `docs/evidence/4001-status-columns`.

No hosted-head edit, new PR, merge or live device operation is included. Hosted failure excerpt and observed job state are retained as `hosted-failure.txt` and `hosted-before.json`; these describe the original product head, not a CI run on the successor.
