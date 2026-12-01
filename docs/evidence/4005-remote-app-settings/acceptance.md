# #4005 first remote app settings slice

Base: `3340d12f29012aa4d168ad6dd49a85eae49a06fa`, branch `mini/4005-remote-app-settings`.

## Delivered boundary

Settings → About contains an explicit paired-computer selector and a rich-chat-content switch. Nothing contacts another computer before selection. The component captures the destination, displayed revision and connection generation; old host results cannot become controls for a newly selected host. An unconfirmed write removes actionable settings until reload. There is no automatic mutation retry or controller-local settings fallback.

The additive `GET/PATCH /api/v1/app/settings` contract advertises version 1 in mobile capabilities. PATCH accepts exactly `version`, `expectedRevision` and the boolean `richChatContent`. Responses expose only that flag's saved/effective/source values, an opaque revision and the currently running host's safe-mode state. Unknown flags, paths, credentials and the underlying settings file are not returned. This does not report pre-Annex startup availability.

Writes retain the existing paired-controller mTLS authority. The original effective peer comes from `findPairedPeer`, including temporary session pairings. The fence retains original trust, server generation and request/transport liveness through the existing atomic settings commit precondition. It checks the persisted-file revision at commit, not the settings store's speculative cache. Unreadable or invalid saved state is refused. Updates use the existing serialized flag writer, preserve unrelated flags and preserve two-argument local callers. The controller IPC write is restricted to an existing main-frame app window; destroying that window aborts its request. No new agent tool or approval-answer path is added.

`isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)` is the actual existing consumer used by host mobile capabilities, mobile chat projection, and the mobile content route. The temporary-settings tests exercise this same effective reader after persistence. This proves a host-side feature switch, not a phone settings screen or end-to-end phone refresh/UX.

## Focused proof

All execution uses temporary settings or mocks, one worker, with existing parent-workspace Vitest 4.1.12. No dependency installation, live settings, telemetry export, native picker, restart, update, OS authorization, device action or network test was performed.

- Six suites (shared contract, real temporary settings/flag writer, IPC caller boundary, existing experimental flag compatibility, paired-computer UI, existing About UI): **82 passed**.
- `annex-client.test.ts -t '#4005'`: **3 passed**, 453 skipped. Selected-host reads, exact PATCH without resubmission/transport fallback, malformed and unsupported replies.
- `annex-telemetry.test.ts -t 'REST route templates'`: **1 passed**, 14 skipped. The new routes have registered bounded telemetry templates; importing the server starts no listener in this check.
- Temporary-settings coverage includes competing writes, a stale queued unchanged-value write after a local save, unrelated flag preservation (including external persisted edits/deletions after cache warming), unreadable/invalid persistence, request retirement after file sync before rename, same-identity/certificate temporary pairing replacement, and legacy two-argument setters.
- Renderer coverage includes late previous-host reads, identical UI lifetime retirement on connection-generation change, unreadable state, captured destination/revision, and unconfirmed save without resubmission.
- `git diff --check` passes. Full typecheck exits 2 with 107 inherited missing/mismatched SDK, Azure and ProseMirror dependency diagnostics; none are in changed files.

Initial fixture run caught an incorrect unreadable-state error expression; it was corrected before the passing receipt. No live route/paired-device matrix is claimed by these fixtures.

## Eight-row disposition and ownership

| Issue row | This slice | Deferred work / ownership |
| --- | --- | --- |
| ACT-15 Annex switches, scope, reset, pairing recovery | No mutation added. | Annex switch application, sensitive scope, reset and recovery require their existing controls; peer-management intersections remain #4017. |
| ACT-16 App settings, telemetry, flags, plain restart | One allowlisted graduated flag can be read/changed; saved and effective values are separate. | Broader settings catalog, telemetry consent/storage acknowledgements and plain-restart choreography remain separate work. No restart or telemetry writer was generalized. |
| PHONE-13 Host settings gating phone features | Rich-content gate uses the existing host consumers and is available through paired HTTP and the desktop human settings UI. | Phone settings UI, actual phone refresh behavior and remaining phone-feature gates are unimplemented/unverified. |
| HOST-08 Keep awake, login startup, remote restart | No availability/OS controls added. | Real OS wake/login behavior and guarded restart remain future work; lifecycle/allowlist ownership #4015/#3993 is untouched. |
| HOST-09 Blocking safe-mode startup dialog | Read-only currently active safe-mode state after Annex is reachable. | The synchronous startup dialog still precedes Annex. No remote recovery or availability while blocked is claimed. |
| HOST-15 Native-picker alternatives | No native picker is invoked. | Typed-path project-add is #4010; icons/sound/folder alternatives need separate host-path/upload contracts. #4014 project tools untouched. |
| MCP-09 Computer-targeted app tools/update approval | No new agent mutation tool or update path. | Destination-aware app tool contracts and existing host grants remain to be designed; update and approval placement remain #3993/#4006 and #3989/#3990, respectively. |
| MCP-14 Host-window tools | No window-opening operation added. | Destination-labelled window tools and usable remote routes remain outstanding, coordinated with Annex management. |

Independent risk review of this new paired human settings boundary, dependency-complete hosted CI, actual desktop/phone flows, host failure, disconnection, competing/stale human actions, and compatibility with deployed peers remain acceptance work. Do not close all eight rows from this bounded slice.

## Fixture freshness correction after hosted Windows CI

The original Windows job `142390422799` in run `46573203441` failed the fixture-freshness assertion for `capabilities.json` and `provider-control-v2.json`: generated output included this slice's new `appSettings` capability while the committed snapshots did not. The failure was investigated from that job's original log; no hosted check was retried.

Main advanced to `5c64f5bba8dcac959c2d13cc75cbd9ffa0af1745`. The branch merged that exact main, resolving the single adjacent capability conflict by retaining both this slice's `appSettings` and main's `commandReceipts` unchanged. `npm run fixtures:annex-mobile` regenerated exactly the two stale files, seven added lines in each. Structural comparison against the merged-main fixtures proves that removing the one expected `appSettings` descriptor from each produces the unchanged main JSON, preserving every other owner's field.

The repository generator's synthetic contract suite passed **69/69**. Unlike the earlier route-inventory import, this producer uses its isolated loopback TLS fixture server with generated certificates and mocked backing services. It does not exercise real devices, live app settings or the new app-settings PATCH. Freshness check mode and targeted regression checks are recorded in the corrective update receipt; normal hosted exact-head CI remains required.

## Composition with landed client behavior

Merged main `596e1d6d4df8dba9d0d1030dd96cf318b55004d6` onto reviewed head `43b599401dfc12f7181210c42dfc49c8173e076a`, without rebasing. The only conflicts were first-line imports in `annex-client-handlers.ts` and `annex-client.ts`: retained both the app-settings imports and main's remote shell/reorder imports. Removing only the existing app-settings additions from each resolved production file yields the exact current-main file bytes. Thus landed #4015 command handling/receipts and #4026 Git operations/scopes are unchanged, alongside the dedicated settings IPC. No allowlist delta was introduced. The delivery receipt records locked exact-head targeted tests and fixture freshness; actual paired-device execution remains deferred.
