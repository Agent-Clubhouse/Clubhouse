# Group Projects

## Creation scope

New records persist a validated `scope`: project or app, and local or network.
`create(name, options?)` accepts an optional registered `projectId` as the default
context and an optional explicit `scope`. Without either, the default is
app/local. A project context defaults to that project/local. An explicit scope
takes precedence, including app scope from inside a project; contradictory
project IDs and unregistered IDs are refused before creating a record.

Canvas creation forwards its project context (including an explicitly associated
project on an app canvas); an app canvas without one uses app/local. A project
canvas missing its context refuses creation rather than silently using app scope.
The MCP create tool derives the registered project from its caller's project
path and refuses an unregistered caller path.

Network reach needs Annex Network on and this computer in a network (an Annex
identity). Otherwise it is refused with the reason: "Network reach needs Annex
Network…" or "…Add a device in Settings > Annex Network first."
`groupProjectHost.scopeOptions()` (IPC `group-project:scope-options`) gives the
same answer to the UI, which shows Network disabled with that reason. `get_project_info` includes scope; legacy records without one return
`scope: null` unless membership-aware migration can verify the complete
membership inventory. Creation does not infer migration scope from an incomplete
startup binding cache or change existing members or subscriptions.

## Scope and members (#3355)

| | This computer | Network |
|---|---|---|
| Project | Agents in this project on this computer | Agents in this project and in projects linked to it on other computers |
| App | Agents in every project on this computer | Agents in every project on every computer in the network |

`memberInScope` in `src/shared/group-project-scope.ts` applies the table to a
member's host-relative address (one with a machine is on another computer) and
its project. A member whose project isn't known (an unreadable or unregistered
project) is neither in nor out.

**Joining is checked where a binding is made.** The MCP bind handler asks
`groupProjectHost.admits(id, agentId, { restore })` before anything is bound,
recorded as a member or made admin:

- A restore of a stored wire is admitted unless the address is excluded, so a
  check never evicts a current member.
- A drawn wire is a person's choice. An explicit member is admitted. Otherwise
  the agent must be within the scope, failing closed on an unknown project or
  any error. Within scope, drawing lifts an exclusion the person made earlier by
  deleting the wire (#3357). A scope refusal stays until the scope covers the
  agent.

A refusal answers `{ notMember: true, reason: 'out_of_scope' }`, which the
canvas treats as final and stops retrying. A refused draw is also recorded as
excluded (`reason: "scope"`), so the canvas restoring that wire later is
refused too. At startup the canvas wire and orchestrator connection sources
don't restore a group project binding whose agent is excluded (`withinScope` in
`managed-group-projects.ts`). Card inspection stays read-only and shows stored
wires as they are. The bind decision is `bindToGroupProject` in
`group-project-bind.ts`, called by the MCP bind handler.

**Explicit adds are checked too.** `addMember` (the person's Add in the
directory, and agents' `add_to_group_project` / `join_group_project`) refuses an
agent outside the scope, failing closed when its project isn't known. It answers
"…is outside the scope of "<name>", so it can't join. Widen the scope in Settings
> Group Projects first." So an explicit add can't put in an outsider or undo a
narrowing. For a group project still on wire membership, the connection tools
apply the same check before connecting.

Changing scope is a person's action in Settings > Group Projects (agents get it
with the admin grant in #3360). `previewScope(id, scope)` lists the members who
would leave and changes nothing. `setScope(id, scope, { confirmLeaving })` applies
only when `confirmLeaving` names exactly those members, so what the person
reviewed is what happens. Otherwise it refuses with `changed`. Widening needs
no confirmation. The preview also lists agents an earlier narrowing (or a
refused draw) excluded for scope that the wider scope covers again
(`returning`). Applying it lifts those exclusions, so they can join again. Members who leave move from `explicit` to `excluded`
(`reason: "scope"`) and lose their live bindings, so neither a restore nor
auto-join brings them back. The change takes a sequence number like any other.

**Upgrade.** After a persisted-binding rebuild, every agent bound to a
project-scoped group project from before #3355 whose members are still wires
(not a managed record, #3357) is recorded once as an explicit member
(`migratedFrom: "wire-3355"`, helpers as helpers, quick agents and other
machines' agents left to their runs, excluded agents skipped). The record is
then marked `scopeMembersRecorded`. It waits for a complete agent inventory: a
partial read records nothing and marks nothing. New group projects are marked
at creation. So scope affects only new joins, and no existing member is dropped
silently.


## The authoritative roster (#3548)

A copy of a network group project only knows its own computer's agents well,
so it never builds a member list from its record. Members and Permissions read
the host's roster instead (`group-project-roster.ts`): on the host, from its
membership record, inventory and role grants; on a copy, fetched from
`POST /api/v1/network/group-projects/roster` over the pinned mTLS route.

- **Identity and provenance.** Each member is an agent id plus the machine
  fingerprint it's on, with a display label, kind, and how it joined
  (`auto`, `explicit`, or `linked` for a linked project copy). Two agents
  with one name on two computers stay apart.
- **Completeness.** Each linked copy is `verified`, `offline`, `truncated`
  (its snapshot left agents out) or `unknown`, by the same evidence as
  coverage (#3549). A member the host can't see in an inventory is still
  listed, marked unverified. A roster is complete only when every inventory
  was checked, nothing was cut, and it isn't stale.
- **Roles.** Lead and admin come from the host's grants, the ones it checks
  for remote writes. A copy shows them read-only; its own grants, which gate
  lead tools its agents run there, stay editable under "On this computer".
- **Bounds.** Pages of at most 200 and 512 KB (the copy stops reading past
  that), 1000 members read in all (more is shown as cut), 32 copies (more is
  marked `copiesCut`, never complete), labels clipped to 100 characters. No
  paths, project ids, instructions, tool switches or secrets. A host answers
  each computer 25 pages a minute, then `busy`. Every refusal (not here, not
  shared, a copy, not in the network) is the same `not_found`, and a failure
  answers a bare `failed` with no message.
- **Paging.** Every page carries the roster's `etag` (a digest of all of it)
  and `seq`. A copy that sees either change between pages starts again, so it
  never stitches two rosters together.
- **Who can read it.** Any computer in your Annex Network can read the roster
  of any network group project hosted here, the same exposure as sync, which
  already sends every network group's membership record. The roster adds the
  host's lead and admin grants and inventory states.
- **Cache.** A copy saves the last roster in `group-projects/<id>/roster.json`
  (compact, atomic write, ignored when damaged, over 2 MB or for another host,
  never recreating a removed copy's folder) and reads again after 15 seconds,
  or when the group's record or membership changed since (at most every 3
  seconds). Board posts advance the sequence number but don't count, so a busy
  board doesn't use up the host's pages. A fetch time in the
  future is never fresh. With the host offline it shows the saved roster as
  stale, with when it was read. An open panel shows "as of" the fetch time. It
  asks again when told of a change (below), or otherwise every 15 seconds, and
  then stops calling a roster complete once it is 45 seconds old. On a copy, until a roster arrives, the lists are labelled as
  this computer's.
- **Older hosts** answer 404. The copy shows its own members, labelled
  "Members on this computer", and asks again after a minute.

### Change events (#5470)

An open board, canvas card or roster reads again when something changed, not on
a timer. The host service marks a board after every saved write (post, delete,
clear, trim, protection, a copy catching up); membership, grants, agent and
project names and connections mark rosters (`group-change-signal.ts`). Marks are
gathered, so a busy board tells at most once a second and rosters once every 5.

- **Here.** Windows hear `group-project:bulletin-changed` and
  `group-project:roster-changed`, with ids or null for any.
- **Another computer.** `/ws` carries `bulletin:changed` and
  `group-project:roster-changed` (`{ projectIds: string[] | null }`) only to a
  desktop whose control connection agreed to `group-change-events-v1`. Phones and
  older desktops never get them; `bulletin:message` is unchanged. The host tells
  of a roster only when what the lists show differs from what readers were last
  given. An agent's running state isn't shown there, so it tells nobody.
- **Catching up.** When a computer begins telling, or its stream is new, the
  Annex client reports "any changed", so whatever is open reads again. A saved
  roster its host says changed is read again however recent it is.
- **Fallback.** A board on a computer that is older, away or without a control
  connection is polled every 5 seconds, and such a roster every 15. A failed
  board read is tried again after 5 seconds; a stale or failed roster is polled.

Changing members and roles stays on the existing host-enforced paths.

## Creating on another computer (#3547)

A person can create a network group project hosted on another computer in the
Annex Network (`group-project-remote-create.ts`). The asking computer saves the
request, with a `requestId`, in `group-projects/network-create-requests.json`
before sending it to `POST /api/v1/network/group-projects/create` over the
pinned mTLS route; every retry sends the saved request unchanged. Nothing is
queued: an unreachable host gets nothing. A host without
`POST .../create-capabilities` (404) is listed as needing an update. A host whose
open control connection agreed to `group-remote-create-v1` isn't asked (#5526).

The host never creates on the request alone. A person's remote create is always
Ask first there (#3543 decision 3: the destination's approval applies, a
person's request isn't exempt, pairing doesn't waive it). It records an ordinary
call request (`grant-requests.ts`, tool `remote_create_group_project`) on its
Dispatcher's Needs you row, with `remoteCreateReview` showing exactly what Allow
creates, resolved on the host. These requests have their own cap
(`MAX_PENDING_REMOTE_CREATES`), apart from the Dispatcher's own three. A phone in
your network (a peer of kind `phone`, not a network computer) counts as the host
and may answer; a phone connected to the host only for one session, or one-to-one
without kind `phone`, sees the row but its answer is refused; a desktop in the network may not
(`grant-request-answers.ts`), and the asking computer never sees it
(`grantRowVisibleTo`). With the Dispatcher off the host answers `busy`, since
nothing could show the approval; Retry works once it is on. Allow is consumed once, the plan is resolved again and
must match, then `groupProjectHost.create` makes it with a
`metadata.remoteCreate` mark of the computer, request id and request hash.
`update` never writes that key, locally or from another computer. Allow is taken
with the answer itself, so a later permissions change can't turn it into a
decline. A failed registry flush after the create records no answer; the mark
answers the retry. Decline, the 24-hour expiry, or a host restart
(requests live in memory) end the request; asking again needs a new id.

Answers are kept per (computer, request id) in
`group-projects/network-create-answers.json` (500 at most, seven days), so a
retry, including one after a lost answer, gets the same answer. The mark is
checked before any answer other than `created` is given, and before a request
waiting from before a restart is expired, so a crash between the create and its
answer still answers `created`. A computer may make five new
requests per ten minutes and have two waiting; the window is in memory and
starts again when the host restarts. A project scope must name the
asker's project explicitly linked to exactly one project on the host (#3546).
Allow and Off for persons are not configurable (a possible later setting).

## Legacy scope inference

Initial registry loading inventories registered projects, durable agents, saved
connections, every app/project Canvas store, and live bindings/registrations.
It reuses the existing wire and connection eligibility rules, including saved
grant-authorized foreign endpoints, without creating memberships or changing
subscriptions. Unknown live-agent directory identities defer inference rather
than being ignored. A single known member project implies
project/local; mixed or verified empty membership implies app/local.

Strict read-only source readers refuse unknown or malformed rows, ambiguous
identities and corrupt/unreadable primary files rather than treating filtered
rows, caches or recovered backups as a complete inventory. Ordinary readers
retain their existing recovery behavior. Backup-only or recovery-only data is
untrusted; only verified absence of primary and recovery copies is empty.

Inference persists atomically before publication, retaining an internal
`_scopeInference: "legacy-v1"` provenance marker on every later registry write.
The marker is not part of the public Group Project object. On every fresh load,
marked scopes are untrusted until a complete inventory reproduces the recorded
candidate and passes drift checks. A different candidate is never silently
adopted. Unrelated edits retain the recorded candidate even while its public
scope is unresolved. Explicit scopes from new creation remain authoritative and are not
re-inferred.

Immutable inventory signatures are rechecked before and after persistence.
Detected drift restores the previous registry before publication; restoration
failure explicitly rejects loading. The retained provenance also protects a
restart after a crash between rename and verification. This is cooperative
validation, not a transaction spanning independent source files or protection
against external filesystem tampering.

Unavailable, unknown or changed inventory leaves scope unresolved
(`get_project_info` returns `scope: null`) with a logged retryable diagnostic.
Repairing the source permits another attempt on the next app startup. There is
no polling loop, automatic read retry or live membership expansion.

## Local persistence

The app-wide registry is `group-projects/registry.json`. Each group project has
`group-projects/<id>/bulletin.json`. These live under `.clubhouse` in the user's
home directory (`.clubhouse-dev` in development). Their existing JSON formats
retain existing data; new registry records add the optional scope field.

The registry and bulletin services serialize pending writes and use the same
atomic replacement helper as the settings store: write a neighboring temporary
file, flush its contents, then rename it over the previous file. Failed writes
leave the previous file readable and the in-memory changes available for retry.
An explicit `flush()` rejects on failure; deferred flush failures are logged.
Shutdown flushes drain mutations that arrived while an earlier write was pending.
The all-board flush awaits every board before reporting failures, so one failed
board does not bypass other pending board writes. The existing shutdown timeout
still applies.

Only a missing file initializes an empty store. An unreadable or corrupt store
refuses reads and mutations rather than overwriting history with an empty
fallback. Repairing the file permits a later load to retry.
Protection changes made before the first board read are applied after loading
the saved history, rather than replacing that history or ignoring the change.

Protected bulletin topics are exempt from both retention limits. The global
budget and trim preview count only unprotected messages. Posting retains the
just-posted message even if older history has timestamps ahead of the clock.

## File map

- `src/shared/group-project-types.ts`: registry and bulletin types.
- `src/main/services/group-project-host.ts`: the one writer; serialization, membership, scope, tombstones. Every caller
  goes through it. The files below are parts of it that only it uses:
  - `group-project-host-state.ts`: each group's sequence number, board identity and delivery holds.
  - `group-project-remote-writes.ts`, `group-project-write-receipts.ts`: writes from other computers, and the answers kept so none is made twice.
  - `group-project-sending.ts`, `group-project-outbox.ts`, `group-project-kept-tools.ts`: changes made here to groups held elsewhere.
  - `group-project-copies.ts`: this computer's copies of groups held elsewhere.
  - `group-project-write-rules.ts`: the rules about one write, as plain functions.
- `src/main/services/group-change-signal.ts`: says a board or roster may have changed (#5470); `gathered-signal.ts` gathers bursts.
- `src/main/services/group-project-membership.ts`: membership policy and its binding source (#3357).
- `src/main/services/group-project-delivery.ts`: post notices, coalescing and the rate limit (#3362).
- `src/main/services/group-project-roles.ts`: lead and admin grants, the group project's own grants, migration (#3360).
- `src/renderer/features/group-projects/GroupProjectMembersSection.tsx`: members, exclusions and the auto-join offer, for the directory.
- `src/main/services/group-project-host.test.ts`: real-file ordering, restart, crash and address regressions.
- `src/main/services/group-project-host.guard.test.ts`: fails any write outside the host.
- `src/main/services/group-project-membership-file.ts`, `group-project-json-file.ts`, `group-project-paths.ts`: host-only stores.
- `src/shared/group-project-members.ts`: host-relative member addresses.
- `src/shared/group-project-network.ts`: the network protocol, its validators and membership patches.
- `src/main/services/group-project-network.ts`: requests between computers; the host service keeps every store.
- `src/main/services/group-project-network.sim.test.ts`: two desktops in one process.
- `e2e/annex-v2/network-group-projects.spec.ts`: two desktops, the host away and back.
- `src/main/services/group-project-registry.ts`: registry loading, CRUD and flush.
- `src/main/services/group-project-scope-migration.ts`: checked legacy inventory.
- `src/main/services/group-project-scope-migration.test.ts`: real-file inference,
  drift, crash-provenance and publication-barrier regressions.
- `src/main/services/group-project-bulletin.ts`: board loading, retention and flush.
- `src/main/services/settings-store.ts`: shared atomic replacement helper.
- `src/main/services/group-project-storage.test.ts`: real-file crash/failure,
  concurrent-load and in-flight mutation regressions.

The directory, scope controls, grants and network synchronization build on
these stores. Canvas cards reference a group project; membership is persisted
independently of those references.

## Authoritative host and store (#3356)

Each group project has one host machine that holds the truth about it. The
record's `host.machine` is that machine's Annex identity fingerprint (lowercase),
set at creation and fixed in v1. It is `null` when the creating machine had no
lasting Annex identity (Annex never turned on, or an ephemeral profile); null
means "the machine whose registry holds this record". Legacy records without
a host load as `{ machine: null }`, so their host is this machine.

`src/main/services/group-project-host.ts` (`groupProjectHost`) is the only
writer. Record changes, membership, board posts and removals, topic protection,
retention, channel and inbox seeding, flushes and deletion all go through it.
`group-project-host.guard.test.ts` scans main-process source and fails on any
registry or board mutation, store module import, or file write under
`group-projects/` outside the host and its stores. Reads may still use the
registry and board directly. Remote writes over Annex enter through the host methods.

Writes to one group project are serialized. Each change gets the next sequence
number for that group project. The number is saved atomically in
`group-projects/<id>/host.json` (`{ "version": 1, "seq": n }`) before the change
is made, so it keeps increasing across restarts and a crash can only leave a gap,
never a repeat. A change that changes nothing (protecting an already protected
topic, deleting a missing message, an identical membership) takes no number.
Board messages record the number they were posted at (`seq`); older messages
have none. Records report their latest number as `seq` (0 before the first
change). `groupProjectHost.onChange` announces `{ groupProjectId, seq, part }`
after each change, where part is `record`, `membership`, `board` or `deleted`.
A corrupt `host.json` refuses writes rather than restarting at zero.

`exclusive(id, fn)` holds a group project's writes while `fn` runs.
`delete(id, { expectedSeq })` refuses with code `changed` when anything changed
since that number, so a confirmed impact still matches what is deleted.

### Members by address

`group-projects/<id>/membership.json` holds the membership record that #3357's
policy maintains: `{ version: 1, autoJoin, explicit: [...], excluded: [...] }`,
keyed by address. A missing file reads as empty. Unknown fields are kept.
Addresses are host-relative machine-qualified agent addresses (#3063): an
agent on the host machine is its bare id, and one on another machine is
`<id>@<fingerprint>`. This machine's own qualified address is stored in its
bare form. The same address twice is refused. Names are display only, so two
agents with the same name stay distinct. `memberAddress` is in
`src/shared/group-project-members.ts`.

Inbox channels record the address that owns them (`inboxOwners` in
`bulletin.json`). A member joining with the same name as an existing inbox's
owner gets `inbox-<name>-<6 hex>`, derived from its address, rather than sharing
the first member's inbox (#1646). `list_members` returns the member's exact
inbox channel for direct messages. Inboxes from before this change have no owner, and the next member with that name to join claims them.

### Ids and deletion

New ids add 48 random bits to the creation time (`gp_<ms>_<12 hex>`,
`msg_<ms>_<12 hex>`), so ids made on different machines don't collide. Existing
ids are unchanged.

Deleting has two steps, so a cascade (#3364) can clean up around it and
recover after a crash. `beginDelete(id, { expectedSeq })` saves a tombstone in
`group-projects/tombstones.json` (`{ groupProjectId, host, seq, deletedAt,
state: "deleting" }`), hides the group project from every reader (the registry
reads tombstones when it loads, so this holds after a crash too), refuses
further writes and announces `deleted`. `finishDelete(id)` marks the tombstone
`deleted`, then removes the record, board, membership and `host.json`. It is safe
to repeat. `listPendingDeletes()` and `exclusivePending(id, fn)` let the cascade
resume a `deleting` tombstone after restart. `delete(id)` does both steps in
one call.

On start, the host never finishes a `deleting` tombstone, since its cascade owns
that. For a `deleted` tombstone it removes any record or data a crash or failed
removal left behind. A removal that still fails is logged and retried at the
next start. Tombstones are kept 90 days and at most 1,000, but a `deleting` one,
or one whose data remains, is never pruned. A deleted id is never reused. Other
machines use tombstones to drop their cached copies (#3363).

### Durability

Registry and board files keep their existing atomic writes (below). `host.json`,
`membership.json` and `tombstones.json` use the same temp file, flush and
rename, so a crash mid-write leaves the previous file readable.

## Membership (#3357)

Who is in a group project is a record on its host (`membership.json`, written
only through `groupProjectHost.updateMembership`), not canvas wires. Policy is
in `src/main/services/group-project-membership.ts`; MCP bindings are derived
from it by a pruning persisted-binding source, `group-project-membership`.

- **Auto-join.** With `autoJoin`, every top-level durable agent in scope (not a
  helper, not disposed) is a member, existing and future. One that leaves
  scope (deleted, moved, its project removed) leaves. A new group project
  auto-joins: the create paths call `beginAutoJoin`.
- **Exclusions.** Excluding a durable agent records it in `excluded`, so
  auto-join never brings it back, across restarts. Adding it again removes the
  exclusion.
- **Helpers** join only when added (`explicit`, kind `helper`), and leave when
  disposed or deleted; the entry is dropped then.
- **Quick agents** join only when added, for one run (`runId`). The entry goes
  when the run ends, and doesn't survive a restart. A quick member's display
  name carries a suffix from its id, so two runs that drew the same name get
  separate inboxes and sender labels (#1646). Their posts stay.
- **Migration.** A group project from before the record keeps exactly the
  members its bindings had at the first start with this build (`explicit`,
  `autoJoin: false`) and gets `autoJoinOffer: 'pending'`. The directory's
  members section shows who would join; accepting turns `autoJoin` on,
  dismissing keeps the current members.
- **Tool switches (#2084).** A member's disabled group-project tools are kept
  in the record (`disabledTools`, by address), so "Apply to all" and the wire
  popover survive restarts. A member without its own list starts from the
  group project's `defaultDisabledTools`.
- **Turning a tool on** takes naming it. The app's switches and the
  management tools (`enable_tools`) send what was switched on, and the rest of
  a list only turns tools off. A copy sends default changes per tool, and only
  to a host that says it takes them. On the host, a switch change for a member
  with no list of its own starts from what its connection has off, and is
  refused when it has no connection there.
- **A list that names nothing** is one rule everywhere another computer can
  send it: a member's switches (`POST /api/v1/connections/disabled-tools`,
  or an older copy's write) and the default switches
  (`PATCH /api/v1/group-projects/:id`, or an older copy's write). If it only
  turns tools off it is applied. If it would turn any on, the whole request is
  refused before anything is saved, its other fields included, with a message
  asking to update Clubhouse. A device that names its default turn-ons sends
  them as `metadata.defaultToolsOn`, which is not saved.
- **What this costs older computers.** Tools an older computer turns off in the
  same request as a turn-on don't reach the group project's computer until it
  catches up or updates. A refusal there doesn't undo what the older computer
  already did to itself: it may keep showing the tool as on, and still let its
  own agent read, until its connection is made again. The group project's
  computer goes on refusing that member's writes.
- **A copy's first change for a member** with no list of its own also sends
  everything the member's connection has off there, including tools off only
  because of defaults the group project had when it was connected. The host
  adds them to the member's new list, so they stay off until named to turn on.
  A tool whose turn-on is still waiting is still off, so it is sent too; once
  the host applies that turn-on, changes waiting behind it stop sending it.
  Having a list of its own, the member no longer follows later default changes.
  The host only ever adds from this, and takes it only from the member's own
  computer. A host from before this is treated as an older one. A stored
  canvas wire bound again is not such a change and sends none of this.
- **`POST /api/v1/connections/disabled-tools` for a group project member.** A
  list that would turn on a tool it doesn't name in `turnOn`, or on a copy one
  the host can't take, is refused whole with 409
  `set_disabled_tools_enable_unavailable`, and nothing changes. A change the group project's computer doesn't take is 409
  `set_disabled_tools_refused`, and one with no answer to go by is 409
  `set_disabled_tools_unconfirmed`; both give `disabledTools`, `keptOff` and
  the change's `operationId`, because tools it turned off may stay off. These
  409s are about the change, not the caller's authorization (401/403). A
  change still waiting for that computer is 200 with `waitingForHost` and its
  `operationId`: it is pending, and `disabledTools` is what is off until the
  answer. A 200 also carries `unconfirmed` while a change to that member was
  sent and has no answer, with that change's `operationId` unless this request
  has its own. Both marks come from the saved queue, so a restart keeps them.
  The change's id is in a reply whenever the change was saved to send, even if
  the member's connection is gone by then; a request refused before that has
  none. Read the answer by its code and body, never by the status alone. A
  lost or unreadable answer, or a code a client doesn't know, is unknown: don't
  send the change again for it. A refusal's text from the other computer is
  tidied for display and shown on one bounded line.
- **`set_group_project_default_tools`** answers `{project, defaults, members?}`:
  the change's outcome is `project.writeOutcome`. On a copy with a default
  change still waiting, `defaults.pending` is set and `defaults.disabledTools`
  includes what that change turns off; neither is final.

Restores are silent, as for every binding source. Changes after startup bind
and unbind through `claimSourceBinding`/`releaseSourceBinding`, so a new
member's join is posted on the board. Canvas cleanup (closing a card or a
canvas) keeps a member's binding, since the record holds it.

**Canvas gestures.** Drawing a wire to a managed group project adds the member
(or removes its exclusion). Deleting the wire excludes the agent, or drops a
helper or quick agent. A stored wire the canvas binds again on load
(`MCP_BIND_RESTORE`) never adds a member. The canvas wire source no longer
lists group-project wires for a managed group project.

**Orchestrator tools.** `create_group_project`, `add_to_group_project` and
`remove_from_group_project` change the record for a managed group project;
nothing about the membership goes in the orchestrator connection store. A
helper an orchestrator added stays a member if it is reparented or released,
until it is disposed or removed.

**Reading it.** `describeMembership` (IPC `GROUP_PROJECT.LIST_MEMBERS`) returns
members, exclusions and the offer; `MEMBERSHIP_CHANGED` is emitted with the
group project id. The host's `resolveMembers` uses the same resolution. The
Connections card lists a membership as "Group project member". A deleted group
project's bindings are released when the host reports the delete.

## Post notices and direct messages (#3698)

Members receive notices for subscribed channels, @mentions and lead coverage.
By default members subscribe to `general`, `control` and their inbox. Use
`subscribe_topic` for work channels. Read the channel named in a notice with
`read_topic` and `since`; never repeatedly check boards for new work. The sender
is excluded by address, and system posts do not produce notices.

- **Ordinary notices.** Posts are combined over 15 seconds. At most six notices
  per member per ten minutes are sent; excess posts wait for a trailing notice.
  Busy chat members receive notices after their current turn. A terminal agent's
  turn cannot be seen, so it receives the notice as it comes.
- **Urgent posts.** `post_bulletin` accepts `urgent: true` for rare posts that
  cannot wait. These skip batching and the notice rate limit and arrive next in
  line after the recipient's current turn, without interrupting it. They remain
  on the board. Urgency does not bypass wake permissions or wake rate limits.
- **Direct wake.** An inbox post or @mention resumes a sleeping durable member's
  last session with the post as the next message, if it has a resumable session,
  subject to the group's `wake` permission, on by default. A person can turn it
  off; posts are held. Wakes are limited to three per recipient per ten minutes,
  persisted across restarts; extra posts are held, not dropped. Ordinary `general`,
  `control` and work-channel posts do not wake sleeping members.
- **Durable unread.** Unread work is derived from board message numbers, so a
  restart does not lose it. A notice is not evidence of reading or completion.
  Membership and permissions are checked at delivery time.
- **Network.** Members on linked computers wake through their host. Remote-origin
  wakes require the receiving computer's Allow for `group_project.lead` for the
  sender, plus the group's wake grant; Ask first or Off holds the post. A queued
  post means its host is offline; report it as pending until accepted, rather than retrying blindly.
- **Migration.** Existing groups move to notices automatically on the host;
  the saved delivery grant is preserved.
- **Safe text.** Only the fixed first line is marked as from Clubhouse in
  chat. Channel, sender and group project names are flattened to one line,
  capped and quoted, and `post_bulletin` only takes channel names of
  lowercase letters, digits, `.`, `-` and `_` (up to 64).
- **Telemetry.** `clubhouse.group.notices`, by `clubhouse.notice.result`:
  `sent`, `coalesced` (messages folded into a notice beyond the first),
  `held_asleep` and `rate_limited`.

### Finding and addressing members

`list_members` returns `name`, `address`, `computer`, `inbox`, `status`, optional
`lastSeen`, and `roles` for each member. Status is `awake`, `busy`, `asleep` or
`unknown`; roles is an array containing `lead` and/or `admin`. Remote status is
what the host last saw. Check membership before assigning work. The address is
the identity, and `inbox` is the exact resolved channel including any suffix;
do not construct an inbox from a display name.

Mentions accept case-insensitive `@name` and qualified `@name@computer`. A plain
name matching multiple members notifies all matches, and `post_bulletin` warns
the sender to qualify it. When names collide, sender labels and member labels
include the computer, for example `Alex (Mac mini)`; unique labels stay unchanged.
Use inbox posts for one recipient and @mentions for people who must see a post
in another channel.

### Deprecated plugin compatibility

The plugin API methods `annex.gpShoulderTap` and `annex.gpSetPolling`, and their
Annex REST adapters, remain only for compatibility. The first creates a board
post in the target member's inbox, or in `general` when no target is named. The
second is a no-op that reports notices mode without changing configuration.
New integrations use board posts; these adapters do not restore retired MCP
controls.

## The group project as a principal (#3360)

`src/main/services/group-project-roles.ts`.

- **Lead and admin are grants** on one group project, `{ kind: 'group_project', id }`.
  - `group_project.lead`: `wake_agent`, `sleep_agent`, `clear_agent`, `compact_agent`, `delete_messages`, `clear_topic` and board curation controls.
  - `group_project.admin`: `set_project_info`, and through the app the record, members, the group project's own grants and its Actions.

  No agent holds either by default, the creator included. They're kept in `agent-grants.json` with every other grant, so the Clubhouse permissions page lists them ("Group project <id>"). The Dispatcher may administer any group project, asking first.
- **Checked at call time** like every grant. Each group-project tool declares its actions: the lead tools declare `group_project.lead` on the bound group project, beside their `agent.*` action on its members. A member without the grant gets the typed refusal `no_grant` naming `group_project.lead`, including when it calls a tool by name. The `admins` role no longer gates any tool, and joining no longer makes the first member lead.
- **Its own grants** are what it does by itself, kept in its record's `metadata.grants`:
  - `deliver`: post notices to members (#3362). On by default.
  - `wake`: an inbox post or @mention resumes a sleeping member. On by default; a person can turn it off.
  - `actions`: run the group project's Actions. On by default. Message steps also need `deliver`; wake steps need `wake`.

  With `wake` off, direct posts remain on the board but do not wake sleeping members.
- **Migration.** At startup, each agent in a group project's old `admins` list gets lead and admin (Allow) on it, once: `metadata.rolesMigratedAt` marks it done, so a later change isn't undone.
- **Delete.** A deleted group project's role grants are removed.
- **UI.**
  - `GroupProjectRolesSection` (for the directory) sets each member's lead and admin (Allow, Ask first, Off) and the group project's own grants.
  - The canvas card's star sets lead.
  - IPC: `GROUP_PROJECT.GET_ROLES`, `SET_ROLE`, `SET_OWN_GRANT`.

## Group project Actions (#3361)

A person or an agent with the group's Admin grant can create Actions owned by the group. They run on its authoritative host under its own grants and survive removal of their creator. Settings > Actions and the group project directory list them; peers see read-only summaries labeled with the host computer. Scheduled and one-time Actions use the normal Actions catch-up rules. Board triggers can watch a topic, membership changes, or a quiet board, with the usual coalescing rules. Deleting the group project includes its Actions in the impact preview and removes them during the recoverable delete cascade (#3364).

## Network group projects (#3363)

A group project with network reach is held by its host and copied to every
other computer in the Annex Network (members, never phones). Requests go over
the pinned mTLS connection, between network computers only
(`src/shared/group-project-network.ts`, routes on the main TLS port):

- `POST /api/v1/network/group-projects/sync`: `{ v: 1, known: { id: seq } }`
  answers the network group projects the host holds that changed since `known`.
  Each answer has the record, membership, the board's messages after that
  sequence number, and every id it still holds (so a copy drops what the host
  removed). It also lists unchanged ids and the host's tombstones. A computer
  speaks only for group projects it hosts.
- `POST /api/v1/network/group-projects/write`: up to 100 queued writes, applied
  or refused by the host in order (post, delete message or topic, topic
  protection, record fields, a membership patch, channel and inbox seeding).
- `POST /api/v1/network/group-projects/changed`: the host's notice that some of
  its network group projects changed, one per burst. The other computer then
  catches up.

**Copies.** On a non-host computer the copy is an ordinary record whose
`host.machine` is the host's fingerprint, with its board, membership and
`host.json` sequence number, so every read works unchanged. `hostName` names the
host by device name, never by fingerprint. `network` gives `role`, `state`
(`online`, `cached` while the host is away, `host-removed`), `waitingWrites`,
`syncedAt` and `refusals`. A copy catches up when the computers connect and on
every change notice, from the last sequence number it saw. A copy that finds
messages missing asks for everything next time.

**Writes.** A write on a copy goes to the host: at once when it is connected and
nothing waits before it, otherwise into `group-projects/network-outbox.json`.
That queue holds 200 writes per group project and 1,000 in all. A queued post
answers `pending: { waitingFor: <host> }`, and `post_bulletin` reports it as
queued. On reconnect the queue is sent in order. A write the host refuses, or
one that waited more than a day, is kept in `network-refusals.json` for the
directory, and the agent that made it is told. A write refused while the host is
online is refused to the caller at once. Membership changes on a copy go as a
patch (entries added and removed, fields set) that the host applies to its own
current record. Only the host deletes, clears, changes retention or changes
scope (`not_host`, "Only <host> can …").

**Outcomes (#3550).** Every forwarded change that has a place on the group
project's page (post, details, membership, message and topic cleanup) has one of
three outcomes: `applied`, `queued { waitingFor, since }` or `refused { reason }`.
A `GroupProjectOperation` carries it under the write's own id, the one the host
recognizes a replay by and a refusal is kept under: no other id is made and
nothing is sent again under a new one. Queued ones are read from the outbox;
answered ones (applied or refused, at once or on reconnect, expiry, a deleted
group project or a removed host) go into `network-operations.json`, written
atomically, at most 200 and no older than an hour, first answer kept, so a
replay of a write the host already answered settles nothing twice. A file that
can't be read, or an entry that isn't well formed, leaves the status unknown and
never reads as applied. `group-project:get-operations` is the bounded read (up
to 50 waiting and 20 answered, with a count of the rest), and
`group-project:operations-changed` tells windows to read again. The Members,
Details and Board sections show each as "Waiting for <host> since …",
"Applied" or "Refused: <reason>". Details never says it saved a change that only
waits. Clearing a group project's refusals clears its refused statuses too. The
refusal list itself is unchanged, and there is no way to cancel a queued write.
A change refused because the copy's host left the network (`read_only`) or
because the queue was full (`queue_full`) gets an id and a refused status but is
never sent or put in the outbox, so it has nothing to replay. A write the host
applied except for part that couldn't be attributed to a computer's agent is
applied; the unattributed part is only in the refusal list. Refusals are
recorded before a write leaves the outbox and once per id, so a crash between
the two refuses it again without a second entry.

**Who may write.** The host decides, and fails closed. An agent's write carries
the agent (its author), and the host checks it as `<agent>@<sending computer>`.
The agent must be a member, and anything beyond posting (lead: deleting
messages and channels, protection; admin: record fields, membership) needs
#3360's grants: the registered gate (`group-project-remote-grants.ts`) asks
`decideGrant` for `<agent>@<computer>` on that group project, and only Allow
passes. Ask first refuses, since no person sees a remote write on the host.
Without a gate registered, only posting is allowed. The person, on any of their computers,
may write: their computers already control each other. A computer's own
housekeeping (channel seeding, its agents' inboxes, its agents' membership
entries and per-member settings, its agents' join and leave notes) covers only
its own agents. A patch naming anyone else's entries has those parts dropped.
Patch fields are whitelisted.

**Exactly once.** Writes from one computer are applied in order, and each
answer is saved (`network-applied.json`, 2,000 or seven days). A write sent
again because its response was lost gets the same answer. A remote post's
message id is derived from the write's, so even after a crash between posting
and saving the answer, the replay finds the post rather than making a second.

**Order and races.** On a copy, the outbox is changed under one lock, so writes
made at once all stay queued. Sending to one host and flushing its queue happen
one at a time, in the order the writes were made. Catch-up from one host runs
one at a time whoever asks. A copy dropped because its host deleted it is
recorded first (`replica-tombstones.json`, by host), so a late answer can't bring
it back. One dropped as no longer shared comes back only from a newer sequence
number. An answer older than the copy is ignored.

**Canvas.** When a copy goes, so do its saved Canvas cards, wires and
connection guidance (`purgeGroupProjectViews`, the delete cascade's tolerant
cleanup, #3425).

**Notices (#3362).** Each computer tells its own agents. When a catch-up brings
new posts, the copy announces each one, and the notice service delivers to this
computer's members (`localAgentId`). A first copy's history isn't announced.

**Addresses.** On a copy a bare id is the host's agent. An agent here is
`id@<this machine>` (`addressOf`, `localAgentId`). The membership policy (#3357)
binds only this machine's agents on a copy, and never auto-joins, adopts or
tidies there.

**Project scope over the network.** Project links (#3066) were kept by the
renderer when this was built (they are now shared by main, #3479). A copy of a project-scoped
network group project carries its host project's repository key
(`scopeProjectKey`), the key link suggestions use.

**Leaving.** When a computer leaves the network, the group projects it hosted
become read-only copies here ("<host> left your network"), and writes waiting
for it are refused. Its agents' explicit entries leave the network group
projects this computer hosts. When the host deletes a group project, or stops
sharing it (narrowing to this computer), each copy goes at its next catch-up,
using the tombstone (#3364).

**Read state** stays per computer. Copies keep the host's message timestamps,
so the same read markers give the same unread counts on both computers (#1559).

## Group workspace

One group project opens in a workspace with sections Board (the default),
Members, Permissions, Actions, Delivery, Canvases and Details. A route names the
group by its id and may name a section (`groupProjectRoute.ts`); a missing or
unknown section means Board. The workspace needs no canvas. The Board is one
component (`features/group-projects/board/GroupProjectBoard.tsx`) that the
canvas card's expanded view also renders, so topics and unread counts, posting,
urgent posts, message and topic deletion, clear-all, topic
protection, and retention with its trim review are the same in
both places. Default tool switches and each member's tools and instructions are
under Permissions. Details holds name, description and instructions with an
explicit Save, the scope review (#3431) and Delete with its impact, token and
cascade. Owned Actions are made and edited in place on the host with
`ActionCard` and `ActionForm`; a copy shows the host's read-only summaries. On a
copy, scope change, delete, clear-all and retention are disabled with a plain
reason, and a remote Ask first request is still refused. The header names where
the person came from and Back returns there (`groupWorkspaceSource.ts`).

Post notifications show the saved delivery permission in the hub, board and
Canvas card: On or Off ("Tell members about new posts"). This is not a delivery
receipt for members on other computers. Existing groups move to notices on the
host automatically, preserving an Off grant. On a copy, saved state stays until
the host confirms a change; change history shows waiting, applied or refused
outcomes.

## Local directory

The **Group Projects** entry in the sidebar's app row (beside Canvas),
the command palette, a project's start page and Settings > Group Projects all
open the same hub (#3544). The hub is a searchable list sectioned by project and
app-wide, each row giving scope, reach and host in plain text. The start page's
Group projects link opens the hub as that project's view: groups verified to
cover the project, plus app-wide groups, with an All groups escape. A copy of
another computer's project group is listed there as "Coverage not verified on
this computer" until verified network coverage lands (#3549). A group's row opens
its workspace through one route, `{ groupId, section? }`, which defaults to the
Board (`features/group-projects/groupProjectRoute.ts`), and every opener goes
through `openGroupWorkspace` (`groupProjectsNav.ts`). Settings > Group Projects
renders the same hub and workspace, opening a group in place, with Open in main
view.

In the sidebar's app row, all three entries show their labels from 369px of
sidebar (a 352px row). Narrower, only the selected entry shows its label and the
others are icons, each with an aria-label and a tooltip (`APP_ROW_LABELS_MIN_SIDEBAR`
in `chrome/chromeStore.ts`). The Group Projects entry is a core entry, not a
plugin rail item, so it stays when Canvas is off and is never in More app views.

The hub lists group projects even when no canvas references them. Creation previews the
top-level durable agents that will auto-join, and defaults to app/local. Scope
changes preview leavers before applying. A canvas may reference an existing
group project, and removing a card does not change membership.

Membership permits board reads and posts. Lead and admin are independent,
per-group-project grants to an agent, each Allow, Ask first or Off. A new group
project grants neither role automatically. The group project's own `deliver`
and `wake` grants default to Allow. Inbox posts and @mentions can resume
sleeping members under the wake grant. The one-time migration gives each old
metadata admin
both agent grants; `rolesMigratedAt` prevents reapplying a person's later edits.

The host owns authoritative state. Network peers keep copies, synchronize by
sequence number and send writes to the host. While offline, eligible writes wait
in a bounded outbox and can later be applied or refused; the directory reports
waiting changes and refusals. A host that leaves the network leaves a read-only
copy. Only the host can rescope or delete. A tombstone removes a peer's copy on
catch-up and refuses queued writes.

## Deletion and recovery

Deletion first inventories the impact and requires confirmation. The host writes
a durable deleting tombstone before idempotent cleanup removes canvas
references, bindings and connection guidance. The host then completes removal
of the record and board. Pending tombstones resume cleanup on startup. Canvas
writes are filtered against tombstones so a late save cannot restore a deleted
card. The owned-Action and network cleanup paths extend this cascade.

## Upgrade notes

Legacy scope inference preserves existing membership and only publishes a scope
when the source inventory is complete. Existing bindings are adopted into the
membership record. A one-time offer lets a person add all eligible top-level
durable agents; existing members are not silently evicted. Project-scoped
records preserve previously bound members during the scope migration. Legacy
admin metadata becomes lead and admin grants once. Existing groups move to
notices automatically; the saved delivery permission is preserved.

## Further implementation map

- `src/main/services/group-project-roles.ts`: lead and admin grants and migration.
- `src/main/services/group-project-delete-service.ts`: confirmation, cleanup and recovery.
- `src/main/services/group-project-delete-inventory.ts`: deletion impact.
- `src/main/services/group-project-network.ts` and `src/shared/group-project-network.ts`: host and replica synchronization and protocol.
- `src/renderer/features/group-projects/GroupProjectsHub.tsx` and `GroupProjectsPane.tsx`: the hub, in the main pane and in Settings (`features/settings/GroupProjectsSettingsView.tsx` is a wrapper); `CreateGroupProjectForm.tsx` is creation.
- `src/renderer/features/group-projects/GroupProjectWorkspace.tsx`, `board/`, `GroupProjectDetailsSection.tsx`: the workspace, the shared board and Details.
- `e2e/group-project-membership.spec.ts`, `group-project-notices.spec.ts`,
  `group-project-delete.spec.ts` and `e2e/annex-v2/network-group-projects.spec.ts`:
  membership, notice, deletion and two-desktop coverage. Fake CLIs avoid paid prompts.
