# Actions GET final publication proof

Part of #4011. Tested product `2b74462bdd7e960177254c55ab47856159422ef0`, parent merge `59815cd0d096399e5ce2b122adb3daa7dddef1e9` with parents checkpoint `09d81c969f738cdffadeb869fb66c4a1d563b585` and actual F landing `29d9de1a3db3f90884e08f4a440774143114b7df`. This evidence child has identical src/test. Earlier checkpoints and their counts remain separately attributed.

The exact dedicated GET opts into F's landed privateRead route metadata. Its handler combines original request/effective pairing with reader grant and fresh row projection in the existing publication carrier. Direct responses use landed sendPrivateJson to check after serialization/headers and before first body byte. No shared control, reverse dispatch or onRequest edit. No mutation/management/history or human catalog scope added.

Author proof on the tested product:
- 1269/1269 complete affected reader, native action tools, queue adapter, delivery/client, ordinary project-read approval, remote grant, reverse control and private-read helper checks.
- 20/20 selected actual synthetic loopback/reverse route cases, 984 skipped: ten Actions GET cases plus unchanged F instruction publication and D guarded group-write controls. Live original authorized output passes. Buffered re-pair, accepted same-scalar PIN renewal and grant change after handler completion but before rawSend each return authorization_revoked, no catalog body. In-flight duplicate receives replay_unavailable while only original receives catalog. Direct header-time retirement yields only refusal before any private body byte. App log calls contain no synthetic catalog marker.
- 3/3 parity checks, no new IPC.
- ESLint changed TypeScript: zero errors /574 warnings. Source diff whitespace check clean.
- Same-tooling full tsc versus actual F main:106 inherited diagnostics on both, zero added/resolved file/code/message diagnostics. Not a green typecheck.

Darwin arm64, Node25.8.1, installed Vitest4.1.12 (package requests5.1.2), TypeScript5.9.3; one worker, no file parallelism. Tests use mocked provider/process boundaries, real native Actions engine for row rights, actual loopback body/route/control fixtures with modeled row projection, and existing grant queue with inert in-memory answers. Equal-scalar PIN uses the synthetic local /pair route and unchanged fake record, never a device/account. No live Actions effects, saved human policy changes, physical devices, Windows or hosted runtime acceptance. Independent review and hosted checks remain required before MBP landing. Separate inactive group-intent and parked management scopes preserved.
