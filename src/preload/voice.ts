import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { VoiceKeyStatus } from '../shared/voice';

/** Experimental voice: whether OPENAI_API_KEY was found. No call takes or returns a key. */
export const voice = {
  voice: {
    getKeyStatus: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.GET_KEY_STATUS),
    checkKeyAgain: (): Promise<VoiceKeyStatus> =>
      ipcRenderer.invoke(IPC.VOICE.CHECK_KEY_AGAIN),
  },
};
