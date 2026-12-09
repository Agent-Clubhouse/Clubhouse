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
import type { RemoteVoiceAvailabilityResult } from '../../../../shared/voice-remote';
import { parseNamespacedId } from '../../../stores/remoteProjectStore';
import { openDispatcher } from '../dispatcherNav';
import { useVoiceCallStore } from '../voice/voiceCallStore';
import { useRemoteVoiceAvailability } from './remote-voice-availability';
import { remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

/** A phone receiver, on the chat icons' 24px grid (matches VoiceCallButton). */
function PhoneIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0">
      <path d="M5 4h3.5l1.5 4-2 1.5a11 11 0 0 0 6.5 6.5l1.5-2 4 1.5V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" />
    </svg>
  );
}

export interface RemoteVoiceCallButtonProps {
  agent: Agent;
  /** Tests only: override the catalog availability probe. */
  readAvailability?: (machine: string) => Promise<RemoteVoiceAvailabilityResult>;
}

export function RemoteVoiceCallButton({ agent, readAvailability }: RemoteVoiceCallButtonProps) {
  const hosted = useRemoteVoiceCallStore((s) => s.hosted);
  const satelliteId = parseNamespacedId(agent.id)?.satelliteId ?? parseNamespacedId(agent.projectId)?.satelliteId ?? null;
  const { available, machine, computer } = useRemoteVoiceAvailability(hosted ? satelliteId : null, readAvailability);
  const activeMachine = useRemoteVoiceCallStore((s) => s.machine);
  const activePhase = useRemoteVoiceCallStore((s) => s.call.phase);
  const localLive = useVoiceCallStore((s) => s.call.phase !== 'idle');

  const isActiveHere = !!machine && activeMachine === machine && activePhase !== 'idle';
  if (!hosted || !machine || (!available && !isActiveHere)) return null;

  const idle = !isActiveHere;
  const otherRemoteLive = activePhase !== 'idle' && !isActiveHere;
  const busyElsewhere = idle && (localLive || otherRemoteLive);
  const label = idle ? 'Start voice call' : 'Show voice call';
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
    <button
      type="button"
      onClick={onClick}
      disabled={busyElsewhere}
      aria-label={label}
      title={busyElsewhere ? 'Another call is in progress' : label}
      className={`w-[30px] h-[30px] rounded-lg grid place-items-center disabled:opacity-40 disabled:cursor-not-allowed ${idle ? 'text-ctp-subtext1 hover:text-ctp-text hover:bg-surface-0' : 'bg-surface-1 text-ctp-text'}`}
      data-testid="voice-call-button"
      data-remote-machine={machine}
      data-phase={isActiveHere ? activePhase : 'idle'}
    >
      <PhoneIcon />
    </button>
  );
}
