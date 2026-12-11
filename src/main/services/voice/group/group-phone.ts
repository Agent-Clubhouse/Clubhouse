/**
 * The phone's way into this computer's group call (#5189, voice-group-v1 §6):
 * what the phone broker (annex-voice-broker.ts) asks of the one group call
 * coordinator. The broker checks who asks (pairing, the session it owns);
 * this port only words the coordinator for a phone:
 *
 * - the Add list moves a host a phone can't carry (phoneJoinable: false, a
 *   data-channel backend such as Azure Voice Live) to unavailable as
 *   provider_needs_data_channel;
 * - an Add confirmation that would add such a host is refused the same way;
 * - the phone's offer is one audio-only WebRTC offer (§9c): no data channel;
 * - controls map one to one onto the coordinator (§6, §9b).
 */
import type { VoiceMediaOffer } from '../../../../shared/voice';
import type { VoiceBrokerGroupControl } from '../../../../shared/voice-broker';
import type {
  GroupCallConsentRequest, GroupCallHosts, GroupCallSnapshot, GroupCallStartedView,
} from '../../../../shared/voice-group';
import { GroupCallError, type GroupCallCoordinator } from './group-call-coordinator';

export interface GroupPhonePort {
  /** Who the phone can add now, and who it can't and why. */
  hosts(): Promise<GroupCallHosts>;
  /** Step 1 of an Add (GroupCallCoordinator.prepareAdd). Throws GroupCallError. */
  prepareAdd(hostId: string): GroupCallConsentRequest;
  /** Step 2: the person confirmed on the phone. Throws GroupCallError. */
  /** relayToken: the confirmation's relay token, echoed (phase 3). Absent: no relay. */
  add(consentId: string, offerSdp: string, relayToken?: string): Promise<GroupCallStartedView>;
  /** The call as it is now (the whole transcript), or null when none is on. */
  snapshot(): GroupCallSnapshot | null;
  /** One control. Throws GroupCallError. */
  control(control: VoiceBrokerGroupControl): Promise<void>;
  /** End the whole call (the phone's call ended). */
  endAll(): Promise<void>;
  onSnapshot(listener: (snapshot: GroupCallSnapshot) => void): () => void;
}

type Coordinator = Pick<GroupCallCoordinator,
  'prepareAdd' | 'cancelPrepared' | 'add' | 'snapshot' | 'onSnapshot' | 'pickNext' | 'autoNext' | 'setMuted' | 'interrupt' | 'playbackDrained' | 'legMediaLost' | 'endLeg' | 'endAll'>;

const DATA_CHANNEL_TEXT = 'That Dispatcher\'s voice needs a connection a phone can\'t make yet.';

export function groupPhonePort(coordinator: () => Coordinator, readHosts: () => Promise<GroupCallHosts>): GroupPhonePort {
  return {
    async hosts() {
      const read = await readHosts();
      const eligible = read.eligible.filter((c) => c.phoneJoinable);
      const unavailable = [
        ...read.unavailable,
        ...read.eligible.filter((c) => !c.phoneJoinable).map((c) => ({ hostId: c.hostId, label: c.label, reason: 'provider_needs_data_channel' as const })),
      ];
      return { eligible, unavailable };
    },
    prepareAdd(hostId) {
      const call = coordinator();
      const consent = call.prepareAdd(hostId);
      if (consent.participants.find((p) => p.hostId === hostId)?.phoneJoinable !== true) {
        call.cancelPrepared();
        throw new GroupCallError('provider_needs_data_channel', DATA_CHANNEL_TEXT);
      }
      return consent;
    },
    add(consentId, offerSdp, relayToken) {
      const offer: VoiceMediaOffer = { transport: 'webrtc', offerSdp };
      return relayToken === undefined ? coordinator().add(consentId, offer) : coordinator().add(consentId, offer, relayToken);
    },
    snapshot: () => coordinator().snapshot(),
    async control({ action, legId, scope }) {
      const call = coordinator();
      const leg = legId ?? '';
      switch (action) {
        // An older phone sends no scope: one turn, as before (#5640 Q7).
        case 'address': call.pickNext(leg, scope ?? 'turn'); return;
        case 'auto': call.autoNext(); return;
        case 'mute': call.setMuted(leg, true); return;
        case 'unmute': call.setMuted(leg, false); return;
        case 'interrupt': call.interrupt(); return;
        case 'drained': call.playbackDrained(leg); return;
        case 'media_lost': await call.legMediaLost(leg); return;
        case 'end_leg': await call.endLeg(leg); return;
        case 'end_all': await call.endAll('stopped'); return;
      }
    },
    endAll: () => coordinator().endAll('stopped'),
    onSnapshot: (listener) => coordinator().onSnapshot(listener),
  };
}
