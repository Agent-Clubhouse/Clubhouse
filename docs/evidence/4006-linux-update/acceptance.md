# Partial #4006: Linux update sequencing and app-owned producer

Composed from reviewed Linux repair `7064c53aa371bdedd99c4cd54a0240bc28d1d022` and main `619ad57db7726a7b6fd65c6558f8002b837d7a3a`. Main merged without conflicts and did not change the updater files. The subsequent producer change uses the trusted in-process settings origin solely for row placement: human/app (`system`, `ui`, `mobile`, `annex_desktop`) requests always belong to the app. Existing `mcp` and `dispatcher` placement is preserved, including its saved-off/never-configured fallback. A remote human's audit actor ID is not an agent identity. This changes no grants or answer authority.

## #3990 handoff: exact producer contract

An app-origin request records a normal grant row with:

```ts
{
  kind: 'call',
  agentId: '__app__', projectPath: '__app__', agentName: 'Clubhouse',
  actions: ['app.update'], where: 'the app', toolName: 'request_app_update',
  argumentsText: JSON.stringify({ version: availableVersion }),
  detail, details: detail,
  update: { version: availableVersion, workingAgents: [{ agentId, name }] },
}
```

The existing constants are `APP_UPDATE_OWNER_ID` and `APP_UPDATE_OWNER_PATH` in `src/shared/app-update.ts`. The deduplication/approval key remains `callKey('__app__', 'request_app_update', { version: availableVersion })`. Normal generated request ID and expiry remain unchanged. `workingAgents` is the reviewed list (empty when idle), not a grant or placement identity. Requests only record review: they do not download, interrupt, authorize the OS or install. Existing human-answer code still requires an explicit `updateMode` (`now` or `when_idle`); a generic Allow cannot approve.

**Dependency:** #3990 owns `GrantRequestPlaces.app`, `placeOf`, mobile listing/answer routing and Needs you rendering for this marker, jointly with #4010. Until it lands, app-owned rows need not be visible/answerable through those surfaces. This PR deliberately does not edit those modules and does not claim that integration works. Existing phone-answer fixtures use the unchanged agent-origin producer context; app-origin fixtures verify the real recorded row rather than inventing routing support.

## Linux behavior and callers

`applyUpdateRestart` performs common preflight before any interruption. Both desktop IPC callers (`APP.APPLY_UPDATE`, `APP.CONFIRM_UPDATE_RESTART`) and the approved request path use it. The request path also preflights before its interruption callback. Linux installs asynchronously through real `pkexec` and the selected `dpkg`/`rpm` command while agents remain running; only confirmed package success permits guarded interruption, session capture, app shutdown and relaunch. No blanket package-manager timeout or alternate authorization path is added. Other platform sequencing remains as before.

Manifest checks already in flight drain before installation; new checks skip the install phase. Human approval binds to the verified artifact identity, not just version. The installer receives a private read-only staged copy whose hash is checked again. Failed refresh preserves the original ready identity. Same-version replacement invalidates approval. A successful install with failed shutdown retains exact-identity restart-only recovery, even if the original download disappears; notices apply only to the current matching artifact. Spawn failure, denied/cancelled elevation and indeterminate package completion have bounded public categories; local diagnostic details stay local. Indeterminate package outcomes are not automatically reinstalled.

## Focused proof and limits

Use the existing lockfile-matched isolated Vitest 5.1.2 dependency tree, one worker, no file parallelism. Producer coverage includes Dispatcher on/saved-off/never, four human/app surfaces, both agent surfaces, stale version/artifact approval, expiry, competing answers, authorization loss, bounded errors and no request-time effects. Linux fixture coverage includes preflight, elevation refusal leaving agents untouched, asynchronous package callbacks, manifest/install serialization, immutable staged bytes, changed hash, matching notices and missing-source restart-only recovery. Run the IPC update/restart delegation cases to cover the merged caller contract. The delivery receipt identifies the exact tested commit and counts.

These are temp-file fixtures with mocked network, child processes, IPC and shutdown callbacks. No real package manager, elevation, install, restart, provider runtime, paired desktop or phone was exercised. Display/bus presence is not proof of Polkit availability or authorization. Distribution package scripts may themselves stop/restart processes; application sequencing cannot guarantee their OS-level behavior. Real Linux runs with/without interactive authorization, paired-device visibility/answers/disconnection and competing/stale end-to-end answers remain deferred acceptance. No additional macOS campaign is claimed.
