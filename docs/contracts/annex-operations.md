# Annex operations contract

[annex-operations.schema.json](annex-operations.schema.json) is the published
Draft 2020-12 schema and operation catalog. Its source of truth is
`src/shared/annex-operations-contract.ts`. The initial catalog describes nine
existing routes: sound-pack imports, host availability, mobile capabilities,
and status. `phoneUses` records current phone consumption; authorization is
specified separately and remains enforced by the existing host handlers.

Each operation has a stable ID, family, HTTP method and path template, introduction
version, request schema (when it takes a body), successful response status/schema,
refusal status/error codes, authorization requirements and route-specific byte
limits. `$ref` points into the document's `$defs`. The mobile capabilities schema
covers stable bootstrap fields and accepts the existing feature-specific objects
as additive extensions. Host admission still checks constraints beyond JSON
Schema, such as pairing lifetime, current revision, unique sound events and
canonical decoded audio limits.

Run `npm run schema:annex-operations` to regenerate or
`node scripts/annex-operations-schema.mjs --check` to verify freshness. The
zero-dependency script uses Node's built-in type stripping (Node 22.13+, following
`scripts/profile-main-imports.mjs`). The shared unit suite also compares exact
bytes on every run. Output has recursively sorted object keys, operations sorted
by ID, two-space indentation and a final LF; Git preserves LF on Windows.

The unified contract currently advertises `{ min: 1, max: 1 }` on `/control`
hello. On a future version bump, retain the preceding version in the minimum
when supported. Both sides select the highest common version, including adjacent
version ranges; disjoint ranges close with 4426. An omitted range identifies a
legacy peer and leaves feature and capability-probe negotiation in place. The
control transport envelope stays v1. Existing `/capabilities` probes, phone
fixtures and `/network` hello are unchanged.


## Pilot Accounting (#5476) & Remaining Families Plan

`host-availability` now derives routes, authorization policy, body cap, client
requests/refusal projection, IPC registration and channel verification, and
preload method names from `ANNEX_OPERATIONS`. Optional `binding` metadata is
additive catalog data;
it does not change contract v1 or any request/response bytes. The preload keeps
`hostAvailability(target)` and `changeHostAvailability(target, change)` and their
existing parameter/return types. `remote-parity-inventory.ts` and telemetry route
names retain their existing values. `ipc-channels.ts` stays a self-contained,
zero-import constant module so sandboxed Electron preloads can inline it safely.
Registration and preload binding derive the channel from the operation definition
and verify it against `IPC.ANNEX_CLIENT.HOST_AVAILABILITY`; generated tests also
assert `operationIpcChannel('host-availability')` equals that constant.

The accounting below identifies the exact hand-written declarations replaced
or retained, using line numbers at base `e8af3583c4441bce4c40a4b57852a5f32c1a6512`.
It counts replaced declarations, not a net source-line reduction: reusable
helpers and independent generated tests add code in this first pilot.

| Base source | Declaration accounting |
| --- | --- |
| `annex-server.ts:11498–11499` | Two literal method/regex/handler route rows (2 lines) become one family spread. |
| `annex-server.ts:4823,4826–4831` | Initial controller gate (1 line) and current-authority closure (6 lines) use definition-driven wrappers; connection, generation, pairing and liveness checks remain in the host adapter. |
| `annex-server.ts:4835–4837` | Error-to-status decision (3 lines) comes from the family refusal declarations. |
| `annex-server.ts:4843,4850,4852` | Read/write selection, success status and implicit default body cap (3 lines) now use the operation declaration. |
| `annex-client.ts:7424–7428` | Hand-written request method/path, body serialization and client refusal projection (5 lines) become shared builders. Transport timeout, response cap, cancellation and PATCH no-retry behavior remain. |
| `ipc-channels.ts:694` | Channel literal retained unchanged (0 lines eliminated) in the zero-import, sandbox-safe module; registration, preload and generated tests check it against the family-derived channel. |
| `annex-client-handlers.ts:1447,1467` | Registration boundaries (2 lines) use the family binder; sender validation and handler body remain. |
| `preload/annexClient.ts:404–405` | Two hand-written invokers (2 lines) become a family-derived method map with the same typed public API and exact argument lists. |

Every existing host-availability server, client, IPC, service and pairing test is
retained alongside `annex-host-availability-derived.test.ts`. Its independent
pre-pilot baseline contains 15 distinct wire status/code pairs; generated cases
cover a superset (currently equal: no missing or extra pairs). Direct mTLS keeps
its paired pinned controller policy, including paired phones. Reverse transport
still requires an active desktop member and refuses phones. `phoneUses: false`
records current consumption, not a direct-phone authorization rule. The service
queues concurrent writers; there is no invented busy/503 response. Unavailable
native operations keep `500 availability_unconfirmed`.

All original reauthorization points remain: the initial controller gate; current
checks before and after the host import; the GET readback check; post-body
reauthorization before JSON parsing; callback-entry current check; the current
callback carried into the queued OS writer; and the post-writer current check
before response publication. Body read errors, invalid JSON, size-limit refusals
and their timing/bytes still pass through the existing body reader and response
drain path. Both static route scanners resolve explicit derived family spreads.

Remaining desktop-family migration order is one PR per family: (1)
`sound-pack-imports`, (2) `relationships`, (3) `operations`, (4) `project-links`,
(5) `linked-project-state`, (6) `marketplace`, (7) `actions`. Each PR must first
catalog the family's existing wire/auth/await boundaries, retain its independent
old tests, derive only that family, adapt static guards, and update reviewed
inventory pins/schema bytes. This is an ordered plan, subject to the family's
current product scope (including sound-pack retirement); it authorizes no phone
migration or changes to the frozen phone fixtures. Execution, compiler, lint,
CI, independent exact-head review and Windows/direct/reverse runtime acceptance
remain separate gates; this pilot's restricted verification is git and Python.
