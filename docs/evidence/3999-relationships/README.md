# #3999 ACT-08 relationship controls — work in progress

Started from verified main `063b88ac72be13747bb8cf0fc4544afd5fa0931e` after #4043
landed. The independent DTO/model/child checkpoint was composed with fetched main
`b29193354160996e492b836f5fdb64febad4acf4`. The successor adds the allocated host
adapter, optional local-writer fences, pinned client methods, human IPC/preload
bridge and the selected-host card entry. **No host route or capability is enabled.**
Host registration awaits the actual landed original-effective-pairing helper from
#4039; its currently open branch must not be treated as merged main. Until then,
the card reports that the selected host needs an update. No relationship,
handoff, grant, access or user file was mutated during development.

## First slice

Manage an ordinary registered durable agent on the selected host: add a personal
Connections-card link, choose its directions/tools, edit allowed direction tools,
and remove a personal card/user source. Show inherited sources and remaining
owners separately. A helper link cannot be removed as a personal link; group and
canvas ownership stay with their own workflows; controller federation switches
remain fixed. Helper/Dispatcher links retain their special Wake behavior.
Agent/Dispatcher-owned source removal, orchestration policy, cross-machine graph
creation and group management remain separate ACT-08/ACT-10 rows.

The initial UI choices match the local ConnectionPicker's two-way default and
NEW_CONNECTION_DISABLED_TOOLS. Forward and reverse tool selections are separate.
Displayed host choices are distinct from retained unsaved checkbox drafts.

## Independent implementation and proof boundary

- `shared/remote-relationships.ts`: strict bounded action/selection DTOs and
  eligibility using host-derived source/tool ownership.
- `main/services/remote-relationships.ts`: host-issued HMAC/process/owner-bound
  five-minute admission; exact action/revision binding; pre-await reservation;
  cooperating pair serialization; fixed receipt retention and nonreplay after
  expiration/forgetting; read-only status; original main-owned commit fences.
  Once a commit adapter is entered, an unproven effect is unknown, never a false
  not-dispatched claim. Original-pairing retirement withholds results.
- `RemoteRelationshipControls.tsx`: independent child using injected ports;
  retained drafts and status-only receipts, host/generation retirement, no POST
  after a selection switch between admission and submission, duplicate click
  handling, and a fresh host read plus a separate new human submission after
  unknown state. Earlier uncertain intents remain status-only. A read/refresh or
  accepting current state never submits another mutation.

The host adapter reads the registered host catalog and pins registry/config,
binding/source and file versions. Its original direction comparison runs under
the existing serialized settings writer, with the exact original precondition
through the final post-I/O rename check. It uses normal human card/user-source
writers and local tool semantics, without an agent actor. Optional fences leave
ordinary local calls intact. The controller uses the existing pinned direct or
reverse route, current host/transport checks around every request, and a signed
read witness binding admission to the original host owner and graph revision.

Fixtures exercise inert host services and actual temporary connection-grants
writes, IPC main-frame rejection, pinned direct/reverse request mocks, the real
RemoteConnectionsCard entry, and the independent child. They do not yet prove an
actual Annex-authenticated original effective pairing through the host writer:
that final route integration and its independent authority review remain pending.
No native plugin/runtime or device effects were exercised.

## Remaining allocated integration

Register dedicated `/api/v1/relationships/...` routes only after the real pairing
helper is available. The coordinated order is app/settings → O availability →
G relationships → O app/startup, followed by sound imports. Append telemetry
templates together with real route registration, preserving the inventory check.
Keep current source paging/Evidence and all local default call behavior.
Existing SettingsCommitPrecondition provides the final prepare/check hook; no
global settings-store change is allocated.

The bounded slice has at most 500 direction rows and 500 candidates; an incomplete
inventory refuses new connections. Current catalog bounds are 200 registered
projects and 5,000 ordinary durable records. Read/admission witnesses expire in
five minutes, finished receipts in fifteen minutes, with 512 receipt slots and
64 host revision snapshots. Restart loses private witnesses and receipts, so old
intents cannot execute and their status is unknown. The UI retains at most 16
host/agent drafts and 16 prior uncertain receipts per draft; these are app-session
memory, not a durable recovery store. Fresh read and a separate explicit human
submission are required after uncertainty. External same-user file writers are
outside the cooperating writer lock; synchronous metadata checks narrow their
race but do not provide OS-level compare-and-swap guarantees.

A exclusively owns approval-routing/connectionApprovalView/canonicalization.
This human management path must not invent a Dispatcher actor, answer an approval
or alter agent grants. Other app/settings, availability, peer and lifecycle
writers remain owned by their assigned packages. Coordinate adjacent availability
appends and compose current main before pushing the integrated checkpoint.

## Remaining issue rows

- MCP-07 is already landed via #4043; retained refusal and explicit successor
  intents must not be duplicated.
- ACT-07: human-owned handoff secret exceptions/transfer limits still require
  local UI origin; Accept handoffs is host settings. A handles human routing;
  M/#4037/#4053 project selection and N settings require coordination.
- ACT-10: replica delete/scope/clear/retention remain host-only. Remote group
  metadata PATCH and role routes already exist, but role routes exclude phones;
  actual host routing/revision/policy and phone acceptance need dedicated work.
- PHONE-14: Actions #4039 and project #4037/#4053 are separate dependencies.
  Dispatcher commands/mobile settings and selected Dispatcher Details already
  exist in part, with differing desktop eligibility. By-hand handoff/group and
  Go surface adoption remain outside this partial connection slice.

One targeted authority/source review and normal exact-head CI are required before
a normal partial PR for MBP landing. Real two-desktop/phone, provider/OS and live
relationship acceptance remain explicitly deferred. No issue closure is claimed.
