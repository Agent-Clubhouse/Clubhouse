# Azure Voice Live voice backend (experimental, not wired)

`src/main/services/voice/azure-voice-live-backend.ts` adds Azure Voice Live as a `VoiceBackend` (#5080). It is for people whose accounts are Microsoft or Copilot only. The Dispatcher keeps running on its CLI, and the voice comes from the person's own Azure subscription, billed by Azure. Azure Voice Live is a cloud service, so it works the same on macOS, Windows and Linux.

This module is **not registered or wired**. The owner of the voice backends adds it to `voice-backends.ts` and supplies its settings, credential source and Settings UI. Until then, nobody can select it.

## Setup steps for the person

Everything runs on the person's own Foundry resource. Clubhouse creates nothing and stores no secret.

1. **Create a resource.** Create a Microsoft Foundry resource (kind `AIServices`) in your subscription. Note its endpoint, for example `https://<name>.services.ai.azure.com/`. Voice Live needs no deployment: you choose the model per call with `model=` ([quickstart](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-quickstart)). Check that your resource's region offers Voice Live ([regions](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/regions?tabs=voice-live)).
2. **Choose a model.** Use one from the Voice Live overview's table, for example `gpt-realtime` or `gpt-realtime-mini`. The model sets the price tier (Pro, Standard or Lite).
   - Don't use `azure-realtime`. It speaks only in its own `azure-realtime-native` voices, and this backend sends Azure standard voices.
3. **Sign in or use a key.** Choose one:
   - **Microsoft Entra (recommended).** Assign yourself **Cognitive Services User** and **Foundry User** on the resource, then run `az login`. The token's scope is `https://ai.azure.com/.default`.
   - **Resource key.** Use the resource's key.
4. **Enter the settings in Clubhouse.** Once the backend is wired, enter the endpoint and model in Settings. Settings should show whether each value and the sign-in or key were found.

## How the backend works

- **Transport.** The renderer still makes the WebRTC offer. Main opens the control WebSocket at `wss://<resource>/voice-live/realtime/calls?api-version=2026-07-15&model=<model>` and sends `rtc.call.sdp.create` with the offer and the session settings. It returns the `sdp_answer` from `rtc.call.sdp.created` to the renderer. Audio goes over RTP between the renderer and Azure; main never holds it. The socket stays open as the control channel.
- **Auth.** The credential goes in a header only: `Authorization: Bearer <token>` for Entra, or `api-key: <key>`. It is never put in the URL. Only `https://*.services.ai.azure.com` and `https://*.cognitiveservices.azure.com` endpoints are accepted, so the credential can't be sent to any other host.
- **Session.** The session sends the instructions, the voice as `{ name, type: "azure-standard" }`, `turn_detection: { type: "server_vad" }`, `input_audio_transcription: { model: "azure-speech" }`, and one function tool, `ask_clubhouse`. The tool takes no parameters.
- **Delegation.** `response.function_call_arguments.done` for `ask_clubhouse` becomes a `delegation` with the `call_id` as its id. The function's arguments are never read.
- **Answers.**
  - A final answer is sent as a `conversation.item.create` (`function_call_output`), followed by `response.create`.
  - An interim answer and `announce()` speak exact text with `response.create` and `pre_generated_assistant_message`.
  - `cancelSpeech()` sends `response.cancel`.
- **Events.** These become neutral events: speech start, transcripts (deltas, or a whole transcript when no deltas came for its item), delegation, and errors with a short code only. Everything else is dropped, including audio, provider error text, usage and rate limits.
- **Ends.**
  - `close()` ends the call as `requested`.
  - A dropped control socket ends it as `connection_lost`, or as `expired` once the session's `expires_at` has passed.
- **Credential.** `AzureVoiceCredential.entraToken(token)` and `.apiKey(key)` wrap the value. Printing, inspecting or serializing the credential gives `[redacted]`. It has no method that returns the value: only this module reads it, to build the header.
- **What the module doesn't do.** It reads no environment, runs no `az`, makes no fetch, and imports no approval, consent or Dispatcher module. It never logs or emits the credential, provider error text, SDP or audio.

## What the owner wires

```ts
createAzureVoiceLiveBackend({
  config: () => ({ endpoint, model }) | null,                 // from settings; null when off or not set up
  credential: async () => AzureVoiceCredential | null,         // main only: az token or env key, wrapped
  log: (level, message, meta) => appLog('voice:azure', level, message, { meta }), // optional
});
```

- The `voice:azure` log namespace is not registered yet. Main owns `src/shared/log-namespaces.ts`.
- `create()` refuses with these codes:
  - `off`: no usable config.
  - `bad_offer`: the media offer is malformed.
  - `no_key`: no credential, or finding one failed.
  - `create_failed`: the socket failed, Azure refused, or 15 s passed with no answer.
  - `bad_answer`: Azure answered without a usable SDP.
- The offer is checked before a credential is fetched.

## Limitations and open checks

Nothing here has been run against Azure: everything was tested on mocks only. These need checking against a live resource before the backend is offered:

1. **Transcripts and speech start may not reach main.** The WebRTC page's tables put `input_audio_buffer.speech_started` and the transcription events on the browser's data channel, not on the control socket. The backend maps them if they arrive. If they don't, the bridge never hears the person's words or a barge-in, so delegations would carry no request.
   - Possible fixes: the renderer forwards data-channel events, or the voice contract gains delegation text.
2. **Client events on the control socket aren't documented.** The WebRTC page names `session.update` on the control socket, but not `conversation.item.create`, `response.create` or `response.cancel`. `answer()`, `announce()` and `cancelSpeech()` depend on those three.
3. **An interim answer while a function call is open.** The docs don't say whether `response.create` with a pre-generated message is accepted while a function call is waiting for its output.
4. **`cancelSpeech()` with nothing playing.** Response lifecycle events go to the data channel, so main can't tell whether anything is playing. A cancel with nothing in progress may come back as an `error` event.
5. **MAI voice version.** The MAI voices page lists `MAI-Voice-2.1` and `MAI-Voice-2.1-Flash`, and says Flash works through Voice Live. The Voice Live how-to's example is `en-US-Harper:MAI-Voice-2-Flash`. The backend offers the `:MAI-Voice-2.1-Flash` names, which needs a live check. MAI voices are in public preview.
6. **No price per minute.** Voice Live bills per token by model tier. No per-minute price is published, and the pricing page shows no figures without its scripts. So the descriptor's `activePerMin` and `standbyPerMin` are 0. The UI must not show 0 as a price, and the usage meter has no rate for this backend.
7. **No standby, usage seconds or close reason.** None of these is documented, so the backend sends no `mode` or `usage` events and reports no seconds. `standbyAfterS` (60) is only the descriptor field; nothing is sent to Azure for it. Clubhouse's standby-to-end rule never fires for this backend, so the owner should decide on a Clubhouse-side idle end.
8. **The key variable name.** `keySource.name` is `AZURE_VOICE_LIVE_API_KEY`, a proposed name. The descriptor's `keySource` can only name an environment variable, so it can't express an `az login` sign-in. Showing sign-in status needs a contract change, which the owner makes.
9. **Final answers are rephrased.** A final answer goes back as the tool's output, and the model speaks it in its own words, as GPT-Live does with commentary. A line that must be read word for word relies on the instructions saying so. Interim answers and `announce()` are spoken exactly as given.
10. **No hang-up call.** No hang-up endpoint is documented. `close()` closes the control socket, and the renderer closes its peer connection.

## Sources

All read 2026-12-07.

- Voice Live WebRTC (updated 2026-11-30): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-webrtc. Covers the `/voice-live/realtime/calls` control socket, `rtc.call.sdp.create`, `rtc.call.sdp.created` with `sdp_answer`, `rtc.call.error`, and which events go to the control socket and which to the data channel.
- Voice Live how-to (updated 2026-12-01): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-how-to. Covers Entra bearer auth (scope `https://ai.azure.com/.default`), the `api-key` header, the roles, the session fields, and the voice config `{ name, type: "azure-standard" }` with HD voice regions.
- Voice Live API reference 2026-07-15 (updated 2026-11-30): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15. Covers the event names and fields, `conversation.item.create`/`function_call_output`, `response.create` with `pre_generated_assistant_message`, `response.cancel`, `error`, and `expires_at`.
- Voice Live overview (updated 2026-11-30): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live. Covers the models and their Pro, Standard and Lite tiers.
- Voice Live FAQ (updated 2026-11-30): https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-faq. Covers function calling, including async calls; billing ("Estimate by audio minutes; tokens are billing unit"); and the 100,000 tokens per minute per resource quota.
- MAI voices (updated 2026-10-01): https://learn.microsoft.com/azure/ai-services/speech-service/mai-voices. Covers the `MAI-Voice-2.1` and `-Flash` models, the voice names, and preview status.
- Speech pricing: https://azure.microsoft.com/pricing/details/speech/. Lists the Voice Live tiers billed per million tokens; no figures render without the page's scripts.
