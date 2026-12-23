/**
 * The call button in a remote Dispatcher chat's composer (#5255).
 *
 * Matches the local VoiceCallButton's exact visual treatment and composer
 * placement, shown ONLY when a RemoteVoiceCallHost is mounted in this window,
 * local voice is on, and the receiver probe passes (hidden otherwise, never
 * disabled except when another call is already live). Clicking triggers the
 * same app-level remoteVoiceCall flow used by RemoteVoiceCallControls.
 */
import type { Agent } from '../../../../shared/types';
import { parseNamespacedId } from '../../../stores/remoteProjectStore';
import { openDispatcher } from '../dispatcherNav';
import { CallButton } from '../voice/CallButton';
import { localCallOn, useVoiceCallStore } from '../voice/voiceCallStore';
import { useRemoteVoiceAvailability } from './remote-voice-availability';
import { remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

export function RemoteVoiceCallButton({ agent }: { agent: Agent }) {
  const hosted = useRemoteVoiceCallStore((s) => s.hosted);
  const satelliteId = parseNamespacedId(agent.id)?.satelliteId ?? parseNamespacedId(agent.projectId)?.satelliteId ?? null;
  const { available, machine, computer } = useRemoteVoiceAvailability(hosted ? satelliteId : null);
  const activeMachine = useRemoteVoiceCallStore((s) => s.machine);
  const activePhase = useRemoteVoiceCallStore((s) => s.call.phase);
  const localLive = useVoiceCallStore(localCallOn);

  const isActiveHere = !!machine && activeMachine === machine && activePhase !== 'idle';
  if (!hosted || !machine || (!available && !isActiveHere)) return null;

  const idle = !isActiveHere;
  const otherRemoteLive = activePhase !== 'idle' && !isActiveHere;
  const busyElsewhere = idle && (localLive || otherRemoteLive);
  const peer = { name: agent.name || 'Dispatcher', computer: computer || 'another computer' };

  const onClick = () => {
    if (idle) {
      remoteVoiceCall.begin({ machine, peer, agent });
    } else {
      remoteVoiceCall.show();
      openDispatcher({ remoteMachine: machine });
    }
  };

  return (
    <CallButton
      idle={idle}
      busyElsewhere={busyElsewhere}
      phase={isActiveHere ? activePhase : 'idle'}
      onClick={onClick}
      machine={machine}
    />
  );
}
