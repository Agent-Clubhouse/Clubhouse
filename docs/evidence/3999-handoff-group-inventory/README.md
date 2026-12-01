# #3999 ACT-07 / ACT-10 human management inventory

Initial source-only checkpoint: no production changes, tests, native operations,
settings changes or device actions were performed for that inventory. Its inspected main
is `6e003b22200b9fd025c9bf70217809c116dfb02d`. This branch began at
`b914ace68b9254922723e2c263886afabad6dfcb` and fast-forwarded over only the
unrelated ShellTerminal correction. Existing relationship work (#4066), MCP-07
(#4043), Q (#4070) and the independent L artifact checkpoint remain preserved.

This supplements `../3999-relationships/README.md`, rather than repeating its
ACT-08 authority audit. The actual #3999 issue, its human-parity decisions and
package G in immutable `dd64c836f2688c6bac21faa74c8161a0c64ba119:LEDGER-4013.md`
were reconciled with the sources below. #4037 is merged at
`331d0591b0ffdea70d35c3c024a7487c55c5c8a6`.

## Supported paths and remaining gaps

| Issue area | Actual path on inspected main | Remaining work |
| --- | --- | --- |
| ACT-07 Accept handoffs | `shared/remote-app-settings.ts` defines `annex.acceptHandoffs`; `RemoteAppSettingsPanel` in Settings → About already targets a chosen host. `handoff-host.ts` enforces the incoming setting. | Reuse the existing path. Do not add another toggle or confuse network enablement with acceptance. Physical desktop/phone acceptance is unproved here. |
| ACT-07 project transfer bounds | `project-handlers.ts:48–49` and `preload/project.ts:27–28` call registered-project `handoff-transfer-settings.ts`. The local section is mounted by `ProjectSettings.tsx`. | No equivalent human REST/client policy method was found. Selected-host/project UI, host adapter and final writer fences are needed. |
| ACT-07 non-secret exceptions | `project-handlers.ts:50–51`, `handoff-secret-settings.ts` and `HandoffSecretSettingsSection` implement exact-path human confirmation and durable history before policy activation. | No equivalent human remote policy path was found. Preserve the explicit confirmation and sanitized history; never treat an agent grant or transfer manifest as confirmation. |
| By-hand handoff offer / accept / cancel | Existing `/network/handoffs` and `/network/handoffs/transfer` are network protocol paths. `handoff-coordinator.ts` offer/respond/cancel take an actual `HandoffAgent`; `shared/handoffs.ts` actors are agent or machine. | A genuine human entry and participant authority contract are needed. Do not call an agent tool using a fabricated agent/app identity. Delivery, recipient acceptance and completion remain separate outcomes. PHONE-14 Go consumption is separately owned. |
| ACT-10 create and metadata | `group-project-remote-create.ts`, `group-project-handlers.ts` create-on-host, renderer create form and existing server metadata PATCH already support these paths. Create uses real `author.kind = person` separately from agent grants. | Reuse existing host-resolved scope/create receipts. #4037 project management is not a missing group management implementation. Do not infer phone create support from desktop UI or network protocol eligibility. |
| ACT-10 group reads | Existing authenticated group list/get/digest/topic/messages/members REST and client methods exist. `GroupProjectsSettingsView` mounts the same `GroupProjectsPane` as the main workspace. | New management reads must use the intended host and honor retirement; existing broad human reads do not justify widening an agent recipient's per-row `project.read`. |
| ACT-10 roles | `annex-server.ts:4515` GET/POST roles already exists, with `isDesktopNetworkMember` and explicit phone refusal. `GroupProjectRoster` has desktop role controls. | Phone parity is a real gap. Preserve the existing gate pending explicit coordinated change; D/A own recipient role/permission paths. No new role writer is claimed here. |
| ACT-10 scope and automatic membership | Local preview/set scope IPC and `GroupProjectHost.setScope` exist; replicas refuse. `GroupProjectDetailsSection.hostOnlyReason` disables scope editing on copies. Automatic membership policy updates also refuse on replicas. | A human management adapter must act on the actual host, retain exact leaving-member review and final host revision, and coordinate host methods with D. |
| ACT-10 retention and clear-all | Local IPC calls `GroupProjectHost.setRetention` / `clearAll`. Board retention controls and clear-all are disabled for replicas. Individual message/topic deletion already has remote routes and is a different operation. | Missing selected-host maintenance methods and UI. Preserve trim/clear impact and the host write queue; no generic message-delete substitute. |
| ACT-10 group deletion | Local preview/confirm uses caller-bound, single-use, five-minute inventory tokens and the full cascade. Replica deletion refuses. | Missing selected-host human preview/confirm/status path. Do not substitute `GroupProjectHost.delete` for the canvas/action/grant/binding cleanup cascade. |

## Existing local policy and authority details

- `handoff-transfer-settings.ts:59–72` resolves a registered host project and
  requires a UI origin without an actor. Bounds validate through
  `shared/handoff-manifest.ts`: default 1 GiB total / 256 MiB per file, maximum
  16 GiB, and the saved file-count bound. The local UI expresses MiB and preserves
  the saved file-count bound. Neither a controller path nor a same-named project
  on another host may supply the storage target.
- `handoff-secret-settings.ts:107–122` has the same human-only origin check,
  exact bounded relative paths and a serialized committed policy store. Its
  Action receipt is persisted before the policy revision. Failed audit/save must
  keep the old policy. A final current check belongs inside the serialized work,
  after awaited receipt creation and at final policy publication, as well as at
  adapter admission and response. `HandoffSecretPolicy` continues to validate its own
  private revision and audit actual use.
- The local section loads confirmation history through `actions.history`.
  Existing remote `requestActionsHistory` reaches `AnnexActions.history` and
  `actions/index.ts:629`; history deliberately survives a removed one-time Action
  and hides app-owned entries. External `handoff-secret:` receipts are user-owned.
  Reuse must be checked with a sanitized external-receipt fixture; an existing
  catalog Action is not a required precondition in this implementation.
- `ProjectSettings.tsx:479` selects from the local project store. Merely passing
  a remote-looking ID to its existing child sections is unsafe. A new remote
  section needs a pinned registered host-project read model and no local
  controller fallback. `RemoteProjectMaintenance` is project maintenance, not a
  general settings port.
- `group-project-host.ts` queues cooperating mutations and has an explicit
  `exclusive` / `withinExclusive` composition rule. `setScope` (856), `clearAll`
  (1133), `setRetention` (1146), `beginDelete` (593) and `finishDelete` (621)
  enforce the host/copy distinction. The generic `commit` (409) does not currently
  accept an original-human current callback. An adapter-only check before these
  methods would not establish a final post-await authority fence.
- `group-project-deletion.ts` tokens bind caller, group ID and complete inventory
  digest. `group-project-management.ts` flushes open canvases before preview.
  `group-project-delete-service.ts` holds both canvas and host guards, rechecks
  revisions, starts a durable deletion tombstone, then cleans canvases, guidance,
  roles, bindings and Actions before finishing. Its accepted tombstone recovery
  is distinct from a controller automatically replaying a submitted mutation.
  Post-commit loss must remain observable as unknown/partial, with status-only
  reconciliation of the original operation.

## Proposed bounded implementation and exact seams

These are proposals for allocation, not shared edits or executor claims.

1. **First usable slice: ACT-07 project human policy.** New dedicated typed DTO,
   host adapter, pinned transport and renderer child files, with isolated fixtures.
   Proposed host operations: read project policy, review/change transfer bounds,
   and review/confirm exact non-secret paths. Bind original main-frame human,
   selected host, effective pairing key/current witness, server generation,
   registered project identity, policy revision and immutable operation ID before
   asynchronous admission. Capture the host pairing before reading a POST body.
   Treat post-dispatch transport loss as unknown; status must never submit.
2. **Exact shared writer requests for that slice:** optional main-owned current
   precondition at `handoff-transfer-settings.ts` `TransferStore.set` and
   `handoff-secret-settings.ts` `PolicyStore.set`, carried through their existing
   `disk.save(checked, precondition)`. The landed `SettingsCommitPrecondition`
   already has async prepare plus synchronous check immediately before each
   atomic rename attempt (`settings-store.ts:280`); no generic storage rewrite is
   proposed. Recheck after the awaited secret receipt callback and distinguish
   pre-publication refusal from lost response after publication. Preserve
   no-option local behavior and do not report a post-publication refusal as an
   unchanged policy. Set the existing human settings origin only from
   authenticated main-owned human admission; a renderer assertion is insufficient.
   Coordinate before editing these methods. No `GrantRequest`, approval answer,
   fake agent or allowlist change is needed.
3. **Additive integration seams to reserve:** a dedicated human project-policy
   route registration in `annex-server.ts` (new imports low in the matching block),
   pinned `requestProjectHandoff*` client methods, an independent IPC handler plus
   one index registration, end-append channels/preload methods, exact telemetry
   templates and parity inventory classifications. A separate renderer child can
   use actual remote project selection. One mount in `ProjectSettings` would also
   need its remote-project presentation seam allocated first. Existing local
   handoff components can remain unchanged initially.
4. **Next ACT-10 human host management:** new dedicated management read model and
   pinned operations for preview/scope, retention/clear and delete preview/confirm,
   separate from the network sync/write route. Before coding, allocate optional
   original-human preconditions at `GroupProjectHost.commit` and the exact
   `setScope` / `setRetention` / `clearAll` effect sites. Deletion additionally
   needs `createGroupProjectDeletionService.confirm` and guarded cascade effect
   sites allocated. Caller tokens must use original host-derived human lifetime,
   not a renderer-provided caller number. Keep the complete existing cascade and
   post-commit recovery semantics. Group UI detail/board children and local store
   ports require separate mount allocation.
5. **Roles / by-hand protocol later:** coordinate the existing role route and
   `grantGroupProjectRole` with D/A, including the explicit desktop-only decision;
   do not create a parallel role store. Genuine by-hand handoffs need a reviewed
   human-participant API before changing shared actors/coordinator/native paths.
   Go PHONE-14 remains a separate consumer and acceptance assignment.

### Active overlap boundaries

D reserves group-project member resolver/address declarations,
`grant-check.resolveTarget(group_members)` per-member ArgTargets, host group-role
adapter, recipient-control `group-project-host` / outbox / roster /
`remoteGroupProjectGrantGate`. D also reserves the post-landing remote member-name
and tool registry/annex-agent-call work. Its proposed pre-body lifetime in
`handleGroupProjectNetworkRoute` plus receive/apply/pending-provenance callbacks
was still awaiting allocation when this inventory was made. G does not claim any
of those route/write methods.

A owns `authorizeRemoteGrant`, pendingOwner, formatter/queue policy and approval
answers. D's optional host callerContext validation is not a new wire field.
G stays on the human management surface and will return exact method/site before
any shared writer edit. Neither host human management nor broad desktop reads
widens an MCP/Dispatcher recipient's project membership, grants or read scope.

## Bounded acceptance proof to prepare after allocation

No tests below were newly executed for this source-only inventory.

- Reuse existing local policy regressions in `handoff-secret-settings.test.ts`
  (human origin, exact paths, durable confirmation/use, failed audit/save,
  revocation, corrupt policy) and `handoff-transfer-settings.test.ts` (per-project
  restart, ceiling validation, agent refusal, failed persistence). Run them with
  the future real route-to-serialized-writer fixtures, not only a mock host port.
- Test same-name registered roots on two hosts, stale project removal/replacement,
  stale review, original same-PIN re-pair/session shadow versus alias-only updates,
  revocation during project/history/disk awaits, and final current checks. The
  current operation must neither publish a stale policy nor disclose private
  history after retirement.
- Mounted selected-host tests: A → B → A, late read/change/status/finally callbacks,
  duplicate clicks, host failure, disconnect after submission, remount with old
  uncertain intent. Preserve each receipt/draft; a fresh read/review sends no
  mutation, and only a separate human click creates a distinct intent.
- Group tests should extend existing `group-project-deletion.test.ts`,
  `group-project-delete-service.test.ts`, `group-project-host.guard.test.ts`,
  `group-project-host.test.ts`, `group-project-roles.test.ts` and
  `group-project-remote-create.sim.test.ts`. Preserve wrong-caller/expired token,
  changed full inventory, under-lock revision, replica refusal, local no-option
  behavior, and no-grant/Ask recipient privacy assertions. Test partial accepted
  delete recovery separately from a pre-effect authority refusal.
- Static proof must include affected IPC sync, exact telemetry route templates
  and `remote-parity-inventory` on the eventual composed head. No broad or native
  test campaign is justified by this inventory. Two-desktop, phone/Go, real OS
  prompts, live transfer and visual acceptance remain outstanding.

L remains independent at `f6239e82fb07fba851ee78f8ec17ba57854dea46`; frozen storage
proof remains `044eb7303265b433be8f99bf090a979a8ac4dd5c`. Its actual saved-incarnation
landing and integrated restart-retrieval proof still gate destructive executor
and capability release. This inventory does not release that gate.

## Targeted external-history successor

`src/main/services/handoff-secret-history.test.ts` adds two passing isolated
fixtures. They exercise the real handoff policy confirmation/use producer, Actions
facade and engine, temp-file history persistence, and the actual `annexActions`
host adapter. No executable Action exists for the external receipt IDs. Credential
shaped synthetic file names are redacted in returned and persisted receipts,
ordinary names remain, and retained history survives engine/store reopen. Actual
agent and Dispatcher reader paths return no secret receipt rows. Original-current
checks before and after host history lookup withhold results on retirement.

This establishes reuse of the existing human Annex history adapter for these
sanitized, user-owned external receipts. HTTP/TLS, selected-host transport and
physical device behavior are not executed by this fixture. Native/peer/agent and
notification effects are mocked; settings/history files exist only in a disposable
temporary directory. This is an engine/store reopen in one test process, separate
from L's still-outstanding actual saved-incarnation restart integration gate.

Proof: one-worker explicit-file Vitest run, 2/2; full TypeScript check, scoped
ESLint and `git diff --check` pass. Original first fixture run failed only because
the normal `actions.changed` event was incorrectly grouped with native effect
spies; the fixture now models that event separately. No production correction.
