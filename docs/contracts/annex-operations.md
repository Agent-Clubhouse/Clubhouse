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
