# Azure Voice Live voice backend

`src/main/services/voice/azure-voice-live-backend.ts` adds Azure Voice Live as a `VoiceBackend` (#5080, originally #5194). It is for people whose accounts are Microsoft or Copilot only. The Dispatcher keeps running on its CLI, and the voice comes from the person's own Azure subscription, billed by Azure. Azure Voice Live is a cloud service, so it works the same on macOS, Windows and Linux.

`src/main/services/voice/azure-voice-wiring.ts` offers this backend whenever Voice (`voiceDispatcher`) is on. Voice left Experimental for v1.0: a missing key means on, a saved false stays off, in every build. The old `voiceAzureLive` switch is gone and a saved value is ignored, so a leftover false can't hide Azure. Offered only makes Azure a provider choice; GPT-Live stays the default provider, and Clubhouse never selects Azure, creates or changes Azure resources, or calls Azure until you choose it and start a call and `src/main/services/voice/voice-data-port.ts` supplies the per-call desktop WebRTC data channel. The adapter itself still **fails closed**: `create()` refuses with `not_supported` before any credential is fetched or any connection is opened whenever no per-call data port is supplied (including paired-device / phone v1 calls, which remain unavailable in this preview). The wiring exposes only two voices from the adapter's catalog: `en-US-AvaNeural` (default) and `en-US-Harper:MAI-Voice-2-Flash`.

## Microsoft's catalog vs. what this adapter supports

| | Microsoft offers (catalog) | This adapter supports |
|---|---|---|
| Transport | WebSocket `/voice-live/realtime`; WebRTC `/voice-live/realtime/calls` (preview) | WebRTC only. A control WebSocket from main, plus the renderer's data channel through the owner's port. |
| Voices | 600+ Azure voices; HD voices; MAI voices `*:MAI-Voice-2.1` and `*:MAI-Voice-2.1-Flash` (MAI voices page); `azure-realtime-native` voices | Adapter defines four names; Clubhouse wiring exposes two: `en-US-AvaNeural` (default) and `en-US-Harper:MAI-Voice-2-Flash`. Any other name falls back to the default. |
| Transcription | `azure-speech`, `mai-transcribe(-2)`, `gpt-4o-*-transcribe`, `whisper-1` | `mai-transcribe-2`, which the reference lists for every model. |
| Delegation | Function calling, including asynchronous calls | One tool, `ask_clubhouse`, with no parameters. Delivered only when both channels agree. The control socket's `response.function_call_arguments.done` (`call_id`, `item_id`, `response_id`) must match the data channel's `response.done` for that response, with status `completed` and a `function_call` in `output` with that `call_id` named `ask_clubhouse`. Anything else is withheld or refused. See "How a delegation is matched". |
| Final answer | `conversation.item.create` (`function_call_output`) + `response.create` | Sent on the control socket (#5301). `response.create` waits while another response is active. |
| Interim answer | `response.create` with `pre_generated_assistant_message` | Sent on the control socket. While a response is active, only the latest waits. |
| Announce (speak unprompted) | Not documented for a WebRTC call | **Not offered.** `supportsAnnounce: false`, and sessions have no `announce()`. |
| Stop speech | `response.cancel`; `output_audio_buffer.clear` (avatar mode only) | **Not offered.** `supportsCancelSpeech: false`, sessions have no `cancelSpeech()`, and neither frame is ever sent. |
| Speech start, transcripts | `input_audio_buffer.speech_started`, transcription and transcript events (data channel) | Speech start from the data channel only. Transcripts from either channel, each tracked by `item_id` and `content_index`, with deltas from one channel per transcript. |
| Errors, expiry | `error`, `rtc.call.error` (control socket); `expires_at` on `session.created`/`session.updated` | Read from the control socket only, as a short code. A drop after `expires_at` reads as `expired`. |
| Billing | Per token, in Pro, Standard and Lite tiers set by the model. No price per minute is published. | States no price at all. See "Price, standby and key source". |
| Standby, usage seconds, close reason | Not documented | Adapter reports no standby; Clubhouse enforces a Clubhouse-side inactivity end (`VOICE_STANDBY_END_MINUTES = 5` quiet minutes) as a cost guard. |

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
  - Main sends no frames here. Until #5301 it sent its answers here, and on a live call none was spoken. These now go on the control socket:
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

## How Clubhouse wires this adapter (owner contract)

The adapter itself stays narrowly scoped (`test/azure-voice-backend-boundary.test.ts`). Clubhouse's enablement wiring supplies each piece outside the adapter:

1. **Per-call data channel port (`src/main/services/voice/voice-data-port.ts`, `voice-handlers.ts`, `voice-call.ts`).**
   - `dataChannel(media) => AzureVoiceLiveDataChannel | null` allocates one single-use port per desktop call during `voice:prepare`, bound to `{ senderId, windowId, generation, mediaDigest, sessionId }`.
   - `voice-call.ts` creates `voice-live-events` BEFORE `createOffer()` and relays text frames strictly in order with 1 MiB size bounds, in-flight frame limits, and `dc.bufferedAmount` backpressure (closing fail-closed rather than dropping).
   - Main checks sender, window, and port binding on every `open`, `frame`, `ack`, and `close`; nothing is delivered after `close()` or renderer/page leave.
   - Without a port (including paired-device / phone v1 calls), `create()` fails closed with `not_supported` before any credential request.
2. **Explicit pricing, Clubhouse-side idle end, and Entra-only key source (`src/shared/voice.ts`, `usage.ts`, `voice-session-service.ts`, `DispatcherVoiceSection.tsx`).**
   - `VoicePricingMode` (`'per-minute' | 'token' | 'unknown'`) with nullable rates ensures Azure (`pricingMode: 'token'`) displays `"price unknown"` and never `$0` or free.
   - `usage.ts` tracks seconds per provider (`byProvider`), reading legacy entries as `'gpt-live'`.
   - Because Voice Live documents no standby mode, `voice-session-service.ts` enables a Clubhouse-side inactivity timer on `VoiceUsageMeter` reusing `VOICE_STANDBY_END_MINUTES` (5 quiet minutes), reset on `speech_started`, `transcript`, and `delegation` events, ending quiet Azure calls with `reason: 'idle'`.
   - `VoiceKeySource` includes `{ source: 'entra', command: 'az login' }`, with distinct UI states for `"Azure CLI not found"` vs `"Needs sign-in"`.
3. **Settings, Entra credential provider, error mapping, and `voice:azure` log namespace (`azure-voice-wiring.ts`, `azure-cli-token.ts`, `voice-handlers.ts`).**
   - Offered whenever `voiceDispatcher` is on; a saved `voiceAzureLive` is ignored since v1.0. Offered is not selected: GPT-Live stays the default.
   - Spend guard: on a host with `voiceAzureLive` saved false, an Azure choice saved in preview doesn't count (calls use GPT-Live) until Azure is picked again, which records `providerChoiceVersion` in `voice-settings.json`. Neither the flag nor the saved provider is rewritten.
   - Entra-only via `az account get-access-token --scope https://ai.azure.com/.default --output json` resolved through Clubhouse's existing CLI PATH/login-shell helpers (and safe fixed-args `az.cmd` on Windows). No API keys or automatic fallback to legacy scopes.
   - `voice-handlers.ts` maps `AzureVoiceLiveError` codes cleanly to fixed user-facing messages and `src/shared/log-namespaces.ts` registers `voice:azure`.
4. **Provider-aware disclosure & D1/D2 defaults (`disclosure.ts`, `voice-session-service.ts`, `annex-voice-broker.ts`).**
   - `VOICE_DISCLOSURE_VERSION` stays `2` so the paired-device (phone) v1 wire and existing GPT-Live acceptances remain unchanged.
   - Azure versions its own disclosure separately (`AZURE_VOICE_DISCLOSURE_VERSION = 1`), bound to `{ provider, version, noticeHash, intendedHost, session }`, requiring an explicit binding on accept, invalidating on notice or host change, and freezing/revalidating across async start (including across the call-context wait).
   - **D1(a):** Paired-device (phone) calls decline cleanly while Azure is selected (`availability.voice.enabled: false`, `providerAvailable: false`, reusing `calls_from_devices_off` with no new wire reason; `POST /session` returns `failed` (502) from the broker before any credential request, and the adapter's `create()` independently refuses with `not_supported` when called without a data port).
   - **D2(a):** Dispatcher call context is sent on Azure calls just like GPT-Live and is explicitly covered by Azure's disclosure notice.

## Setup steps for the person

1. **Create a resource.** Create a Microsoft Foundry resource (kind `AIServices`) and note its custom-subdomain `https://` endpoint, `https://<your-resource>.services.ai.azure.com/`. Voice Live needs no deployment: Clubhouse uses `model=gpt-realtime` at `/voice-live/realtime/calls?api-version=2026-07-15&model=gpt-realtime`. Check that your region offers Voice Live ([regions](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live)).
2. **Assign role & sign in with Microsoft Entra (no API keys).**
   - Assign yourself **Cognitive Services User** (and **Foundry User** if required by your resource RBAC) on the resource.
   - Install the Azure CLI (`az`) and run `az login` in your terminal.
   - Clubhouse acquires a bearer token strictly in main via CLI v2:
     `az account get-access-token --scope https://ai.azure.com/.default --output json`
     (single fixed scope `https://ai.azure.com/.default`, resolved through Clubhouse's CLI PATH/login-shell helpers, with no API-key fallback anywhere).
3. **Enable and configure in Clubhouse.**
   - In **Settings > Dispatcher > Voice**, check that **Voice** is on, then choose **Azure Voice Live**, enter your `https://<your-resource>.services.ai.azure.com` Foundry resource endpoint, save it, and review/accept the Azure Voice Live disclosure.
   - Paired-device (phone) calls are not available for Azure Voice Live.

### Nonsecret Dispatcher configuration

Once Voice and Azure Voice Live are enabled, an authorized caller can submit
one `update_voice_settings` request:

```json
{
  "azure_endpoint": "https://your-resource.cognitiveservices.azure.com/",
  "azure_tenant_id": "00000000-0000-0000-0000-000000000000",
  "provider": "azure-voice-live",
  "voice": "en-US-Harper:MAI-Voice-2-Flash"
}
```

Use the **resource endpoint**, not a project URL such as
`https://your-resource.services.ai.azure.com/api/projects/your-project`.
The existing endpoint validator permits only https custom-subdomain Foundry
resource hosts, without credentials, ports, paths, query strings or fragments.
The endpoint is normalized to its lower-case origin; the optional tenant is
normalized as a GUID. Omit either field to preserve it, or use `""` to clear
only that field (clearing the endpoint preserves an omitted tenant).

The existing `settings.app.write` grant applies, including Ask first with the
exact nonsecret arguments, approval binding, and a queued authorization recheck.
Invalid input neither asks nor writes. Endpoint, tenant, provider and voice are
saved together in one audited voice-settings write. `get_voice_settings` and
update results expose only `azure_config.configured`, `tenant_configured` and
`needs_config` when an endpoint is missing, never endpoint/tenant values.
Audit events record that these fields changed, not their values.

These tools never read credentials, authenticate, request tokens, manage Azure
resources, test/start calls, open the microphone or accept a disclosure.
An `AIServices` resource in a supported region such as `eastus2`, with an
advertised Voice Live endpoint, meets structural prerequisites only. Harper
availability, RBAC and authentication require separately permitted live
validation; they cannot be inferred from ARM GET or configuration status.

## How it handles the credential

- **Headers only.** The credential is sent as `Authorization: Bearer <token>` (Entra) or `api-key: <key>`, never in the URL.
- **Azure hosts only.** It is sent only to `https://*.services.ai.azure.com` or `https://*.cognitiveservices.azure.com`.
- **Wrapped.** `AzureVoiceCredential` prints, inspects and serializes as `[redacted]`, and has no method that returns its value. A module-private WeakMap holds the value, and only this module reads it, to build the header.
- **Nothing leaks.** No credential, provider error text, SDP or audio reaches an event, a log line or an error.
- **No other access.** The module reads no environment, runs no `az`, makes no fetch, and imports no approval, consent or Dispatcher module.

## Owner checklist (status in Clubhouse enablement)

1. **One call per port, bound to its sender — implemented (`src/main/services/voice/voice-data-port.ts`, `voice-handlers.ts`, `voice-call.ts`).**
   - Each port is allocated during `voice:prepare` before `createOffer()`, bound to `{ senderId, windowId, generation, mediaDigest, sessionId }`, single-use, and checked on every `open`, `frame`, `ack`, and `close`.
2. **Ingress limits and backpressure — implemented.**
   - 1 MiB frame size cap checked in renderer before IPC and again in main; strict sequence ordering; bounded inbound queue (closes fail-closed rather than dropping); outbound in-flight frame/byte backpressure (`send()` throws synchronously when full; renderer enforces `dc.bufferedAmount`); nothing delivered after close.
3. **Real teardown — implemented in `voice-call.ts` (live device verification still required).**
   - Every end path stops every microphone track, closes the data channel and `RTCPeerConnection`, removes IPC listeners, and closes main's port. Verify on real hardware during live testing.
4. **Provider-aware notice and consent binding — implemented (`src/shared/voice.ts`, `disclosure.ts`, `VoiceDisclosure.tsx`, `voiceCallStore.ts`, `DispatcherVoiceSection.tsx`).**
   - `VOICE_DISCLOSURE_VERSION` stays `2` so the paired-device (phone) v1 wire and existing GPT-Live acceptances remain untouched.
   - Azure versions its own notice separately (`AZURE_VOICE_DISCLOSURE_VERSION = 1`), bound to `{ provider, version, noticeHash, intendedHost, session }`, requiring an explicit binding on accept, invalidating on notice or host change, and freezing/revalidating across async start. No secrets appear in consent keys, disk files, IPC, or logs.
5. **Explicit pricing, per-provider usage, Entra-only auth, error mapping, and `voice:azure` log namespace — implemented.**
   - Explicit `pricingMode: 'per-minute' | 'token' | 'unknown'`; Azure stays `"price unknown"` (never `$0` or free).
   - `usage.ts` tracks seconds per provider (`byProvider`), reading legacy entries as `'gpt-live'`.
   - Entra-only via `az account get-access-token --scope https://ai.azure.com/.default --output json` with distinct `"Azure CLI not found"` vs `"Needs sign-in"` UI states; no API keys anywhere.
   - Clubhouse-side idle end (`VOICE_STANDBY_END_MINUTES = 5` quiet minutes via `VoiceUsageMeter`, reset on speech/transcript/delegation activity) guards Azure calls since Voice Live documents no standby mode.
6. **The approval boundary — implemented.**
   - `supportsVoiceApprovals: false` on Azure; `voice-session-service.ts` fails closed and never creates `ConsentArbiter` for Azure. Relay frames and transcripts can never confer approval or consent.
   - Utterance-to-delegation correlation remains a provider protocol limitation (no causal user-input `item_id` on Azure function calls); no heuristic correlation is added.
7. **Feature gating & paired-device calls — implemented.**
   - Gated behind `voiceDispatcher`; with Voice off, Azure appears nowhere and nothing is written.
   - Paired-device (phone) calls remain unavailable for Azure: the broker reports `availability.voice.enabled: false` (reusing `calls_from_devices_off`, no wire change) and declines `POST /session` with `failed` (502) before any credential request, while the adapter itself independently fails closed with `not_supported` when called without a data port.

## Open checks (need a live resource; nothing here has been run against Azure)

1. Whether the control socket accepts `conversation.item.create` and `response.create` and speaks the result (#5301). The data channel did not on a live call. No page names the channel for either.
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
