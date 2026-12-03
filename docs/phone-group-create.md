# Human group creation on the paired desktop

Part of #3999 / PHONE-14. The phone acts as the person on its one paired desktop. This host command reuses `createManagedGroupProject`, the local scope resolver and membership policy. It exposes no agent tool, forwarding selector, path, metadata or registry identity. Existing network-computer create routes are unchanged. The Go phone UI is separate.

The mobile capabilities response advertises `groupCreate.capability: human-group-create-v1`. A human click submits once to `POST /api/v1/mobile/commands?receiptVersion=1`:

```json
{
  "version": 1,
  "epoch": "<current host command epoch>",
  "commandId": "<one retained intent id>",
  "type": "group.create",
  "name": "Planning",
  "scope": { "level": "project", "projectId": "<registered host id>", "reach": "local" },
  "membership": { "autoJoin": true, "includeLinkedComputers": false }
}
```

Scope may be app or project, with local or network reach under the same native availability rules as local creation. App scope has no project id. Membership is optional; when present it has the existing boolean policy and at most 500 excluded host-relative addresses. Names, ids and exclusions are bounded. The host resolves scope from its own registered projects and rejects paths, host selectors, unregistered/virtual ids and unknown fields. No additional confirmation or approval answer is introduced.

POST returns only HTTP 202 with the existing `pending` acknowledgement, including for a duplicate accepted intent. Read `GET /api/v1/mobile/command-receipt?epoch=...&commandId=...` for the result. Only this opted-in command returns its private result through the existing GET; other command receipt projections remain unchanged. A completed creation has `{version: 1, groupProjectId, name, scope}`. Failed/unknown, missing, expired or mismatched receipts never imply rollback or trigger resubmission. The original pairing, host epoch and full intent must match. GET never creates a group. Result retention is one hour; consumed create ids stay reserved within the host epoch even after result expiry, under the existing 2,048-entry capacity. Restart rotates the epoch. A separate human click uses a new intent id.

Creation uses a main-owned scope bound once to the native random group id. The registry keeps it private during initialization: ordinary reads, deferred flushes and observers cannot publish the staged record. Membership initialization is restricted to that group and uses existing local eligibility rules. Sequence, membership, initial bulletin writes, bindings and final registry publication retain original authority checks; native writes carry captured commit preconditions through their queues and immediate pre-rename checks. Registered-project generation, network availability and host identity are also checked. Publication serializes against other registry flushes and refuses a changed snapshot.

Before final publication, failures retire only private caches and membership bindings for the newly allocated id. Provisional membership-source claim receipts are recorded before synchronous binding observers run, so cleanup also covers claims made before reconciliation updates its listed members. Other sources retain their ownership. Native initialization files may already exist; they are not deleted, replayed or claimed rolled back. An admitted rename can finish after authority loss; its outcome stays unknown rather than being reported as refused or successful. Once publication commits, normal host membership maintenance follows the saved policy. Notifications are released only after publication. Existing local and agent callers without a human creation scope keep their creation behavior.

All result reads use no-store and retain original authority through publication. Pairing renewal, including equal-scalar trust replacement, cannot transfer the intent or its result. Live paired-device, Go UI and platform acceptance remain separate from host tests.
