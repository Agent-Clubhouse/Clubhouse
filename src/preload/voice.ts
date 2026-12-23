import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { checkedSubscription, subscription } from './subscription';
import {
  isVoiceDataPortClosePayload,
  isVoiceDataPortSendPayload,
  isVoiceModeChanged,
  isVoiceSessionEnding,
  isVoiceTranscriptChanged,
  type VoiceAzureConfigUpdate,
  type VoiceChoiceUpdate,
  type VoiceDataPortClosePayload,
  type VoiceDataPortSendPayload,
  type VoiceDisclosureBinding,
  type VoiceDisclosurePrompt,
  type VoiceKeyStatus,
  type VoiceMediaOffer,
  type VoiceMicStatus,
  type VoiceModeChanged,
  type VoicePrepareResult,
  type VoiceSampleResult,
  type VoiceSessionEnded,
  type VoiceSessionEnding,
  type VoiceSettingsState,
  type VoiceStartResult,
  type VoiceTranscriptChanged,
  type VoiceUsageToday,
} from '../shared/voice';

/**
 * Experimental voice with the Dispatcher. No call takes or returns a key or
 * token: a session starts from this window's media offer (plus the main-issued
 * per-call dataPortId when Azure Voice Live is selected) and answers the SDP
 * answer and a session id.
 */
export const voice = {
  voice: {
    getKeyStatus: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.GET_KEY_STATUS),
    checkKeyAgain: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.CHECK_KEY_AGAIN),
    /** Only the media offer (and optional main-issued dataPortId) crosses to main, rebuilt from known fields. */
    startSession: (media: VoiceMediaOffer): Promise<VoiceStartResult> =>
      ipcRenderer.invoke(
        IPC.VOICE.START_SESSION,
        media?.dataPortId !== undefined
          ? { transport: 'webrtc', offerSdp: String(media.offerSdp), dataPortId: String(media.dataPortId) }
          : { transport: 'webrtc', offerSdp: String(media?.offerSdp) },
      ),
    /** Ends the session this window started: that one only, when its id is given. */
    stopSession: (sessionId?: string): Promise<void> =>
      sessionId === undefined ? ipcRenderer.invoke(IPC.VOICE.STOP_SESSION) : ipcRenderer.invoke(IPC.VOICE.STOP_SESSION, String(sessionId)),
    /** Tells main that goodbye output audio finished playing on this window's session. */
    playbackDrained: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE.PLAYBACK_DRAINED, String(sessionId)),
    isDisclosureAccepted: (provider?: 'gpt-live'): Promise<boolean> =>
      provider === 'gpt-live'
        ? ipcRenderer.invoke(IPC.VOICE.GET_DISCLOSURE, 'gpt-live')
        : ipcRenderer.invoke(IPC.VOICE.GET_DISCLOSURE),
    /** Current provider-aware disclosure prompt and per-session consent binding challenge. */
    getDisclosurePrompt: (): Promise<VoiceDisclosurePrompt> =>
      ipcRenderer.invoke(IPC.VOICE.GET_DISCLOSURE_PROMPT),
    /** Records acceptance bound to `{ provider, version, noticeHash, intendedHost, session }`, or `'gpt-live'` for paired-device calls. */
    acceptDisclosure: (binding?: VoiceDisclosureBinding | 'gpt-live'): Promise<void> =>
      binding === undefined
        ? ipcRenderer.invoke(IPC.VOICE.ACCEPT_DISCLOSURE)
        : binding === 'gpt-live'
          ? ipcRenderer.invoke(IPC.VOICE.ACCEPT_DISCLOSURE, 'gpt-live')
          : ipcRenderer.invoke(IPC.VOICE.ACCEPT_DISCLOSURE, {
            provider: String(binding.provider),
            version: Number(binding.version),
            noticeHash: String(binding.noticeHash),
            intendedHost: String(binding.intendedHost),
            session: String(binding.session),
          }),
    /** Just before asking for the microphone: lets this window ask once, if voice is on and its disclosure accepted. */
    prepare: (): Promise<VoicePrepareResult> =>
      ipcRenderer.invoke(IPC.VOICE.PREPARE),
    getUsage: (): Promise<VoiceUsageToday> =>
      ipcRenderer.invoke(IPC.VOICE.GET_USAGE),
    /** After a refused microphone: which gate refused it. */
    micStatus: (): Promise<VoiceMicStatus> =>
      ipcRenderer.invoke(IPC.VOICE.MIC_STATUS),
    /** Voice in Dispatcher settings: providers, keys found or missing, voices and the saved choices. */
    getSettings: (): Promise<VoiceSettingsState> =>
      ipcRenderer.invoke(IPC.VOICE.GET_SETTINGS),
    /** Save a provider, and optionally its voice. Ids only, rebuilt here; main checks both are offered. */
    saveChoice: (update: VoiceChoiceUpdate): Promise<VoiceSettingsState> =>
      ipcRenderer.invoke(IPC.VOICE.SAVE_CHOICE, update?.voice === undefined
        ? { provider: String(update?.provider) }
        : { provider: String(update.provider), voice: String(update.voice) }),
    /** Save non-secret Azure Foundry resource endpoint and optional tenant ID (only while voiceDispatcher is on). */
    saveAzureConfig: (update: VoiceAzureConfigUpdate): Promise<VoiceSettingsState> =>
      ipcRenderer.invoke(IPC.VOICE.SAVE_AZURE_CONFIG, update?.tenantId === undefined
        ? { endpoint: String(update?.endpoint ?? '') }
        : { endpoint: String(update.endpoint ?? ''), tenantId: String(update.tenantId) }),
    /** Per-call WebRTC data-port relay (Azure Voice Live). */
    dataPortOpen: (portId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_OPEN, { portId: String(portId) }),
    dataPortFrame: (portId: string, seq: number, frame: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_FRAME, { portId: String(portId), seq: Number(seq), frame: String(frame) }),
    dataPortAck: (portId: string, seq: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_ACK, { portId: String(portId), seq: Number(seq) }),
    dataPortClose: (portId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_CLOSE, { portId: String(portId) }),
    onDataPortSend: checkedSubscription<VoiceDataPortSendPayload>(IPC.VOICE.DATA_PORT_SEND, (p) => (isVoiceDataPortSendPayload(p) ? { portId: p.portId, seq: p.seq, frame: p.frame } : undefined)),
    onDataPortClose: checkedSubscription<VoiceDataPortClosePayload>(IPC.VOICE.DATA_PORT_CLOSE, (p) => (isVoiceDataPortClosePayload(p) ? { portId: p.portId } : undefined)),
    /** Test this voice, from a click only: a short session main ends within its maxMs. Only the media offer crosses. */
    playSample: (media: VoiceMediaOffer): Promise<VoiceSampleResult> =>
      ipcRenderer.invoke(IPC.VOICE.PLAY_SAMPLE, { transport: 'webrtc', offerSdp: String(media?.offerSdp) }),
    stopSample: (sampleId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE.STOP_SAMPLE, String(sampleId)),
    onSessionEnded: subscription<[ended: VoiceSessionEnded]>(IPC.VOICE.SESSION_ENDED),
    /** A voice-initiated hang-up on this window's session began its goodbye. Anything malformed is dropped. */
    onSessionEnding: checkedSubscription<VoiceSessionEnding>(IPC.VOICE.SESSION_ENDING, (p) => (isVoiceSessionEnding(p) ? { sessionId: p.sessionId } : undefined)),
    /** This window's live session moved between active and standby. Anything malformed is dropped. */
    onModeChanged: checkedSubscription<VoiceModeChanged>(IPC.VOICE.MODE_CHANGED, (p) => (isVoiceModeChanged(p) ? { sessionId: p.sessionId, mode: p.mode } : undefined)),
    /** This window's live call's latest words, as they are heard. Anything malformed is dropped. */
    onTranscriptChanged: checkedSubscription<VoiceTranscriptChanged>(IPC.VOICE.TRANSCRIPT_CHANGED, (p) => (isVoiceTranscriptChanged(p) ? { sessionId: p.sessionId, turns: p.turns } : undefined)),
    /** The voice flag was saved, in any window. */
    onFlagChanged: checkedSubscription(IPC.VOICE.FLAG_CHANGED, (enabled) => enabled === true),
  },
};
