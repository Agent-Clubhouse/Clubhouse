# Azure Voice Live voice backend (experimental, not wired, fails closed)

`src/main/services/voice/azure-voice-live-backend.ts` adds Azure Voice Live as a `VoiceBackend` (#5080). It is for people whose accounts are Microsoft or Copilot only. The Dispatcher keeps running on its CLI, and the voice comes from the person's own Azure subscription, billed by Azure. Azure Voice Live is a cloud service, so it works the same on macOS, Windows and Linux.

This module is **not registered or wired**, and it **fails closed**. `create()` refuses with `not_supported` until the owner of the voice backends supplies the renderer's data channel. The section "What it needs from its owner" below describes that channel. The `not_supported` refusal comes before any credential is fetched or any connection is opened. Without the data channel, a call would get no transcripts and could send no answers, so the adapter never starts one.

## Microsoft's catalog vs. what this adapter supports

| | Microsoft offers (catalog) | This adapter supports |
|---|---|---|
| Transport | WebSocket `/voice-live/realtime`; WebRTC `/voice-live/realtime/calls` (preview) | WebRTC only. A control WebSocket from main, plus the renderer's data channel through the owner's port. |
| Voices | 600+ Azure voices; HD voices; MAI voices `*:MAI-Voice-2.1` and `*:MAI-Voice-2.1-Flash` (MAI voices page); `azure-realtime-native` voices | `en-US-AvaNeural` (default), `en-US-AvaMultilingualNeural`, `en-US-Ava:DragonHDLatestNeural` and `en-US-Harper:MAI-Voice-2-Flash`. These are the only names a Voice Live page gives for a session. Any other name falls back to the default. |
| Transcription | `azure-speech`, `mai-transcribe(-2)`, `gpt-4o-*-transcribe`, `whisper-1` | `mai-transcribe-2`, which the reference lists for every model. |
| Delegation | Function calling, including asynchronous calls | One tool, `ask_clubhouse`, with no parameters. Delivered only when both channels agree. The control socket's `response.function_call_arguments.done` (`call_id`, `item_id`, `response_id`) must match the data channel's `response.done` for that response, with status `completed` and a `function_call` in `output` with that `call_id` named `ask_clubhouse`. Anything else is withheld or refused. See "How a delegation is matched". |
| Final answer | `conversation.item.create` (`function_call_output`) + `response.create` | Sent on the data channel. |
| Interim answer | `response.create` with `pre_generated_assistant_message` | Sent on the data channel. |
| Announce (speak unprompted) | Not documented for a WebRTC call | **Not offered.** `supportsAnnounce: false`, and sessions have no `announce()`. |
| Stop speech | `response.cancel`; `output_audio_buffer.clear` (avatar mode only) | **Not offered.** `supportsCancelSpeech: false`, sessions have no `cancelSpeech()`, and neither frame is ever sent. |
| Speech start, transcripts | `input_audio_buffer.speech_started`, transcription and transcript events (data channel) | Read from the data channel only, each tracked by `item_id` and `content_index`. The same events on the control socket are dropped and logged once per kind. |
| Errors, expiry | `error`, `rtc.call.error` (control socket); `expires_at` on `session.created`/`session.updated` | Read from the control socket only, as a short code. A drop after `expires_at` reads as `expired`. |
| Billing | Per token, in Pro, Standard and Lite tiers set by the model. No price per minute is published. | States no price at all. See "Price, standby and key source". |
| Standby, usage seconds, close reason | Not documented | None. |

## Which frames go on which channel

Source: the WebRTC guide (https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-webrtc, updated 2026-11-30, read 2026-12-07).

- **Control WebSocket.** Main opens it at `wss://<resource>/voice-live/realtime/calls?api-version=2026-07-15&model=<model>`. The guide says it "carries session control messages, error notifications, and tool/function call events that need to reach your backend".
  - Main sends `rtc.call.sdp.create` with `sdp_offer` and `session`.
  - Main reads these frames:
    - `rtc.call.sdp.created` (`sdp_answer`)
    - `rtc.call.error`
    - `session.created` and `session.updated` (only `expires_at` is used)
    - `error` (only `error.code` is used)
    - `response.function_call_arguments.done`. It is in the control table only. `call_id`, `item_id` and `response_id` are required; `name` is checked when present; `arguments` is never read.
  - The `rtc.call.*` frames appear only in the guide's sample code. Neither the API reference nor the SDK types include them.
- **Data channel `voice-live-events`, in the renderer.** The guide says: "To send and receive non-audio client and server events and response metadata, use the WebRTC peer connection's data channel." It "carries voice activity, response lifecycle, and transcription events".
  - Main reads these frames, relayed by the owner's port:
    - `input_audio_buffer.speech_started` (`item_id` required)
    - `conversation.item.input_audio_transcription.delta` and `.completed`
    - `conversation.item.input_audio_transcription.failed` (`item_id`, `content_index`; its `error` is never read). The reference lists it, but the data channel's table doesn't. It is read as a transcription event, from the data channel only. If it comes on the control socket, it is dropped like any misrouted event.
    - `response.audio_transcript.delta` and `.done`
    - `response.done`. It is in the data table only, and only `response.id`, `response.status` and the `function_call` items in `response.output` (`call_id`, `name`, and `id` and `status` when present) are used.
  - Main sends only these frames:
    - `conversation.item.create`: `{ item: { type: "function_call_output", call_id, output } }`
    - `response.create`: either `{}`, or `{ response: { pre_generated_assistant_message: { type: "message", role: "assistant", content: [{ type: "text", text }] } } }`

The client frame shapes match the Voice Live API reference 2026-07-15 (updated 2026-11-30). The reference spells out `function_call_output` with `call_id` and `output`, and `pre_generated_assistant_message` as one text part with role `assistant`.

### Server fields, and where each was checked (read 2026-12-07)

These were read verbatim in the API reference 2026-07-15 (updated 2026-11-30), in the server event tables:
- `response.function_call_arguments.done`: `type`, `response_id`, `item_id`, `output_index`, `call_id` and `arguments`. There is no `name`.
- `response.done`: `type` and `response` (`RealtimeResponse`, "The completed response object"), whose `output` is `RealtimeConversationResponseItem[]`.
- `input_audio_buffer.speech_started`: `type`, `audio_start_ms` and `item_id` ("The ID of the user message item created when speech stops.").
- `conversation.item.input_audio_transcription.delta`: `type`, `item_id`, `content_index` and `delta`.
  - `.completed`: `type`, `item_id`, `content_index`, `transcript`, `logprobs` and `phrases`.
  - `.failed`: `type`, `item_id`, `content_index` and `error`.
- `response.audio_transcript.delta`: `type`, `response_id`, `item_id`, `output_index`, `content_index` and `delta`.
  - `.done`: the same, with `transcript` in place of `delta`.
- None of these tables lists `event_id`. The only `event_id` in the server events is inside `error`, where it names the client event that caused it.

The reference's type tables for `RealtimeResponse` status and its function-call item could be read only through a summary, so they are not cited from it. These come instead from the `@azure/ai-voicelive` JS SDK pages, read verbatim:
- `ResponseFunctionCallItem` (updated 2026-05-25) has `arguments`, `callId`, `name`, `status: string` (required) and `type: "function_call"`, and inherits `id?` and `object?` from `ResponseItem`. The `id` is optional, so it is checked only when present, and the call's identity comes from `call_id`, `name` and `response_id`.
- `ResponseItemStatus` (updated 2026-05-25) has the known values `in_progress`, `completed` and `incomplete`.
- `VoiceLiveResponse` (updated 2026-05-25): `status?` is "One of: `completed`, `cancelled`, `failed`, `incomplete`, or `in_progress`"; `output?: ResponseItemUnion[]`; `id?`.
- `ServerEvent` (updated 2026-08-14): `eventId?: string` is on every server event (`ServerEventResponseDone` and both transcript delta events inherit it). It is optional.

The SDK names fields in camelCase; the wire uses snake_case (`call_id`, `event_id`). None of this says the two channels together carry every event, or in what order. That needs a live resource (open checks 1, 3 and 5).

### How a delegation is matched

- **Both halves.** A call goes to Clubhouse only when both of these have arrived:
  - its arguments frame on the control socket;
  - `response.done` for the same `response_id` on the data channel, with status `completed` and a `function_call` listing the same `call_id`, named `ask_clubhouse`.
    - If that item has an `id`, it must equal the arguments' `item_id`.
    - The item's own `status` must be exactly `completed`, as well as the response's. A missing status, an unknown one, `in_progress` or `incomplete` withholds the call.
    - An `id` or `status` that is present but unusable (`null` or not text) makes the frame malformed, which ends the call.

  The two may arrive in either order. A call whose arguments come alone is not delivered, because they can belong to a response that is later cancelled or cut short.
- **Withheld quietly; the call goes on.** A call whose response ended `cancelled`, `incomplete`, `failed` or with any other status is withheld for good, even if its arguments arrive later.
- **Refused; the call ends** (`other`):
  - a completed response that doesn't list the call;
  - a call listed under a different response or item;
  - any tool name other than `ask_clubhouse`, in either half;
  - a call whose two halves don't meet within 10 s.
- **Waits for the words.** A matched call waits for every person transcript that is still pending when it matches, so the request carries the person's words.
  - A transcript counts as pending from its `speech_started` (by `item_id`) or its first delta until its `.completed` text.
  - A `speech_started` without `item_id` can't be tied to its words, so it ends the call. Taking it would deliver a call before words nobody could wait for.
  - A call waits behind earlier matched calls. Speech that starts after the match doesn't hold it.
  - If the words don't finish within 10 s, the call ends (`other`).
  - If a person's transcription `.failed` while any call is still matching or waiting for words, the call ends (`other`, `words lost`). That call's response may have begun before the words were lost, so it would reach Clubhouse without them, whichever half arrived first. A transcript that has failed no longer holds later calls.
- **Never twice.** Every `call_id` is remembered for the whole call, in whatever stage: matching, waiting, open, answered, withheld or refused. A repeat of either half, or the same call under another response, is dropped.
- **No reuse of a retired response.** Every finished response is remembered for the whole call (up to 1024), with its status and the calls it listed.
  - Arguments that name a completed response which didn't list their call are refused.
  - A repeat of a retired response with another status, or listing a call it didn't list before, is refused. Both end the call.
  - An identical repeat is dropped.
- **Not proof of which words asked.** The words a call waits for are the person transcripts this adapter has seen pending: speech it saw start, and deltas it saw. That is not an authoritative link between an utterance and a tool call.
  - **Late words aren't held for.** If no speech or delta arrived before the match, the call goes out at once, and words that arrive later (late recognition) are passed on after it as an ordinary transcript.
  - **Late words open nothing.** They never open, answer or approve anything here.
  - **Owner dependency.** For Azure, no transcript authorizes an approval or consent, whenever it arrives. The owner's bridge must also not let a transcript that follows a delegation count as that request's words. This is an enablement dependency for the voice backends' owner (checklist item 6).
- **No approval from words.** Nothing in a transcript, the arguments or any frame's text opens, answers or approves anything.

### Transcripts

- **Identity.** Each transcript is identified by speaker, `item_id` and `content_index`. An absent index is read as 0.
- **No repeats after the final text.** A delta after the final text, or a second final text, is dropped. A final text is passed on only when no words came as deltas. Empty deltas don't count as words.
- **Repeats before the final text.**
  - **With an `event_id`.** When a delta carries `event_id` (optional on every server event in the SDK; not in the reference's tables for these events), a delta repeating an id already seen for that transcript is dropped and logged once, without its words. The same words under a new id are kept: words said twice are not repeats. Text is never compared to drop a delta.
  - **Without an `event_id`.** There is no identity, so a repeated delta can't be told from words said twice. It is passed on. The final-text check below is the only protection the adapter offers, and it acts only after the fact.
- **The final text must agree with the deltas.** When a transcript's words came as deltas, its final text must equal what the deltas said, ignoring surrounding space.
  - **The person's words.** If they differ (a delta lost, repeated or revised), the call ends (`other`).
    - **What is withheld.** Only a delegation still gated on that observed transcript (matched, waiting for its words) is withheld, because the call ends before it goes out.
    - **Nothing is recalled.** That includes:
      - deltas already passed on, which go out as they arrive, before the final text;
      - transcripts from earlier;
      - any delegation already emitted, including one that went out before late recognition of its words.
    - **The end is the only signal.** When the final text disagrees, the call ending is the only signal. It may come after a listener has already acted on the deltas.
    - **What this guarantees.** Text integrity, and only for a still-gated delegation: it never goes out once its observed words are contradicted. It doesn't guarantee that anyone reading the transcript saw words the final text agrees with. It doesn't guarantee that a delegation emitted earlier (no observed words pending, or late recognition) carried the right words.
    - **Not authorization.** Agreement between deltas and final text never authorizes an approval or consent (checklist item 6).
  - **The voice's words.** These are only shown, so a difference is logged once and the call goes on.
  - **No words in logs.** The difference is never logged with the words.
- **Bad frames end the call** (`other`, logged by kind):
  - a frame that isn't JSON, or is over 1 MiB;
  - a known event without the ids it needs: a transcript without `item_id`, arguments without `call_id`, `item_id` or `response_id`, or a `response.done` without `response.id`;
  - a `speech_started` or `.failed` transcription without `item_id`;
  - an unusable id or content index, or a listed call's `id` or `status` that is present but unusable (`null` included).

  Dropping such a frame could lose a transcript's end or a call's identity.

### Limits (each ends the call, logged as fixed text, before any id is forgotten)

| What | Limit |
|---|---|
| Call ids remembered per call | 256 |
| Calls matching, waiting or open at once | 8 |
| Transcripts remembered per call | 4096 |
| Transcripts streaming at once (deltas in, no final text) | 64. A transcript's deltas and event ids are forgotten once its final text is in. |
| Event ids per streaming transcript | 4096 |
| Words per streaming transcript | 16,384 UTF-16 code units (JavaScript string length, not bytes). |
| What the streaming tables can hold | The tables are emptied as each transcript's final text arrives. Under the caps they can hold at most:<br>• 64 × 4096 = 262,144 event ids of up to 128 code units each, so 33,554,432 code units of id text. Ids are limited to `[A-Za-z0-9_-]`.<br>• 64 × 16,384 = 1,048,576 code units of transcript text.<br>These are code-unit counts under the length limits, not measured or total heap sizes: how strings, sets and maps are stored, and their overhead, depends on the JavaScript engine. |
| Events held between create and attach | 64 |
| Finished responses remembered per call, with the calls each listed | 1024. Each response's list holds at most 256 entries, so across all lists there are up to 1024 × 256 = 262,144 memberships under these separate caps. The entries reuse the call records' own id strings, so they refer to at most 256 distinct id strings (one per call record, capped at 256). That bounds the distinct strings, not the number of memberships. |
| Frame size | 1 MiB (ws `maxPayload` on the control socket; checked again on the data channel). |

### Failures

- **A send that isn't taken.**
  - If the port throws on an interim answer, or on the first frame of a final one, the call ends as `connection_lost` and `answer()` throws `send_failed`. Nothing of that answer went out.
  - If `function_call_output` went out but `response.create` was not taken, the outcome is uncertain. The call emits `{ type: 'error', code: 'answer_uncertain' }`, ends as `other`, and `answer()` throws `answer_uncertain`. The request is closed when its output is sent, so nothing is ever resent.
- **Fixed text only.** Errors and log lines carry fixed text and short codes. They never include an exception's name, text or cause, a port or socket error, or a listener's error.
- **A failed start.**
  - If a socket listener can't be registered, the start fails as `create_failed`, and the socket and channel are released.
  - If the call ends during the start (the channel closes, a frame is unusable, or anything else ends it), the start fails at once with "The voice connection closed before the call started." That includes an end while the credential is still being fetched.
  - The control socket's open, message and close callbacks that arrive after that write and deliver nothing.
- **Late subscribers.** An `onClosed` listener added after the end hears that end at once, once.
- **What `close()` guarantees.** Ending a call:
  - closes main's control socket;
  - calls the port's `close()` once;
  - stops every timer;
  - drops every later frame from either channel.

  It does **not** guarantee that the renderer closed its peer connection or microphone, or that Azure stopped the session. Those belong to the owner's port and renderer (checklist below) and to Azure.

## What it needs from its owner (proposed contract)

Each of these is owned outside this adapter, so none is changed here.

1. **The data channel port.** `dataChannel(media) => AzureVoiceLiveDataChannel | null`, one per call. It has five methods:
   - `onFrame(listener)`: relays each text frame the renderer receives on `voice-live-events`, unchanged.
   - `send(frame)`: sends a text frame on the channel. It throws, having sent nothing, when it can't take the frame now.
   - `onOpen(listener)`: fires when the channel opens, or at once if it already has.
   - `onClosed(listener)`: fires when the channel closes, fails to open or the renderer goes away, or at once if that already happened.
   - `close()`: stops the relay between main and the renderer.

   To build it, the owner needs these pieces:
   - **Renderer** (`src/renderer/features/dispatcher/voice/voice-call.ts`): today it makes no data channel. It would call `createDataChannel('voice-live-events')` before `createOffer()`, so that the offer negotiates the channel. It would also relay frames both ways.
   - **IPC and preload:** a per-call channel pair. Main must also check that each frame comes from the window that started the call.
   - **The media contract** (`src/shared/voice.ts`, `VoiceMediaOffer`): it needs a way to say that the offer carries a data channel. Otherwise the factory can't tell, and today it refuses.
   - **Approval boundary:** the person's transcript would come through the renderer instead of the backend's own socket.
     - For Azure it must not reach any approval or consent path. Voice approvals stay off for this backend (checklist item 6).
     - The owner should review the new route against the approval boundary.
   - **Ordering:** a delegation arrives on the control socket and the transcript on the data channel, and nothing orders the two. The adapter holds a matched call until the person's pending words are in (see "How a delegation is matched"). The port must deliver frames in the order the renderer received them, or close.
   - **Fail closed:** the adapter ends the call as `connection_lost` if the channel closes, or if it hasn't opened 15 s after attach. A call never carries on without its transcripts.
   - **Credential time limit:** the credential function gets 15 s. After that, the start is refused as `no_key` and the channel is released.
   - **Flow control the port must provide:**
     - Refuse or close on a frame over 1 MiB in the renderer, before IPC.
     - Bound the frames in flight between renderer and main, and close the channel rather than drop one silently. The adapter treats a missing transcript end or call as fatal only when it can see it.
     - Make `send()` throw rather than queue without limit when the channel's `bufferedAmount` is high.
     - Never deliver a frame after `onClosed` fired or `close()` was called.
2. **Price, standby and key source.** Every value in the current `VoiceBackendInfo` contract has to be a fixed number or name. Voice Live has none of these to give, so the adapter's type `AzureVoiceLiveOwnerFields` leaves them to the owner, and its source never names them (the boundary test checks this).
   - **Contract.** `src/shared/voice.ts:79-85` declares `activePerMin`, `standbyPerMin`, `pricingSource` and `standbyAfterS` as plain numbers and strings, and `:331` `VoiceProviderStatus.activePerMin` likewise. None of them can mean "unknown" or "per token". A union such as `pricing: { kind: 'per_minute', activePerMin, standbyPerMin } | { kind: 'per_token_unpublished', source }`, with an optional standby, would let them.
   - **UI.**
     - `src/renderer/features/settings/DispatcherVoiceSection.tsx:185` prints "About $X/min while active".
     - `src/renderer/features/dispatcher/voice/VoiceDisclosure.tsx:30,50` prints the per-minute cost and "dropping to $Y a minute" after `standbyAfterS`.
     - Both need wording for "billed per token, no estimate".
   - **Usage meter.** `src/main/services/voice/usage.ts:67` prices with `VOICE_BACKEND` (GPT-Live) only.
   - **Idle end.** `src/main/services/voice/voice-session-service.ts:187` passes `standbyAfterS` as the idle timeout. Voice Live never reports standby, so Clubhouse's "end after 5 minutes in standby" rule never fires. A Clubhouse-side idle end would be needed.
   - **Key source.** `VoiceKeySource` (`src/shared/voice.ts:20-24`) can only name an environment variable, so it can't describe an `az login` sign-in.
   - **Until the contract changes,** the owner must not wire this backend. Passing 0 or any other made-up figure would show a fabricated price.
3. **Settings, the credential function and error mapping.** The owner supplies the endpoint, the model and a function that returns an `AzureVoiceCredential` (`entraToken` or `apiKey`). The owner also registers the `voice:azure` log namespace.
   - `src/main/ipc/voice-handlers.ts` passes on only `LiveSessionError` and `VoiceServiceError` codes. An `AzureVoiceLiveError` would reach the renderer as `failed`.
   - `not_supported`, `not_attached` and `bad_delegation` are not in `VOICE_START_ERROR_CODES`, so the owner needs to map them.

## Setup steps for the person, once wired

1. **Create a resource.** Create a Microsoft Foundry resource (kind `AIServices`) and note its endpoint, `https://<name>.services.ai.azure.com/`. Voice Live needs no deployment: the model is chosen with `model=`. Check that your region offers Voice Live ([regions](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live)).
2. **Choose a model.** Use one from the overview's table, for example `gpt-realtime` or `gpt-realtime-mini`. The model sets the price tier.
   - Don't use `azure-realtime`. It speaks only in its own `azure-realtime-native` voices.
3. **Sign in or use a key.** Choose one:
   - **Microsoft Entra.** Assign yourself **Cognitive Services User** and **Foundry User** on the resource, then run `az login`. The token's scope is `https://ai.azure.com/.default`.
   - **Resource key.** Use the resource's key.

## How it handles the credential

- **Headers only.** The credential is sent as `Authorization: Bearer <token>` (Entra) or `api-key: <key>`, never in the URL.
- **Azure hosts only.** It is sent only to `https://*.services.ai.azure.com` or `https://*.cognitiveservices.azure.com`.
- **Wrapped.** `AzureVoiceCredential` prints, inspects and serializes as `[redacted]`, and has no method that returns its value. A module-private WeakMap holds the value, and only this module reads it, to build the header.
- **Nothing leaks.** No credential, provider error text, SDP or audio reaches an event, a log line or an error.
- **No other access.** The module reads no environment, runs no `az`, makes no fetch, and imports no approval, consent or Dispatcher module.

## Owner checklist before this backend is registered

Every item below belongs to the owner of the voice backends, the renderer and IPC. None can be done in this adapter's four files, and the adapter stays unregistered and failing closed until each is in place and reviewed.

1. **One call per port, bound to its sender.**
   - Bind each port to the window and webContents that made the offer, a per-call id, and a session generation that changes whenever a call starts.
   - Bind it to the media of the offer it was made for. A port must never be reused for another call or window.
   - Ignore any frame or callback carrying a stale generation, or coming from another sender or a reloaded window. Never pass it on.
2. **Ingress limits and backpressure.** These are the flow-control points under item 1 of "What it needs from its owner": a frame cap before IPC, bounded in-flight frames that close rather than drop, `send()` that throws on backpressure, in-order delivery, and nothing after close.
3. **Real teardown.** When the call ends (`close()` on the port, a closed window, a reload or a crash), the renderer must:
   - stop every microphone track;
   - close the peer connection and the data channel;
   - release the port.

   Verify this on the devices, not only in mocks. The adapter's `close()` stops relaying and closes the control socket; it can't stop the microphone.
4. **A provider-aware notice.** The current v2 disclosure (`VOICE_DISCLOSURE_VERSION = 2`, `src/shared/voice.ts:222`; `src/renderer/features/dispatcher/voice/VoiceDisclosure.tsx`) names OpenAI, its host key and its per-minute rates. Azure needs its own notice, naming Microsoft Azure, the person's subscription, per-token billing with no estimate, and Entra or key sign-in.
   - **The acceptance names what was accepted.** It records the provider and that notice's identity: a provider id plus a notice version, or a hash of the notice's content. Bumping one shared version is not enough. When a client can switch providers, a shared version would carry acceptance from one provider to the other.
   - **A start is refused** unless the selected provider's current notice was accepted.
   - **The notice is built from the selected provider,** never from a fixed one.
   - **Every client enforces it per provider:** desktop, Annex and phone.
   - **A change during consent.** If the provider or its context (endpoint, model, sign-in kind, notice content) changes while a start is waiting for consent, that consent doesn't apply. The start is refused or asks again for the notice now in force. Only a notice actually shown and accepted for the current provider and context counts.
   - **No key material** in the binding, the acceptance record or any log.
   - **Evidence cases:**
     - Switching from provider A to B shows B's notice, and B can't start until it is accepted.
     - Switching back to A doesn't ask again while A's notice is unchanged.
     - Changing one provider's notice content asks again for that provider only.
     - Changing the provider or context while a start awaits consent doesn't start with the old consent.
     - Each of these holds on every client that can switch.
5. **Price, standby, key source and error mapping:** see items 2 and 3 of "What it needs from its owner".
6. **The approval boundary.** The owner should review the transcript's new route through the renderer against `test/voice-approval-boundary.test.ts`. Nothing in this adapter approves anything.
   - **Not proof of the asking words.** The adapter's "waits for the words" holds only for words it has already seen pending. It is not authoritative utterance-to-tool correlation.
   - **No spoken approval or consent for Azure.** No transcript authorizes an approval or consent: not a delta, not a final text, and not their agreement.
     - Approvals and consent are tap-only, on the existing trusted UI, and each is bound to the specific request, provider and context it was shown for.
     - Voice approvals (the consent arbiter's spoken yes) must be off for this backend. There is no way to switch them off today: `src/main/services/voice/voice-session-service.ts` creates a `ConsentArbiter` for every session (`new ConsentArbiter(session)`), whatever the backend, and `VoiceBackendInfo` has no per-backend setting. The owner needs to add a per-backend switch, with Azure off, before enabling it.
     - Transcript consistency (above) supports text integrity only.
   - **Late words authorize nothing.** A transcript that arrives after a delegation, including late recognition, can't authorize anything, and must not count as that request's words.
   - **Deltas can't be recalled.** The adapter passes person deltas on as they stream. When the final text disagrees, it can only end the call, and by then a listener may already have shown or used the deltas. Showing them is fine; acting on them for approval or consent is never allowed.
     - **The alternative, for text integrity.** The adapter could hold person deltas until the final text, so only agreed words are ever shown. That is the owner's choice: it gives up streaming the person's words, and it still authorizes nothing.
   - **Required before enabling.** The bridge and the consent arbiter must enforce all of this before Azure is enabled.
7. **Keep it disabled until then.** Azure stays unregistered and `create()` refuses `not_supported` without a port. The existing GPT-Live and phone work stays independent of it.

## Open checks (need a live resource; nothing here has been run against Azure)

1. Whether the data channel accepts `conversation.item.create` and `response.create`. The guide says the data channel is for client events, but names none of them.
2. Whether `response.create` with `pre_generated_assistant_message` is accepted while a function call is still waiting for its output.
3. **Matching a delegation.** Whether `response.done` on the data channel lists each `function_call` with `call_id` and `name`, with or without `id`, and how long after the control socket's arguments it arrives. If it doesn't list them, every delegation is refused or times out, which fails closed.
4. **The summarised reference fields.** The reference's own `RealtimeResponse` status and function-call item tables were read only through a summary. The SDK pages cited above are what this relies on. Confirm against a live frame that `response.done` items carry `status: "completed"`, and whether frames carry `event_id`.
5. Whether every `speech_started` item gets a `.completed` or `.failed` transcription, and on which channel `.failed` arrives. A person item that gets neither, or whose `.failed` comes on the control socket, stays pending for the rest of the call. Every later delegation in that call then waits on it, and the 10 s limit ends the call.
6. The MAI voice version. The Voice Live how-to gives `en-US-Harper:MAI-Voice-2-Flash`, but the MAI voices page lists only `2.1` models.
7. Final answers are reworded by the model, not read as given. A line that must be read word for word relies on the instructions saying so.
8. No hang-up call is documented. `close()` closes the control socket, and the renderer must close its peer connection (checklist item 3).
9. An `rtc.call.error` after the start is passed on only as an `error` event. Whether Azure then closes the socket is not documented.
10. How often a person's final text differs from their deltas, beyond surrounding space (punctuation or casing rewrites, say). Each difference ends the call, so frequent rewrites would end calls. Whether frames carry `event_id` decides whether repeated deltas can be dropped before the final text.

## Sources

All read 2026-12-07; dates are each page's last update.

- Voice Live WebRTC, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-webrtc
- Voice Live how-to, updated 2026-12-01: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to
- Voice Live API reference 2026-07-15, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15 (includes "Smart turn detection and WebRTC remain in preview")
- `@azure/ai-voicelive` JS SDK reference: https://learn.microsoft.com/en-us/javascript/api/@azure/ai-voicelive/
  - `ClientEventSessionUpdate`, `ClientEventResponseCreate` and `ServerEventResponseFunctionCallArgumentsDone`, each updated 2026-05-25.
  - `ResponseFunctionCallItem`, `ResponseItemStatus`, `VoiceLiveResponse`, `ResponseStatus` and `ServerEventResponseDone`, each updated 2026-05-25, and `ServerEvent`, updated 2026-08-14, each read verbatim 2026-12-07: …/responsefunctioncallitem, …/responseitemstatus, …/voiceliveresponse, …/responsestatus, …/servereventresponsedone and …/serverevent.
- Voice Live overview and FAQ, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live and …/voice-live-faq
- MAI voices, updated 2026-10-01: https://learn.microsoft.com/azure/ai-services/speech-service/mai-voices
- Speech pricing: https://azure.microsoft.com/pricing/details/speech/ (Voice Live tiers billed per million tokens; no figures render without the page's scripts)
