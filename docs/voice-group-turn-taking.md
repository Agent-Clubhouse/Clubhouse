# Group calls: talk to both Dispatchers, with turn-taking (#5640)

Status: DESIGN, for review. No implementation in this PR.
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
  faded out, so a long monologue can't hold the floor. This is an open
  question for tuning (Q1).

### D2. Routing a question to one Dispatcher

- Kept: name > topic > last speaker > call order. The decision is made
  once per exchange, when the person stops speaking (scribe end of
  speech). A name heard within the existing 1.2 s settle still counts.
- **Change:** only the chosen Dispatcher is asked to answer.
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
  - It lasts for one exchange, as `pick` does today.
  - No persistent "talking to X" toggle.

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
    speech start AND transcribed words within 600 ms. Echo that slips
    through AEC (usually low-energy, with no words) no longer stops the
    speaker.
  - Transcribed person-words that match the audible Dispatcher's current
    reply text closely are dropped as echo and logged by kind only.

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
  other's provider. That is a new flow, so the confirmation gains one line:
  "The Dispatchers hear each other's replies." Shown only when both
  computers have it on (Q4).
- Consent stays per call. Any change to a destination needs a fresh
  confirmation (`consent_changed`, as today).

### D6. Limits

- Two Dispatchers per call (unchanged).
- No fixed call-length cap. The user removed the 20-minute cap; that
  change ships with #5648/#5649.
- The silence hang-up and the usage meter stay as they are.
- Cost: two live sessions bill input audio on both legs. D2 removes the
  hidden answer's output. Moving a not-chosen leg to text-only input is
  out of scope here (Q3).
- Mixed providers: each leg keeps its own provider and voice. Azure Voice
  Live still can only be the primary (v1 §10). D2's respond control needs
  `create_response: false` support on both backends. Both OpenAI Realtime
  and Azure Voice Live accept it. Check GPT-Live before building.

### D7. Failure cases

| Case | Behavior |
|---|---|
| Chosen leg doesn't start answering within 4 s of "respond now" | Floor released. The other leg is asked once, unless the person named the first. A notice line in the transcript area ("Nova didn't answer"). |
| Named Dispatcher is muted or has left | Nobody answers or acts (ruling 6, unchanged). New: a fixed line says why, "Nova is muted" (spoken or text only: Q5). |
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

## Build order

1. #5647: finished turns plus fade (D1). Primary-only, no wire change.
2. D2 respond control: on the primary's local leg first, then a broker
   delta for B. Then `offer_floor`.
3. D3 barge-in word check.
4. Phase 3, behind its own switch, after consent wording is agreed (Q4).

## Open questions

- Q1. Grace before fading a long turn after a hand-off: 8 s, or "end of
  current sentence" from the transcript?
- Q2. Phone: does iOS voice processing keep both legs' played audio in its
  echo reference? Go to confirm. (Phone-side note pending from the Go
  orchestrator.)
- Q3. Cost: run the not-chosen leg on transcription-only input (text into
  its session) to stop double input-audio billing? It trades away
  voice-native context.
- Q4. Phase 3 consent: one line in the Add confirmation, or a per-call
  choice there? Is it on by default when both computers allow it?
- Q5. Should the "didn't answer" and "is muted" lines be spoken by the
  primary's leg, or shown in text only?
- Q6. GPT-Live `create_response: false` support: verify before building
  D2 on that backend.
