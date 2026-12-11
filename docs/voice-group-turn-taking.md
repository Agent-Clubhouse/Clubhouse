# Group calls: talk to both Dispatchers, with turn-taking (#5640)

Status: APPROVED (2026-12-11). Built in phases (see Build order). This
PR is the design record only.
Builds on voice-group-v1 (docs/contracts/voice-group-v1.md), mainly
delta 2 (§11). Related: #5189, #5639, #5647, #5648.

## Goal

A call with two Dispatchers works like a normal group call. The person
speaks to the room. One Dispatcher answers at a time, there's no echo or
overlap, and the person never has to switch who is listening. A manual
"who answers" control stays as an override. Later, the Dispatchers can talk
to each other while the person listens and can step in.

The UX stays standard:
- a call starts as a normal 1:1 call;
- a person is added from the call controls (Add);
- consent comes before any audio leaves the device;
- no new banner or bar;
- desktop and phone behave the same, driven by the same snapshot.

## What already exists (v1 + delta 2)

- Every live leg hears the person (`hearsMic`). Only the floor holder is
  played (`audibleId`). The primary computer owns the floor.
- Who answers next (`addressedId`), in this order:
  - a Dispatcher named in what was said;
  - else the topic owner (word overlap with its last reply);
  - else the last speaker;
  - else call order.
- The person's "Answer next" pick (`pick`) overrides that.
- Ruling 6: only one Dispatcher acts on a request. The other's delegations
  are declined.
- Per exchange: at most 2 floor turns and a 20 s window. Replies that miss
  the window wait in line.
- The person's speech (scribe leg only) barges in and stops whoever is
  speaking.

So "no toggle in the normal case" is already the model. The gaps the
hands-on test hit are listed below with the decision for each.

## Decisions

### D1. Floor model: one floor, owned by the primary, finished turns

- One audible voice at a time, decided only by the primary. Unchanged.
- **Change (#5647):** handing the floor to someone else (a pick, a name or
  a topic change) no longer stops the voice that is speaking. The new
  holder goes when the current turn ends: the provider's response done,
  or `drained` on the client.
- Only three things cut a voice short: the person speaking (barge-in,
  D4), the Interrupt control, or Remove/Mute of that Dispatcher.
- The cut is a short fade-out (≤ 250 ms on the client's play gain)
  followed by the provider cancel. It is never a hard mute in the middle
  of a word.
- Grace cap: if the current turn hasn't ended 8 s after a hand-off, it is
  faded out, so a long monologue can't hold the floor (Q1: 8 s, built in
  #5658).

### D2. Routing a question to one Dispatcher

- Kept: name > topic > last speaker > call order. The decision is made
  once per exchange, when the person stops speaking (scribe end of
  speech). A name heard within the existing 1.2 s settle still counts.
- **Dropped (2026-12-11, Q6):** the respond control below isn't built.
  GPT-Live has no way to turn its automatic reply off, so both legs keep
  answering and today's playback gating stays: one voice is heard, and
  the other's reply waits in line. The rest of this section is kept as
  the record of what was planned.
- **Planned, not built:** only the chosen Dispatcher is asked to answer.
  - Each leg runs with provider auto-response off (Realtime / Voice Live
    `turn_detection.create_response: false`). The primary sends
    "respond now" only to the chosen leg.
  - The leg that isn't chosen still hears everything (it has context) but
    generates nothing.
  - This removes double answers at the source, instead of generating both
    and playing one. It also saves the output tokens of the answer that
    nobody hears.
  - For a paired computer's leg this needs a contract delta: a
    `respond` control from the primary to B over the existing broker
    channel. A B that is too old for it keeps today's behavior (auto
    response, gated at playback). The primary reads this from
    `availability.group` (new `respondControl: true`).
- Deterministic tiebreak, so there's never a silence: if the rules give
  nobody, the last speaker answers, else call order. A decision is always
  made within 1.2 s of the person stopping.
- Hand-off ("anything to add?"): the answering Dispatcher can call a group
  tool, `offer_floor(to)`, at the end of its reply.
  - If the exchange has a turn left, the primary sends "respond now" to
    the other leg, with a one-line cue ("Atlas asked if you have anything
    to add").
  - Otherwise the offer is dropped.
  - Hand-offs are not parsed from speech.
- **Manual override:** the existing per-Dispatcher "Answer next" control
  (desktop) and the matching participant action (phone).
  - It sets who answers the person's NEXT utterance.
  - Under D1 it doesn't cut the current speaker.
  - A click lasts for one exchange.
  - "Keep asking" in the chip's context menu (phone: long press) keeps
    that Dispatcher until the person picks again or returns to auto (Q7).

### D3. Echo

- Agents never receive each other's audio. Each leg's input is the
  person's microphone only (v1, unchanged).
- Played audio is removed from the microphone by the platform's echo
  cancellation:
  - desktop: WebRTC AEC, with all legs played through the same page;
  - phone: iOS voice processing I/O.
- Only one voice plays at a time, so AEC has one reference.
- Defence in depth:
  - Only the scribe leg's speech start counts as the person (exists).
  - **New:** while a Dispatcher is audible, a barge-in needs the scribe's
    speech start AND the person's transcribed words. Echo that slips
    through AEC (usually low-energy, with no words) no longer stops the
    speaker.
    - As built, the speech start is held until words come, with no fixed
      window. A 600 ms window would stop barge-in on a provider that
      transcribes only after the person stops.
    - A held start that never gets words is dropped at the next speech
      start.
  - Transcribed person-words that match the audible Dispatcher's current
    reply text closely are dropped as echo and logged by kind only.
    - As built: 3 or more words that run, in order, inside that reply
      (case and punctuation ignored, the last word possibly cut short).
      The rest of that utterance is dropped too.
    - Fewer words that are in the reply are held until the voice is no
      longer heard, then kept as the person's.

### D4. Barge-in

- The person speaking stops the audible voice (D1 fade) and starts a new
  exchange. Routing then follows D2.
- Interrupt control: stops the audible voice. It doesn't start an exchange
  and doesn't pass the floor. Held replies stay in line.
- A muted Dispatcher (person muted it) still hears but is never asked to
  respond (D2) and is never played.

### D5. Consent

- The existing Add confirmation is the consent. It lists every
  destination: each Dispatcher, its provider, who receives the audio and
  the estimated price per minute.
- D2 sends the same audio to the same destinations, so it needs no new
  consent.
- Phase 3 (agents talk to each other) sends one Dispatcher's words to the
  other's provider. That is a new flow, so the confirmation gains one
  accurate line, for example: "The Dispatchers hear each other: what one
  says is sent to the other's provider." There is no separate switch,
  and the add request echoes the relay field (Q4).
- Consent stays per call. Any change to a destination needs a fresh
  confirmation (`consent_changed`, as today).

### D6. Limits

- Two Dispatchers per call (unchanged).
- No fixed call-length cap. The user removed the 20-minute cap (#5657,
  for #5648/#5649).
- The silence hang-up and the usage meter stay as they are.
- Cost: two live sessions bill input audio on both legs. D2 removes the
  hidden answer's output. The not-chosen leg keeps full audio input (Q3:
  experience before cost).
- Mixed providers: each leg keeps its own provider and voice. Azure Voice
  Live still can only be the primary (v1 §10). D2's respond control would
  have needed `create_response: false` on both backends; GPT-Live has no
  such control (Q6), so it was dropped.

### D7. Failure cases

| Case | Behavior |
|---|---|
| Chosen leg doesn't start answering within 4 s of "respond now" | Floor released. The other leg is asked once, unless the person named the first. A notice line in the transcript area ("Nova didn't answer"). |
| Named Dispatcher is muted or has left | Nobody answers or acts (ruling 6, unchanged). New: a fixed line says why, "Nova is muted" (text only: Q5). |
| Paired computer drops mid-turn | Existing pause/grace/left. The floor returns to the primary's leg. A held hand-off to it is dropped. |
| Old B without the respond control | Auto-response on B, gated at playback (today's behavior). Double generation is possible there, but never double audio. |
| Client still routing the mic by `addressedId` | Out of contract since delta 2: every client routes by `hearsMic`. Nothing new here. |
| Echo false barge-in | D3 word check. Interrupt and Answer next stay available. |
| Both legs answer anyway (provider ignores create_response) | Only the floor holder plays. The other's audio is dropped and its text is kept as a held reply (today's path). |

## Phase 3 (later): Dispatchers talking to each other

- Text, not audio. When one Dispatcher finishes a turn, its final words go
  to the other leg as a conversation item: "Atlas said: …" (background,
  not instructions, redacted as catch-up is).
- No audio crosses legs, so there's no echo loop. The receiving provider
  hears it as text input, which is cheap.
- A reply to the other Dispatcher is a floor turn like any other.
- Cap: a person-free exchange gets 4 turns, then stops and waits for the
  person. The person barges in by speaking, as in D4.
- Ruling 6 still applies to actions: one Dispatcher talking to another
  never authorizes an action. Only the person's words do.

## Phone side (Go note, 2026-12-11)

Input from the phone orchestrator, folded in here. Where it changes a
decision above, that decision now reads as follows.

- **Who sends "respond now" (D2).** Whoever holds the leg's data channel.
  On a phone-carried call that's the phone:
  - the primary sends `group/respond { participantId, turnId }`;
  - the phone sends `response.create` on that leg only and acknowledges
    with the turnId.
  On a desktop-carried call it is the desktop. A leg whose provider can't
  be triggered from the client (today's `provider_needs_data_channel` on
  a phone) stays on manual addressing, and only that chip says so.
- **User turns.** The phone reports each finished person turn with
  `group/userTurn { turnId, legId, itemId, finalTranscript? }`,
  deduplicated by turnId.
  - Routing source of truth: the scribe, which is the primary's leg as in
    delta 2.
  - When the primary's leg isn't live, the first final for that turnId is
    used.
- **Tiebreak bound** (Go's question): 1.2 s after the person stops, the
  same for every provider pair. When unsure, the primary answers.
  Latency is never a factor, so a faster provider can't starve the other.
- **One generating leg at a time.** This rule goes in the contract. The
  phone also drops audio from any leg that isn't the answering one, as a
  safety net, and counts each drop for diagnostics. The desktop renderer
  already plays only `audibleId`, so it adds the same count.
- **Snapshot additions** (proposed, all optional, current fields
  unchanged):
  - `turnMode: 'auto' | 'manual'`;
  - `answeringId`;
  - `nextId?` (a planned hand-off, so a chip can say "Answers next");
  - `pinnedId?` (the override);
  - a `handoff` notice kind ("Atlas hands over to Nova").
- **Override scope.** `group/address { participantId, scope: 'turn' |
  'sticky' }`.
  - A missing `scope` (older phones) is treated as `'turn'`: as built, the
    host's pick today lasts one turn, and an older phone has no way to
    send auto (voice-group-v1 §17).
  - Auto is `control { action: 'auto' }` on the existing control route,
    in place of `participantId: null`.
  - The desktop matches (Q7): a click on Answer next is `'turn'`; "Keep
    asking" in the chip's context menu is `'sticky'`.
- **Echo** (D3): confirmed. B never hears A's audio, and A's words reach B
  only as text through the primary (catch-up, or a per-turn relay in
  phase 3). Never mix A's audio into B's uplink.
- **Phase 3 on the phone.** The same mechanism as a hand-off: the primary
  relays A's final text to B, then sends `group/respond` for B.
  - The cap on consecutive turns with only Dispatchers speaking stands.
  - The silence hang-up counts only the person's speech (delta 3,
    already).
  - Consent: see Q4.
- **Cost.** `create_response: false` removes today's wasted second answer.
  Input audio is billed on both legs either way.
- **Phone build steps**, each behind the Group calls setting:
  1. view only: `answeringId`, `nextId`, the `handoff` notice;
  2. the "Ask X" scope override, with the old-phone fallback;
  3. `userTurn`, `respond` and the stray-audio guard (needs the host);
  4. phase 3.

**Related follow-ups** from the same note, not part of #5640:
- #5655 picture: `agentId` is accepted. Go wants a later, additive,
  optional relay of the peer's icon through the primary, because phones
  often aren't paired with the peer. Not built.
- #5657 cap: the phone currently requires `capS` and reads a missing
  `remainingS` as 0. The desktop keeps sending both (86400 is fine).
  Making them optional waits until Go's decode change is in the composed
  build.

## Build order

1. #5647: finished turns plus fade (D1). Primary-only, no wire change
   (#5658).
2. D2 respond control: dropped (Q6). `offer_floor` stays a later step,
   sent to the other leg as `session.instructions.append` ("Atlas asked if
   you have anything to add"), which prompts speech and works on GPT-Live.
3. D3 barge-in word check. Primary-only, no wire change.
4. Q7: "Keep asking" (sticky) in the chip's context menu.
5. Phase 3: text relay between Dispatchers, the 4-turn cap, and the Add
   confirmation line (Q4).

Each step is its own PR. Wire changes go in as contract deltas in
voice-group-v1 (and voice-broker-v1 where the broker carries them).

## Open questions

- Q1. ANSWERED (2026-12-11): an 8 s ceiling after a hand-off, then fade.
  Built in #5658.
- Q2. ANSWERED (Go, 2026-12-11): yes. The phone keeps one shared WebRTC
  audio device module for every leg, so the echo reference is everything
  it plays, on both legs. Still to verify on a device for each audio route,
  with speaker as the hard case. The phone must never make a per-leg audio
  unit. See "Phone side" above.
- Q3. ANSWERED (2026-12-11): keep full audio input on the not-chosen
  leg. Get the experience right before cost.
- Q4. ANSWERED (2026-12-11): no separate switch and no per-call choice.
  The Add confirmation gains one clear, accurate line saying that what one
  Dispatcher says is sent to the other's provider.
  - No disclosure version bump. Group consent is already taken fresh on
    every Add (`consentId` from the prepare step), so the new line is
    consented to on the call it applies to, and stored 1:1 consent is
    unaffected.
  - The phone draws the confirmation from structured fields, so an older
    phone wouldn't show the line. The Add consent view gains a field for
    the relay, and the add request echoes it. If the client that confirmed
    didn't echo it, that call gets no Dispatcher-to-Dispatcher relay.
    This is a contract delta in voice-group-v1, shipped with phase 3.
- Q5. ANSWERED (2026-12-11): text only.
- Q6. ANSWERED (2026-12-11, from OpenAI's Live API docs, no API calls):
  not supported on GPT-Live (no `create_response: false`).
  - Live's `session.update` can't change audio or turn settings.
  - Its `response.create` only continues delegated backend work.
  - Output can't be muted from the server.
  - Azure Voice Live has `turn_detection.create_response`, but Azure-only
    would cover only the rare case of an Azure primary. So D2's respond
    control is dropped.
- Q7. ANSWERED (2026-12-11): a click on Answer next is one turn
  (`scope: 'turn'`). "Keep asking" (sticky) is in the chip's context menu,
  matching the phone's long press. As built: voice-group-v1 §17 (a
  missing scope is `'turn'`; auto is `action: 'auto'`).
