# #4130 one-batch sleep/publication review correction

Part of #3997. Part of #4013. Product42ce71e78a4a40154faf6d75f82ab0f479762002, parentcfc26e307bba108df24712860f51e1f454e3309f. Evidence child identical src/test. Original B1 plus author-owned nits1/2/6/9 and confirmed CI only; other review nits remain MBP-owned.

Successful sleep can own an absent original registration only after this invocation returns non-error sleeping/already_sleeping. Replacement records still refuse, and original authority/grant/request and expected-target checks remain active at final publication. Actual registry untracking through receiveAgentCall + sendPrivateJson proves delivered sleeping/already_sleeping, plus replacement refusal without removing the replacement. Existing wake own-registration swap and authority retirement controls remain green.

Native isError is mapped to bounded group-native codes. Proven mid-turn/unknown-turn refusals retain zero-effect disposition with a bounded code; other native errors remain unknown. registered() rejection cleans up only the exact registration installed by that native spawn, preserving an unrelated replacement. getDelivery strips private groupCall provenance. Incoming agent-direction sleep_agent/preview_provider/change_provider and group-envelope provider commands remain unreachable with zero runner effects/approval requests.

Author exact-product checks:822/822 complete main tests (native group admission, real registration/untrack integration, actual spawn preparation with modeled process boundary, sender/receiver, all four CI-failed mock suites, native agent tools);21/21 selected actual synthetic loopback/reverse publication and pre-body cases plus F/D controls. ESLint exits0; source whitespace clean. Full tsc106 inherited diagnostics, same file/code/message multiset as main29d9de1. Earlier1928+21+3 product and304 control counts remain at their original revisions, not relabeled on this correction.

Original Validate46753336831 jobs143022344635 and143022344449 were fetched via the completed job log endpoint. The only failed suite signatures were missing trustOf in dispatcher-federation, dispatcher-federation-receiver, connection-grants and IPC annex-handlers. The import reaches main-only pairing lifetime capture; mocks now importOriginal while preserving every explicit override/assertion. Failure excerpts and original-log hashes are retained here. Both branches own separate fixture corrections; #4128 remains independent.

No live process/provider/account/device action; synthetic/in-memory/temp fixtures only. Same local Node25.8.1/Vitest4.1.12/TS5.9.3/Darwin tooling and hosted/physical Windows/device limits as prior proof. One author corrective push; MBP retains normal CI and green landing without another review.


## Final additive-capability CI fixture correction

Final tested successor c0e0994d097e96f41e809ab35c2271dd49149c67 adds only the readiness helper/test after the earlier product42ce71e78 and its evidence child2625ee99f. The final evidence child is src/test/e2e identical to c0e0994d0.

A later prepush recheck found Ubuntu Annex E2E1 job143027566748 and Windows Annex E2E1 job143027566840 fail at agents-across-machines.spec.ts307 -> delivery-crash.ts47: exact equality rejected additive groupCallVersion1, despite HTTP200/deliveryVersion1/runtime-accepted. The poll now uses objectContaining for the body only, preserving exact required outer status and all three readiness requirements. Existing no-Electron readiness tests cover both legacy and group-capable peer replies and reject incorrect status, deliveryVersion or receiptBoundary, as well as missing connection/unpaired credentials. No product route/transport change or hosted retry.

Exact final successor:822/822 affected main,21/21 selected actual synthetic publication/control routes and6/6 complete no-Electron TLS/readiness/fake-registration checks pass. Readiness ESLint exits0; source/e2e/test whitespace clean. Full tsc remains106 inherited diagnostics matching main29d9de1. Windows unit1 job143022344438 confirms the same three trustOf mock failures already corrected; original snippets/hashes retained. Hosted full E2E and physical Windows/device acceptance remain pending normal successor CI; the six local readiness checks did not launch Electron or a provider.
