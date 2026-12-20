# Voice broker contract v1 (experimental)

Voice calls from a paired device to a Clubhouse computer's Dispatcher. One
broker serves both kinds of caller: a Clubhouse Go phone, and another
computer calling this one's Dispatcher (for example, calling Tael on the Mac
mini from the MacBook). The computer being called is the **host**, and it
brokers the call.

Code: `src/main/services/annex-voice-broker.ts` (host service),
`src/shared/voice-broker.ts` (wire types and limits) and
`src/shared/voice-call-log.ts` (the call-log interface). Tests:
`src/main/services/annex-voice-broker.test.ts`,
`annex-voice-broker-key-leak.test.ts` and `test/voice-approval-boundary.test.ts`.

<a id="model"></a>
## 1. Model

- The caller makes its own WebRTC offer and sends **only the offer SDP** over
  the paired Annex connection. The host creates the GPT-Live session with
  **its own** `OPENAI_API_KEY` and returns the answer SDP. Media flows
  between the caller and OpenAI directly, never through the host.
- The key never leaves the host. No ephemeral credential or provider token
  goes to the caller. No key, token or SDP appears in a log, an error, an
  event or the call log.
- The host holds the control (sideband) connection. Delegation reaches the
  host's own Dispatcher, with its name, personality, memory and tools,
  through the same bridge as desktop voice.
- Who may call: any paired device in the person's Annex network that the
  host's Annex authorizer accepts now (direct or reverse, controller or
  member), gated by the host switch below. There is no per-device voice
  grant. Beyond that, the caller's authority is exactly its existing
  grants on the host.
  **Voice never approves anything.** When anything waits on the person, the
  caller is told (`voice.attention`), and a person taps the normal card
  through the existing remote-approval path, under the host's rules. A
  spoken yes is never taken on a paired-device call.
- Host settings: the voice flag (`voiceDispatcher`, on unless saved off
  since v1.0), and **"Allow calls from paired devices"**
  (`voiceRemoteCalls`, off unless saved on, in every build). Both are in
  Settings > Dispatcher > Voice. If either is off, starts are refused with
  `voice_off` and a call in progress ends with `revoked`.

<a id="routes"></a>
## 2. Routes

All routes sit under `/api/v1/mobile/voice`. They use the same paired mTLS
auth as the phone's other routes, and the host accepts a paired desktop
controller on them too. The server maps the authenticated connection to a
`VoiceBrokerCaller {deviceId, pairingIncarnation}` from its own pairing
record, never from the body or the path.

| Method and path | Broker call | 200 body |
|---|---|---|
| `POST /session` | `start(caller, {offerSdp, clientSessionId, disclosureVersion, resumeOf?, capabilities?})` | `{sessionId, answerSdp, expiresAt}` |
| `DELETE /session/{id}` | `hangUp(caller, {sessionId})` | `{ended: true}` |
| `PUT /session/{id}/offer` | `renegotiate(caller, {sessionId, offerSdp})` | always refused with `renegotiate_unsupported` ([§6](#renegotiate)) |
| `GET /session/{id}/summary` | `summary(caller, {sessionId})` | `VoiceBrokerSummaryAnswer` ([§8](#retrieval)) |
| `GET /session/{id}/transcript?cursor=` | `transcript(caller, {sessionId, cursor?})` | `VoiceBrokerTranscriptPage` ([§8](#retrieval)) |
| `GET /catalog` | `availability(caller)` for the per-Dispatcher block | see [§10](#catalog) |
| `POST /session/{id}/group/delegation` | `groupDelegation(caller, {sessionId, verdict: body})`, body exactly `{delegationId, proceed}` | `{applied: boolean}` (false: that delegation had already been declined) |

- **Group delegation verdict** (#5189 ruling 6; desktop callers hosting a
  group call only). For a group leg, each delegation waits for this verdict
  before anything goes to the Dispatcher. The leg sends
  `voice.group.delegation {sessionId, delegationId, heardChars}` (ids and
  a count only, never the words: `heardChars` is the length, in UTF-16 units,
  of the words the leg's bridge judged). The hosting computer rebuilds those
  words from the leg's `voice.transcript` events and answers no when its
  count differs (a frame lost across a reconnect, or a cut delta) or is
  missing. Desktop callers only: a phone never hosts a group leg, so nothing
  changes for it. Only the caller that started the leg may answer: anyone else gets
  `session_gone`. A 1:1 session, or a body with any other keys, gets
  `bad_request`. No answer within `VOICE_BROKER_GROUP_DELEGATION_WAIT_MS =
  3000` is a no (fail-closed). At most
  `VOICE_BROKER_GROUP_DELEGATIONS_PENDING_MAX = 8` wait at once; one more
  is declined without asking. A no closes the delegation at once with the
  fixed group tool result. A caller that never answers gets every
  delegation on its legs declined.

- **Heartbeat.** The caller sends a `voice.heartbeat` frame over the
  existing paired event connection, and the server passes each one to
  `heartbeat(caller, frame)`. There is no endpoint of its own. See
  [§7](#heartbeat).
- **Server hooks.** The server also calls `onDeviceRevoked(deviceId)` on
  unpair, revoke or re-pair, and `onSuspend()` when the host goes to
  sleep. It calls `recheck()` after experimental settings are saved and
  after the key is checked again (`recheck` also runs every 15 s), and
  `dispose()` on quit.
- **Bounds.** Offer SDP: `v=0` first, at most 65,536 UTF-16 code units, and
  no control characters other than tab, CR and LF. `clientSessionId`:
  `[A-Za-z0-9_-]{16,64}`. Session ids: `vb_` followed by 32 hex digits.
  `disclosureVersion`: an integer that must equal the host's current
  version. The cursor is at most 512 characters. `capabilities`: an
  optional array of at most 16 strings, each at most 64 characters ([§3a](#capabilities)).

<a id="refusals"></a>
## 3. Refusals

A refusal is a non-2xx status with
`{code, message, retryAfter?, reason?}`. `message` is fixed text and may
be ignored. `retryAfter` is in seconds and comes only with `rate_limited`.
`reason` is `expired | already_resumed | chain_cap`, for logs only. It
carries no ids and is never given for another device's session.

| code | status | when |
|---|---|---|
| `not_paired` | 401 | checked **first**, before any lookup |
| `not_allowed` | 403 | reserved; this host does not send it (there is no per-device voice grant) |
| `bad_request` | 400 | body shape or bounds |
| `voice_off` | 409 | the host's voice flag or "Allow calls from paired devices" is off |
| `key_missing` | 409 | the host has no key |
| `dispatcher_off` | 409 | the host's Dispatcher is off |
| `disclosure_required` | 412 | `disclosureVersion` is not the current one |
| `replayed` | 409 | this `clientSessionId` already started (or tried to start) a session |
| `rate_limited` | 429 | see [§5](#limits); comes with `retryAfter` |
| `busy` | 409 | another call is on this host (desktop or paired) |
| `session_gone` | 410 | an unknown, ended, archived, or **another device's or pairing's** id. All of these read alike. |
| `resume_refused` | 409 | already resumed, or the chain cap was hit |
| `renegotiate_unsupported` | 501 | see [§6](#renegotiate) |
| `cursor_expired` | 410 | the transcript cursor expired, was forged, or isn't this caller's |
| `failed` | 502 | the backend failed. Its text is never passed on. |
| `provider_unsupported_for_paired_calls` | 409 | the host's voice provider is desktop-only and can't take calls from other devices (Azure Voice Live). **Only sent to a caller that sent `capabilities: ["provider_reason"]`**; every other caller gets `failed` (502) as before. See [§3a](#capabilities). |

<a id="capabilities"></a>
### 3a. Capabilities

A caller that understands newer answers says so. `POST /session` takes an
optional `capabilities: string[]`, and the catalog takes the same tokens as
`?capabilities=a,b` (repeating the parameter also works). Absent, empty, or
only tokens the host doesn't know: the caller is an older one and every
answer is byte for byte what it was. An unknown token is ignored, never
refused. A `capabilities` that isn't an array of short strings is a
`bad_request`.

- `replace_own`: on a fresh 1:1 `POST /session` (no `resumeOf` or `group`),
  the caller permits replacing its own active 1:1 calls, including starts in
  flight. Ownership requires the same device **and pairing incarnation**.
  Another binding, group leg, handed-over group call, desktop call, voice
  sample, or foreign reservation still means `409 busy`. Authorization,
  disclosure, host availability, replay and start rate checks run first.
  The new backend is created and attached before a live target ends with
  `replaced`; failure before that leaves the live call untouched. An
  in-flight target is cancelled before the new backend is created. This is
  a fresh call: new chain, greeting, and `resumed: false`; it does not give
  the replaced call a resume descendant. A target already saying goodbye
  ends as `hangup`, preserving the person's hang-up. Ownership and group
  adoption are checked again after setup waits and immediately before ending
  the target; a call adopted by a group while setup waits is retained.
- `provider_reason`: the caller can show the provider reason (§3 and
  [§10](#catalog)). Without it:
  - the catalog says `calls_from_devices_off` with `providerAvailable:
    false` for this case, as it always has;
  - `POST /session` says `failed` (502).
- The 409's fixed text is exactly `This computer's voice provider can't take
  calls from other devices.` (67 characters, straight ASCII apostrophes
  U+0027, no trailing space). A test pins the string and its code points. The
  phone shows it verbatim, and uses the same copy when `message` is empty.
- **What the phone does** (agreed with the phone's owner):
  1. It opts in with `?capabilities=provider_reason` on the catalog and
     `capabilities: ["provider_reason"]` on `POST /session`.
  2. It retries **once** without the capability, and only when an opted-in
     request got a 404 (catalog) or a 400 `bad_request` (session): that is
     a host that predates this section. It remembers the outcome per host
     per connection, so it doesn't probe again until it reconnects.
  3. A catalog entry with `enabled: false` and
     `provider_unsupported_for_paired_calls` in `reasons` shows the Call
     button visible but disabled, with that subtitle.
  4. A 409 with this code shows the host's message verbatim and is not
     retried. For any code it doesn't know, it shows the host's message.
  Nothing else changes for a host or phone that doesn't opt in.
- Order of checks on `POST /session` is unchanged. This refusal comes where
  `failed` did: after `not_paired`, `bad_request` and
  `disclosure_required`, and before any key or credential lookup. Nothing
  about the provider is returned beyond the fixed text; the catalog's
  `provider` is the label.
- Which providers take paired calls: GPT-Live does. Azure Voice Live does
  not: its session needs a renderer WebRTC data channel, and a host-side
  version would be a new media path. No other provider exists.

<a id="events"></a>
## 4. Events

Events are text only. They go to the starting device and pairing
incarnation, on its paired event stream, as flat objects
`{type, sessionId, …}`. A receiver ignores an event type it doesn't know.
On the wire each one is the paired event connection's envelope,
`{type, payload: <the event>}`.

- `voice.transcript {speaker: 'person' | 'voice', delta}`. A delta is at
  most 4,000 UTF-16 units. Consecutive deltas from the same speaker
  continue one line.
- `voice.mode {mode: 'active' | 'standby'}`.
- `voice.attention {kind: 'approval' | 'cleared', agentId, requestId?, cardKind?}`.
  It carries ids and the card's kind only, never the question, its title or
  its options.
  - `approval` is sent once for each request waiting on the person, from
    **any** agent, not only the Dispatcher: work shouldn't wait silently while
    the person is on a call. What already waits when a call starts (or
    resumes) is sent at the caller's first heartbeat, or sooner if the list
    changes first.
  - `agentId` is the asking agent (for a helper start or dispose request, the
    orchestrator that asked). `requestId` and `cardKind` name the card to
    open on the paired connection:

    | `cardKind` | the card |
    |---|---|
    | `chat_permission` | a chat agent's permission request |
    | `chat_question` | a chat agent's question |
    | `grant` | a Clubhouse permission request (for example agent deletion) |
    | `permission` | a terminal permission prompt |
    | `helper_start` | a helper start request |
    | `helper_dispose` | a helper dispose request |

  - `requestId` and `cardKind` are optional. A receiver must ignore keys it
    doesn't know, so an older receiver reads the event as
    `{kind, sessionId, agentId}`. Older hosts don't send them, and a receiver
    that doesn't know a `cardKind` value shows the notice and opens its
    approval list.
  - A receiver shows the latest `approval`. If that card is resolved while
    others still wait, the host sends `approval` again for one of those.
  - A receiver that does not recognize `kind` ignores the event.
  - `cleared` means nothing is waiting on the person any more, so the
    receiver drops the whole attention banner (not just that `agentId`; only
    the last-resolved agent may receive one). It carries no `requestId`.
  - Older hosts only send `approval` for the Dispatcher's own chat prompts
    (and some never send `cleared`).
- **What the voice says.** A paired call speaks the same description of a
  waiting request that a desktop call does for a tap-only one: which agent,
  its project and what kind of request, ending "A spoken yes cannot approve
  it." (or "…answer this one"). Every chat permission gets that wording, since
  a paired call takes no spoken approval. No options or button labels are
  read, and spoken notices never include computer names (hostnames, FQDNs,
  aliases or device names). A backend that can't speak unprompted says it
  with its next line.
- `voice.ending {}` (beyond `sessionId`, nothing). The person hung up by
  voice and the goodbye has begun. The call is **still live**; `voice.ended`
  follows ([§9a](#drain)). Older hosts never send it.
- `voice.ended {reason}`, where `reason` is exactly one of `hangup`,
  `lifetime_cap`, `revoked`, `provider_error` or `replaced`:
  - `hangup`: DELETE, the person hanging up by voice ([§9a](#drain)), or
    the caller went silent ([§7](#heartbeat)).
  - `lifetime_cap`: the backend's own session time, or a quiet call: 5
    minutes with no real activity, or 5 minutes in provider standby
    ([Delta 1](#delta-1)). The host sets no limit on a call's length.
  - `revoked`: the device was unpaired, re-paired or no longer accepted
    by the Annex authorizer; the
    flag or the host setting was turned off; the key is missing; the
    Dispatcher is off; or the host went to sleep or quit.
  - `provider_error`: the backend ended the call or its media dropped.
  - `replaced`: a resume or an own-call replacement took over.
- `voice.group.delegation {delegationId, heardChars}`. A group leg only: its
  Dispatcher was asked to act, and waits for the caller's verdict
  (`POST …/group/delegation`, [§2](#routes)).
- `voice.summary_ready {messageId?}`. The host's cleanup has finished.
  `messageId` is the Dispatcher chat message holding the call's summary
  card ([§9](#card)).

<a id="limits"></a>
## 5. Limits, resume and retry

- **One call per host** (desktop or paired), so one per device. A desktop
  start is refused as busy while a paired call is on, and the reverse.
- **Starts** are limited per device to 3 a minute and 20 an hour.
  **Resumes** have their own limit of 6 a minute and 30 an hour, and are
  not charged to the start limit.
- **No time limit** ([Delta 1](#delta-1)). A quiet call ends instead.
  `expiresAt` stays in the start answer and reads 30 days after each start
  (`VOICE_BROKER_NO_LIFETIME_S`).
- **Replay**: a `clientSessionId` never starts a second session. Up to
  10,000 ids are remembered per device, for the host's run.
- **Resume** (`resumeOf`, after a network switch) atomically replaces the
  old session. It is never refused as busy, and the old session ends with
  `replaced`. The Dispatcher chat, and so its context, carries over. The
  voice model's own short context starts fresh. Guards, each tested:
  - same device AND pairing incarnation; otherwise `session_gone`;
  - the old session is live, or it **dropped** (`provider_error`) within
    the last 60 s; otherwise `session_gone`;
  - the person hasn't hung it up by voice: once its goodbye has begun it
    reads `session_gone` ([§9a](#drain));
  - each session can be resumed at most once (`resume_refused`,
    `already_resumed`), except for the unconfirmed orphan recovery below;
  - at most 5 resumes per chain (`resume_refused`, `chain_cap`);
  - its own rate limit;
  - replay checks still apply.
  
  An unknown id and another caller's id take one code path with the same
  answer and the same work (tested by settle turn and dependency calls).
- **Unconfirmed orphan recovery** requires no new wire fields. A 1:1
  session is unconfirmed until its first valid heartbeat (`lastSeq > 0`).
  For a lost resume answer (S1 replaced by unconfirmed S2), `DELETE /session/S1`
  follows same-binding `replaced` / `resumedBy` links and hangs up S2,
  returning `200 {ended: true}`. A retry with `resumeOf: S1` may instead
  replace S2, continuing S2's chain depth. Walks are bounded and still obey
  the five-resume chain cap. Confirmed descendants, other devices/pairings,
  group legs and handed-over calls cannot be recovered this way: stale
  DELETE returns `410 session_gone`; stale resume returns `already_resumed`
  only to its owner. DELETE can also cancel an own 1:1 start in flight.
- **Fresh recovery without `replace_own`**: a fresh 1:1 start may supersede
  only own live 1:1 calls that have never received a heartbeat and have
  been live for at least 5 s (`VOICE_BROKER_UNCONFIRMED_REPLACE_MS`). Before
  5 s, a synchronous double start still gets `409 busy`; confirmed calls
  still get `409 busy`. This uses the same attach-before-replace path and
  all the same authorization, replay, rate and reservation checks. The
  unconfirmed condition is checked again after backend creation/attachment:
  a newly confirmed target stays live (`busy` for fresh recovery, or
  `resume_refused` with `already_resumed` for descendant recovery). Explicit
  `replace_own` may still replace a confirmed own 1:1 call.
- **HTTP abandonment**: a start request whose response closes before it
  finishes is cancelled with an AbortSignal while starting. Cancellation
  is checked after every awaited setup step, before replacing the previous
  live call and before going live. If the successful answer was passed to
  `end()` but the socket closes before `finish`, the new call is hung up;
  successful `finish` removes the abandonment listener. Reverse responses
  that finish synchronously retain their existing publication checks. A
  request's `aborted` event or reverse dispatch cancellation also cancels
  setup immediately, even while its response remains open. A normal request
  close after the whole body was read does not cancel the start. Setup
  rechecks the admission and publication witness before replacing a target
  as well as checking cancellation.
- **Incarnation** means the PAIRING incarnation. It changes on re-pair or
  revoke, not on a reconnect, so a network switch keeps the session.

**Safe retry limits** for callers:

| Route | Retry |
|---|---|
| POST start | Never with the same `clientSessionId` (it reads `replayed`). On `rate_limited`, wait `retryAfter`. On `failed`, at most 2 more tries with new ids, 5 s apart. |
| POST resume | At most 3 tries within the 60 s window, each with a new `clientSessionId`. |
| DELETE | At most 3 tries, 1, 2 and 4 s apart. `session_gone` means it already ended. |
| PUT …/offer | Do not retry: use resume. |
| GET summary | After `voice.summary_ready`, or on reconnect: at most 5 tries while `pending`, 2, 4, 8, 16 and 32 s apart, then stop. Never resubmit anything. |
| GET transcript | At most 3 tries per page. On `cursor_expired`, start again without a cursor. |
| GET catalog | On demand, at most once every 15 s. |

<a id="renegotiate"></a>
## 6. ICE restart

GPT-Live documents no way to renegotiate media on an existing session (read
2026-12-07). The SDP exchange happens only at create (`POST
/v1/live/sessions`, guides/voice-webrtc?api=live). The sideband
`session.update` leaves audio immutable (reference/resources/live/sideband-websocket).
Fork makes a *new* session from a *stored* one, and voice never stores
(`store: false`). So `PUT …/offer` always answers `renegotiate_unsupported`,
and a network switch resumes with `resumeOf`. The reverse control link's
methods (GET, POST, PATCH and DELETE) don't include PUT either.

<a id="heartbeat"></a>
## 7. Heartbeat and media observation

- **Heartbeat frame** (`VoiceBrokerHeartbeat`, guard
  `isVoiceBrokerHeartbeat`, in `src/shared/voice-broker.ts`):

  ```ts
  { type: 'voice.heartbeat', sessionId: string, seq: number }
  ```

  - It has exactly these three keys, plus `playbackDrained: true` when it
    applies (below). There is no media, SDP, IP or device data, and any
    other key makes the frame malformed.
  - `playbackDrained: true` answers `voice.ending`: the goodbye has played
    ([§9a](#drain)). Only `true` is accepted; a frame with any other value
    there is malformed. Leave the key out otherwise.
  - It goes **caller → host**, as a message on the existing paired Annex
    event connection that already carries the host's `voice.*` events to
    the caller. The server unwraps its own envelope and hands the frame
    object to `heartbeat(caller, frame)`, with the caller taken from the
    connection's pairing record. It is not an HTTP request.
  - The caller sends one at least every **15 s** while a call is on,
    starting right after `POST /session` answers.
  - `seq` is an integer from **1** up to 2^31 − 1 that goes up by one for
    each frame. It is **per session**: a resume returns a new `sessionId`,
    and its `seq` starts again at 1.
  - The host **never answers** a heartbeat. The caller learns that a call
    ended only from `voice.ended`.
- **Host handling.** A frame counts only when all of these hold:
  - it is well-formed;
  - its session is known and not ended;
  - the session belongs to the sending connection's device AND pairing
    incarnation;
  - the device is still accepted by the Annex authorizer;
  - its `seq` is greater than the last one counted for that session. Gaps
    are fine; a repeated or older `seq` is ignored.

  Anything else is silently ignored, all in the same way: unknown
  sessions, another device's or pairing's session, malformed frames and
  stale seqs. Nothing is logged with the frame's contents.
- **Media observation**: any event from the backend on the host's control
  connection counts as media activity: a transcript delta, a mode change,
  a usage report, speech start or a delegation. GPT-Live in standby sends
  none.
- **Unconfirmed 1:1 sessions** (not group legs or handed-over group calls)
  end with `hangup` on the first recheck more than 25 s after going live if
  no valid heartbeat has arrived (`VOICE_BROKER_UNCONFIRMED_SILENCE_MS`).
  Backend greeting, mode and other media events cannot prolong this window.
  This allows the caller's immediate, 10 s and 20 s heartbeat opportunities.
  After the first valid heartbeat, the existing 60 s rule below applies.
- The host ends the call with `hangup` when there has been **no ping for
  60 s AND no media activity for 60 s**. It checks every 15 s, so the end
  comes within 75 s.
- A caller in the background keeps its call: its media keeps flowing,
  though the OS may suspend it. A suspension or network interruption
  shorter than 60 s keeps the session. Longer ones end it, and a resume
  within the 60 s window picks it up.
- If the caller is terminated, the call ends after the timeout. A call
  whose caller keeps pinging ends once it is quiet ([Delta 1](#delta-1)), so
  billing is never orphaned.

<a id="retrieval"></a>
## 8. After-call retrieval

The host is the only owner of summaries and transcripts. There is one
writer (the call log), and no audio is ever stored.

- `GET /session/{id}/summary` returns
  `{sessionId, status: 'pending' | 'written' | 'unavailable', summary?, endedAt?, endReason?}`.
  The summary is at most 8,000 UTF-16 units, redacted.
  - `pending`: the call is live, or the cleanup is still running.
  - `unavailable`: summary generation failed after its bounded retries.
    **The transcript stays readable.**
- `GET /session/{id}/transcript?cursor=` returns
  `{sessionId, turns: [{at, speaker: 'person' | 'voice', text}], nextCursor?}`.
- **Scoping.** Paired auth comes first. Then the record's owner must be the
  caller's device AND pairing incarnation. This is revalidated on **every**
  read, archived records included. An unknown, another caller's, or an
  archived id (once its log is archived under controller-managed memory)
  returns `session_gone`.
- **Paging.**
  - Turns are whole turns only, at most **200 turns** per page.
  - The page is at most **64 KB**, measured as the UTF-8 bytes of the JSON
    response body. Room is kept for the envelope and a cursor.
  - A turn's text is at most **4,000 UTF-16 code units**. A longer stored
    turn is cut to 3,999 units, never splitting a surrogate pair, and ends
    with `…`.
  - While a call is on, a turn that reaches the cap is stored and a new
    turn begins, so live words aren't lost to the cap. Redaction can still
    lengthen a turn past it, and that turn is cut with `…`.
  - A malformed stored turn is skipped, and the offset still advances.
- **Cursor.** The cursor is opaque. It is an offset and an expiry, signed
  with an HMAC that binds it to the session, device and pairing
  incarnation. It expires after **10 minutes** and does not survive a host
  restart. A well-formed cursor that is forged, foreign or expired returns
  `cursor_expired`. One that isn't shaped like a cursor returns
  `bad_request`.
- **Redaction** is the host's voice redaction (`redactLiveText`: keys,
  secret shapes, bearer headers, SDP). It is applied before storage and
  again on read.

<a id="card"></a>
## 9. Ending, cleanup and the summary card

Every ending runs exactly **one** cleanup: hang-up, silence, quiet end, provider end, revocation, sleep, quit and replacement. The
broker calls `VoiceCallLog.finish(sessionId, {endedAt, endReason})`.

On the host, `VoiceCallLog` is `createBrokerCallLog()`
(`src/main/services/dispatcher/voice-broker-call-log.ts`). It is a thin
adapter over the Dispatcher's own call log, which stays the **one
writer**. In order:

1. Hands the finished call, once, to `storeCallLog`. That function redacts
   it once, writes the memory page (`calls/<page>`) and its timeline line
   as a **committed** write, and asks the minimum controller helper for the
   summary.
2. Waits for that first summary attempt to settle: written, left pending,
   or unavailable. It never fails.
3. Reads the page header for the call's status and summary.

Then the broker sends `voice.summary_ready {sessionId, messageId?}`.

- **The card.** The Dispatcher's call log posts the chat card for every
  stored call itself (#5169). It is a display-only notice, code
  `voice_call_summary`, posted as "Summary pending" and replaced in place
  by `callId` (the broker's `sessionId`) when the summary arrives. It
  reaches a phone or a remote desktop through normal chat sync. The adapter
  posts no card of its own, so there is never a second one.
- **`messageId`.** For now `cardMessageId` is null and `messageId` is
  absent. Chat notices have no message id, and the card's key is
  `sessionId`. A card event that updates by id is a separate, planned
  change, made together with Go.
- **"View transcript"** on a paired device uses the routes in
  [§8](#retrieval), with the same revalidation, caps and binding.
- **Idempotency.** Every call-log method is idempotent by sessionId and
  safe to retry. Calling `finish` again, even concurrently, returns the
  same cleanup: one `storeCallLog` and one page.
- **Resume chains.** Each session gets its own cleanup and its own page.
- **The live transcript** is held in the host's memory, bound to the
  caller's device and pairing incarnation. The person's words are kept
  exactly as said. The in-memory copy is dropped **only after the memory
  page write has committed**. A call whose page wasn't written (voice
  turned off, nothing said, or a write failure) keeps it, so its
  transcript stays readable, with status `unavailable`.
- **The index** remembers the last 500 calls. After that, the oldest
  finished call reads as unknown (`session_gone`), and its memory page
  stays. A page retired into the archive also reads as unknown.
- **A crash or quit of the host during a call** loses that call's turns.
  There is no recovery for paired calls yet; desktop calls have a journal.
- **A summary failure** keeps the transcript readable. The status reads
  `pending` while memory upkeep keeps asking, and `unavailable` after its
  bounded tries.

<a id="drain"></a>
## 9a. Hanging up by voice, and letting the goodbye play

The person says they want to end the call. The voice delegates it, and the
host handles it as desktop voice does (`voice/voice-end-call.ts`): the
delegation never reaches the Dispatcher chat. If a request is still waiting
on its answer, or something waits on the person, the voice first asks
whether to hang up anyway.

When the goodbye begins:

1. The host sends `voice.ending {sessionId}` and waits.
2. The caller waits until it has **heard the goodbye** and its playback has
   finished, then sends a heartbeat with `playbackDrained: true`.
   `voice.ending` goes out as the goodbye is handed to the voice, **before
   any of its speech exists**, so silence at that moment means nothing. As
   desktop voice does, a phone:
   - waits for speech on the remote track that follows sustained quiet
     (about 200 ms) after `voice.ending`. An earlier phrase still playing,
     a brief dip within one, or a `voice.transcript` delta alone doesn't
     count;
   - then waits for about 400 ms of near-silence with no new
     `voice.transcript` delta, and sends.

   If it hears no such speech it sends nothing, and the 8 s cap ends the
   call. On hold it also sends nothing, and the cap ends the call.
3. The host ends the call (`voice.ended` `hangup`) when that beat arrives,
   but no sooner than **2.5 s** after `voice.ending` (an earlier one is
   remembered and the call ends at 2.5 s), and **8 s** after `voice.ending`
   in any case. A caller that never sends it, such as an older one, is
   ended by that cap.

- **The beat** is the ordinary heartbeat frame ([§7](#heartbeat)) with one
  more key, in the connection's usual envelope:

  ```ts
  { type: 'voice.heartbeat',
    payload: { type: 'voice.heartbeat', sessionId, seq, playbackDrained: true } }
  ```

  - Send it **at once**, as an extra beat. Waiting for the next 15 s tick
    would usually miss the 8 s cap.
  - It takes the next `seq`. A beat whose `seq` isn't greater than the last
    one counted is ignored, drain and all.
  - Send it at most once per session, only after `voice.ending`. Later
    beats leave the key out. A host without this never sends
    `voice.ending`, so it never gets the key.
- **Host handling.** It counts only for a live session that is saying
  goodbye, from that session's device AND pairing incarnation, still
  accepted by the Annex authorizer, with a new `seq`. Anything else is
  silently ignored with no error: another or a stale `sessionId`, a
  duplicate, one before `voice.ending`, and one after the call ended (by
  the 8 s cap, DELETE or a dropped connection to the backend). As with
  every heartbeat, the host never answers it.
- **The hang-up stands.** Once the goodbye begins, a resume of the session
  is refused with `session_gone`, one already starting included. If the
  connection to the backend drops, the call ends as `hangup`, not
  `provider_error`.
- **A user End stays immediate.** `DELETE` during the goodbye ends the call
  at once.
- One case ends without `voice.ending`: the person answers "yes" to "hang
  up anyway?" and the voice sends no further delegation. Their own words
  confirm it, there is no goodbye to wait for, and the caller just gets
  `voice.ended`.

<a id="catalog"></a>
## 10. Catalog and selection

`GET /api/v1/mobile/voice/catalog` returns 200 with
`{providers: [...], availability: VoiceBrokerAvailability}`. The two parts are:

- `providers: [{id, name, available, reason?, voices: [{id, label?, detail?}], defaultVoice}]`.
  These are reviewed IDs only. GPT-Live 1.1 has the 38 voice IDs in
  OpenAI's live create reference, and the default is `marin`. The data is
  owned by mbp-voice-settings (the desktop catalog), so the broker doesn't
  duplicate it.
- `availability`, the host Dispatcher's block from `availability(caller)`:
  `{dispatcherId, voice: {enabled, provider, providerAvailable,
  allowPairedCalls, disclosureVersion, reasons}}`.
  - `reasons` ⊆ `voice_off`, `calls_from_devices_off`, `key_missing`,
    `dispatcher_off`, `not_allowed` and (opted-in callers only)
    `provider_unsupported_for_paired_calls`.
  - It is computed on the host and read fresh each time, never kept as a
    flag on the caller.
  - It is **advisory**: `POST /session` enforces everything again.
  - An unpaired caller gets 401 `{code: 'not_paired', message}` for the
    whole route, with no providers and no availability, and learns nothing
    about the host. Every paired device the authorizer accepts gets 200;
    `not_allowed` is reserved and not sent by this host.
  - `disclosure_required` is the caller's to show: it compares its
    accepted version with `disclosureVersion`.
  - **Why this reason set** (accepted 2026-12-07):
    - `not_paired` is never a reason, because an unpaired caller gets the
      route's `not_paired` refusal instead of a body.
    - `disclosure_required` is never a reason, because the host can't know
      at read time which version the caller's person accepted. The caller
      derives it from `disclosureVersion`.
    - `voice_off` on `POST /session` covers both the flag and the host
      setting. The catalog splits the setting out as
      `calls_from_devices_off`, so a caller can say which one is off.
      When the host has selected a desktop-only provider that cannot take
      paired-device calls (such as Azure Voice Live, which requires a
      renderer WebRTC data channel), the catalog reuses
      `calls_from_devices_off` with `providerAvailable: false` (and omits
      `key_missing`, so no new reason enum value is added to the wire) and
      `POST /session` fails closed with `failed` (502) before any
      credential lookup. Callers seeing `calls_from_devices_off` with
      `allowPairedCalls: true` and `providerAvailable: false` explain that
      the host's voice provider cannot take paired-device calls rather than
      asking to turn the setting on.
    - A caller that sent `provider_reason` ([§3a](#capabilities)) gets the
      explicit reason instead: `provider_unsupported_for_paired_calls`, with
      `providerAvailable: false` and `provider` set to the label (for
      example "Azure Voice Live"). It is not accompanied by
      `calls_from_devices_off` unless that setting really is off too, since
      turning it on can't fix this one. `voice_off` still stands alone, and
      `key_missing` is still omitted for such a host.
    - `dispatcher_off` and `not_allowed` are the same codes as their POST
      refusals.
    - Callers show these reasons as they are and never infer them locally.

**Selection.** `POST /session` takes an optional `voiceId` for **this call
only**. The host's saved default for the next call doesn't change. An
unknown `voiceId` is refused with `voice_unknown`; the host doesn't fall
back silently, so the caller always knows which voice it got. *Pending: the
host side waits on the mbp-voice-settings catalog. Until then, the broker
refuses any body that has `voiceId` with `bad_request`.*

**Test intro** (`POST /voice/preview {voiceId}`). It is **desktop-only for
now**. A preview is a short paid session, capped at 5 s and run one at a
time. In the SDP-only model the caller would have to make a media offer
for it, which is a full session start, so it isn't offered to paired
callers yet.

**Backchannel** is set broker-side, by the host's instructions to the voice
model (the "Backchannel policy" line, owned by mbp-voice-settings).
GPT-Live has no turn-detection field: the create body carries `model`,
`instructions`, `audio.output.voice`, `delegation`, `idle_timeout_s` and
`store`. Callers only coalesce and filter transcripts.

<a id="security"></a>
## 11. Security controls (each tested)

- Pairing and the Annex authorizer are checked on every call, pairing
  first.
  Device and pairing incarnation binding applies to hang-up, renegotiate,
  resume, events and every read.
- One call per host. Start and resume rate limits, the quiet end,
  replay refusal and the resume guards above all apply.
- Revocation closes the control connection and ends the call. The triggers
  are unpair, revoke or re-pair; the flag or the host setting off; the key
  missing; the Dispatcher off; sleep; quit; and dispose.
- The current disclosure version is required.
- No key, SDP, provider text or device id is logged, returned or emitted.
  Logs carry codes only. The call log gets redacted text only
  (`annex-voice-broker-key-leak.test.ts` runs the real GPT-Live session
  code).
- The broker is held to the voice approval-boundary ESLint block and its
  import, name and export inventory (`test/voice-approval-boundary.test.ts`).
  No broker path can answer a permission, question, grant or held message.

<a id="delta-1"></a>
## 12. Delta 1: no time limit; a quiet call ends (2026-12-11)

The 30-minute lifetime cap is gone, for 1:1 calls and for a call upgraded to
a group call. Wire shapes don't change.

- A 1:1 call ends when it is quiet, never because it is long, on every
  backend:
  - 5 minutes with no real activity (`quietEndMs`,
    `VOICE_STANDBY_END_MINUTES`). Real activity is the person's words (a
    transcript with non-empty text), a delegation, and the Dispatcher's
    words answering them. A speech start alone never counts, since
    background noise fires it, and it closes the answer unless a request is
    still out. Usage reports, mode changes and the Dispatcher's unprompted
    words never count. So steady noise can't keep a call up.
  - Provider standby (GPT-Live) is a second quiet signal: 5 minutes in
    standby also ends the call, as before.
  - Either reads `voice.ended {reason: 'lifetime_cap'}`.
  - A group leg has no quiet end of its own. The group call's quiet end
    applies, under the rule stated in voice-group-v1 §12 (Delta 3): the
    person's non-blank words and delegations count, and a speech start
    alone or blank words never reset it. Unlike a 1:1 call, the
    Dispatchers' answers don't count there.
- The confirmed-session silence hang-up (§7) is unchanged; unconfirmed
  orphan recovery uses its shorter first-heartbeat window.
- `expiresAt` stays required. It reads 30 days (2,592,000 s) after each
  start (`VOICE_BROKER_NO_LIFETIME_S`). A phone works out the time left from
  its own clock, so this keeps it far above the 86400 it hides a limit at;
  nothing on the host clamps it. A resume no longer inherits it.
- `resumeOf` keeps the five-resume chain cap and the unconfirmed recovery
  guards in §5. `reason: 'expired'` means past the resume window.
- `lifetime_cap` stays in `VOICE_BROKER_END_REASONS`. The host still sends
  it for the backend's own session time, the quiet ends and a group call's
  own cap.
- Upgrade to a group call: the 1:1 call no longer offers `remainingS`, so
  the group call's cap is not shortened (voice-group-v1).
