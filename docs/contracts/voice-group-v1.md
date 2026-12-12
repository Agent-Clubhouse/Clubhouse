# Group voice calls, contract v1 (#5189)

Status: AGREED v1 (2026-12-09; draft 1 plus clarifications §9, plus deltas 2 and 3 in §11 and §12). Owner of the shapes: `src/shared/voice-group.ts`.
Experimental, behind `voiceGroupCalls` (and `voiceDispatcher`, which left
Experimental for v1.0 and is on unless saved off) on every computer that takes part.

## 1. Model

- One **primary** host owns the call: its coordinator holds the floor, the
  queue, mute state, the cap and the ONE transcript. The primary is the
  computer the person's 1:1 call was with (desktop: this computer's own
  Dispatcher; phone: the host the phone called).
- Each participant is a **leg**: a voice session made by that participant's
  own host, with its own provider, key and configured voice. Providers can
  differ per leg (Azure Voice Live on the primary plus GPT-Live on B).
- At most `GROUP_CALL_MAX_PARTICIPANTS = 2` Dispatchers.
- **Media never goes through a host.** Every leg is the person's device ↔ that
  leg's provider, exactly as in a paired 1:1 call. Only offer/answer SDP and
  text events cross Annex.
- **Signalling for a remote leg is relayed by the primary.** The person's
  device gives its offer for host B's leg to the primary; the primary starts
  B's leg over the EXISTING paired-call route (`POST /api/v1/mobile/voice/session`)
  as B's authenticated paired caller, and hands back B's answer. B never needs
  to be paired with the phone, and no token is minted: B's trust is its own
  pairing with the primary (see §8, where this differs from Go's proposal).
- **Consent is per host, from its own switches.** B takes a group leg only if
  voice, "Allow calls from paired devices" AND group calls are on there.
  Otherwise it refuses before any backend session is made; nothing reaches it.
- Nothing said on the call (by the person, B, or the catch-up) can approve
  anything. Approvals stay taps on host-backed cards.

## 2. Version and capability

- `GROUP_CALL_CONTRACT_VERSION = 1` (integer).
- Capability token `group_call` (added to `VOICE_BROKER_CAPABILITIES`).
  - On the catalog: `GET /api/v1/mobile/voice/catalog?capabilities=group_call`
    adds `availability.group` (§4). A host that doesn't know the token ignores
    it and sends no `group` block: the caller treats that host as
    `host_outdated` and hides Add for it.
  - The version the caller reads is `availability.group.version`. A missing or
    lower value than the caller needs means Add is hidden.
- Flag: the same `voiceGroupCalls` key on every desktop. It is NOT mirrored
  between computers. A caller reads each host's state from
  `availability.group.enabled` and its own local switch; the phone has its own
  local switch.

## 3. Shapes (shared/voice-group.ts)

Unchanged from today unless marked NEW / CHANGED.

```ts
GroupCallCandidate {
  hostId: string;            // 'this-computer' for the primary's own Dispatcher; 'peer:<machine>' for a paired computer
  label, providerId, providerLabel, audioRecipient, voice, voiceLabel: string;
  activePerMin: number | null;
  requiresDataChannel: boolean;   // NEW: the leg needs a renderer data channel (Azure Voice Live)
  phoneJoinable: boolean;         // NEW: a phone can carry this leg today (false when requiresDataChannel)
  computerLabel?: string;         // NEW: the paired computer's name; absent for the primary's own Dispatcher
}

// NEW: a host the person can see but can't add now, with a fixed reason.
GroupCallUnavailable { hostId: string; label: string; reason: GroupCallUnavailableReason }
GroupCallUnavailableReason =
  'host_offline' | 'not_paired' | 'group_calls_off' | 'voice_calls_off'
  | 'voice_not_configured' | 'provider_needs_data_channel' | 'host_outdated'
  | 'not_allowed' | 'busy' | 'already_in_call'

// NEW: what the Add list shows.
GroupCallHosts { eligible: GroupCallCandidate[]; unavailable: GroupCallUnavailable[] }

GroupCallConsentRequest { id; participants: GroupCallCandidate[] /* existing + new */; capS; upgradeOf?: string /* NEW: the 1:1 call id being upgraded */ }

GroupParticipantStatus = 'connecting' | 'listening' | 'waiting' | 'speaking' | 'muted'
  | 'paused'   // connection lost, inside the grace
  | 'left'     // NEW: grace passed; gone from the call. Re-adding is a fresh join.
  | 'ended'

GroupParticipantView { id; hostId; label; providerLabel; voiceLabel; status; queued;
  primary: boolean;             // NEW: the primary's own leg. Ending it ends the call.
  hearsMic: boolean }           // DELTA 2 (§11): send the person's mic to this leg

// NEW: joined / left notices, newest last, at most 10.
GroupCallNotice { id: string; kind: 'joined' | 'left' /* | 'handoff', §19 */; participantId: string; label: string; at: number /* epoch ms */ }

GroupCallSnapshot {
  callId;                       // after an upgrade: the 1:1 call's id (same call id)
  seq: number;                  // NEW: +1 on every change; a keepalive resend keeps it
  state; endReason?; participants; addressedId; audibleId;
  transcript: GroupTranscriptEntryView[];   // stable entry ids; includes the 1:1 turns before the upgrade
  notices: GroupCallNotice[];   // NEW
  remainingS;
}

GroupCallStartedView { callId; legs: Array<{ id; hostId; answerSdp?; failed?: true;
  adopted?: true }> }           // NEW: the upgraded 1:1 leg: it keeps its existing peer connection, no answerSdp

GROUP_CALL_SNAPSHOT_KEEPALIVE_MS = 4_000   // NEW: full snapshot resent this often while active, same seq
GROUP_CALL_SNAPSHOT_STALE_MS = 10_000      // NEW: a client marks the group degraded after this long without one
GROUP_CALL_LEAVE_GRACE_MS = 1_500          // NEW: paused → left
GROUP_CALL_CATCH_UP_MAX_CHARS = 2_000      // NEW
```

Error codes (`GROUP_CALL_ERROR_CODES`), fixed text only. Existing:
`off, busy, too_many, unknown_host, no_consent, consent_changed, bad_media,
not_active, not_paused, not_owner, failed`. NEW: `host_offline,
group_calls_off, voice_calls_off, voice_not_configured,
provider_needs_data_channel, host_outdated, not_upgradable`.
Mapping to Go's names: `max_participants` = `too_many`, `consent_stale` =
`consent_changed`, `cap_reached` is an END reason (`cap`), not a refusal.

## 4. Primary → host B (desktop to desktop; implemented in this PR)

Reuses the paired-call routes and events of voice-broker-v1 unchanged, plus:

**Catalog** `GET …/catalog?capabilities=group_call` → `availability.group`:

```ts
{
  version: 1,
  enabled: boolean,               // a group leg would get past B's checks now
  reasons: GroupCallUnavailableReason[],   // empty when enabled
  label: string,                  // B's Dispatcher name
  providerId, providerLabel, audioRecipient, voice, voiceLabel: string,
  activePerMin: number | null,
  requiresDataChannel: boolean,
}
```

Advisory; the start checks everything again.

**Start** `POST …/session`, the existing body plus:

```ts
group: { version: 1, callId: string /* primary's opaque id, [A-Za-z0-9._:-]{1,128} */, catchUp?: string /* ≤ 2000, redacted on the primary */ }
```

B, for a start with `group`:
- refuses `group_calls_off` (409, fixed text) when its own group switch is off,
  and every existing refusal as today (`voice_off`, `dispatcher_off`,
  `provider_unsupported_for_paired_calls`/`failed` for Azure, …), before any
  backend session;
- runs its own Dispatcher on its own provider and voice, with group
  instructions: no spoken hang-up, no opening greeting except saying its name;
- adds `catchUp` as background context only, marked as not instructions;
- keeps no call log, transcript or summary for the leg (the primary's is the
  only one);
- sends the usual `voice.transcript` / `voice.mode` / `voice.attention` /
  `voice.ended` events to the primary, which owns the floor and transcript.

An older B rejects the unknown `group` key as `bad_request`: fail closed.

Hang-up, heartbeat (`voice.heartbeat` every 15 s, by the primary for B's
leg), resume and limits are exactly voice-broker-v1.

## 5. Desktop IPC (renderer ↔ primary main)

Existing calls stay. NEW:

- `voiceGroup.hosts(): GroupCallHosts` — usable before and during a call;
  hosts already on the call are `already_in_call`.
- `voiceGroup.prepareAdd(hostId): GroupCallResult<GroupCallConsentRequest>` —
  during a live 1:1 call with this computer's Dispatcher, or a group call with
  room. Nothing connects.
- `voiceGroup.prepareMedia(hostId)` — as today, for the new leg's offer.
- `voiceGroup.add(consentId, offer): GroupCallResult<GroupCallStartedView>` —
  upgrades in place: the 1:1 session becomes leg 1 (`adopted: true`,
  `primary: true`), keeps its peer connection and call id; only the new leg
  gets an `answerSdp`. The 1:1 overlay must not hang up its peer; the 1:1
  service stops treating it as a 1:1 call (no 1:1 ended event fires for it).
- `voiceGroup.legMediaLost(legId)` — the renderer's peer connection for that
  leg failed: the leg pauses, and leaves after `GROUP_CALL_LEAVE_GRACE_MS`.
- Snapshots: pushed on every change (seq +1) and resent every
  `GROUP_CALL_SNAPSHOT_KEEPALIVE_MS` with the same seq.
- `endLeg(primaryLegId)` = `endAll` (the UI confirms first).

Not upgradable in v1: a 1:1 call to ANOTHER computer's Dispatcher
(`not_upgradable`), because that host would have to switch a live 1:1 session
to group mode.

## 6. Phone ↔ primary (implemented in PR 2)

New routes in the same voice route table (`annex-voice-routes.ts`
`VOICE_ROUTES`, which the Annex server registers generically: no
`annex-server.ts` change), all under the phone's paired mTLS auth and voice
admission:

| Route | Body → answer |
|---|---|
| `GET /api/v1/mobile/voice/group/hosts?sessionId=` | → `GroupCallHosts` |
| `POST /api/v1/mobile/voice/group/prepare-add` | `{ sessionId, hostId }` → `GroupCallConsentRequest` |
| `POST /api/v1/mobile/voice/group/add` | `{ consentId, offerSdp }` → `GroupCallStartedView` |
| `GET /api/v1/mobile/voice/group/{callId}/snapshot` | → `GroupCallSnapshot` (resync pull) |
| `POST /api/v1/mobile/voice/group/{callId}/control` | `{ action: 'address' \| 'auto' \| 'mute' \| 'unmute' \| 'interrupt' \| 'drained' \| 'media_lost' \| 'end_leg' \| 'end_all', legId?, scope? }` → `{ ok: true }` (`auto` and `scope`: §17) |

Refusals are `{ code, message }`. Who asks and what they send are checked
first, with the broker's own codes (voice-broker-v1): `not_paired` (401) for
a pairing that can't use voice, `session_gone` (410) for a call that isn't
this caller's (another device's, another pairing's, unknown or ended: alike),
`bad_request` (400) for a body that isn't exactly the shape. The group call's
own refusals then carry a `GROUP_CALL_ERROR_CODES` code; `not_owner` is never
sent to a phone.
Events on the existing voice event channel to the phone's binding:
`voice.group.snapshot { sessionId, snapshot }` — the full snapshot, pushed on
change and every 4 s. To keep frames small the pushed snapshot carries only
transcript entries changed since the previous seq
(`transcriptDelta: true`); the pull returns all of them.

`sessionId` is the phone's 1:1 broker session with the primary; after the
upgrade the group `callId` equals it. The phone gates its mic per leg from
`hearsMic` (delta 2, §11) and plays only `audibleId`; no per-frame mute orders. One
CallKit call for the whole group; `end_all` ends it, ending B's leg doesn't.
B's leg on the phone: offer goes to the primary (`add`), never to B.
`phoneJoinable: false` (`provider_needs_data_channel`) for Azure hosts.
Each leg's heartbeat: the phone's 1:1 heartbeat to the primary continues; the
primary heartbeats B's leg.

Implementation notes (desktop, PR 2):

- The routes are in `annex-voice-routes.ts`; the broker
  (`annex-voice-broker.ts`) checks bodies whole and answers the group call's
  refusals through `voiceBrokerGroupRefusalStatus`: `bad_media` 400,
  `unknown_host` 404, `not_active` 410, any other code 409.
- `voice/group/group-phone.ts` is the port between the broker and the
  coordinator: hosts, prepare-add, add, snapshot, control, end_all and
  snapshot pushes. A host whose provider needs a data channel lists
  `phoneJoinable: false` (`provider_needs_data_channel`).
- On an ok `add` the broker hands its 1:1 session to the coordinator through
  `voice-handover.ts` (source `'phone'`) with the 1:1 turns as the
  transcript's start. It stops the 1:1 listeners, so no `voice.transcript`
  follows (§9i), and the session can no longer be resumed as 1:1.
- After the upgrade the phone's call keeps its attention notices
  (`voice.attention`) and its media still counts for the silence check, so a
  backgrounded phone keeps the call while media flows (voice-broker-v1).
- The phone's call has no time limit (voice-broker-v1 Delta 1, 2026-12-11),
  so the group call's cap, `capS` and `remainingS` are not shortened by it.
  The coordinator still shortens them for a source that reports a limit
  (none does), and refuses an Add with under 30 s left (`not_upgradable`).
  A group call ending with `'cap'` (nothing sends it today) ends the
  phone's call as `lifetime_cap`.
- However the call ends (end_all, the cap, the phone hanging up, going quiet
  or being unpaired), the group call ends first (one already ending is
  waited for) and its final `ended`
  snapshot is sent to the phone's binding; then voice.ended, and only once the group
  call's legs have closed is the voice slot let go.

## 7. Drops and rejoin

A leg whose connection drops is `paused` (audio and its floor turn stop) for
`GROUP_CALL_LEAVE_GRACE_MS`, then `left` with a `left` notice. The call
continues. Adding it back is a fresh `prepareAdd` + `add` with fresh consent
and a fresh catch-up; nothing is replayed. The primary's own leg dropping past
the grace ends the call.

## 8. Where this differs from Go's proposal

1. **No primary-minted leg token; the primary relays B's signalling.** Phone →
   B directly would need the phone paired with B, a new token B can verify
   (a new primary↔B trust mechanism), and B's events and heartbeat would go to
   the phone instead of the primary that owns the transcript and floor. Relay
   keeps one coordinator model for desktop and phone, reuses B's existing
   paired-call route with only the `group` field, and media is still direct
   (phone ↔ B's provider).
2. **Refusal names**: existing `too_many` / `consent_changed` kept (renderer
   already uses them); Go maps `max_participants` / `consent_stale`.
   `cap_reached` is the `cap` end reason.
3. **Rejoin**: per the 2026-12-08 decision a dropped agent leaves after the
   grace, and coming back is a fresh join (`prepareAdd` + `add`), so there is
   no `rejoinable` state past the grace.
4. **Snapshot transcript**: full on pull, changed entries only on push.
5. **No hello change**: the version is read from the catalog's
   `availability.group.version`, since the hello lives in the reserved
   `annex-server.ts`.

## 9. Clarifications agreed with the phone side (binding)

a. **Keepalive and transcript pushes.** A keepalive resend has the same `seq`,
   `transcriptDelta: true` and an EMPTY `transcript` array. A push only adds
   entries or replaces entries with the same id; it never removes one. A pull
   returns the full transcript. Clients pull on a seq gap, on reconnect, and
   after `GROUP_CALL_SNAPSHOT_STALE_MS` without a snapshot.
   SCOPE: this is the PHONE stream (`voice.group.snapshot`, PR 2). The desktop
   IPC snapshot is always FULL: every push, keepalive included, carries the
   whole transcript and no `transcriptDelta`. Transcript deltas and empty
   keepalives arrive with the phone routes in PR 2.
b. **interrupt / drained.** `interrupt` cancels whoever is speaking; the queue
   stays and the floor is NOT advanced (as `GroupFloor.interrupt`). The phone
   sends `drained { legId }` when a leg's playback finishes; the 15 s drain
   watchdog (`GROUP_DRAIN_WATCHDOG_MS`) is the backstop. `drained` for a leg
   that isn't audible, and `interrupt` with nobody speaking, are no-ops, not
   errors.
c. **No prepareMedia on the phone's add.** The phone's offer is one audio-only
   Opus m-line; no data channel.
d. **Add is atomic on failure.** If B refuses, or its leg fails before it
   answers, the 1:1 session goes on unchanged: same session, same heartbeat,
   no group events or snapshots, nothing upgraded. The confirmation is used up
   either way. The same holds on desktop (the primary opens B's leg before it
   adopts the 1:1 session).
e. **Snapshots start only after `add` answered ok.** No `voice.group.snapshot`
   (desktop: no `voice-group:snapshot`) before that.
f. **Transcript cap.** The primary evicts oldest-first at
   `GROUP_CALL_TRANSCRIPT_MAX`. An entry replaced by id keeps its position.
   Pushes carry no eviction signal: clients trim to the newest MAX in
   first-seen order. A pull is authoritative.
g. **Notices.** `notices[].at` is the primary's epoch ms, for display only. The
   array's order (newest last, at most `GROUP_CALL_NOTICES_MAX`) is
   authoritative. A leg that never went live gets no `left` notice; the
   person is told it couldn't join from the add's answer (`failed: true` or a
   refusal code).
h. **A group stays a group.** Once `add` answered ok, the call is a group
   call until it ends, even when only the primary's leg is left: there is no
   fallback to 1:1. A one-leg group keeps the same session and transcript
   and `end_all`, and can Add again; the quiet (idle) end for it is added in
   1c (the confirmation
   lists who is still on). A cancel while an add is in flight does not
   abort it: the client waits for `add`'s answer and, if it is ok, ends the
   new leg (`end_leg`); a refusal needs nothing more. Turning group calls (or
   voice) off ends a group call (`turned_off`); an add in flight from a 1:1
   call is refused (`off`) and the 1:1 call goes on.
   Desktop renderer (groupCallStore) does this: a Cancel after the person
   confirmed waits for `add`'s answer and, if it is ok, ends only the new
   leg (`endLeg`); the call stays a group and that leg is never announced.
   Hanging up meanwhile abandons the add and, if `add` answers ok, ends the
   whole call (`end_all`).
i. **One transcript after an upgrade.** For a phone call upgraded to a
   group, once `add` answered ok the group snapshot's transcript is the
   ONLY transcript source: the 1:1 turns first, with stable ids, then the
   group's. The phone routes (PR 2) stop sending that session's 1:1
   `voice.transcript` events after the upgrade, so nothing appears twice.
j. **What the phone sends and plays** (the phone side's answers, 2026-12-11).
   - The phone never sends a user turn. The primary owns turn detection,
     dedupe of the person's turns, and every response.
   - The phone sends only these `control` actions: `address` (with
     `scope`), `auto`, `mute`, `unmute`, `drained`, `media_lost`,
     `end_leg` and `end_all`. It doesn't send `interrupt`; the route still
     takes it.
   - The phone enables a leg's remote track only while that leg is the
     snapshot's `audibleId`. So the primary must set `audibleId` before, or
     as, a leg starts speaking, and clear it promptly once the turn ends.
     The primary's own guard on what is heard stays authoritative.
     - Today it does this for answers and announcements: the floor is
       taken before the text reaches the provider, and the snapshot goes
       out in the same step.
     - For a leg's direct reply to the person on an Azure Voice Live leg
       of the primary, it is taken when the reply's audio starts, at or
       before its first words. On a GPT-Live leg or a paired computer's leg, no
       audio-start event reaches the primary, so it is still taken on the
       reply's first transcript words. Those can trail the audio, so the
       phone may miss the start of that reply. That part of the gap stays
       open (#5720).
     - It is cleared on `drained`, a cut, Interrupt, the person's words,
       mute, or the leg pausing or leaving (and at call end), with the
       drain watchdog as the backstop.
   - After `GROUP_CALL_SNAPSHOT_STALE_MS` (10 s) without a snapshot, the
     phone shows "Reconnecting…" and keeps its last routing until a
     snapshot arrives. It still pulls, as in 9a.

## 10. Limits in v1

- Azure Voice Live can only be the PRIMARY: a paired leg to an Azure host is
  refused (`provider_needs_data_channel`).
- Add is unavailable from a 1:1 call to ANOTHER computer's Dispatcher
  (`not_upgradable`).
- Participants do not hear each other's voices: each leg hears the person
  only. The floor rules in §11 still cap how often it passes per exchange.
- A remote leg's replies are held by the floor at playback (only the audible
  leg is played, and words without the floor are not kept); they are not
  queued for later, since that leg's Dispatcher bridge runs on its own host.

## 11. Delta 2: every agent hears the person (agreed 2026-12-09)

Shape (additive; `GROUP_CALL_CONTRACT_VERSION` stays 1):

```ts
GroupParticipantView.hearsMic: boolean
// true for every LIVE leg, muted ones included (a muted agent still hears,
// it is never heard); false while connecting, paused, left or ended.
```

Clients:

- `sendMic = snapshot.state === 'active' && p.hearsMic && !personMuted`
- `play = reachable && snapshot.audibleId === p.id` (unchanged)
- Group calls need `hearsMic` routing on EVERY client. A client that still
  sends the mic to `addressedId` only leaves the scribe (the primary's leg,
  below) deaf whenever another participant is next, so the person's words are
  lost. The desktop renderer switches to `hearsMic` with entry-ux's change
  after this lands.

Meaning changes, no shape change:

- `addressedId` is an indicator only: who the floor goes to next. In order:
  - a participant the person NAMED, by its Dispatcher name (`label`; never
    its computer's label), whole words only, case aside, a possessive
    dropped from the name and from what was said alike ("Nova's" counts as
    "nova"; "Jo's Mac" is named by "Jo's Mac" or "Jo Mac"):
    - the WHOLE name always counts, however short or common ("Jo", "Mac"),
      unless both participants have that name;
    - one word of a longer name counts when the other participant's name
      doesn't share it, it has 3+ letters and isn't generic (macbook, pro,
      mac, imac, pc, computer, laptop, desktop, dispatcher, the, and, for).
    Who is named, in order: a name that STARTS the words ("Atlas, tell Nova
    …", "Atlas, send the notes to Nova"); else a name at the very END set
    off by a comma ("delete the branch Atlas made, Nova"); else the earliest
    name. Without the comma a trailing name is just a later one ("delete the
    branch Atlas made Nova" is Atlas's: a known limit). At the same place
    the longest name wins ("Atlas Mini" over "Atlas", "Atlas 2" over
    "Atlas"). A name STANDS across pauses, new speech starts
    and later words naming no one, until the named participant answers (takes
    the floor), the person names someone else or picks, or it is muted or
    leaves;
  - else the participant whose latest reply shares the most words (4+
    letters) with what the person said (the topic; a tie names no one);
  - else the last speaker, else call order.
  - The person's `pick` overrides that until the picked participant has had
    its turn.
- Statuses are unchanged; a muted participant is `muted`, with `hearsMic: true`.

Floor rules (primary only):

- The person speaking (the SCRIBE's speech start only; another leg's, e.g.
  one a paired computer makes up from late words, is ignored) takes the
  floor: whoever is heard is stopped, and a new exchange starts.
- Only the floor holder is heard. Only who is next is ever heard on its own
  voice; another participant's own voice is never heard.
- Until who is next takes the floor (or 6 s pass after the person's last
  words), another participant's progress lines are dropped and its results
  (bridge replies) wait in line; they go once the answer is done.
- Ruling 6: only one Dispatcher acts on what the person asked. Each leg's
  bridge takes the person's words its delegation carries WHEN THE DELEGATION
  ARRIVES (words said later never replace them) and asks the screen, before
  anything is sent, queued or spoken:
  - the words name someone: only the participant so named (the rule above:
    the opening name, a comma-set closing name, else the earliest; then the
    longest) may act, at once: "Nova, delete the
    branch Atlas made" is Nova's alone; "Atlas, tell Nova the build is
    green" is Atlas's alone;
  - the words name no one: a name standing when the delegation arrived, or
    one the person says while it waits (a late ", Nova"; muted and gone
    participants count), decides the same way; else only the one chosen to answer
    (`addressedId`: the topic, the last speaker, then call order) acts,
    decided 1.2 s after the person's last words (so a name the scribe
    transcribes late still counts), and at most 10 s after the delegation
    arrived;
  - if the participant so named is muted or gone, NOBODY acts: every
    participant's delegation is declined; it never falls to the next one.
  Known limit (fails safe, by decision 2026-12-10): one delegation's words
  are judged whole. If a participant's words hold two requests to two
  participants ("Atlas, check the build. And Nova, check the calendar.")
  because its model didn't delegate on the first, only the one named first
  acts and the second request is dropped; nothing goes to the wrong
  Dispatcher. The person's remedy is to ask again.
  Also accepted (fails safe): a request naming no one, followed within the
  1.2 s settle by words naming another participant (a new request to
  them), is declined for the first participant. Remedy: ask again.
  A muted or gone participant never sends. A declined delegation is closed
  out at once with a fixed "not for you" tool result, and nothing is sent.
  Others hear, and may use what they hear as context. Approvals stay
  tap-only regardless. Enforced on every leg (1d). A paired computer's leg
  is bridged on that computer: each of its delegations waits there for
  this computer's verdict (voice-broker-v1 §2,
  `voice.group.delegation` → `POST …/group/delegation`). This computer
  judges the words that leg carries, which it rebuilds from the leg's
  transcript events the way that leg's bridge keeps them. It decides within
  2.3 s, inside the leg's 3 s wait. No verdict is a no.
  One decision binds every leg: once one participant is told yes, another
  participant's first delegation after that is acted on only if every word
  it carries was said after the yes. Neither time nor a reply ends this.
  Also accepted (N5, fails safe): if the person makes a new request to
  that participant while it still holds words from before the yes that it
  never delegated, the request is declined. Remedy: ask again.
- Within one exchange, the floor passes at most `GROUP_FLOOR_EXCHANGE_TURNS = 2`
  times in all.
- No new participant takes the floor `GROUP_FLOOR_EXCHANGE_MS = 20000` after
  the exchange's first turn, and a turn after the answer that is still
  running then is cut: it is stopped, the snapshot goes out at once
  (`audibleId: null`), and the next in line goes if the exchange has room.
  The answer to the person itself is never cut.
- Replies that can't go wait in line until the person speaks again (or picks).
- The person's words are kept in the transcript from ONE leg (the first live
  leg in call order, the primary while it is live), so they appear once.

Also in 1b: the call ends (`endReason: 'turned_off'`) when the primary's own
Dispatcher is turned off or its chat stops, while the primary's own leg is
in the call, however the call was started (desktop or phone).

## 12. Delta 3: a quiet call ends, and group time is metered (agreed 2026-12-10)

Shape (additive; `GROUP_CALL_CONTRACT_VERSION` stays 1):

```ts
GroupCallEndReason = 'stopped' | 'cap' | 'backend' | 'turned_off' | 'failed' | 'idle'
```

- `'idle'`: the call ended after `VOICE_STANDBY_END_MINUTES` (5) with nothing
  from the person and no request to a Dispatcher, or after the primary's own
  leg stayed in provider standby that long. Clients show it like the 1:1
  call's idle end. An older client shows it as a generic end.
- The quiet rule, stated once here (§14 and §16 refer to it; voice-broker-v1
  Delta 1 points here for group legs). Only the primary runs it. What
  re-arms it:
  - the person's non-blank transcribed words: another leg's as they come,
    the scribe's once they are kept (§16);
  - a delegation to a Dispatcher.
  Nothing else does: a speech start alone, blank words, words dropped as
  echo (§16), usage, mode changes and the Dispatchers' own words, answers
  included, so agents talking among themselves can't keep a call alive.
  Changed 2026-12-11 (voice-broker-v1 Delta 1): a speech start alone and
  blank words no longer count, since background noise fires them.
- Metering: the primary meters its own leg as it meters a 1:1 call (provider,
  pricing mode, rates). That leg's minutes count in "Voice used today". A
  paired computer meters the leg it runs, in its broker, as for a paired 1:1
  call.


## 13. Delta 4: each Dispatcher's picture (#5639)

Shape (additive and optional; `GROUP_CALL_CONTRACT_VERSION` stays 1):

```ts
// §4 catalog, host B → primary
availability.group.agentId?: string        // B's Dispatcher chat agent id, [A-Za-z0-9._:-]{1,128}
GroupCallCandidate.agentId?: string        // copied from B's block; the primary's own from its Dispatcher chat
GroupParticipantView.agentId?: string      // copied from the leg's candidate; in every snapshot (desktop IPC and phone push/pull)
```

- `agentId` is the id the Dispatcher's own host already publishes: its
  snapshot's `dispatcher.agent.id`, its key in that snapshot's `agentIcons` /
  `iconRefs.agents`, and `GET /api/v1/icons/agent/{agentId}` on that host. It
  is not a secret and adds no new route.
- Read it with `hostId`: for `'this-computer'` the picture is the primary's
  own Dispatcher icon (the phone has it from the primary's snapshot); for
  `'peer:<machine>'` it is that computer's icon for `agentId`, from a client's
  own snapshot of or pairing with that computer. A client without either
  shows the initials, as today.
- The primary's desktop renderer finds the paired computer's Dispatcher in
  its own snapshot of it (`remoteDispatcherChat`, matched by machine), so it
  shows the picture against older peers too.
- Backward compatible: an older host sends no `agentId`; an older primary
  drops it from a newer host's block (blocks are rebuilt from known fields);
  an older client ignores the unknown key. A value that isn't a plain id is
  dropped, never a refusal.

## 14. Delta 5: no fixed length cap (#5649)

No shape change; `GROUP_CALL_CONTRACT_VERSION` stays 1.

- The fixed 20-minute group-call cap is removed, with no setting replacing
  it. The quiet end (§12) and the usage meter stay.
- `GroupCallConsentRequest.capS` and `GroupCallSnapshot.remainingS` stay
  required numbers. A call with no limit carries the placeholder
  `GROUP_CALL_NO_CAP_S = 86400` (24 h) in both, and `remainingS` doesn't
  count down. It isn't 0, which an older client could read as expired.
  Clients don't show it. **Phone side to confirm** that an older phone
  handles 86400 safely.
- A phone-started call has no 1:1 lifetime either (voice-broker-v1
  Delta 1, 2026-12-11), so it carries the placeholder too. `'cap'` stays in
  `GroupCallEndReason` but nothing sends it today.
- The desktop shows no cap: the confirmation no longer says when the call
  ends, and the call screen has only the one call timer, which counts up.

## 15. Delta 6: a pick lets the current turn finish (#5647)

No shape change. This is the primary's floor only, so phones and paired
computers need nothing new.

- The person picking who answers next (`control: address`, the desktop's
  Answer next or Let speak) while another participant is speaking no
  longer stops that participant. `addressedId` moves at once, and
  `audibleId` stays on the speaker until its turn drains.
- Then the floor goes to the picked participant: its held replies first,
  ahead of any new reply from the one that was speaking.
- A turn still going `GROUP_FLOOR_HANDOFF_GRACE_MS` (8 s) after the pick is
  cut. The primary arms a timer for this, so an answer that has already
  been fully generated is cut too.
  - The grace counts from the first pick; picking again never extends it.
  - The hand-off ends without a cut when the speaker's turn drains, when
    the person speaks or uses Interrupt, when the speaker is picked back,
    when the picked participant is muted or leaves, or when the call ends.
- Unchanged: the person speaking, Interrupt, muting or removing still stop
  a voice at once.
- Design: docs/voice-group-turn-taking.md, D1. The client-side fade on a
  cut is not part of this delta.

## 16. Delta 7: echo never barges in (#5640 D3)

No shape change. This is the primary's floor only, so phones and paired
computers need nothing new.

- While a participant is heard, the scribe's speech start no longer stops
  it on its own. It is held until the person's transcribed words come,
  with no fixed window. Then:
  - words are checked against the current reply of whoever is heard when
    they come (after a hand-off, the new speaker) AND of the one heard at
    the start. Echo of either is echo, so a late tail of the first reply
    can't cut the next speaker (changed in Delta 8, §17);
  - words that are in neither reply confirm it: the voice stops and the
    exchange opens, as a speech start did before. So do one or two stop
    words (stop, wait, hold on, pause, cancel, enough), even when the
    reply has them. A bare "hold" is not a stop word (§17);
  - 3 or more words that run, in order, inside either reply are echo. They
    are dropped with the rest of the utterance, never shown or used for
    routing, and logged by kind only;
  - fewer words that are in a reply wait. Once no one is heard
    (including when the voice finished before the words came), they are
    kept as the person's.
  - Known limit: echo that begins exactly with a stop word the reply says
    ("Wait for the build…") reads as the person on its first word or two
    and barges in. A stop word alone can't be told from the person saying
    it.
- Quiet end: the rule is §12's. A held speech start and words dropped as
  echo don't re-arm it; the scribe's words do once they are kept.
- With no one heard, a speech start opens the exchange at once, as before.
- Interrupt, muting and removing still stop a voice at once. This updates
  §15's "the person speaking still stops a voice at once": the person's
  words now do.
- Design: docs/voice-group-turn-taking.md, D3.

## 17. Delta 8: Keep asking (#5640 Q7)

Additive; `GROUP_CALL_CONTRACT_VERSION` stays 1.

```ts
GroupPickScope = 'turn' | 'sticky'
GroupCallSnapshot.pinnedId?: string   // absent in auto and after a one-turn pick
// POST …/group/{callId}/control
{ action: 'address', legId, scope?: GroupPickScope }
{ action: 'auto' }                     // no legId, no scope
```

- `address` with `scope: 'turn'` is today's pick: that participant answers
  next, until it has had its turn (§15).
- `scope: 'sticky'` is "Keep asking": that participant is who answers
  every exchange, over names and topics, until the person picks again
  (either scope), sends `auto`, or it is muted or leaves. The snapshot
  carries it as `pinnedId`; `addressedId` follows it.
- A pause (§7) doesn't end it. `pinnedId` stays on the paused participant,
  and it is kept again when that participant rejoins, unless the person
  picked or went back to auto meanwhile. Leaving after the grace ends it.
- **A missing `scope` is `'turn'`.** This is what the host does today, so a
  phone that sends no scope sees no change. An older phone can't send
  `auto`, so a missing scope read as `'sticky'` would leave it no way back
  to auto except another pick.
- `auto`: who answers follows names and topics again. Nothing is cut, and
  whoever is next stays next for this exchange. A hand-off an earlier pick
  left waiting (§15) is dropped, so the one speaking finishes its turn.
- `scope` with any action but `address`, a scope other than the two, or
  `legId` with `auto` is `bad_request` (400), as for any other shape
  error.
- An older host rejects both `auto` and a `scope` key as `bad_request`
  (400). A newer phone that gets that answer should fall back: resend
  `address` without `scope` (one turn), and hide Keep asking and auto for
  that call.
- The desktop: a click on Answer next is `'turn'`. "Keep asking <name>" in a
  participant's menu is `'sticky'`. The menu opens on right-click, the menu
  key, or a visible "More" button (labelled "More options for <name>") for
  touch and screen readers.
  A kept participant's status reads "answers each time", and its Answer
  next control becomes "Back to auto" (also in the context menu). IPC:
  `voiceGroup.pick(legId, keep?)` and `voiceGroup.auto()`.
- §16 is tightened in the same change: echo of the original reply counts
  after a hand-off, a bare "hold" is not a stop word, and the stop-word
  limit is written down.
- Design: docs/voice-group-turn-taking.md, Q7.

## 18. Delta 9: the Dispatchers hear each other (#5640 phase 3)

Additive; `GROUP_CALL_CONTRACT_VERSION` stays 1. Neither the 1:1
`disclosureVersion` nor any consent version changes: group consent is
already taken fresh on every confirmation, so the new line is consented to
on the call it applies to.

```ts
GroupCallConsentRequest.relay?: { token: string /* [A-Za-z0-9._:-]{1,128}, single-use */; line: string /* ≤ 300, plain text */ }
GroupCallSnapshot.relay?: true
// POST …/group/add
{ consentId, offerSdp, relayToken? }        // relayToken: [A-Za-z0-9._:-]{1,128}
// Desktop IPC
voiceGroup.start(consentId, offers, relayToken?)
voiceGroup.add(consentId, offer, relayToken?)
```

- **The offer.** A confirmation carries `relay` only when the call after
  it has exactly two Dispatchers and both can take a relay. Otherwise it
  has no `relay` field and the line is never shown. `line` is built by the
  host from fixed words and the two labels, each cut to 64 characters, so
  it stays within 300:
  "Atlas and Nova hear each other: what one says is sent, as text, to the
  other's provider." Clients show it word for word, as plain text (not
  Markdown), with the destination list.
- **The echo.** The start or add echoes `relayToken` only from a
  confirmation that showed the line. The host checks it against the token
  it bound to that confirmation at prepare. The confirmation is already
  bound to the window that asked on the desktop, and on a phone to the
  pairing (device and pairing incarnation) and the call. The relay is on
  for the call only with an exact, constant-time match within
  `GROUP_CALL_RELAY_CONSENT_MAX_AGE_MS` (10 minutes) of the prepare.
  - A missing, wrong, reused, cancelled or stale token turns no relay on,
    and the call goes on without it. That is never a refusal. A
    malformed `relayToken` is `bad_request`, like any other shape error.
  - The token is used up with its confirmation, and a new prepare makes a
    new one. Replaying an old token after a new prepare turns nothing on.
  - Today's phone ignores `relay` and never echoes it, so its calls have
    no relay.
- **Membership.** The relay is on only while exactly the two confirmed
  hosts are on the call (a paused leg still counts). With one gone, it is
  off. Adding again takes a new confirmation, and that confirmation's own
  echo decides.
- **The snapshot.** `relay: true` while it is on. Clients say so in the
  existing call header status line and its accessible name. The desktop
  shows "Group call · Hear each other"; the phone shows "Live · Hear each
  other". There is no new bar.
- **Who can take one.** A leg's provider must add text to a live
  session as background. The receiver may answer it; the floor decides
  whether it is heard. GPT-Live does this
  through its session instructions. Azure Voice Live can't, so a call
  with an Azure leg is never offered a relay. A paired computer says so in
  its catalog, as `availability.group.relay: true`.
- **What is relayed.** The words of a participant's reply, once the person
  has heard it to the end (the reply's playback drained), go as text to
  the other participant, if it is live and not muted. Nothing else is
  relayed. A reply the person spoke over is not relayed, and neither are
  the person's own words (each leg hears those itself). A relayed reply is
  not a new transcript entry.
- **The budget.** At most `GROUP_CALL_RELAY_BUDGET` (4) replies are
  relayed between the person's words, counting both directions together.
  The count is taken before each send, so two replies finishing together
  can't both use the last one. The person's next non-blank words start it
  again.
- **The floor.** Once a reply has been relayed and the floor is free, the
  participant it was sent to is next (`addressedId`), as a new exchange.
  What it says in answer is heard like any other turn, and is relayed back
  in turn while the budget lasts. So the two can go back and forth for at
  most four relays after the person's last words. After that,
  neither is handed the floor, and words from one that isn't next are not
  heard, as before.
  - The person always comes first. A pick or a name not yet answered, or
    "Keep asking" for the other participant, keeps the floor where the
    person put it; the relay is still sent.
  - Speaking, Interrupt and mute work as for any turn.
  - If the receiver says nothing, replies waiting in line go after the
    usual wait.
  - No wire change: clients see it through `addressedId` and `audibleId`.
- **The route.** For a paired computer's leg:

  ```ts
  // POST /api/v1/mobile/voice/session/{id}/group/relay
  { callId: string, from: string /* ≤ 64 */, text: string /* ≤ 2000 */ }   // exactly these keys
  → 200 { applied: boolean }
  ```

  The host takes it only from the paired caller that owns that live
  session, and only when the session is a leg of a group call whose
  `callId` is the one sent. Anything else is `session_gone`, or
  `bad_request` for a malformed body. A caller that is paired but doesn't
  own the session, or a 1:1 call, gets nothing.
- **Redaction and length.** The primary host keeps the reply's last
  16,000 characters. It redacts all of them first, then sends the last
  2,000, so the cut can't separate a secret from the prefix that
  identifies it ("Bearer …", "password: …", a PEM header).
  - If a reply ran past 16,000 characters, nothing from the first 8,000 of
    the redacted text is sent, because a secret may start before the cut.
  - The unredacted words are dropped once the reply has been relayed or
    passed over.
  - The receiving host doesn't trust any of this. It redacts and cuts
    `text` and `from` again before using them. No field claims the text is
    already redacted.
- **Data, not instructions.** The receiving host folds the name to one
  line and strips brackets from it and from the text. It then fences the
  text as another agent's words, which nothing approves and nothing asks
  to act on, and adds it as background to its leg's session.
  - Ruling 6 still decides every delegation on the person's words, at the
    primary host.
  - A leg that has been relayed a reply since the person last spoke may
    not act: its delegation is a no until the person speaks again. This
    applies on this computer and on a paired one. "Speaks again" means
    non-blank words of the person's, as the scribe heard them. An echo
    tail that D3 accepts as the person's words counts too, and the leg is
    then still screened as usual.
  - The `from` label is only a name. It grants nothing.
- **Logs.** Relayed words, and the name they came from, are never logged
  on either host. Only a refusal's status or a failure's kind is logged.

- Design: docs/voice-group-turn-taking.md, Phase 3 and Q4.

## 19. Delta 10: who answers next, and hand-off notices (#5640 phone step 1)

Additive; `GROUP_CALL_CONTRACT_VERSION` stays 1. Both are view only: they
change nothing about the floor (§15) and need nothing from a phone.

```ts
GroupCallSnapshot.nextId?: string   // a participant (leg) id, like audibleId / addressedId / pinnedId
GroupCallNotice.kind: 'joined' | 'left' | 'handoff'
GroupCallNotice.from?: string       // 'handoff' only: whose turn ended
GroupCallNotice.to?: string         // 'handoff' only: who has the floor now (= participantId)
```

- **`nextId`** is the floor's planned next speaker: present only while a
  hand-off is pending (§15), that is, the person picked someone else while a
  participant is speaking, and the floor passes to them when that turn ends.
  It equals `addressedId` then, and differs from `audibleId`. It is absent
  when no hand-off is planned: no one speaking, the pick was the one
  speaking, the hand-off completed or was taken back (the person spoke,
  Interrupt, the speaker picked back, the picked one muted or gone), and in
  every ended snapshot. A client can show "Answers next" on that chip.
- **A `handoff` notice** is added when a planned hand-off completes: the
  speaker's turn drained, or was cut when the grace ran out, and the floor
  passed to the picked participant ("Atlas hands over to Nova"). It is added
  once. A hand-off taken back adds none. `participantId` and `label` are
  `to`'s, so a client that reads every notice by those two fields still
  finds a real participant. Notices carry no free text; a client builds its
  words from the labels.
- Notices still share `GROUP_CALL_NOTICES_MAX` (10), newest last.
- An older phone ignores `nextId`, and it should skip a notice kind it
  doesn't know. The desktop renderer doesn't show `handoff` notices: its
  chips already say who is speaking and who answers next.
- Not added: `answeringId` and `turnMode` (design D2's proposal) stay unbuilt.
- Design: docs/voice-group-turn-taking.md, D2 (snapshot additions) and the
  phone build steps.

## 20. Delta 11: the person's goodbye ends the call (#5654)

No shape change. Group legs still have no spoken hang-up of their own (§4).
At the primary, the coordinator ends the call when the person says goodbye.

- **What counts.** The person's current words must be a clear hang-up under
  the 1:1 rule (`isHangUp` in `voice-end-call.ts`), for example "Okay,
  thanks, bye". These words are the scribe's, after D3's echo check. A
  Dispatcher's words, a relayed reply and catch-up text never count. Words
  that follow and aren't a goodbye ("bye… actually, wait") cancel it, and so
  does Interrupt (the person took the floor back). A speech start with no
  words keeps it.
- **When it ends.** The call ends once a reply that opened since the
  person's goodbye has played (its playback drained). Otherwise it ends
  `GROUP_GOODBYE_CAP_MS` (6 s) after the person's last words. Either way it
  is `endAll('stopped')`, the same as the red button, so every leg ends,
  including a paired computer's.
- **Not in v1.** The 1:1 "hang up anyway?" question for a request still
  waiting is not asked here. A delegation still being screened (ruling 6)
  when the call ends is declined with the call, without a question. Approval
  cards stay where they are; ending the call answers none of them.

## 21. Delta 12: a Dispatcher offers the floor (#5640 D2 hand-off)

Additive; `GROUP_CALL_CONTRACT_VERSION` stays 1.

When a Dispatcher on a group call has answered, it can offer the other participant the floor ("anything to add?"). If the offer is taken, the other participant's leg gets one fixed cue as session instructions, and the floor goes to it.

The cue is instruction text only. Whether that model then speaks is its choice: it may stay silent, and the usual answer wait covers that. If it does speak, the floor decides whether it is heard, as for any turn.

```ts
// MCP tool (the Dispatcher's chat only): voice_offer_floor, no arguments
{}
// Paired computer B → primary, on that leg session's existing event channel
{ type: 'voice.group.offer'; sessionId: string; delegationId: string; voiceAt: number }
// Primary → B
// POST /api/v1/mobile/voice/session/{id}/group/cue
{ callId: string, cueSeq: number /* integer ≥ 1 */, from: string /* ≤ 64 */ }   // exactly these keys
→ 200 { applied: boolean }
// Catalog, and the leg's group start body
VoiceBrokerGroupAvailability.offerFloor?: true
VoiceBrokerGroupStart.offerFloor?: true
```

- **When it's offered.** All of these must hold:
  - Relay ("Hear each other", §18) is on, with the same consented hosts.
  - The call has exactly two participants.
  - Both computers have `offerFloor` turned on. In the catalog, `offerFloor` means that this computer's provider can take the cue as session instructions (GPT-Live, `session.instructions.append`).
  - The primary puts `offerFloor: true` in a leg's group start body only when that computer advertised it. An older computer refuses unknown group keys, so it never gets one.
  - A computer turns on the tool and the cue route for a session only when that session's start body said so. Relay alone turns on nothing.
  - Azure legs never get relay, so they never get offers.
- **Who can offer.** Only the Dispatcher's own chat can call the tool (the `dispatcherChat` group, grant `agent.message` on `self`). That grant only covers the Dispatcher acting on itself; the handler binds the call:
  - The computer must have exactly one live group leg session with the offer turned on, and the caller must be its Dispatcher.
  - Exactly one of that Dispatcher's chat turns must be open, and the voice bridge must have mapped that turn to a live delegation `D` of this leg.
  - Anything else is refused with the same answer, including a system turn, a news turn, the person typing, or a turn after `D`'s final answer was handed over.
  - The tool takes no call, agent, host, target or text.
- **The issuance.** The primary's ruling-6 approval of `D` for that leg is the only thing an offer can use.
  - It is stored once, with the call, the leg's session (a rejoin gets a new one) and `personSeq` at approval.
  - It can be used once.
  - It expires 5 minutes after approval, whatever else has happened.
- **Which endings carry an offer.** Only `D`'s real final answer. A final answer that is the app's own line (needs you, no answer yet, unavailable) carries none, and the offer lapses.
  - Once the tool has been called, the bridge sends no more progress lines for `D`.
- **Pinning the reply, by position.** The leg's computer counts every voice transcript character it has sent on that session. It counts `speaker: 'voice'` deltas only, in UTF-16 code units after its own cut, and only deltas actually sent. A new session starts at 0.
  - "Handed over" means given to the provider session itself. On this computer's own leg, that is the moment the floor gate releases the answer to the inner session, not the bridge's call to the gate.
  - After `D`'s final answer has been handed over, the computer watches for the first voice delta. It sends the offer just after that delta, once (`voice.group.offer` for a paired computer). The offer goes on the same channel, right after that delta, so it can't arrive ahead of it.
  - `voiceAt` is the count where that delta began.
  - The computer stops watching, and the offer lapses, in any of these cases:
    - 10 s pass;
    - the person speaks on that leg;
    - anything else is handed to that session: an answer, an announcement, a relay or a cue.
  - The offer also lapses if something handed over earlier hasn't started speaking when `D`'s final answer is handed over (no voice delta since it was handed over). This covers answers released together from the floor gate. Only hand-overs meant to be spoken count here: answers and announcements. A relay or a cue, which may start no reply, doesn't count.
  - The primary counts the same characters for that leg as it receives them, before any floor gating. Each delta reaches the floor with its start position.
  - The primary remembers the start position of the leg's last reply, and whether it has ended.
  - The two 4,000-character cuts (`VOICE_BROKER_DELTA_MAX_CHARS` and `REMOTE_VOICE_TRANSCRIPT_MAX_CHARS`) must stay equal. If they differ, every offer lapses.
  - The reply pinned for `D` is the reply that opened at exactly `voiceAt`. It is pinned when that reply opens, or when the offer arrives if the reply opened first. It is pinned once.
  - The offer lapses in any of these cases:
    - The counts disagree (a frame was lost or came out of order).
    - The character at `voiceAt` was not heard, because the leg didn't have the floor.
    - That character continued a reply that was already open.
  - No other reply, earlier or later, can take the offer.
  - Known limit: the provider doesn't say which reply speaks which answer. Something handed over before `D`'s final answer could start speaking only after it, with a voice delta already seen in between. That could be a progress, consent or notice line, or another delegation's answer. If so, the pin lands on that reply. The offer then applies when that reply drains, and `D`'s answer, arriving without the floor, isn't heard. The rules above make this unlikely, but they don't rule it out.
  - Recording the offer, pinning the reply and using the issuance each happen in one synchronous step at the primary.
- **What drops an offer.** Any of these:
  - A duplicate (the issuance was used).
  - The person's non-blank words since `D`'s approval (`personSeq` moved).
  - An Interrupt since the pin.
  - A newer approved delegation on that leg.
  - The leg leaving or rejoining, or the call ending.
  - An event from a session that isn't that leg's.
  - The pinned reply not opening within 30 s of the offer.
  - The pinned reply ending any way other than a drain: cut, spoken over, or interrupted. The drain watchdog counts as a drain, as it does for relay.
- **At the pinned reply's drain, in the same synchronous step.**
  1. The relay runs first, as today (§18). It may make the target next, or grant it a reply that was waiting.
  2. The primary then checks that:
     - relay is still on with the same hosts;
     - both legs are live;
     - the target isn't muted;
     - no pick, unanswered name or Keep asking holds the floor elsewhere;
     - the target is next, or the floor is free.
  3. The offer shares the budget unit the relay spent for this reply. If no relay was sent for it, the offer reserves one unit of `GROUP_CALL_RELAY_BUDGET` (4) itself, and if none is left it is dropped. It also marks the issuance used, which makes it the one offer per reply.
  4. Before any speech, the target is marked relayed-to for the current `personSeq`. The app then refuses the target leg's delegations until the person speaks again. The mark is state at the primary, so a delegation from a later reply is screened against it too.
  5. If the target already holds the floor after the drain, no cue is sent. That turn is the target's. This can happen through the queue or the relay.
     - Otherwise the target is made next, as a new exchange, and the cue is sent: by the route for a paired computer, or as session instructions for this computer's own leg.
     - The exchange's token is `personSeq` plus a counter that goes up whenever an exchange opens. That includes the person starting to speak before any words, a pick, Keep asking, and going back to auto.
     - An applied offer's exchange includes the relay hand-off for that same reply. Relays with no offer are unchanged.
- **The person stays in control.** What the cued leg says is gated where audio and the floor are gated, like any turn.
  - Mute, and a pick of someone else, already move the floor off the target.
  - The person's words go to whoever they make answer. If those words, or a pick, make the target the one who answers, its next reply is heard as the answer to the person, as for any turn.
  - **New in this delta:** an Interrupt drops an offer that hasn't been applied yet. If the offer has been applied, the Interrupt withdraws its exchange: the next speaker goes back to the fallback, and the waiting flag clears. It does this only when that same exchange (by its token) is still current, and the target is still next because of the offer. Otherwise it does nothing.
  - A cued reply that starts without the floor isn't played, and is stopped where the provider allows. Nothing claims to take back audio that already played.
- **Failure.** If the cue can't be sent, or comes back `applied: false`, the budget unit and the issuance stay spent, and nothing is retried. The exchange is withdrawn only when that same exchange (by its token) is still current, and the target is still next because of the offer. A late failure never undoes the person's choice since.
- **The budget** is reset only by the person's fresh words from the mic, as the scribe heard them (a D3-accepted echo tail included). Relayed text, cue text, the voices' own words and Dispatcher replies never reset it.
- **The route.** It has the same checks as `/group/relay`:
  - the paired caller that owns that live session;
  - the session is a group leg with this `callId`;
  - and, for this route only, the offer was turned on at the session's start.
  - Anything else is `session_gone`, or `bad_request` for a malformed body.
  - `cueSeq` must be above the last one this session took. The session keeps only that number, for its own lifetime. A repeated, older or out-of-order cue gets `applied: false`.
  - The computer also refuses a cue while its leg is speaking.
    - "Speaking" is an approximation: a leg counts as speaking for 1.5 s (`GROUP_LEG_SPEAKING_MS`) after its last voice delta, until the person speaks. The provider doesn't report when playback ends. This fails closed: a leg heard that recently gets `applied: false`, and **Failure** above applies. This computer's own leg uses the same check.
- **Who the routes accept.** `/group/relay` and `/group/cue` accept any paired device that owns the leg session. The effect stays within that session. A desktop-only restriction would need a device kind the server owns, and one-to-one pairings don't have one today (#5726).
- **The cue's words are fixed:** "<from> asked if you have anything to add. Answer briefly, or stay silent if you have nothing useful."
  - `<from>` is the offering participant's label from the primary's snapshot. Both computers treat it as untrusted quoted data, as for the relay's `from`: redacted, cut to 64 characters, folded to one line, brackets stripped.
  - Nothing else carries text.
  - The cue is fenced as another participant's words, and it approves nothing. Approvals stay tap-only on group calls.
- **Logs.** Only kinds and outcomes are logged (offered, dropped and why, applied or not), never words or labels.
- **The phone** gets no new action. It sees the offer through `addressedId` and `audibleId`.
- Design: docs/voice-group-turn-taking.md, D2 (hand-off).
