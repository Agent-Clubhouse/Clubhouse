import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { VoiceMediaOffer } from '../shared/voice';
import type {
  GroupCallCandidate, GroupCallConsentRequest, GroupCallMediaPrep, GroupCallResult, GroupCallSnapshot, GroupCallStartedView,
} from '../shared/voice-group';

/** Rebuilt from its two fields: nothing else from the page crosses to main. */
const offerOf = (media: VoiceMediaOffer): VoiceMediaOffer => (typeof media?.dataPortId === 'string'
  ? { transport: 'webrtc', offerSdp: String(media.offerSdp), dataPortId: media.dataPortId }
  : { transport: 'webrtc', offerSdp: String(media?.offerSdp) });

/**
 * Experimental group voice calls (#5189). Only media offers and ids cross to
 * main; no call takes or returns a key. Main refuses everything while
 * voiceGroupCalls is off.
 */
export const voiceGroup = {
  voiceGroup: {
    candidates: (): Promise<GroupCallCandidate[]> => ipcRenderer.invoke(IPC.VOICE_GROUP.CANDIDATES),
    prepare: (hostIds: string[]): Promise<GroupCallResult<GroupCallConsentRequest>> =>
      ipcRenderer.invoke(IPC.VOICE_GROUP.PREPARE, Array.isArray(hostIds) ? hostIds.map(String) : []),
    cancelPrepared: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_GROUP.CANCEL_PREPARED),
    /** Before making a host's offer: grants the microphone and, for Azure Voice Live, a data port to open a channel for. */
    prepareMedia: (hostId: string): Promise<GroupCallResult<GroupCallMediaPrep>> => ipcRenderer.invoke(IPC.VOICE_GROUP.PREPARE_MEDIA, String(hostId)),
    start: (consentId: string, offers: Record<string, VoiceMediaOffer>): Promise<GroupCallResult<GroupCallStartedView>> => {
      const rebuilt: Record<string, VoiceMediaOffer> = {};
      for (const [hostId, media] of Object.entries(offers ?? {})) rebuilt[String(hostId)] = offerOf(media);
      return ipcRenderer.invoke(IPC.VOICE_GROUP.START, String(consentId), rebuilt);
    },
    rejoin: (legId: string, media: VoiceMediaOffer): Promise<GroupCallResult<string>> =>
      ipcRenderer.invoke(IPC.VOICE_GROUP.REJOIN, String(legId), offerOf(media)),
    playbackDrained: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.PLAYBACK_DRAINED, String(legId)),
    interrupt: (): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.INTERRUPT),
    pick: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.PICK, String(legId)),
    mute: (legId: string, muted: boolean): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.MUTE, String(legId), muted === true),
    endLeg: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.END_LEG, String(legId)),
    endAll: (): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.END_ALL),
    getSnapshot: (): Promise<GroupCallSnapshot | null> => ipcRenderer.invoke(IPC.VOICE_GROUP.GET_SNAPSHOT),
    onSnapshot: (callback: (snapshot: GroupCallSnapshot) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: GroupCallSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC.VOICE_GROUP.SNAPSHOT, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE_GROUP.SNAPSHOT, listener); };
    },
  },
};
