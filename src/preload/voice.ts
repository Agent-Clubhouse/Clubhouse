import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { isVoiceModeChanged, type VoiceKeyStatus, type VoiceMediaOffer, type VoiceMicStatus, type VoiceModeChanged, type VoicePrepareResult, type VoiceSessionEnded, type VoiceStartResult, type VoiceUsageToday } from '../shared/voice';

/**
 * Experimental voice with the Dispatcher. No call takes or returns a key: a
 * session starts from this window's media offer alone and answers the SDP
 * answer and a session id.
 */
export const voice = {
  voice: {
    getKeyStatus: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.GET_KEY_STATUS),
    checkKeyAgain: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.CHECK_KEY_AGAIN),
    /** Only the media offer crosses to main, rebuilt from its two fields. */
    startSession: (media: VoiceMediaOffer): Promise<VoiceStartResult> =>
      ipcRenderer.invoke(IPC.VOICE.START_SESSION, { transport: 'webrtc', offerSdp: String(media?.offerSdp) }),
    /** Ends the session this window started: that one only, when its id is given. */
    stopSession: (sessionId?: string): Promise<void> =>
      sessionId === undefined ? ipcRenderer.invoke(IPC.VOICE.STOP_SESSION) : ipcRenderer.invoke(IPC.VOICE.STOP_SESSION, String(sessionId)),
    isDisclosureAccepted: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC.VOICE.GET_DISCLOSURE),
    acceptDisclosure: (): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE.ACCEPT_DISCLOSURE),
    /** Just before asking for the microphone: lets this window ask once, if voice is on and its disclosure accepted. */
    prepare: (): Promise<VoicePrepareResult> =>
      ipcRenderer.invoke(IPC.VOICE.PREPARE),
    getUsage: (): Promise<VoiceUsageToday> =>
      ipcRenderer.invoke(IPC.VOICE.GET_USAGE),
    /** After a refused microphone: which gate refused it. */
    micStatus: (): Promise<VoiceMicStatus> =>
      ipcRenderer.invoke(IPC.VOICE.MIC_STATUS),
    onSessionEnded: (callback: (ended: VoiceSessionEnded) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, ended: VoiceSessionEnded) => callback(ended);
      ipcRenderer.on(IPC.VOICE.SESSION_ENDED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.SESSION_ENDED, listener); };
    },
    /** This window's live session moved between active and standby. Anything malformed is dropped. */
    onModeChanged: (callback: (changed: VoiceModeChanged) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, changed: unknown) => {
        if (isVoiceModeChanged(changed)) callback({ sessionId: changed.sessionId, mode: changed.mode });
      };
      ipcRenderer.on(IPC.VOICE.MODE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.MODE_CHANGED, listener); };
    },
    /** The voice flag was saved, in any window. */
    onFlagChanged: (callback: (enabled: boolean) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, enabled: unknown) => callback(enabled === true);
      ipcRenderer.on(IPC.VOICE.FLAG_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.FLAG_CHANGED, listener); };
    },
  },
};
