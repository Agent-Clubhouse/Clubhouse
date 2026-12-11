import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { VoiceMediaOffer } from '../shared/voice';
import type {
  GroupCallCandidate, GroupCallConsentRequest, GroupCallHosts, GroupCallMediaPrep, GroupCallResult, GroupCallSnapshot, GroupCallStartedView,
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
    /** relayToken: the confirmation's relay token, echoed once the person saw its line (phase 3). */
    start: (consentId: string, offers: Record<string, VoiceMediaOffer>, relayToken?: string): Promise<GroupCallResult<GroupCallStartedView>> => {
      const rebuilt: Record<string, VoiceMediaOffer> = {};
      for (const [hostId, media] of Object.entries(offers ?? {})) rebuilt[String(hostId)] = offerOf(media);
      return typeof relayToken === 'string'
        ? ipcRenderer.invoke(IPC.VOICE_GROUP.START, String(consentId), rebuilt, relayToken)
        : ipcRenderer.invoke(IPC.VOICE_GROUP.START, String(consentId), rebuilt);
    },
    rejoin: (legId: string, media: VoiceMediaOffer): Promise<GroupCallResult<string>> =>
      ipcRenderer.invoke(IPC.VOICE_GROUP.REJOIN, String(legId), offerOf(media)),
    playbackDrained: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.PLAYBACK_DRAINED, String(legId)),
    interrupt: (): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.INTERRUPT),
    /** keep: "Keep asking" (#5640 Q7), until a new pick or auto. */
    pick: (legId: string, keep?: boolean): Promise<GroupCallResult<null>> =>
      keep === true ? ipcRenderer.invoke(IPC.VOICE_GROUP.PICK, String(legId), true) : ipcRenderer.invoke(IPC.VOICE_GROUP.PICK, String(legId)),
    /** Back to auto: who answers follows names and topics again. */
    auto: (): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.AUTO),
    mute: (legId: string, muted: boolean): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.MUTE, String(legId), muted === true),
    endLeg: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.END_LEG, String(legId)),
    endAll: (): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.END_ALL),
    getSnapshot: (): Promise<GroupCallSnapshot | null> => ipcRenderer.invoke(IPC.VOICE_GROUP.GET_SNAPSHOT),
    /** Who can be added now (before or during a call), and who can't and why. */
    hosts: (): Promise<GroupCallHosts> => ipcRenderer.invoke(IPC.VOICE_GROUP.HOSTS),
    /** Add one Dispatcher to the live 1:1 call with this computer's Dispatcher, or to the group call: what to confirm. */
    prepareAdd: (hostId: string): Promise<GroupCallResult<GroupCallConsentRequest>> => ipcRenderer.invoke(IPC.VOICE_GROUP.PREPARE_ADD, String(hostId)),
    /** The person confirmed: the new leg's offer. A 1:1 call is adopted in place (its leg is `adopted`). */
    add: (consentId: string, media: VoiceMediaOffer, relayToken?: string): Promise<GroupCallResult<GroupCallStartedView>> =>
      typeof relayToken === 'string'
        ? ipcRenderer.invoke(IPC.VOICE_GROUP.ADD, String(consentId), offerOf(media), relayToken)
        : ipcRenderer.invoke(IPC.VOICE_GROUP.ADD, String(consentId), offerOf(media)),
    /** That leg's peer connection failed. */
    legMediaLost: (legId: string): Promise<GroupCallResult<null>> => ipcRenderer.invoke(IPC.VOICE_GROUP.LEG_MEDIA_LOST, String(legId)),
    onSnapshot: (callback: (snapshot: GroupCallSnapshot) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: GroupCallSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC.VOICE_GROUP.SNAPSHOT, listener);
      return () => { ipcRenderer.removeListener(IPC.VOICE_GROUP.SNAPSHOT, listener); };
    },
  },
};
