# Azure Voice Live voice backend (experimental, not wired, fails closed)

`src/main/services/voice/azure-voice-live-backend.ts` adds Azure Voice Live as a `VoiceBackend` (#5080). It is for people whose accounts are Microsoft or Copilot only. The Dispatcher keeps running on its CLI, and the voice comes from the person's own Azure subscription, billed by Azure. Azure Voice Live is a cloud service, so it works the same on macOS, Windows and Linux.

This module is **not registered or wired**, and it **fails closed**. `create()` refuses with `not_supported` until the owner of the voice backends supplies the renderer's data channel. The section "What it needs from its owner" below describes that channel. The `not_supported` refusal comes before any credential is fetched or any connection is opened. Without the data channel, a call would get no transcripts and could send no answers, so the adapter never starts one.

## Microsoft's catalog vs. what this adapter supports

| | Microsoft offers (catalog) | This adapter supports |
|---|---|---|
| Transport | WebSocket `/voice-live/realtime`; WebRTC `/voice-live/realtime/calls` (preview) | WebRTC only. A control WebSocket from main, plus the renderer's data channel through the owner's port. |
| Voices | 600+ Azure voices; HD voices; MAI voices `*:MAI-Voice-2.1` and `*:MAI-Voice-2.1-Flash` (MAI voices page); `azure-realtime-native` voices | `en-US-AvaNeural` (default), `en-US-AvaMultilingualNeural`, `en-US-Ava:DragonHDLatestNeural` and `en-US-Harper:MAI-Voice-2-Flash`. These are the only names a Voice Live page gives for a session. Any other name falls back to the default. |
| Transcription | `azure-speech`, `mai-transcribe(-2)`, `gpt-4o-*-transcribe`, `whisper-1` | `mai-transcribe-2`, which the reference lists for every model. |
| Delegation | Function calling, including asynchronous calls | One tool, `ask_clubhouse`, with no parameters. Its call is read from the control socket (`response.function_call_arguments.done`). |
| Final answer | `conversation.item.create` (`function_call_output`) + `response.create` | Sent on the data channel. |
| Interim answer | `response.create` with `pre_generated_assistant_message` | Sent on the data channel. |
| Announce (speak unprompted) | Not documented for a WebRTC call | **Not offered.** `supportsAnnounce: false`, and sessions have no `announce()`. |
| Stop speech | `response.cancel`; `output_audio_buffer.clear` (avatar mode only) | **Not offered.** `supportsCancelSpeech: false`, sessions have no `cancelSpeech()`, and neither frame is ever sent. |
| Speech start, transcripts | `input_audio_buffer.speech_started`, transcription and transcript events (data channel) | Read from the data channel only. The same events on the control socket are dropped and logged. |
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
    - `response.function_call_arguments.done` (only `call_id` and `name` are used; `arguments` is never read)
  - The `rtc.call.*` frames appear only in the guide's sample code. Neither the API reference nor the SDK types include them.
- **Data channel `voice-live-events`, in the renderer.** The guide says: "To send and receive non-audio client and server events and response metadata, use the WebRTC peer connection's data channel." It "carries voice activity, response lifecycle, and transcription events".
  - Main reads these frames, relayed by the owner's port:
    - `input_audio_buffer.speech_started`
    - `conversation.item.input_audio_transcription.delta` and `.completed`
    - `response.audio_transcript.delta` and `.done`
  - Main sends only these frames:
    - `conversation.item.create`: `{ item: { type: "function_call_output", call_id, output } }`
    - `response.create`: either `{}`, or `{ response: { pre_generated_assistant_message: { type: "message", role: "assistant", content: [{ type: "text", text }] } } }`

The client frame shapes match the Voice Live API reference 2026-07-15 (updated 2026-11-30). The reference spells out `function_call_output` with `call_id` and `output`, and `pre_generated_assistant_message` as one text part with role `assistant`. The function call's `name` is in the SDK's `ServerEventResponseFunctionCallArgumentsDone` type but not in the reference, so a call that has no name is taken as a call to the only tool.

## What it needs from its owner (proposed contract)

Each of these is owned outside this adapter, so none is changed here.

1. **The data channel port.** `dataChannel(media) => AzureVoiceLiveDataChannel | null`, one per call. It has four methods:
   - `onFrame(listener)`: relays each text frame the renderer receives on `voice-live-events`, unchanged.
   - `send(frame)`: sends a text frame on the channel, and throws when it can't.
   - `onOpen(listener)`: fires when the channel opens, or at once if it already has.
   - `onClosed(listener)`: fires when the channel closes, fails to open or the renderer goes away, or at once if that already happened.
   - `close()`: stops the relay.

   To build it, the owner needs these pieces:
   - **Renderer** (`src/renderer/features/dispatcher/voice/voice-call.ts`): today it makes no data channel. It would call `createDataChannel('voice-live-events')` before `createOffer()`, so that the offer negotiates the channel. It would also relay frames both ways.
   - **IPC and preload:** a per-call channel pair. Main must also check that each frame comes from the window that started the call.
   - **The media contract** (`src/shared/voice.ts`, `VoiceMediaOffer`): it needs a way to say that the offer carries a data channel. Otherwise the factory can't tell, and today it refuses.
   - **Approval boundary:** the person's transcript, which feeds the consent arbiter's voice approvals, would come through the renderer instead of the backend's own socket. The owner should review that change against the approval boundary.
   - **Ordering:** a delegation arrives on the control socket and the transcript on the data channel, and nothing orders the two. The bridge may need to wait for the person's transcript to finish before it reads the request.
   - **Fail closed:** the adapter ends the call as `connection_lost` if the channel closes, or if it hasn't opened 15 s after attach. A call never carries on without its transcripts.
   - **Credential time limit:** the credential function gets 15 s. After that, the start is refused as `no_key` and the channel is released.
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

## Open checks (need a live resource; nothing here has been run against Azure)

1. Whether the data channel accepts `conversation.item.create` and `response.create`. The guide says the data channel is for client events, but names none of them.
2. Whether `response.create` with `pre_generated_assistant_message` is accepted while a function call is still waiting for its output.
3. The order in which a delegation (control socket) and the person's final transcript (data channel) arrive.
4. Whether the function call's `name` is present. The SDK type has it and the reference doesn't.
5. The MAI voice version. The Voice Live how-to gives `en-US-Harper:MAI-Voice-2-Flash`, but the MAI voices page lists only `2.1` models.
6. Final answers are reworded by the model, not read as given. A line that must be read word for word relies on the instructions saying so.
7. No hang-up call is documented. `close()` closes the control socket, and the renderer closes its peer connection.
8. An `rtc.call.error` after the start is passed on only as an `error` event. Whether Azure then closes the socket is not documented.
9. A final answer's request is closed once `function_call_output` is sent, even if the `response.create` after it fails. Sending the output again would duplicate it.
10. A whole transcript without an `item_id` is dropped. The reference gives every transcription event an `item_id`.

## Sources

All read 2026-12-07; dates are each page's last update.

- Voice Live WebRTC, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-webrtc
- Voice Live how-to, updated 2026-12-01: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to
- Voice Live API reference 2026-07-15, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15 (includes "Smart turn detection and WebRTC remain in preview")
- `@azure/ai-voicelive` JS SDK reference: https://learn.microsoft.com/en-us/javascript/api/@azure/ai-voicelive/
  - `ClientEventSessionUpdate`, `ClientEventResponseCreate` and `ServerEventResponseFunctionCallArgumentsDone`, each updated 2026-05-25.
- Voice Live overview and FAQ, updated 2026-11-30: https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live and …/voice-live-faq
- MAI voices, updated 2026-10-01: https://learn.microsoft.com/azure/ai-services/speech-service/mai-voices
- Speech pricing: https://azure.microsoft.com/pricing/details/speech/ (Voice Live tiers billed per million tokens; no figures render without the page's scripts)
