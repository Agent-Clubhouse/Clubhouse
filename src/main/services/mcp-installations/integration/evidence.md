# Per-agent MCP installations — integration evidence

Acceptance is deferred. No launch route is enabled here. A passing fixture run applies only to the tested source revision and its simulated inputs.

| Suite | What the checks observe |
| --- | --- |
| ab | Two installations with overlapping tool names and request IDs, shared or distinct resource paths, separate family effects, a wrong session, replay, a surviving session after disconnect, signed mismatch, overlapping signing keys, incomplete and signature-corrupted receipts and scheduled retry after explicit noncommit. |
| admission | A disabled route cannot construct a provider. Hold preparation or completion across retirement, revocation, replacement, restart or shutdown. Count dispatches, service effects, resumed continuations, connection releases, tool results and transcript deliveries. Run positive controls at both holds. |
| recovery | Losing the signer requires sign-in. Replay the local denial before reconciliation. A lost-key revoke remains unconfirmed. Exercise a delayed refresh, spent reservation and slot rollback. Repeat the restore with file slots, a separate witness, a leftover pending file and a simulated OS wrapping provider on macOS. |
| leaks | Detect raw and encoded positive controls. Inspect captured query options including bridge arguments, environment, definitions, hook traffic, results, transcript, projected health, encrypted slots including the pending pair and console calls during tool faults. Inject access material in both a thrown error and a reply frame. |

The harness runs the installation vault, host authority, verifier, admissions, broker and query adapter. The service performs real signature checks on authority messages and issues fixture signatures. The provider, browser, callback, clock, grants and revocation journal are simulated. The delivery planner validates a simulated probe and passes its frozen receipt to the query adapter. File restoration leaves the witness intact. This does not establish independent protection against restoring both stores.

## Remaining work

- Family signing keys are volatile. Restart discards them. Reopening the vault does not restore signing or prove remote revocation. Recovery requires fresh authorization.
- The proof host consumes a one-use authority challenge inside the vault callback for the exact reservation. The negative control with redelivery disabled leaves the token spent.
- After a refresh, only one in-deadline explicit 5xx attestation probe is recoverable. Any other attestation failure requires reconnect. Staged pairs are never resumed and grant no authority.
- Tool dispatch checks the vault value against the service family. Signing and nonce handling for tool calls still need a transport adapter. Authority operations exercise those checks separately.
- A dispatched request can still take effect. The host tests cover later sends and local publication. Remote commit ordering requires separate service evidence.
- No real provider, OS key storage, live service, process restart, user approval surface, IPC, telemetry, export or remote projection is exercised. These checks make no claims about uncaptured sinks or unused routes.
