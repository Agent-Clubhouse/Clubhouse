# MCP04 recipient-native preparation — work in progress

Product commit 7b975f2fe329291197ec8572cc36bf77e7f38d77, composed product head b7e6e9d33e9e72f55ade23995f616f0e177dc91b. Main parent fabc1df410b0b37e77784a18139ba43370e87ba5; original branch base 3a125abb0ce5c4ffc02c64482e35f7130f266e5a.

This checkpoint prepares native sleep/provider controls. It does **not** advertise or enable remote sleep/provider dispatch: the shared receiver currently admits only Wake and existing tools. Its later integration waits for the actual #4074 merge. No shared annex-agent-calls, route, IPC, capability, receipt, grant-default or queue changes are included. This is not complete MCP04/12 acceptance and is not yet submitted for independent review or a product PR.

The main-only recipient group adapter derives a foreign Dispatcher from authenticated RemoteCaller plus the recipient host publication. It requires the original exact-operation admission and original connection, target registration/nonce and project-registration generation. A claimed role in arguments cannot replace that witness. It adds no grant. Native provider checks retain connected-orchestrator/control policy, use checked-primary census for the recipient, and compare that checked config with the configuration at the synchronous native update precondition. Ordinary provider actors keep their original v1 invocation. Native sleep keeps no-force turn protection and threads original admission into the existing killAgent.beforeStop fence, including after native preparation.

## Author proof on composed product b7e6e9d33

Darwin, Node v25.8.1, Vitest 4.1.12, TypeScript 5.9.3, shared node_modules symlink, maxWorkers=1 and no file parallelism.

- Six complete suites: annex-recipient-control, dispatcher-provider-control, agent-provider-control, agent-lifecycle, agent-tools, local-wake: 269 passing. Direct unmodified JSON receipt included.
- Four selected actual killAgent source tests pass (319 unselected). These run its original native entry/cancel/provider await fences against mocked OS/process dependencies. The lifecycle tests additionally exercise the new callback through modeled kill effects; no real stop, spawn, provider CLI, credentials or device operations ran.
- Changed-file ESLint and git diff --check pass.
- Full tsc on head and detached main fabc1df41 under identical symlink topology: 106 diagnostics each. File/code/full-message multiset comparison, ignoring line/column positions: zero introduced or resolved. Both raw diagnostics included. The full check is not green.
- Remote parity inventory: 2 pass, 1 fails on both head and main. The same four existing #4066 channels are missing: annex-client:relationship-view, relationship-admit, relationship-submit, relationship-status. This checkpoint adds no IPC and does not edit the shared inventory to repair another owner's entries.

The prior uncommitted native runs were 125/126 (a mutable mock registration snapshot caught by the new test, fixed by copying the captured snapshot), then 261, 267, 269 passing. These are not attributed to the composed head. No Windows, hosted CI, physical paired-host, pending approval, recipient route or final remote serialization acceptance is claimed. Those and the single proportionate independent review remain outstanding after actual shared integration.

## Native no-hook compatibility follow-up

Product fcb853e43c6eadcef613984bdad8f4baaef6292b follows 6737b8c70675c97fff06ba0256198950d988e929. Without a recipient hook the agent command still invokes dispatcherProviderControl with exactly four arguments and readAgentCensus with zero arguments, preserving existing native call shapes. The new sleep admission refusal returns a tool error without logging private policy details. Two actual-callTool cases explicitly verify preview/apply argument shapes; one census case and three ordinary sleep argument cases retain existing behavior.

On committed fcb853e43, six focused tests pass (134 unselected), changed-file ESLint exits zero (existing warnings retained), diff check passes, and full tsc remains the same 106 diagnostic multiset as detached main fabc1df41, zero new or resolved. The earlier 269+4 remain attributed only to b7e6e9d33, not this successor. Receipts nohook-controls.txt, nohook-lint.txt and nohook-tsc.txt accompany this note. This remains unadvertised preparatory WIP pending shared recipient integration and review.
