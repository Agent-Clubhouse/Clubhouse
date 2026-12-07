import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { VoiceKeyStatus, VoiceSessionEnded, VoiceStartResult } from '../shared/voice';

/**
 * Experimental voice with the Dispatcher. No call takes or returns a key: a
 * session starts from this window's WebRTC offer SDP alone and answers the
 * SDP answer and a session id.
 */
export const voice = {
  voice: {
    getKeyStatus: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.GET_KEY_STATUS),
    checkKeyAgain: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.CHECK_KEY_AGAIN),
    /** Only the offer SDP crosses to main. */
    startSession: (offerSdp: string): Promise<VoiceStartResult> =>
      ipcRenderer.invoke(IPC.VOICE.START_SESSION, String(offerSdp)),
    stopSession: (): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE.STOP_SESSION),
    onSessionEnded: (callback: (ended: VoiceSessionEnded) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, ended: VoiceSessionEnded) => callback(ended);
      ipcRenderer.on(IPC.VOICE.SESSION_ENDED, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE.SESSION_ENDED, listener); };
    },
  },
};
