import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { VoiceMediaOffer } from '../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceEventNotice, RemoteVoiceRestartResult, RemoteVoiceStartResult } from '../shared/voice-remote';

/**
 * Experimental voice calls to another paired computer's Dispatcher. Only the
 * offer crosses to main, rebuilt from its two fields; no call takes or
 * returns a key.
 */
export const voiceRemote = {
  voiceRemote: {
    start: (machine: string, media: VoiceMediaOffer, resumeOf?: string): Promise<RemoteVoiceStartResult> => {
      const offer = { transport: 'webrtc' as const, offerSdp: String(media?.offerSdp) };
      return resumeOf === undefined
        ? ipcRenderer.invoke(IPC.VOICE_REMOTE.START, String(machine), offer)
        : ipcRenderer.invoke(IPC.VOICE_REMOTE.START, String(machine), offer, String(resumeOf));
    },
    /** Whether that computer's Dispatcher would take a call now, read fresh. Advisory. */
    availability: (machine: string): Promise<RemoteVoiceAvailabilityResult> =>
      ipcRenderer.invoke(IPC.VOICE_REMOTE.AVAILABILITY, String(machine)),
    stop: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE_REMOTE.STOP, String(sessionId)),
    playbackDrained: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.VOICE_REMOTE.PLAYBACK_DRAINED, String(sessionId)),
    restart: (sessionId: string, media: VoiceMediaOffer): Promise<RemoteVoiceRestartResult> =>
      ipcRenderer.invoke(IPC.VOICE_REMOTE.RESTART, String(sessionId), { transport: 'webrtc', offerSdp: String(media?.offerSdp) }),
    onEvent: (callback: (notice: RemoteVoiceEventNotice) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, notice: RemoteVoiceEventNotice) => callback(notice);
      ipcRenderer.on(IPC.VOICE_REMOTE.EVENT, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE_REMOTE.EVENT, listener); };
    },
  },
};
