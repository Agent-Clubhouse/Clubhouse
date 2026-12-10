/**
 * One group call leg's media in this window (#5189): its own microphone track,
 * peer connection and player, and the data channel a backend may need. Made
 * only after the person confirmed the destination.
 *
 * It starts silent both ways: the group call's routing (group-media-route.ts)
 * decides when this leg is sent the microphone and when it is heard.
 */
import type { VoiceMediaOffer } from '../../../../../shared/voice';
import type { GroupCallMediaPrep } from '../../../../../shared/voice-group';
import { browserVoiceDeps } from '../useVoiceCall';
import { VOICE_MIC_CONSTRAINTS } from '../voice-call';
import { closeVoiceDataChannel, relayVoiceDataChannel, type VoiceDataChannelRelay } from '../voice-data-channel';
import type { GroupLegRoute } from './group-media-route';

export interface GroupLegMedia {
  offer: VoiceMediaOffer;
  answer(sdp: string): Promise<void>;
  setRoute(route: GroupLegRoute): void;
  /** The participant's voice, once connected. */
  stream(): MediaStream | null;
  close(): void;
}

export type GroupLegSetupFailure = 'microphone' | 'data_channel' | 'connection';

/** Setting up a leg's media failed at this step. Carries no system error text. */
export class GroupLegSetupError extends Error {
  constructor(readonly failure: GroupLegSetupFailure) {
    super(`group leg setup failed: ${failure}`);
    this.name = 'GroupLegSetupError';
  }
}

export interface GroupLegEvents {
  /** The participant's voice arrived. */
  onStream(): void;
  /** The connection failed: main is told, and the leg leaves the call. */
  onLost(): void;
}

export async function openGroupLegMedia(prep: GroupCallMediaPrep, events: GroupLegEvents): Promise<GroupLegMedia> {
  const player = document.createElement('audio');
  const deps = browserVoiceDeps(() => player);
  const port = prep.dataChannel;
  const closePort = () => {
    if (port) void Promise.resolve(deps.dataPort?.close(port.portId)).catch((): void => undefined);
  };
  let mic: MediaStream | null = null;
  let peer: RTCPeerConnection | null = null;
  let relay: VoiceDataChannelRelay | null = null;
  let remote: MediaStream | null = null;
  let closed = false;
  const lost = () => {
    if (closed) return;
    close();
    events.onLost();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    relay?.off();
    if (relay) closeVoiceDataChannel(relay.channel);
    for (const track of mic?.getTracks() ?? []) track.stop();
    if (peer) {
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      try { peer.close(); } catch { /* telemetry-exempt: already closed. */ }
    }
    if (remote) deps.playRemote(null);
    remote = null;
    closePort();
  };

  /** The step under way, so a failure is told as what it was. */
  let step: GroupLegSetupFailure = 'data_channel';
  try {
    if (port && !deps.dataPort) throw new Error('no data port in this window');
    step = 'microphone';
    mic = await deps.getUserMedia(VOICE_MIC_CONSTRAINTS);
    for (const track of mic.getAudioTracks()) track.enabled = false;
    player.muted = true;
    step = 'connection';
    peer = deps.createPeer();
    peer.ontrack = (event) => {
      remote = event.streams[0] ?? null;
      deps.playRemote(remote);
      events.onStream();
    };
    peer.onconnectionstatechange = () => { if (peer?.connectionState === 'failed') lost(); };
    for (const track of mic.getAudioTracks()) peer.addTrack(track, mic);
    if (port && deps.dataPort) {
      step = 'data_channel';
      relay = relayVoiceDataChannel(peer, port.portId, port.label, deps.dataPort, {
        current: () => !closed,
        fail: lost,
        // Main closes the port itself when the leg pauses or ends: nothing to tell it.
        closedByMain: close,
      });
    }
    step = 'connection';
    await peer.setLocalDescription(await peer.createOffer());
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new Error('no offer');
    const offer: VoiceMediaOffer = port
      ? { transport: 'webrtc', offerSdp: sdp, dataPortId: port.portId }
      : { transport: 'webrtc', offerSdp: sdp };
    return {
      offer,
      answer: async (answerSdp) => {
        if (!closed) await peer?.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      },
      setRoute: ({ sendMic, play }) => {
        for (const track of mic?.getAudioTracks() ?? []) track.enabled = sendMic;
        player.muted = !play;
      },
      stream: () => remote,
      close,
    };
  } catch {
    // telemetry-exempt: nothing is left open; the caller tells the person which step failed, in plain words.
    close();
    throw new GroupLegSetupError(step);
  }
}
