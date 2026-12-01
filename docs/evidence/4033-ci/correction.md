# #4033 CI fixture correction

Base: `4e361afb6b452d0168098afc325fb48d213bd05e` on `mini/3998-provider-recovery`.
Original hosted jobs: `142395924578` and `142395924454`. No hosted rerun was requested.

Both jobs failed the unchanged exact-object durable-agent defaults assertion because the earlier #3998 snapshot test seeded real module recovery state for the shared `durable_1` fixture. A locked local paired baseline reproduced that failure. The seed now admits a dedicated test agent ID and asserts that identity as well as the original safe status shape. The default-mapping assertion is unchanged. No production recovery lifecycle behavior was changed.

The Windows job also failed while finding the older-history button, before the click. The log does not establish whether the debounce had fired. The unchanged case passed in the isolated macOS baseline. Its correction removes wall-clock dependence by explicitly advancing the actual 150ms Details debounce under fake timers, checking the real hydration receipt and cursor, then following the same explicit archive read. All original archive/current-facts isolation assertions remain. Setup and render are inside `try`; nested cleanup restores real timers even if setup, render, assertions or unmount fail. This does not establish the Windows root cause or provide Windows execution proof.

Targeted commands (one worker, no file parallelism):

```sh
./node_modules/.bin/vitest run --project main src/main/services/annex-server.test.ts -t 'retains safe provider status on an already admitted durable agent|durable agent mapping|retains the same safe login status' --maxWorkers=1 --no-file-parallelism
./node_modules/.bin/vitest run --project renderer src/renderer/features/agents/details/RemoteAgentDetailsView.test.tsx --maxWorkers=1 --no-file-parallelism
```

Use the existing isolated lockfile-matched Vitest 5.1.2 dependencies; no installation is needed. Lockfile SHA-256: `b0830d3b90e7154a41f6ee8ca77e4ed2a921b2e6619e4324bfc746c6731703a9`. The Annex fixtures bind isolated loopback TLS with mocked backing services; renderer uses mocked IPC. No live app, remote host, agent runtime, provider login or device operation is exercised. Initial archive baseline had a global-teardown git-metadata error, so final proof uses a detached git worktree with normal global setup/teardown. Report the exact tested commit and results with the delivery receipt.
