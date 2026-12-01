# Recipient project.read Ask integration — partial D

Product proof: `784c4a37a8359fd94c2add8484b65cb3bdeb6d7f`, composed with main `331d0591b0ffdea70d35c3c024a7487c55c5c8a6`. Earlier inert adapter checkpoint `be43b91d0` remains in ancestry. This evidence commit changes no product or fixture bytes.

Initial authenticated catalog GET keeps its original caller/sender/receiver query. Host-native Ask reviews exactly one registered target path per human card; foreign results contain only opaque operation/request/expiry handles and honest hidden counts. Explicit follow-up adds the two IDs to GET. Each request needs fresh admission plus the original operation, pairing/publication, caller/grant revision and strict-primary witness. Source and recipient state are bounded metadata, never retained catalog/results. An answered read is consumed once before metadata; cancellation or lost reply cannot replay it or create another approval.

The optional synchronous global `preGrantRefusal(args, caller)` runs after target resolution and before grant evaluation. It can only refuse. Only explicit list_projects follow-ups register it. The lookup uses the calling principal's own opaque key and local liveness, with no queue or transport calls. Undefined preserves every normal grant/Ask check. Initial lists and other tools retain ordinary behavior.

## Author proof

- `main.txt`: 557 passing across six actual main suites, launched on committed product head above (exit 0, one worker).
- `transport.txt`: 21 passing focused catalog cases on product head (exit 0): actual TLS/reverse-control/host reader/native queue fixtures, cancellation and same-ID consumed replay, current-primary privacy, unchanged initial query and optional opaque GET fields.
- Actual callTool/approvedCall ALS tests cover original caller, policy, equal-policy grant revision, host and epoch retirement; fresh local refusal; unknown/wrong-owner/wrong-host/spent handles; lost reply with both real in-memory local and recipient Ask queues. Transport is modeled in caller tests. Separate real loopback route/control fixtures exercise receiver serialization/cancellation. No actual provider, remote device, account, credential, live human answer or mutation was exercised.
- `preflight-before.txt`: four earlier actual-callTool regressions created local prompts for spent/unknown/wrong-owner/wrong-host handles before the new refusal seam; two recipient store controls passed. Earlier product-only 555/556 checkpoints are superseded by final 557.
- `lint.txt`: affected-file ESLint --quiet exit 0; existing warnings are suppressed, no exemption or rule weakening.
- Full tsc exits 2 on both main and product under identical detached-worktree/node_modules topology: 106 diagnostics each, zero new/removed by file + code + full-message multiset (line/column excluded). See raw logs and comparison. Typecheck is not green.
- Installed Node v25.8.1, Vitest 4.1.12, TypeScript 5.9.3. Hosted CI/device/runtime acceptance and independent scoped review remain outstanding; no PR or landing approval is claimed.

Commands: shared node_modules/.bin/vitest run --project main with --maxWorkers=1 for annex-agent-calls, annex-agent-call-host, annex-project-read-approval, remote-grant-approval, helper-tools and tool-registry suites; catalog transport filter `-t "project catalog"` on annex-server/annex-client; affected-file eslint --quiet; tsc --noEmit --pretty false -p tsconfig.json in matched detached main/head worktrees symlinked to the same installed node_modules. Raw logs give actual runner versions and totals.
