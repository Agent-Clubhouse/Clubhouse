# #4069 hosted fixture correction

Sole writer handback from reviewed 641cea0a890eaf2a22babaa48a8745dc1a412815. Corrective source 26bdd6a713dd0dd7f47e8fa37553f08320c85d3c changes only annex-server.test.ts and NewAgentPage.managed.test.tsx. Production pre-body humanPairings capture, original beforeCreate/response/GET receipt nonce fences, strict reader, one-shot client, selected-host guard and main semantics are byte-identical to reviewed641. No scalar fallback, timeout increase, assertion weakening, hosted rerun or unrelated fix.

## Actual original hosted evidence / supported causes

All four original job logs were fetched via GitHub jobs API. hosted-signatures.json records exact job URLs, original raw log hashes, checkout/tooling, failing case, exception and locations. Hosted checkout 2217afeb5c98d9374e7d4902cd04f8554dc490bb was fetched from refs/pull/4069/merge and has identical file tree to641. Hosted Node22.23.4 / Vitest5.1.2 differs from the local installed tool versions below.

- Ubuntu2 job142559474658: TLS test expected GET receipt completed but got rejected. Exact local641 test reproduces; diagnostic POST is404/project_not_found. The legacy test mocked projectStore.list only; PHONE11 correctly uses strict checked-primary discovery. The fixture now writes its registered target to a disposable actual primary, models provider/default Access, and holds revocation on the actual checked-primary await. Completed POST/GET, same-ID replay once, same-CN impersonation and late revocation assertions are retained; an early diagnostic assertion makes future failures show the POST reason. Null capture was only an initial hypothesis and was not the reproduced cause. No humanPairings production change.
- Ubuntu1 job142559474824 and Windows1 job142559474857: remote managed fixture never sets selected host (beforeEach sets activeHostId null), so correct form guard disables controls. The test now explicitly selects sat. Unrelated eager Composer leaf is mocked to run without local unavailable editor modules; managed/remote form behavior is real and all local-read/no-local-create assertions remain.
- Windows2 job142559474609: ten pairing cases and one Access case throw EBUSY on rmdir, not authorization/outcome assertions. Snapshot cachedRepoKeys starts unrelated background Git subprocesses whose cwd is the disposable project. Own PHONE11 fixtures now mock that metadata leaf, stop their server before teardown and await owned temp removal. No test or filesystem retry is added. The body/provider/replacement/receipt assertions remain. Native Windows confirmation is still pending; source/resource isolation and local proof do not claim native reproduction/verification of EBUSY.

Separate unrelated Windows1 signatures preserved for MBP, unchanged source: checkpoint-tracker.test.ts:198, `reverts a completed turn and undoes the revert with exact bytes and undoable state`, TestTimeoutError5000ms (through dispatcher-work-owner.ts:165); annex-client.test.ts:1760 legacy REMOVE_PEER retirement beforeEach, HookTimeoutError10000ms. No flake classification, retries or fix attempted.

## Exact corrective proof

On committed26bdd6a713dd0dd7f47e8fa37553f08320c85d3c, actual shared Vitest4.1.12/one worker, local Node25.8.1:

- main.txt: **56 passed**,1419 filtered /3files, filter `binds HTTPS PIN pairing to the real client certificate|PHONE11|exited quick agent cleanup window|reads the epoch from capabilities` over annex-server/mobile-control/annex-client. Legitimate same lifetime completes, checked-primary revocation refuses, pre-body/provider equal-scalar renewals and shadow retirement produce zero effects, current/cosmetic controls create once, completed/pending receipt isolation and one-shot/replay/legacy behavior remain.
- renderer.txt: **19 passed**,32 filtered /2files, NewAgentPage.managed and RemoteNewAgentPage filter `offers remote managed creation|remote creation|PHONE11`. Selected-host managed entry and legacy/explicit quick choices and retirement remain. Local Node25 renderer run uses NODE_OPTIONS=--no-experimental-webstorage to let jsdom provide Storage; without it inherited beforeEach failed at localStorage.clear before the selected-host case. This is process-local test configuration, no fixture assertion workaround.
- lint.txt: changed two-file ESLint --quiet exit0/no errors; git diff --check passes.

## Full base-main vs head typecheck by diagnostic

Both full tsc --noEmit runs use identical absolute shared TypeScript5.9.3 binary, shell/Node25.8.1 and dependency layout: /tmp/mini4069-tsc-base at c7a134e611ea623591fcd72c4e66c1126d701358 and /tmp/mini4069-tsc-head at26bdd6a713dd0dd7f47e8fa37553f08320c85d3c each symlink node_modules to the same shared installation. Both exit2 with **106 identical diagnostics** by file+TS code+complete message multiset (line/column offsets ignored, raw positions retained). **106 inherited; zero new; zero removed.** tsc-comparison.json includes full base/head records; raw logs adjacent. Existing failures include unavailable SDK/ProseMirror declarations and Claude Options incompatibility. No clean typecheck claim.

The earlier workspace107 vs isolated-base106 discrepancy was environment topology: the workspace node_modules directory contains cache only, while the isolated base symlink resolves Azure's explicit relative node_modules import. Matching both layouts removes that environment-only extra Azure TS2307; it is not a product fix. This matched comparison supersedes unverified blanket107-inherited descriptions while retaining their original receipts as history.

## Limits / handback

Synthetic local TLS/primary registry/bridge/runtime leaves only. No real provider/account/login/device calls, no native Windows run or hosted confirmation, no new scope/approval engine or runtime permission changes. Windows hosted confirmation remains pending. Original branch evidence and D be43b91d0 are preserved; D integration proceeds separately after this handback. One normal branch push only after remote recheck. MBP owns normal CI/watch/landing; no merge performed here.
