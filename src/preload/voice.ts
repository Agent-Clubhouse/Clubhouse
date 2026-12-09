import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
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
import type { AzureVoiceResourceList, AzureVoiceResourceUpdate } from '../shared/voice-azure-resource';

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
    /** Save non-secret Azure Foundry resource endpoint (only when both voiceDispatcher and voiceAzureLive are on). */
    saveAzureConfig: (update: VoiceAzureConfigUpdate): Promise<VoiceSettingsState> =>
      ipcRenderer.invoke(IPC.VOICE.SAVE_AZURE_CONFIG, { endpoint: String(update?.endpoint ?? '') }),
    /** The Azure resources the Azure CLI sign-in can use for Voice Live (read-only); `refresh` skips the short cache. */
    listAzureResources: (refresh: boolean): Promise<AzureVoiceResourceList> =>
      ipcRenderer.invoke(IPC.VOICE.LIST_AZURE_RESOURCES, { refresh: refresh === true }),
    /** Use an Azure resource by its ID, or stop using one with ''. Main checks it with Azure first. */
    selectAzureResource: (update: AzureVoiceResourceUpdate): Promise<VoiceSettingsState> =>
      ipcRenderer.invoke(IPC.VOICE.SELECT_AZURE_RESOURCE, { resourceId: String(update?.resourceId ?? '') }),
    /** Per-call WebRTC data-port relay (Azure Voice Live). */
    dataPortOpen: (portId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_OPEN, { portId: String(portId) }),
    dataPortFrame: (portId: string, seq: number, frame: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_FRAME, { portId: String(portId), seq: Number(seq), frame: String(frame) }),
    dataPortAck: (portId: string, seq: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_ACK, { portId: String(portId), seq: Number(seq) }),
    dataPortClose: (portId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.DATA_PORT_CLOSE, { portId: String(portId) }),
    onDataPortSend: (callback: (payload: VoiceDataPortSendPayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (isVoiceDataPortSendPayload(payload)) {
          callback({ portId: payload.portId, seq: payload.seq, frame: payload.frame });
        }
      };
      ipcRenderer.on(IPC.VOICE.DATA_PORT_SEND, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.DATA_PORT_SEND, listener); };
    },
    onDataPortClose: (callback: (payload: VoiceDataPortClosePayload) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (isVoiceDataPortClosePayload(payload)) {
          callback({ portId: payload.portId });
        }
      };
      ipcRenderer.on(IPC.VOICE.DATA_PORT_CLOSE, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.DATA_PORT_CLOSE, listener); };
    },
    /** Test this voice, from a click only: a short session main ends within its maxMs. Only the media offer crosses. */
    playSample: (media: VoiceMediaOffer): Promise<VoiceSampleResult> =>
      ipcRenderer.invoke(IPC.VOICE.PLAY_SAMPLE, { transport: 'webrtc', offerSdp: String(media?.offerSdp) }),
    stopSample: (sampleId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE.STOP_SAMPLE, String(sampleId)),
    onSessionEnded: (callback: (ended: VoiceSessionEnded) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, ended: VoiceSessionEnded) => callback(ended);
      ipcRenderer.on(IPC.VOICE.SESSION_ENDED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.SESSION_ENDED, listener); };
    },
    /** A voice-initiated hang-up on this window's session began its goodbye. Anything malformed is dropped. */
    onSessionEnding: (callback: (ending: VoiceSessionEnding) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, ending: unknown) => {
        if (isVoiceSessionEnding(ending)) callback({ sessionId: ending.sessionId });
      };
      ipcRenderer.on(IPC.VOICE.SESSION_ENDING, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.SESSION_ENDING, listener); };
    },
    /** This window's live session moved between active and standby. Anything malformed is dropped. */
    onModeChanged: (callback: (changed: VoiceModeChanged) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, changed: unknown) => {
        if (isVoiceModeChanged(changed)) callback({ sessionId: changed.sessionId, mode: changed.mode });
      };
      ipcRenderer.on(IPC.VOICE.MODE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.MODE_CHANGED, listener); };
    },
    /** This window's live call's latest words, as they are heard. Anything malformed is dropped. */
    onTranscriptChanged: (callback: (changed: VoiceTranscriptChanged) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, changed: unknown) => {
        if (isVoiceTranscriptChanged(changed)) callback({ sessionId: changed.sessionId, turns: changed.turns });
      };
      ipcRenderer.on(IPC.VOICE.TRANSCRIPT_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.TRANSCRIPT_CHANGED, listener); };
    },
    /** The voice flag was saved, in any window. */
    onFlagChanged: (callback: (enabled: boolean) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, enabled: unknown) => callback(enabled === true);
      ipcRenderer.on(IPC.VOICE.FLAG_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.FLAG_CHANGED, listener); };
    },
  },
};
