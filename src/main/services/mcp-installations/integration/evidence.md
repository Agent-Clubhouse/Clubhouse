# Per-agent MCP installations — integration evidence

Acceptance is deferred. No launch route is enabled here. A passing fixture run applies only to the tested source revision and its simulated inputs.

| Suite | What the checks observe |
| --- | --- |
| ab | Two installations with overlapping tool names and request IDs, shared or distinct resource paths, separate family effects, a wrong session, replay, a surviving session after disconnect, signed mismatch, overlapping signing keys, incomplete and signature-corrupted receipts and scheduled retry after explicit noncommit. |
| ab, signed route | A fresh SDK launch carries a closed nested schema through the Claude driver. The simulated provider submits an approved call. The service checks each signed POST, challenges once and records the decoded request. Compare the entire request, both returned blocks, the sanitized SDK result and the normalized chat event. Withdraw output ownership during a second append and check that neither the runtime listener nor the captured bus subscriber sees that completion. |
| admission | A disabled route cannot construct a provider. Hold preparation or completion across retirement, revocation, replacement, restart or shutdown. Count dispatches, service effects, resumed continuations, connection releases, tool results and transcript deliveries. Run positive controls at both holds. |
| recovery | Losing the signer requires sign-in. Replay the local denial before reconciliation. A lost-key revoke remains unconfirmed. Exercise a delayed refresh, spent reservation and slot rollback. Repeat the restore with file slots, a separate witness, a leftover pending file and a simulated OS wrapping provider on macOS. |
| leaks | Detect raw and encoded positive controls. Inspect captured query options including bridge arguments, environment, definitions, hook traffic, results, transcript, projected health, encrypted slots including the pending pair and console calls during tool faults. Inject access material in both a thrown error and a reply frame. |

The harness runs the installation vault, host authority, verifier, admissions, broker and query adapter. The service verifies signatures on authority messages and issues fixture signatures. The signed route uses the service transport with an in-process HTTP responder, a simulated SDK and an in-memory transcript store. The real chat runtime captures eligible subscriptions before the append. A later subscription cannot receive an earlier result. The provider, browser, callback, clock, grants and revocation journal are simulated. The delivery planner validates a simulated probe and passes its frozen receipt to the query adapter. File restoration leaves the witness intact. This does not establish independent protection against restoring both stores.

## Remaining work

- Family signing keys are volatile. Restart discards them. Reopening the vault does not restore signing or prove remote revocation. Recovery requires fresh authorization.
- The proof host consumes a one-use authority challenge inside the vault callback for the exact reservation. The negative control with redelivery disabled leaves the token spent.
- After a refresh, only one in-deadline explicit 5xx attestation probe is recoverable. Any other attestation failure requires reconnect. Staged pairs are never resumed and grant no authority.
- The signed route checks the access digest, family key, resource and nonce retry with fresh vault reads. Other fault and race cases use a controllable peer. An append already handed off can persist across retirement. The runtime and bus checks cover live publication after that handoff.
- A dispatched request can still take effect. The host tests cover later sends and local publication. Remote commit ordering requires separate service evidence.
- No real provider, OS key storage, live service, process restart, user approval surface, IPC, telemetry, export or remote projection is exercised. These checks make no claims about uncaptured sinks or unused routes.
